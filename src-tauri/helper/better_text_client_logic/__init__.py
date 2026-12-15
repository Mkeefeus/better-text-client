"""
Better Text Client: which missing locations are in logic, from Universal Tracker.

The Better Text Client app writes this apworld into Archipelago's custom_worlds folder and runs it
with `ArchipelagoLauncher "Better Text Client Logic"`. It adds no game and never
connects to a server: the app passes in what its own connection received, and Universal Tracker's
TrackerCore works out which missing locations are in logic, the way the Universal Tracker client
does (see Universal Tracker's docs/client-integration.md, "Calling UT's tracker engine directly").

It reads one JSON request per line on stdin (UTF-8) and answers on stdout with lines that start
with MARK, in ASCII. Everything else on stdout is Archipelago's own logging. It stops when stdin
closes, so it never outlives the app.

Requests, each with an "id" that the answer repeats:
  {"cmd": "init", "game", "slot", "team", "slot_name", "slot_data", "checksum"}
  {"cmd": "update", "items": [[item, location, player, flags], ...], "missing": [location, ...]}
  {"cmd": "entrance", "key": str, "value": anything}
  {"cmd": "quit"}
An ok `init` answer also says whether the world has any Universal Tracker support ("ut_support":
true, false, or null when that cannot be told).
Answers: {"type": <cmd>, "id", "ok", "seconds", ...}; once at start {"type": "ready", ...} or
{"type": "fatal", "reason", "error"}.
"""

import json
import logging
import sys
import time
import traceback

from worlds.LauncherComponents import Component, Type, components

PROTOCOL = 1
MARK = "@@better-text-client@@ "
COMPONENT = "Better Text Client Logic"

logger = logging.getLogger("Better Text Client")


class Channel:
    """UTF-8 in, ASCII out: a pipe's text encoding on Windows is the console code page, not UTF-8."""

    def __init__(self, stdin, stdout):
        self.stdin = stdin
        self.stdout = stdout

    @staticmethod
    def open():
        stdin = getattr(sys.stdin, "buffer", None)
        # Kept now: some worlds and clients replace sys.stdout later.
        stdout = getattr(sys.stdout, "buffer", None) or getattr(sys.__stdout__, "buffer", None)
        if stdin is None or stdout is None:
            return None
        return Channel(stdin, stdout)

    def read(self):
        """The next request, or None once stdin is closed. Raises ValueError for a malformed line."""
        while True:
            raw = self.stdin.readline()
            if not raw:
                return None
            line = raw.decode("utf-8", errors="replace").strip()
            if line:
                request = json.loads(line)
                if not isinstance(request, dict):
                    raise ValueError("a request must be a JSON object")
                return request

    def send(self, **answer):
        text = MARK + json.dumps(answer, ensure_ascii=True, separators=(",", ":")) + "\n"
        self.stdout.write(text.encode("ascii"))
        self.stdout.flush()


def ut_support(world_class):
    """
    Does this world carry anything made for Universal Tracker? True or False, or None if that cannot
    be told. Worlds without any of it are still tracked, but anything in their logic that a fresh
    generation rolls differently from the room (random options, shuffled layouts) is invisible to
    Universal Tracker, so its answer may be wrong. A world with none of it and deterministic logic
    is fine, which is why this is a hint and not a verdict.

    The hooks are the class flags and `interpret_slot_data`, and the world's own code looking for
    `generation_is_fake` or `re_gen_passthrough` (Universal Tracker's docs/re-gen-passthrough.md).
    """
    if getattr(world_class, "ut_can_gen_without_yaml", False):
        return True
    if callable(getattr(world_class, "interpret_slot_data", None)):
        return True
    import inspect

    # The world's own package ("worlds.<name>"), whether the class lives in its __init__ or a submodule.
    package = ".".join(world_class.__module__.split(".")[:2])
    read_any = False
    for name, module in list(sys.modules.items()):
        if module is None or not (name == package or name.startswith(package + ".")):
            continue
        try:
            source = inspect.getsource(module)
        except Exception:
            continue
        read_any = True
        if "generation_is_fake" in source or "re_gen_passthrough" in source:
            return True
    return False if read_any else None


def short_error(error: BaseException) -> str:
    return "".join(traceback.format_exception_only(type(error), error)).strip()


