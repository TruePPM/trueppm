import { test, expect } from './fixtures/coverage';
import { setupCatchAll } from './fixtures';
import { pinShellV1 } from './fixtures/shell-pin';

// The v1 Overview. v2: overview-v2.spec.ts and shell-v2-pin-coverage.spec.ts.
test.beforeEach(async ({ page }) => {
  await pinShellV1(page);
});

/**
 * Project overview page E2E tests (issue #99).
 *
 * Golden path: navigate to /projects/:id/overview and verify the KPI cards,
 * attention panel, and my-tasks panel render without error.
 *
 * Error state: verify the page degrades gracefully when overview API returns 500.
 */

const PROJECT_ID = 'e2e-overview-00000000-0000-0000-0000-000000000099';

const FIXTURE_PROJECTS = [
  {
    id: PROJECT_ID,
    name: 'Overview Test Project',
    description: '',
    start_date: '2026-01-01',
    calendar: 'default',
  },
];

const FIXTURE_OVERVIEW = {
  schedule_health: 'on_track',
  spi: 0.97,
  tasks_late_count: 1,
  critical_task_count: 3,
  total_tasks: 20,
  complete_tasks: 10,
  next_milestone: { id: 'm1', name: 'Phase gate', date: '2026-05-01', percent_complete: 0 },
  team_utilization_pct: 78,
  owner_name: 'Alice Smith',
  start_date: '2026-01-01',
  // Added time (#2483) — a measured premium is the common case.
  risk_premium_state: 'premium',
  risk_premium_days: 11,
  risk_premium_ratio: 0.09,
  risk_premium_band: null,
  risk_premium_as_of: '2026-07-27T09:12:00Z',
  risk_premium_reason: null,
  risk_premium_cpm_finish: '2026-10-24',
  risk_premium_p80: '2026-11-04',
  forecast_staleness: 'current',
  plan_version: 7,
  plan_version_current: 7,
};

const FIXTURE_ATTENTION = {
  items: [
    {
      severity: 'critical',
      type: 'critical_task_late',
      task_id: 't1',
      task_name: 'Foundation work',
      assignee_name: null,
      date: '2026-04-10',
      detail: 'On critical path',
    },
  ],
};

const FIXTURE_MY_TASKS = {
  tasks: [
    {
      id: 't2',
      name: 'Write specs',
      due: '2026-04-18',
      status: 'IN_PROGRESS',
      percent_complete: 40,
      is_critical: false,
    },
  ],
};

