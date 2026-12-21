/**
 * Wave 10 — Sprints view backlog table E2E (issue #229).
 *
 * Verifies that the active sprint's tasks render below the cadence strip,
 * grouped by board status with CP flags and the open-in-board link wired.
 */
import { test, expect } from './fixtures/coverage';
import { measure } from './fixtures/tap-pad';
import { setupCatchAll } from './fixtures';

const PROJECT_ID = 'e2e-sprints-backlog-00000000-0000-0000-0000-000000000030';
const BASE_URL = `/projects/${PROJECT_ID}/sprints`;

const FIXTURE_PROJECTS = [
  {
    id: PROJECT_ID,
    name: 'Sprints Backlog Project',
    description: '',
    start_date: '2026-04-01',
    calendar: 'default',
    methodology: 'AGILE',
  },
];

const PROJECT_DETAIL = {
  id: PROJECT_ID,
  server_version: 1,
  name: 'Sprints Backlog Project',
  description: '',
  start_date: '2026-04-01',
  calendar: null,
  estimation_mode: 'open',
  agile_features: true,
  methodology: 'AGILE',
};

const ACTIVE_SPRINT = {
  id: 'sp-active',
  server_version: 1,
  short_id: 'C0FF',
  short_id_display: 'SP-C0FF',
  qualified_id: 'SP-C0FF',
  name: 'Telemetry & FAT prep',
  goal: 'Close out telemetry firmware sweep.',
  start_date: '2026-04-01',
  finish_date: '2026-04-14',
  state: 'ACTIVE',
  target_milestone: null,
  target_milestone_detail: null,
  committed_points: 40,
  committed_task_count: 18,
  completed_points: 14,
  completed_task_count: 6,
  completion_ratio_points: 0.35,
  completion_ratio_tasks: 0.33,
  activated_at: '2026-04-01T00:00:00Z',
  closed_at: null,
  created_at: '2026-04-01T00:00:00Z',
  updated_at: '2026-04-04T12:00:00Z',
};

// A PLANNED sprint with no active sibling, so SprintsView's default selection
// (active ?? planned ?? closed) lands on it and renders the planned unified
// surface — the only place the #1347 "Pull from backlog" handoff is offered.
const PLANNED_SPRINT = {
  id: 'sp-planned',
  server_version: 1,
  short_id: 'D00D',
  short_id_display: 'SP-D00D',
  qualified_id: 'SP-D00D',
  name: 'Next iteration planning',
  goal: '',
  start_date: '2026-04-15',
  finish_date: '2026-04-28',
  state: 'PLANNED',
  target_milestone: null,
  target_milestone_detail: null,
  capacity_points: null,
  committed_points: 0,
  committed_task_count: 0,
  completed_points: 0,
  completed_task_count: 0,
  completion_ratio_points: 0,
  completion_ratio_tasks: 0,
  activated_at: null,
  closed_at: null,
  created_at: '2026-04-10T00:00:00Z',
  updated_at: '2026-04-10T00:00:00Z',
};

const BACKLOG_TASKS = [
  {
    id: 'task-1',
    short_id: 'A1',
    name: 'Calibrate sensors',
    wbs_path: '1.1',
    status: 'IN_PROGRESS',
    story_points: 5,
    is_critical: true,
    assignments: [{ resource_id: 'r1', resource_name: 'Aisha Khan', units: '1.00' }],
  },
  {
    id: 'task-2',
    short_id: 'A2',
    name: 'Wire telemetry channel',
    wbs_path: '1.2',
    status: 'IN_PROGRESS',
    story_points: 8,
    is_critical: false,
    assignments: [{ resource_id: 'r2', resource_name: 'Ben Lee', units: '1.00' }],
  },
  {
    id: 'task-3',
    short_id: 'A3',
    name: 'Draft FAT report',
    wbs_path: '1.3',
    status: 'BACKLOG',
    story_points: 3,
    is_critical: false,
    assignments: [],
  },
  {
    id: 'task-4',
    short_id: 'A4',
    name: 'Power supply review',
    wbs_path: '1.4',
    status: 'COMPLETE',
    story_points: 2,
    is_critical: false,
    assignments: [{ resource_id: 'r1', resource_name: 'Aisha Khan', units: '0.50' }],
  },
];

