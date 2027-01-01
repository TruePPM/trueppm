/**
 * Shell v2 Monte Carlo view at `/projects/:id/forecast`, behind `shell_v2`.
 *
 * Golden path: the server's P50/P80/P95 and "as of" render with the run action.
 * Empty state: a 404 from `/monte-carlo/latest/` reads as "Not run yet", not an
 * error. Stale: a server `forecast_staleness` other than `current` replaces the
 * "as of" claim (rule 415). With the flag off the route sends you to Overview.
 * Run: clicking **Run forecast** POSTs to `/monte-carlo/`, polls the task run and
 * refetches `latest`; a refused POST shows an inline error.
 */
import { test, expect, type Page } from './fixtures/coverage';
import { setupAuth, setupApiMocks, setupCatchAll } from './fixtures';

const PROJECT_ID = 'e2e-forecast-0000-0000-0000-000000004755';
const TASK_RUN_ID = '00000000-0000-4000-8000-000000004755';

const MC_RESULT = {
  project_id: PROJECT_ID,
  runs: 500,
  p50: '2026-11-15',
  p80: '2026-12-10',
  p95: '2026-12-28',
  histogram_buckets: [
    { date: '2026-11-02', count: 90 },
    { date: '2026-11-09', count: 120 },
  ],
  confidence_curve: [
    { date: '2026-11-02', pct: 10 },
    { date: '2026-11-15', pct: 50 },
    { date: '2026-12-10', pct: 80 },
    { date: '2026-12-28', pct: 95 },
  ],
  forecast_staleness: 'current',
  plan_version: 1,
  plan_version_current: 1,
  last_run_at: '2026-05-12T10:00:00Z',
  cpm_finish: '2026-11-30',
  delta_vs_cpm: { p50: -15, p80: 10, p95: 28 },
};

const TASK = {
  id: 'fc-t2',
  wbs_path: '1',
  name: 'Backend API',
  early_start: '2026-09-01',
  early_finish: '2026-10-20',
  planned_start: '2026-09-01',
  duration: 50,
  percent_complete: 0,
  is_critical: true,
  is_milestone: false,
  is_summary: false,
  server_version: 1,
};

const HISTORY = {
  results: [
    {
      id: 'run-1',
      taken_at: '2026-05-09T10:00:00Z',
      p50: '2026-11-15',
      p80: '2026-12-10',
      p95: '2026-12-28',
      cpm_finish: '2026-11-30',
      n_simulations: 500,
      task_count: 1,
      delta: null,
      triggered_by_name: 'P M',
    },
  ],
  cap: 100,
};

async function setup(page: Page, latest: 'result' | 'none' | 'stale', flag = true) {
  // Shell v2 is the default (ADR-1774), so "off" has to be stored, not omitted.
  await page.addInitScript((on) => {
    localStorage.setItem('trueppm.featureFlags', JSON.stringify({ shell_v2: on }));
  }, flag);
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, {
    projects: [
      {
        id: PROJECT_ID,
        name: 'Atlas',
        description: '',
        start_date: '2026-04-01',
        calendar: 'default',
      },
    ],
    projectId: PROJECT_ID,
    tasks: [TASK],
  });
  await page.route(`**/api/v1/projects/${PROJECT_ID}/monte-carlo/history/`, (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(HISTORY) }),
  );
  await page.route(`**/api/v1/projects/${PROJECT_ID}/monte-carlo/latest/`, (route) =>
    latest === 'none'
      ? route.fulfill({
          status: 404,
          contentType: 'application/json',
          body: JSON.stringify({ detail: 'No simulation has been run.' }),
        })
      : route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(
            latest === 'stale'
              ? { ...MC_RESULT, forecast_staleness: 'project_changed' }
              : MC_RESULT,
          ),
        }),
  );
}

