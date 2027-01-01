// The Release tab's list parser and command line (pure functions). The run itself is tested
// against the mock server in protocol.test.ts.

import { describe, expect, test } from 'bun:test';
import { parseReleaseList, releaseCommand } from '../src/state/release';

const at = (id: number, name: string, checked = false) => ({ id, name, checked });
const LOCATIONS = [
  at(1, 'Chest, left'),
  at(2, "Bob's Hut"),
  at(3, 'Cave'),
  at(4, 'CAVE'),
  at(5, 'Done', true),
  at(6, '7'),
  at(7, 'Seventh'),
];
const parse = (text: string) => {
  const { matched, checked, unknown } = parseReleaseList(text, LOCATIONS);
  return { matched: matched.map((l) => l.id), checked, unknown };
};

describe('the list of locations', () => {
  test('takes one per line, keeps commas and apostrophes, and ignores blank lines and case', () => {
    expect(parse("  Chest, left \r\n\n bob's hut\n")).toEqual({ matched: [1, 2], checked: [], unknown: [] });
  });

  test('a near miss is reported, never guessed', () => {
    expect(parse('Chest left\nSevent')).toEqual({ matched: [], checked: [], unknown: ['Chest left', 'Sevent'] });
  });

  test('names that differ only in case need the exact spelling', () => {
    expect(parse('CAVE')).toEqual({ matched: [4], checked: [], unknown: [] });
    expect(parse('cave')).toEqual({ matched: [], checked: [], unknown: ['cave'] });
  });

  test('takes ids, but a location named like a number wins', () => {
    expect(parse('1\n7\n99')).toEqual({ matched: [1, 6], checked: [], unknown: ['99'] });
  });

  test('drops duplicates and leaves out checked locations', () => {
    expect(parse('Chest, left\n1\nDone')).toEqual({ matched: [1], checked: ['Done'], unknown: [] });
  });
});

test('the command quotes the player name for the server', () => {
  expect(releaseCommand("O'Brien the 2nd", 12)).toBe('!admin /send_location "O\'Brien the 2nd" 12');
  expect(releaseCommand('a"b\\c', 12)).toBe('!admin /send_location "a\\"b\\\\c" 12');
});
