// The only module that talks to archipelago.js. It converts the library's objects into
// the plain records in ../state, so the rest of the app never depends on the library.

import { Client, LoginError, slotTypes } from 'archipelago.js';
import type { API, MessageNode } from 'archipelago.js';
import { portFromAddress, setHintPoints, setIdentity, setRoster, setServerPort, setStatus } from '../state/connection';
import { openHiddenChecks } from '../state/hiddenChecks';
import { clearHints, replaceHints } from '../state/hints';
import { addHistory, clearHistory, getHistoryRow, retimeHistory } from '../state/history';
import type { NewHistoryRow, RowTime } from '../state/history';
import {
  beginHistorySession,
  closeRoomHistory,
  endHistorySession,
  KINDS,
  noteOwnCoverage,
  noteTeamCoverage,
  openRoomHistory,
} from '../state/historyStore';
import { estimateTimes } from '../state/historyTimes';
import type { ChainItem, Coverage, KnownTime } from '../state/historyTimes';
import {
  beginLogicSlot,
  clearLogicSlot,
  logicDetails,
  markLogicChecked,
  onEntranceKeys,
  setLogicItems,
  setLogicStorage,
} from '../state/logic';
import { pushClientMessage, pushMessage } from '../state/messages';
import {
  onAdminReply,
  onCommandReply,
  onLocationSent,
  onOwnChat,
  openReleaseRoom,
  releaseConnectionLost,
  startRelease,
} from '../state/release';
import type { ParsedList, ReleasableLocation } from '../state/release';
import {
  countFind,
  finishSentBackfill,
  recordSent,
  resetStats,
  setChecks,
  setClientStatuses,
  setReceived,
  setRoom,
} from '../state/stats';
import { itemClass, itemKind } from '../state/style';
import { clock, historyTimeLabel } from '../state/timing';
import { getTrackerFinds, rosterCheck, setTrackerFindsListener } from '../state/tracker';
import type { TrackerChains } from '../state/tracker';
import type { HintRow, MessageCategory, Span, TimeKind } from '../state/types';

export interface ConnectOptions {
  url: string;
  slot: string;
  password: string;
}

/** Thrown into the login race when the socket drops after it was established. */
class Dropped extends Error {}

/** The current connection. Cleared on disconnect so late events from an old client are ignored. */
let client: Client | undefined;

/**
 * Which room and slot the History in memory belongs to (`${seed}|${team}|${slot}`). Per slot,
 * because which rows are "mine" and the own-items coverage depend on it (one person often plays
 * two slots). Reconnecting to the same one keeps it; a different one saves it and loads that
 * one's saved History instead.
 */
let historyRoomKey: string | undefined;

/** Locations asked about per LocationScouts packet, to keep any one packet and its reply a sane size. */
const SCOUT_CHUNK = 2000;

// --- Public API ---------------------------------------------------------------

