/**
 * Pure helpers for the Schedule scale benchmark (#3832). No Playwright, no Node
 * imports: the spec supplies the machine facts, so every function here is
 * unit-tested under vitest (`src/lib/benchHarness.test.ts`).
 */

export type BenchPayload = 'slim' | 'full';

/** The slim route's ceiling (`schedule_too_large` above it, #3382). */
export const SLIM_CEILING = 20_000;

export interface MachineStamp {
  os: string;
  cpu: string;
  cores: number;
  memGiB: number;
  browser: string;
  baseURL: string;
}

export interface OsFacts {
  type: string;
  release: string;
  platform: string;
  arch: string;
  cpuModel: string | undefined;
  cores: number;
  totalMemBytes: number;
}

/** A result without this block is not publishable (the lesson of #3829). */
export function machineStamp(os: OsFacts, browser: string, baseURL: string): MachineStamp {
  return {
    os: `${os.type} ${os.release} (${os.platform} ${os.arch})`,
    cpu: os.cpuModel ?? 'unknown',
    cores: os.cores,
    memGiB: Math.round(os.totalMemBytes / 2 ** 30),
    browser,
    baseURL,
  };
}

/** Nearest-rank-style percentile over an ascending array; null when empty. */
export function percentile(sorted: readonly number[], p: number): number | null {
  if (sorted.length === 0) return null;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? null;
}

export function summarizeMoves(moves: readonly number[]) {
  const sorted = [...moves].sort((a, b) => a - b);
  return {
    samples: sorted.length,
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    max: sorted.at(-1) ?? null,
  };
}

export interface LongTask {
  start: number;
  duration: number;
}

export function summarizeLongTasks(tasks: readonly LongTask[]) {
  return {
    count: tasks.length,
    totalMs: Math.round(tasks.reduce((s, t) => s + t.duration, 0)),
    maxMs: Math.round(tasks.reduce((m, t) => Math.max(m, t.duration), 0)),
  };
}

/**
 * What the slim bootstrap did for this run. Above {@link SLIM_CEILING} the server
 * answers 400 and the client walks the full list, so a 50k or 100k "slim" run is a
 * full-walk run; recording the outcome keeps that from being read as a slim number.
 */
export type BootstrapOutcome = 'served' | 'refused_too_large' | 'unavailable' | 'blocked_by_bench';

export function classifyBootstrap(
  status: number | null,
  blockedByBench: boolean,
): BootstrapOutcome {
  if (blockedByBench) return 'blocked_by_bench';
  if (status === 200) return 'served';
  if (status === 400) return 'refused_too_large';
  return 'unavailable';
}

export interface BenchResult {
  issue: 3832;
  recordedAt: string;
  dryRun: boolean;
  machine: MachineStamp;
  project: string;
  taskCount: number | null;
  payload: BenchPayload;
  slimCeiling: number;
  bootstrap: { outcome: BootstrapOutcome; requests: number; bytes: number };
  fullWalk: { requests: number; bytes: number };
  firstBarMs: number;
  interactiveMs: number;
  wallToFirstBarMs: number;
  jsHeapUsedMiB: number | null;
  jsHeapTotalMiB: number | null;
  longTasksDuringLoad: ReturnType<typeof summarizeLongTasks>;
  pointerMoveToFrameMs: ReturnType<typeof summarizeMoves>;
}

/** Field problems that make a result unpublishable; empty means it is complete. */
export function validateResult(r: Partial<BenchResult>): string[] {
  const problems: string[] = [];
  const m = r.machine;
  if (!m) problems.push('machine');
  else {
    for (const k of ['os', 'cpu', 'browser', 'baseURL'] as const) {
      if (!m[k] || m[k] === 'unknown') problems.push(`machine.${k}`);
    }
    if (!(m.cores > 0)) problems.push('machine.cores');
    if (!(m.memGiB > 0)) problems.push('machine.memGiB');
  }
  if (r.payload !== 'slim' && r.payload !== 'full') problems.push('payload');
  if (!r.recordedAt) problems.push('recordedAt');
  if (typeof r.firstBarMs !== 'number' || r.firstBarMs <= 0) problems.push('firstBarMs');
  if (typeof r.interactiveMs !== 'number' || r.interactiveMs <= 0) problems.push('interactiveMs');
  if (r.taskCount === null || r.taskCount === undefined) problems.push('taskCount');
  if (!r.bootstrap) problems.push('bootstrap');
  if (!r.fullWalk) problems.push('fullWalk');
  return problems;
}

const mib = (bytes: number): string => (bytes / 2 ** 20).toFixed(1);
const fmt = (n: number | null): string => (n === null ? 'n/a' : String(Math.round(n * 10) / 10));

/**
 * One markdown row per result. A dry run is labeled so a mocked 500-task figure can
 * never be pasted into sizing.md as a measurement.
 */
export function renderMarkdownTable(results: readonly BenchResult[]): string {
  const head =
    '| Tasks | Payload | Bootstrap | Bootstrap MiB | Full walk MiB | First bar ms | Interactive ms | Heap MiB | Long tasks (n / total ms) | Pointer p95 ms | Machine |\n' +
    '|---|---|---|---|---|---|---|---|---|---|---|';
  const rows = results.map((r) => {
    const tasks = `${r.taskCount ?? 'n/a'}${r.dryRun ? ' (DRY RUN, mocked)' : ''}`;
    return [
      tasks,
      r.payload,
      r.bootstrap.outcome,
      mib(r.bootstrap.bytes),
      mib(r.fullWalk.bytes),
      fmt(r.firstBarMs),
      fmt(r.interactiveMs),
      fmt(r.jsHeapUsedMiB),
      `${r.longTasksDuringLoad.count} / ${r.longTasksDuringLoad.totalMs}`,
      fmt(r.pointerMoveToFrameMs.p95),
      `${r.machine.cpu}, ${r.machine.cores} cores, ${r.machine.memGiB} GiB, ${r.machine.browser}`,
    ].join(' | ');
  });
  return [head, ...rows.map((row) => `| ${row} |`)].join('\n');
}