// The full-Task project list (GET /tasks/?project=) that feeds useScheduleTasks.
// SprintsView resolves a clicked backlog row to one of these to open the shared
// TaskDetailDrawer, so every backlog id above must also appear here in full.
function fullTaskShape(t: { id: string; name: string; wbs_path: string; status: string }) {
  return {
    id: t.id,
    name: t.name,
    wbs_path: t.wbs_path,
    status: t.status,
    parent_id: null,
    notes: '',
    early_start: '2026-04-05',
    early_finish: '2026-04-10',
    planned_start: '2026-04-05',
    duration: 5,
    percent_complete: 0,
    is_critical: false,
    is_milestone: false,
    is_summary: false,
    total_float: null,
    predecessor_count: 0,
    is_blocked: false,
    linked_risks_count: 0,
    linked_risks_max_severity: null,
  };
}
const FULL_TASKS = BACKLOG_TASKS.map(fullTaskShape);

/**
 * Ambient reads the Sprints route makes beyond the sprint fixtures themselves
 * (#2396) — shell chrome, the task drawer, and the sibling sprint panels.
 *
 * Shared by both setups rather than copy-pasted: the bug this fixes was an
 * endpoint missing from ONE of them, and two hand-maintained lists drift apart
 * again the moment a panel starts reading something new.
 */
async function setupAmbientReads(page: import('@playwright/test').Page) {
  //
  // Before #2396 this spec registered no catch-all, so every request below
  // escaped to the preview server, came back 401, and tripped the
  // session-expired modal — which then covered the page and swallowed every
  // subsequent click. That is why the failures only appeared under parallel
  // load: an unmocked request is always wrong, but it only *loses the race*
  // when the machine is busy. Each is mocked with its real response shape
  // (per the CLAUDE.md rule) rather than left to the catch-all, whose 404
  // would put these panels in an error state the spec does not mean to assert.

  // `?self=true` is a SEPARATE route from the bare members list: a glob ending
  // in `/` does not match a query string, which is why the members mock above
  // did not cover it.
  await page.route(`**/api/v1/projects/${PROJECT_ID}/members/?*`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify([{ id: 'mem-1', role: 300, role_label: 'Scheduler' }]),
    }),
  );
  // Only *tripped* signals are returned; an empty list fades the badge row.
  await page.route(`**/api/v1/projects/${PROJECT_ID}/sprint-health/`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ signals: [] }),
    }),
  );
  await page.route(/\/api\/v1\/sprints\/[^/]+\/blocked\//, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ sprint_id: ACTIVE_SPRINT.id, count: 0, blocked: [] }),
    }),
  );
  // Discriminated union on `gated` — the ungated branch must carry `points`.
  await page.route(/\/api\/v1\/sprints\/[^/]+\/pulse-trend\//, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        gated: false,
        points: [],
        energy_declining: false,
        my_response: null,
      }),
    }),
  );
  await page.route(/\/api\/v1\/sprints\/[^/]+\/retro-board\//, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ columns: [], items: [] }),
    }),
  );
  // The hook maps 404 → null, which is the "no prior retro" state.
  await page.route(/\/api\/v1\/sprints\/[^/]+\/retrospective\/prior\//, (route) =>
    route.fulfill({
      status: 404,
      contentType: 'application/json',
      body: '{"detail":"Not found."}',
    }),
  );
  await page.route(/\/api\/v1\/sprints\/[^/]+\/daily-delta\//, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        blocker_summary: { impediment: 0, paused: 0 },
        burndown_delta: null,
        per_actor: [],
        actor_aggregate: { moved: 0, completed: 0, added: 0, blocked: 0 },
        sprint_load: {
          committed_points: null,
          current_points: null,
          delta_points: null,
          pct_loaded: null,
        },
      }),
    }),
  );
  await page.route('**/api/v1/me/timer/', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ active: false }),
    }),
  );
  await page.route('**/api/v1/me/work/**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        count: 0,
        next: null,
        previous: null,
        results: [],
        due_today_count: 0,
      }),
    }),
  );
  await page.route('**/api/v1/programs/', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ count: 0, next: null, previous: null, results: [] }),
    }),
  );
  await page.route('**/api/v1/me/pinned/', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) }),
  );
  // Recording a visit is fire-and-forget; the page does not read the result.
  await page.route(`**/api/v1/projects/${PROJECT_ID}/visit/`, (route) =>
    route.fulfill({ status: 204, body: '' }),
  );
  await page.route('**/api/v1/ws/ticket/', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ticket: 'e2e' }),
    }),
  );
  await page.route(/\/api\/v1\/projects\/[^/]+\/tasks\/[^/]+\/history\//, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ count: 0, next: null, previous: null, results: [] }),
    }),
  );
  await page.route(/\/api\/v1\/(task-resources|project-resources|dependencies)\//, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ count: 0, next: null, previous: null, results: [] }),
    }),
  );
  await page.route(/\/api\/v1\/projects\/[^/]+\/monte-carlo\/latest\//, (route) =>
    route.fulfill({
      status: 404,
      contentType: 'application/json',
      body: '{"detail":"Not found."}',
    }),
  );
  // 204 is the documented "not yet answered" sentinel the hook maps to null.
  await page.route(/\/api\/v1\/sprints\/[^/]+\/pulse\//, (route) =>
    route.fulfill({ status: 204, body: '' }),
  );
  // A bare array of live rounds, not a paginated envelope.
  await page.route(/\/api\/v1\/sprints\/[^/]+\/poker\//, (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) }),
  );
  await page.route('**/api/v1/me/notifications/**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ count: 0, results: [] }),
    }),
  );
}

