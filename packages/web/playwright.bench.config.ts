import { defineConfig, devices } from '@playwright/test';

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
  testMatch: '**/*.bench.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 15 * 60_000,
  reporter: [['list']],
  use: {
    baseURL: process.env['BENCH_BASE_URL'] ?? 'http://127.0.0.1:4173',
  },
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