async function setupRoutes(page: import('@playwright/test').Page) {
  await page.addInitScript(() => {
    localStorage.setItem(
      'trueppm-auth',
      JSON.stringify({
        state: { accessToken: 'e2e-token', refreshToken: 'e2e-refresh', isAuthenticated: true },
        version: 0,
      }),
    );
  });

  // Catch-all FIRST so an unmocked endpoint returns a typed 404 instead of
  // falling through and 401ing, which trips the token-refresh session
  // teardown and races the page render (#2366). Routes below win.
  await setupCatchAll(page);

  // Auth stubs keep the session-expired race from firing. This page fans out to
  // many endpoints; any unmocked 401 → token-refresh → second 401 → expireSession()
  // overlays a "session expired" modal. Interactive tests (opening the Update
  // Status dialog, issue 1606) run long enough to lose that race, so anchor the
  // refresh path to success here for every test in the file.
  await page.route('**/api/v1/auth/me/', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        id: 'e2e-user',
        email: 'e2e@trueppm.local',
        username: 'e2e',
      }),
    }),
  );
  await page.route('**/api/v1/auth/token/refresh/', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ access: 'e2e-token-refreshed' }),
    }),
  );

  await page.route(`**/api/v1/projects/`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        count: FIXTURE_PROJECTS.length,
        next: null,
        previous: null,
        results: FIXTURE_PROJECTS,
      }),
    }),
  );

  await page.route(`**/api/v1/projects/${PROJECT_ID}/overview/`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(FIXTURE_OVERVIEW),
    }),
  );

  await page.route(`**/api/v1/projects/${PROJECT_ID}/attention/`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(FIXTURE_ATTENTION),
    }),
  );

  await page.route(`**/api/v1/projects/${PROJECT_ID}/my-tasks/`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(FIXTURE_MY_TASKS),
    }),
  );

  // Header hooks (issue 1606): project detail feeds the reported-health chip;
  // the self-membership row feeds the RBAC gate on the Update Status dialog.
  // Default health is AUTO (no chip) and role is Admin (300) so the dialog's
  // Save action is enabled; individual tests override as needed. The detail
  // route also answers PATCH (the dialog's write) with a 200 echo.
  await page.route(`**/api/v1/projects/${PROJECT_ID}/`, (route) => {
    if (route.request().method() === 'PATCH') {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ...FIXTURE_PROJECTS[0], ...body }),
      });
    }
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ...FIXTURE_PROJECTS[0], health: 'AUTO' }),
    });
  });
  await page.route(`**/api/v1/projects/${PROJECT_ID}/members/**`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify([{ id: 'self', role: 300 }]),
    }),
  );

  // Backlog delivery forecast (#487) — a ready velocity Monte Carlo result.
  await page.route(`**/api/v1/projects/${PROJECT_ID}/sprint-forecast/`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        status: 'ready',
        remaining_points: 60,
        remaining_count: null,
        sample_count: 3,
        p50_sprints: 3,
        p80_sprints: 4,
        p50_date: '2026-08-01',
        p80_date: '2026-08-15',
        p95_date: '2026-08-29',
        basis: 'monte_carlo',
        forecast_basis: 'velocity',
        velocity_suppressed: false,
        horizon_saturated: true,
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
        task_count: 0,
        health_band: 'on_track',
        monte_carlo_p80: null,
        at_risk_count: 0,
        critical_count: 0,
        at_risk_tasks: [],
        critical_tasks: [],
        last_saved: null,
        recalculated_at: null,
      }),
    }),
  );
  // MC latest: 404 means no simulation run yet
  await page.route('**/api/v1/projects/*/monte-carlo/latest/', (route) =>
    route.fulfill({
      status: 404,
      contentType: 'application/json',
      body: JSON.stringify({ detail: 'No simulation result available.' }),
    }),
  );
  // Tasks + dependencies — needed by useCriticalPathTasks and the Schedule view.
  // Without these stubs the unstubbed request hits the real API with the e2e token,
  // returns 401, and triggers the auth redirect before tests can assert.
  await page.route('**/api/v1/tasks/**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ count: 0, next: null, previous: null, results: [] }),
    }),
  );
  await page.route('**/api/v1/dependencies/**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ count: 0, next: null, previous: null, results: [] }),
    }),
  );
}

