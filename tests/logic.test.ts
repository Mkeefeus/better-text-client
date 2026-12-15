// The in-logic driver (src/adapter/logic.ts) against a fake helper: the requests it sends and
// what it does with the answers. The real helper (src-tauri/helper) and the Rust process code
// need an Archipelago install and are not run here.
//
// A scenario like protocol.test.ts: the tests build on each other and must run in file order.

import { describe, expect, test } from 'bun:test';
import { until, wait } from './helpers';
import {
  chooseArchipelagoFolder,
  disableLogic,
  enableLogic,
  restartLogic,
  setLogicStartTimeoutForTests,
  setLogicTransportForTests,
} from '../src/adapter/logic';
import type { LogicTransport } from '../src/adapter/logic';
import {
  archipelagoPath,
  beginLogicSlot,
  clearLogicSlot,
  logicDetails,
  logicMissing,
  logicResult,
  logicStatus,
  markLogicChecked,
  setArchipelagoPath,
  setLogicItems,
  setLogicStorage,
  slotChecks,
} from '../src/state/logic';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Request = { run: number; cmd: string; id: number; [key: string]: any };

class FakeHelper implements LogicTransport {
  available = true;
  /** What find() reports. */
  install: string | null = '/games/Archipelago';
  /** What the folder picker returns. */
  picked: string | null = null;
  runs = 0;
  starts: string[] = [];
  stops = 0;
  sent: Request[] = [];
  private onMessage: (run: number, data: string) => void = () => {};
  private onExit: (run: number, code: number | null, tail: string[]) => void = () => {};

  find = async () => this.install;
  check = async (path: string) => {
    if (!path.includes('Archipelago')) throw new Error('ArchipelagoLauncher is not in that folder.');
    return path;
  };
  pickFolder = async () => this.picked;
  start = async (path: string) => {
    this.starts.push(path);
    return ++this.runs;
  };
  send = async (run: number, line: string) => {
    this.sent.push({ run, ...JSON.parse(line) });
  };
  stop = async () => {
    this.stops++;
  };
  listen(onMessage: (run: number, data: string) => void, onExit: (run: number, code: number | null, tail: string[]) => void) {
    this.onMessage = onMessage;
    this.onExit = onExit;
  }

  answer(answer: object, run = this.runs) {
    this.onMessage(run, JSON.stringify(answer));
  }
  exit(code: number | null, tail: string[], run = this.runs) {
    this.onExit(run, code, tail);
  }
  last(cmd: string): Request | undefined {
    const matching = this.sent.filter((r) => r.cmd === cmd);
    return matching[matching.length - 1];
  }
  count(cmd: string) {
    return this.sent.filter((r) => r.cmd === cmd).length;
  }
}

const helper = new FakeHelper();
setLogicTransportForTests(helper);

const ready = () => helper.answer({ type: 'ready', protocol: 1, archipelago: '0.6.8', tracker: 'v0.3.8' });
const initOk = (extra: object = {}) =>
  helper.answer({
    type: 'init', id: helper.last('init')!.id, ok: true,
    regions: { 10: 'Cave', 11: 'Cave', 12: 'Tower' }, aliases: { 12: 'Top' }, excluded: [], entrance_keys: [],
    glitches: false, checksum_mismatch: false, ut_support: true, ...extra,
  });
const updateAnswer = (inLogic: number[], id = helper.last('update')!.id) =>
  helper.answer({ type: 'update', id, ok: true, in_logic: inLogic, glitched: [], errors: [] });

const names: Record<number, string> = { 10: 'Chest A', 11: 'Chest B', 12: 'Chest C' };
const startSlot = (slotName = 'Alice') =>
  beginLogicSlot(
    { game: 'Test Game', slot: 1, team: 0, slotName, slotData: { goal: 2 }, checksum: 'abc' },
    [10],
    [11, 12],
    (id) => names[id] ?? `Location ${id}`,
  );

describe('starting', () => {
  test('without Archipelago it asks for the folder', async () => {
    helper.install = null;
    setArchipelagoPath(null);
    await enableLogic();
    expect(logicStatus().phase).toBe('not-found');
    expect(helper.starts).toEqual([]);
  });

  test('a folder without the launcher is refused', async () => {
    helper.picked = '/home/someone/Downloads';
    await chooseArchipelagoFolder();
    expect(logicStatus()).toMatchObject({ phase: 'not-found', message: 'ArchipelagoLauncher is not in that folder.' });
    expect(archipelagoPath()).toBeNull();
  });

  test('choosing the install starts the helper with it, and remembers it', async () => {
    helper.picked = '/games/Archipelago';
    await chooseArchipelagoFolder();
    expect(helper.starts).toEqual(['/games/Archipelago']);
    expect(archipelagoPath()).toBe('/games/Archipelago');
    expect(logicStatus().phase).toBe('starting');
  });

  test('nothing is sent before the helper is ready', () => {
    startSlot();
    expect(helper.sent).toEqual([]);
  });
});

