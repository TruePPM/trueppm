import { test, expect } from './fixtures/coverage';
import { setupCatchAll } from './fixtures/api-mocks';
import { pinFixtureClock } from './fixtures/fixture-clock';
import { pinShellV1 } from './fixtures/shell-pin';

// The v1 forecast bar. v2's Forecast page: shell-v2-forecast.spec.ts and
// shell-v2-pin-coverage.spec.ts.
test.beforeEach(async ({ page }) => {
  await pinShellV1(page);
});

/**
 * Monte Carlo integration tests for the Schedule view — issue #333, consolidated
 * onto the single ScheduleForecastBar by ADR-0144 / #1231 (web rule 189).
 *
 * Covers:
 * - P50/P80/P95 markers visible on the Gantt timeline
 * - The consolidated bar shows the P80 chip with its delta vs CPM finish — once
 * - Rerun is absent only while the SERVER reports the forecast current (#3140);
 *   otherwise it appears with the notice the server's evidence supports, and
 *   drives the recomputing indicator (#3132)
 * - The Rerun gate survives a reload — the predicate is not session state (#3140)
 * - Details panel opens on the Details button
 * - The bar expands to the histogram + sensitivity tornado
 * - The percentiles render on exactly one surface (no two-surface double-claim)
 */

const PROJECT_ID = 'e2e-mc-00000000-0000-0000-0000-000000000099';

const FIXTURE_PROJECTS = [
  {
    id: PROJECT_ID,
    name: 'MC Test Project',
    description: '',
    start_date: '2026-09-01',
    calendar: 'default',
  },
];

const FIXTURE_TASKS = [
  {
    id: 'mc-t1',
    wbs_path: '1',
    name: 'Phase 1',
    early_start: '2026-09-01',
    early_finish: '2026-11-30',
    planned_start: '2026-09-01',
    duration: 60,
    percent_complete: 0,
    is_critical: true,
    is_milestone: false,
    is_summary: true,
    optimistic_duration: null,
    pessimistic_duration: null,
    most_likely_duration: null,
    notes: '',
    server_version: 1,
  },
  {
    id: 'mc-t2',
    wbs_path: '1.1',
    name: 'Backend API',
    early_start: '2026-09-01',
    early_finish: '2026-10-20',
    planned_start: '2026-09-01',
    duration: 50,
    percent_complete: 0,
    is_critical: true,
    is_milestone: false,
    is_summary: false,
    optimistic_duration: 40,
    pessimistic_duration: 65,
    most_likely_duration: 50,
    notes: '',
    server_version: 1,
  },
];

/** CPM finish = max(task.finish) for non-milestones = '2026-11-30' */

const FIXTURE_MC_RESULT = {
  project_id: PROJECT_ID,
  runs: 500,
  p50: '2026-11-15',
  p80: '2026-12-10',
  p95: '2026-12-28',
  histogram_buckets: [
    { date: '2026-10-26', count: 50 },
    { date: '2026-11-02', count: 90 },
    { date: '2026-11-09', count: 120 },
    { date: '2026-11-16', count: 100 },
    { date: '2026-11-23', count: 70 },
    { date: '2026-11-30', count: 45 },
    { date: '2026-12-07', count: 18 },
    { date: '2026-12-14', count: 7 },
  ],
  last_run_at: '2026-05-09T10:00:00Z',
  // The server states forecast freshness explicitly on every branch (#3140);
  // `current` is what withholds the Rerun button, and it is the only value that
  // does. Specs that need the stale arc override it per-route.
  forecast_staleness: 'current',
  plan_version: 412,
  plan_version_current: 412,
  // Server-computed risk fields (#987). cpm_finish = '2026-11-30' → P80
  // (2026-12-10) is +10d. confidence_curve is the cumulative share of the
  // buckets above (500 runs), which the panel renders directly.
  cpm_finish: '2026-11-30',
  delta_vs_cpm: { p50: -15, p80: 10, p95: 28 },
  // Added time (#2531): the same gap, carried with the server-owned state so the
  // shell can render it without re-deciding what a premium of 0 would mean.
  risk_premium_state: 'premium',
  risk_premium_days: 10,
  risk_premium_ratio: 0.05,
  risk_premium_band: null,
  risk_premium_as_of: '2026-05-09T10:00:00Z',
  risk_premium_reason: null,
  risk_premium_cpm_finish: '2026-11-30',
  risk_premium_p80: '2026-12-10',
  confidence_curve: [
    { date: '2026-10-26', pct: 10 },
    { date: '2026-11-02', pct: 28 },
    { date: '2026-11-09', pct: 52 },
    { date: '2026-11-16', pct: 72 },
    { date: '2026-11-23', pct: 86 },
    { date: '2026-11-30', pct: 95 },
    { date: '2026-12-07', pct: 98.6 },
    { date: '2026-12-14', pct: 100 },
  ],
  // Duration-sensitivity tornado (ADR-0140) — Backend API drives the finish.
  sensitivity: [
    { task_id: 'mc-t2', index: 0.88, criticality_index: 0.7, ssi: 0.54, cruciality: 0.93 },
  ],
  criticality: [
    { task_id: 'mc-t1', criticality_index: 1 },
    { task_id: 'mc-t2', criticality_index: 0.7 },
  ],
};

