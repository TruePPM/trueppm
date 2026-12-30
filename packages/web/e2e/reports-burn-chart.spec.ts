import { test, expect } from './fixtures/coverage';
import { openMoreViews, openView } from './fixtures/shell2';
import { pinShellV1 } from './fixtures/shell-pin';
import { setupCatchAll } from './fixtures/api-mocks';

/**
 * Issue #53 — Burn Charts, Reports tab (ADR-0062).
 *
 * Golden path: navigate to Reports tab → BurnChart renders with controls.
 * Variant switching: clicking Burn up radio switches the active variant.
 * Empty state: when the API returns an empty series the empty-state renders.
 * Error state: when the API returns 500 the error banner + retry button appear.
 * Sprint context: SprintsView renders BurnChart with "Sprint Burndown" heading.
 *
 * All API calls are intercepted via page.route() — no backend required.
 */

const PROJECT_ID = 'e2e-reports-00000000-0000-0000-0000-000000000053';

const FIXTURE_PROJECT = {
  id: PROJECT_ID,
  name: 'Burn Chart E2E Project',
  description: '',
  start_date: '2026-04-01',
  calendar: 'default',
  estimation_mode: 'open',
  methodology: 'HYBRID',
  // The project's own date: the burn window is bounded on it, not on the browser's.
  server_date: '2026-04-15',
};

const BURN_SERIES = [
  { date: '2026-04-01', actual: 40, ideal: 40, scope: 40 },
  { date: '2026-04-07', actual: 20, ideal: 20, scope: 40 },
  { date: '2026-04-14', actual: 0,  ideal: 0,  scope: 40 },
];

const BURN_RESPONSE = {
  chart_type: 'burndown',
  metric: 'tasks',
  since: '2026-04-01',
  until: '2026-04-14',
  series: BURN_SERIES,
  // Provenance (ADR-1314): the server sends `as_of` and `definitions` on every burn
  // response, and `clamped` (#4964) too. The burn endpoint's response is a
  // PolymorphicProxySerializer discriminated union (#3679): the schema guard's oneOf
  // matcher picks a branch by zero violations, so the mock must carry what the
  // variant requires.
  clamped: false,
  as_of: '2026-04-14T12:00:00Z',
  definitions: {
    burn_series: 'Per day, the remaining or completed quantity, replayed from task history.',
  },
};

// ---------------------------------------------------------------------------
// Shared setup
// ---------------------------------------------------------------------------

type Page = import('@playwright/test').Page;

const SPRINT = {
  id: 'sp-reports-1',
  server_version: 1,
  name: 'Iteration 9',
  goal: '',
  start_date: '2026-04-01',
  finish_date: '2026-04-14',
  state: 'ACTIVE',
};

/** The project-scoped chart (the sprint-scoped one is headed "… Burndown"). */
const projectChart = (page: Page) => page.getByRole('region', { name: 'Burn Chart' });

