import { describe, expect, it } from 'vitest';

const SOURCES = import.meta.glob<string>(['./**/*.tsx', '!./**/*.test.tsx'], {
  query: '?raw',
  import: 'default',
  eager: true,
});

/** A `<button>` opening tag: everything up to the `>` that is not part of `=>`. */
const BUTTON_TAG = /<button\b(?:=>|[^>])*>/g;

describe('sprints focus rings and disabled styles (#5391)', () => {
  const files = Object.entries(SOURCES);

  it('reads the sprint sources', () => {
    expect(files.length).toBeGreaterThan(20);
  });

  it('uses focus:, not focus-visible:, on buttons (web-rule 4)', () => {
    const offenders = files.filter(([, src]) =>
      (src.match(BUTTON_TAG) ?? []).some((tag) => tag.includes('focus-visible:ring')),
    );
    expect(offenders.map(([path]) => path)).toEqual([]);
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