test.describe('the header names the kind of forecast it states (#5134)', () => {
  test.use({ viewport: { width: 1280, height: 800 } });
  const stamp = (page: Page) => page.getByTestId('shell2-forecast-stamp');

  test('the schedule P80, when the server says the schedule leads', async ({ page }) => {
    await setup(page, 'result');
    await page.goto(`/projects/${PROJECT_ID}/forecast`);
    await expect(stamp(page)).toContainText(/^Schedule:\s*P80\s*Dec 10/);
  });

  test('the team P80, when the server says team velocity leads', async ({ page }) => {
    await setup(page, 'result');
    await page.route(`**/api/v1/projects/${PROJECT_ID}/forecast/`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          headline_forecast_kind: 'team_velocity',
          headline_forecast_reason: 'sparse_dependency_network',
        }),
      }),
    );
    await page.route(`**/api/v1/projects/${PROJECT_ID}/sprint-forecast/`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          status: 'ready',
          remaining_points: 60,
          remaining_count: null,
          sample_count: 4,
          p50_sprints: 2,
          p80_sprints: 3,
          p50_date: '2026-09-18',
          p80_date: '2026-10-02',
          p95_date: '2026-10-16',
          basis: 'monte_carlo',
          forecast_basis: 'velocity',
          velocity_suppressed: false,
          horizon_saturated: false,
        }),
      }),
    );
    await page.goto(`/projects/${PROJECT_ID}/forecast`);
    await expect(stamp(page)).toHaveText(/^Team forecast:\s*P80\s*Oct 2$/);
  });
});