class Session:
    """The slot being tracked. A new init replaces it."""

    def __init__(self):
        self.core = None
        self.key = None
        self.world = None

    def init(self, request):
        from BaseClasses import LocationProgressType
        from worlds import AutoWorld
        from worlds.tracker import DeferredEntranceMode
        from worlds.tracker.TrackerCore import TrackerCore

        game = request["game"]
        slot = request["slot"]
        team = request["team"]
        slot_name = request["slot_name"]
        slot_data = request.get("slot_data") or {}
        key = json.dumps([game, slot, team, slot_name, slot_data], sort_keys=True)

        world_class = AutoWorld.AutoWorldRegister.world_types.get(game)
        if world_class is None:
            self.core = None
            return {"ok": False, "reason": "no-world", "error": f"{game} is not installed in this Archipelago."}
        if getattr(world_class, "disable_ut", False):
            self.core = None
            return {"ok": False, "reason": "disabled",
                    "error": f"The {game} world asks Universal Tracker not to track it."}

        # Reconnecting to the same slot keeps the world already built for it.
        if self.core is None or self.key != key:
            self.core = None
            core = TrackerCore(logger, False, False)
            core.set_slot_params(game, slot, slot_name, team)
            if not getattr(world_class, "ut_can_gen_without_yaml", False):
                # Built from the YAMLs in Archipelago's players folder, as the Universal Tracker
                # client does when it starts. Worlds that rebuild from slot data skip this.
                core.run_generator(None, None)
            core.initalize_tracker_core(world_class, slot_data)
            if core.player_id is None or core.multiworld is None or core.tracker_disabled:
                return {"ok": False, "reason": "disabled" if core.tracker_disabled else "failed",
                        "error": describe_failure(core)}
            self.core = core
            self.key = key
            self.world = core.get_current_world()

        core = self.core
        world = self.world
        regions = {}
        excluded = []
        for location in core.multiworld.get_locations(core.player_id):
            if not isinstance(location.address, int):
                continue
            if location.parent_region is not None:
                regions[str(location.address)] = location.parent_region.name
            if location.progress_type == LocationProgressType.EXCLUDED:
                excluded.append(location.address)

        # Worlds with deferred entrances learn the entrances found so far from data storage.
        entrance_keys = []
        raw_keys = getattr(world, "found_entrances_datastorage_key", None)
        if (raw_keys and callable(getattr(world, "reconnect_found_entrances", None))
                and core.enforce_deferred_connections != DeferredEntranceMode.disabled):
            if isinstance(raw_keys, str):
                raw_keys = [raw_keys]
            entrance_keys = [k.format(player=slot, team=team) for k in raw_keys]

        local_checksum = world_class.get_data_package_data().get("checksum")
        remote_checksum = request.get("checksum")
        return {
            "ok": True,
            "regions": regions,
            "aliases": {str(k): v for k, v in (core.location_alias_map or {}).items()},
            "excluded": sorted(excluded),
            "entrance_keys": entrance_keys,
            "glitches": bool(getattr(world, "glitches_item_name", "")),
            "ut_support": ut_support(world_class),
            "checksum_mismatch": bool(remote_checksum) and remote_checksum != local_checksum,
        }

    def update(self, request):
        from NetUtils import NetworkItem

        core = self.require_core()
        core.set_missing_locations({int(location) for location in request["missing"]})
        core.set_items_received([NetworkItem(*[int(n) for n in item]) for item in request["items"]])
        core.set_hints({})
        core.updateTracker()
        return {
            "ok": True,
            "in_logic": sorted(core.locations_available),
            "glitched": sorted(core.glitched_locations),
            "errors": [line.location_label for line in error_lines(core)][:5],
        }

    def entrance(self, request):
        self.require_core()
        self.world.reconnect_found_entrances(request["key"], request.get("value"))
        return {"ok": True}

    def require_core(self):
        if self.core is None:
            raise RuntimeError("no slot is set up (init first)")
        return self.core


def error_lines(core):
    for group in core.log_lines.values():
        for line in group:
            if line.group.value in ("error", "ut_status"):
                yield line


def describe_failure(core) -> str:
    parts = [line.location_label for line in error_lines(core)]
    if core.gen_error:
        lines = [line for line in core.gen_error.strip().splitlines() if line.strip()]
        if lines:
            parts.append(lines[-1].strip())
    return " ".join(parts) or "Universal Tracker could not set up this slot."


def run(*args):
    channel = Channel.open()
    if channel is None:
        logger.error("Better Text Client Logic needs stdin and stdout; run it from the Better Text Client app.")
        return
    try:
        from worlds.tracker import UT_VERSION
        from worlds.tracker.TrackerCore import TrackerCore
    except Exception as error:
        channel.send(type="fatal", reason="no-tracker",
                     error=f"Universal Tracker is not installed in this Archipelago ({short_error(error)}).")
        return
    if not hasattr(TrackerCore, "initalize_tracker_core"):
        channel.send(type="fatal", reason="old-tracker",
                     error=f"This Universal Tracker ({UT_VERSION}) is too old; update it.")
        return
    from Utils import __version__

    channel.send(type="ready", protocol=PROTOCOL, archipelago=__version__, tracker=UT_VERSION)
    session = Session()
    handlers = {"init": session.init, "update": session.update, "entrance": session.entrance}
    while True:
        try:
            request = channel.read()
        except ValueError as error:
            channel.send(type="error", ok=False, error=f"Bad request: {error}")
            continue
        if request is None or request.get("cmd") == "quit":
            return
        cmd = request.get("cmd")
        start = time.perf_counter()
        try:
            handler = handlers.get(cmd)
            if handler is None:
                raise ValueError(f"unknown command {cmd!r}")
            answer = handler(request)
        except Exception as error:
            logger.exception("Better Text Client Logic: %s failed", cmd)
            answer = {"ok": False, "reason": "exception", "error": short_error(error),
                      "trace": traceback.format_exc()[-4000:]}
        channel.send(type=cmd, id=request.get("id"), seconds=round(time.perf_counter() - start, 3), **answer)


components.append(Component(COMPONENT, None, func=run, component_type=Type.HIDDEN))
