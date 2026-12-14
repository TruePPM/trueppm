import { test, expect } from './fixtures/coverage';
import { setupCatchAll } from './fixtures/api-mocks';

/**
 * E2E for the Unscheduled gutter filter rules — originally introduced in
 * issue #317 and updated for issue #332:
 * - BACKLOG without planned_start → in the gutter (#332 — was excluded under #317)
 * - BACKLOG with planned_start → excluded (PM has committed dates)
 * - NOT_STARTED + no planned_start + no sprint → in the gutter
 * - NOT_STARTED + sprint → excluded (sprint is a scheduling commitment)
 * - IN_PROGRESS / REVIEW / COMPLETE without start → not in gutter, but render
 *   a `⚠ no committed start` data-integrity chip on the task list row
 */

const FIXTURE_PROJECT_ID = 'e2e-fixture-00000000-0000-0000-0000-000000000001';

const FIXTURE_API_PROJECTS = [
  {
    id: FIXTURE_PROJECT_ID,
    name: 'Gutter Filter Project',
    description: '',
    start_date: '2026-04-01',
    calendar: 'default',
  },
];

function task(over: Record<string, unknown>): Record<string, unknown> {
  return {
    id: '',
    wbs_path: '',
    name: '',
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
    sprint: null,
    ...over,
  };
}

const FIXTURE_TASKS = [
  // Scheduled — provides a non-empty Gantt + a row in the task list.
  // `planned_start` is set so the missing-dates data-integrity chip does NOT
  // render on this row (the chip rule fires on IN_PROGRESS without a
  // PM-committed planned_start; see TaskListRow.hasMissingDatesWarning).
  task({
    id: 't-scheduled',
    wbs_path: '1',
    name: 'Scheduled Item',
    planned_start: '2026-04-07',
    early_start: '2026-04-07',
    early_finish: '2026-04-21',
    duration: 14,
    status: 'IN_PROGRESS',
    percent_complete: 30,
  }),
  // BACKLOG without planned_start — APPEARS in the gutter (#332). The
  // original #317 implementation excluded BACKLOG; #332 reclassifies
  // backlog ideas as work that needs scheduling.
  task({ id: 't-backlog', wbs_path: '2', name: 'Backlog Idea', status: 'BACKLOG' }),
  // BACKLOG with a PM-committed planned_start — excluded (committed). The
  // early_start/early_finish below are a deliberately hostile fixture: production
  // no longer sends CPM dates on a BACKLOG row (ADR-1152, #3578), but the gate must
  // key on planned_start regardless of what dates are present.
  task({
    id: 't-backlog-committed',
    wbs_path: '2.1',
    name: 'Backlog Committed',
    status: 'BACKLOG',
    planned_start: '2026-04-15',
    early_start: '2026-04-15',
    early_finish: '2026-04-22',
  }),
  // NOT_STARTED, no sprint, no dates — SHOULD appear in the gutter.
  task({ id: 't-todo', wbs_path: '3', name: 'Ready For Schedule', status: 'NOT_STARTED' }),
  // NOT_STARTED with a CPM-computed early_start but no planned_start — must
  // STILL appear in the gutter. CPM auto-fills early_start for every task it
  // processes, so a freshly-promoted BACKLOG → To Do card will hit this case.
  // Tracked on !203 review (#317 follow-up).
  task({
    id: 't-cpm-only',
    wbs_path: '6',
    name: 'Promoted From Backlog',
    status: 'NOT_STARTED',
    early_start: '2026-04-01',
    early_finish: '2026-04-08',
    planned_start: null,
  }),
  // NOT_STARTED + sprint — sprint is the scheduling commitment; NOT in gutter.
  task({
    id: 't-sprint',
    wbs_path: '4',
    name: 'Committed To Sprint',
    status: 'NOT_STARTED',
    sprint: 'sprint-uuid-1',
  }),
  // IN_PROGRESS with CPM-computed dates but NO committed planned_start — renders
  // the "no committed start" data-integrity chip (#2312/#2313), NOT in gutter.
  // early_start populates task.start so the chip popover's "Set committed start"
  // action has a date to commit (#2313).
  task({
    id: 't-broken',
    wbs_path: '5',
    name: 'In Progress No Dates',
    status: 'IN_PROGRESS',
    percent_complete: 25,
    early_start: '2026-04-05',
    early_finish: '2026-04-10',
  }),
  // COMPLETE without a committed start — finished, so never flagged (#5355).
  task({
    id: 't-done',
    wbs_path: '7',
    name: 'Finished Without Commit',
    status: 'COMPLETE',
    percent_complete: 100,
    early_start: '2026-04-05',
    early_finish: '2026-04-10',
  }),
];