export async function connect({ url, slot, password }: ConnectOptions): Promise<void> {
  teardown();
  clearHints();
  resetStats();
  clearLogicSlot();
  setRoster([]);
  setIdentity(undefined);
  setHintPoints(undefined);
  setServerPort(undefined);
  setStatus('connecting');
  pushClientMessage('client', `Connecting to ${url} as "${slot}"…`);

  // maximumMessages: 0 stops the library keeping its own copy of the message log.
  const c = new Client({ maximumMessages: 0 });
  client = c;
  const isCurrent = () => client === c;

  let selfTeam = 0;
  let selfSlot = 0;
  let category: MessageCategory | undefined;
  let quiet = false;

  let rejectDropped: (error: Error) => void = () => {};
  const dropped = new Promise<never>((_, reject) => {
    rejectDropped = reject;
  });
  dropped.catch(() => {}); // only ever observed through the race below

  // Handlers must never throw: the library calls them inside the loop that dispatches
  // every packet of a message, so an exception would drop the rest of that message.
  const safe =
    <A extends unknown[]>(fn: (...args: A) => void) =>
    (...args: A) => {
      try {
        fn(...args);
      } catch (error) {
        console.error('handler failed', error);
      }
    };

  // The library emits a typed event (chat, itemSent, ...) and then the generic "message"
  // event, synchronously and in that order. The typed event only records the category;
  // the generic one builds the message.
  const tag = (next: MessageCategory) => safe(() => void (category = next));
  c.messages.on('chat', tag('chat'));
  c.messages.on('serverChat', tag('server'));
  c.messages.on('itemSent', tag('item'));
  c.messages.on('itemCheated', tag('item'));
  c.messages.on('itemHinted', tag('hint'));
  c.messages.on('connected', tag('join'));
  c.messages.on('disconnected', tag('part'));
  c.messages.on('tutorial', tag('tutorial'));
  c.messages.on('userCommand', tag('command'));
  c.messages.on('adminCommand', tag('command'));
  c.messages.on('goaled', tag('goal'));
  c.messages.on('released', tag('goal'));
  c.messages.on('collected', tag('goal'));
  c.messages.on('tagsUpdated', tag('system'));
  c.messages.on('countdown', tag('system'));

  c.messages.on(
    'message',
    safe((text, nodes) => {
      if (!isCurrent()) return;
      const kind = category ?? 'system';
      category = undefined;
      pushMessage(kind, toSpans(nodes, text, selfTeam, selfSlot));
    }),
  );

  // Death links are not text messages but Bounced packets, relayed only to clients with the
  // DeathLink tag (sent at login, below). This client only listens; it never sends one.
  // The library's own deathReceived event is not used: it drops a death with the same time as the
  // one before, and some clients send whole seconds, so two real deaths can share one.
  c.socket.on(
    'bounced',
    safe((packet) => {
      if (!isCurrent() || !packet.tags?.includes('DeathLink')) return;
      // Free-form data from another player's client, so don't trust the types.
      const { cause, source } = (packet.data ?? {}) as Record<string, unknown>;
      if (typeof cause === 'string' && cause.trim()) {
        pushMessage('death', [{ text: `DeathLink: ${cause}`, cls: '' }]); // names the player itself
        return;
      }
      const name = typeof source === 'string' && source ? source : 'an unknown player';
      const mine = name === slot || name === getPeople().get(selfSlot)?.name;
      pushMessage('death', [
        { text: 'DeathLink: Received from ', cls: '' },
        { text: name, cls: mine ? 'p-self' : 'p-other' },
      ]);
    }),
  );

  // --- Check progress (this slot only: the server sends other slots' lists only to their own clients) ---
  // RoomUpdate carries new checks and can repeat ones we already have, so keep a set of ids
  // instead of adding counts. Reset at connect start (above), never after login() resolves.
  const checkedLocations = new Set<number>();
  let totalLocations = 0;
  let sessionChecks = 0;
  const publishChecks = () => setChecks({ checked: checkedLocations.size, total: totalLocations, sessionChecks });

  c.socket.on(
    'connected',
    safe((packet) => {
      selfTeam = packet.team;
      selfSlot = packet.slot;

      checkedLocations.clear();
      for (const id of packet.checked_locations) checkedLocations.add(id);
      totalLocations = packet.checked_locations.length + packet.missing_locations.length;
      sessionChecks = 0;
      publishChecks();
    }),
  );

  // --- The Checks tab, and what in-logic tracking needs (state/logic.ts) ---
  // Set here, not after login() resolves: the full ReceivedItems sync comes right after Connected,
  // in the same message. The slot's name and game come from slot_info (the server's own spelling;
  // Universal Tracker finds a slot's YAML by it).
  let checksums: Record<string, string> = {};
  c.socket.on(
    'connected',
    safe((packet) => {
      if (!isCurrent()) return;
      const info = packet.slot_info[packet.slot];
      const game = info?.game ?? '';
      openHiddenChecks(`${seedName}|${packet.team}|${packet.slot}`);
      openReleaseRoom(`${seedName}|${packet.team}|${packet.slot}`);
      beginLogicSlot(
        {
          game,
          slot: packet.slot,
          team: packet.team,
          slotName: info?.name ?? slot,
          slotData: packet.slot_data,
          checksum: checksums[game],
        },
        packet.checked_locations,
        packet.missing_locations,
        (id) => c.package.lookupLocationName(game, id, true),
      );
    }),
  );

  // --- History of found items ---
  // Only raw packets are used here: the library's Item/Player wrappers throw for slot 0 and
  // for slots missing from the player list.
  let people: Map<number, PlayerInfo> | undefined;
  const getPeople = () => (people ??= buildPeople(c, selfTeam));

  // The History is kept between runs (state/historyStore.ts). A find seen live gets its real time.
  // One this connection learns about later (its own item sync, its sent-items scouts, the website
  // tracker) happened while this client was not connected, so it is placed in that gap, keeping
  // each receiver's real order (state/historyTimes.ts). These are the bounds for that, set when
  // the connection starts.
  let seedName = '';
  let sessionStart = 0;
  let coverage: Coverage = { online: [] };
  /**
   * Rows given an estimated time during this connection, with the rank of the source that placed
   * them. A source at least as good may place them again; a weaker one uses them as they are.
   */
  const estimatedNow = new Map<string, Source>();

  const rowTime = (time: number, kind: TimeKind): RowTime => ({
    time,
    timeKind: kind,
    timeLabel: historyTimeLabel(time, kind),
  });

  /**
   * Add finds this connection learned about but did not see happen, at estimated times. Each chain
   * is a list whose order is exact (one receiver's items, oldest first). A list with no useful
   * order can be passed as one chain too; its items are then just spread over the gap.
   */
  const placeFinds = (chains: readonly (readonly Find[])[], source: Source) => {
    const finds = new Map<string, Find>();
    const items: ChainItem[][] = chains.map((chain) =>
      chain.map((find) => {
        const id = `${find.finder}-${find.location}`;
        if (!finds.has(id)) finds.set(id, find); // an item-link group's item is in several lists
        return { id, mine: find.finder === selfSlot || find.receiver === selfSlot };
      }),
    );
    const known = new Map<string, KnownTime>();
    for (const id of finds.keys()) {
      const row = getHistoryRow(id);
      const placedBy = estimatedNow.get(id);
      if (row && (placedBy === undefined || placedBy > source)) known.set(id, { time: row.time, kind: row.timeKind });
    }
    const estimates = estimateTimes(items, known, coverage, sessionStart);

    const names = getPeople();
    const fresh: NewHistoryRow[] = [];
    const retimed = new Map<string, RowTime>();
    for (const [id, estimate] of estimates) {
      estimatedNow.set(id, source);
      const time = rowTime(estimate.time, estimate.kind);
      if (getHistoryRow(id)) retimed.set(id, time);
      else fresh.push(toHistoryRow(c, names, selfSlot, finds.get(id)!, time));
    }
    retimeHistory(retimed);
    addHistory(fresh);
  };

  // The History belongs to the room (seed), team and slot. Decided here, not after login() resolves:
  // the first ReceivedItems arrives in the same message as Connected, right after it, and must
  // land in the right room's History. Registered after the stats handler above, so the team and
  // slot are already known.
  c.socket.on(
    'connected',
    safe((packet) => {
      if (!isCurrent()) return;
      const now = clock.now();
      sessionStart = now;
      estimatedNow.clear();
      const key = `${seedName}|${packet.team}|${packet.slot}`;
      if (key !== historyRoomKey) {
        closeRoomHistory(); // saves the previous room's
        clearHistory();
        historyRoomKey = key;
        const names = getPeople();
        addHistory(
          openRoomHistory(key).map(([finder, receiver, item, location, flags, kind, time]) =>
            toHistoryRow(c, names, selfSlot, { finder, receiver, item, location, flags }, rowTime(time, KINDS[kind] ?? 'unknown')),
          ),
        );
      }
      coverage = beginHistorySession(now);
    }),
  );

  c.socket.on(
    'roomUpdate',
    safe((packet) => {
      if (packet.players) people = undefined; // aliases changed

      if (packet.checked_locations) {
        for (const id of packet.checked_locations) {
          if (!checkedLocations.has(id)) {
            checkedLocations.add(id);
            sessionChecks++;
          }
        }
        publishChecks();
        if (isCurrent()) markLogicChecked(packet.checked_locations);
      }

      if (packet.permissions) {
        const permissions = toPermissions(packet.permissions);
        setRoom((room) => (room ? { ...room, permissions } : room));
      }
      if (packet.hint_cost !== undefined) {
        const percent = packet.hint_cost;
        setRoom((room) => (room ? { ...room, hintCostPercent: percent } : room));
      }
    }),
  );

  c.socket.on(
    'roomInfo',
    safe((packet) => {
      if (!isCurrent()) return;
      seedName = packet.seed_name;
      checksums = { ...packet.datapackage_checksums };

      const version = (v: { major: number; minor: number; build: number }) => `${v.major}.${v.minor}.${v.build}`;
      setRoom({
        serverVersion: version(packet.version),
        generatorVersion: version(packet.generator_version),
        seed: packet.seed_name,
        games: packet.games,
        permissions: toPermissions(packet.permissions),
        hintCostPercent: packet.hint_cost,
      });
    }),
  );

  // Live: every ItemSend is broadcast to the whole team, including finds that do not involve us.
  c.socket.on(
    'printJSON',
    safe((packet) => {
      if (!isCurrent() || packet.type !== 'ItemSend') return;
      const { item, receiving } = packet;
      countFind();
      // An item from a location in our own world that went to someone else.
      if (item.player === selfSlot && receiving !== selfSlot) recordSent(item.location, item.flags);
      addHistory([
        toHistoryRow(
          c,
          getPeople(),
          selfSlot,
          { finder: item.player, receiver: receiving, item: item.item, location: item.location, flags: item.flags },
          rowTime(clock.now(), 'exact'), // seen as it happened
        ),
      ]);
    }),
  );

  // What the Release tab needs: admin login replies, and whether each release went through.
  c.socket.on(
    'printJSON',
    safe((packet) => {
      if (!isCurrent()) return;
      const text = () => packet.data.map((part) => part.text ?? '').join('');
      if (packet.type === 'ItemSend') onLocationSent(packet.item.player, packet.item.location);
      else if (packet.type === 'Chat' && packet.slot === selfSlot) onOwnChat(packet.message);
      else if (packet.type === 'CommandResult') onCommandReply(text());
      else if (packet.type === 'AdminCommandResult') onAdminReply(text());
    }),
  );

  // Backfill: the first ReceivedItems (index 0) is everything we have been sent so far, in the
  // order we received it, so it is one exact chain. Anything in it that History lacks was received
  // while we were away. Later packets are new finds that ItemSend already reported, so they are
  // ignored here.
  // What we received, as `${finder}-${location}`, to tell whether a tracker belongs to this room.
  const receivedKeys = new Set<string>();
  c.socket.on(
    'receivedItems',
    safe((packet) => {
      if (!isCurrent()) return;
      if (packet.index === 0) receivedKeys.clear();
      for (const item of packet.items) if (item.location > 0) receivedKeys.add(`${item.player}-${item.location}`);
      if (packet.index !== 0) return;
      placeFinds([
        packet.items
          // Locations <= 0 are the starting inventory and server-granted items, not finds.
          .filter((item) => item.location > 0)
          .map((item) => ({
            finder: item.player,
            receiver: selfSlot,
            item: item.item,
            location: item.location,
            flags: item.flags,
          })),
        ],
        Source.OwnReceived,
      );
    }),
  );

  // --- Items received, for the Stats tab ---
  // Written by position in the server's item list, across every ReceivedItems packet: index 0
  // starts over, and a resent or duplicate packet just rewrites the same positions instead of
  // being counted twice. Starting items and server-granted items are included.
  const receivedFlags: number[] = [];
  const receivedFrom: number[] = [];
  c.socket.on(
    'receivedItems',
    safe((packet) => {
      if (!isCurrent()) return;
      if (packet.index === 0) {
        receivedFlags.length = 0;
        receivedFrom.length = 0;
      }
      packet.items.forEach((item, offset) => {
        receivedFlags[packet.index + offset] = item.flags;
        receivedFrom[packet.index + offset] = item.player;
      });
      // The logic needs every item, starting items included, by position like the counts here.
      setLogicItems(
        packet.index,
        packet.items.map((item) => [item.item, item.location, item.player, item.flags] as const),
      );

      const counts = { progression: 0, useful: 0, trap: 0, filler: 0 };
      const bySender: Record<number, number> = {};
      let total = 0;
      for (let i = 0; i < receivedFlags.length; i++) {
        const flags = receivedFlags[i];
        if (flags === undefined) continue; // a gap, if the server skipped ahead
        counts[itemKind(flags)]++;
        bySender[receivedFrom[i]] = (bySender[receivedFrom[i]] ?? 0) + 1;
        total++;
      }
      setReceived({ total, ...counts, bySender });
    }),
  );

  // --- Items sent (items in our world that went to other players), for the Stats tab ---
  // Backfilled by asking the server what is in the locations we have ALREADY checked. Those items
  // were announced to the whole team when they were checked, so this reveals nothing new.
  // Unchecked locations are never requested, and an answer for one is ignored.
  //
  // The same answers also fill in History with the items we sent to other players. Without that,
  // anything we found for someone else while this client was not connected (for example through
  // another client) has no live ItemSend here and would be missing, even though the sent count
  // includes it. Items that stayed in our own world are already covered by the ReceivedItems backfill.
  // The answers come in the order we asked (by location id), not the order they were found, so
  // they are gathered and placed together once all have arrived, as one list with no real order.
  let scoutsRequested = false;
  let scoutsPending = 0;
  let sentFinds: Find[] = [];
  const finishSent = () => {
    finishSentBackfill();
    placeFinds([sentFinds], Source.SentScouts);
    sentFinds = [];
    noteOwnCoverage(clock.now()); // our received and sent items are now all in History
  };
  c.socket.on(
    'locationInfo',
    safe((packet) => {
      if (!isCurrent() || !scoutsRequested) return;
      for (const entry of packet.locations) {
        // In a LocationInfo packet `player` is the slot the item belongs to (the receiver).
        if (!checkedLocations.has(entry.location) || entry.player === selfSlot) continue;
        recordSent(entry.location, entry.flags);
        sentFinds.push({
          finder: selfSlot,
          receiver: entry.player,
          item: entry.item,
          location: entry.location,
          flags: entry.flags,
        });
      }
      scoutsPending -= packet.locations.length;
      if (scoutsPending <= 0) {
        scoutsRequested = false;
        finishSent();
      }
    }),
  );

  const backfillSent = () => {
    const checked = [...checkedLocations];
    sentFinds = [];
    if (checked.length === 0) {
      finishSent();
      return;
    }
    scoutsRequested = true;
    scoutsPending = checked.length;
    try {
      for (let i = 0; i < checked.length; i += SCOUT_CHUNK) {
        // create_as_hint 0: look only, never create hints.
        c.socket.send({ cmd: 'LocationScouts', locations: checked.slice(i, i + SCOUT_CHUNK), create_as_hint: 0 });
      }
    } catch (error) {
      scoutsRequested = false;
      if (isCurrent()) pushClientMessage('error', `Could not load the items you sent: ${describeError(error)}`);
    }
  };

  // Backfill from the website tracker: it lists every player's received items, so it also has the
  // finds between other players that were made while we were not connected, which the game
  // connection never replays. Only used when the tracker is this room's: a tracker for another
  // room (say an earlier seed with the same players) would put wrong finds in the History.
  let trackerImportReady = false;
  const importTrackerFinds = safe((chains: TrackerChains) => {
    if (!isCurrent() || !trackerImportReady || chains.length === 0) return;

    // What we received is known exactly, so check the tracker's copy of it. A little lag is normal
    // (the tracker can be a couple of minutes behind); a different room disagrees almost entirely.
    // With nothing received, there is nothing to compare, so fall back to who plays what.
    // Nothing is tolerated in a short list; a long one may be a little ahead of us.
    const mine = chains.flat().filter((find) => find.receiver === selfSlot);
    const unknown = mine.filter((find) => !receivedKeys.has(`${find.finder}-${find.location}`)).length;
    const verified = mine.length > 0 ? unknown <= Math.floor(mine.length * 0.02) : rosterCheck() === 'match';
    if (!verified) return;

    placeFinds(chains, Source.Tracker);
    noteTeamCoverage(clock.now()); // after placing: these estimates use what was known before
  });

  const updatePoints = safe(() => {
    if (isCurrent() && c.authenticated) {
      setHintPoints({ points: c.room.hintPoints, cost: c.room.hintCost, perCheck: c.room.locationCheckPoints });
    }
  });
  c.room.on('hintPointsUpdated', updatePoints);
  c.room.on('hintCostUpdated', updatePoints);
  c.room.on('locationCheckPointsUpdated', updatePoints);

  // The socket only emits "disconnected" once the connection was fully established
  // (RoomInfo received). A failure before that makes login() reject with the reason.
  c.socket.on(
    'disconnected',
    safe(() => {
      rejectDropped(new Dropped());
      if (!isCurrent()) return;
      endHistorySession(clock.now()); // from here on, finds are no longer seen live
      releaseConnectionLost();
      if (quiet) return;
      setStatus('closed');
      pushClientMessage('error', 'Disconnected from server.');
    }),
  );

  // The tag goes in at login because adding it later makes the server announce a tag change to the
  // whole room. The library adds TextOnly itself.
  const login = c.login(url.trim(), slot, '', { password, tags: ['DeathLink'] });
  login.catch(() => {}); // if the race below is lost, don't leave an unhandled rejection

  try {
    // login() keeps waiting (until its own timeout) if the socket drops mid-handshake,
    // so race it against the disconnect.
    await Promise.race([login, dropped]);
    if (!isCurrent()) {
      // The user disconnected (or reconnected) while we were still logging in.
      c.socket.disconnect();
      return;
    }

    setStatus('connected');
    setServerPort(portFromAddress(url));
    setIdentity({ name: c.name, game: c.game, team: selfTeam });
    pushClientMessage('client', `Connected as "${c.name}" (${c.game}).`);
    updatePoints();

    const people = buildPeople(c, selfTeam);
    const slots = [...people.keys()].filter((id) => id > 0).sort((a, b) => a - b);
    setRoster(
      slots.map((id) => {
        const info = people.get(id)!;
        return { slot: id, name: info.name, game: info.game, isMe: id === selfSlot, isGroup: info.isGroup };
      }),
    );
    backfillSent();
    // Worlds with deferred entrances read the entrances found so far from data storage.
    onEntranceKeys((keys) => void watchStorage(c, keys, isCurrent));
    const entranceKeys = logicDetails()?.entranceKeys ?? [];
    if (entranceKeys.length > 0) void watchStorage(c, entranceKeys, isCurrent);
    trackerImportReady = true;
    setTrackerFindsListener(importTrackerFinds);
    importTrackerFinds(getTrackerFinds());
    void loadHints(c, selfTeam, selfSlot, slots, isCurrent);
    void loadClientStatuses(
      c,
      selfTeam,
      slots.filter((id) => !people.get(id)!.isGroup),
      isCurrent,
    );
  } catch (error) {
    if (error instanceof Dropped) return; // already reported by the "disconnected" handler
    if (!isCurrent()) {
      c.socket.disconnect();
      return;
    }
    quiet = true;
    setStatus('closed');
    pushClientMessage('error', describeError(error));
    // The server keeps the socket open after a refusal, so close it ourselves.
    c.socket.disconnect();
  }
}

