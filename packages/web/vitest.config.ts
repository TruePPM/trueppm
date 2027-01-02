/// <reference types="vitest" />
import { defineConfig, coverageConfigDefaults } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';

export default defineConfig({
  plugins: [react()],
  define: {
    __BUILD_SHA__: JSON.stringify('test-sha'),
    __APP_VERSION__: JSON.stringify('0.0.0-test'),
  },
  resolve: {
    alias: {
      '@': resolve(__dirname, 'src'),
    },
  },
  test: {
    // happy-dom initializes ~2x faster than jsdom per file (#1366; shard 2: 191s -> 112s).
    // The 21 files that need jsdom's stricter DOM (accessible-name computation, a
    // writable navigator.clipboard, storage/history behavior) opt back in per file with
    // a leading `// @vitest-environment jsdom`; add the same line to any new file that fails here.
    environment: 'happy-dom',
    setupFiles: ['src/test/setup.ts'],
    // Suppress ONLY the known orphan-XHR / abort noise, not every unhandled
    // rejection. Components that mount API-backed hooks (TanStack Query, polling)
    // occasionally leak a rejection after the test has finished and the component
    // unmounted — an aborted/canceled in-flight request, or the ERR_IPC_CHANNEL_CLOSED
    // that surfaces when the fork tears down while an orphan XHR is still settling.
    // The previous `dangerouslyIgnoreUnhandledErrors: true` swallowed *all* of these
    // blanket, which also hid genuine unhandled rejections from product code.
    // Returning `false` ignores an error; returning `undefined` lets it fail the run,
    // so a real rejection outside these signatures still trips the suite.
    onUnhandledError(error) {
      // Build one haystack from every field the signature might live in: jsdom
      // reports its XHR AggregateError as an Error whose *message* is
      // "AggregateError" (name stays "Error") with the telltale frames in the
      // stack, so matching on `name` alone misses it — key on the combined text.
      const haystack = [
        typeof error?.name === 'string' ? error.name : '',
        typeof error?.message === 'string' ? error.message : '',
        typeof error?.stack === 'string' ? error.stack : '',
        String(error),
      ].join('\n');
      const isOrphanXhrNoise =
        // jsdom raises this from its XHR internals when a component leaks an
        // in-flight request after unmount (TanStack Query polling / deferred
        // refetch). Keyed on the same jsdom-XHR stack signature that
        // src/test/setup.ts filters on the VirtualConsole path — the only code
        // that produces this frame — so both routes for this one noise source
        // stay suppressed while genuine product-code rejections still fail the run.
        /jsdom[\\/].+xhr/i.test(haystack) ||
        /ERR_IPC_CHANNEL_CLOSED/.test(haystack) ||
        /\b(AbortError|CanceledError)\b/.test(haystack) ||
        /the operation was aborted|request aborted|canceled|cancelled/i.test(haystack);
      if (isOrphanXhrNoise) return false;
    },
    // Exclude Playwright E2E specs — they use playwright's own runner, not Vitest.
    exclude: ['e2e/**', 'node_modules/**'],
    globals: true,
    // Run all tests in a single forked process — avoids spawning multiple workers
    // that each inflate their own jsdom + RTL heap, which caused OOM on the default
    // multi-fork pool when the suite grew past ~20 test files.
    // Vitest 4 removed `poolOptions`; `fileParallelism: false` is the documented
    // replacement for the old `forks.singleFork` (every test file runs sequentially
    // in one worker — same single-process heap profile).
    pool: 'forks',
    fileParallelism: false,
    coverage: {
      provider: 'istanbul',
      // The denominator is the whole shipped surface (#3442): a module no test
      // imports is instrumented and counts as 0%, where without `include` it would
      // simply be absent. Every `src/` module is `.ts` or `.tsx`; tests, type-only
      // modules, re-export barrels and test support are excluded below, each with
      // its reason. The package floor (`WEB_COVERAGE_MIN`, .gitlab-ci.yml) is
      // re-baselined against a full run of this denominator and then only moves up:
      // 93.72% of lines over 1,695 files, measured 2026-12-28.
      // Measured limit (2027-01-01, CI coverage at b6801ec139, 56,103 of 59,699
      // lines): 582 covered lines must be lost before 93 fails, and one mid-sized
      // test file alone covers 0 to 44 lines nothing else does (3 to 106 for four
      // of the largest tenth). The floor catches losing many test files, not one;
      // `web:diff-coverage` is what guards changed lines.
      include: ['src/**/*.{ts,tsx}'],
      // 'text' prints to stdout for the package-total CI gate; 'lcov' writes
      // coverage/lcov.info which `diff-cover` consumes for the diff-coverage
      // gate (see Makefile coverage-diff-web). 'json' writes coverage-final.json,
      // the istanbul data file that scripts/merge-coverage.mjs stitches across the
      // web:test shards in CI — a map-level merge in the cached node image, far
      // cheaper than the GNU lcov install (perl + binutils, ~5 min) it replaced.
      reporter: ['text', 'lcov', 'json'],
      reportsDirectory: './coverage',
      // Merge with the vitest defaults so node_modules, dist, etc. stay excluded.
      // A custom exclude list replaces (not extends) the defaults, so we must
      // spread coverageConfigDefaults.exclude explicitly.
      exclude: [
        ...coverageConfigDefaults.exclude,
        // Test files and test support are not shipped code.
        'src/**/*.{test,spec,test-d,spec-d}.{ts,tsx}',
        'src/test/**',
        // Ambient declarations: types only.
        'src/**/*.d.ts',
        // Hand-maintained type declarations, no runtime code (#2609).
        'src/api/types.ts',
        // Hand-written test double for the canvas-bound engine, not production code.
        'src/features/schedule/engine/GanttEngineStub.ts',
        // Re-export barrels: no executable statements of their own. The modules
        // they re-export are measured; tsc validates the re-exports.
        'src/api/index.ts',
        'src/components/dialog/index.ts',
        'src/components/FieldWrite/index.ts',
        'src/components/Toast/index.ts',
        'src/features/charts/index.ts',
        'src/features/programs/backlog/highlight.ts',
        'src/features/schedule/buildMode/index.ts',
        'src/features/schedule/engine/index.ts',
        // Type-only modules: interfaces and type aliases only, so there is nothing
        // to execute; tsc validates them.
        'src/features/board/card/types.ts',
        'src/features/project/backlog/types.ts',
        'src/features/schedule/engine/GanttEngine.ts',
        'src/router/routeHandle.ts',
        'src/workers/cpmWorker.types.ts',
      ],
      // No per-process thresholds: web:test is sharded (vitest --shard), so each
      // process only loads ~1/3 of the suite and would measure a partial coverage
      // total against the full denominator — tripping any threshold here. vitest
      // never sees the merged result (GNU lcov stitches the shards in web:coverage),
      // so the package-total line floor is enforced there instead, mirroring the
      // api:coverage --fail-under floor. The primary gate remains web:diff-coverage.
    },
  },
});