async function setupRoutes(page: import('@playwright/test').Page, tasks = FIXTURE_TASKS) {
  await page.addInitScript(() => {
    localStorage.removeItem('trueppm.gantt.unscheduledGutter.collapsed');
    localStorage.setItem(
      'trueppm-auth',
      JSON.stringify({
        state: { accessToken: 'e2e-token', refreshToken: 'e2e-refresh', isAuthenticated: true },
        version: 0,
      }),
    );
  });

  // 401-guard: 404 every unmocked /api/v1 endpoint (e.g. /auth/me/,
  // /projects/:id/ detail) rather than letting it hit the real backend and 401,
  // which triggers the refresh → expireSession → session-expired modal chain
  // that then intercepts pointer events (a pre-existing flake this spec's newer
  // interaction tests exposed). A 404 is tolerated by the queries; 401 is not.
  // Registered FIRST so every specific route below wins (last-registered wins).
  await setupCatchAll(page);
  await page.route('**/api/v1/projects/', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ count: 1, next: null, previous: null, results: FIXTURE_API_PROJECTS }),
    }),
  );
  // The project DETAIL read. Nothing above matches it -- Playwright's
  // `**/api/v1/projects/` glob matches the collection only -- so without this it
  // falls through to the catch-all's 404 and the route renders "This project
  // isn't available" instead of the schedule. That empty state has no treegrid,
  // so every interaction test in this file then fails on a missing chip or
  // dialog rather than on what it is asserting, intermittently, depending on
  // whether the 404 lands before or after the render seeded from the list cache
  // (#3054). Raising a timeout cannot help: once the page has swapped to the
  // empty state the chip never appears.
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
        task_count: FIXTURE_TASKS.length,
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
        total_tasks: FIXTURE_TASKS.length,
        complete_tasks: 0,
        next_milestone: null,
        team_utilization_pct: null,
        owner_name: null,
        start_date: '2026-04-01',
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
  await page.route('**/api/v1/tasks/**', (route) => {
    // A write answers with the one task, never with the list envelope.
    if (route.request().method() === 'PATCH') {
      const id = new URL(route.request().url()).pathname.split('/').filter(Boolean).at(-1);
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(tasks.find((t) => t.id === id) ?? tasks[0]),
      });
    }
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        count: tasks.length,
        next: null,
        previous: null,
        results: tasks,
      }),
    });
  });
  await page.route('**/api/v1/dependencies/**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ count: 0, next: null, previous: null, results: [] }),
    }),
  );
  // useCurrentUserRole reads /projects/:id/members/?self=true; return an editor
  // (Owner) so the "no committed start" chip popover shows its fix actions (#2313).
  await page.route('**/api/v1/projects/*/members/**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify([{ id: 'm-self', role: 400, role_label: 'Owner' }]),
    }),
  );
}

async function gotoSchedule(
  page: import('@playwright/test').Page,
  query = '',
  tasks = FIXTURE_TASKS,
) {
  await setupRoutes(page, tasks);
  // Gate on the project DETAIL read, not only on the treegrid, which renders
  // off the list-seeded cache first. A 404 there makes `ProjectShell` swap the
  // route for `ProjectNotFound` about a second later, and this file used to
  // fail 1-in-hundreds as a `waitForRequest` timeout or a `toBeFocused` on a
  // popover that was torn down mid-test. See the same gate in
  // wave3-unscheduled-gutter.spec.ts.
  const detail = page.waitForResponse(
    (r) =>
      r.request().method() === 'GET' &&
      new URL(r.url()).pathname === `/api/v1/projects/${FIXTURE_PROJECT_ID}/`,
    { timeout: 10_000 },
  );
  await page.goto(`/projects/${FIXTURE_PROJECT_ID}/schedule${query}`);
  expect(
    (await detail).status(),
    'project detail read must be mocked — a 404 swaps the Schedule for ProjectNotFound',
  ).toBe(200);
  await expect(page.getByRole('treegrid', { name: 'Item list' })).toBeVisible({ timeout: 10_000 });
}

