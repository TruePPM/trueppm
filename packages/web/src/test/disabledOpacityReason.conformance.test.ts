import { describe, expect, it } from 'vitest';

import { disabledOpacityLines } from './disabledOpacityReason';

const SOURCES = import.meta.glob<string>(['../**/*.{ts,tsx}', '!../**/*.test.{ts,tsx}', '!./**'], {
  query: '?raw',
  import: 'default',
  eager: true,
});

/** Web-rule 122: see `disabledOpacityReason.ts` for the rule and the look-back (#5391). */
describe('disabled:opacity states its reason (web-rule 122)', () => {
  it('on every control in src', () => {
    let hits = 0;
    const offenders = Object.entries(SOURCES).flatMap(([path, src]) => {
      const found = disabledOpacityLines(src);
      hits += found.length;
      return found.filter((f) => !f.stated).map((f) => `${path}:${f.line}`);
    });
    expect(offenders).toEqual([]);
    // The glob reads the tree: an empty match would pass the line above for nothing.
    expect(hits).toBeGreaterThan(200);
  });

  it('does not let a neighboring control answer for this one', () => {
    const two = [
      '<div>',
      '  {/* rule 122 scope: passing state */}',
      '  <button',
      '    className="disabled:opacity-50"',
      '  >',
      '    One',
      '  </button>',
      '  <button',
      '    className="disabled:opacity-50"',
      '  />',
      '</div>',
    ].join('\n');
    expect(disabledOpacityLines(two)).toEqual([
      { line: 4, stated: true },
      { line: 9, stated: false },
    ]);
  });

  it('reads a reason above a condition, a prop element and a class constant', () => {
    const ok = [
      '// rule 122 scope: passing state',
      'const BTN =',
      "  'disabled:opacity-50';",
      '{/* rule 122 scope: passing state */}',
      '{canEdit && (',
      '  <button',
      '    icon={<PlusIcon />}',
      '    className="disabled:opacity-50"',
      '  />',
      ')}',
    ].join('\n');
    expect(disabledOpacityLines(ok).map((f) => f.stated)).toEqual([true, true]);
  });
});