async function setup(
  page: Page,
  burnStatus = 200,
  burnBody: unknown = BURN_RESPONSE,
  sprints: unknown[] = [SPRINT],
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

  const pj = (results: unknown[]) =>
    JSON.stringify({ count: results.length, next: null, previous: null, results });

  // Catch-all 401-guard FIRST (last-registered-wins): the project shell + ⌘K
  // palette read endpoints this spec does not mock (notifications, ws ticket,
  // calendars, …) which would otherwise fall through to the preview proxy and
  // fail there; the 404 also avoids the 401 → session-expired modal (issue 1572 /
  // #1190 class).
  await setupCatchAll(page);
  await page.route('**/api/v1/projects/', (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: pj([FIXTURE_PROJECT]) }),
  );
  await page.route(`**/api/v1/projects/${PROJECT_ID}/`, (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(FIXTURE_PROJECT) }),
  );
  await page.route(`**/api/v1/projects/${PROJECT_ID}/overview/`, (r) =>
    r.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({
        schedule_health: 'on_track', spi: null, tasks_late_count: 0,
        critical_task_count: 0, total_tasks: 5, complete_tasks: 3,
        next_milestone: null, team_utilization_pct: null, owner_name: null,
        start_date: '2026-04-01',
      }),
    }),
  );
  await page.route(`**/api/v1/projects/${PROJECT_ID}/attention/`, (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ items: [] }) }),
  );
  await page.route(`**/api/v1/projects/${PROJECT_ID}/my-tasks/`, (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ tasks: [] }) }),
  );
  await page.route('**/api/v1/projects/*/presence/', (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) }),
  );
  await page.route('**/api/v1/projects/*/status-summary/', (r) =>
    r.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({
        task_count: 5, health_band: 'on_track', monte_carlo_p80: null,
        at_risk_count: 0, critical_count: 0, at_risk_tasks: [], critical_tasks: [],
        last_saved: null, recalculated_at: null,
      }),
    }),
  );
  await page.route('**/api/v1/tasks/**', (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: pj([]) }),
  );
  await page.route('**/api/v1/dependencies/**', (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: pj([]) }),
  );
  await page.route('**/api/v1/monte-carlo/**', (r) =>
    r.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ runs: 0, p50: null, p80: null, p95: null, buckets: [] }),
    }),
  );
  await page.route('**/api/v1/projects/*/resource-allocation/**', (r) =>
    r.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ project_id: PROJECT_ID, window_start: '2026-04-01', window_end: '2026-06-01', resources: [] }),
    }),
  );
  await page.route('**/api/v1/projects/*/board-config/', (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ columns: [] }) }),
  );
  await page.route(`**/api/v1/projects/${PROJECT_ID}/members/**`, (r) =>
    r.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify([{ id: 'mem-1', role: 400 }]),
    }),
  );
  await page.route('**/api/v1/projects/*/risks/', (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: pj([]) }),
  );
  // The project burn chart only renders once the project has a sprint (#3611).
  await page.route(`**/api/v1/projects/${PROJECT_ID}/sprints/**`, (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: pj(sprints) }),
  );
  // Object-shaped endpoint: the list-shaped catch-all would crash the sprint chart.
  await page.route(/\/api\/v1\/sprints\/.*\/burndown\//, (r) =>
    r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ sprint: SPRINT, snapshots: [] }),
    }),
  );
  await page.route(`**/api/v1/projects/${PROJECT_ID}/burn/**`, (r) =>
    r.fulfill({
      status: burnStatus,
      contentType: 'application/json',
      body: burnStatus === 200 ? JSON.stringify(burnBody) : JSON.stringify({ detail: 'error' }),
    }),
  );
}

// ---------------------------------------------------------------------------
// Golden path — Reports tab
// ---------------------------------------------------------------------------

test.describe('Reports tab — golden path', () => {
  test.beforeEach(async ({ page }) => {
    await setup(page);
    await page.goto(`/projects/${PROJECT_ID}/reports`);
    await expect(page.getByRole('heading', { name: /burn chart/i })).toBeVisible({ timeout: 10_000 });
  });

  test('renders the Reports heading', async ({ page }) => {
    await expect(page.getByRole('heading', { name: 'Reports' })).toBeVisible();
  });

  test('renders the variant segmented control', async ({ page }) => {
    await expect(projectChart(page).getByRole('group', { name: /chart variant/i })).toBeVisible();
    await expect(projectChart(page).getByRole('radio', { name: /burn down/i })).toBeVisible();
    await expect(projectChart(page).getByRole('radio', { name: /burn up/i })).toBeVisible();
    await expect(projectChart(page).getByRole('radio', { name: /combined/i })).toBeVisible();
  });

  test('burn down is active by default', async ({ page }) => {
    await expect(projectChart(page).getByRole('radio', { name: /burn down/i })).toHaveAttribute('aria-checked', 'true');
  });

  test('date range pickers are present', async ({ page }) => {
    await expect(projectChart(page).getByLabel('From date')).toBeVisible();
    await expect(projectChart(page).getByLabel('To date')).toBeVisible();
  });

  test('metric selector is present', async ({ page }) => {
    await expect(projectChart(page).getByLabel('Metric')).toBeVisible();
  });

  test('export button is present', async ({ page }) => {
    await expect(projectChart(page).getByRole('button', { name: /export chart/i })).toBeVisible();
  });

  test('Reports is marked current in the header More menu', async ({ page }) => {
    const menu = await openMoreViews(page);
    await expect(menu.getByRole('menuitem', { name: 'Reports' })).toHaveAttribute(
      'aria-current',
      'page',
    );
  });
});