test.describe('Unscheduled gutter — filter rules (#317)', () => {
  test('BACKLOG without planned_start appears in the gutter (#332)', async ({ page }) => {
    await gotoSchedule(page);
    const gutter = page.getByRole('region', { name: 'Unscheduled tasks' });
    await expect(gutter.getByText('Backlog Idea')).toBeVisible();
  });

  test('BACKLOG with a PM-committed planned_start is excluded from the gutter', async ({
    page,
  }) => {
    await gotoSchedule(page);
    const gutter = page.getByRole('region', { name: 'Unscheduled tasks' });
    await expect(gutter.getByText('Backlog Committed')).toHaveCount(0);
  });

  test('NOT_STARTED with no sprint and no dates appears in the gutter', async ({ page }) => {
    await gotoSchedule(page);
    const gutter = page.getByRole('region', { name: 'Unscheduled tasks' });
    await expect(gutter.getByText('Ready For Schedule')).toBeVisible();
  });

  test('NOT_STARTED with CPM-only start (no planned_start) still appears in the gutter', async ({
    page,
  }) => {
    // Regression guard for !203 review: previously the filter checked
    // `!t.start`, which excluded any task CPM had touched. Now it checks
    // `!t.plannedStart` — a card promoted from BACKLOG with no PM-committed
    // date must remain visible until the PM commits.
    await gotoSchedule(page);
    const gutter = page.getByRole('region', { name: 'Unscheduled tasks' });
    await expect(gutter.getByText('Promoted From Backlog')).toBeVisible();
  });

  test('NOT_STARTED assigned to a sprint is excluded from the gutter', async ({ page }) => {
    await gotoSchedule(page);
    const gutter = page.getByRole('region', { name: 'Unscheduled tasks' });
    await expect(gutter.getByText('Committed To Sprint')).toHaveCount(0);
  });

  test('gutter count reflects the eligible BACKLOG + NOT_STARTED set', async ({ page }) => {
    await gotoSchedule(page);
    // Eligible: t-backlog (BACKLOG, no planned_start), t-todo and t-cpm-only
    // (NOT_STARTED, no planned_start, no sprint). Excluded: t-scheduled,
    // t-backlog-committed (BACKLOG with planned_start), t-sprint, t-broken.
    await expect(page.getByText('(3)')).toBeVisible();
  });
});