export function disconnect() {
  const c = client;
  if (!c) return;
  client = undefined; // from here on, every callback of this client sees it is stale
  endHistorySession(clock.now());
  releaseConnectionLost();
  setStatus('closed');
  setHintPoints(undefined);
  pushClientMessage('client', 'Disconnected.');
  c.socket.disconnect();
}

/** Result of trying to send what the user typed. */
export type SendResult = 'sent' | 'not-connected' | 'client-command';

/**
 * Send chat or a `!command` (for example `!hint Item Name`) to the room.
 * `/commands` belong to the official client and are not implemented, so they are
 * kept local instead of being broadcast to everyone as chat.
 */
export function sendText(input: string): SendResult {
  const text = input.trim();
  if (!text) return 'not-connected';

  if (text.startsWith('/')) {
    pushClientMessage('client', 'Client-side "/" commands are not supported yet. Use "!" commands, for example !help.');
    return 'client-command';
  }

  const c = client;
  if (!c || !c.authenticated) return 'not-connected';
  try {
    c.socket.send({ cmd: 'Say', text });
    return 'sent';
  } catch (error) {
    pushClientMessage('error', `Could not send: ${describeError(error)}`);
    return 'not-connected';
  }
}

// --- Releasing locations (the Release tab; see state/release.ts) ---------------------