async function setupCommon(page: import('@playwright/test').Page) {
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
  await page.route(`**/api/v1/projects/${PROJECT_ID}/`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(PROJECT_DETAIL),
    }),
  );
  await page.route(`**/api/v1/projects/${PROJECT_ID}/sprints/`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ count: 1, next: null, previous: null, results: [ACTIVE_SPRINT] }),
    }),
  );
  await page.route(`**/api/v1/sprints/${ACTIVE_SPRINT.id}/burndown/`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ sprint: ACTIVE_SPRINT, snapshots: [] }),
    }),
  );
  await page.route(`**/api/v1/sprints/${ACTIVE_SPRINT.id}/capacity/`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        members: [],
        totals: {
          committed_hours: 0,
          available_hours: 0,
          ratio: 0,
          buffer_hours: 0,
          label: 'on_track',
          pto_days: 0,
        },
        working_days: 0,
        hours_per_day: 8,
      }),
    }),
  );
  await page.route(`**/api/v1/projects/${PROJECT_ID}/velocity/`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        sprints: [],
        rolling_avg_points: null,
        rolling_stdev_points: null,
        forecast_range_low: null,
        forecast_range_high: null,
        rolling_avg_tasks: null,
        rolling_stdev_tasks: null,
      }),
    }),
  );
  // Register the catch-all FIRST; Playwright's last-registered-wins semantics
  // means the specific matches below take precedence.
  await page.route(/\/api\/v1\/tasks\//, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ count: 0, next: null, previous: null, results: [] }),
    }),
  );
  // Full project task list (project=, no sprint=) → the useScheduleTasks source
  // the detail drawer reads. useScheduleTasks always appends page_size (and, for
  // >1 page, page) to this request, so match on the absence of sprint= rather
  // than anchoring the end of the query string right after project=<id>.
  await page.route(/\/api\/v1\/tasks\/\?(?!.*sprint=).*project=/, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        count: FULL_TASKS.length,
        next: null,
        previous: null,
        results: FULL_TASKS,
      }),
    }),
  );
  // Specific match — sprint-filtered task list returns the populated backlog.
  await page.route(/\/api\/v1\/tasks\/.*sprint=sp-active/, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        count: BACKLOG_TASKS.length,
        next: null,
        previous: null,
        results: BACKLOG_TASKS,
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
  await page.route('**/api/v1/edition/', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ edition: 'community' }),
    }),
  );
  await page.route('**/api/v1/auth/me/', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        id: 'e2e-user',
        username: 'e2e',
        display_name: 'E2E',
        initials: 'E',
        email: 'e2e@example.com',
      }),
    }),
  );
  await page.route(`**/api/v1/projects/${PROJECT_ID}/members/`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify([{ id: 'mem-1', role: 300 }]),
    }),
  );
  await page.route(/\/api\/v1\/sprints\/.*\/retro\//, (route) =>
    route.fulfill({ status: 404, contentType: 'application/json', body: '{"detail":"None"}' }),
  );
  await page.route('**/api/v1/me/active-sprints/', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) }),
  );
  await setupAmbientReads(page);
}