test.describe('Project overview page', () => {
  test.beforeEach(async ({ page }) => {
    await setupRoutes(page);
    await page.goto(`/projects/${PROJECT_ID}/overview`);
    // Wait for the ranked KPI focus section (#1191). Its heading is calm-aware
    // ("Project health" before data / when all-neutral, "Needs attention" once
    // an at-risk metric loads), so gate on the always-present secondary strip
    // instead — it renders as soon as the page mounts. Since #2429 that strip's
    // heading is also severity-derived, so match either verdict rather than a
    // fixed string.
    await expect(
      page.getByRole('region', { name: /holding steady|also needs attention/i }),
    ).toBeVisible({
      timeout: 10_000,
    });
  });

  test('renders the backlog delivery forecast (#487)', async ({ page }) => {
    const region = page.getByRole('region', { name: /backlog forecast/i });
    await expect(region).toBeVisible();
    // Monte Carlo basis → P50/P80 percentile vocabulary is shown (web-rule 166).
    await expect(region.getByText(/forecast to clear by/i)).toBeVisible();
    await expect(region.getByText(/P50/)).toBeVisible();
    await expect(region.getByText(/P80/)).toBeVisible();
  });

  test('the velocity forecast says it is a lower bound only when runs were clamped (#4954)', async ({
    page,
  }) => {
    const region = page.getByRole('region', { name: /backlog forecast/i });
    await expect(region).toBeVisible();
    // The qualifier is on-screen next to the number, not only in the docs — a reader
    // screenshotting this for a steering deck must capture the caveat with it.
    await expect(region.getByTestId('horizon-caveat')).toContainText(/a lower bound/i);

    // FieldHelp is a non-modal role="dialog" (it holds a link, so it cannot be a
    // tooltip — web-rule 121/287b) and is portaled to <body>, so scope the assertion
    // to the page rather than the region.
    await region.getByRole('button', { name: /forecast horizon/i }).click();
    const help = page.getByRole('dialog', { name: /forecast horizon/i });
    await expect(help).toBeVisible();
    await expect(help).toContainText('this date or later, never earlier');
    await expect(help.getByRole('link', { name: /why this is a floor/i })).toBeVisible();

    // Escape peels the popover only (rule 263f) — it must not tear down the page.
    await page.keyboard.press('Escape');
    await expect(help).toBeHidden();
    await expect(region).toBeVisible();
  });

  test('no lower-bound caveat when no run hit the horizon, nor when saturation is unknown (#4954)', async ({
    page,
  }) => {
    const region = page.getByRole('region', { name: /backlog forecast/i });
    for (const horizon_saturated of [false, null]) {
      await page.route(`**/api/v1/projects/${PROJECT_ID}/sprint-forecast/`, (route) =>
        route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            status: 'ready',
            remaining_points: 60,
            remaining_count: null,
            sample_count: 3,
            p50_sprints: 3,
            p80_sprints: 4,
            p50_date: '2026-08-01',
            p80_date: '2026-08-15',
            p95_date: '2026-08-29',
            basis: 'monte_carlo',
            forecast_basis: 'velocity',
            velocity_suppressed: false,
            horizon_saturated,
          }),
        }),
      );
      await page.reload();
      await expect(region.getByText(/forecast to clear by/i)).toBeVisible();
      await expect(region.getByText(/P80/)).toBeVisible();
      await expect(region.getByTestId('horizon-caveat')).toHaveCount(0);
    }
  });

  test('golden path — KPI cards, attention panel, and my-tasks all render', async ({ page }) => {
    // KPI card labels
    await expect(page.getByText(/schedule health/i)).toBeVisible();
    await expect(page.getByText(/tasks late/i)).toBeVisible();
    await expect(page.getByText(/next milestone/i)).toBeVisible();

    // Loaded KPI values — two 'On track' elements exist (header badge + KPI card), use first()
    await expect(page.getByText('On track').first()).toBeVisible();
    await expect(page.getByText('Phase gate')).toBeVisible();
    await expect(page.getByText('78%')).toBeVisible();

    // Attention panel
    await expect(page.getByRole('region', { name: /attention items/i })).toBeVisible();
    await expect(page.getByText('Foundation work')).toBeVisible();

    // My-tasks panel
    await expect(page.getByRole('region', { name: /my tasks this week/i })).toBeVisible();
    await expect(page.getByText('Write specs')).toBeVisible();
  });

  test('added time renders the gap beside both dates it spans (#2483)', async ({ page }) => {
    const card = page.getByRole('region', { name: /added time vs computed finish/i });
    await expect(card).toBeVisible();

    // The gap, and — the point of the card — the two dates it is measured between.
    // A signed delta whose baseline is off-screen is unverifiable (#2426).
    await expect(card.getByText('+11d')).toBeVisible();
    // `{ exact: true }` — the card's own title ("Added time vs computed finish")
    // is a substring match for this row label (rule: e2e strict mode).
    await expect(card.getByText('Computed finish', { exact: true })).toBeVisible();
    await expect(card.getByText('Oct 24', { exact: true })).toBeVisible();
    await expect(card.getByText('Nov 4', { exact: true })).toBeVisible();
    await expect(card.getByText('9% of remaining duration')).toBeVisible();
  });

  test('added time offers context-sensitive help on how the dates are computed (#2483)', async ({
    page,
  }) => {
    const card = page.getByRole('region', { name: /added time vs computed finish/i });
    await card.getByRole('button', { name: /how these dates are computed/i }).click();

    const help = page.getByRole('dialog', { name: /how these dates are computed/i });
    await expect(help).toBeVisible();
    // The one place the arithmetic behind the gap is stated.
    await expect(help.getByText(/added time/i).first()).toBeVisible();
    await expect(help.getByText(/4 in 5 runs finished by/i)).toBeVisible();
  });

  test('an unestimated project says its risk cannot be measured, never a zero (#2483)', async ({
    page,
  }) => {
    // The failure this guards: a project with no three-point estimates simulates
    // flat, so its premium is exactly 0 days. Rendering that would tell the
    // least-understood project on the page that it carries no schedule risk.
    await page.unroute(`**/api/v1/projects/${PROJECT_ID}/overview/`);
    await page.route(`**/api/v1/projects/${PROJECT_ID}/overview/`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ...FIXTURE_OVERVIEW,
          risk_premium_state: 'unmeasurable',
          risk_premium_days: 0,
          risk_premium_ratio: null,
          risk_premium_reason: 'no_estimates',
          risk_premium_p80: null,
        }),
      }),
    );
    await page.reload();

    const card = page.getByRole('region', { name: /added time vs computed finish/i });
    await expect(card.getByText("Can't be measured yet")).toBeVisible();
    await expect(card.getByText(/it is no result/i)).toBeVisible();
    await expect(card.getByRole('link', { name: /add estimates/i })).toBeVisible();

    // No digit, no proportion track — the measured presentation must be unreachable.
    await expect(card.getByText(/of remaining duration/)).toHaveCount(0);
    await expect(card.getByText('+0d')).toHaveCount(0);
  });

  test('a plan that moved since the forecast keeps the band and adds a marker (#5063)', async ({
    page,
  }) => {
    const card = page.getByRole('region', { name: /added time vs computed finish/i });
    await expect(card.getByText('+11d')).toBeVisible();
    await expect(card.getByText(/edited since this forecast/i)).toHaveCount(0);

    await page.unroute(`**/api/v1/projects/${PROJECT_ID}/overview/`);
    await page.route(`**/api/v1/projects/${PROJECT_ID}/overview/`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ...FIXTURE_OVERVIEW,
          forecast_staleness: 'project_changed',
          plan_version: 7,
          plan_version_current: 8,
        }),
      }),
    );
    await page.reload();

    // The premium is not suppressed; the marker and the re-run action join it.
    await expect(card.getByText('+11d')).toBeVisible();
    await expect(card.getByText(/edited since this forecast/i)).toBeVisible();
    await expect(card.getByRole('link', { name: /re-run forecast/i })).toBeVisible();
  });

  test('attention and my-task rows link to the task detail view (#1984)', async ({ page }) => {
    // The "needs attention" row is a link to the task's full-page detail view,
    // not an inert list item — a user can get from the callout to the item.
    const attention = page.getByRole('region', { name: /attention items/i });
    const attentionLink = attention.getByRole('link', { name: /Foundation work.*View task/i });
    await expect(attentionLink).toBeVisible();
    await expect(attentionLink).toHaveAttribute('href', `/projects/${PROJECT_ID}/tasks/t1`);

    // Same for the "my tasks this week" row.
    const myTasks = page.getByRole('region', { name: /my tasks this week/i });
    const myTaskLink = myTasks.getByRole('link', { name: /Write specs.*View task/i });
    await expect(myTaskLink).toHaveAttribute('href', `/projects/${PROJECT_ID}/tasks/t2`);
  });

  test('URL uses path-based routing — /projects/:id/overview', ({ page }) => {
    expect(page.url()).toMatch(new RegExp(`/projects/${PROJECT_ID}/overview`));
    expect(page.url()).not.toContain('?project=');
  });

  test('the Dashboard row is active in the View nav', async ({ page }) => {
    const nav = page.getByRole('navigation', { name: 'View' });
    // Labelled "Dashboard" (ADR-0942 §7); the route segment is still /overview.
    await expect(nav.getByRole('link', { name: 'Dashboard', exact: true })).toHaveAttribute(
      'aria-current',
      'page',
    );
  });

  test('navigate to Schedule view from overview', async ({ page }) => {
    const nav = page.getByRole('navigation', { name: 'View' });
    await nav.getByRole('link', { name: 'Schedule' }).click();
    await expect(page).toHaveURL(new RegExp(`/projects/${PROJECT_ID}/schedule`));
    await expect(nav.getByRole('link', { name: 'Schedule' })).toHaveAttribute(
      'aria-current',
      'page',
    );
  });

  test('error state — overview API 500 shows a retry banner, not fabricated metrics', async ({
    page,
  }) => {
    // Intercept to return 500 for this test only (page already loaded; navigate fresh)
    await page.route(`**/api/v1/projects/${PROJECT_ID}/overview/`, (route) =>
      route.fulfill({ status: 500, contentType: 'application/json', body: '{}' }),
    );
    await page.reload();
    // #1764: a failed health fetch must read as broken, not silently render the
    // KPI strips off empty data (which is indistinguishable from a real project
    // with no progress). The health region shows a retry banner instead.
    // Gate on a "page rendered" signal first — a section whose fetch succeeded —
    // so the health assertion isn't racing the SPA's first-load compile.
    await expect(page.getByRole('region', { name: /attention items/i })).toBeVisible({
      timeout: 15_000,
    });
    const health = page.getByRole('region', { name: /project health/i });
    await expect(health.getByRole('status')).toContainText("Couldn't load project health.");
    await expect(health.getByRole('button', { name: 'Retry' })).toBeVisible();
    // The fabricated secondary strip is gone — that was the swallowed-error bug.
    // Its heading is severity-derived since #2429, so match either verdict.
    await expect(
      page.getByRole('region', { name: /holding steady|also needs attention/i }),
    ).toHaveCount(0);
  });

  test('project header shows health badge and project name', async ({ page }) => {
    // Health badge is rendered in the header (On track)
    await expect(page.getByText('On track').first()).toBeVisible();
    // Owner visible in subtitle
    await expect(page.getByText(/Owner: Alice Smith/)).toBeVisible();
    // Export and Update Status buttons present. Use exact name on Export because the
    // BurnChart card on this page also renders a button with accessible name "Export chart".
    await expect(page.getByRole('button', { name: 'Export', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: /update status/i })).toBeVisible();
  });

  // issue 1606 — the Update Status button was a dead disabled control; it now
  // opens a dialog that records the PM's manual health override.
  test('Update Status dialog — golden path records the reported health', async ({ page }) => {
    await page.getByRole('button', { name: /update status/i }).click();

    const dialog = page.getByRole('dialog', { name: /update project status/i });
    await expect(dialog).toBeVisible();

    // Choose a report and save; the PATCH carries the chosen health value.
    await dialog.getByRole('button', { name: 'At risk' }).click();
    const patchPromise = page.waitForRequest(
      (req) => req.method() === 'PATCH' && req.url().endsWith(`/api/v1/projects/${PROJECT_ID}/`),
    );
    await dialog.getByRole('button', { name: /save status/i }).click();

    const patch = await patchPromise;
    expect(patch.postDataJSON()).toMatchObject({ health: 'AT_RISK' });

    // Dialog closes on success.
    await expect(dialog).toBeHidden();
  });

  test('Update Status dialog — server error surfaces inline and keeps the dialog open', async ({
    page,
  }) => {
    // Fail the PATCH; keep the GET detail response intact.
    await page.unroute(`**/api/v1/projects/${PROJECT_ID}/`);
    await page.route(`**/api/v1/projects/${PROJECT_ID}/`, (route) => {
      if (route.request().method() === 'PATCH') {
        return route.fulfill({
          status: 400,
          contentType: 'application/json',
          body: JSON.stringify({ health: ['You need at least Project Manager role.'] }),
        });
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ...FIXTURE_PROJECTS[0], health: 'AUTO' }),
      });
    });

    await page.getByRole('button', { name: /update status/i }).click();
    const dialog = page.getByRole('dialog', { name: /update project status/i });
    await dialog.getByRole('button', { name: 'Critical' }).click();
    await dialog.getByRole('button', { name: /save status/i }).click();

    await expect(dialog.getByRole('alert')).toContainText(/Project Manager role/i);
    await expect(dialog).toBeVisible();
  });

  test('a run with no date spread shows one Forecast chip, not three identical dates (#3890)', async ({
    page,
  }) => {
    await page.route(`**/api/v1/projects/${PROJECT_ID}/monte-carlo/latest/`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          project_id: PROJECT_ID,
          runs: 1000,
          p50: '2026-12-10',
          p80: '2026-12-10',
          p95: '2026-12-10',
          histogram_buckets: [{ date: '2026-12-10', count: 1000 }],
        }),
      }),
    );
    await page.reload();

    const chip = page.getByTestId('overview-mc-forecast-chip');
    await expect(chip).toHaveText('Forecast: Dec 10');
    // The percentile keys are suppressed, not repeated: P80 on one date claims a spread.
    await expect(page.getByText(/^P(50|80|95) Dec 10$/)).toHaveCount(0);
    await expect(page.getByText(/8 in 10 simulations finish by/i)).toHaveCount(0);
  });

  test('MC section shows Run forecast CTA when no simulation result', async ({ page }) => {
    await expect(page.getByRole('region', { name: /monte carlo forecast/i })).toBeVisible();
    await expect(page.getByRole('button', { name: /run forecast/i })).toBeVisible();
  });

  // #506: at the lg+ breakpoint the KPI strip switches to 6 columns so each card
  // collapses to ~150–180px. A long milestone name (or any long text value) used
  // to clip mid-word. Container-query fluid type + `break-words` should now keep
  // the visible text fully contained in the card. Uses the same reload-after-route
  // pattern as the 'error state' test so it benefits from setupRoutes priming.
  test('stat card values do not clip horizontally at 1024px with long text (#506)', async ({
    page,
  }) => {
    // Auth/membership stubs scoped to this test — prevent the session-expired
    // race (any unhandled 401 → token-refresh-on-second-401 → expireSession()
    // overlays the page with a dialog). The default setupRoutes() doesn't stub
    // these because most tests don't actually need the data to load before they
    // assert, but our visual-clipping assertion does.
    await page.route('**/api/v1/auth/me/', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          id: 'e2e-user',
          email: 'e2e@trueppm.local',
          username: 'e2e',
        }),
      }),
    );
    await page.route('**/api/v1/auth/token/refresh/', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ access: 'e2e-token-refreshed' }),
      }),
    );
    await page.route('**/api/v1/programs/**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ count: 0, next: null, previous: null, results: [] }),
      }),
    );
    await page.route('**/api/v1/me/work/', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          count: 0,
          next: null,
          previous: null,
          results: [],
          active_sprints: [],
          due_today_count: 0,
          retro_action_items: [],
        }),
      }),
    );
    await page.route(`**/api/v1/projects/${PROJECT_ID}/`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(FIXTURE_PROJECTS[0]),
      }),
    );
    await page.route(`**/api/v1/projects/${PROJECT_ID}/members/**`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([]),
      }),
    );

    await page.unroute(`**/api/v1/projects/${PROJECT_ID}/overview/`);
    await page.route(`**/api/v1/projects/${PROJECT_ID}/overview/`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ...FIXTURE_OVERVIEW,
          next_milestone: {
            id: 'm1',
            name: 'Production Launch Phase 2',
            date: '2026-05-01',
            percent_complete: 0,
          },
        }),
      }),
    );
    await page.setViewportSize({ width: 1024, height: 768 });
    await page.reload();

    const milestoneValue = page.getByText('Production Launch Phase 2');
    await expect(milestoneValue).toBeVisible({ timeout: 10_000 });

    // overflow-hidden + break-words means the visible text fully fits — scrollWidth
    // should not exceed clientWidth (allow 1px for sub-pixel rendering).
    const overflowPx = await milestoneValue.evaluate(
      (el) => (el as HTMLElement).scrollWidth - (el as HTMLElement).clientWidth,
    );
    expect(overflowPx).toBeLessThanOrEqual(1);
  });

  // #1691 — the KPI cards are drill-downs. Tapping a metric resolves to the
  // underlying detail rather than dead-ending on a number. Each test first gates
  // on a data-loaded signal (a card value only rendered once /overview/ resolves)
  // so the metric cards are guaranteed to be their interactive <Link> form before
  // the link is located — the KPI links only appear after the rollup loads.
  test('Tasks late card drills into the grid filtered to overdue', async ({ page }) => {
    await expect(page.getByText('1 late')).toBeVisible();
    const link = page.getByRole('link', { name: /tasks late.*view overdue tasks/i });
    await expect(link).toHaveAttribute('href', /\/grid\?due=overdue&leaf=1$/);
    await link.click();
    await expect(page).toHaveURL(new RegExp(`/projects/${PROJECT_ID}/grid\\?due=overdue&leaf=1`));
  });

  test('Schedule health card drills into the schedule view', async ({ page }) => {
    await expect(page.getByText('1 late')).toBeVisible();
    const link = page.getByRole('link', { name: /schedule health.*view the schedule/i });
    await expect(link).toHaveAttribute('href', /\/schedule$/);
    await link.click();
    await expect(page).toHaveURL(new RegExp(`/projects/${PROJECT_ID}/schedule`));
  });

  test('Next milestone card drills into the milestone task detail', async ({ page }) => {
    // "Phase gate" is the milestone name — visible only once /overview/ resolves.
    await expect(page.getByText('Phase gate')).toBeVisible();
    const link = page.getByRole('link', { name: /next milestone.*view the milestone/i });
    await expect(link).toHaveAttribute('href', /\/tasks\/m1$/);
    await link.click();
    await expect(page).toHaveURL(new RegExp(`/projects/${PROJECT_ID}/tasks/m1`));
  });

  // Rule 119 (#2428): a metric the API cannot compute renders muted *with a
  // reason*, never as a bare em-dash — otherwise "no one is allocated" and "this
  // is broken" look identical. Re-routes /overview/ and reloads; the later
  // registration wins under Playwright's LIFO precedence.
  test('an uncomputable Team utilization card explains itself instead of showing a bare dash', async ({
    page,
  }) => {
    await page.route(`**/api/v1/projects/${PROJECT_ID}/overview/`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ...FIXTURE_OVERVIEW,
          team_utilization_pct: null,
          team_utilization_reason: 'no_roster',
        }),
      }),
    );
    await page.reload();

    await expect(page.getByText('Team utilization')).toBeVisible();
    // The human sentence, driven by the machine code through a lookup map.
    await expect(page.getByText('Needs people on the project roster')).toBeVisible();
    // Never the raw code, and no drill-down on a valueless card (rule 172).
    await expect(page.getByText('no_roster')).toHaveCount(0);
    await expect(page.getByRole('link', { name: /team utilization/i })).toHaveCount(0);
  });
});