/** Log in as the server's admin. The server masks the password in the line it shows the room. */
export function adminLogin(password: string): SendResult {
  return sendText(`!admin login ${password}`);
}

/**
 * The locations of another slot's game, by name. This is the game's whole list: the server does
 * not say which of them are in that player's world or already checked. (For our own slot, use
 * `slotChecks()`, which is exact.)
 */
export function gameLocations(slot: number): ReleasableLocation[] {
  const game = client?.players.slots[slot]?.game;
  const table = game === undefined ? undefined : client?.package.findPackage(game)?.locationTable;
  return Object.entries(table ?? {}).map(([name, id]) => ({ id, name, checked: false }));
}

/** Release these locations of a slot, one admin command at a time. Progress is in `releaseRun()`. */
export function releaseLocations(slot: number, player: string, list: ParsedList) {
  const c = client;
  // The server looks players up by slot name; `player` may be an alias and is only for display.
  const slotName = c?.players.slots[slot]?.name;
  if (!c?.authenticated || slotName === undefined) return;
  startRelease({
    slot,
    slotName,
    player,
    locations: list.matched,
    unknown: list.unknown,
    send: (text) => void c.socket.send({ cmd: 'Say', text }),
  });
}

// --- Internals ----------------------------------------------------------------

// Drop our reference first so the old client's handlers see it is no longer current.
function teardown() {
  const old = client;
  client = undefined;
  setTrackerFindsListener(undefined);
  onEntranceKeys(undefined);
  endHistorySession(clock.now());
  releaseConnectionLost();
  old?.socket.disconnect();
}