test.describe('shell v2 forecast view', () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test('renders the server percentiles, "as of", and the run action', async ({ page }) => {
    await setup(page, 'result');
    await page.goto(`/projects/${PROJECT_ID}/forecast`);
    const main = page.getByRole('main');
    await expect(main.getByText('As of', { exact: false })).toBeVisible();
    for (const term of ['P50', 'P80', 'P95']) {
      await expect(main.getByText(term, { exact: true }).first()).toBeVisible();
    }
    await expect(main.getByRole('button', { name: 'Run forecast' })).toBeEnabled();
    await expect(main.getByText('The risk register does not move these dates.')).toBeVisible();
    await main.getByRole('button', { name: /How these dates are computed/ }).click();
    await expect(page.getByRole('dialog', { name: 'How these dates are computed' })).toBeVisible();
  });

  test('names what holds the date and opens the run history', async ({ page }) => {
    await setup(page, 'result');
    await page.route(`**/api/v1/projects/${PROJECT_ID}/monte-carlo/latest/`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ...MC_RESULT,
          sensitivity: [{ task_id: 'fc-t2', index: 0.88 }],
          // The Rank by picker renders only when the run reports criticality.
          criticality: [{ task_id: 'fc-t2', criticality_index: 0.7 }],
        }),
      }),
    );
    await page.goto(`/projects/${PROJECT_ID}/forecast`);
    const main = page.getByRole('main');
    await expect(main.getByRole('heading', { name: "What's holding the date" })).toBeVisible();
    await expect(main.getByRole('img', { name: /Backend API: 88% sensitivity/ })).toBeVisible();
    await expect(main.getByRole('combobox', { name: 'Rank by' })).toHaveCSS('font-size', '14px');
    await main.getByRole('button', { name: /Forecast history/ }).click();
    await expect(
      main.getByRole('region', { name: 'Forecast history' }).getByText('run by P M'),
    ).toBeVisible();
  });

  test('a project with no run reads "Not run yet"', async ({ page }) => {
    await setup(page, 'none');
    await page.goto(`/projects/${PROJECT_ID}/forecast`);
    await expect(page.getByRole('heading', { name: 'Not run yet' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Run forecast' })).toBeVisible();
  });

  test('a stale run replaces the "as of" claim', async ({ page }) => {
    await setup(page, 'stale');
    await page.goto(`/projects/${PROJECT_ID}/forecast`);
    const main = page.getByRole('main');
    await expect(main.getByText(/project has changed since this forecast ran/)).toBeVisible();
    await expect(main.getByText('As of', { exact: false })).toHaveCount(0);
  });

  test('Run forecast POSTs the run, polls it and refetches the result', async ({ page }) => {
    await setup(page, 'none');
    let posts = 0;
    await page.route(`**/api/v1/projects/${PROJECT_ID}/monte-carlo/`, async (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      posts++;
      await route.fulfill({
        status: 202,
        contentType: 'application/json',
        body: JSON.stringify({
          queued: true,
          task_run_id: TASK_RUN_ID,
          status: 'pending',
          n_simulations: null,
        }),
      });
    });
    await page.route(`**/api/v1/projects/${PROJECT_ID}/task-runs/${TASK_RUN_ID}/`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          id: TASK_RUN_ID,
          task_name: 'scheduling.monte_carlo',
          celery_task_id: 'celery-4755',
          project: PROJECT_ID,
          initiated_by_username: 'alice',
          status: 'success',
          progress_pct: 100,
          progress_msg: '',
          result_summary: { run_id: null, n_simulations: 500, last_run_at: MC_RESULT.last_run_at },
          error_detail: '',
          created_at: MC_RESULT.last_run_at,
          started_at: MC_RESULT.last_run_at,
          completed_at: MC_RESULT.last_run_at,
        }),
      }),
    );
    await page.goto(`/projects/${PROJECT_ID}/forecast`);
    await expect(page.getByRole('heading', { name: 'Not run yet' })).toBeVisible();

    // The run lands: from now on `latest` serves a result, so the refetch the hook
    // fires after the task run succeeds renders the percentiles.
    await page.route(`**/api/v1/projects/${PROJECT_ID}/monte-carlo/latest/`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(MC_RESULT),
      }),
    );
    await page.getByRole('button', { name: 'Run forecast' }).click();
    await expect(page.getByRole('main').getByText('As of', { exact: false })).toBeVisible();
    expect(posts).toBe(1);
    await expect(page.getByRole('alert')).toHaveCount(0);
  });

  test('a refused run shows the server refusal inline', async ({ page }) => {
    await setup(page, 'none');
    await page.route(`**/api/v1/projects/${PROJECT_ID}/monte-carlo/`, async (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      await route.fulfill({
        status: 429,
        contentType: 'application/json',
        body: JSON.stringify({
          detail: 'Request was throttled. Expected available in 42 seconds.',
        }),
      });
    });
    await page.goto(`/projects/${PROJECT_ID}/forecast`);
    await page.getByRole('button', { name: 'Run forecast' }).click();
    await expect(
      page.getByRole('alert').filter({
        hasText: 'Request was throttled. Expected available in 42 seconds. Try again.',
      }),
    ).toBeVisible();
    await expect(page.getByRole('button', { name: 'Run forecast' })).toBeEnabled();
  });

  test('a non-retryable refusal shows the reason and does not offer a retry', async ({ page }) => {
    await setup(page, 'none');
    await page.route(`**/api/v1/projects/${PROJECT_ID}/monte-carlo/`, async (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      await route.fulfill({
        status: 403,
        contentType: 'application/json',
        body: JSON.stringify({
          detail: 'This project is archived and cannot be modified. Unarchive it first.',
        }),
      });
    });
    await page.goto(`/projects/${PROJECT_ID}/forecast`);
    await page.getByRole('button', { name: 'Run forecast' }).click();
    const alert = page
      .getByRole('alert')
      .filter({ hasText: 'This project is archived and cannot be modified. Unarchive it first.' });
    await expect(alert).toBeVisible();
    await expect(alert).not.toContainText('Try again');
  });

  test('with the flag off the route sends you to Overview', async ({ page }) => {
    await setup(page, 'result', false);
    await page.goto(`/projects/${PROJECT_ID}/forecast`);
    await expect(page).toHaveURL(new RegExp(`/projects/${PROJECT_ID}/overview$`));
  });
});
