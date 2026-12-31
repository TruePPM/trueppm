/**
 * Commitment-change requests: My Work panel and sprint-band in-place decisions
 * (ADR-1485 D8, #5250).
 *
 * `GET /me/commitment-requests/` is served from a live array that the accept and
 * reject POSTs shrink, so the list the app refetches after a decision is the
 * drained one (a stateless list mock would re-serve the decided row).
 */
import { test, expect, type Page } from './fixtures/coverage';
import { setupApiMocks, setupAuth, setupCatchAll } from './fixtures';

const PROJECT_ID = 'e2e-creq-0000-0000-0000-000000005250';
const SPRINT_ID = 'sp-creq-active';
const BOARD_URL = `/projects/${PROJECT_ID}/board`;

const PROJECT_FIXTURE = {
  id: PROJECT_ID,
  name: 'Commitment E2E',
  description: '',
  start_date: '2026-01-01',
  calendar: 'default',
  agile_features: true,
  methodology: 'AGILE' as const,
};
const PROJECT_DETAIL = {
  ...PROJECT_FIXTURE,
  server_version: 1,
  calendar: null,
  estimation_mode: 'open',
};

function sprintFixture(slips: number) {
  return {
    id: SPRINT_ID,
    server_version: 1,
    short_id: 'C250',
    short_id_display: 'SP-C250',
    qualified_id: 'SP-C250',
    name: 'Iteration 9',
    goal: 'Hold the line',
    notes: '',
    start_date: '2026-04-01',
    finish_date: '2026-04-14',
    state: 'ACTIVE',
    target_milestone: null,
    target_milestone_detail: null,
    capacity_points: 40,
    committed_points: 30,
    committed_task_count: 6,
    pending_count: 0,
    pending_slip_count: slips,
    completed_points: 10,
    completed_task_count: 2,
    completion_ratio_points: 0.33,
    completion_ratio_tasks: 0.33,
    activated_at: '2026-04-01T00:00:00Z',
    closed_at: null,
    created_at: '2026-04-01T00:00:00Z',
    updated_at: '2026-04-04T12:00:00Z',
  };
}

function slipRow(id: string, taskName: string, ageDays: number) {
  return {
    id,
    kind: 'slip' as const,
    batch_id: null,
    task_id: `task-${id}`,
    task_name: taskName,
    requested_by: 7,
    requested_by_name: 'Dana',
    requested_at: '2026-04-05T09:00:00Z',
    age_seconds: ageDays * 86_400,
    proposed_start: '2026-04-13',
    proposed_finish: '2026-04-17',
    reason: '',
    project_id: PROJECT_ID,
    project_name: 'Commitment E2E',
    sprint_id: SPRINT_ID,
    sprint_name: 'Iteration 9',
    sprint_finish_date: '2026-04-14',
  };
}

type Row = ReturnType<typeof slipRow>;

function envelope(rows: Row[]) {
  const slips = rows.filter((r) => r.kind === 'slip').length;
  return {
    pending_count: rows.length,
    slip_count: slips,
    injection_count: rows.length - slips,
    oldest_requested_at: rows.length ? rows[0].requested_at : null,
    oldest_age_seconds: rows.length ? rows[0].age_seconds : null,
    requests: rows,
    truncated: false,
    as_of: '2026-04-09T09:00:00Z',
  };
}

const json = (body: unknown, status = 200) => ({
  status,
  contentType: 'application/json',
  body: JSON.stringify(body),
});

