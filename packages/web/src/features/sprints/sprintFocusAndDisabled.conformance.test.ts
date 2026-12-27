import { describe, expect, it } from 'vitest';

const SOURCES = import.meta.glob<string>(['./**/*.tsx', '!./**/*.test.tsx'], {
  query: '?raw',
  import: 'default',
  eager: true,
});

/** A JSX opening tag in element position (not a `useState<string>` generic). */
const OPENING_TAG = /(?:^|\(|&&|\?|:|return)\s*<([A-Za-z][\w.]*)/;
/** A constant holding class names: `const X =` followed by a string, array or line break. */
const CLASS_CONST = /^\s*(?:export )?const (\w+)\s*=\s*(?:$|['"`[])/;

/**
 * Who may keep `focus-visible:ring`: form fields and links (web-rule 4). Everything
 * else (button, summary, a new class constant) is flagged until it is listed here.
 */
const KEEPS_FOCUS_VISIBLE = new Set([
  '<input',
  '<textarea',
  '<select',
  '<a',
  '<Link',
  'const inputClass',
  'const WARMUP_LINK_CLASS',
]);

/** The element or class constant that a source line belongs to. */
function ownerOf(lines: string[], index: number): string {
  for (let i = index; i >= 0; i -= 1) {
    const constant = CLASS_CONST.exec(lines[i]);
    if (constant) return `const ${constant[1]}`;
    const tag = OPENING_TAG.exec(lines[i]);
    if (tag) return `<${tag[1]}`;
  }
  return 'unknown';
}

describe('sprints focus rings and disabled styles (#5391)', () => {
  const files = Object.entries(SOURCES);

  it('reads the sprint sources', () => {
    expect(files.length).toBeGreaterThan(20);
  });

  it('uses focus:, not focus-visible:, outside form fields and links (web-rule 4)', () => {
    const offenders = files.flatMap(([path, src]) => {
      const lines = src.split('\n');
      return lines.flatMap((line, i) => {
        if (!line.includes('focus-visible:ring') || /^\s*(\/\/|\/?\*)/.test(line)) return [];
        const owner = ownerOf(lines, i);
        return KEEPS_FOCUS_VISIBLE.has(owner) ? [] : [`${path}:${i + 1} ${owner}`];
      });
    });
    expect(offenders).toEqual([]);
  });

  it('states a reason on every disabled:opacity control (web-rule 122)', () => {
    const offenders = files.flatMap(([path, src]) => {
      const lines = src.split('\n');
      return lines.flatMap((line, i) =>
        /disabled:opacity-\d/.test(line) &&
        !lines.slice(Math.max(0, i - 12), i).some((l) => l.includes('rule 122 scope'))
          ? [`${path}:${i + 1}`]
          : [],
      );
    });
    expect(offenders).toEqual([]);
  });
});