// ---------------------------------------------------------------------------
// Variant switching
// ---------------------------------------------------------------------------

test.describe('Reports tab — variant switching', () => {
  test.beforeEach(async ({ page }) => {
    await setup(page);
    await page.goto(`/projects/${PROJECT_ID}/reports`);
    await expect(page.getByRole('heading', { name: /burn chart/i })).toBeVisible({ timeout: 10_000 });
  });

  test('clicking Burn up marks it as checked and renders both lines (#1279)', async ({ page }) => {
    await projectChart(page).getByRole('radio', { name: /burn up/i }).click();
    await expect(projectChart(page).getByRole('radio', { name: /burn up/i })).toHaveAttribute('aria-checked', 'true');
    await expect(projectChart(page).getByRole('radio', { name: /burn down/i })).toHaveAttribute('aria-checked', 'false');
    // Burnup shows the completed line and the total-scope line — surfaced by their
    // legend entries (the burndown's "Ideal" entry is gone).
    await expect(projectChart(page).getByText('Completed', { exact: true })).toBeVisible();
    await expect(projectChart(page).getByText('Total scope', { exact: true })).toBeVisible();
  });

  test('clicking Combined marks it as checked', async ({ page }) => {
    await projectChart(page).getByRole('radio', { name: /combined/i }).click();
    await expect(projectChart(page).getByRole('radio', { name: /combined/i })).toHaveAttribute('aria-checked', 'true');
  });
});

// ---------------------------------------------------------------------------
// Export menu — click/keyboard driven open/close (issue 1607)
// ---------------------------------------------------------------------------