/** Live request list: decisions POSTed to scope-changes drain it. */
async function mockRequests(
  page: Page,
  initial: Row[],
  opts: { decideStatus?: number; decideBody?: unknown } = {},
) {
  const state = { rows: [...initial], decisions: [] as string[] };
  await page.route('**/api/v1/me/commitment-requests/**', (route) =>
    route.fulfill(json(envelope(state.rows))),
  );
  await page.route('**/api/v1/scope-changes/*/*/', async (route) => {
    const m = /scope-changes\/([^/]+)\/(accept|reject)\//.exec(route.request().url());
    if (!m) return route.fallback();
    state.decisions.push(`${m[2]}:${m[1]}`);
    if (opts.decideStatus && opts.decideStatus >= 400) {
      if (opts.decideStatus === 409) {
        // The server closes a stale slip row before refusing it.
        state.rows = state.rows.filter((r) => r.id !== m[1]);
      }
      return route.fulfill(json(opts.decideBody ?? { detail: 'boom' }, opts.decideStatus));
    }
    state.rows = state.rows.filter((r) => r.id !== m[1]);
    return route.fulfill(json({ id: m[1], status: m[2] === 'accept' ? 'accepted' : 'rejected' }));
  });
  return state;
}

async function setupBoard(page: Page, slips: number, role = 300) {
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, {
    projects: [PROJECT_FIXTURE],
    projectId: PROJECT_ID,
    tasks: [],
    members: [{ id: 'mem-1', role }],
  });
  await page.route(`**/api/v1/projects/${PROJECT_ID}/`, (route) =>
    route.fulfill(json(PROJECT_DETAIL)),
  );
  await page.route(`**/api/v1/projects/${PROJECT_ID}/members/**`, (route) =>
    route.fulfill(json([{ id: 'mem-1', role }])),
  );
  await page.route(`**/api/v1/projects/${PROJECT_ID}/sprints/**`, (route) =>
    route.fulfill(json({ count: 1, next: null, previous: null, results: [sprintFixture(slips)] })),
  );
  await page.route(/\/api\/v1\/sprints\/.*\/burndown\//, (route) =>
    route.fulfill(json({ sprint: sprintFixture(slips), snapshots: [] })),
  );
  await page.route(`**/api/v1/projects/${PROJECT_ID}/velocity/`, (route) =>
    route.fulfill(
      json({
        sprints: [],
        rolling_avg_points: null,
        rolling_stdev_points: null,
        forecast_range_low: null,
        forecast_range_high: null,
        rolling_avg_tasks: null,
        rolling_stdev_tasks: null,
        team_velocity_per_day: null,
      }),
    ),
  );
  await page.route('**/api/v1/me/active-sprints/', (route) => route.fulfill(json([])));
}

async function setupMyWork(page: Page) {
  await page.addInitScript(() => {
    localStorage.setItem(
      'trueppm-auth',
      JSON.stringify({
        state: { accessToken: 'e2e-token', refreshToken: 'e2e-refresh', isAuthenticated: true },
        version: 0,
      }),
    );
  });
  await setupCatchAll(page);
  await page.route('**/api/v1/auth/me/', (route) =>
    route.fulfill(
      json({
        id: 'e2e-user',
        username: 'priya',
        display_name: 'Priya',
        initials: 'P',
        email: 'priya@example.com',
        max_project_role: 300,
        workspace_role: null,
        can_access_admin_settings: false,
        default_landing: 'my_work',
        landing: { intent: 'my_work', path: '/me/work', resolved_by: 'preference' },
      }),
    ),
  );
  await page.route('**/api/v1/edition/', (route) => route.fulfill(json({ edition: 'community' })));
  await page.route('**/api/v1/projects/', (route) =>
    route.fulfill(json({ count: 1, next: null, previous: null, results: [PROJECT_DETAIL] })),
  );
  await page.route('**/api/v1/me/active-sprints/', (route) => route.fulfill(json([])));
  await page.route('**/api/v1/me/work/**', (route) =>
    route.fulfill(
      json({ results: [], next: null, previous: null, active_sprints: [], due_today_count: 0 }),
    ),
  );
}

