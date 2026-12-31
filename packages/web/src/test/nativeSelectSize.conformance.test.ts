import { describe, expect, it } from 'vitest';

import { selectSizes } from './nativeSelectSize';

const RAW = import.meta.glob<string>(['../**/*.{ts,tsx}', '!../**/*.test.{ts,tsx}', '!./**'], {
  query: '?raw',
  import: 'default',
  eager: true,
});
const SOURCES = Object.fromEntries(
  Object.entries(RAW).map(([path, src]) => [path.replace(/^\.\.\//, ''), src]),
);

/**
 * Reachable only through the v1 `BoardView`, which is frozen (security and data-loss fixes
 * only) and removed in 0.6. Delete an entry with its file.
 */
const V1_ONLY = [
  'features/board/CalmToolbar.tsx',
  'features/board/activity/BoardActivityFilters.tsx',
];

/** One `<select>` with the given className attribute, run through the scan. */
function scan(className: string, extra: Record<string, string> = {}, preamble = '') {
  const src = `${preamble}\nexport const X = () => <select ${className} />;`;
  return selectSizes({ 'a/x.tsx': src, ...extra }).map((s) => s.ok);
}

/** Web-rule 516: see `nativeSelectSize.ts` (#5657). */
describe('a native <select> states a font size of 13px or more (web-rule 516)', () => {
  it('on every select in src', () => {
    const selects = selectSizes(SOURCES);
    const offenders = selects.filter((s) => !s.ok);
    expect(
      offenders
        .filter((s) => !V1_ONLY.includes(s.file))
        .map((s) => `${s.file}:${s.line} ${s.sizes.join(' ') || '(no size of its own)'}`),
    ).toEqual([]);
    // An exception that matches nothing is stale and would hide a later select.
    for (const file of V1_ONLY) expect(offenders.map((s) => s.file)).toContain(file);
    // The glob reads the tree: an empty match would pass the lines above for nothing.
    expect(selects.length).toBeGreaterThan(100);
  });

  it.each([
    'text-xs',
    'text-[12px]',
    'text-[11px]',
    'text-[12.5px]',
    'text-[0.75rem]',
    'text-[.8rem]',
    'md:text-xs',
    'text-sm md:text-[12px]',
  ])('rejects %s', (size) => {
    expect(scan(`className="h-7 ${size}"`)).toEqual([false]);
  });

  it.each(['text-sm', 'text-base', 'text-[13px]', 'text-[0.8125rem]', 'text-xs-none text-sm'])(
    'accepts %s',
    (size) => {
      expect(scan(`className="h-7 ${size}"`)).toEqual([true]);
    },
  );

  it('rejects a select that states no size, or only inherits one', () => {
    expect(scan('className="h-7 text-neutral-text-primary"')).toEqual([false]);
    expect(scan('')).toEqual([false]);
    expect(
      selectSizes({
        'a/x.tsx': 'export const X = () => <label className="text-sm"><select /></label>;',
      })[0].ok,
    ).toBe(false);
  });

  it('follows a class constant, local or imported', () => {
    const attr = 'className={`${CLS} h-7`}';
    expect(scan(attr, {}, "const CLS = 'text-sm';")).toEqual([true]);
    expect(scan(attr, {}, "const CLS = 'text-xs';")).toEqual([false]);
    const shared = { 'a/cls.ts': "export const CLS = 'text-[12px]';" };
    expect(scan(attr, shared, "import { CLS } from './cls';")).toEqual([false]);
    expect(scan(attr, shared, "import { CLS } from '@/a/cls';")).toEqual([false]);
    const big = { 'a/cls.ts': "export const CLS = 'text-[13px]';" };
    expect(scan(attr, big, "import { CLS } from '@/a/cls';")).toEqual([true]);
  });
});