/**
 * The catch-all is registered here, not inside the setup helpers, so it is the
 * FIRST route in every test (#2396).
 *
 * Playwright runs the LAST-registered matching handler first. A catch-all is a
 * fall-through guard and must therefore sit at the BOTTOM of the priority
 * stack — registering it inside a setup helper that a test calls after its own
 * routes would make it outrank the very mock the test depends on.
 */
test.beforeEach(async ({ page }) => {
  await setupCatchAll(page);
});

test.describe('Wave 10 — Sprints backlog table', () => {
  test('renders grouped tasks with CP flags and open-in-board link', async ({ page }) => {
    await setupCommon(page);
    await page.goto(BASE_URL);

    const backlog = page.getByRole('region', { name: /Sprint Backlog/i });
    await expect(backlog).toBeVisible();
    await expect(backlog.getByText('Calibrate sensors')).toBeVisible();
    await expect(backlog.getByText('Wire telemetry channel')).toBeVisible();
    await expect(backlog.getByText('Draft FAT report')).toBeVisible();
    await expect(backlog.getByText('Power supply review')).toBeVisible();

    // CP flag visible only on the critical task
    const cpFlags = backlog.getByLabel(/Critical path task/i);
    await expect(cpFlags).toHaveCount(1);

    // Open-in-board link
    const link = backlog.getByRole('link', { name: /Open in board/i });
    await expect(link).toHaveAttribute('href', `/projects/${PROJECT_ID}/board?sprint=sp-active`);

    // The "Pull from backlog" story picker (#2670, formerly the #1347 link) is a
    // PLANNED-surface affordance — it must not appear on the active sprint's
    // backlog (the picker only targets a planned sprint).
    await expect(backlog.getByRole('button', { name: /Pull from backlog/i })).toHaveCount(0);
  });

  test('a reader outside the capacity audience sees the team-private note, not names (#2854)', async ({
    page,
  }) => {
    await setupCommon(page);
    // Registered after setupCommon, so it outranks the shared capacity mock.
    await page.route(`**/api/v1/sprints/${ACTIVE_SPRINT.id}/capacity/`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          members: [],
          capacity_suppressed: true,
          totals: {
            committed_hours: 64,
            available_hours: 80,
            ratio: 0.8,
            buffer_hours: 16,
            label: 'on_track',
            pto_days: 0,
          },
          working_days: 10,
          hours_per_day: 8,
        }),
      }),
    );
    await page.goto(BASE_URL);

    const list = page.getByRole('list', { name: 'Per-person capacity' });
    await expect(list).toBeVisible();
    await expect(list).toContainText('Per-person capacity is team-private.');
    await expect(list.getByText(/No assignments yet/)).toHaveCount(0);
  });

  test('clicking a backlog task name opens the task detail drawer', async ({ page }) => {
    await setupCommon(page);
    await page.goto(BASE_URL);

    const backlog = page.getByRole('region', { name: /Sprint Backlog/i });
    await expect(backlog.getByText('Calibrate sensors')).toBeVisible();

    // The task name is an accessible "Open …" button, not static text.
    const openBtn = backlog.getByRole('button', { name: /Open Calibrate sensors/i });
    await expect(openBtn).toBeVisible();
    await openBtn.click();

    // The shared TaskDetailDrawer (role="dialog", aria-label = WBS — name) opens
    // with the clicked task, so the row is now editable.
    const drawer = page.getByRole('dialog', { name: /Calibrate sensors/i });
    await expect(drawer).toBeVisible();
  });

  test('backlog table scrolls within its wrapper, not the page, at 375px (#1803)', async ({
    page,
  }) => {
    await setupCommon(page);
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto(BASE_URL);

    const backlog = page.getByRole('region', { name: /Sprint Backlog/i });
    await expect(backlog.getByText('Calibrate sensors')).toBeVisible();

    // overflow-x-auto + min-w-max keeps the columns aligned and scrolls the table
    // inside its own wrapper on a phone instead of cramming/clipping — the page
    // itself must not gain a horizontal scrollbar.
    const metrics = await backlog
      .getByRole('table')
      .first()
      .evaluate((tbl) => {
        const wrap = tbl.parentElement as HTMLElement;
        return {
          wrapClient: wrap.clientWidth,
          wrapScroll: wrap.scrollWidth,
          pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        };
      });
    expect(metrics.pageOverflow).toBeLessThanOrEqual(1);
    expect(metrics.wrapScroll).toBeGreaterThanOrEqual(metrics.wrapClient);
  });

  test('the trailing remove-x touch overhang adds no phantom scroll width at 375px (#3519)', async ({
    page,
  }) => {
    await setupCommon(page);
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto(BASE_URL);

    const backlog = page.getByRole('region', { name: /Sprint Backlog/i });
    await expect(backlog.getByText('Calibrate sensors')).toBeVisible();
    // Guard against a vacuous pass: the Remove column must actually be rendered.
    await expect(backlog.getByRole('columnheader', { name: 'Remove' }).first()).toBeVisible();

    // A ::before overhang is invisible to boundingBox() but counts toward the scroll
    // container's scrollWidth. The wrapper may only scroll as far as the table itself is
    // wide. Also measured with the 14px right padding removed to show the guard bites.
    const m = await backlog
      .getByRole('table')
      .first()
      .evaluate((tbl) => {
        const wrap = tbl.parentElement as HTMLElement;
        const phantom = () => wrap.scrollWidth - Math.ceil(tbl.getBoundingClientRect().width);
        const withFix = phantom();
        const cells = Array.from(tbl.querySelectorAll<HTMLElement>('td.max-md\\:pr-\\[14px\\]'));
        cells.forEach((c) => c.classList.remove('max-md:pr-[14px]'));
        const withoutFix = phantom();
        return { withFix, withoutFix, cells: cells.length };
      });
    console.log(`[3519] phantom scrollWidth: with fix ${m.withFix}px, without ${m.withoutFix}px`);
    expect(m.cells).toBeGreaterThan(0);
    expect(m.withFix).toBeLessThanOrEqual(0);
    // Negative control: removing the padding must reintroduce the phantom width, else the
    // guard above proves nothing.
    expect(m.withoutFix).toBeGreaterThan(0);
  });

  test('every remove-from-sprint control measures a 44px target at 375px (#4966)', async ({
    page,
  }) => {
    await setupCommon(page);
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto(BASE_URL);

    const backlog = page.getByRole('region', { name: /Sprint Backlog/i });
    await expect(backlog.getByText('Calibrate sensors')).toBeVisible();
    const removes = backlog.getByRole('button', { name: /^Remove .+ from sprint$/ });
    // Every row, the last included: nothing below it bounds the pad the same way.
    const all = await removes.all();
    expect(all.length).toBeGreaterThan(1);
    for (const remove of all) {
      // `elementFromPoint` is null off screen, so centre the control first.
      await remove.evaluate((el) => el.scrollIntoView({ block: 'center', inline: 'center' }));
      const m = await measure(remove);
      const name = (await remove.getAttribute('aria-label')) ?? '';
      // 1px tolerance: a pad centred on a half pixel resolves 43 or 44.
      expect(m.width, `${name} ${JSON.stringify(m)}`).toBeGreaterThanOrEqual(43);
      expect(m.height, `${name} ${JSON.stringify(m)}`).toBeGreaterThanOrEqual(43);
    }
  });

  test('group toggle hides rows and re-shows on second click', async ({ page }) => {
    await setupCommon(page);
    await page.goto(BASE_URL);

    const backlog = page.getByRole('region', { name: /Sprint Backlog/i });
    await expect(backlog.getByText('Calibrate sensors')).toBeVisible();

    const toggle = backlog.getByRole('button', { name: /In Progress/i });
    await toggle.click();
    await expect(backlog.getByText('Calibrate sensors')).not.toBeVisible();
    await toggle.click();
    await expect(backlog.getByText('Calibrate sensors')).toBeVisible();
  });
});