test.describe('Reports tab — export menu', () => {
  test.beforeEach(async ({ page }) => {
    await setup(page);
    await page.goto(`/projects/${PROJECT_ID}/reports`);
    await expect(page.getByRole('heading', { name: /burn chart/i })).toBeVisible({ timeout: 10_000 });
  });

  test('clicking the trigger opens the menu and reveals PNG/PDF items', async ({ page }) => {
    const trigger = projectChart(page).getByRole('button', { name: /export chart/i });
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
    // Menu items are CSS-hidden until opened.
    await expect(projectChart(page).getByRole('menuitem', { name: /download png/i })).toBeHidden();
    await trigger.click();
    await expect(trigger).toHaveAttribute('aria-expanded', 'true');
    await expect(projectChart(page).getByRole('menuitem', { name: /download png/i })).toBeVisible();
    await expect(projectChart(page).getByRole('menuitem', { name: /download pdf/i })).toBeVisible();
  });

  test('picking Download PNG closes the menu', async ({ page }) => {
    const trigger = projectChart(page).getByRole('button', { name: /export chart/i });
    await trigger.click();
    await projectChart(page).getByRole('menuitem', { name: /download png/i }).click();
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
    // Move the pointer off the group so the group-hover enhancement does not
    // keep the (state-closed) menu visible while asserting it is hidden.
    await page.mouse.move(0, 0);
    await expect(projectChart(page).getByRole('menuitem', { name: /download png/i })).toBeHidden();
  });

  test('Escape closes an open menu', async ({ page }) => {
    const trigger = projectChart(page).getByRole('button', { name: /export chart/i });
    await trigger.click();
    await expect(projectChart(page).getByRole('menuitem', { name: /download png/i })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await page.mouse.move(0, 0);
    await expect(projectChart(page).getByRole('menuitem', { name: /download png/i })).toBeHidden();
  });

  test('clicking outside closes an open menu', async ({ page }) => {
    const trigger = projectChart(page).getByRole('button', { name: /export chart/i });
    await trigger.click();
    await expect(projectChart(page).getByRole('menuitem', { name: /download png/i })).toBeVisible();
    await page.getByRole('heading', { name: 'Reports' }).click();
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await expect(projectChart(page).getByRole('menuitem', { name: /download png/i })).toBeHidden();
  });
});

// ---------------------------------------------------------------------------
// Sprint-scoped burndown — the full analytical home the Board demotes to (#1983)
// ---------------------------------------------------------------------------

test.describe('Reports tab — sprint-scoped burndown (#1983)', () => {
  const SPRINT = {
    id: 'sp-reports-1',
    server_version: 1,
    name: 'Iteration 9',
    goal: '',
    start_date: '2026-04-01',
    finish_date: '2026-04-14',
    state: 'ACTIVE',
  };

  test('renders a sprint selector and the sprint burndown above the project chart', async ({
    page,
  }) => {
    await setup(page);
    // A sprint must exist for the sprint-scoped section to render (last-wins).
    await page.route(`**/api/v1/projects/${PROJECT_ID}/sprints/**`, (r) =>
      r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ count: 1, next: null, previous: null, results: [SPRINT] }),
      }),
    );
    await page.route(/\/api\/v1\/sprints\/.*\/burndown\//, (r) =>
      r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ sprint: SPRINT, snapshots: [] }),
      }),
    );
    await page.goto(`/projects/${PROJECT_ID}/reports`);
    // The selector defaults to the active sprint.
    const selector = page.getByLabel(/to chart/i);
    await expect(selector).toBeVisible({ timeout: 10_000 });
    await expect(selector).toHaveValue(SPRINT.id);
    // Both charts render: the sprint-scoped "… Burndown" and the project "Burn Chart".
    await expect(page.getByRole('heading', { name: /burndown/i })).toBeVisible();
    await expect(page.getByRole('heading', { name: /burn chart/i })).toBeVisible();
  });
});

test.describe('Reports tab — sprint read cache (#3568)', () => {
  // refetchOnWindowFocus is globally off, so a focus event cannot tell a cached read
  // from an uncached one. What staleTime actually buys is the remount: the global
  // default (60 s) would refetch a sprint list re-read after two minutes, the 5 min
  // window must not.
  test('re-opening Reports after two minutes re-requests neither the sprint list nor the burndown', async ({
    page,
  }) => {
    let sprintListHits = 0;
    let burndownHits = 0;
    await page.clock.install();
    await setup(page);
    // Registered after setup() so these last-wins routes count the requests.
    await page.route(`**/api/v1/projects/${PROJECT_ID}/sprints/**`, (r) => {
      // Schedule reads `?state=` slices under its own cache key (#480); only the
      // unfiltered list is the one Reports reads.
      if (!new URL(r.request().url()).searchParams.has('state')) sprintListHits += 1;
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ count: 1, next: null, previous: null, results: [SPRINT] }) });
    });
    await page.route(/\/api\/v1\/sprints\/.*\/burndown\//, (r) => {
      burndownHits += 1;
      return r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ sprint: SPRINT, snapshots: [] }),
      });
    });
    await page.goto(`/projects/${PROJECT_ID}/reports`);
    await expect(page.getByLabel(/to chart/i)).toHaveValue(SPRINT.id, { timeout: 10_000 });
    await expect.poll(() => burndownHits).toBeGreaterThan(0);
    const sprintBefore = sprintListHits;
    const burndownBefore = burndownHits;

    await openView(page, 'Schedule');
    await expect(page.getByLabel(/to chart/i)).toBeHidden();
    await page.clock.fastForward('02:00');
    await openView(page, 'Reports');
    await expect(page.getByLabel(/to chart/i)).toHaveValue(SPRINT.id, { timeout: 10_000 });
    await page.waitForLoadState('networkidle');
    expect(sprintListHits).toBe(sprintBefore);
    expect(burndownHits).toBe(burndownBefore);
  });
});