function describeError(error: unknown): string {
  if (error instanceof LoginError) {
    return `Login refused: ${error.errors.join(', ') || 'no reason given'}`;
  }
  if (error instanceof Error) {
    return `${error.name}: ${error.message}`;
  }
  return String(error);
}

// --- Messages -----------------------------------------------------------------

function toSpans(nodes: MessageNode[], fallback: string, selfTeam: number, selfSlot: number): Span[] {
  try {
    return nodes.map((node) => nodeToSpan(node, selfTeam, selfSlot));
  } catch {
    return [{ text: fallback, cls: '' }];
  }
}

function nodeToSpan(node: MessageNode, selfTeam: number, selfSlot: number): Span {
  switch (node.type) {
    case 'player': {
      const mine = node.player.slot === selfSlot && node.player.team === selfTeam;
      return { text: node.text, cls: mine ? 'p-self' : 'p-other' };
    }
    case 'item':
      return { text: node.text, cls: itemClass(node.item.flags) };
    case 'location':
      return { text: node.text, cls: 'loc' };
    case 'color':
      // The reference client allows several codes in one value, separated by ";".
      return { text: node.text, cls: String(node.color).split(';').map((code) => `c-${code}`).join(' ') };
    default:
      return { text: node.text, cls: node.type === 'entrance' ? 'entrance' : '' };
  }
}