/** Forecast run history (ADR-0175, #961): newest-first with per-run deltas. */
const FIXTURE_MC_HISTORY = {
  results: [
    {
      id: 'run-2',
      taken_at: '2026-05-09T10:00:00Z',
      p50: '2026-11-15',
      p80: '2026-12-10',
      p95: '2026-12-28',
      cpm_finish: '2026-11-30',
      n_simulations: 500,
      task_count: 2,
      delta: { p50: 5, p80: 14, p95: 9 },
      triggered_by_name: 'P M',
    },
    {
      id: 'run-1',
      taken_at: '2026-05-02T10:00:00Z',
      p50: '2026-11-10',
      p80: '2026-11-26',
      p95: '2026-12-19',
      cpm_finish: '2026-11-30',
      n_simulations: 500,
      task_count: 2,
      delta: null,
      triggered_by_name: 'P M',
    },
  ],
  cap: 100,
};

async function gotoScheduleWithMC(
  page: import('@playwright/test').Page,
  mcResult: Record<string, unknown> = FIXTURE_MC_RESULT,
  // Project role of the signed-in user. Defaults to Admin (300); the Viewer
  // test below passes ROLE_VIEWER to prove the forecast is not role-gated
  // (#2492). Literal ordinals match the convention in the rest of this tree —
  // #2489 renumbers ROLE_VIEWER 0 -> 1 and will sweep them.
  role = 300,
) {
  await page.addInitScript(() => {
    localStorage.setItem(
      'trueppm-auth',
      JSON.stringify({
        state: { accessToken: 'e2e-token', refreshToken: 'e2e-refresh', isAuthenticated: true },
        version: 0,
      }),
    );
  });

  await page.route('**/api/v1/projects/', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ count: 1, next: null, previous: null, results: FIXTURE_PROJECTS }),
    }),
  );
  // Project detail — ProjectShell gates every project route on this query (#1111).
  // An object-shaped 200 keeps the shell mounted; without it the beforeEach
  // catch-all serves a list `{count,results}` that fails ProjectShell's field
  // reads (the #1190 vector). Real shape mirrors schedule.spec.ts.
  await page.route(`**/api/v1/projects/${PROJECT_ID}/`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        id: PROJECT_ID,
        name: 'MC Test Project',
        description: '',
        start_date: '2026-09-01',
        calendar: 'default',
        estimation_mode: 'open',
        agile_features: false,
        methodology: 'WATERFALL',
        code: '',
        health: 'AUTO',
        visibility: 'WORKSPACE',
        timezone: '',
        default_view: 'SCHEDULE',
        lead: null,
        lead_detail: null,
        iteration_label: 'Sprint',
        is_archived: false,
        archived_at: null,
        archived_by: null,
        recalculated_at: null,
        is_sample: false,
        program_detail: null,
        server_version: 1,
      }),
    }),
  );
  await page.route('**/api/v1/projects/*/presence/', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) }),
  );
  await page.route('**/api/v1/projects/*/status-summary/', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        task_count: 2,
        health_band: 'on_track',
        monte_carlo_p80: '2026-12-10',
        at_risk_count: 0,
        critical_count: 0,
        at_risk_tasks: [],
        critical_tasks: [],
        last_saved: null,
        recalculated_at: null,
      }),
    }),
  );
  await page.route(`**/api/v1/projects/${PROJECT_ID}/overview/`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        schedule_health: 'unknown',
        spi: null,
        tasks_late_count: 0,
        critical_task_count: 2,
        total_tasks: 2,
        complete_tasks: 0,
        next_milestone: null,
        team_utilization_pct: null,
        owner_name: null,
        start_date: '2026-09-01',
      }),
    }),
  );
  await page.route(`**/api/v1/projects/${PROJECT_ID}/attention/`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ items: [] }),
    }),
  );
  await page.route(`**/api/v1/projects/${PROJECT_ID}/my-tasks/`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ tasks: [] }),
    }),
  );
  await page.route('**/api/v1/tasks/**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ count: 2, next: null, previous: null, results: FIXTURE_TASKS }),
    }),
  );
  await page.route('**/api/v1/dependencies/**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ count: 0, next: null, previous: null, results: [] }),
    }),
  );
  await page.route(`**/api/v1/projects/${PROJECT_ID}/monte-carlo/latest/`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(mcResult),
    }),
  );
  await page.route(`**/api/v1/projects/${PROJECT_ID}/monte-carlo/history/`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(FIXTURE_MC_HISTORY),
    }),
  );
  // Stub current-user for role gating
  await page.route('**/api/v1/auth/me/', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ id: 'u1', email: 'pm@example.com' }),
    }),
  );
  // Current-user role comes from GET /projects/{id}/members/?self=true — a LIST
  // (many=True), from which useCurrentUserRole reads res.data[0].role. The old
  // /projects/{id}/role/ mock hit a nonexistent endpoint, so the bar rendered
  // role-less; this mocks the real endpoint with a row carrying `role`.
  const membership = [{ id: 'mem-self', role, user: 'u1' }];
  await page.route(`**/api/v1/projects/${PROJECT_ID}/members/**`, (route) => {
    if (route.request().method() === 'GET') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(membership),
      });
    }
    return route.continue();
  });

  await page.goto(`/projects/${PROJECT_ID}/schedule`);
}