describe('a connection', () => {
  test('once ready, the slot is set up with the server’s name for it and the slot data', () => {
    ready();
    expect(helper.last('init')).toMatchObject({
      run: 1, game: 'Test Game', slot: 1, team: 0, slot_name: 'Alice', slot_data: { goal: 2 }, checksum: 'abc',
    });
    expect(logicStatus().phase).toBe('loading');
  });

  test('then one update with the full state: every item and every missing location', () => {
    setLogicItems(0, [[7, -2, 0, 0], [8, 21, 2, 1]]); // arrives while init is still running
    expect(helper.count('update')).toBe(0);
    initOk();
    expect(helper.last('update')).toMatchObject({ items: [[7, -2, 0, 0], [8, 21, 2, 1]], missing: [11, 12] });
    expect(logicDetails()?.regions.get(12)).toBe('Tower');
    expect(logicStatus()).toMatchObject({ phase: 'ready' });
    expect(logicStatus().message).toContain('Test Game');
  });

  test('the answer is published', () => {
    updateAnswer([11]);
    expect([...logicResult()!.inLogic]).toEqual([11]);
  });

  test('changes while an update runs are folded into one more update with the latest state', () => {
    setLogicItems(2, [[9, 30, 3, 0]]);
    const inFlight = helper.last('update')!.id;
    setLogicItems(3, [[10, 31, 3, 0]]);
    markLogicChecked([11]);
    expect(helper.last('update')!.id).toBe(inFlight); // still only the one in flight
    updateAnswer([11, 12], inFlight);
    const next = helper.last('update')!;
    expect(next.id).not.toBe(inFlight);
    expect(next.items).toHaveLength(4);
    expect(next.missing).toEqual([12]);
    updateAnswer([12]);
    expect(helper.last('update')!.id).toBe(next.id); // nothing more was pending
    expect([...logicResult()!.inLogic]).toEqual([12]);
  });

  test('checked locations move on the list, which keeps every location', () => {
    expect(slotChecks().map((r) => [r.id, r.name, r.checked])).toEqual([
      [10, 'Chest A', true],
      [11, 'Chest B', true],
      [12, 'Chest C', false],
    ]);
    expect(logicMissing()).toEqual([12]);
  });
});

describe('answers that are no longer wanted', () => {
  test('a new connection sets up again, and answers for the old one are dropped', () => {
    const oldUpdate = helper.last('update')!.id;
    setLogicItems(0, [[1, 5, 2, 0]]);
    const pending = helper.last('update')!.id; // in flight for the old connection
    clearLogicSlot();
    expect(logicStatus().phase).toBe('waiting');
    startSlot('Bob');
    const init = helper.last('init')!;
    expect(init.slot_name).toBe('Bob');
    updateAnswer([99], pending);
    updateAnswer([98], oldUpdate);
    expect(logicResult()).toBeUndefined();
    expect(logicStatus().phase).toBe('loading');
  });

  test('a failed set-up shows why, and sends no updates', () => {
    const updates = helper.count('update');
    helper.answer({ type: 'init', id: helper.last('init')!.id, ok: false, reason: 'failed', error: 'Unable to find YAML, please install your yaml in the correct folder' });
    expect(logicStatus()).toMatchObject({ phase: 'failed', message: 'Unable to find YAML, please install your yaml in the correct folder' });
    setLogicItems(0, [[1, 5, 2, 0]]);
    expect(helper.count('update')).toBe(updates);
  });
});

describe('when the helper ends', () => {
  test('a stop is reported with the end of Archipelago’s output', () => {
    startSlot(); // set up again, and working
    initOk();
    updateAnswer([11]);
    helper.exit(1, ['Loading worlds', 'Traceback: something broke']);
    expect(logicStatus()).toMatchObject({ phase: 'stopped', message: 'The helper stopped (exit code 1).' });
    expect(logicStatus().detail).toContain('something broke');
    expect(logicResult()).toBeUndefined();
  });

  test('a restart sets the slot up again, and the old run is ignored', async () => {
    await restartLogic();
    expect(helper.runs).toBe(2);
    helper.answer({ type: 'ready', tracker: 'v0.3.8' }, 1); // the dead run
    expect(helper.sent.filter((r) => r.run === 2)).toEqual([]);
    ready();
    expect(helper.last('init')).toMatchObject({ run: 2, slot_name: 'Alice' });
    initOk();
    expect(helper.last('update')).toMatchObject({ run: 2, missing: [11, 12] });
  });

  test('a fatal start keeps its message when the process then exits', () => {
    helper.answer({ type: 'fatal', reason: 'no-tracker', error: 'Universal Tracker is not installed in this Archipelago.' });
    helper.exit(0, []);
    expect(logicStatus()).toMatchObject({ phase: 'failed', message: 'Universal Tracker is not installed in this Archipelago.' });
  });
});