// The planned-surface variant of setupCommon: one PLANNED sprint (no active),
// an empty committed backlog so the empty-state CTA shows, and the extra
// endpoints the planned unified surface reads (capacity, incoming carryover,
// retro carryover). Both carryover hooks resolve to "nothing to roll forward",
// so their components render null and only the backlog table + capacity remain.
async function setupPlanned(page: import('@playwright/test').Page) {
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
  await page.route(`**/api/v1/projects/${PROJECT_ID}/`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(PROJECT_DETAIL),
    }),
  );
  await page.route(`**/api/v1/projects/${PROJECT_ID}/sprints/`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ count: 1, next: null, previous: null, results: [PLANNED_SPRINT] }),
    }),
  );
  // Catch-all FIRST (last-registered-wins): every /tasks/ read — the full project
  // list and the planned sprint's (empty) committed backlog — returns an empty page.
  await page.route(/\/api\/v1\/tasks\//, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ count: 0, next: null, previous: null, results: [] }),
    }),
  );
  await page.route(`**/api/v1/sprints/${PLANNED_SPRINT.id}/capacity/`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        members: [],
        totals: {
          committed_hours: 0,
          available_hours: 0,
          ratio: 0,
          buffer_hours: 0,
          label: 'on_track',
          pto_days: 0,
        },
        working_days: 0,
        hours_per_day: 8,
      }),
    }),
  );
  // No prior sprint → the incoming-carryover preview has nothing to show (404,
  // mirroring the retro pattern); IncomingCarryoverCard renders null.
  await page.route(/\/api\/v1\/sprints\/.*\/incoming_carryover\//, (route) =>
    route.fulfill({ status: 404, contentType: 'application/json', body: '{"detail":"None"}' }),
  );
  // CarryoverLane reads the project's retro carryover pool — an object endpoint,
  // so it must be mocked explicitly (the /tasks/ catch-all does not cover it);
  // an empty pool makes the lane render null.
  await page.route(`**/api/v1/projects/${PROJECT_ID}/retrospective/carryover/`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ items: [] }),
    }),
  );
  // The story picker (#2670) reads the grooming view when opened — an object
  // endpoint the /tasks/ catch-all does not cover. Empty here; the picker's own
  // interaction is covered end-to-end in sprint-story-picker.spec.ts.
  await page.route(`**/api/v1/projects/${PROJECT_ID}/product-backlog/`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        epics: [],
        ungrouped: [],
        health: {
          dor_pct: 0,
          ready_count: 0,
          ready_points: 0,
          capacity_points: null,
          unestimated: 0,
          ac_met: 0,
          ac_total: 0,
          story_count: 0,
        },
        scoring: { model: 'none' },
      }),
    }),
  );
  await page.route(`**/api/v1/projects/${PROJECT_ID}/velocity/`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        sprints: [],
        rolling_avg_points: null,
        rolling_stdev_points: null,
        forecast_range_low: null,
        forecast_range_high: null,
        rolling_avg_tasks: null,
        rolling_stdev_tasks: null,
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
  await page.route('**/api/v1/edition/', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ edition: 'community' }),
    }),
  );
  await page.route('**/api/v1/auth/me/', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        id: 'e2e-user',
        username: 'e2e',
        display_name: 'E2E',
        initials: 'E',
        email: 'e2e@example.com',
      }),
    }),
  );
  await page.route(`**/api/v1/projects/${PROJECT_ID}/members/`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify([{ id: 'mem-1', role: 300 }]),
    }),
  );
  await page.route(/\/api\/v1\/sprints\/.*\/retro\//, (route) =>
    route.fulfill({ status: 404, contentType: 'application/json', body: '{"detail":"None"}' }),
  );
  await page.route('**/api/v1/me/active-sprints/', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) }),
  );
  await setupAmbientReads(page);
}

