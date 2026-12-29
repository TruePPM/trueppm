import { defineConfig, devices } from '@playwright/test';

import { previewPort, UNANSWERED_API_URL } from './e2e/ports';

const DRY_RUN = process.env['BENCH_DRY_RUN'] === '1';
const DRY_ORIGIN = `http://127.0.0.1:${previewPort()}`;

/**
 * Browser-side Schedule scale benchmark (#3832). Off every pipeline by design:
 * `playwright.config.ts` roots at `./e2e` and only collects `*.spec.ts`, and this
 * tree uses `*.bench.ts`, so `web:e2e` never picks it up. Run it by hand or from
 * the schedule-only `web:schedule-bench` job against a live stack seeded with
 * `seed_capacity` — see `e2e/bench/README.md`.
 *
 * No `webServer`: the target is a production build behind `vite preview` (or any
 * deployed origin) named by `BENCH_BASE_URL`. A dev server would measure React's
 * development build, which is not what a self-hoster runs.
 */
export default defineConfig({
  testDir: './e2e/bench',
  // Playwright empties outputDir at the start of every run. BENCH_OUT defaults to
  // test-results/bench, so the default outputDir (test-results) would delete the
  // slim run's result files when the job's full-payload run starts (#5263).
  outputDir: './test-results/bench-playwright',
  testMatch: '**/*.bench.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 15 * 60_000,
  reporter: [['list']],
  use: {
    baseURL: process.env['BENCH_BASE_URL'] ?? (DRY_RUN ? DRY_ORIGIN : 'http://127.0.0.1:4173'),
  },
  // Only the dry run starts a server (a mocked API behind a production preview); a
  // real run targets the stack named by BENCH_BASE_URL.
  ...(DRY_RUN
    ? {
        webServer: {
          command: `npm run preview -- --host 127.0.0.1 --port ${previewPort()} --strictPort`,
          url: DRY_ORIGIN,
          // The dry run mocks the API, so its proxy must reach nothing (#5625).
          env: { API_URL: UNANSWERED_API_URL },
          reuseExistingServer: true,
          timeout: 120_000,
        },
      }
    : {}),
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        // Exposes unquantized performance.memory.usedJSHeapSize.
        launchOptions: { args: ['--enable-precise-memory-info'] },
      },
    },
  ],
});
