import { describe, expect, it } from 'vitest';

const SOURCES = import.meta.glob<string>(['../**/*.{ts,tsx}', '!../**/*.test.{ts,tsx}', '!./**'], {
  query: '?raw',
  import: 'default',
  eager: true,
});

/** How far above a class line its reason may sit: a multi-branch `className` is long. */
const REACH = 20;

/**
 * Web-rule 122 gives an inert PLACEHOLDER an opacity-1 grey. A control that is off for a
 * passing reason (a pending request, no permission, a boundary) may dim instead, and must
 * say which it is in a `rule 122 scope` comment (#5391).
 */
describe('disabled:opacity states its reason (web-rule 122)', () => {
  it('on every control in src', () => {
    const files = Object.entries(SOURCES);
    let hits = 0;
    const offenders = files.flatMap(([path, src]) => {
      const lines = src.split('\n');
      return lines.flatMap((line, i) => {
        if (!/disabled:opacity-\d/.test(line)) return [];
        hits += 1;
        const above = lines.slice(Math.max(0, i - REACH), i + 1);
        return above.some((l) => l.includes('rule 122 scope')) ? [] : [`${path}:${i + 1}`];
      });
    });
    expect(offenders).toEqual([]);
    // The glob reads the tree: an empty match would pass the line above for nothing.
    expect(hits).toBeGreaterThan(200);
  });
});
