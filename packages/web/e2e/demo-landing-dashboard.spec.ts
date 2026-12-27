/**
 * The read-only demo lands on the project Dashboard (#4505).
 *
 * What these tests show, and only this:
 *  - `/` redirects to the Dashboard and its first screen carries the signed forecast
 *    figure (the "forecast number on the landing screen" half of the acceptance).
 *  - "Try it" is one click to the real Schedule, in Author mode, with a task to drag.
 *  - The demo bar's second stop links to, and lands on, Platform Core's populated sprints.
 *  - The Program Overview, when visited, renders the seeded KPI tiles and no empty state.
 *
 * What is NOT shown (both tracked under #4505):
 *  - The forecast-delta animation is unbuilt, so nothing here asserts on one.
 *  - The Program Overview is not click-reachable from the Dashboard, so the "no empty
 *    state within three clicks" acceptance is NOT demonstrated: that page is reached by
 *    `page.goto`, which proves it renders populated, not that a visitor can get there.
 *
 * The server resolves the landing (`resolve_landing` -> `/projects/:id/overview` for the
 * demo visitor), so this mocks `/auth/me/` with that landing and drives `/` exactly as
 * the post-login redirect does. Every endpoint the Dashboard reads is mocked with its
 * real shape; a catch-all `{count:0,...}` on an object endpoint crashes the page
 * (web CLAUDE.md).
 */
import { test, expect } from './fixtures/coverage';
import { setupAuth, setupApiMocks, setupCatchAll } from './fixtures';
import { setupTaskStore } from './fixtures/task-store';
import { expectV2Mode } from './fixtures/schedule-mode';
import type { Page } from '@playwright/test';

const PROJECT_ID = 'e2e-demo-00000000-0000-0000-0000-000000004505';
const SIBLING_ID = 'e2e-demo-00000000-0000-0000-0000-000000004506';
const PROGRAM_ID = 'prog-4505';
const DEMO_HINT = { username: 'demo@trueppm.com', password: 'trueppm-demo' };

const PROJECTS = [
  {
    id: PROJECT_ID,
    name: 'Migration Tooling',
    description: '',
    start_date: '2026-04-01',
    calendar: 'default',
    is_sample: true,
    program_detail: { id: PROGRAM_ID, name: 'Atlas Platform Launch', sample_days_stale: null },
  },
];

const TASKS = [
  {
    id: 'demo-tk2',
    wbs_path: '1',
    name: 'Performance tuning',
    early_start: '2020-01-01',
    early_finish: '2020-01-10',
    planned_start: '2020-01-01',
    duration: 8,
    percent_complete: 40,
    is_critical: true,
    is_milestone: false,
    is_summary: false,
    parent_id: null,
    status: 'IN_PROGRESS',
    total_float: 0,
    predecessor_count: 0,
    is_blocked: false,
    linked_risks_count: 0,
    linked_risks_max_severity: null,
  },
];

// The shape the demo seed serves: KPIs enabled (seed/importer.py configures them for the
// sample program), projects listed, and a forecast, with counts that agree.
const PROGRAM_ROLLUP = {
  aggregation_policy: 'worst',
  policy_available: true,
  project_count: 2,
  program_health: 'on_track',
  kpis: {
    schedule_health: { available: true, value: 'on_track' },
    critical_tasks: { available: true, value: 4 },
    p80_completion: {
      available: true,
      unit: 'date',
      value: '2026-12-28',
      as_of: '2026-07-27T09:12:00Z',
      driver_project_id: PROJECT_ID,
      projects_without_forecast: 0,
      projects_without_forecast_ids: [],
    },
  },
  critical_project: { id: PROJECT_ID, name: 'Migration Tooling', health: 'on_track' },
  next_milestone: {
    id: 'demo-ms1',
    name: 'Design freeze',
    date: '2027-01-15',
    project_id: PROJECT_ID,
    project_name: 'Migration Tooling',
  },
  as_of: '2026-07-27T09:12:00Z',
  definitions: {},
  summary: {
    projects_in_scope_count: 2,
    projects_on_track: 2,
    open_risk_count: 0,
    cross_project_link_count: 0,
  },
  projects: [PROJECT_ID, SIBLING_ID].map((id, i) => ({
    id,
    name: i === 0 ? 'Migration Tooling' : 'Platform Core',
    accessible: true,
    schedule_health: 'on_track',
    p50: '2026-12-20',
    p80: '2026-12-28',
    forecast_as_of: '2026-07-27T09:12:00Z',
    commitment_date: '2027-01-05',
    p80_delta_vs_commitment_days: -8,
    p80_delta_vs_commitment_reason: null,
    at_risk_count: 0,
    lead_name: 'Demo',
    latest_update: null,
  })),
  forecast: {
    available: true,
    unit: 'date',
    value: '2026-12-28',
    as_of: '2026-07-27T09:12:00Z',
    driver_project_id: PROJECT_ID,
    projects_without_forecast: 0,
    projects_without_forecast_ids: [],
  },
};

