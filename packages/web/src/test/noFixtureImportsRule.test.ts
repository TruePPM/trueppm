import { describe, expect, it } from 'vitest';

/**
 * Web rule 11 (#2238): nothing a user can reach renders fixture data, so no
 * production module may import from `src/fixtures/`.
 */
const sources = import.meta.glob<string>(
  ['../**/*.{ts,tsx}', '!../**/*.test.{ts,tsx}', '!../test/**', '!../fixtures/**'],
  { query: '?raw', import: 'default', eager: true },
);

// `from '…'`, `import('…')` and the bare side-effect `import '…'`.
const IMPORT = String.raw`(?:\bfrom\s*|\bimport\s*\(?\s*)['"]`;
const FIXTURE_IMPORT = new RegExp(String.raw`${IMPORT}(?:@\/|(?:\.\.\/)+)fixtures\/`);
// `./fixtures/…` reaches `src/fixtures/` only from a file at the src root.
const ROOT_FIXTURE_IMPORT = new RegExp(String.raw`${IMPORT}\.\/fixtures\/`);
const SRC_ROOT = /^\.\.\/[^/]+$/;

const importsFixtures = (path: string, text: string) =>
  FIXTURE_IMPORT.test(text) || (SRC_ROOT.test(path) && ROOT_FIXTURE_IMPORT.test(text));

describe('no production import of src/fixtures (rule 11)', () => {
  it('matches the specifiers it is meant to catch', () => {
    expect(FIXTURE_IMPORT.test("import { X } from '@/fixtures/tasks';")).toBe(true);
    expect(FIXTURE_IMPORT.test("const m = await import('../../fixtures/tasks');")).toBe(true);
    expect(FIXTURE_IMPORT.test("import '@/fixtures/tasks';")).toBe(true);
    expect(FIXTURE_IMPORT.test("import { X } from './fixtures';")).toBe(false);
    expect(importsFixtures('../router.tsx', "import { X } from './fixtures/tasks';")).toBe(true);
    expect(importsFixtures('../main.tsx', "import './fixtures/tasks';")).toBe(true);
    // A nested folder's own `fixtures/` is not `src/fixtures/`.
    expect(importsFixtures('../lib/a.ts', "import { X } from './fixtures/tasks';")).toBe(false);
  });

  it('finds none in the source tree', () => {
    expect(Object.keys(sources).length).toBeGreaterThan(500);
    // The root-only branch depends on the shape of these keys.
    expect(Object.keys(sources).filter((path) => SRC_ROOT.test(path))).toContain('../main.tsx');
    const offenders = Object.entries(sources)
      .filter(([path, text]) => importsFixtures(path, text))
      .map(([path]) => path);
    expect(offenders).toEqual([]);
  });
});