const MC_TASK_RUN_ID = '00000000-0000-4000-8000-00000000c0de';

// Catch-all 401-guard, registered in a top-level beforeEach so it is the EARLIEST
// route — every specific route added later (per-test handlers and gotoScheduleWithMC)
// wins over it by Playwright's LIFO precedence. Any endpoint the app-wide shell +
// ⌘K palette read but these specs do not mock (programs, sprints, velocity, …)
// would otherwise cascade through 401-recovery into the SessionExpired banner,
// which then intercepts every click. #647's extra app-wide subscriptions removed
// the timing slack that previously let these specs pass without the guard. It must
// NOT live in gotoScheduleWithMC: that runs after the per-test /monte-carlo/ route
// here, and a late catch-all would shadow it (the recomputing-indicator test).
test.beforeEach(async ({ page }) => {
  await pinFixtureClock(page);
  // Shared 404 catch-all (issue 1513): unmocked endpoints 404 loudly instead of
  // being masked by a permissive 200-list body (the #1190 flake class).
  await setupCatchAll(page);
});

test.describe('Monte Carlo Schedule Integration (#333)', () => {
  test('P50/P80/P95 markers are visible on the Gantt timeline', async ({ page }) => {
    // Wider than the 1280 default on purpose, and now for two reasons.
    //
    // This is the one test in the file that needs all three markers on screen at
    // once, and the bar track is whatever is left after the outline — so at 1280
    // the assertion silently doubled as "the outline is no wider than N".
    // `Desktop Chrome`'s 1280px left just enough headroom by luck, and two
    // separate changes spent it: #3026's 34px structural-nudge lane and #3023's
    // Links column. Both widen the outline, both narrow the canvas, and P95 —
    // the rightmost marker — started self-hiding while P50/P80 stayed.
    //
    // Stated as an explicit viewport rather than tuned back to the edge: a test
    // whose premise is "these three fit at once" should say how much room it
    // needs, not inherit it from a default and fail for a reason that has
    // nothing to do with Monte Carlo whenever a neighbouring surface grows.
    await page.setViewportSize({ width: 1600, height: 900 });
    await gotoScheduleWithMC(page);

    // Markers mount once the canvas engine is ready. They self-hide when
    // outside the viewport (style.visibility = 'hidden' when x < -120 or
    // x > viewportWidth + 4), so wait for DOM attach (not visibility), then
    // scroll the canvas so all three come into view.
    //
    // Centered on the MIDPOINT OF THE P50…P95 SPAN, not on P80. Those are not
    // the same point — the percentiles are not evenly spaced — and centering on
    // the middle *percentile* silently spends whatever slack the canvas happens
    // to have on one side. That made this spec a tripwire for the outline's
    // width rather than for the markers: #3026 gave the outline a 34px
    // structural-nudge lane on a fine pointer, the canvas lost exactly that,
    // and P95 (the rightmost) fell off the edge while P50/P80 stayed. Centering
    // the span the assertion is about makes the test robust to any future change
    // in how much width the outline takes.
    //
    // Each marker's inline `style.left` is viewport-relative; adding the current
    // scrollLeft recovers its canvas-origin coordinate.
    await page.waitForSelector('[data-testid="mc-marker-p80"]', {
      state: 'attached',
      timeout: 10_000,
    });
    await page.evaluate(() => {
      const scroller = document.querySelector<HTMLElement>(
        '[data-testid="schedule-canvas-scroll"]',
      );
      if (!scroller) return;
      const originOf = (id: string) => {
        const el = document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
        return el ? Number.parseFloat(el.style.left || '0') + scroller.scrollLeft : null;
      };
      const first = originOf('mc-marker-p50');
      const last = originOf('mc-marker-p95');
      if (first === null || last === null) return;
      scroller.scrollLeft = Math.max(0, (first + last) / 2 - scroller.clientWidth / 2);
    });

    await expect(page.locator('[data-testid="mc-marker-p50"]')).toBeVisible();
    await expect(page.locator('[data-testid="mc-marker-p80"]')).toBeVisible();
    await expect(page.locator('[data-testid="mc-marker-p95"]')).toBeVisible();
  });

  test('Today and P80 labels sit in the 18px timescale marker lane, P80 once (#4068)', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1600, height: 900 });
    await gotoScheduleWithMC(page);

    const lane = page.getByTestId('marker-lane');
    await expect(lane).toBeAttached({ timeout: 10_000 });
    const box = await lane.boundingBox();
    expect(box?.height).toBe(18);

    // The lane always carries Today; with a forecast it carries P80 too, and the
    // percentile is rendered exactly once — the markers overlay draws only its line.
    await expect(page.getByTestId('marker-lane-today')).toHaveText('Today');
    await expect(page.getByTestId('marker-lane-p80')).toHaveText(/^P80(: .+)?$/);
    await expect(page.getByTestId('marker-lane-p80')).toHaveCount(1);
    await expect(page.getByTestId('mc-marker-p80').getByText(/P80/)).toHaveCount(0);

    // No two visible chips overlap.
    const boxes = await page
      .locator('[data-testid^="marker-lane-"][data-side]')
      .evaluateAll((els) =>
        els
          .filter((e) => getComputedStyle(e).visibility !== 'hidden')
          .map((e) => {
            const r = e.getBoundingClientRect();
            return { l: r.left, r: r.right };
          }),
      );
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        expect(boxes[i].l < boxes[j].r && boxes[j].l < boxes[i].r).toBe(false);
      }
    }
  });

  test('P80 chip shows delta vs CPM finish on the consolidated bar', async ({ page }) => {
    await gotoScheduleWithMC(page);

    // The single consolidated bar (ADR-0144, rule 189) renders the P80 chip ONCE.
    // CPM finish = '2026-11-30', P80 = '2026-12-10' → "Dec 10 (+10d)". The date is
    // formatted in UTC (fmtUtcShort) so it does not drift west of UTC.
    const bar = page.getByRole('region', { name: 'Schedule forecast' });
    await expect(bar.getByText('P80: Dec 10 (+10d)')).toBeVisible({ timeout: 10_000 });
    // Rendered exactly once — the old MonteCarloRow + ScheduleInsightsBar
    // double-claim of the percentiles is gone.
    await expect(bar.getByText(/^P80:/)).toHaveCount(1);
  });

  test('Rerun is withheld while fresh, offered with the stale notice, and runs (#3132, #3140)', async ({
    page,
  }) => {
    // UX-REVIEW §8.1: a recompute button parked on every forecast row is a debug
    // affordance on a user surface. The bar already says when the server last
    // confirmed the run; the action belongs beside the sentence that asks for it.
    // This spec walks the whole arc — fresh (no button), stale (notice + button),
    // clicked (recomputing) — because the middle state is the only one from which
    // the click is reachable at all.
    //
    // The transition is driven by the SERVER's verdict flipping, not by a drag.
    // Until #3140 it was driven by dragging a bar, because a session-local counter
    // in `ScheduleView` was the only input to the staleness machinery and a drag was
    // the only thing that bumped it. That counter is gone: the verdict rides the
    // payload, so the honest way to exercise the gate is to change what the server
    // says. (The drag → PATCH path itself is covered by the schedule drag specs;
    // what is unique here is the gate and the layout guarantee below.)
    let stale = false;
    let runCallCount = 0;
    await page.route(`**/api/v1/projects/${PROJECT_ID}/monte-carlo/`, async (route) => {
      runCallCount++;
      // Delay the response so the pending state is observable.
      await new Promise((r) => setTimeout(r, 200));
      // The POST queues the run on a worker and answers 202 with a task-run
      // handle (#2273); useRunMonteCarlo then polls the run below until it
      // succeeds, and only then invalidates `latest`/`history`.
      await route.fulfill({
        status: 202,
        contentType: 'application/json',
        body: JSON.stringify({
          queued: true,
          task_run_id: MC_TASK_RUN_ID,
          status: 'pending',
          n_simulations: null,
        }),
      });
    });
    await page.route(`**/api/v1/projects/${PROJECT_ID}/task-runs/${MC_TASK_RUN_ID}/`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          id: MC_TASK_RUN_ID,
          task_name: 'scheduling.monte_carlo',
          celery_task_id: 'celery-1',
          project: PROJECT_ID,
          initiated_by_username: 'alice',
          status: 'success',
          progress_pct: 100,
          progress_msg: '',
          result_summary: {
            run_id: null,
            n_simulations: 1000,
            last_run_at: '2026-03-01T00:00:00Z',
          },
          error_detail: '',
          created_at: '2026-03-01T00:00:00Z',
          started_at: '2026-03-01T00:00:00Z',
          completed_at: '2026-03-01T00:00:01Z',
        }),
      }),
    );

    await gotoScheduleWithMC(page);

    // Registered AFTER the helper so it shadows the helper's static `/latest/`
    // route (Playwright resolves routes last-registered-first).
    await page.route(`**/api/v1/projects/${PROJECT_ID}/monte-carlo/latest/`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ...FIXTURE_MC_RESULT,
          forecast_staleness: stale ? 'project_changed' : 'current',
          plan_version_current: stale ? 413 : 412,
        }),
      }),
    );

    const rerun = page.locator('[aria-label="Rerun Monte Carlo forecast"]');
    const details = page.locator('[data-testid="mc-details-btn"]');
    const status = page.locator('[data-testid="mc-recomputing"]');

    // Fresh — Details is the constant affordance; Rerun is not on the row.
    await expect(details).toBeVisible({ timeout: 10_000 });
    await expect(rerun).toHaveCount(0);
    await expect(status).toHaveCount(0);
    const freshDetailsBox = await details.boundingBox();
    expect(freshDetailsBox).not.toBeNull();

    // The plan moves. A reload is what delivers the new verdict here because e2e
    // runs without a live WebSocket, which is what invalidates the query in
    // production — and it doubles as proof the verdict is not session state.
    stale = true;
    await page.reload();

    // Stale — the notice and the action arrive together. The wording is what the
    // counter behind the verdict can actually support: the project was edited. It
    // must NOT claim the plan (a date) changed, because the same counter advances
    // on a logged time entry or a label.
    await expect(status).toHaveText('Edited since this run', {
      timeout: 10_000,
    });
    await expect(rerun).toBeVisible();

    // …and nothing moved. Details anchors both the right edge (the group is
    // `ml-auto`) and the row height (both buttons are `h-7`), so its box is
    // unchanged across the transition. This is the layout-shift guarantee the
    // conditional render depends on; assert it rather than assume it — it is what
    // caught the 8px squeeze that `shrink-0` now prevents. Compared to the nearest
    // pixel, not by float equality: sub-pixel text metrics are not the thing under
    // test and would only make this flake on a font swap.
    const staleDetailsBox = await details.boundingBox();
    expect(staleDetailsBox).not.toBeNull();
    for (const side of ['x', 'y', 'width', 'height'] as const) {
      expect(Math.round(staleDetailsBox![side])).toBe(Math.round(freshDetailsBox![side]));
    }

    await rerun.click();
    await expect(status).toHaveText('Recomputing…');
    // The pending state renders before the POST is sent, so poll for it.
    await expect.poll(() => runCallCount).toBe(1);
  });

  test('Rerun SURVIVES a reload — the predicate is a server fact, not session state (#3140)', async ({
    page,
  }) => {
    // The issue's own falsification line, run as a test: open the bar in the state
    // that should show Rerun, then reload. The old predicate was a `useState(0)`
    // counter in `ScheduleView`, so a reload reset it to 0 and the button vanished
    // — while the plan was still exactly as stale as before. Because #3132 gated
    // the ACTION on that counter, the state a user most needs the button in (a plan
    // edited before the page was opened) was precisely the state that offered
    // nothing.
    //
    // Nothing here mutates anything. The whole point is that the server reports the
    // forecast as stale on a COLD load, with no prior in-session activity to
    // remember — which is the one thing a session counter can never do.
    await gotoScheduleWithMC(page, { ...FIXTURE_MC_RESULT, forecast_staleness: 'project_changed' });

    const rerun = page.locator('[aria-label="Rerun Monte Carlo forecast"]');
    const status = page.locator('[data-testid="mc-recomputing"]');

    await expect(rerun).toBeVisible({ timeout: 10_000 });
    await expect(status).toHaveText('Edited since this run');

    await page.reload();

    // Revert the fix and this is the assertion that fails: the counter is back to 0
    // on a fresh mount, so the button is gone and the bar reads a confident `N ago`.
    await expect(rerun).toBeVisible({ timeout: 10_000 });
    await expect(status).toHaveText('Edited since this run');
  });

  test('an `unknown` verdict keeps Rerun reachable but makes NO staleness claim (#3140)', async ({
    page,
  }) => {
    // A run recorded before #3140 carries no plan version, so the server cannot
    // place it against the current plan. The action stays available — that is the
    // reachability defect being fixed — while the bar keeps its ordinary `N ago`
    // stamp, because asserting "Stale" on evidence we do not have is the same
    // defect with the sign flipped.
    await gotoScheduleWithMC(page, {
      ...FIXTURE_MC_RESULT,
      forecast_staleness: 'unknown',
      plan_version: null,
    });

    await expect(page.locator('[aria-label="Rerun Monte Carlo forecast"]')).toBeVisible({
      timeout: 10_000,
    });
    await expect(page.locator('[data-testid="mc-recomputing"]')).toHaveCount(0);
  });

  test('Details button opens the Monte Carlo detail panel', async ({ page }) => {
    await gotoScheduleWithMC(page);

    await page.waitForSelector('[data-testid="mc-details-btn"]', { timeout: 10_000 });
    await page.click('[data-testid="mc-details-btn"]');

    await expect(page.locator('[data-testid="mc-detail-panel"]')).toBeVisible({ timeout: 5_000 });
    await expect(
      page
        .locator('[data-testid="mc-detail-panel"]')
        .getByRole('img', { name: /Monte Carlo distribution/i }),
    ).toBeVisible();
  });

  test('detail panel closes on Escape', async ({ page }) => {
    await gotoScheduleWithMC(page);

    await page.waitForSelector('[data-testid="mc-details-btn"]', { timeout: 10_000 });
    await page.click('[data-testid="mc-details-btn"]');
    await expect(page.locator('[data-testid="mc-detail-panel"]')).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(page.locator('[data-testid="mc-detail-panel"]')).not.toBeVisible({
      timeout: 3_000,
    });
  });

  test('consolidated bar expands to show the histogram and the tornado (#1222, ADR-0144)', async ({
    page,
  }) => {
    await gotoScheduleWithMC(page);

    // Scope to the consolidated bar region — "What's holding the date" also
    // appears in the (DOM-present but hidden) detail drawer, so an unscoped text
    // query would be a strict-mode collision.
    const bar = page.getByRole('region', { name: 'Schedule forecast' });
    const toggle = bar.getByRole('button', { name: /Maximize forecast detail/i });
    await expect(toggle).toBeVisible({ timeout: 10_000 });
    // Collapsed by default — the two-column body is not shown.
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(bar.getByText('Finish-date forecast')).toHaveCount(0);

    await toggle.click();

    await expect(bar.getByRole('button', { name: /Minimize forecast detail/i })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    await expect(bar.getByText('Finish-date forecast')).toBeVisible();
    await expect(bar.getByText(/What.s holding the date/i)).toBeVisible();
    // The sensitivity bar is joined to the driving task's name.
    await expect(bar.getByRole('img', { name: /Backend API: 88% sensitivity/i })).toBeVisible();

    // The same rows by how often each task drove the finish (#4134). The first has no
    // spread of its own, so duration sensitivity cannot show it.
    const rankBy = bar.getByRole('combobox', { name: 'Rank by' });
    // Chrome on macOS draws the option list at this size (web-rule 516).
    await expect(rankBy).toHaveCSS('font-size', '14px');
    await rankBy.selectOption({ label: 'Criticality index' });
    await expect(bar.getByRole('img', { name: /critical in 100% of runs/i })).toBeVisible();
    await expect(
      bar.getByRole('img', { name: /Backend API: critical in 70% of runs/i }),
    ).toBeVisible();
    await rankBy.selectOption({ label: 'Schedule sensitivity index' });
    await expect(
      bar.getByRole('img', { name: /Backend API: schedule sensitivity index 0\.54/i }),
    ).toBeVisible();
    await rankBy.selectOption({ label: 'Cruciality' });
    await expect(bar.getByRole('img', { name: /Backend API: 93% cruciality/i })).toBeVisible();
  });

  test('a flat forecast explains the real reason, not a blanket PERT prompt (#1340)', async ({
    page,
  }) => {
    // Estimates ARE present but withheld (Suggest & Approve, pending) → flat. The
    // bar must name that cause, not tell a user who has estimates to add some.
    const FLAT_PENDING = {
      ...FIXTURE_MC_RESULT,
      p50: '2026-11-30',
      p80: '2026-11-30',
      p95: '2026-11-30',
      histogram_buckets: [{ date: '2026-11-30', count: 500 }],
      confidence_curve: [],
      sensitivity: [],
      forecast_diagnostic: {
        deterministic: true,
        reason: 'estimates_pending_approval',
        tasks_total: 2,
        tasks_with_variance: 0,
        tasks_pending_approval: 2,
        agile_tasks_without_velocity: 0,
        tasks_estimates_below_plan: 0,
      },
    };
    await gotoScheduleWithMC(page, FLAT_PENDING);

    const bar = page.getByRole('region', { name: 'Schedule forecast' });
    const toggle = bar.getByRole('button', { name: /Maximize forecast detail/i });
    await expect(toggle).toBeVisible({ timeout: 10_000 });
    await toggle.click();

    // The reason-aware guidance appears (histogram prose + tornado empty-state
    // both render it, so allow more than one match).
    await expect(bar.getByText(/2 task estimates are awaiting approval/i).first()).toBeVisible();
    // The misleading blanket prompt must NOT appear — the #1340 regression.
    await expect(bar.getByText(/Add PERT estimates/i)).toHaveCount(0);
  });

  test('a degenerate run collapses to one chip that names its baseline (#2426)', async ({
    page,
  }) => {
    // Every trial returned the same date. Three identical percentile chips would
    // imply a spread the run does not have, and the +Nd delta would be measured
    // against a CPM finish that appeared nowhere on screen.
    await gotoScheduleWithMC(page, {
      ...FIXTURE_MC_RESULT,
      p50: '2026-12-10',
      p80: '2026-12-10',
      p95: '2026-12-10',
    });

    const bar = page.getByRole('region', { name: 'Schedule forecast' });
    await expect(bar.getByText('Forecast: Dec 10 · +10d vs CPM (Nov 30)')).toBeVisible({
      timeout: 10_000,
    });
    // The percentile keys are suppressed, not zeroed — "P80" on a single-value
    // result is a claim about a distribution.
    await expect(bar.getByText(/^P50:/)).toHaveCount(0);
    await expect(bar.getByText(/^P80:/)).toHaveCount(0);
    await expect(bar.getByText(/^P95:/)).toHaveCount(0);
  });

  test('the percentiles render on exactly one surface (rule 189)', async ({ page }) => {
    await gotoScheduleWithMC(page);
    // The whole point of ADR-0144: no second copy of the percentile chips. The
    // consolidated bar owns them; the old top MonteCarloRow strip is deleted.
    const bar = page.getByRole('region', { name: 'Schedule forecast' });
    await expect(bar.getByText(/^P50:/)).toHaveCount(1);
    await expect(bar.getByText(/^P80:/)).toHaveCount(1);
    await expect(bar.getByText(/^P95:/)).toHaveCount(1);
  });

  test('a Viewer sees the forecast bar — it is a read surface, not Member+ (#2492)', async ({
    page,
  }) => {
    // Viewer (0; #2489 renumbers to 1). The server grants the forecast read to
    // any project member, and the mobile card is ungated — the desktop bar used
    // to gate at Member+, so the same Viewer saw P50/P80/P95 on a phone and not
    // on a laptop. The Executive Sponsor persona *is* this role.
    await gotoScheduleWithMC(page, FIXTURE_MC_RESULT, 0);

    const bar = page.getByRole('region', { name: 'Schedule forecast' });
    await expect(bar).toBeVisible();
    await expect(bar.getByText(/^P80:/)).toHaveCount(1);
  });

  // Only Scheduler+ runs update the shared forecast (#5181); below that the run is
  // computed and discarded, so the control is withheld, not offered and refused.
  const NO_FORECAST = (page: import('@playwright/test').Page) =>
    page.route(`**/api/v1/projects/${PROJECT_ID}/monte-carlo/latest/`, (route) =>
      route.fulfill({
        status: 404,
        contentType: 'application/json',
        body: JSON.stringify({ detail: 'No Monte Carlo run for this project.' }),
      }),
    );

  for (const [label, role] of [
    ['Viewer', 1],
    ['Member', 100],
  ] as const) {
    test(`a ${label} gets the explanation, not a Run button, when no forecast exists (#5181)`, async ({
      page,
    }) => {
      await gotoScheduleWithMC(page, FIXTURE_MC_RESULT, role);
      await NO_FORECAST(page);
      await page.reload();

      const bar = page.getByRole('region', { name: /Schedule forecast/ });
      await expect(
        bar.getByText('No forecast yet. Only Schedulers and above can update the shared forecast.'),
      ).toBeVisible({ timeout: 10_000 });
      await expect(page.getByRole('button', { name: /Run Monte Carlo/i })).toHaveCount(0);
    });

    test(`a ${label} is not offered Rerun on a stale forecast (#5181)`, async ({ page }) => {
      await gotoScheduleWithMC(
        page,
        { ...FIXTURE_MC_RESULT, forecast_staleness: 'project_changed' },
        role,
      );
      // The stale notice still renders; only the action is withheld.
      await expect(page.locator('[data-testid="mc-recomputing"]')).toHaveText(
        'Edited since this run',
        { timeout: 10_000 },
      );
      await expect(page.locator('[aria-label="Rerun Monte Carlo forecast"]')).toHaveCount(0);
    });
  }

  test('a Scheduler can run the forecast from the empty state (#5181)', async ({ page }) => {
    let posted = 0;
    await gotoScheduleWithMC(page, FIXTURE_MC_RESULT, 200);
    await NO_FORECAST(page);
    await page.route(`**/api/v1/projects/${PROJECT_ID}/monte-carlo/`, (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      posted += 1;
      return route.fulfill({
        status: 202,
        contentType: 'application/json',
        body: JSON.stringify({
          queued: true,
          task_run_id: MC_TASK_RUN_ID,
          status: 'pending',
          n_simulations: null,
        }),
      });
    });
    await page.reload();

    const run = page.getByRole('button', { name: 'Run Monte Carlo' });
    await expect(run).toBeVisible({ timeout: 10_000 });
    await run.click();
    await expect.poll(() => posted).toBe(1);
  });
});

