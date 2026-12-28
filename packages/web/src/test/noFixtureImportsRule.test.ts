import { describe, expect, it } from 'vitest';

/**
 * Web rule 11 (#2238): nothing a user can reach renders fixture data, so no
 * production module may import from `src/fixtures/`.
 */
const sources = import.meta.glob<string>(
  ['../**/*.{ts,tsx}', '!../**/*.test.{ts,tsx}', '!../test/**', '!../fixtures/**'],
  { query: '?raw', import: 'default', eager: true },
);

const FIXTURE_IMPORT = /(?:from\s+|import\(\s*)['"](?:@\/|(?:\.\.\/)+)fixtures\//;

describe('no production import of src/fixtures (rule 11)', () => {
  it('matches the specifiers it is meant to catch', () => {
    expect(FIXTURE_IMPORT.test("import { X } from '@/fixtures/tasks';")).toBe(true);
    expect(FIXTURE_IMPORT.test("const m = await import('../../fixtures/tasks');")).toBe(true);
    expect(FIXTURE_IMPORT.test("import { X } from './fixtures';")).toBe(false);
  });

  it('finds none in the source tree', () => {
    expect(Object.keys(sources).length).toBeGreaterThan(500);
    const offenders = Object.entries(sources)
      .filter(([, text]) => FIXTURE_IMPORT.test(text))
      .map(([path]) => path);
    expect(offenders).toEqual([]);
  });
});