test.describe('My Work: waiting on your decision (#5250)', () => {
  test('lists pending slips with the oldest age; Accept POSTs and the list drains', async ({
    page,
  }) => {
    await setupMyWork(page);
    const state = await mockRequests(page, [
      slipRow('r1', 'Wire payments', 5),
      slipRow('r2', 'Cut login', 2),
    ]);
    await page.goto('/me/work');

    const panel = page.getByRole('region', { name: 'Waiting on your decision' });
    await expect(panel).toBeVisible();
    await expect(panel.getByTestId('commitment-requests-count')).toHaveText('2');
    await expect(panel).toContainText('oldest waited 5 days');
    await expect(panel.getByText('Wire payments')).toBeVisible();

    await panel.getByRole('button', { name: 'Accept date change for Wire payments' }).click();
    await expect.poll(() => state.decisions).toEqual(['accept:r1']);
    await expect(panel.getByText('Wire payments')).toHaveCount(0);
    await expect(panel.getByTestId('commitment-requests-count')).toHaveText('1');

    await panel.getByRole('button', { name: 'Decline date change for Cut login' }).click();
    await expect.poll(() => state.decisions).toEqual(['accept:r1', 'reject:r2']);
    // Nothing waits any more: the panel is gone, not an empty box.
    await expect(panel).toHaveCount(0);
  });

  test('empty state: renders no panel when nothing waits on the caller', async ({ page }) => {
    await setupMyWork(page);
    await mockRequests(page, []);
    await page.goto('/me/work');
    await expect(
      page.getByRole('heading', { level: 1, name: /Good (morning|afternoon|evening)/ }),
    ).toBeVisible();
    await expect(page.getByRole('region', { name: 'Waiting on your decision' })).toHaveCount(0);
  });

  test('a stale slip (409) shows the server sentence and the list refreshes', async ({ page }) => {
    await setupMyWork(page);
    const detail = 'This date change no longer applies; the task moved since it was requested.';
    await mockRequests(page, [slipRow('r1', 'Wire payments', 3)], {
      decideStatus: 409,
      decideBody: { code: 'commitment_slip_stale', detail },
    });
    await page.goto('/me/work');
    const panel = page.getByRole('region', { name: 'Waiting on your decision' });
    await panel.getByRole('button', { name: 'Accept date change for Wire payments' }).click();
    await expect(page.getByText(detail)).toBeVisible();
    await expect(panel).toHaveCount(0);
  });

  test('a 500 on decide says so and keeps the row', async ({ page }) => {
    await setupMyWork(page);
    await mockRequests(page, [slipRow('r1', 'Wire payments', 3)], { decideStatus: 500 });
    await page.goto('/me/work');
    const panel = page.getByRole('region', { name: 'Waiting on your decision' });
    await panel.getByRole('button', { name: 'Decline date change for Wire payments' }).click();
    await expect(page.getByText("Couldn't record the decision. Try again.")).toBeVisible();
    await expect(panel.getByText('Wire payments')).toBeVisible();
  });

  test('a failed read shows a status line, not a crash', async ({ page }) => {
    await setupMyWork(page);
    await page.route('**/api/v1/me/commitment-requests/**', (route) =>
      route.fulfill(json({ detail: 'down' }, 500)),
    );
    await page.goto('/me/work');
    await expect(
      page.getByText("Couldn't load the commitment changes waiting on you."),
    ).toBeVisible();
  });

  test('offline: Accept and Decline are disabled with the reason, and nothing is queued', async ({
    page,
    context,
  }) => {
    await setupMyWork(page);
    const state = await mockRequests(page, [slipRow('r1', 'Wire payments', 3)]);
    await page.goto('/me/work');
    const panel = page.getByRole('region', { name: 'Waiting on your decision' });
    await expect(panel.getByText('Wire payments')).toBeVisible();

    await context.setOffline(true);
    await expect(panel.getByText(/Deciding needs a connection/)).toBeVisible();
    const accept = panel.getByRole('button', { name: 'Accept date change for Wire payments' });
    await expect(accept).toHaveAttribute('aria-disabled', 'true');
    await expect(
      panel.getByRole('button', { name: 'Decline date change for Wire payments' }),
    ).toHaveAttribute('aria-disabled', 'true');
    await accept.click({ force: true });
    expect(state.decisions).toEqual([]);
    await context.setOffline(false);
  });
});

