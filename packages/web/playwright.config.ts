import { defineConfig, devices } from '@playwright/test';

import { previewPort, UNANSWERED_API_URL } from './e2e/ports';

/**
 * Playwright E2E configuration.
 *
 * Local: runs against `vite preview` (production build served at :4173, or the
 *        port `TRUEPPM_E2E_PORT` names — see the port note below).
 *        Build first: `npm run build && npx playwright test`
 *
 * CI: web:e2e job builds the app then starts preview automatically via webServer.
 *     Chromium only. Firefox and WebKit run the golden-path specs through
 *     playwright.crossbrowser.config.ts, on a schedule, not on every MR.
 *
 * Host: everything is pinned to 127.0.0.1 (not `localhost`). On macOS `localhost`
 * resolves to ::1 (IPv6) first and `vite preview` then binds IPv6-only, but
 * Playwright's webServer readiness probe connects over IPv4 — so the probe never
 * reaches the server and times out after 120s even though vite reports "ready".
 * CI (Linux) happens to route localhost→127.0.0.1 throughout and stays green,
 * which is exactly why this never surfaced there. Forcing IPv4 end-to-end makes
 * local runs work and keeps CI identical. (#1116)
 *
 * Port: NOT a constant, deliberately. `reuseExistingServer` below identifies an
 * existing server by port alone, so a hardcoded 4173 makes every git worktree on
 * the machine share one preview server and silently assert against whichever
 * checkout started it. `previewPort()` reads the per-worktree `TRUEPPM_E2E_PORT`
 * that `scripts/wt new` writes into `.envrc`; unset, it is 4173, so the main
 * checkout and every CI job are byte-identical to before. The full rationale is
 * in `e2e/ports.ts` — read it before collapsing this back to a literal. (#3514)
 */
const PORT = previewPort();
const ORIGIN = `http://127.0.0.1:${PORT}`;

export default defineConfig({
  testDir: './e2e',
  // Integration specs require a live Django stack and run only in the
  // main-only `web:integration` job via playwright.integration.config.ts.
  // marketing-shots is an opt-in capture run driven by
  // playwright.marketing.config.ts; it expects a live dev server you started
  // yourself (:5173, or TRUEPPM_E2E_DEV_PORT).
  testIgnore: ['integration/**', 'marketing-shots.spec.ts'],
  fullyParallel: true,
  // Fail fast on focused tests (.only) in CI — prevents accidental partial runs.
  forbidOnly: !!process.env.CI,
  // One retry in CI (down from 2, issue 1514): a single retry still absorbs the
  // genuinely non-deterministic infra hiccup (a runner network blip), but does
  // NOT let a test that fails 2-of-3 attempts green the job — that class of flake
  // was invisible noise under 2 retries. The web:e2e:report job's flaky-outcome
  // check (scripts/check-flaky.mjs) surfaces any test that only passed on retry,
  // so a retry masks nothing silently. Local stays at 0 — flakes must be visible
  // the moment they are introduced. Contrast playwright.integration.config.ts (0).
  retries: process.env.CI ? 1 : 0,
  // CI runners are sized at 4 cores; mocked specs are stateless so worker
  // isolation is safe. Local default is Playwright's 50% of cores.
  workers: process.env.CI ? 4 : undefined,
  reporter: process.env.CI ? 'line' : 'html',
  use: {
    baseURL: ORIGIN,
    // The preview build registers the PWA worker (ADR-1523). Playwright's
    // `page.route` does not see requests a worker sits in front of, so a precache
    // between a spec and its mocks would make mocks silently partial. Blocked for
    // every spec; e2e/pwa-*.spec.ts opts back in with `serviceWorkers: 'allow'`.
    serviceWorkers: 'block',
    trace: 'on-first-retry',
    // Emulate `prefers-reduced-motion: reduce` for every spec. The app gates all
    // decorative animation behind Tailwind's `motion-safe:` variant (drawer
    // slide, `animate-pulse` loading skeletons, `animate-spin` refresh icons,
    // the save-bar slide), so this disables them wholesale in tests. A looping
    // `animate-pulse` skeleton left running by a still-loading section keeps its
    // layout perpetually in motion, which trips Playwright's actionability
    // "element is stable" check and surfaces as a nondeterministic 30s click
    // timeout on unrelated controls — the subtasks-drawer flake (#1655). Reduced
    // motion is also how real assistive-tech users experience the app, so this
    // makes the e2e environment more representative, not less. (#1655)
    //
    // Must live under `contextOptions`: Playwright dropped `reducedMotion` from
    // the top-level `use` fixtures, and `_combinedContextOptions` only forwards
    // the keys it destructures plus a spread of `contextOptions`. A top-level
    // `reducedMotion` is therefore silently discarded — which is what had been
    // happening here, leaving every spec running with animation enabled. (#2382)
    contextOptions: {
      reducedMotion: 'reduce',
    },
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
  webServer: {
    // `vite preview` serves the production build (requires `npm run build` first).
    // In CI the build step runs before this config; locally run `npm run build` once.
    // `--host 127.0.0.1` forces an IPv4 bind so the readiness probe below can reach
    // it on macOS (see the host note in the file header).
    //
    // `--port` and `url` must both come from PORT: a preview served on one port
    // while `baseURL`/`url` name another is the same silent-wrong-server failure
    // the per-worktree port exists to close. `--strictPort` is load-bearing for
    // the same reason — without it vite quietly increments to the next free port
    // when ours is taken, and the run then probes (or asserts against) a server
    // that is not the one it started.
    command: `npm run preview -- --host 127.0.0.1 --port ${PORT} --strictPort`,
    url: ORIGIN,
    // Aim the preview proxy at nothing, even if this shell exports API_URL (#5625).
    env: { API_URL: UNANSWERED_API_URL },
    // Reuse an already-running preview server locally; always start fresh in CI.
    // With PORT per worktree the only server this can ever adopt is THIS
    // worktree's own, which is what makes the reuse safe rather than a lottery.
    // An adopted server keeps the proxy target it was started with: `env` above
    // applies only to a server this run starts.
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
    // Mocked specs intercept /api/* and /ws/* at the browser. Whatever a spec
    // leaves unmocked reaches the preview proxy, which `env` above points at an
    // address nothing answers on, so it fails with ECONNREFUSED noise.
    // Suppress preview stdout/stderr in CI — real test failures surface
    // through Playwright's own reporting, not vite's proxy log.
    stdout: process.env.CI ? 'ignore' : 'pipe',
    stderr: process.env.CI ? 'ignore' : 'pipe',
  },
});
