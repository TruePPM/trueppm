#!/usr/bin/env node
// Nightly flake hunt (#3547): re-run part of the e2e suite under CPU contention
// so a latent window-of-existence race fails here instead of on main.
//
// One night runs one slice of the spec files; the slice rotates with the date,
// so every spec is selected once every FLAKE_HUNT_SLICES nights. A slice cut off
// by the global timeout misses the same tail files each time: raise the slice
// count. The selected files are printed. Failures are written to the flaky
// ledger by web:flaky-ledger (`flaky-ledger.mjs record-repeat`), not here.
//
//   node scripts/flake-hunt.mjs                  tonight's slice
//   node scripts/flake-hunt.mjs e2e/a.spec.ts    just these files
//
// Env: FLAKE_HUNT_SLICES (4), FLAKE_HUNT_WORKERS (10), FLAKE_HUNT_REPEAT (3),
// FLAKE_HUNT_DAY (days since the epoch), FLAKE_HUNT_GLOBAL_TIMEOUT_MS (35 min).
// Exit code is Playwright's.
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { pathToFileURL } from 'node:url';

export const DEFAULT_SLICES = 4;

/** Spec files the mocked suite runs, matching playwright.config.ts's testIgnore. */
export function listSpecs(files) {
  return files
    .map((f) => f.replaceAll('\\', '/'))
    .filter((f) => f.endsWith('.spec.ts'))
    .filter((f) => !f.startsWith('integration/') && f !== 'marketing-shots.spec.ts')
    .sort();
}

/**
 * Tonight's slice: every `slices`-th file, starting at `day % slices`. Over any
 * `slices` consecutive days the slices are disjoint and cover every file.
 */
export function selectSlice(specs, day, slices = DEFAULT_SLICES) {
  if (!Number.isInteger(slices) || slices < 1) throw new Error(`bad slice count: ${slices}`);
  if (!Number.isInteger(day) || day < 0) throw new Error(`bad day: ${day}`);
  return specs.filter((_, i) => i % slices === day % slices);
}

/** The Playwright CLI arguments. Retries are always off: a retry hides the flake. */
export function playwrightArgs(files, { repeat, workers, globalTimeoutMs }) {
  return [
    'playwright',
    'test',
    // File arguments are regexes matched against the path; the leading slash and
    // trailing anchor stop `task.spec.ts` from also selecting `subtask.spec.ts`.
    ...files.map((f) => `/${f.replace(/^e2e\//, '').replaceAll('.', '\\.')}$`),
    '--project=chromium',
    `--repeat-each=${repeat}`,
    `--workers=${workers}`,
    '--retries=0',
    `--global-timeout=${globalTimeoutMs}`,
    '--reporter=line,json,junit',
  ];
}

function main(argv) {
  const env = process.env;
  const slices = Number(env.FLAKE_HUNT_SLICES ?? DEFAULT_SLICES);
  const day = Number(env.FLAKE_HUNT_DAY ?? Math.floor(Date.now() / 86_400_000));
  const specs = listSpecs(readdirSync('e2e', { recursive: true }));
  const files = argv.length ? argv : selectSlice(specs, day, slices).map((f) => `e2e/${f}`);
  if (!files.length) {
    console.error('flake-hunt: no spec files selected — refusing to report a clean run.');
    return 2;
  }
  const options = {
    repeat: Number(env.FLAKE_HUNT_REPEAT ?? 3),
    workers: Number(env.FLAKE_HUNT_WORKERS ?? 10),
    globalTimeoutMs: Number(env.FLAKE_HUNT_GLOBAL_TIMEOUT_MS ?? 35 * 60_000),
  };
  console.log(
    `flake-hunt: day ${day}, slice ${day % slices} of ${slices}: ${files.length} of ${specs.length} spec files, ` +
      `repeat-each=${options.repeat} workers=${options.workers} on ${availableParallelism()} cores`,
  );
  for (const f of files) console.log(`  ${f}`);
  const run = spawnSync('npx', playwrightArgs(files, options), {
    stdio: 'inherit',
    env: {
      ...env,
      PLAYWRIGHT_JSON_OUTPUT_NAME: 'flake-hunt-report.json',
      PLAYWRIGHT_JUNIT_OUTPUT_NAME: 'flake-hunt-junit.xml',
    },
  });
  return run.status ?? 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main(process.argv.slice(2)));
}
