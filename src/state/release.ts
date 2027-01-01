import { createSignal } from 'solid-js';

// The Release tab: send the items of chosen locations, as though they had been checked, with the
// server's admin command `/send_location`. The server takes one location per command and has no
// command for a list, so a list becomes a run of commands, one at a time.
//
// The connection (adapter/archipelago.ts) gives this module a way to send and tells it what the
// server answered; nothing here knows about the library.

// --- Reading the list ------------------------------------------------------------------

export interface ReleasableLocation {
  id: number;
  name: string;
  /** Known only for our own slot; the server does not tell us about the others. */
  checked: boolean;
}

export interface ParsedList {
  matched: ReleasableLocation[];
  /** Lines naming locations that are already checked: nothing to release. */
  checked: string[];
  /** Lines that name no location, or several that differ only in case. */
  unknown: string[];
}

/**
 * Read a list with one location per line: a name or a numeric id. Not split on commas, because
 * location names contain them. Names must match exactly, apart from case: a release cannot be
 * undone, so a near miss is reported, never guessed.
 */
export function parseReleaseList(text: string, locations: readonly ReleasableLocation[]): ParsedList {
  const result: ParsedList = { matched: [], checked: [], unknown: [] };
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length === 0) return result;

  const exact = new Map<string, ReleasableLocation>();
  const byId = new Map<number, ReleasableLocation>();
  /** `null` marks names that differ only in case. */
  const anyCase = new Map<string, ReleasableLocation | null>();
  for (const location of locations) {
    exact.set(location.name, location);
    byId.set(location.id, location);
    const lower = location.name.toLowerCase();
    anyCase.set(lower, anyCase.has(lower) ? null : location);
  }

  const seen = new Set<number>();
  for (const line of lines) {
    const found =
      exact.get(line) ?? anyCase.get(line.toLowerCase()) ?? (/^\d+$/.test(line) ? byId.get(Number(line)) : undefined);
    if (!found) {
      result.unknown.push(line);
    } else if (!seen.has(found.id)) {
      seen.add(found.id);
      if (found.checked) result.checked.push(found.name);
      else result.matched.push(found);
    }
  }
  return result;
}

/**
 * The chat line that releases one location. The id is sent, not the name: the server accepts
 * "close" names, which could release another location. `player` must be the slot name, not the
 * alias; it is quoted for the server's shlex.split.
 */
export function releaseCommand(player: string, locationId: number): string {
  return `!admin /send_location "${player.replace(/["\\]/g, '\\$&')}" ${locationId}`;
}

// --- Admin login -------------------------------------------------------------------------
// Worked out from the server's replies, so logging in by typing `!admin login` works too. The
// server has a single admin at a time: someone else logging in ends our session without notice.

export const [isAdmin, setIsAdmin] = createSignal(false);
/** Why we are not admin, if the server said so. */
export const [adminError, setAdminError] = createSignal('');

/** A private reply to a `!` command (`CommandResult`). */
export function onCommandReply(text: string) {
  if (text.startsWith('Login successful')) {
    setIsAdmin(true);
    setAdminError('');
  } else if (text.startsWith('Password incorrect')) {
    setAdminError('Wrong admin password.'); // an earlier login stays valid
  } else if (text.startsWith('Logout successful')) {
    loseAdmin('');
  } else if (text.startsWith('You must first login using !admin')) {
    loseAdmin('Not logged in as admin (any more). Only one person can be admin at a time.');
  } else if (text.startsWith('Sorry, Remote administration is disabled')) {
    loseAdmin('This room has no admin password, so remote administration is off.');
  }
}

function loseAdmin(reason: string) {
  setIsAdmin(false);
  setAdminError(reason);
  stopRelease(reason || 'Logged out as admin.');
}

// --- The tab's inputs, kept here so they survive switching tabs -----------------------------

export const [releaseText, setReleaseText] = createSignal('');
/** The player whose locations are released; undefined means our own slot. */
export const [releaseSlot, setReleaseSlot] = createSignal<number | undefined>();

let roomKey: string | undefined;

/**
 * A connection was made. The same room and slot keeps the list and the player, so a run that was
 * cut off can go on; another one starts empty, since the list was meant for that other room.
 */
export function openReleaseRoom(key: string) {
  setIsAdmin(false);
  setAdminError('');
  if (key === roomKey) return;
  roomKey = key;
  setReleaseText('');
  setReleaseSlot(undefined);
  setReleaseRun(undefined);
}

// --- Running the commands ------------------------------------------------------------------

/** Waits in milliseconds; an object so tests can shorten them. */
export const releaseTiming = {
  /** After the server echoed a command: how long its item may take before we go on. */
  item: 1000,
  /** How long a command may go without any answer before the run stops. */
  answer: 10_000,
};

