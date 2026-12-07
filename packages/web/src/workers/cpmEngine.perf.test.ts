/**
 * Performance guard for the native-TS drag-preview CPM worker.
 *
 * ADR-0015 amendment (Issue #19) keeps the Gantt drag-preview on a native
 * TypeScript forward pass rather than migrating to the Rust WASM build.
 * This test enforces the frame-budget commitment made in that amendment:
 * a 1000-task FS chain preview must complete in < 33 ms p95 (≥30 fps).
 *
 * When this test fails, the amendment's trigger condition is met — consider
 * executing the WASM migration path documented in ADR-0015.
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
 * that a real regression still blocks. It is a frame-budget guard, not a
 * complexity check: a slowdown that stays inside the ceiling passes, whatever
 * its big-O.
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
});