test.describe('Unscheduled gutter — data integrity chip (#317)', () => {
  test('IN_PROGRESS task with no dates renders the missing-dates chip in the task list', async ({
    page,
  }) => {
    await gotoSchedule(page);
    // Chip lives on the task list row, not in the unscheduled gutter region.
    const chip = page
      .getByLabel('No committed start date — dates shown are auto-calculated, not committed.')
      .first();
    await expect(chip).toBeVisible();
  });

  test('IN_PROGRESS task with no dates is NOT in the unscheduled gutter', async ({ page }) => {
    await gotoSchedule(page);
    const gutter = page.getByRole('region', { name: 'Unscheduled tasks' });
    await expect(gutter.getByText('In Progress No Dates')).toHaveCount(0);
  });

  test('the flagged row keeps its name readable beside the badges (#5355)', async ({ page }) => {
    await gotoSchedule(page);
    const row = page.getByRole('row').filter({ hasText: 'In Progress No Dates' });
    // `toBeVisible` passes on a clipped element, so assert it is really on screen.
    await expect(row.getByTestId('missing-dates-chip')).toBeInViewport({ ratio: 0.9 });
    const box = await row.getByTestId('row-task-name').boundingBox();
    expect(box?.width).toBeGreaterThanOrEqual(90);
  });

  test('shell v2 keeps the flagged row name readable (#5355)', async ({ page }) => {
    // Depth 2 with a mode chip and two assignees, so something competes with the name.
    const phase = { is_summary: true, status: 'IN_PROGRESS', planned_start: '2026-04-05' };
    const dates = { early_start: '2026-04-05', early_finish: '2026-04-10' };
    await gotoSchedule(page, '?ff=shell_v2', [
      task({ ...phase, ...dates, id: 't-p1', wbs_path: '1', name: 'Phase' }),
      task({
        ...dates,
        id: 't-broken',
        wbs_path: '1.1',
        parent_id: 't-p1',
        name: 'In Progress No Dates',
        status: 'IN_PROGRESS',
        delivery_mode: 'scrum',
        sprint: 'sprint-uuid-1',
        assignments: [
          { resource_id: 'r1', resource_name: 'Ada Lovelace', units: '1.00' },
          { resource_id: 'r2', resource_name: 'Grace Hopper', units: '1.00' },
        ],
      }),
    ]);
    const name = page
      .getByRole('row')
      .filter({ hasText: 'In Progress No Dates' })
      .getByTestId('row-task-name');
    await expect(page.getByTestId('mode-chip').first()).toBeAttached();
    // In the viewport as well as wide: a clipped name keeps its full layout box.
    await expect(name).toBeInViewport({ ratio: 0.9 });
    await expect
      .poll(async () => (await name.boundingBox())?.width ?? 0)
      .toBeGreaterThanOrEqual(90);
  });

  test('a completed task is not flagged, on the row or in the drawer (#5355, #5356)', async ({
    page,
  }) => {
    await gotoSchedule(page);
    const row = page.getByRole('row').filter({ hasText: 'Finished Without Commit' });
    await expect(row).toBeVisible();
    await expect(row.getByTestId('missing-dates-chip')).toHaveCount(0);

    await row.getByRole('button', { name: 'Open Finished Without Commit' }).click();
    const drawer = page.getByRole('dialog').filter({ hasText: 'Finished Without Commit' });
    await expect(drawer.getByRole('group', { name: 'Schedule', exact: true })).toBeVisible();
    await expect(drawer.getByText('No committed start')).toHaveCount(0);
    await expect(drawer.getByText('Finished without a committed start.')).toBeVisible();
    await expect(drawer.getByRole('button', { name: /Set committed start/ })).toHaveCount(0);
    await expect(drawer.getByRole('button', { name: 'Move to To Do' })).toHaveCount(0);
  });

  test('scheduled task does not render the missing-dates chip', async ({ page }) => {
    await gotoSchedule(page);
    // Locate the row by its task name and assert the chip is absent within it.
    const scheduledRow = page.getByRole('row').filter({ hasText: 'Scheduled Item' });
    await expect(scheduledRow.getByTestId('missing-dates-chip')).toHaveCount(0);
  });
});

test.describe('No-committed-start chip — point-of-fix popover (#2313)', () => {
  test('chip opens a remediation popover and Set committed start PATCHes planned_start', async ({
    page,
  }) => {
    await gotoSchedule(page);
    const chip = page.getByTestId('missing-dates-chip').first();
    await expect(chip).toBeVisible();
    await chip.click();

    const dialog = page.getByRole('dialog', { name: 'No committed start' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('button', { name: /set committed start/i })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Move to To Do' })).toBeVisible();

    const [req] = await Promise.all([
      page.waitForRequest(
        (r) => r.method() === 'PATCH' && /\/api\/v1\/tasks\/t-broken\/?$/.test(r.url()),
      ),
      dialog.getByRole('button', { name: /set committed start/i }).click(),
    ]);
    expect(req.postDataJSON()).toHaveProperty('planned_start');
  });

  test('popover deep-links to the docs section explaining how dates work (#2484)', async ({
    page,
  }) => {
    await gotoSchedule(page);
    const chip = page.getByTestId('missing-dates-chip').first();
    await chip.click();

    const dialog = page.getByRole('dialog', { name: 'No committed start' });
    const help = dialog.getByRole('link', { name: /how dates work/i });
    await expect(help).toBeVisible();
    // Asserted, not clicked: the target is the published docs site, so a real
    // navigation would take the run off-origin (and off-network in CI).
    await expect(help).toHaveAttribute(
      'href',
      'https://docs.trueppm.com/features/schedule/dates/#committed-vs-computed-start-dates',
    );
    await expect(help).toHaveAttribute('target', '_blank');
    await expect(help).toHaveAttribute('rel', 'noopener noreferrer');

    // Reachable by keyboard: the popover seats focus on the panel, so the link
    // must be in its tab order rather than only pointer-reachable.
    await help.focus();
    await expect(help).toBeFocused();
  });

  test('Escape closes the popover and returns focus to the chip', async ({ page }) => {
    await gotoSchedule(page);
    const chip = page.getByTestId('missing-dates-chip').first();
    await chip.click();
    await expect(page.getByRole('dialog', { name: 'No committed start' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog', { name: 'No committed start' })).toBeHidden();
    await expect(chip).toBeFocused();
  });
});