test.describe('Monte Carlo forecast history (#961, ADR-0175)', () => {
  async function openMcPanel(page: import('@playwright/test').Page) {
    await gotoScheduleWithMC(page);
    // Open the MC confidence drawer from the shell health chip → popover forecast
    // band (issue #1644 — the forecast is now a "Details ›" row inside the health
    // popover the status chip opens, not an always-inline segment).
    await page.getByTestId('health-cluster').click();
    const health = page.getByRole('dialog', { name: 'Project health' });
    await expect(health).toBeVisible();
    await health.locator('[aria-label^="Monte Carlo forecast"]').click({ timeout: 10_000 });
    await expect(page.getByRole('dialog', { name: /Monte Carlo confidence/i })).toBeVisible();
  }

  test('golden path: history section shows runs with a P80 drift delta', async ({ page }) => {
    await openMcPanel(page);

    const section = page.getByRole('region', { name: /Forecast history/i });
    await expect(section).toBeVisible();
    // Newest run slipped +14d on P80 vs the previous run.
    await expect(section.getByText('▲ +14d')).toBeVisible();
    // Oldest run is the baseline (no delta).
    await expect(section.getByText('— baseline')).toBeVisible();
  });

  test('empty state: no history section when no runs are recorded', async ({ page }) => {
    await gotoScheduleWithMC(page);
    // Override the history route AFTER setup so this empty response wins (Playwright
    // matches most-recently-registered first); the panel fetches on pill click.
    await page.route(`**/api/v1/projects/${PROJECT_ID}/monte-carlo/history/`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ results: [], cap: 100 }),
      }),
    );
    // Open the drawer via the health chip → popover forecast "Details ›" row (#1644).
    await page.getByTestId('health-cluster').click();
    const health = page.getByRole('dialog', { name: 'Project health' });
    await expect(health).toBeVisible();
    await health.locator('[aria-label^="Monte Carlo forecast"]').click({ timeout: 10_000 });
    await expect(page.getByRole('dialog', { name: /Monte Carlo confidence/i })).toBeVisible();
    // The drawer opens, but the history region must not render with no runs.
    await expect(page.getByRole('region', { name: /Forecast history/i })).toHaveCount(0);
  });
});

