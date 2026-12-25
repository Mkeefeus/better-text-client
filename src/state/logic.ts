import { createSignal } from 'solid-js';
import type { SortDir } from './filtering';
import { unhideChecks } from './hiddenChecks';

// The Checks tab: every location of the connected slot, and which of the missing ones are in
// logic. "In logic" comes from Universal Tracker, run through the user's own Archipelago install
// (adapter/logic.ts drives it, src-tauri/src/logic.rs runs it).
//
// Two kinds of state live here:
// - the inputs the logic needs, written by the connection (adapter/archipelago.ts) and read by
//   the logic driver: who we are, the slot data, every item received (by position) and the
//   missing locations. A listener, not an effect, tells the driver about changes, because the
//   tests run Solid's server build, where effects do not run;
// - what the UI shows: the slot's locations, the logic's answer and its status, and the tab's
//   filter and sort, kept here so they survive switching tabs.

/** An item as the server sends it, in NetworkItem order: [item, location, player, flags]. */
export type NetworkItemTuple = readonly [number, number, number, number];

export interface LogicSlot {
  /** A new number for every connection, so an answer for an earlier one is recognised. */
  connection: number;
  game: string;
  slot: number;
  team: number;
  /** The slot's name as the server knows it (Universal Tracker looks YAMLs up by it). */
  slotName: string;
  slotData: unknown;
  /** The server's data package checksum for the game, to warn when the local world differs. */
  checksum?: string;
}

export type LogicInputChange = { kind: 'slot' } | { kind: 'items' } | { kind: 'missing' } | { kind: 'storage'; key: string };

let connections = 0;
let slot: LogicSlot | undefined;
const items: NetworkItemTuple[] = [];
const missing = new Set<number>();
const storage = new Map<string, unknown>();
let inputListener: ((change: LogicInputChange) => void) | undefined;

/** One listener: the logic driver. */
export function onLogicInput(listener: ((change: LogicInputChange) => void) | undefined) {
  inputListener = listener;
}

export function logicSlot(): LogicSlot | undefined {
  return slot;
}

/** Everything received so far, in the server's order. Gaps (if the server skipped ahead) are left out. */
export function logicItems(): NetworkItemTuple[] {
  return items.filter((item) => item !== undefined);
}

export function logicMissing(): number[] {
  return [...missing];
}

export function logicStorage(key: string): unknown {
  return storage.get(key);
}

// --- The slot's locations (the list on the Checks tab) ------------------------------

export interface CheckRow {
  id: number;
  name: string;
  checked: boolean;
  /** Lower-cased text the search box looks in. */
  search: string;
}

const [slotChecks, setSlotChecks] = createSignal<readonly CheckRow[]>([]);
export { slotChecks };

/** Forget the previous connection's slot (at the start of a new connection). */
export function clearLogicSlot() {
  slot = undefined;
  items.length = 0;
  missing.clear();
  storage.clear();
  setSlotChecks([]);
  setLogicDetails(undefined);
  setLogicResult(undefined);
  inputListener?.({ kind: 'slot' });
}

/** The connection knows who we are and which of our locations are checked and missing. */
export function beginLogicSlot(
  info: Omit<LogicSlot, 'connection'>,
  checked: readonly number[],
  missingNow: readonly number[],
  locationName: (id: number) => string,
) {
  slot = { ...info, connection: ++connections };
  items.length = 0;
  missing.clear();
  storage.clear();
  for (const id of missingNow) missing.add(id);
  unhideChecks(checked); // checked while away: a hidden check is unhidden once it is done
  const row = (id: number, isChecked: boolean): CheckRow => {
    const name = locationName(id);
    return { id, name, checked: isChecked, search: name.toLowerCase() };
  };
  setSlotChecks([...checked.map((id) => row(id, true)), ...missingNow.map((id) => row(id, false))]);
  setLogicDetails(undefined);
  setLogicResult(undefined);
  inputListener?.({ kind: 'slot' });
}

/** Items received, written by position: index 0 starts over, a resent packet rewrites the same places. */
export function setLogicItems(index: number, received: readonly NetworkItemTuple[]) {
  if (!slot) return;
  if (index === 0) items.length = 0;
  received.forEach((item, offset) => {
    items[index + offset] = item;
  });
  inputListener?.({ kind: 'items' });
}

/** Locations that became checked. */
export function markLogicChecked(ids: readonly number[]) {
  if (!slot) return;
  const fresh = new Set(ids.filter((id) => missing.delete(id)));
  if (fresh.size === 0) return;
  unhideChecks(fresh);
  setSlotChecks((rows) => rows.map((row) => (fresh.has(row.id) ? { ...row, checked: true } : row)));
  inputListener?.({ kind: 'missing' });
}

/** A data storage value the logic asked for (found entrances, for worlds with deferred entrances). */
export function setLogicStorage(key: string, value: unknown) {
  if (!slot) return;
  storage.set(key, value);
  inputListener?.({ kind: 'storage', key });
}

// --- What the logic said ------------------------------------------------------------

