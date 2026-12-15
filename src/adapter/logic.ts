// Drives the logic helper: Universal Tracker's engine, run through the user's own Archipelago
// install by the Rust side (src-tauri/src/logic.rs) as a long-running process that answers JSON
// lines (src-tauri/helper/better_text_client_logic/__init__.py describes them).
//
// Flow: start the helper (Archipelago loads every installed world first, about 10 s), wait for
// "ready", then for each connection send one `init` with the slot, and `update`s with the full
// current state (every item received, every missing location) whenever it changes. Updates are
// never deltas, so a restarted helper only needs init plus one update. One update is in flight at
// a time; changes meanwhile are folded into the next one. Every request carries a new id and only
// the answer to the latest init or update is used, so answers for an earlier connection or a
// dead helper are dropped.

import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { open } from '@tauri-apps/plugin-dialog';
import {
  archipelagoPath,
  logicDetails,
  logicEnabled,
  logicItems,
  logicMissing,
  logicSlot,
  logicStatus,
  logicStorage,
  onLogicInput,
  setArchipelagoPath,
  setLogicDetails,
  setLogicEnabled,
  setLogicResult,
  setLogicStatus,
} from '../state/logic';
import type { LogicDetails, LogicInputChange, LogicStatus } from '../state/logic';

/** How the driver reaches the helper. The desktop app's is below; tests pass their own. */
export interface LogicTransport {
  /** False outside the desktop app (a plain browser during development). */
  available: boolean;
  /** An Archipelago install in the usual places, or null. */
  find(): Promise<string | null>;
  /** Check a folder the user chose; resolves to the install folder, rejects with the reason. */
  check(path: string): Promise<string>;
  /** Ask the user for a folder. Null if they cancel. */
  pickFolder(): Promise<string | null>;
  /** Install and start the helper; resolves to the run number its events carry. */
  start(path: string): Promise<number>;
  send(run: number, line: string): Promise<void>;
  stop(): Promise<void>;
  /** Called once: where the helper's answers and its end go. */
  listen(onMessage: (run: number, data: string) => void, onExit: (run: number, code: number | null, tail: string[]) => void): void;
}

/** The desktop app's: Tauri commands and events (src-tauri/src/logic.rs). Nothing is called until used. */
function tauriTransport(): LogicTransport {
  const available = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
  return {
    available,
    find: () => invoke<string | null>('logic_find'),
    check: (path) => invoke<string>('logic_check', { path }),
    pickFolder: async () => {
      const picked = await open({ directory: true, title: 'Choose the folder Archipelago is installed in' });
      return typeof picked === 'string' ? picked : null;
    },
    start: (path) => invoke<number>('logic_start', { path }),
    send: (run, line) => invoke<void>('logic_send', { run, line }),
    stop: () => invoke<void>('logic_stop'),
    listen: (onMessage, onExit) => {
      if (!available) return;
      void listen<{ run: number; data: string }>('logic-message', ({ payload }) => onMessage(payload.run, payload.data));
      void listen<{ run: number; code: number | null; tail: string[] }>('logic-exit', ({ payload }) =>
        onExit(payload.run, payload.code, payload.tail),
      );
    },
  };
}

let transport: LogicTransport | undefined;
let listening = false;

function getTransport(): LogicTransport {
  transport ??= tauriTransport();
  if (!listening) {
    listening = true;
    transport.listen(onMessage, onExit);
  }
  return transport;
}

// --- The helper's state ------------------------------------------------------------

/** The current helper's run number, once started. */
let run: number | undefined;
/** Bumped by every start and stop, so a start that finishes late knows it was superseded. */
let startToken = 0;
/** Answers that arrived for a run before its start() resolved. */
let early: [number, string][] = [];
let ready = false;
/**
 * Archipelago opens its own window, and keeps running, when it cannot find the helper to run. So a
 * helper that has not said anything by now is given up on and stopped. Starting takes about 10 s
 * (every installed world is loaded first), and longer with many worlds.
 */