const PROGRAM = {
  id: PROGRAM_ID,
  server_version: 1,
  name: 'Atlas Platform Launch',
  description: '',
  code: 'ATL',
  methodology: 'HYBRID',
  health: 'AUTO',
  visibility: 'WORKSPACE',
  created_by: 'e2e-user',
  created_at: '2026-05-18T00:00:00Z',
  updated_at: '2026-05-18T00:00:00Z',
  my_role: 400,
  my_role_label: 'Program Admin',
  project_count: 2,
  member_count: 1,
};

const ACTIVE_SPRINT = {
  id: 'sp-active',
  server_version: 1,
  short_id: 'A1',
  short_id_display: 'SP-A1',
  qualified_id: 'SP-A1',
  name: 'Sprint Alpha',
  goal: 'In progress',
  notes: '',
  start_date: '2026-11-25',
  finish_date: '2026-12-09',
  state: 'ACTIVE',
  target_milestone: null,
  target_milestone_detail: null,
  committed_points: 12,
  committed_task_count: 2,
  completed_points: 4,
  completed_task_count: 1,
  completion_ratio_points: 0.33,
  completion_ratio_tasks: 0.5,
  activated_at: '2026-11-25T00:00:00Z',
  closed_at: null,
  created_at: '2026-11-25T00:00:00Z',
  updated_at: '2026-11-25T00:00:00Z',
};

const SIBLING_PROJECT = {
  id: SIBLING_ID,
  server_version: 1,
  name: 'Platform Core',
  description: '',
  start_date: '2026-03-01',
  calendar: null,
  estimation_mode: 'open',
  agile_features: true,
  methodology: 'AGILE',
  effective_methodology: 'AGILE',
  program_detail: { id: PROGRAM_ID, name: 'Atlas Platform Launch', sample_days_stale: null },
};

const OVERVIEW = {
  schedule_health: 'on_track',
  spi: 1.0,
  tasks_late_count: 0,
  critical_task_count: 1,
  total_tasks: 1,
  complete_tasks: 0,
  next_milestone: null,
  team_utilization_pct: 70,
  owner_name: 'Demo',
  start_date: '2026-04-01',
  // The headline: P80 lands 4 days before the computed finish (negative added time).
  risk_premium_state: 'negative',
  risk_premium_days: -4,
  risk_premium_ratio: null,
  risk_premium_band: null,
  risk_premium_as_of: '2026-07-27T09:12:00Z',
  risk_premium_reason: null,
  risk_premium_cpm_finish: '2026-12-31',
  risk_premium_p80: '2026-12-28',
  forecast_staleness: 'current',
  plan_version: 3,
  plan_version_current: 3,
};

async function json(page: Page, glob: string, body: unknown) {
  await page.route(glob, (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) }),
  );
}

async function setup(page: Page) {
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, {
    projects: PROJECTS,
    projectId: PROJECT_ID,
    tasks: TASKS,
    demoReadOnly: true,
    demoLoginHint: DEMO_HINT,
  });
  await setupTaskStore(page, { tasks: TASKS });
  await page.route('**/api/v1/auth/me/', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        id: 'e2e-user',
        username: 'demo@trueppm.com',
        display_name: 'Demo',
        initials: 'D',
        email: 'demo@trueppm.com',
        max_project_role: 100,
        workspace_role: null,
        can_access_admin_settings: false,
        default_landing: 'auto',
        landing: {
          intent: 'project_overview',
          path: `/projects/${PROJECT_ID}/overview`,
          resolved_by: 'demo_landing',
        },
      }),
    }),
  );
  await json(page, `**/api/v1/projects/${PROJECT_ID}/overview/`, OVERVIEW);
  await json(page, `**/api/v1/projects/${PROJECT_ID}/attention/`, { items: [] });
  await json(page, `**/api/v1/projects/${PROJECT_ID}/my-tasks/`, { tasks: [] });
  await json(page, '**/api/v1/projects/*/presence/', []);
  await json(page, '**/api/v1/projects/*/status-summary/', {
    task_count: 1,
    health_band: 'on_track',
    monte_carlo_p80: '2026-12-28',
    at_risk_count: 0,
    critical_count: 1,
    at_risk_tasks: [],
    critical_tasks: [],
    last_saved: null,
    recalculated_at: null,
  });
  await json(page, `**/api/v1/programs/${PROGRAM_ID}/projects/**`, [
    { id: PROJECT_ID, name: 'Migration Tooling', start_date: '2026-04-01' },
    { id: SIBLING_ID, name: 'Platform Core', start_date: '2026-03-01' },
  ]);
  await page.setViewportSize({ width: 1280, height: 800 });
}