// Baseline drift: the "what moved" summary (#2704). Every figure is the server's
// `summary` from the variance read; the panel sums nothing itself.
const BASELINE_ID = 'e2e-baseline-00000000-0000-0000-0000-000000002704';

function baselineList(isActive: boolean) {
  return {
    count: 1,
    next: null,
    previous: null,
    results: [
      {
        id: BASELINE_ID,
        project: PROJECT_ID,
        name: 'Approved plan',
        created_by: 1,
        created_at: '2026-03-01T00:00:00Z',
        is_active: isActive,
        has_cpm_dates: true,
        task_count: 20,
      },
    ],
  };
}

const FIXTURE_VARIANCE = {
  count: 0,
  next: null,
  previous: null,
  results: [],
  baseline_id: BASELINE_ID,
  baseline_name: 'Approved plan',
  has_cpm_dates: true,
  min_days: 1,
  added: 0,
  removed: 0,
  as_of: '2026-03-20T00:00:00Z',
  summary: {
    tasks_moved: 4,
    tasks_finishing_later: 3,
    tasks_finishing_earlier: 1,
    finish_slip_working_days_total: 9,
    top_slip: {
      task_id: 't1',
      task_qualified_id: 'PLAT-T-1',
      task_name: 'Foundation work',
      baseline_finish: '2026-04-03',
      current_finish: '2026-04-10',
      finish_delta_working_days: 5,
      cause: 'Driven by its predecessor Site survey.',
      derivation_ref: { task_id: 't1', quantity: 'early_finish' },
    },
    project_finish: {
      baseline_finish: '2026-10-19',
      current_finish: '2026-10-24',
      delta_working_days: 5,
    },
  },
};

