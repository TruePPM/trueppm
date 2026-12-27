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
      // `include` is deliberately left unset: vitest 4 would instrument every
      // matching file outside the module graph (the old `all: true` behavior), so
      // the denominator is the imported subset, not the whole shipped surface.
      // Measured 2026-12-12 (#3442): web:coverage on main reads 92.82% lines over
      // the imported subset (92.02% on 2026-09-05, when 50 of 1,229 shipped `src/**`
      // modules were never executed; adding such modules at 0% lowers the total
      // by about 3pp). The package floor (`WEB_COVERAGE_MIN`, .gitlab-ci.yml) sits
      // just under the measurement at 90 and is a ratchet: it moves up only when a
      // fresh full measurement supports it. A brand-new `src/**` file with no test never entering
      // lcov.info (so web:diff-coverage has nothing to measure and passes at 100%)
      // is closed by scripts/check-added-files-covered.mjs, wired into web:coverage
      // (whose node image can run it; web:diff-coverage's python image cannot):
      // it fails the gate if any file added in the MR is absent from the merged
      // coverage map. Setting `include: ['src/**']` is not done yet: it needs a
      // fresh full run and an explicit `exclude` for the type-only modules. That
      // change lowers the measured total (about 3pp, to roughly 89.8, below the
      // current floor of 90), so it must re-baseline `WEB_COVERAGE_MIN` against its
      // own fresh measurement in the same commit: the floor is never lowered to admit
      // a regression, but a deliberate denominator change resets it.
      // `exclude` below still filters the loaded set (generated code, the test double).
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
        'src/test/**',
        // Hand-maintained, despite the generate:types script (#2609). Excluded
        // because it is a pure type-declaration file with no runtime code, not
        // because a generator owns it.
        'src/api/types.ts',
        // GanttEngineStub is a hand-written test double, not production code — it
        // stands in for the canvas-bound engine in component tests, so measuring its
        // own coverage is meaningless. The formerly-excluded engine/renderer files
        // (GanttEngineImpl.ts, GanttRenderer.ts, ScheduleAriaOverlay.tsx,
        // useGanttEngine.ts) are now instrumented: real unit tests exist for them
        // (GanttEngineImpl.test.ts, GanttRenderer.test.ts, ScheduleAriaOverlay.*.test.ts),
        // so the "not unit-testable in jsdom" rationale was stale — coverage was
        // measured and then discarded (issue 1510). The stale CanvasGanttTimeline.tsx
        // entry was dropped: that file no longer exists.
        'src/features/schedule/engine/GanttEngineStub.ts', // test double — not production code
        // Pure re-export barrel (web-rule 217 dialog primitives): it has no
        // executable statements, so v8 never records it in lcov even when
        // imported, and check-added-files-covered.mjs would flag it forever.
        // Its re-exports are validated by tsc; the underlying modules are tested.
        'src/components/dialog/index.ts',
        // Same rationale for the field-write status barrel: re-exports only.
        'src/components/FieldWrite/index.ts',
        // Same rationale for the shared chart layer's barrel: re-exports only.
        'src/features/charts/index.ts',
        // Type-only module: exports a single `interface RouteHandle` and no
        // executable statements, so istanbul never records it in lcov even when
        // imported, and check-added-files-covered.mjs would flag it forever.
        // Its shape is validated by tsc; its consumer (RouteTitle) is tested.
        'src/router/routeHandle.ts',
        // Type-only module: prop/density/EVM types for the BoardCard tree, no
        // executable statements — same rationale as routeHandle.ts above.
        'src/features/board/card/types.ts',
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