test.describe('Reports tab — sprint cache stays live on pushed events (#3568)', () => {
  const NEXT_SPRINT = { ...SPRINT, id: 'sp-reports-2', name: 'Iteration 10', state: 'PLANNED' };

  async function setupLive(page: Page) {
    const hits = { list: 0 };
    // Stateful list: the refetch echoes the write, so the assertion cannot pass
    // on a stale-cache render (the stateless-mock trap in CLAUDE.md).
    let sprints: unknown[] = [SPRINT];
    const sockets: import('@playwright/test').WebSocketRoute[] = [];
    await setup(page);
    await page.route('**/api/v1/ws/ticket/', (r) =>
      r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ticket: 'e2e-ticket', expires_in: 30 }),
      }),
    );
    await page.routeWebSocket('**/ws/v1/projects/**', (ws) => {
      sockets.push(ws);
    });
    await page.route(`**/api/v1/projects/${PROJECT_ID}/sprints/**`, (r) => {
      hits.list += 1;
      return r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ count: sprints.length, next: null, previous: null, results: sprints }),
      });
    });
    await page.goto(`/projects/${PROJECT_ID}/reports`);
    await expect(page.getByLabel(/to chart/i)).toHaveValue(SPRINT.id, { timeout: 10_000 });
    await expect.poll(() => sockets.length, { timeout: 10_000 }).toBeGreaterThan(0);
    return {
      hits,
      setSprints: (next: unknown[]) => {
        sprints = next;
      },
      push: (event_type: string, payload: object = {}) => {
        for (const ws of sockets) ws.send(JSON.stringify({ event_type, payload, seq: null }));
      },
    };
  }

  test('a pushed sprint_created updates the Reports sprint selector without a reload', async ({
    page,
  }) => {
    const live = await setupLive(page);
    const selector = page.getByLabel(/to chart/i);
    await expect(selector.locator('option')).toHaveCount(1);
    live.setSprints([SPRINT, NEXT_SPRINT]);
    live.push('sprint_created');
    await expect(selector.locator('option')).toHaveCount(2, { timeout: 10_000 });
  });

  test('a pushed sprint_closed flips the active sprint label without a reload', async ({
    page,
  }) => {
    const live = await setupLive(page);
    const selector = page.getByLabel(/to chart/i);
    await expect(selector.locator('option', { hasText: '(active)' })).toHaveCount(1);
    live.setSprints([{ ...SPRINT, state: 'COMPLETED' }]);
    live.push('sprint_closed');
    await expect(selector.locator('option', { hasText: '(active)' })).toHaveCount(0, {
      timeout: 10_000,
    });
  });

  test('a task move refetches the cached sprint list so WIP/completed aggregates stay live', async ({
    page,
  }) => {
    const live = await setupLive(page);
    const before = live.hits.list;
    live.push('task_updated', { id: 't1', actor_id: 'someone-else', version: 3 });
    await expect.poll(() => live.hits.list, { timeout: 10_000 }).toBeGreaterThan(before);
  });
});

// ---------------------------------------------------------------------------
// Error state
// ---------------------------------------------------------------------------

