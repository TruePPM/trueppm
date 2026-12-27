import { test, expect } from './fixtures/coverage';
import { setupCatchAll } from './fixtures/api-mocks';
import { setupUnscheduled, unscheduledAnswer } from './fixtures/unscheduled';

/**
 * Backlog items targeted to a sprint on the Schedule: a read-only group per sprint (#1790)
 * and the "N planned" badge that opens it (#1798). The strip's two diagnoses and their
 * acts are in schedule-unscheduled.spec.ts.
 */

const FIXTURE_PROJECT_ID = 'e2e-fixture-00000000-0000-0000-0000-000000000001';

const FIXTURE_API_PROJECTS = [
  {
    id: FIXTURE_PROJECT_ID,
    name: 'Gutter Test Project',
    description: '',
    start_date: '2026-04-01',
    calendar: 'default',
  },
];

/** Mix of scheduled and unscheduled tasks. */
const FIXTURE_API_TASKS = [
  {
    id: 't1',
    wbs_path: '1',
    name: 'Design Sprint',
    early_start: '2026-04-07',
    early_finish: '2026-04-21',
    planned_start: null,
    duration: 14,
    percent_complete: 40,
    is_critical: false,
    is_milestone: false,
    is_summary: false,
    parent_id: null,
    status: 'IN_PROGRESS',
    actual_start: null,
    actual_finish: null,
    schedule_variance_days: null,
    baseline_start: null,
    baseline_finish: null,
    optimistic_duration: null,
    most_likely_duration: null,
    pessimistic_duration: null,
    estimate_status: null,
    total_float: 5,
    assignee_is_overallocated: false,
    assignments: [],
  },
  {
    // Unscheduled — early_start null, BACKLOG → start: '' in mapped Task
    id: 't2',
    wbs_path: '2',
    name: 'Parking Lot Item',
    early_start: null,
    early_finish: null,
    planned_start: null,
    duration: 5,
    percent_complete: 0,
    is_critical: false,
    is_milestone: false,
    is_summary: false,
    parent_id: null,
    status: 'NOT_STARTED',
    actual_start: null,
    actual_finish: null,
    schedule_variance_days: null,
    baseline_start: null,
    baseline_finish: null,
    optimistic_duration: null,
    most_likely_duration: null,
    pessimistic_duration: null,
    estimate_status: null,
    total_float: null,
    assignee_is_overallocated: false,
    assignments: [],
  },
  {
    // Second unscheduled
    id: 't3',
    wbs_path: '3',
    name: 'Future Feature',
    early_start: null,
    early_finish: null,
    planned_start: null,
    duration: 3,
    percent_complete: 0,
    is_critical: false,
    is_milestone: false,
    is_summary: false,
    parent_id: null,
    status: 'NOT_STARTED',
    actual_start: null,
    actual_finish: null,
    schedule_variance_days: null,
    baseline_start: null,
    baseline_finish: null,
    optimistic_duration: null,
    most_likely_duration: null,
    pessimistic_duration: null,
    estimate_status: null,
    total_float: null,
    assignee_is_overallocated: false,
    assignments: [],
  },
];