const START_TIMEOUT_MS = 90_000;
let startTimeoutMs = START_TIMEOUT_MS;
let startTimer: ReturnType<typeof setTimeout> | undefined;
let trackerVersion = '';
let nextId = 1;
/** The latest init sent, and the connection it was for. */
let initId: number | undefined;
let initConnection: number | undefined;
/** The connection whose init succeeded: updates only go out for it. */
let initedConnection: number | undefined;
let updateInFlight: number | undefined;
let updateDirty = false;
let gameName = '';

function status(phase: LogicStatus['phase'], message: string, detail?: string, warning?: string) {
  setLogicStatus({ phase, message, detail, warning });
}

function clearStartTimer() {
  if (startTimer !== undefined) clearTimeout(startTimer);
  startTimer = undefined;
}

function forgetRun() {
  clearStartTimer();
  run = undefined;
  ready = false;
  early = [];
  initId = undefined;
  initConnection = undefined;
  initedConnection = undefined;
  updateInFlight = undefined;
  updateDirty = false;
}

function send(request: Record<string, unknown>) {
  const current = run;
  if (current === undefined || !transport) return;
  transport.send(current, JSON.stringify(request)).catch((error) => {
    if (run === current) status('failed', `Could not talk to the helper: ${describe(error)}`);
  });
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// --- Public API -------------------------------------------------------------------

/** At app start: listen to the connection, and start the helper again if it was on last time. */
export function initLogic() {
  onLogicInput(onInput);
  if (!getTransport().available) {
    status('unavailable', 'In-logic tracking needs the desktop app.');
    return;
  }
  if (logicEnabled()) void startHelper();
}

/** Turn in-logic tracking on (remembered) and start it. */
export async function enableLogic() {
  setLogicEnabled(true);
  await startHelper();
}

/** Turn it off (remembered) and stop the helper. */
export async function disableLogic() {
  setLogicEnabled(false);
  await stopHelper();
  setLogicResult(undefined);
  setLogicDetails(undefined);
  status('off', '');
}

/** Start the helper again (after it stopped or failed). */
export async function restartLogic() {
  await startHelper();
}

/** Let the user point at their Archipelago install, then start with it if tracking is on. */
export async function chooseArchipelagoFolder() {
  const t = getTransport();
  if (!t.available) return;
  let picked: string | null;
  try {
    picked = await t.pickFolder();
  } catch (error) {
    status('not-found', `Could not open the folder picker: ${describe(error)}`);
    return;
  }
  if (!picked) return;
  try {
    setArchipelagoPath(await t.check(picked));
  } catch (error) {
    status('not-found', describe(error));
    return;
  }
  if (logicEnabled()) await startHelper();
  else status('off', '');
}

// --- Lifecycle --------------------------------------------------------------------

async function startHelper() {
  const t = getTransport();
  if (!t.available) {
    status('unavailable', 'In-logic tracking needs the desktop app.');
    return;
  }
  await stopHelper();
  const token = ++startToken;
  setLogicResult(undefined);
  setLogicDetails(undefined);

  let path = archipelagoPath();
  if (!path) {
    status('starting', 'Looking for Archipelago…');
    try {
      path = await t.find();
    } catch {
      path = null;
    }
    if (token !== startToken) return;
    if (path) setArchipelagoPath(path);
  }
  if (!path) {
    status('not-found', 'Archipelago was not found. Choose the folder it is installed in.');
    return;
  }

  status('starting', 'Starting Archipelago (it loads every installed world first, this takes a few seconds)…');
  try {
    const started = await t.start(path);
    if (token !== startToken) return;
    run = started;
    startTimer = setTimeout(() => {
      startTimer = undefined;
      if (token !== startToken || run !== started) return;
      void stopHelper().then(() => {
        if (token + 1 !== startToken) return; // something else started or stopped it meanwhile
        status(
          'failed',
          `Archipelago did not start the helper within ${Math.round(startTimeoutMs / 1000)} seconds. If an Archipelago window opened, close it, and check that better_text_client_logic.apworld is in Archipelago's custom_worlds folder.`,
        );
      });
    }, startTimeoutMs);
  } catch (error) {
    if (token !== startToken) return;
    status('failed', describe(error));
    return;
  }
  const waiting = early.filter(([r]) => r === run);
  early = [];
  for (const [r, data] of waiting) onMessage(r, data);
}

async function stopHelper() {
  startToken++;
  const wasRunning = run !== undefined;
  forgetRun();
  if (wasRunning && transport) {
    try {
      await transport.stop();
    } catch {
      // it is gone either way
    }
  }
}

// --- Requests ---------------------------------------------------------------------

function sendInit() {
  const slot = logicSlot();
  if (!ready || run === undefined) return;
  initedConnection = undefined;
  updateInFlight = undefined;
  updateDirty = false;
  setLogicResult(undefined);
  setLogicDetails(undefined);
  if (!slot) {
    initId = undefined;
    initConnection = undefined;
    status('waiting', `Ready (Universal Tracker ${trackerVersion}). Connect to a room to see what is in logic.`);
    return;
  }
  initId = nextId++;
  initConnection = slot.connection;
  gameName = slot.game;
  status('loading', `Setting up ${slot.game} for ${slot.slotName}…`);
  send({
    cmd: 'init',
    id: initId,
    game: slot.game,
    slot: slot.slot,
    team: slot.team,
    slot_name: slot.slotName,
    slot_data: slot.slotData ?? {},
    checksum: slot.checksum ?? null,
  });
}

function requestUpdate() {
  const slot = logicSlot();
  if (!ready || run === undefined || !slot || initedConnection !== slot.connection) return;
  if (updateInFlight !== undefined) {
    updateDirty = true;
    return;
  }
  updateInFlight = nextId++;
  send({ cmd: 'update', id: updateInFlight, items: logicItems(), missing: logicMissing() });
}

function onInput(change: LogicInputChange) {
  switch (change.kind) {
    case 'slot':
      sendInit();
      break;
    case 'items':
    case 'missing':
      requestUpdate();
      break;
    case 'storage': {
      const slot = logicSlot();
      if (!slot || initedConnection !== slot.connection) return;
      send({ cmd: 'entrance', id: nextId++, key: change.key, value: logicStorage(change.key) ?? null });
      requestUpdate();
      break;
    }
  }
}

// --- Answers ----------------------------------------------------------------------

interface Answer {
  type: string;
  id?: number;
  ok?: boolean;
  error?: string;
  reason?: string;
  trace?: string;
  tracker?: string;
  regions?: Record<string, string>;
  aliases?: Record<string, string>;
  excluded?: number[];
  entrance_keys?: string[];
  glitches?: boolean;
  checksum_mismatch?: boolean;
  ut_support?: boolean | null;
  in_logic?: number[];
  glitched?: number[];
  errors?: string[];
}

const numberMap = (record: Record<string, string> | undefined) =>
  new Map(Object.entries(record ?? {}).map(([id, value]) => [Number(id), value]));

function onMessage(runNumber: number, data: string) {
  if (run === undefined && runNumber > 0) {
    // start() has not resolved yet; keep it until it does.
    early.push([runNumber, data]);
    return;
  }
  if (runNumber !== run) return;
  let answer: Answer;
  try {
    answer = JSON.parse(data) as Answer;
  } catch {
    return;
  }
  clearStartTimer(); // it is running our code: the launcher did find the helper

  switch (answer.type) {
    case 'ready':
      ready = true;
      trackerVersion = answer.tracker ?? '';
      sendInit();
      break;
    case 'fatal':
      ready = false;
      status('failed', answer.error ?? 'The helper could not start.');
      break;
    case 'init': {
      if (answer.id !== initId) return;
      const slot = logicSlot();
      if (!slot || slot.connection !== initConnection) return;
      if (!answer.ok) {
        status('failed', answer.error ?? `Universal Tracker cannot track ${gameName}.`, answer.trace);
        return;
      }
      const details: LogicDetails = {
        regions: numberMap(answer.regions),
        aliases: numberMap(answer.aliases),
        excluded: new Set(answer.excluded ?? []),
        entranceKeys: answer.entrance_keys ?? [],
        glitches: answer.glitches ?? false,
        checksumMismatch: answer.checksum_mismatch ?? false,
        utSupport: answer.ut_support ?? null,
      };
      initedConnection = slot.connection;
      setLogicDetails(details);
      // Found entrances that arrived before the world was set up.
      for (const key of details.entranceKeys) {
        const value = logicStorage(key);
        if (value !== undefined) send({ cmd: 'entrance', id: nextId++, key, value });
      }
      status('ready', readyMessage(), undefined, readyWarning(details));
      requestUpdate();
      break;
    }
    case 'update': {
      if (answer.id !== updateInFlight) return;
      updateInFlight = undefined;
      if (answer.ok) {
        setLogicResult({
          inLogic: new Set(answer.in_logic ?? []),
          glitched: new Set(answer.glitched ?? []),
          errors: answer.errors ?? [],
        });
        if (logicStatus().phase !== 'ready') status('ready', readyMessage(), undefined, readyWarning(logicDetails()));
      } else {
        // The numbers shown must never outlive a failure: they would sit next to the error as if current.
        setLogicResult(undefined);
        status('failed', answer.error ?? 'Universal Tracker could not work out the logic.', answer.trace);
      }
      if (updateDirty) {
        updateDirty = false;
        requestUpdate();
      }
      break;
    }
    case 'entrance':
      if (answer.ok === false) console.warn('found entrance not applied', answer.error);
      break;
    default:
      if (answer.ok === false) console.warn('logic helper', answer.error);
  }
}

function readyMessage(): string {
  return `Universal Tracker ${trackerVersion} is tracking ${gameName}.`;
}

/**
 * Why a working answer can still be wrong, or undefined. A world without Universal Tracker support
 * is tracked from a fresh generation of its own, so anything a generation rolls (random YAML
 * options, shuffled layouts) is invisible to it. It is a warning, not a verdict: such a world with
 * deterministic logic comes out right.
 */
function readyWarning(details: LogicDetails | undefined): string | undefined {
  const warnings: string[] = [];
  if (details?.checksumMismatch) {
    warnings.push(`The installed ${gameName} world is not the version this room was made with.`);
  }
  if (details?.utSupport === false) {
    warnings.push(`${gameName} has no Universal Tracker support, so this can be wrong if your YAML uses random options.`);
  }
  return warnings.length > 0 ? warnings.join(' ') : undefined;
}

function onExit(runNumber: number, code: number | null, tail: string[]) {
  if (runNumber !== run) return;
  const failed = logicStatus().phase === 'failed';
  forgetRun();
  setLogicResult(undefined); // it no longer follows what happens
  const detail = tail.slice(-12).join('\n');
  if (failed) {
    const current = logicStatus();
    status('failed', current.message, current.detail ?? detail);
  } else {
    status('stopped', `The helper stopped${code === null ? '' : ` (exit code ${code})`}.`, detail);
  }
}

/** For tests: how long to wait for the helper to say anything. */
export function setLogicStartTimeoutForTests(ms: number) {
  startTimeoutMs = ms;
}

/** For tests: use this transport, and start from a clean slate. */
export function setLogicTransportForTests(fake: LogicTransport) {
  transport = fake;
  listening = false;
  startToken++;
  forgetRun();
  nextId = 1;
  onLogicInput(onInput);
  getTransport();
}