test.describe('Reports tab — error state', () => {
  test('renders error banner with Retry button when API returns 500', async ({ page }) => {
    await setup(page, 500);
    await page.goto(`/projects/${PROJECT_ID}/reports`);
    // Scoped to `ChartError`'s own block (the message's parent), not the page: a
    // page-wide Retry locator is satisfied by any other component's error-state
    // Retry, so it would keep passing even if the chart stopped offering one (the
    // #3401 class). The block carries no role or testid, so the message node's
    // parent is the handle; asserting it first keeps the scoping non-vacuous.
    const errorState = page.getByText(/couldn't load chart data/i).locator('..');
    await expect(errorState).toBeVisible({ timeout: 10_000 });
    await expect(errorState.getByRole('button', { name: /^Retry$/i })).toBeVisible();
  });
});

// ---------------------------------------------------------------------------
// Empty state
// ---------------------------------------------------------------------------

test.describe('Reports tab — empty state', () => {
  test('renders empty-state when API returns empty series', async ({ page }) => {
    await setup(page, 200, { ...BURN_RESPONSE, series: [] });
    await page.goto(`/projects/${PROJECT_ID}/reports`);
    await expect(page.getByText(/no tasks to chart yet/i)).toBeVisible({ timeout: 10_000 });
  });
});

// ---------------------------------------------------------------------------
// No sprints — nothing to burn against (#3611)
// ---------------------------------------------------------------------------

test.describe('Reports tab — project with no sprints', () => {
  test('hides the burn chart and explains why', async ({ page }) => {
    await setup(page, 200, BURN_RESPONSE, []);
    // The drift card reads the baselines list (paginated).
    await page.route(`**/api/v1/projects/${PROJECT_ID}/baselines/`, (r) =>
      r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ count: 0, next: null, previous: null, results: [] }),
      }),
    );
    await page.goto(`/projects/${PROJECT_ID}/reports`);
    await expect(page.getByText('No sprints yet')).toBeVisible({ timeout: 10_000 });
    await expect(page.getByRole('heading', { name: /burn chart/i })).toHaveCount(0);
    await expect(page.getByRole('group', { name: /chart variant/i })).toHaveCount(0);
    await expect(page.getByRole('region', { name: 'Baseline drift' })).toContainText(
      'No active baseline',
    );
  });
});

// ---------------------------------------------------------------------------
// Out-of-bounds date window — the server's explanation, not a futile Retry (#3580)
// ---------------------------------------------------------------------------

test.describe('Reports tab — refused date window', () => {
  test('shows the server detail and no Retry for a 400', async ({ page }) => {
    await setup(page);
    await page.route(`**/api/v1/projects/${PROJECT_ID}/burn/**`, (r) =>
      r.fulfill({
        status: 400,
        contentType: 'application/json',
        body: JSON.stringify({ detail: 'The date window may span at most 366 days.' }),
      }),
    );
    await page.goto(`/projects/${PROJECT_ID}/reports`);
    const chart = projectChart(page);
    await expect(chart.getByRole('alert')).toContainText('at most 366 days', { timeout: 10_000 });
    await expect(chart.getByRole('button', { name: /^Retry$/ })).toHaveCount(0);
  });

  test('the pickers carry the server window limits and are seeded from the echoed window', async ({
    page,
  }) => {
    await setup(page);
    await page.goto(`/projects/${PROJECT_ID}/reports`);
    const chart = projectChart(page);
    await expect(chart.getByLabel('From date')).toHaveValue('2026-04-01', { timeout: 10_000 });
    await expect(chart.getByLabel('To date')).toHaveValue('2026-04-14');
    await expect(chart.getByLabel('To date')).toHaveAttribute('max', '2026-05-16');
    await expect(chart.getByLabel('From date')).toHaveAttribute('min', '2025-04-13');
  });
});

test.describe('Compact burn chart - clean console (#3620)', () => {
  // The compact chart mounts only in the previous layout's Board sprint header (shell
  // v2's sprint line draws no chart); it shares BurnChart with Reports. Recharts warns through console.warn when a ResponsiveContainer
  // renders at its default -1x-1 size.
  test('mounts without a Recharts zero-size warning', async ({ page }) => {
    const sizeWarnings: string[] = [];
    page.on('console', (msg) => {
      if (msg.text().includes('should be greater than 0')) sizeWarnings.push(msg.text());
    });
    await pinShellV1(page);
    await setup(page);
    await page.goto(`/projects/${PROJECT_ID}/board`);
    // The chart mounts only once the sprint header strip is expanded.
    await page.getByRole('button', { expanded: false, name: /Iteration 9 · / }).click();
    const compact = page.getByLabel('Sprint burndown', { exact: true });
    // Gate on the drawn SVG, so the assertion cannot pass before the chart mounts.
    await expect(compact.locator('svg.recharts-surface')).toBeVisible({ timeout: 10_000 });
    expect(sizeWarnings).toEqual([]);
  });
});