export interface ReleaseRun {
  /** For display. */
  player: string;
  total: number;
  released: number;
  /** Commands that sent nothing: already checked, or not a location in that player's world. */
  skipped: readonly string[];
  phase: 'running' | 'done' | 'stopped';
  /** Why it stopped. */
  message: string;
}

export const [releaseRun, setReleaseRun] = createSignal<ReleaseRun | undefined>();

interface Entry {
  id: number;
  name: string;
  state: 'waiting' | 'sent' | 'released' | 'skipped';
}

interface Job {
  slot: number;
  /** The slot name the server knows. */
  slotName: string;
  player: string;
  entries: Entry[];
  byId: Map<number, Entry>;
  /** Index of the command in flight. */
  at: number;
  /** Lines not understood; they go back in the box at the end. */
  unknown: readonly string[];
  send: (command: string) => void;
}

let job: Job | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;

const running = () => releaseRun()?.phase === 'running';

function publish(current: Job, phase: ReleaseRun['phase'], message = '') {
  setReleaseRun({
    player: current.player,
    total: current.entries.length,
    released: current.entries.filter((entry) => entry.state === 'released').length,
    skipped: current.entries.filter((entry) => entry.state === 'skipped').map((entry) => entry.name),
    phase,
    message,
  });
}

export function startRelease(options: {
  slot: number;
  slotName: string;
  player: string;
  locations: readonly { id: number; name: string }[];
  unknown: readonly string[];
  send: (command: string) => void;
}) {
  if (running() || options.locations.length === 0) return;
  const entries = options.locations.map(({ id, name }): Entry => ({ id, name, state: 'waiting' }));
  job = {
    slot: options.slot,
    slotName: options.slotName,
    player: options.player,
    entries,
    byId: new Map(entries.map((entry) => [entry.id, entry])),
    at: -1,
    unknown: options.unknown,
    send: options.send,
  };
  publish(job, 'running');
  advance(job);
}

/** Send the next command, or finish. */
function advance(current: Job) {
  clearTimeout(timer);
  do current.at++;
  while (current.at < current.entries.length && current.entries[current.at].state !== 'waiting');

  const entry = current.entries[current.at];
  if (!entry) {
    setReleaseText(current.unknown.join('\n'));
    publish(current, 'done');
    return;
  }
  entry.state = 'sent';
  publish(current, 'running');
  timer = setTimeout(() => stopRelease('The server did not answer.'), releaseTiming.answer);
  try {
    current.send(releaseCommand(current.slotName, entry.id));
  } catch {
    stopRelease('Could not send to the server.');
  }
}

/** Stop after the command in flight. What was not confirmed goes back in the box. */
export function stopRelease(reason: string) {
  if (!job || !running()) return;
  clearTimeout(timer);
  const left = job.entries.filter((entry) => entry.state === 'waiting' || entry.state === 'sent');
  setReleaseText([...left.map((entry) => entry.name), ...job.unknown].join('\n'));
  publish(job, 'stopped', reason);
}

/**
 * The server repeated one of our chat lines to the room. It does that before running the command,
 * and a location that is already checked or does not exist gets no reply at all, so from here the
 * item either follows shortly or not at all.
 */
export function onOwnChat(text: string) {
  const current = job;
  const entry = current?.entries[current.at];
  if (!current || !entry || !running() || entry.state !== 'sent') return;
  if (text !== releaseCommand(current.slotName, entry.id)) return;
  clearTimeout(timer);
  timer = setTimeout(() => {
    entry.state = 'skipped';
    advance(current);
  }, releaseTiming.item);
}

/** An item was sent from a location: the only sign that a release worked. */
export function onLocationSent(finder: number, location: number) {
  if (!job || finder !== job.slot) return;
  const entry = job.byId.get(location);
  if (!entry || entry.state === 'released') return;
  if (entry.state === 'waiting') {
    entry.state = 'skipped'; // the player just checked it themselves
    return;
  }
  const inFlight = running() && entry === job.entries[job.at] && entry.state === 'sent';
  entry.state = 'released'; // also when it comes late, after we had given up on it
  const now = releaseRun();
  if (inFlight) advance(job);
  else if (now) publish(job, now.phase, now.message);
}

/** A reply to a server command (`AdminCommandResult`). Success has none, so this is a refusal. */
export function onAdminReply(text: string) {
  stopRelease(`The server said: ${text}`);
}

/** The connection ended, and the admin session with it. */
export function releaseConnectionLost() {
  stopRelease('Disconnected.');
  setIsAdmin(false);
  setAdminError('');
}