/**
 * Added time in the context bar (#2531).
 *
 * Before this, added time rendered on the project Overview and nowhere else — a user
 * standing on Schedule had no pointer to it at all.
 */
test.describe('added time from Schedule (#2531)', () => {
  test('golden path: the health popover carries the gap and names its baseline', async ({
    page,
  }) => {
    await gotoScheduleWithMC(page);

    await page.getByTestId('health-cluster').click();
    const health = page.getByRole('dialog', { name: 'Project health' });
    await expect(health).toBeVisible();

    await expect(health.getByText('Added time')).toBeVisible();
    // cpm_finish 2026-11-30 → P80 2026-12-10 is ten days out. The row names the
    // computed finish because nothing else in this popover carries it.
    await expect(health).toContainText('+10d vs Nov 30');
    // A3 — no band, no proportion track in the strip or its popover.
    await expect(health).not.toContainText('% of remaining duration');
  });

  test('an unestimated project reads "needs estimates", not a calm number', async ({ page }) => {
    // The load-bearing case. A project with no three-point estimates simulates flat,
    // so the raw premium is exactly 0 days — identical to a well-estimated project
    // with genuinely low variance. Rendering that as "+0d" would tell the
    // least-understood project on the board that it carries no schedule risk.
    await gotoScheduleWithMC(page, {
      ...FIXTURE_MC_RESULT,
      p50: '2026-11-30',
      p80: '2026-11-30',
      p95: '2026-11-30',
      delta_vs_cpm: { p50: 0, p80: 0, p95: 0 },
      forecast_diagnostic: {
        deterministic: true,
        reason: 'no_estimates',
        tasks_total: 2,
        tasks_with_variance: 0,
        tasks_pending_approval: 0,
        agile_tasks_without_velocity: 0,
        tasks_estimates_below_plan: 0,
      },
      risk_premium_state: 'unmeasurable',
      risk_premium_days: 0,
      risk_premium_ratio: 0,
      risk_premium_reason: 'no_estimates',
      risk_premium_p80: null,
    });

    await page.getByTestId('health-cluster').click();
    const health = page.getByRole('dialog', { name: 'Project health' });
    await expect(health).toBeVisible();

    await expect(health.getByText('needs estimates')).toBeVisible();
    // Neither a signed zero nor an em dash standing in for the added-time value.
    await expect(health).not.toContainText('+0d');
    await expect(health).not.toContainText('0d');
  });

  test('the value reaches a screen reader even where the inline fragment is dropped', async ({
    page,
  }) => {
    // A narrow desktop drops the chip fragment by width budget (A2), so the chip's
    // accessible name is the only path to the value until the popover is opened.
    await page.setViewportSize({ width: 1024, height: 800 });
    await gotoScheduleWithMC(page);

    const chip = page.getByTestId('health-cluster');
    await expect(chip).toHaveAttribute('aria-label', /10 days added versus the computed finish/);
  });
});
