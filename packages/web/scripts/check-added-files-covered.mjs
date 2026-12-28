#!/usr/bin/env node
// Fails the coverage gate when a file ADDED in the MR was never executed by the
// test run — the "brand-new untested file" dodge (issue 1510).
//
// `coverage.include` covers all of src/** (#3442), so an untested file is listed in
// lcov.info with every line at 0 hits. web:diff-coverage counts it, but as one
// percentage over the whole diff, so a small untested file can hide inside an 80%
// pass. This check asks only that each added file ran at all: at least one line or
// function hit, or nothing executable in it. It demands no percentage.
//
// Runs inside web:coverage (the node image that produces the merged lcov —
// web:diff-coverage runs on python:3.11-slim with no node). Outside an MR
// context (main pipelines) there is no diff to check and it exits 0.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const PACKAGE_MARKER = '/packages/web/';

// Mirror of the coverage-relevant exclusions in vitest.config.ts (its
// `coverage.exclude` plus vitest's own default of not counting test files).
// KEEP IN SYNC with vitest.config.ts — a file excluded from coverage there must
// be exempt here, or every MR adding one would fail this check spuriously.
const EXEMPT_PATTERNS = [
  /\.d\.ts$/,
  /\.(test|spec)(-d)?\.[cm]?[jt]sx?$/, // incl. `.test-d.ts` type tests (vitest's default coverage exclude covers them)
  /^src\/test\//,
  /^src\/api\/types\.ts$/, // hand-maintained type declarations
  /^src\/features\/schedule\/engine\/GanttEngineStub\.ts$/, // test double
  // Re-export barrels (no coverable statements)
  /^src\/api\/index\.ts$/,
  /^src\/components\/(dialog|FieldWrite|Toast)\/index\.ts$/,
  /^src\/features\/charts\/index\.ts$/,
  /^src\/features\/programs\/backlog\/highlight\.ts$/,
  /^src\/features\/schedule\/(buildMode|engine)\/index\.ts$/,
  // Type-only modules
  /^src\/features\/board\/card\/types\.ts$/,
  /^src\/features\/project\/backlog\/types\.ts$/,
  /^src\/features\/schedule\/engine\/GanttEngine\.ts$/,
  /^src\/router\/routeHandle\.ts$/,
  /^src\/workers\/cpmWorker\.types\.ts$/,
];

const ELIGIBLE_EXT = /\.[cm]?[jt]sx?$/;

// A repo-relative path (as printed by `git diff --name-only`) is subject to the
// check when it is web source that vitest would put in the coverage report.
export function isCoverageEligible(repoPath) {
  if (!repoPath.startsWith('packages/web/src/')) return false;
  const rel = repoPath.slice('packages/web/'.length);
  if (!ELIGIBLE_EXT.test(rel)) return false;
  return !EXEMPT_PATTERNS.some((p) => p.test(rel));
}

// Extract the package-relative source paths (`src/...`) that the test run executed,
// from an lcov tracefile: a record counts when it has a line or function hit, or has
// no executable lines at all. With `coverage.include` set, a never-imported file is
// present with every count at 0, so presence alone proves nothing.
// merge-coverage.mjs rebases every SF: entry onto one canonical absolute path under
// .../packages/web/, so slicing after the LAST marker yields the package-relative
// path regardless of which builds_dir the shards ran on.
export function coveredRelPaths(lcovText) {
  const covered = new Set();
  let path = '';
  let executable = false;
  let hit = false;
  for (const line of lcovText.split('\n')) {
    if (line.startsWith('SF:')) {
      const sf = line.slice(3).trim();
      const idx = sf.lastIndexOf(PACKAGE_MARKER);
      path = idx === -1 ? sf : sf.slice(idx + PACKAGE_MARKER.length);
      executable = false;
      hit = false;
    } else if (line.startsWith('DA:')) {
      executable = true;
      if (Number(line.slice(3).split(',')[1]) > 0) hit = true;
    } else if (line.startsWith('FNDA:')) {
      if (Number.parseInt(line.slice(5), 10) > 0) hit = true;
    } else if (line.trim() === 'end_of_record' && (hit || !executable)) {
      covered.add(path);
    }
  }
  return covered;
}

// Return the added files that are eligible but were not executed.
export function findUncoveredAdded(addedRepoPaths, covered) {
  return addedRepoPaths
    .filter(isCoverageEligible)
    .filter((repoPath) => !covered.has(repoPath.slice('packages/web/'.length)));
}

function main() {
  const target = process.env.CI_MERGE_REQUEST_TARGET_BRANCH_NAME ?? process.argv[2];
  if (!target) {
    console.log('check-added-files-covered: no target branch (not an MR pipeline) — skipped');
    return;
  }

  const lcovPath = resolve(process.cwd(), 'coverage/lcov.info');
  if (!existsSync(lcovPath)) {
    console.error(`ERROR: ${lcovPath} missing — run after merge-coverage.mjs has written it`);
    process.exit(1);
  }

  // Repo-relative paths of files ADDED on this branch vs the merge-base.
  const added = execFileSync(
    'git',
    ['diff', '--name-only', '--diff-filter=A', `origin/${target}...HEAD`],
    { encoding: 'utf-8' },
  )
    .split('\n')
    .filter(Boolean);

  const uncovered = findUncoveredAdded(added, coveredRelPaths(readFileSync(lcovPath, 'utf-8')));
  if (uncovered.length > 0) {
    console.error(
      'ERROR: files added in this MR were never executed by the test run. Add a test that\n' +
        'exercises each file (or, if it is genuinely not unit-testable, add it to the\n' +
        'coverage excludes in vitest.config.ts AND the exempt list in this script):',
    );
    for (const f of uncovered) console.error(`  - ${f}`);
    process.exit(1);
  }
  console.log(
    `check-added-files-covered: ${added.length} added file(s), all eligible ones executed`,
  );
}

// Side effects only when invoked directly; importing for unit tests is inert.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