test.describe('Project overview — baseline drift summary', () => {
  async function open(page: import('@playwright/test').Page, isActive: boolean) {
    await setupRoutes(page);
    await page.route(`**/api/v1/projects/${PROJECT_ID}/baselines/`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(baselineList(isActive)),
      }),
    );
    await page.route(
      `**/api/v1/projects/${PROJECT_ID}/baselines/${BASELINE_ID}/variance/**`,
      (route) =>
        route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(FIXTURE_VARIANCE),
        }),
    );
    await page.goto(`/projects/${PROJECT_ID}/overview`);
  }

  test('golden path — prints the server rollup and links the largest slip', async ({ page }) => {
    await open(page, true);

    const panel = page.getByRole('region', { name: 'Baseline drift' });
    await expect(panel).toBeVisible({ timeout: 10_000 });
    await expect(panel.getByText('vs Approved plan')).toBeVisible();
    await expect(panel.getByText(/5 working days later than the baseline/)).toBeVisible();
    await expect(
      panel.getByText('4 tasks moved (3 finish later, 1 finish earlier).'),
    ).toBeVisible();
    await expect(panel.getByText('9 working days of finish slip in total.')).toBeVisible();
    await expect(panel.getByRole('link', { name: 'Foundation work', exact: true })).toHaveAttribute(
      'href',
      `/projects/${PROJECT_ID}/tasks/t1`,
    );
  });

  test('empty state — no active baseline points to the Schedule', async ({ page }) => {
    await open(page, false);

    const panel = page.getByRole('region', { name: 'Baseline drift' });
    await expect(panel.getByText(/No active baseline/)).toBeVisible({ timeout: 10_000 });
    await expect(panel.getByRole('link', { name: 'Set one in the Schedule' })).toHaveAttribute(
      'href',
      `/projects/${PROJECT_ID}/schedule`,
    );
  });
});

