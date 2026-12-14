/**
 * Performance guard for the native-TS drag-preview CPM worker.
 *
 * ADR-0015 amendment (Issue #19) keeps the Gantt drag-preview on a native
 * TypeScript forward pass rather than migrating to the Rust WASM build.
 * This test enforces the frame-budget commitment made in that amendment:
 * a 1000-task FS chain preview must complete in < 33 ms p95 (≥30 fps).
 *
 * When the frame-budget test fails, the amendment's trigger condition is met —
 * consider executing the WASM migration path documented in ADR-0015. Note that
 * in CI the trigger fires at the 49.5 ms ceiling below, not at 33 ms, and that
 * CI times istanbul-instrumented code.
 *
 * Noise handling (#5296). A wall-clock assert in the blocking unit suite can
 * measure the runner's load instead of the code, so two things absorb that
 * without changing the 33 ms product budget:
 *
 *  - The p95 is nearest-rank over 60 samples, so the 3 slowest are discarded.
 *    With the former 20 samples the "p95" index was the maximum, and a single
 *    GC pause or preemption failed the job.
 *  - Under CI the ceiling is 1.5 x the budget (49.5 ms), because a loaded
 *    shared runner reported 35.5 ms. Locally the ceiling is the budget.
 *
 * The guard stays in `web:test` rather than an `allow_failure` bench lane so
 * that a real regression still blocks. The frame-budget test alone is not a
 * complexity check: a light quadratic can stay inside the ceiling at 1000
 * tasks. The scaling-ratio test adds a partial one. It divides the fastest pass
 * at 16000 tasks by the fastest at 1000, interleaved. The fastest sample is used
 * because CPU contention only ever adds time.
 *
 * Why 16000 and 45 (#5367). The first form compared 4000 with 1000 against a
 * limit of 8, leaving so little room that the unmodified engine read 8.01 in CI.
 * A wider size gap moves linear and quadratic apart, so the limit can sit far
 * from both. Measured with `CI=1` and istanbul coverage, as `web:test` runs it
 * (16x the tasks):
 *
 *   unmodified engine, 12 runs             20.4 to 27.6, median 22 (not 16:
 *                                          allocation and cache cost grow too)
 *   the same, throttled cores, 4 runs      23.5 to 27.7
 *   + native `indexOf` per task (cheap)    86.8 to 89.9
 *   + `find` callback scan per task        119 to 124
 *
 * 45 is about twice the typical linear reading and about half the cheapest
 * injected quadratic. A pure quadratic tends towards 256. An operation count was not used:
 * counting from outside the engine sees only reads of the input arrays, not a
 * scan of an array or map the engine builds itself.
 *
 * Detection floor: not every quadratic is caught. A quadratic term has to cost
 * about a ninth of the linear work at 1000 tasks before the ratio reaches 45.
 */
import process from 'node:process';
import { describe, it, expect } from 'vitest';
import { runCpmForwardPass } from './cpmEngine';
import type { CpmTask, CpmEdge } from './cpmWorker.types';

/** The ADR-0015 product budget: one preview pass per frame at 30 fps. */
const FRAME_BUDGET_MS = 33;
/** Allowance for shared-runner noise; never widens what the product promises. */
const CI_NOISE_FACTOR = 1.5;
const CEILING_MS = FRAME_BUDGET_MS * (process.env.CI ? CI_NOISE_FACTOR : 1);
const WARMUP_RUNS = 10;
const SAMPLE_RUNS = 60;
const SCALING_SAMPLE_RUNS = 15;
const SCALING_SMALL_SIZE = 1000;
const SCALING_LARGE_SIZE = 16_000;
/** Ceiling for t(large) / t(small); linear reads 20-28, quadratic 87 and up. */
const MAX_SCALING_RATIO = 45;

function buildFsChain(size: number): { tasks: CpmTask[]; edges: CpmEdge[] } {
  const tasks: CpmTask[] = [];
  const edges: CpmEdge[] = [];
  const startMs = new Date('2026-01-01').getTime();
  const dayMs = 24 * 60 * 60 * 1000;
  for (let i = 0; i < size; i++) {
    const s = new Date(startMs + i * dayMs).toISOString().slice(0, 10);
    const f = new Date(startMs + (i + 1) * dayMs).toISOString().slice(0, 10);
    tasks.push({
      id: `t${i}`,
      earlyStart: s,
      earlyFinish: f,
      lateFinish: f,
      durationDays: 1,
      isMilestone: false,
      name: `Task ${i}`,
    });
    if (i > 0) edges.push({ sourceId: `t${i - 1}`, targetId: `t${i}`, type: 'FS', lag: 0 });
  }
  return { tasks, edges };
}

function timePass({ tasks, edges }: { tasks: CpmTask[]; edges: CpmEdge[] }): number {
  const t = performance.now();
  runCpmForwardPass(tasks, edges, 't0', '2026-01-05');
  return performance.now() - t;
}

describe('cpmEngine perf guard (ADR-0015 amendment)', () => {
  // The long timeout lets a real regression fail on the assert, with its
  // number, instead of on vitest's default 5 s test timeout.
  it(
    'runs a 1000-task FS chain preview within the 33ms frame budget (p95)',
    { timeout: 60_000 },
    () => {
      const { tasks, edges } = buildFsChain(1000);
      const timings: number[] = [];
      // Warm-up (discard) — V8 JIT and map allocation.
      for (let i = 0; i < WARMUP_RUNS; i++) runCpmForwardPass(tasks, edges, 't0', '2026-01-05');

      for (let i = 0; i < SAMPLE_RUNS; i++) {
        const t = performance.now();
        runCpmForwardPass(tasks, edges, 't0', '2026-01-05');
        timings.push(performance.now() - t);
      }
      timings.sort((a, b) => a - b);
      const p95 = timings[Math.ceil(timings.length * 0.95) - 1];
      expect(p95).toBeLessThan(CEILING_MS);
    },
  );

  it(
    'scales close to linearly from a 1000-task to a 16000-task FS chain',
    { timeout: 120_000 },
    () => {
      const small = buildFsChain(SCALING_SMALL_SIZE);
      const large = buildFsChain(SCALING_LARGE_SIZE);
      for (let i = 0; i < WARMUP_RUNS; i++) {
        timePass(small);
        timePass(large);
      }

      const smallTimings: number[] = [];
      const largeTimings: number[] = [];
      for (let i = 0; i < SCALING_SAMPLE_RUNS; i++) {
        smallTimings.push(timePass(small));
        largeTimings.push(timePass(large));
      }
      expect(Math.min(...largeTimings) / Math.min(...smallTimings)).toBeLessThan(MAX_SCALING_RATIO);
    },
  );
});