// --- Hints --------------------------------------------------------------------

/** Wait this long after a hint update for more to arrive before rebuilding the table. */
const HINT_REBUILD_DELAY_MS = 50;

/**
 * Subscribe to the hint list of every slot, so the table shows the whole room's hints and not
 * only the ones involving us. The server stores each hint under both players it involves,
 * and every update carries that slot's complete list, so we keep the latest list per slot
 * and rebuild the merged table from them.
 */
async function loadHints(c: Client, team: number, selfSlot: number, slots: number[], isCurrent: () => boolean) {
  const keyFor = (slot: number) => `_read_hints_${team}_${slot}`;
  const slotForKey = new Map(slots.map((slot) => [keyFor(slot), slot]));
  const latest = new Map<number, API.NetworkHint[]>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const rebuild = () => {
    timer = undefined;
    if (!isCurrent()) return;
    try {
      const people = buildPeople(c, team);
      const merged = new Map<string, API.NetworkHint>();
      for (const [slot, list] of latest) {
        for (const hint of list) {
          const id = hintId(hint);
          // Both involved players hold a copy. The receiver's copy is authoritative: only the
          // receiver can change a hint's status, so a stale finder-side copy must not win.
          if (!merged.has(id) || slot === hint.receiving_player) merged.set(id, hint);
        }
      }
      replaceHints([...merged.values()].map((hint) => toHintRow(c, people, selfSlot, hint)));
    } catch (error) {
      console.error('could not convert hints', error);
    }
  };

  const store = (key: string, value: unknown) => {
    const slot = slotForKey.get(key);
    if (slot !== undefined) latest.set(slot, Array.isArray(value) ? (value as API.NetworkHint[]) : []);
  };

  const keys = slots.map(keyFor);
  try {
    const data = (await c.storage.notify(keys, (key, value) => {
      store(key, value);
      if (isCurrent() && timer === undefined) timer = setTimeout(rebuild, HINT_REBUILD_DELAY_MS);
    })) as Record<string, unknown>;
    for (const key of keys) store(key, data[key]);
    if (timer !== undefined) clearTimeout(timer);
    rebuild();
  } catch (error) {
    if (isCurrent()) pushClientMessage('error', `Could not load hints: ${describeError(error)}`);
  }
}