// The shell v2 Board reports the sprint's waiting date changes on its sprint line, and the
// scope drawer it opens is where one is decided (#4758). The counts and rows come from the
// sprint's scope changes, not from the sprint row the previous layout's band read.
function slipChange(id: string, name: string, status: 'pending' | 'rejected') {
  return {
    id,
    item_name: name,
    story_points: null,
    added_by_name: 'Sam',
    added_at: '2026-04-08T09:00:00Z',
    goal_impact: false,
    status,
    kind: 'slip',
    proposed_start: '2026-04-06',
    proposed_finish: '2026-04-17',
    batch_id: null,
    task_id: `task-${id}`,
    sprint_finish_date: '2026-04-14',
    current_start: '2026-04-06',
    current_finish: '2026-04-10',
    reason: 'Crane is late',
    decided_by_name: null,
    decided_at: null,
    decision_reason: '',
  };
}

async function mockScopeChanges(page: Page, ids: string[]) {
  const names: Record<string, string> = { r1: 'Wire payments', r2: 'Cut login' };
  const state = { rejected: new Set<string>(), decisions: [] as string[] };
  await page.route(`**/api/v1/sprints/${SPRINT_ID}/scope-changes/`, (route) => {
    const pending = ids.filter((id) => !state.rejected.has(id)).length;
    return route.fulfill(
      json({
        summary: {
          points_added: 0,
          points_removed: 0,
          added_mid_sprint_count: 0,
          pending_slip_count: pending,
          total: ids.length,
        },
        events: ids.map((id) =>
          slipChange(id, names[id], state.rejected.has(id) ? 'rejected' : 'pending'),
        ),
      }),
    );
  });
  await page.route(/\/api\/v1\/scope-changes\/([^/]+)\/reject\/$/, (route) => {
    const id = /scope-changes\/([^/]+)\/reject/.exec(route.request().url())![1];
    state.rejected.add(id);
    state.decisions.push(`reject:${id}`);
    return route.fulfill(
      json({
        id,
        task: `task-${id}`,
        sprint: SPRINT_ID,
        item_name: names[id],
        status: 'rejected',
        goal_impact: false,
        added_at: '2026-04-08T09:00:00Z',
        kind: 'slip',
        proposed_start: '2026-04-06',
        proposed_finish: '2026-04-17',
        batch_id: null,
        reason: 'Crane is late',
        decision_reason: '',
        pending_count: 0,
      }),
    );
  });
  return state;
}

test.describe('Sprint line: pending date slips (#5250)', () => {
  test('the chip opens the drawer, Reject POSTs and the count drains', async ({ page }) => {
    await setupBoard(page, 1);
    const state = await mockScopeChanges(page, ['r1']);
    await page.goto(BOARD_URL);

    const chip = page.getByRole('button', { name: '1 date change waiting' });
    await chip.click();
    const drawer = page.getByRole('dialog', { name: 'Scope changes' });
    await drawer.getByRole('button', { name: 'Reject the date change for Wire payments' }).click();
    await expect.poll(() => state.decisions).toEqual(['reject:r1']);
    await expect(
      drawer.getByRole('button', { name: 'Reject the date change for Wire payments' }),
    ).toHaveCount(0);
    await expect(chip).toHaveCount(0);
  });

  test('a Member sees the count but no control to decide it', async ({ page }) => {
    await setupBoard(page, 2, 100);
    await mockScopeChanges(page, ['r1', 'r2']);
    await page.goto(BOARD_URL);

    await page.getByRole('button', { name: '2 date changes waiting' }).click();
    const drawer = page.getByRole('dialog', { name: 'Scope changes' });
    await expect(drawer.getByTestId('slip-row')).toHaveCount(2);
    await expect(drawer.getByRole('button', { name: /the date change for/ })).toHaveCount(0);
  });

  test('no slips: there is no chip', async ({ page }) => {
    await setupBoard(page, 0);
    await mockScopeChanges(page, []);
    await page.goto(BOARD_URL);
    await expect(page.getByText('Iteration 9').first()).toBeVisible();
    await expect(page.getByRole('button', { name: /date changes? waiting/ })).toHaveCount(0);
  });
});