test.describe('Project overview — seeded rows still unconfirmed (#3086)', () => {
  async function open(page: import('@playwright/test').Page, unowned: number, gates: number) {
    await setupRoutes(page);
    await page.route(`**/api/v1/projects/${PROJECT_ID}/overview/`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ...FIXTURE_OVERVIEW,
          seed_unowned_task_count: unowned,
          seed_unconfirmed_milestone_count: gates,
        }),
      }),
    );
    await page.goto(`/projects/${PROJECT_ID}/overview`);
    await expect(
      page.getByRole('region', { name: /holding steady|also needs attention/i }),
    ).toBeVisible({ timeout: 10_000 });
  }

  test('says so without opening the Schedule', async ({ page }) => {
    await open(page, 3, 1);
    const note = page.getByTestId('seed-unconfirmed-note');
    await expect(note).toContainText('3 tasks have no owner and 1 milestone is unconfirmed');
    await expect(note.getByRole('link', { name: 'Review in Schedule' })).toBeVisible();
  });

  test('stays silent when nothing is left to confirm', async ({ page }) => {
    await open(page, 0, 0);
    await expect(page.getByTestId('seed-unconfirmed-note')).toHaveCount(0);
  });
});

test.describe('Project overview — a methodology that hides the Schedule tab', () => {
  test('AGILE shows no critical-path count and links Schedule health to Sprints', async ({
    page,
  }) => {
    await setupRoutes(page);
    await page.route(`**/api/v1/projects/${PROJECT_ID}/`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ...FIXTURE_PROJECTS[0],
          health: 'AUTO',
          methodology: 'AGILE',
          effective_methodology: 'AGILE',
        }),
      }),
    );
    await page.goto(`/projects/${PROJECT_ID}/overview`);

    const link = page.getByRole('link', { name: /schedule health.*view sprints/i });
    await expect(link).toHaveAttribute('href', new RegExp(`/projects/${PROJECT_ID}/sprints$`));
    // The header line, which carries the owner, has rendered without the count.
    await expect(page.getByText(/Owner: /)).toBeVisible();
    await expect(page.getByText(/on critical path/)).toHaveCount(0);
  });
});