/** The library types these awkwardly (`remaining` in particular); the Stats tab just wants numbers. */
function toPermissions(table: API.PermissionTable) {
  return { release: Number(table.release), collect: Number(table.collect), remaining: Number(table.remaining) };
}

/**
 * Subscribe to every player's connection state (`_read_client_status_{team}_{slot}`): 0 when
 * the slot has no client connected, 5 once any client is connected (a text client counts, so it
 * does not mean the game is running), 10 ready, 20 playing, 30 goal reached (permanent).
 */
async function loadClientStatuses(c: Client, team: number, slots: number[], isCurrent: () => boolean) {
  const keyFor = (slot: number) => `_read_client_status_${team}_${slot}`;
  const slotForKey = new Map(slots.map((slot) => [keyFor(slot), slot]));
  const statuses: Record<number, number> = {};

  const apply = (key: string, value: unknown) => {
    const slot = slotForKey.get(key);
    if (slot === undefined) return;
    statuses[slot] = typeof value === 'number' ? value : 0;
  };

  const keys = slots.map(keyFor);
  try {
    const data = (await c.storage.notify(keys, (key, value) => {
      apply(key, value);
      if (isCurrent()) setClientStatuses({ ...statuses });
    })) as Record<string, unknown>;
    for (const key of keys) apply(key, data[key]);
    if (isCurrent()) setClientStatuses({ ...statuses });
  } catch (error) {
    if (isCurrent()) pushClientMessage('error', `Could not load player statuses: ${describeError(error)}`);
  }
}

