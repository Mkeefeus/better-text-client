import { describe, expect, test } from 'bun:test';
import { hiddenChecks, openHiddenChecks, setCheckHidden } from '../src/state/hiddenChecks';
import { beginLogicSlot, clearLogicSlot, markLogicChecked, slotChecks } from '../src/state/logic';

// Bun has no localStorage, so this exercises the in-memory fallback, which keeps the same shape.

describe('hidden checks', () => {
  test('are kept per room and slot, and come back when the room is opened again', () => {
    openHiddenChecks('seedA|0|1');
    expect([...hiddenChecks()]).toEqual([]);
    setCheckHidden(101, true);
    setCheckHidden(102, true);
    setCheckHidden(101, true); // already hidden: no change
    expect([...hiddenChecks()].sort()).toEqual([101, 102]);

    openHiddenChecks('seedA|0|2'); // another slot of the same room
    expect([...hiddenChecks()]).toEqual([]);
    setCheckHidden(101, true);

    openHiddenChecks('seedA|0|1');
    expect([...hiddenChecks()].sort()).toEqual([101, 102]);
  });

  test('unhiding removes one, and an emptied room stays empty', () => {
    openHiddenChecks('seedB|0|1');
    setCheckHidden(101, true);
    setCheckHidden(102, true);
    setCheckHidden(101, false);
    expect([...hiddenChecks()]).toEqual([102]);
    setCheckHidden(102, false);
    openHiddenChecks('seedB|0|2');
    openHiddenChecks('seedB|0|1');
    expect([...hiddenChecks()]).toEqual([]);
  });

  test('a hidden check that gets checked is unhidden, and shows as checked', () => {
    openHiddenChecks('seedC|0|1');
    setCheckHidden(1, true);
    setCheckHidden(2, true);
    setCheckHidden(3, true);
    // Location 1 was checked while away: unhidden as the slot begins.
    const info = { game: 'G', slot: 1, team: 0, slotName: 'A', slotData: {} };
    beginLogicSlot(info, [1], [2, 3], (id) => `L${id}`);
    expect([...hiddenChecks()].sort()).toEqual([2, 3]);
    // Location 2 is checked now.
    markLogicChecked([2]);
    expect([...hiddenChecks()]).toEqual([3]);
    expect(slotChecks().find((row) => row.id === 2)?.checked).toBe(true);
    // Saved that way too.
    openHiddenChecks('seedC|0|2');
    openHiddenChecks('seedC|0|1');
    expect([...hiddenChecks()]).toEqual([3]);
    clearLogicSlot();
  });
});