test.describe('Wave 10 — Planned sprint backlog handoff (#2670, formerly #1347)', () => {
  test('offers a "Pull from backlog" button that opens the in-place story picker', async ({
    page,
  }) => {
    await setupPlanned(page);
    await page.goto(BASE_URL);

    const backlog = page.getByRole('region', { name: /Sprint Backlog/i });
    await expect(backlog).toBeVisible();

    // Positive counterpart to the active-sprint negative assertion: on the planned
    // surface the header handoff is present. It is a BUTTON now (#2670) — the
    // #1347 link it replaces navigated away and lost all sprint context. The
    // header copy carries the trailing arrow; the empty-state's own button
    // (below) does not, so an exact match distinguishes the two.
    const pullButton = backlog.getByRole('button', { name: 'Pull from backlog →', exact: true });
    await expect(pullButton).toHaveCount(1);

    // With no committed tasks the empty-state CTA also opens the picker, alongside
    // the "+ Add task" affordance — not a Link to a separate page.
    const emptyStateButton = backlog.getByRole('button', {
      name: 'Pull from backlog',
      exact: true,
    });
    await expect(emptyStateButton).toBeVisible();

    // Opens the picker in place — no navigation away from the Sprints page. The
    // picker's own interaction (DoR badges, multi-select, commit) is covered end
    // to end in sprint-story-picker.spec.ts.
    await pullButton.click();
    await expect(page.getByRole('dialog', { name: /Pull stories into/i })).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/projects/${PROJECT_ID}/sprints`));
  });

  // #5402: the pull answers like a task update (ADR-0101) — a 400 guardrail_blocked
  // for an Owner BLOCK, a 200 with `warnings` for a WARN rule. Both used to vanish
  // into the generic error path / be dropped.
  async function mockRetroCarryover(
    page: import('@playwright/test').Page,
    pullResponse: { status: number; body: unknown },
  ) {
    await page.route(`**/api/v1/projects/${PROJECT_ID}/retrospective/carryover/`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          items: [
            {
              action_item_id: 'ai-1',
              text: 'Write the runbook',
              from_retro_id: 'r-1',
              from_sprint_id: 'sp-prev',
              from_sprint_short_id: 'S0',
              promoted_task_id: 't-1',
              promoted_task_status: 'NOT_STARTED',
              promoted_task_short_id: 'RB-01',
              age_days: 3,
              assignee_id: null,
              assignee_username: null,
              story_points: 2,
            },
          ],
        }),
      }),
    );
    await page.route('**/retrospective/action-items/ai-1/pull-to-sprint/', (route) =>
      route.fulfill({
        status: pullResponse.status,
        contentType: 'application/json',
        body: JSON.stringify(pullResponse.body),
      }),
    );
  }

  test('a pull blocked by an Owner guardrail shows the rule message (#5402)', async ({ page }) => {
    await setupPlanned(page);
    await mockRetroCarryover(page, {
      status: 400,
      body: {
        code: 'guardrail_blocked',
        rule: 'task_outside_sprint_window',
        detail: 'This task falls outside the sprint window.',
        suggested_action: 'remove_from_sprint',
      },
    });
    await page.goto(BASE_URL);
    await page.getByRole('button', { name: /^Pull to / }).click();
    await expect(page.getByText('This task falls outside the sprint window.')).toBeVisible();
  });

  test('a pull that trips a WARN guardrail shows the warning (#5402)', async ({ page }) => {
    await setupPlanned(page);
    await mockRetroCarryover(page, {
      status: 200,
      body: {
        task: { id: 't-1', short_id: 'RB-01', name: 'Write the runbook', status: 'NOT_STARTED' },
        warnings: [
          { rule: 'task_outside_sprint_window', detail: 'Task dates fall outside this sprint.' },
        ],
      },
    });
    await page.goto(BASE_URL);
    await page.getByRole('button', { name: /^Pull to / }).click();
    await expect(page.getByText('Task dates fall outside this sprint.')).toBeVisible();
  });
});
