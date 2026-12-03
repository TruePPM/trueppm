import { describe, expect, it } from 'vitest';

import {
  classifyBootstrap,
  machineStamp,
  percentile,
  renderMarkdownTable,
  summarizeLongTasks,
  summarizeMoves,
  validateResult,
  type BenchResult,
} from '../../e2e/bench/bench-lib';

const stamp = machineStamp(
  {
    type: 'Darwin',
    release: '25.6.0',
    platform: 'darwin',
    arch: 'arm64',
    cpuModel: 'Apple M5 Pro',
    cores: 18,
    totalMemBytes: 64 * 2 ** 30,
  },
  'chromium 151.0.7922.34',
  'http://127.0.0.1:4173',
);

function result(over: Partial<BenchResult> = {}): BenchResult {
  return {
    issue: 3832,
    recordedAt: '2026-12-03T00:00:00.000Z',
    dryRun: false,
    machine: stamp,
    project: 'Bench 10000',
    taskCount: 10000,
    payload: 'slim',
    slimCeiling: 20000,
    bootstrap: { outcome: 'served', requests: 1, bytes: 10 * 2 ** 20 },
    fullWalk: { requests: 20, bytes: 28 * 2 ** 20 },
    firstBarMs: 4000,
    interactiveMs: 9000,
    wallToFirstBarMs: 4100,
    jsHeapUsedMiB: 400.5,
    jsHeapTotalMiB: 450,
    longTasksDuringLoad: { count: 3, totalMs: 4000, maxMs: 3800 },
    pointerMoveToFrameMs: { samples: 300, p50: 0.1, p95: 0.2, max: 35 },
    ...over,
  };
}

describe('percentile / summarizeMoves', () => {
  it('returns null for an empty sample', () => {
    expect(percentile([], 50)).toBeNull();
    expect(summarizeMoves([])).toEqual({ samples: 0, p50: null, p95: null, max: null });
  });
  it('sorts before ranking and clamps p100 to the maximum', () => {
    const s = summarizeMoves([5, 1, 3, 2, 4]);
    expect(s).toEqual({ samples: 5, p50: 3, p95: 5, max: 5 });
    expect(percentile([1, 2], 100)).toBe(2);
  });
});

describe('summarizeLongTasks', () => {
  it('sums and rounds', () => {
    expect(
      summarizeLongTasks([
        { start: 0, duration: 60.4 },
        { start: 100, duration: 200.4 },
      ]),
    ).toEqual({ count: 2, totalMs: 261, maxMs: 200 });
    expect(summarizeLongTasks([])).toEqual({ count: 0, totalMs: 0, maxMs: 0 });
  });
});

describe('machineStamp', () => {
  it('records OS, CPU, cores, RAM and browser', () => {
    expect(stamp).toEqual({
      os: 'Darwin 25.6.0 (darwin arm64)',
      cpu: 'Apple M5 Pro',
      cores: 18,
      memGiB: 64,
      browser: 'chromium 151.0.7922.34',
      baseURL: 'http://127.0.0.1:4173',
    });
  });
});

describe('classifyBootstrap', () => {
  it('distinguishes a served bootstrap from the over-ceiling refusal', () => {
    expect(classifyBootstrap(200, false)).toBe('served');
    expect(classifyBootstrap(400, false)).toBe('refused_too_large');
    expect(classifyBootstrap(404, false)).toBe('unavailable');
    expect(classifyBootstrap(null, false)).toBe('unavailable');
    expect(classifyBootstrap(200, true)).toBe('blocked_by_bench');
  });
});

describe('validateResult', () => {
  it('accepts a complete result', () => {
    expect(validateResult(result())).toEqual([]);
  });
  it('rejects a result without a machine stamp', () => {
    const rest: Partial<BenchResult> = result();
    delete rest.machine;
    expect(validateResult(rest)).toContain('machine');
  });
  it('rejects an unknown CPU, a missing browser and a non-positive first bar', () => {
    const bad = result({
      machine: { ...stamp, cpu: 'unknown', browser: '' },
      firstBarMs: -1,
    });
    expect(validateResult(bad)).toEqual(['machine.cpu', 'machine.browser', 'firstBarMs']);
  });
});

describe('renderMarkdownTable', () => {
  it('labels a dry run so it cannot be published as a measurement', () => {
    const md = renderMarkdownTable([result({ dryRun: true, taskCount: 500 })]);
    expect(md).toContain('500 (DRY RUN, mocked)');
    expect(md.split('\n')).toHaveLength(3);
  });
  it('shows the over-ceiling refusal and the machine', () => {
    const md = renderMarkdownTable([
      result({
        taskCount: 50000,
        bootstrap: { outcome: 'refused_too_large', requests: 1, bytes: 0 },
      }),
    ]);
    expect(md).toContain('refused_too_large');
    expect(md).toContain('Apple M5 Pro, 18 cores, 64 GiB, chromium 151.0.7922.34');
  });
});
