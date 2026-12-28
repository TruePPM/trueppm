import { describe, expect, it } from 'vitest';
import { listSpecs, playwrightArgs, selectSlice } from './flake-hunt.mjs';

const specs = Array.from({ length: 10 }, (_, i) => `s${i}.spec.ts`);

describe('flake-hunt', () => {
  it('lists only the mocked suite', () => {
    expect(
      listSpecs([
        'b.spec.ts',
        'integration/x.spec.ts',
        'marketing-shots.spec.ts',
        'fixtures/f.ts',
        'a.spec.ts',
      ]),
    ).toEqual(['a.spec.ts', 'b.spec.ts']);
  });

  it('covers every spec exactly once over `slices` consecutive nights, then rotates back', () => {
    const nights = [100, 101, 102, 103].map((d) => selectSlice(specs, d, 4));
    expect(nights.flat().sort()).toEqual([...specs].sort());
    expect(nights[0]).not.toEqual(nights[1]);
    expect(selectSlice(specs, 104, 4)).toEqual(nights[0]);
  });

  it('rejects a slice count or day that would silently select nothing', () => {
    expect(() => selectSlice(specs, 1, 0)).toThrow();
    expect(() => selectSlice(specs, Number.NaN, 4)).toThrow();
  });

  it('turns retries off and anchors each file so one name cannot match another', () => {
    const args = playwrightArgs(['e2e/task.spec.ts'], {
      repeat: 3,
      workers: 10,
      globalTimeoutMs: 1000,
    });
    expect(args).toContain('--retries=0');
    expect(args).toContain('--repeat-each=3');
    const filter = new RegExp(args[2]);
    expect(filter.test('/repo/e2e/task.spec.ts')).toBe(true);
    expect(filter.test('/repo/e2e/subtask.spec.ts')).toBe(false);
  });
});
