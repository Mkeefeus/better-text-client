import { createSignal } from 'solid-js';

// Checks the user hid on the Checks tab (right-click > Hide), saved per room and slot
// (`${seed}|${team}|${slot}`, like History) so they stay hidden across restarts and never leak
// into another room. The connection opens the room's set in its `connected` handler.

const STORAGE_KEY = 'better-text-client.hidden-checks';
/** Rooms kept; the least recently opened is dropped past this. */
const MAX_ROOMS = 20;

let roomKey: string | undefined;
const [hiddenChecks, setHiddenChecks] = createSignal<ReadonlySet<number>>(new Set());
export { hiddenChecks };

/** Show hidden checks in the list (dimmed) instead of leaving them out. Not saved. */
export const [showHiddenChecks, setShowHiddenChecks] = createSignal(false);

/** In memory when there is no localStorage (tests) or it fails. */
let memory: Record<string, number[]> = {};

function readAll(): Record<string, number[]> {
  try {
    if (typeof localStorage === 'undefined') return memory;
    const parsed: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const result: Record<string, number[]> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (Array.isArray(value)) result[key] = value.filter((id): id is number => Number.isInteger(id));
    }
    return result;
  } catch {
    return {};
  }
}

function writeAll(all: Record<string, number[]>) {
  memory = all;
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(STORAGE_KEY, JSON.stringify(all));
  } catch {
    // not saved; it still works for this run
  }
}

/** Load the hidden checks of a room and slot, and remember it as the most recently used. */
export function openHiddenChecks(key: string) {
  roomKey = key;
  const all = readAll();
  const ids = all[key] ?? [];
  setHiddenChecks(new Set(ids));
  if (key in all) {
    // Re-insert so it counts as the most recently used.
    delete all[key];
    all[key] = ids;
    writeAll(all);
  }
}

function store(ids: ReadonlySet<number>) {
  setHiddenChecks(ids);
  if (roomKey === undefined) return;
  const all = readAll();
  delete all[roomKey];
  if (ids.size > 0) all[roomKey] = [...ids];
  const keys = Object.keys(all);
  for (const key of keys.slice(0, Math.max(0, keys.length - MAX_ROOMS))) delete all[key];
  writeAll(all);
}

/** Unhide every one of these that is hidden (checked locations are never hidden). */
export function unhideChecks(ids: Iterable<number>) {
  const current = hiddenChecks();
  if (current.size === 0) return;
  const next = new Set(current);
  for (const id of ids) next.delete(id);
  if (next.size !== current.size) store(next);
}

export function setCheckHidden(id: number, hidden: boolean) {
  const current = hiddenChecks();
  if (current.has(id) === hidden) return;
  const next = new Set(current);
  if (hidden) next.add(id);
  else next.delete(id);
  store(next);
}