/** Watch data storage keys the logic asked for, and pass their values (now and on every change) on. */
async function watchStorage(c: Client, keys: readonly string[], isCurrent: () => boolean) {
  try {
    const data = (await c.storage.notify([...keys], (key, value) => {
      if (isCurrent()) setLogicStorage(key, value);
    })) as Record<string, unknown>;
    if (!isCurrent()) return;
    for (const key of keys) if (data[key] !== undefined && data[key] !== null) setLogicStorage(key, data[key]);
  } catch (error) {
    if (isCurrent()) pushClientMessage('error', `Could not load the entrances found so far: ${describeError(error)}`);
  }
}

/** A location belongs to exactly one slot, so (finder, location) identifies a hint. */
function hintId(hint: API.NetworkHint): string {
  return `${hint.finding_player}-${hint.location}`;
}


interface PlayerInfo {
  name: string;
  game: string;
  /** An item-links group rather than a real player. */
  isGroup: boolean;
}

/**
 * Build a slot -> name/game lookup once per rebuild. Aliases come from the player list;
 * slot_info covers every slot (including item links and groups) and gives the game, which
 * is required to resolve item and location names.
 */
function buildPeople(c: Client, team: number): Map<number, PlayerInfo> {
  const people = new Map<number, PlayerInfo>();
  for (const [slot, info] of Object.entries(c.players.slots)) {
    people.set(Number(slot), { name: info.name, game: info.game, isGroup: info.type === slotTypes.group });
  }
  try {
    // `teams` rebuilds every Player object on each access, so read it once.
    for (const player of c.players.teams[team] ?? []) {
      try {
        const isGroup = people.get(player.slot)?.isGroup ?? false;
        people.set(player.slot, { name: player.alias, game: player.game, isGroup });
      } catch {
        // an empty entry (slot 0 has no real player); keep the slot_info value
      }
    }
  } catch {
    // keep the slot_info values
  }
  return people;
}

/**
 * Where an estimated History row came from, weakest first: the sent-items scouts (no useful
 * order), our own received items (exact order, ours only), the website tracker (exact order for
 * every receiver).
 */
const Source = { SentScouts: 0, OwnReceived: 1, Tracker: 2 } as const;
type Source = (typeof Source)[keyof typeof Source];

/** An item in a location: shared by hints and by the history of found items. */
interface Find {
  /** Slot whose world holds the location. */
  finder: number;
  /** Slot the item is for. */
  receiver: number;
  item: number;
  location: number;
  flags: number;
}

/** Resolve a find's player and item names. Used by both the hint table and the history. */
function describeFind(c: Client, people: Map<number, PlayerInfo>, selfSlot: number, find: Find) {
  const who = (slot: number): PlayerInfo =>
    people.get(slot) ?? { name: slot === 0 ? 'Archipelago' : `Slot ${slot}`, game: 'Archipelago', isGroup: false };
  const finder = who(find.finder);
  const receiver = who(find.receiver);
  return {
    id: `${find.finder}-${find.location}`,
    // An item id belongs to the receiving player's game, a location id to the finder's.
    itemName: c.package.lookupItemName(receiver.game, find.item, true),
    itemFlags: find.flags,
    locationName: c.package.lookupLocationName(finder.game, find.location, true),
    finderSlot: find.finder,
    finderName: finder.name,
    finderGame: finder.game,
    receiverSlot: find.receiver,
    receiverName: receiver.name,
    receiverGame: receiver.game,
    forMe: find.receiver === selfSlot,
    fromMe: find.finder === selfSlot,
  };
}

type Described = ReturnType<typeof describeFind>;

/** Lower-cased text the search boxes look in. */
function searchText(base: Described, ...extra: string[]): string {
  return [base.itemName, base.locationName, base.finderName, base.finderGame, base.receiverName, base.receiverGame, ...extra]
    .join('\u0000')
    .toLowerCase();
}

function toHintRow(
  c: Client,
  people: Map<number, PlayerInfo>,
  selfSlot: number,
  hint: API.NetworkHint,
): HintRow {
  const base = describeFind(c, people, selfSlot, {
    finder: hint.finding_player,
    receiver: hint.receiving_player,
    item: hint.item,
    location: hint.location,
    flags: hint.item_flags ?? 0,
  });
  const entrance = hint.entrance ?? '';

  return {
    ...base,
    locationId: hint.location,
    entrance,
    found: hint.found,
    status: Number(hint.status ?? 0),
    search: searchText(base, entrance),
  };
}

function toHistoryRow(
  c: Client,
  people: Map<number, PlayerInfo>,
  selfSlot: number,
  find: Find,
  time: RowTime,
): NewHistoryRow {
  const base = describeFind(c, people, selfSlot, find);
  return { ...base, ...time, itemId: find.item, locationId: find.location, search: searchText(base) };
}
