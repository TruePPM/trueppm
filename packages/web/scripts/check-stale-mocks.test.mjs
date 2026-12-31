import { describe, expect, it } from 'vitest';
import { exportsOf, findStaleMocks } from './check-stale-mocks.mjs';

const reader = (files) => (p) => files[p] ?? null;
const HOOK = 'packages/web/src/hooks/useThing.ts';
const TEST = 'packages/web/src/hooks/useThing.test.ts';

function run(mock, before, after) {
  return findStaleMocks(
    [TEST],
    reader({ ...after, [TEST]: mock }),
    reader({ ...before, [TEST]: mock }),
  );
}

describe('exportsOf', () => {
  it('lists value exports, follows star re-exports, and ignores types', () => {
    const files = {
      'packages/web/src/a.ts': [
        'export const x = 1, y = 2;',
        'export function f() {}',
        'export default class C {}',
        'export type T = string;',
        'export interface I {}',
        "export * from './b';",
        'const z = 3;',
        'export { z as renamed };',
      ].join('\n'),
      'packages/web/src/b.ts': 'export const fromB = 1;',
    };
    expect([...exportsOf('packages/web/src/a.ts', reader(files))].sort()).toEqual([
      'default',
      'f',
      'fromB',
      'renamed',
      'x',
      'y',
    ]);
  });
});

describe('findStaleMocks', () => {
  const before = { [HOOK]: 'export const useThing = 1;' };
  const renamed = { [HOOK]: 'export const useOther = 1;' };

  it('reports both halves of a rename', () => {
    const { findings } = run(
      "vi.mock('./useThing', () => ({ useThing: vi.fn() }));",
      before,
      renamed,
    );
    expect(findings).toHaveLength(2);
    expect(findings[0]).toContain("still provides 'useThing'");
    expect(findings[1]).toContain("lacks the new export 'useOther'");
  });

  it('resolves the @/ alias and jest.mock with a block body', () => {
    const mock = "jest.mock('@/hooks/useThing', () => { return { useThing: 1 }; });";
    expect(run(mock, before, renamed).findings).toHaveLength(2);
  });

  it('does not ask a partial factory for new exports', () => {
    const mock =
      "vi.mock('./useThing', async (orig) => ({ ...(await orig()), useThing: vi.fn() }));";
    expect(run(mock, before, renamed).findings).toEqual([
      expect.stringContaining("still provides 'useThing'"),
    ]);
  });

  it('reports a mock of a module the branch deleted', () => {
    const { findings } = run("vi.mock('./useThing', () => ({}));", before, {});
    expect(findings).toEqual([expect.stringContaining('no longer exists')]);
  });

  it('is silent when exports did not change, on automocks, and on packages', () => {
    const mock = "vi.mock('./useThing', () => ({})); vi.mock('react', () => ({}));";
    expect(run(mock, before, before).findings).toEqual([]);
    expect(run("vi.mock('./useThing');", before, renamed).findings).toEqual([]);
  });

  it('counts a factory it cannot read instead of passing it silently', () => {
    const result = run("vi.mock('./useThing', () => makeMock());", before, renamed);
    expect(result).toEqual({ findings: [], unanalyzable: 1 });
  });
});