describe('found entrances', () => {
  test('values that arrived before set-up are sent after it, and changes are sent as they come', async () => {
    await restartLogic();
    ready();
    setLogicStorage('found_entrances_0_1', { early: true });
    initOk({ entrance_keys: ['found_entrances_0_1'] });
    expect(helper.last('entrance')).toMatchObject({ key: 'found_entrances_0_1', value: { early: true } });

    const updates = helper.count('update');
    updateAnswer([11]);
    setLogicStorage('found_entrances_0_1', { early: false });
    expect(helper.last('entrance')).toMatchObject({ value: { early: false } });
    expect(helper.count('update')).toBe(updates + 1);
  });
});

describe('warnings and failed updates', () => {
  test('a world with Universal Tracker support carries no warning', () => {
    clearLogicSlot();
    startSlot();
    initOk();
    expect(logicStatus()).toMatchObject({ phase: 'ready', warning: undefined });
    expect(logicDetails()?.utSupport).toBe(true);
  });

  test('a world with none says the answer can be wrong, and still tracks it', () => {
    clearLogicSlot();
    startSlot();
    initOk({ ut_support: false });
    updateAnswer([11]);
    expect(logicStatus().phase).toBe('ready');
    expect(logicStatus().warning).toContain('has no Universal Tracker support');
    expect(logicStatus().warning).toContain('Test Game');
    expect([...logicResult()!.inLogic]).toEqual([11]); // the numbers are still shown
  });

  test('"cannot be told" is no warning, a different world version is', () => {
    clearLogicSlot();
    startSlot();
    initOk({ ut_support: null });
    expect(logicStatus().warning).toBeUndefined();
    clearLogicSlot();
    startSlot();
    initOk({ checksum_mismatch: true });
    expect(logicStatus().warning).toContain('not the version this room was made with');
  });

  test('both warnings together are both shown', () => {
    clearLogicSlot();
    startSlot();
    initOk({ ut_support: false, checksum_mismatch: true });
    expect(logicStatus().warning).toContain('not the version');
    expect(logicStatus().warning).toContain('no Universal Tracker support');
  });

  test('a failed update clears the numbers instead of leaving stale ones beside the error', () => {
    updateAnswer([11, 12]);
    expect(logicResult()).toBeDefined();
    setLogicItems(0, [[5, 40, 2, 0]]);
    helper.answer({ type: 'update', id: helper.last('update')!.id, ok: false, error: 'boom' });
    expect(logicStatus()).toMatchObject({ phase: 'failed', message: 'boom' });
    expect(logicResult()).toBeUndefined();
  });
});

describe('turning it off', () => {
  test('stops the helper and clears the answer', async () => {
    const stops = helper.stops;
    await disableLogic();
    expect(helper.stops).toBe(stops + 1);
    expect(logicStatus().phase).toBe('off');
    expect(logicResult()).toBeUndefined();
    expect(logicDetails()).toBeUndefined();
  });
});

describe('a helper that never says anything (the launcher opened its own window instead)', () => {
  test('is given up on, stopped, and the user is told what to check', async () => {
    setLogicStartTimeoutForTests(40);
    const stops = helper.stops;
    await restartLogic();
    expect(logicStatus().phase).toBe('starting');
    expect(await until(() => logicStatus().phase === 'failed', 3000)).toBe(true);
    expect(logicStatus().message).toContain('did not start the helper');
    expect(logicStatus().message).toContain('custom_worlds');
    expect(helper.stops).toBe(stops + 1);
  });

  test('the process ending afterwards does not change that message', () => {
    helper.exit(null, ['the window was closed']);
    expect(logicStatus().phase).toBe('failed');
    expect(logicStatus().message).toContain('did not start the helper');
  });

  test('a helper that speaks up in time is not cut off', async () => {
    setLogicStartTimeoutForTests(150);
    await restartLogic();
    ready();
    await wait(300); // well past the timeout
    expect(logicStatus().phase).not.toBe('failed');
    expect(helper.stops).toBeGreaterThan(0);
    setLogicStartTimeoutForTests(90_000);
  });
});