test.describe('Demo lands on the Dashboard (#4505)', () => {
  test('the landing screen is the Dashboard and shows the computed forecast number', async ({
    page,
  }) => {
    await setup(page);
    await page.goto('/');
    await page.waitForURL(new RegExp(`/projects/${PROJECT_ID}/overview`), { timeout: 10_000 });

    const card = page.getByRole('region', { name: 'Added time vs computed finish', exact: true });
    await expect(card).toBeVisible({ timeout: 10_000 });
    // The signed figure itself: -4 days is rendered with the real minus sign (U+2212),
    // so a wrong sign or magnitude fails here, unlike a bare /4/ that any date satisfies.
    await expect(card).toContainText(/−4d/);
    await expect(card).not.toContainText(/\+4d/);
    await expect(card).toContainText('P80');
    // Shell v2's Overview has no Critical path panel (its driver chain sits behind
    // the lead card's "Why this date?"), so the v1 panel assertions have no v2 target.
    // What carries over is that the forecast panel is populated, not its empty copy.
    await expect(page.getByText(/No forecast available/)).toHaveCount(0);
  });

  test('"Try it" is one click to the real Schedule in Author, with a task to drag', async ({
    page,
  }) => {
    await setup(page);
    await page.goto(`/projects/${PROJECT_ID}/overview`);
    await expect(page.getByRole('note', { name: 'Demo tips' })).toBeVisible({ timeout: 10_000 });

    await page.getByTestId('demo-tips-try').click();
    await page.waitForURL(new RegExp(`/projects/${PROJECT_ID}/schedule`));
    await expect(page.getByRole('option', { name: /Performance tuning/ })).toBeVisible();
    // The hand-off was honored by the Schedule that mounted after the click.
    await expectV2Mode(page, 'author');
  });

  test('the second stop links to Platform Core sprints once the drag step is reached', async ({
    page,
  }) => {
    await setup(page);
    await page.addInitScript(() => window.localStorage.setItem('tppm.demo.tips', 'step2'));
    await page.goto(`/projects/${PROJECT_ID}/overview`);
    await expect(page.getByTestId('demo-tips-sprints')).toHaveAttribute(
      'href',
      `/projects/${SIBLING_ID}/sprints`,
    );
  });

  test('the Program Overview, when visited, renders the seeded KPI tiles and no empty state', async ({
    page,
  }) => {
    await setup(page);
    await json(page, `**/api/v1/programs/${PROGRAM_ID}/`, PROGRAM);
    await json(page, `**/api/v1/programs/${PROGRAM_ID}/rollup/`, PROGRAM_ROLLUP);
    await json(page, '**/api/v1/edition/', { edition: 'community' });
    await json(page, `**/api/v1/projects/${SIBLING_ID}/`, SIBLING_PROJECT);
    await json(page, `**/api/v1/projects/${SIBLING_ID}/presence/`, []);
    await json(page, `**/api/v1/projects/${SIBLING_ID}/sprints/`, {
      count: 1,
      next: null,
      previous: null,
      results: [ACTIVE_SPRINT],
    });
    await json(page, `**/api/v1/projects/${SIBLING_ID}/velocity/`, {
      sprints: [],
      rolling_avg_points: null,
      rolling_stdev_points: null,
      forecast_range_low: null,
      forecast_range_high: null,
      rolling_avg_tasks: null,
      rolling_stdev_tasks: null,
    });
    await page.route(/\/api\/v1\/sprints\/[^/]+\/burndown\//, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ sprint: ACTIVE_SPRINT, snapshots: [] }),
      }),
    );
    await page.addInitScript(() => window.localStorage.setItem('tppm.demo.tips', 'step2'));

    // The Dashboard carries no link to the Program Overview, so this is a direct
    // navigation, NOT a click path: it shows the page renders populated, not that a
    // visitor can reach it in three clicks (tracked under #4505).
    await page.goto(`/programs/${PROGRAM_ID}`);
    await expect(page.getByRole('heading', { name: 'Atlas Platform Launch' }).first()).toBeVisible({
      timeout: 10_000,
    });
    const kpis = page.getByRole('region', { name: 'Program KPIs' });
    await expect(kpis).toBeVisible();
    await expect(kpis.getByText('Schedule health')).toBeVisible();
    await expect(kpis.getByText('Critical tasks')).toBeVisible();
    await expect(kpis.getByText('P80 completion')).toBeVisible();
    // The page's real empty-state copy (ProgramOverviewPage.tsx) is absent.
    await expect(page.getByText('No KPIs are enabled for this rollup.')).toHaveCount(0);
    await expect(page.getByText('No projects in this program yet.')).toHaveCount(0);
    await expect(page.getByText('No project has a forecast yet')).toHaveCount(0);
    await expect(page.getByText('No work planned yet')).toHaveCount(0);
  });

  test("the demo bar's second stop lands on Platform Core's populated sprint view", async ({
    page,
  }) => {
    await setup(page);
    await json(page, `**/api/v1/projects/${SIBLING_ID}/`, SIBLING_PROJECT);
    await json(page, `**/api/v1/projects/${SIBLING_ID}/presence/`, []);
    await json(page, `**/api/v1/projects/${SIBLING_ID}/sprints/`, {
      count: 1,
      next: null,
      previous: null,
      results: [ACTIVE_SPRINT],
    });
    await json(page, `**/api/v1/projects/${SIBLING_ID}/velocity/`, {
      sprints: [],
      rolling_avg_points: null,
      rolling_stdev_points: null,
      forecast_range_low: null,
      forecast_range_high: null,
      rolling_avg_tasks: null,
      rolling_stdev_tasks: null,
    });
    await page.route(/\/api\/v1\/sprints\/[^/]+\/burndown\//, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ sprint: ACTIVE_SPRINT, snapshots: [] }),
      }),
    );
    await page.addInitScript(() => window.localStorage.setItem('tppm.demo.tips', 'step2'));
    await page.goto(`/projects/${PROJECT_ID}/overview`);
    await page.getByTestId('demo-tips-sprints').click();
    await page.waitForURL(new RegExp(`/projects/${SIBLING_ID}/sprints`));
    await expect(page.getByRole('heading', { name: /Sprint Alpha/ })).toBeVisible({
      timeout: 10_000,
    });
    await expect(page.getByText(/No (active )?sprints?/i)).toHaveCount(0);
  });

  test('an agile project carries no drag hint and no "Try it" to the Schedule', async ({
    page,
  }) => {
    await setup(page);
    await json(page, `**/api/v1/projects/${SIBLING_ID}/`, SIBLING_PROJECT);
    await json(page, `**/api/v1/projects/${SIBLING_ID}/presence/`, []);
    await page.goto(`/projects/${SIBLING_ID}/sprints`);
    const bar = page.getByRole('complementary', { name: 'Demo mode' });
    await expect(bar.getByTestId('demo-project-switcher')).toContainText('Platform Core');
    await expect(page.getByTestId('demo-tips-try')).toHaveCount(0);
    await expect(page.getByRole('note', { name: 'Demo tips' })).toHaveCount(0);
  });

  test('the stale sample banner offers nothing the read-only demo refuses', async ({ page }) => {
    await setup(page);
    await json(page, `**/api/v1/programs/${PROGRAM_ID}/`, {
      ...PROGRAM,
      is_sample: true,
      sample_days_stale: 55,
      my_role: 100,
    });
    await json(page, `**/api/v1/programs/${PROGRAM_ID}/rollup/`, PROGRAM_ROLLUP);
    await page.goto(`/programs/${PROGRAM_ID}`);
    const banner = page.getByRole('status').filter({ hasText: 'This is sample data.' });
    await expect(banner).toContainText('55 days ago', { timeout: 10_000 });
    await expect(banner).not.toContainText(/shift|remove|owner/i);
    await expect(banner.getByRole('button')).toHaveCount(0);
  });
});