async function setupRoutes(
  page: import('@playwright/test').Page,
  tasks: Record<string, unknown>[] = FIXTURE_API_TASKS,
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
      body: JSON.stringify({ count: 1, next: null, previous: null, results: FIXTURE_API_PROJECTS }),
    }),
  );
  // The project DETAIL read (#3222). The collection glob above does not match
  // it, so without this it fell through to the catch-all's 404 — and
  // `ProjectShell` treats a 404 on `['project', id]` as "unavailable" and swaps
  // the whole route for `ProjectNotFound`. The query retries once after ~1 s,
  // so every test in this file was running against a countdown: the treegrid
  // gate passed off the list-seeded render, and any interaction that had not
  // finished about a second later found the schedule gone and timed out on a
  // `locator.click` — 17 of 22 on a loaded machine, 1 of 818 in CI, always as a
  // 30 s timeout rather than as anything naming the cause. Raising timeouts
  // cannot help: once the shell has swapped, the chip never comes back. Same
  // class as #3054 in unscheduled-gutter-filter.spec.ts.
  //
  // Deliberately carries no `server_date`: the #3075 "stays silent" test below
  // relies on the default fixture's server sending no date of its own.
  await page.route(`**/api/v1/projects/${FIXTURE_PROJECT_ID}/`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(FIXTURE_API_PROJECTS[0]),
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
        task_count: tasks.length,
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
  await page.route(`**/api/v1/projects/${FIXTURE_PROJECT_ID}/overview/`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        schedule_health: 'unknown',
        spi: null,
        tasks_late_count: 0,
        critical_task_count: 0,
        total_tasks: tasks.length,
        complete_tasks: 0,
        next_milestone: null,
        team_utilization_pct: null,
        owner_name: null,
        start_date: '2026-01-01',
      }),
    }),
  );
  await page.route(`**/api/v1/projects/${FIXTURE_PROJECT_ID}/attention/`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ items: [] }),
    }),
  );
  await page.route(`**/api/v1/projects/${FIXTURE_PROJECT_ID}/my-tasks/`, (route) =>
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
      body: JSON.stringify({ count: tasks.length, next: null, previous: null, results: tasks }),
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

async function gotoSchedule(
  page: import('@playwright/test').Page,
  tasks: Record<string, unknown>[] = FIXTURE_API_TASKS,
) {
  await setupRoutes(page, tasks);
  // Gate on the project DETAIL read, not only on the treegrid. The treegrid
  // renders off the list-seeded cache before that read lands, so it says
  // nothing about whether the shell will survive: if the detail ever stops
  // being mocked, the catch-all's 404 makes `ProjectShell` swap the route for
  // `ProjectNotFound` about a second later, and the spec fails 1-in-hundreds
  // as a `locator.click` timeout or an "element(s) not found" on whatever it
  // was doing at that moment. Asserting the status here turns that silent
  // countdown into a failure on every test, named at the cause.
  const detail = page.waitForResponse(
    (r) =>
      r.request().method() === 'GET' &&
      new URL(r.url()).pathname === `/api/v1/projects/${FIXTURE_PROJECT_ID}/`,
    { timeout: 10_000 },
  );
  await page.goto(`/projects/${FIXTURE_PROJECT_ID}/schedule`);
  expect(
    (await detail).status(),
    'project detail read must be mocked — a 404 swaps the Schedule for ProjectNotFound',
  ).toBe(200);
  await expect(page.getByRole('treegrid', { name: 'Item list' })).toBeVisible({ timeout: 10_000 });
}

// 401-guard safety net, registered once before each test so it is the EARLIEST
// route and every specific mock (in setupRoutes and per-test overrides) wins over
// it by Playwright's most-recently-added precedence. Any endpoint not mocked
// elsewhere (the app-wide shell + ⌘K palette fetch programs, sprints, velocity,
// project detail, me/work, …) would otherwise 401 → refresh → expire and raise the
// full-screen session-expired modal, which then intercepts every click. This spec
// previously passed on timing slack that #647's extra app-wide hook subscriptions
// removed.
test.beforeEach(async ({ page }) => {
  // Shared 404 catch-all (issue 1513): unmocked endpoints 404 loudly instead of
  // being masked by a permissive 200-list body (the #1190 flake class).
  await setupCatchAll(page);
  await page.route('**/api/v1/auth/me/', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ id: 'u1', email: 'pm@example.com' }),
    }),
  );
});

// ---------------------------------------------------------------------------
// Gutter header — count and empty state

// ---------------------------------------------------------------------------
// Task rows in gutter

// ---------------------------------------------------------------------------
// Collapse / expand

// ---------------------------------------------------------------------------
// Overflow menu — keyboard promote path

// ---------------------------------------------------------------------------
// Sprint-assigned backlog — grouped, read-only (#1790)
// ---------------------------------------------------------------------------

/** A sprint-assigned BACKLOG task: excluded from CPM (no early_start), so it
 *  strands at the project origin unless grouped into the gutter under its
 *  target sprint. */
const FIXTURE_SPRINT_BACKLOG_TASK = {
  id: 'sb1',
  wbs_path: '4',
  name: 'Contact dedupe',
  early_start: null,
  early_finish: null,
  planned_start: null,
  duration: 3,
  percent_complete: 0,
  is_critical: false,
  is_milestone: false,
  is_summary: false,
  parent_id: null,
  status: 'BACKLOG',
  story_points: 5,
  sprint: 's3',
  actual_start: null,
  actual_finish: null,
  schedule_variance_days: null,
  baseline_start: null,
  baseline_finish: null,
  optimistic_duration: null,
  most_likely_duration: null,
  pessimistic_duration: null,
  estimate_status: null,
  total_float: null,
  assignee_is_overallocated: false,
  assignments: [],
};

const FIXTURE_PLANNED_SPRINT = {
  id: 's3',
  server_version: 1,
  short_id: 'SP-S3',
  short_id_display: 'SP-S3',
  qualified_id: 'SP-S3',
  name: 'Build Sprint 3',
  goal: '',
  notes: '',
  start_date: '2026-07-17',
  finish_date: '2026-07-30',
  state: 'PLANNED',
  target_milestone: null,
  target_milestone_detail: null,
  committed_points: null,
  completed_points: null,
  capacity_points: 32,
};