/** Facts about the slot from the logic's world, once it is set up. */
export interface LogicDetails {
  /** The region each location is in. */
  regions: ReadonlyMap<number, string>;
  /** Extra names some worlds give their generically named locations. */
  aliases: ReadonlyMap<number, string>;
  /** Locations the player excluded. */
  excluded: ReadonlySet<number>;
  /** Data storage keys with the entrances found so far, for worlds with deferred entrances. */
  entranceKeys: readonly string[];
  /** The world can also tell what is reachable with glitches. */
  glitches: boolean;
  /** The installed world is not the version the room was generated with. */
  checksumMismatch: boolean;
  /**
   * The world carries something made for Universal Tracker (a flag, `interpret_slot_data`, or code
   * that checks `generation_is_fake` / `re_gen_passthrough`). `false` means none was found; `null`
   * that it could not be told.
   */
  utSupport: boolean | null;
}

export interface LogicResult {
  inLogic: ReadonlySet<number>;
  /** Reachable only with glitches. */
  glitched: ReadonlySet<number>;
  /** Problems Universal Tracker reported while working it out. */
  errors: readonly string[];
}

const [logicDetails, setDetailsSignal] = createSignal<LogicDetails | undefined>();
export const [logicResult, setLogicResult] = createSignal<LogicResult | undefined>();
export { logicDetails };

let entranceKeysListener: ((keys: readonly string[]) => void) | undefined;

/** One listener: the connection, which watches these keys in data storage. */
export function onEntranceKeys(listener: ((keys: readonly string[]) => void) | undefined) {
  entranceKeysListener = listener;
}

export function setLogicDetails(details: LogicDetails | undefined) {
  setDetailsSignal(details);
  if (details && details.entranceKeys.length > 0) entranceKeysListener?.(details.entranceKeys);
}

/**
 * Where the logic stands:
 * - `off`: not turned on; `unavailable`: not in the desktop app;
 * - `not-found`: no Archipelago install found or chosen;
 * - `starting`: Archipelago is starting (it loads every installed world first);
 * - `waiting`: running, nothing connected; `loading`: setting up the connected slot;
 * - `ready`: answering; `failed`: it cannot track this slot, or could not start; `stopped`: it ended.
 */
export type LogicPhase = 'off' | 'unavailable' | 'not-found' | 'starting' | 'waiting' | 'loading' | 'ready' | 'failed' | 'stopped';

export interface LogicStatus {
  phase: LogicPhase;
  message: string;
  /** More about a failure (the end of Archipelago's output, a traceback). */
  detail?: string;
  /** While `ready`: why the answer may still be wrong. Shown in place of the message. */
  warning?: string;
}

export const [logicStatus, setLogicStatus] = createSignal<LogicStatus>({ phase: 'off', message: '' });

// --- Settings, kept between runs ----------------------------------------------------------

const ENABLED_KEY = 'better-text-client.logic-enabled';
const PATH_KEY = 'better-text-client.archipelago-path';

function load(key: string): string | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage.getItem(key);
  } catch {
    return null;
  }
}

function save(key: string, value: string | null) {
  try {
    if (typeof localStorage === 'undefined') return;
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // not saved; it still works for this run
  }
}

const [logicEnabled, setEnabledSignal] = createSignal(load(ENABLED_KEY) === '1');
const [archipelagoPath, setPathSignal] = createSignal<string | null>(load(PATH_KEY));
export { archipelagoPath, logicEnabled };

export function setLogicEnabled(enabled: boolean) {
  setEnabledSignal(enabled);
  save(ENABLED_KEY, enabled ? '1' : null);
}

export function setArchipelagoPath(path: string | null) {
  setPathSignal(path);
  save(PATH_KEY, path);
}

// --- The Checks tab's filter and sort ---------------------------------------------------

export type CheckState = 'in-logic' | 'glitched' | 'out-of-logic' | 'unknown' | 'checked';
/** Which rows to show: `open` is every location not yet checked. */
export type ChecksShow = 'open' | 'in-logic' | 'out-of-logic' | 'checked' | 'all';
export type ChecksSortKey = 'status' | 'location' | 'region' | 'item' | 'hint';

export const [checksSearch, setChecksSearch] = createSignal('');
export const [checksShow, setChecksShow] = createSignal<ChecksShow>('open');
export const [checksSortKey, setChecksSortKey] = createSignal<ChecksSortKey>('status');
export const [checksSortDir, setChecksSortDir] = createSignal<SortDir>('asc');
/** Hide what hints say about our locations (the Item and Status columns show "—" for every row). */
export const [checksHideHints, setChecksHideHints] = createSignal(false);

/** A location's state, given the logic's latest answer (or none). */
export function checkState(row: CheckRow, result: LogicResult | undefined): CheckState {
  if (row.checked) return 'checked';
  if (!result) return 'unknown';
  if (result.inLogic.has(row.id)) return 'in-logic';
  if (result.glitched.has(row.id)) return 'glitched';
  return 'out-of-logic';
}

/** Sort order of the states: what can be done now first. */
export const STATE_ORDER: Record<CheckState, number> = {
  'in-logic': 0,
  glitched: 1,
  unknown: 2,
  'out-of-logic': 3,
  checked: 4,
};