test.describe('Unscheduled gutter — sprint-assigned backlog (#1790)', () => {
  test.beforeEach(async ({ page }) => {
    await page.route('**/api/v1/projects/*/sprints/**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          count: 1,
          next: null,
          previous: null,
          results: [FIXTURE_PLANNED_SPRINT],
        }),
      }),
    );
    await setupUnscheduled(page, () =>
      unscheduledAnswer({ unlinked_ids: ['t2', 't3'], targeted: { s3: ['sb1'] } }),
    );
    await gotoSchedule(page, [...FIXTURE_API_TASKS, FIXTURE_SPRINT_BACKLOG_TASK]);
    await page.getByRole('button', { name: 'Build Sprint 3' }).click();
  });

  test('groups the backlog task under its target sprint with an honest, non-committal header', async ({
    page,
  }) => {
    const group = page.getByRole('region', {
      name: /Targeted for Build Sprint 3, planned, read-only/i,
    });
    await expect(group).toBeVisible();
    await expect(group.getByText('Contact dedupe')).toBeVisible();
    await expect(group.getByText('pending team plan · not scheduled')).toBeVisible();
  });

  test('the backlog row is read-only', async ({ page }) => {
    // Sprint planning dates this work, so the row offers nothing to press or drag.
    const group = page.getByRole('region', { name: /Targeted for Build Sprint 3/i });
    await expect(group.getByText('Contact dedupe')).toBeVisible();
    await expect(group.getByRole('button')).toHaveCount(0);
    await expect(group.getByRole('checkbox')).toHaveCount(0);
  });
});

// ---------------------------------------------------------------------------
// "N planned" phase badge (#1798) — at-a-glance layer for #1790
// ---------------------------------------------------------------------------

/** A phase whose subtree holds sprint-assigned backlog: the badge summarizes it. */
const FIXTURE_PHASE = {
  id: 'ph5',
  wbs_path: '5',
  name: 'Data Migration',
  early_start: '2026-04-07',
  early_finish: '2026-04-21',
  planned_start: null,
  duration: 14,
  percent_complete: 0,
  is_critical: false,
  is_milestone: false,
  is_summary: true,
  parent_id: null,
  status: 'NOT_STARTED',
  actual_start: null,
  actual_finish: null,
  schedule_variance_days: null,
  baseline_start: null,
  baseline_finish: null,
  optimistic_duration: null,
  most_likely_duration: null,
  pessimistic_duration: null,
  estimate_status: null,
  total_float: null,
  assignee_is_overallocated: false,
  assignments: [],
};

/** The phase's sprint-assigned backlog child (CPM-excluded, so undated). */
const FIXTURE_PHASE_BACKLOG_CHILD = {
  ...FIXTURE_SPRINT_BACKLOG_TASK,
  id: 'sb5',
  wbs_path: '5.1',
  name: 'Backfill emails',
  parent_id: 'ph5',
};

test.describe('Schedule — "N planned" phase badge (#1798)', () => {
  test.beforeEach(async ({ page }) => {
    await page.route('**/api/v1/projects/*/sprints/**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          count: 1,
          next: null,
          previous: null,
          results: [FIXTURE_PLANNED_SPRINT],
        }),
      }),
    );
    await setupUnscheduled(page, () => unscheduledAnswer({ targeted: { s3: ['sb5'] } }));
    await gotoSchedule(page, [...FIXTURE_API_TASKS, FIXTURE_PHASE, FIXTURE_PHASE_BACKLOG_CHILD]);
  });

  test('renders a muted "N planned" badge on the phase row with an honest tooltip', async ({
    page,
  }) => {
    const badge = page.getByTestId('planned-badge');
    await expect(badge).toBeVisible();
    await expect(badge).toHaveText('1 planned');
    await expect(badge).toHaveAttribute(
      'title',
      'Planned for Build Sprint 3 — not a committed date',
    );
  });

  test('clicking the badge opens the target sprint group, with no strip showing', async ({
    page,
  }) => {
    const group = page.getByRole('region', { name: /Targeted for Build Sprint 3/i });
    await expect(group).toHaveCount(0);
    await page.getByTestId('planned-badge').click();
    await expect(group.getByText('Backfill emails')).toBeVisible();
    await expect(page.getByRole('region', { name: 'Unscheduled tasks' })).toHaveCount(0);
  });
});
