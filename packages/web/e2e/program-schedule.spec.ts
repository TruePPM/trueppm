import { test, expect } from './fixtures/coverage';
import { setupApiMocks, setupCatchAll } from './fixtures/api-mocks';
import { holdRoute } from './fixtures/cold-load';

/**
 * Program schedule view E2E (#1118, ADR-0120 §D6 / ADR-0182).
 *
 * The view renders the merged program-true cross-project schedule in the canvas
 * Gantt engine. Canvas pixels aren't assertable, so these specs verify the page
 * chrome that frames it: the header + project count, the legend that lets a
 * first-time viewer read cross-project edges and the critical path, and the
 * empty state when no member project has a computed schedule yet.
 */

const ME_ID = 'user-alice';
const PROGRAM_ID = 'e2e-program-00000000-0000-0000-0000-000000001118';

const FIXTURE_ME = {
  id: ME_ID,
  username: 'alice',
  display_name: 'Alice',
  initials: 'AL',
  email: 'alice@example.com',
};

const FIXTURE_PROGRAM = {
  id: PROGRAM_ID,
  server_version: 1,
  name: 'Helios Program',
  description: '',
  code: '',
  methodology: 'HYBRID',
  health: 'AUTO',
  visibility: 'WORKSPACE',
  lead: null,
  lead_detail: null,
  created_by: ME_ID,
  created_at: '2026-05-18T00:00:00Z',
  updated_at: '2026-05-18T00:00:00Z',
  my_role: 400,
  my_role_label: 'Program Admin',
  project_count: 2,
  member_count: 1,
};

const FIXTURE_SCHEDULE = {
  program_id: PROGRAM_ID,
  start_date: '2026-03-02',
  finish_date: '2026-05-01',
  projects: [
    { id: 'proj-a', name: 'Helios Platform', accessible: true, duration: 10 },
    { id: 'proj-b', name: 'Helios Mobile', accessible: true, duration: 1 },
  ],
  tasks: [
    {
      id: 't-a1',
      name: 'Design API',
      hex_id: 'A-1',
      project_id: 'proj-a',
      is_milestone: false,
      is_external: false,
      wbs_path: '1.1',
      early_start: '2026-03-02',
      early_finish: '2026-03-13',
      late_start: '2026-03-02',
      late_finish: '2026-03-13',
      total_float_days: 0,
      is_critical: true,
      duration: 10,
    },
    {
      id: 't-b1',
      name: 'Integrate API',
      hex_id: 'B-1',
      project_id: 'proj-b',
      is_milestone: true,
      is_external: false,
      wbs_path: '1.1',
      early_start: '2026-03-16',
      early_finish: '2026-03-16',
      late_start: '2026-03-16',
      late_finish: '2026-03-16',
      total_float_days: 0,
      is_critical: true,
      duration: 1,
    },
  ],
  links: [
    {
      predecessor_id: 't-a1',
      successor_id: 't-b1',
      dep_type: 'FS',
      lag_days: 0,
      is_cross_project: true,
    },
  ],
  critical_path: ['t-a1', 't-b1'],
  cross_project_edge_count: 1,
};

type Page = import('@playwright/test').Page;
type Locator = import('@playwright/test').Locator;

/**
 * The middle of a bar on the chart, read from its overlay option: where the canvas
 * draws it depends on the height of the header above the chart.
 */
async function barCenter(bar: Locator): Promise<{ x: number; y: number }> {
  const box = await bar.boundingBox();
  if (!box) throw new Error('the bar has no box');
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

async function setup(page: Page, scheduleResponse: { status: number; body: unknown }) {
  await page.addInitScript(() => {
    localStorage.setItem(
      'trueppm-auth',
      JSON.stringify({
        state: { accessToken: 'e2e-token', refreshToken: 'e2e-refresh', isAuthenticated: true },
        version: 0,
      }),
    );
  });

  const pj = (data: unknown) => JSON.stringify(data);

  // Catch-all 401-guard: every unmocked request returns an empty LIST shape.
  // Object endpoints this page reads (program detail, schedule) are mocked
  // explicitly below so the catch-all never serves them a malformed object.
  // Shared 404 catch-all (issue 1513): unmocked endpoints 404 loudly instead of
  // being masked by a permissive 200-list body (the #1190 flake class).
  await setupCatchAll(page);
  await page.route('**/api/v1/auth/me/', (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: pj(FIXTURE_ME) }),
  );
  await page.route('**/api/v1/edition/', (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: pj({ edition: 'community' }) }),
  );
  await page.route('**/api/v1/programs/', (r) =>
    r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: pj({ results: [FIXTURE_PROGRAM], count: 1, next: null, previous: null }),
    }),
  );
  await page.route(`**/api/v1/programs/${PROGRAM_ID}/`, (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: pj(FIXTURE_PROGRAM) }),
  );
  await page.route(`**/api/v1/programs/${PROGRAM_ID}/schedule/`, (r) =>
    r.fulfill({
      status: scheduleResponse.status,
      contentType: 'application/json',
      body: pj(scheduleResponse.body),
    }),
  );
  // Proposed cross-project links, read once per accessible lane; none by default.
  await page.route('**/api/v1/dependencies/?*', (r) =>
    r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: pj({ count: 0, next: null, previous: null, results: [] }),
    }),
  );
  // Live-sync mints a ws ticket per member project; satisfy it so no 401 fires.
  await page.route('**/api/v1/ws/ticket/', (r) =>
    r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: pj({ ticket: 't', expires_in: 30 }),
    }),
  );
}

test.describe('Program schedule view', () => {
  test('golden path: header, project count, and legend render', async ({ page }) => {
    await setup(page, { status: 200, body: FIXTURE_SCHEDULE });
    await page.goto(`/programs/${PROGRAM_ID}/schedule`);

    // Page-rendered gate: the heading appears only after the schedule resolves.
    await expect(page.getByRole('heading', { name: 'Program Schedule' })).toBeVisible();
    await expect(page.getByText(/Cross-project critical path across 2 projects/)).toBeVisible();

    // The legend lets a first-time viewer read the chart.
    const legend = page.getByRole('list', { name: 'Schedule legend' });
    await expect(legend.getByText('Critical path')).toBeVisible();
    await expect(legend.getByText('Cross-project link')).toBeVisible();
    await expect(legend.getByText('Milestone')).toBeVisible();
  });

  test('throttled state: a 429 shows a retryable message, and Retry loads the chart (#2839)', async ({
    page,
  }) => {
    // Each read runs a merged CPM pass on the server, so it carries a per-account
    // rate limit. The first load here is throttled; the retry is served.
    await setup(page, { status: 200, body: FIXTURE_SCHEDULE });
    let calls = 0;
    await page.route(`**/api/v1/programs/${PROGRAM_ID}/schedule/`, async (r) => {
      calls += 1;
      await r.fulfill(
        calls === 1
          ? {
              status: 429,
              contentType: 'application/json',
              headers: { 'Retry-After': '1' },
              body: JSON.stringify({
                detail: 'Request was throttled. Expected available in 1 second.',
              }),
            }
          : {
              status: 200,
              contentType: 'application/json',
              body: JSON.stringify(FIXTURE_SCHEDULE),
            },
      );
    });
    await page.goto(`/programs/${PROGRAM_ID}/schedule`);

    await expect(page.getByRole('alert')).toContainText(/refreshed too often/i);
    // The alert <p> and its Retry button are siblings in one wrapper div, so scope to the
    // alert's parent rather than to the alert itself.
    await page
      .getByRole('alert')
      .locator('xpath=..')
      .getByRole('button', { name: 'Retry' })
      .click();
    await expect(page.getByText(/Cross-project critical path across 2 projects/)).toBeVisible();
    await expect(page.getByText(/refreshed too often/i)).toHaveCount(0);
  });

  test('a throttled live refetch keeps the chart and says updates are paused (#2839)', async ({
    page,
  }) => {
    await setup(page, { status: 200, body: FIXTURE_SCHEDULE });
    let calls = 0;
    await page.route(`**/api/v1/programs/${PROGRAM_ID}/schedule/`, async (r) => {
      calls += 1;
      await r.fulfill(
        calls === 1
          ? { status: 200, contentType: 'application/json', body: JSON.stringify(FIXTURE_SCHEDULE) }
          : {
              status: 429,
              contentType: 'application/json',
              headers: { 'Retry-After': '30' },
              body: JSON.stringify({
                detail: 'Request was throttled. Expected available in 30 seconds.',
              }),
            },
      );
    });
    const sockets: import('@playwright/test').WebSocketRoute[] = [];
    await page.routeWebSocket('**/ws/v1/projects/**', (ws) => {
      sockets.push(ws);
    });
    await page.goto(`/programs/${PROGRAM_ID}/schedule`);

    const summary = page.getByText(/Cross-project critical path across 2 projects/);
    await expect(summary).toBeVisible();
    // One socket per member project.
    await expect.poll(() => sockets.length).toBe(2);

    // A schedule-affecting event on BOTH member projects in the same window: the
    // page's shared debounce sends one refetch, and the server throttles it.
    for (const ws of sockets) ws.send(JSON.stringify({ event_type: 'task_updated' }));

    await expect(
      page.getByRole('status').filter({ hasText: /Live updates are paused/ }),
    ).toBeVisible();
    await expect(summary).toBeVisible();
    await expect(page.getByTestId('program-schedule-canvas-scroll')).toBeVisible();
    await expect(page.getByText(/refreshed too often/i)).toHaveCount(0);
    expect(calls).toBe(2);
  });

  test('empty state: no member project has a computed schedule yet', async ({ page }) => {
    // The endpoint returns 200 with an empty payload (lanes present, no scheduled
    // tasks) — not an error code — when nothing has been computed yet.
    await setup(page, {
      status: 200,
      body: {
        program_id: PROGRAM_ID,
        start_date: null,
        finish_date: null,
        projects: [
          { id: 'proj-a', name: 'Helios Platform', accessible: true, duration: 0 },
          { id: 'proj-b', name: 'Helios Mobile', accessible: true, duration: 0 },
        ],
        tasks: [],
        links: [],
        critical_path: [],
        cross_project_edge_count: 0,
      },
    });
    await page.goto(`/programs/${PROGRAM_ID}/schedule`);

    await expect(page.getByRole('heading', { name: 'No program schedule yet' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Go to Projects' })).toBeVisible();
  });

  test('invalid-input state: a bad task in one project names it instead of 500ing the view (#1981)', async ({
    page,
  }) => {
    // One member project holds a task the CPM engine rejects. The endpoint returns
    // a structured 422 (not a 500), so the page names the offending project and
    // routes there — no dead retry loop.
    await setup(page, {
      status: 422,
      body: {
        code: 'program_schedule_invalid_input',
        detail: 'A task in “Migration Tooling” has data the schedule engine cannot compute.',
        reason:
          "Task 'd33fddc2' three-point estimates must satisfy optimistic <= most_likely <= pessimistic (got 1 <= 5 <= 0 days).",
        project: { id: 'proj-mig', name: 'Migration Tooling' },
        task: { id: 't-bad', name: 'Something' },
      },
    });
    await page.goto(`/programs/${PROGRAM_ID}/schedule`);

    await expect(
      page.getByRole('heading', { name: "A project's task data can't be scheduled" }),
    ).toBeVisible();
    await expect(page.getByText(/A task in “Migration Tooling”/)).toBeVisible();
    await expect(
      page.getByRole('button', { name: /Open Migration Tooling schedule/i }),
    ).toBeVisible();
    // Not a retryable failure — the generic Retry button must be absent.
    // Scoped to the invalid-input empty state itself: a page-wide locator counts
    // any other component's error-state Retry, so an unrelated query failure
    // would fail a claim about this panel (the #3401 defect class).
    const invalidInputPanel = page
      .getByTestId('empty-state')
      .filter({ hasText: "A project's task data can't be scheduled" });
    await expect(invalidInputPanel).toBeVisible();
    await expect(invalidInputPanel.getByRole('button', { name: 'Retry' })).toHaveCount(0);
  });
});

/**
 * The drill-down from a bar on the merged schedule into its own project, and back.
 * Bars are canvas pixels, so the spec double-clicks the first task bar where
 * its overlay option says it is drawn. A bar opens on double-click only.
 */
test.describe('Program schedule drill-down', () => {
  test('a task bar lands on that task in its project, and Back returns', async ({ page }) => {
    await setup(page, { status: 200, body: FIXTURE_SCHEDULE });
    await setupApiMocks(page, {
      projectId: 'proj-a',
      projects: [
        {
          id: 'proj-a',
          name: 'Helios Platform',
          description: '',
          start_date: '2026-03-02',
          calendar: 'default',
        },
      ],
      tasks: [
        {
          id: 't-a1',
          wbs_path: '1',
          name: 'Design API',
          early_start: '2026-03-02',
          early_finish: '2026-03-13',
          duration: 10,
          percent_complete: 0,
          status: 'NOT_STARTED',
          is_critical: true,
          is_milestone: false,
          is_summary: false,
          parent_id: null,
        },
      ],
    });
    const programUrl = `/programs/${PROGRAM_ID}/schedule`;
    await page.goto(programUrl);
    await expect(page.getByText(/Cross-project critical path/)).toBeVisible();

    const bar = page.getByRole('option', { name: /^Design API, / });
    await expect(async () => {
      const { x, y } = await barCenter(bar);
      await page.mouse.dblclick(x, y);
      await expect(page).toHaveURL(/\/projects\/proj-a\/schedule\?task=t-a1/, { timeout: 1000 });
    }).toPass({ timeout: 15_000 });

    // Landed in context: the task's own project, with its drawer open.
    await expect(page.getByRole('dialog').getByText('Design API').first()).toBeVisible();

    await page.goBack();
    await expect(page).toHaveURL(new RegExp(`${programUrl}$`));
    await expect(page.getByRole('heading', { name: 'Program Schedule' })).toBeVisible();
  });
});

test.describe('Program schedule bars are read-only (#5496)', () => {
  test('a click selects a bar and a drag selects nothing', async ({ page }) => {
    await setup(page, { status: 200, body: FIXTURE_SCHEDULE });
    await page.goto(`/programs/${PROGRAM_ID}/schedule`);
    await expect(page.getByText(/Cross-project critical path/)).toBeVisible();
    const selected = page.locator('[role="option"][aria-selected="true"]');

    const bar = page.getByRole('option', { name: /^Design API, / });
    const from = await barCenter(bar);
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(from.x + 100, from.y, { steps: 6 });
    await page.mouse.up();
    await expect(selected).toHaveCount(0);

    await expect(async () => {
      const { x, y } = await barCenter(bar);
      await page.mouse.click(x, y);
      await expect(selected).toHaveCount(1, { timeout: 1000 });
    }).toPass({ timeout: 15_000 });
  });
});

test.describe('A project the viewer cannot open (#5529)', () => {
  test('its lane says so, and opens by neither double-click nor Enter', async ({ page }) => {
    await setup(page, {
      status: 200,
      body: {
        ...FIXTURE_SCHEDULE,
        projects: FIXTURE_SCHEDULE.projects.map((p) =>
          p.id === 'proj-a' ? { ...p, accessible: false } : p,
        ),
      },
    });
    const programUrl = `/programs/${PROGRAM_ID}/schedule`;
    await page.goto(programUrl);
    const lane = page.getByRole('option', {
      name: /^Helios Platform, .*, a project you cannot open$/,
    });
    await expect(lane).toBeAttached();
    await expect(async () => {
      const { x, y } = await barCenter(lane);
      await page.mouse.click(x, y);
      await expect(lane).toHaveAttribute('aria-selected', 'true', { timeout: 1000 });
    }).toPass({ timeout: 15_000 });
    const center = await barCenter(lane);
    await page.mouse.dblclick(center.x, center.y);
    await lane.focus();
    await page.keyboard.press('Enter');
    // The other lane opens, so the keys did reach the chart.
    await expect(page).toHaveURL(new RegExp(`${programUrl}$`));
    await page.getByRole('option', { name: /^Helios Mobile, .*, summary$/ }).focus();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/projects\/proj-b\/schedule$/);
  });
});

/**
 * The same drill-down from the keyboard, in a plan too tall and too wide for the
 * viewport, so landing on the task and coming back to the same place both show.
 */
const LONG_COUNT = 60;
const LONG_TARGET = 45;
const longIso = (day: number) =>
  new Date(Date.UTC(2026, 2, 2) + day * 86_400_000).toISOString().slice(0, 10);
const LONG_TASKS = Array.from({ length: LONG_COUNT }, (_, i) => ({
  id: `long-${i}`,
  name: `Work item ${i}`,
  start: longIso(i * 7),
  finish: longIso(i * 7 + 4),
}));
const LONG_SCHEDULE = {
  ...FIXTURE_SCHEDULE,
  projects: [{ id: 'proj-a', name: 'Helios Platform', accessible: true, duration: 300 }],
  tasks: LONG_TASKS.map((t, i) => ({
    ...FIXTURE_SCHEDULE.tasks[0],
    id: t.id,
    name: t.name,
    hex_id: `A-${i}`,
    wbs_path: `1.${i + 1}`,
    early_start: t.start,
    early_finish: t.finish,
    late_start: t.start,
    late_finish: t.finish,
    duration: 5,
  })),
  links: [],
  critical_path: [],
  cross_project_edge_count: 0,
};

async function setupLongProgram(page: Page) {
  await setup(page, { status: 200, body: LONG_SCHEDULE });
  await setupApiMocks(page, {
    projectId: 'proj-a',
    projects: [
      {
        id: 'proj-a',
        name: 'Helios Platform',
        description: '',
        start_date: '2026-03-02',
        calendar: 'default',
      },
    ],
    tasks: LONG_TASKS.map((t, i) => ({
      id: t.id,
      wbs_path: String(i + 1),
      name: t.name,
      early_start: t.start,
      early_finish: t.finish,
      duration: 5,
      percent_complete: 0,
      status: 'NOT_STARTED',
      is_critical: false,
      is_milestone: false,
      is_summary: false,
      parent_id: null,
    })),
  });
  await page.goto(`/programs/${PROGRAM_ID}/schedule`);
  await expect(page.getByText(/Cross-project critical path/)).toBeVisible();
}

/**
 * The linked row is on screen, and the chart is scrolled down with the list: a list that
 * moved alone leaves the row beside another task's bar.
 */
async function expectLandedOnTarget(page: Page) {
  const row = page.getByRole('row', { name: new RegExp(`Work item ${LONG_TARGET}\\b`) }).first();
  await expect(row).toBeInViewport();
  await expect(async () => {
    const list = await row.evaluate((el) => {
      let node = el.parentElement;
      while (node && getComputedStyle(node).overflowY !== 'auto') node = node.parentElement;
      return node?.scrollTop;
    });
    const chart = await page.getByTestId('schedule-canvas-scroll').evaluate((el) => el.scrollTop);
    expect(chart).toBeGreaterThan(0);
    expect(chart).toBe(list);
  }).toPass({ timeout: 5000 });
  await expect(row).toBeInViewport();
}

test.describe('Program schedule from the keyboard (#5529)', () => {
  test('Tab reaches the bars, arrows move, Enter opens, Back returns to the bar', async ({
    page,
  }) => {
    await setupLongProgram(page);
    const bar = (name: RegExp) => page.getByRole('option', { name });

    await page.getByRole('button', { name: /fit/i }).focus();
    await page.keyboard.press('Tab');
    await expect(bar(/^Helios Platform, /)).toBeFocused();
    // Wait for each step: presses sent faster than a frame outrun the row window, which
    // follows the chart's scroll event, and the ones sent before the row mounts are lost.
    for (let i = 0; i <= LONG_TARGET; i += 1) {
      await page.keyboard.press('ArrowDown');
      await expect(bar(new RegExp(`^Work item ${i}, `))).toBeFocused();
    }
    const target = bar(new RegExp(`^Work item ${LONG_TARGET}, `));
    await expect(target).toBeFocused();
    const chart = page.getByTestId('program-schedule-canvas-scroll');
    const before = await chart.evaluate((el) => [el.scrollLeft, el.scrollTop]);
    expect(before[1]).toBeGreaterThan(0);

    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(
      new RegExp(`/projects/proj-a/schedule\\?task=long-${LONG_TARGET}$`),
    );

    // In context: the task's drawer is open and its row is scrolled on screen.
    await expect(
      page.getByRole('dialog').getByText(`Work item ${LONG_TARGET}`).first(),
    ).toBeVisible();
    await expectLandedOnTarget(page);

    await page.goBack();
    await expect(page.getByRole('heading', { name: 'Program Schedule' })).toBeVisible();
    await expect(target).toBeFocused();
    await expect.poll(() => chart.evaluate((el) => [el.scrollLeft, el.scrollTop])).toEqual(before);

    // Opening the same bar again scrolls to its row again: the project's schedule is a
    // new view with its list at the top, though the task is still the selected one.
    await page.keyboard.press('Enter');
    await expectLandedOnTarget(page);
  });

  test('a cold load of the task link scrolls the list and the chart together (#3896)', async ({
    page,
  }) => {
    // After the plan's last day, so the page makes no opening move to today: that sideways
    // scroll would put the chart in step by itself.
    await page.clock.setFixedTime(new Date('2029-01-10T12:00:00Z'));
    await setupLongProgram(page);
    // Past the skeleton: the list and the chart mount after the page's first effects.
    // Held, not delayed: the skeleton is a passing state, and a fixed delay can run out
    // before the assertion looks for it when the runner is slow.
    const releaseTasks = await holdRoute(page, '**/api/v1/tasks/**');
    await page.goto(`/projects/proj-a/schedule?task=long-${LONG_TARGET}`);
    await expect(page.getByRole('status', { name: 'Loading Schedule' })).toBeVisible();
    releaseTasks();
    await expectLandedOnTarget(page);

    // The reader's own scroll of the list moves the chart too.
    const chart = page.getByTestId('schedule-canvas-scroll');
    const row = page.getByRole('row', { name: new RegExp(`Work item ${LONG_TARGET}\\b`) }).first();
    // The list's scroll to the linked task can still correct itself for a few frames after
    // it lands, which puts the list back over a scroll made in that window. Scroll again.
    await expect(async () => {
      const landed = await chart.evaluate((el) => el.scrollTop);
      await row.hover();
      await page.mouse.wheel(0, -56);
      await expect
        .poll(() => chart.evaluate((el) => el.scrollTop), { timeout: 1000 })
        .toBe(landed - 56);
    }).toPass({ timeout: 5000 });
  });

  test('Back after a double-click restores the zoom, the scroll and the selection', async ({
    page,
  }) => {
    await setupLongProgram(page);
    const chart = page.getByTestId('program-schedule-canvas-scroll');
    const view = () => chart.evaluate((el) => [el.scrollWidth, el.scrollLeft, el.scrollTop]);
    const selected = page.locator('[role="option"][aria-selected="true"]');
    await page.getByRole('button', { name: /zoom in/i }).click();
    await chart.evaluate((el) => el.scrollTo(200, 300));
    const target = page.getByRole('option', { name: /^Work item 14, / });
    let before: number[] = [];
    await expect(async () => {
      const box = (await target.boundingBox())!;
      before = await view();
      await page.mouse.dblclick(box.x + box.width / 2, box.y + box.height / 2);
      await expect(page).toHaveURL(/\?task=long-14$/, { timeout: 1000 });
    }).toPass({ timeout: 15_000 });

    await page.goBack();
    await expect(page.getByRole('heading', { name: 'Program Schedule' })).toBeVisible();
    await expect.poll(view).toEqual(before);
    await expect(selected).toHaveAccessibleName(/^Work item 14, /);
    await expect(target).not.toBeFocused();
  });

  test('does not advertise rescheduling, which this read-only view has none of', async ({
    page,
  }) => {
    await setupLongProgram(page);
    await expect(page.locator('#schedule-grid-help')).not.toContainText(/reschedul/i);
    await page.getByRole('button', { name: /fit/i }).focus();
    await page.keyboard.press('Tab');
    await page.keyboard.press('ArrowDown');
    await expect(page.getByRole('option', { name: /^Work item 0, / })).toBeFocused();
    await expect(page.getByRole('status').filter({ hasText: /reschedul/i })).toHaveCount(0);
  });
});

test.describe('Program schedule export (issue 1292)', () => {
  test('Export / Print opens the dialog and downloads the Layout B report', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await setup(page, { status: 200, body: FIXTURE_SCHEDULE });
    await page.goto(`/programs/${PROGRAM_ID}/schedule`);

    await page.getByRole('button', { name: 'Export / Print' }).click();
    const dialog = page.getByRole('dialog', { name: 'Export schedule' });
    await expect(dialog).toBeVisible();
    // Nothing in the program payload fills a steering pack or an owner column.
    await expect(dialog.getByRole('radio', { name: 'Steering snapshot' })).toHaveCount(0);
    await dialog.getByRole('radio', { name: 'B — Report' }).click();

    const downloadPromise = page.waitForEvent('download', { timeout: 30_000 });
    await dialog.getByRole('button', { name: 'Download PDF' }).click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toMatch(
      /^Helios_Program_Schedule_\d{4}-\d{2}-\d{2}\.pdf$/,
    );
    await expect(dialog.getByRole('heading', { name: /PDF ready/ })).toBeVisible({
      timeout: 20_000,
    });
  });

  test('empty state: a program with nothing scheduled offers no export', async ({ page }) => {
    await setup(page, {
      status: 200,
      body: { ...FIXTURE_SCHEDULE, projects: [], tasks: [], links: [], critical_path: [] },
    });
    await page.goto(`/programs/${PROGRAM_ID}/schedule`);

    // The heading, not the text: the screen-reader announcer repeats it.
    await expect(page.getByRole('heading', { name: 'No program schedule yet' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Export / Print' })).toHaveCount(0);
  });
});

const SLIP = {
  id: 'slip-1',
  sprint: 'sprint-1',
  sprint_name: 'Sprint 4',
  sprint_finish_date: '2026-03-13',
  task: 't-b1',
  task_name: 'Integrate API',
  task_hex_id: 'B-1',
  project_id: 'proj-b',
  upstream_task: {
    id: 't-a1',
    title: 'Design API',
    hex_id: 'A-1',
    project_id: 'proj-a',
    project_name: 'Helios Platform',
    is_milestone: false,
    early_start: '2026-03-02',
    early_finish: '2026-03-13',
    is_critical: true,
  },
  pushed_to: '2026-03-16',
  re_slip_count: 0,
};

test.describe('Program schedule — cross-project slips', () => {
  const list = (results: unknown[]) =>
    JSON.stringify({ count: results.length, next: null, previous: null, results });

  test('golden path: badge, acknowledge, gone', async ({ page }) => {
    await setup(page, { status: 200, body: FIXTURE_SCHEDULE });
    let acknowledged = false;
    await page.route('**/api/v1/slip-conflicts/**', (r) => {
      if (r.request().method() === 'POST') {
        acknowledged = true;
        return r.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
      }
      return r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: list(acknowledged ? [] : [SLIP]),
      });
    });
    // Admin on the threatened project, which is what may acknowledge.
    await page.route('**/api/v1/projects/proj-b/members/?*', (r) =>
      r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([{ id: 'm1', role: 300, role_label: 'Project Manager' }]),
      }),
    );
    await page.goto(`/programs/${PROGRAM_ID}/schedule`);

    await page.getByRole('button', { name: '1 cross-project slip' }).click();
    const panel = page.getByRole('dialog', { name: 'Cross-project slips' });
    await expect(panel).toContainText('Pushed by “Design API” in Helios Platform.');
    await panel.getByRole('button', { name: 'Acknowledge slip of Integrate API' }).click();

    await expect(panel).toBeHidden();
    await expect(page.getByRole('button', { name: '1 cross-project slip' })).toBeHidden();
  });

  test('error state: a failed read offers Retry instead of an all-clear', async ({ page }) => {
    await setup(page, { status: 200, body: FIXTURE_SCHEDULE });
    await page.route('**/api/v1/slip-conflicts/**', (r) =>
      r.fulfill({ status: 500, contentType: 'application/json', body: '{}' }),
    );
    await page.goto(`/programs/${PROGRAM_ID}/schedule`);

    await expect(page.getByText('Couldn’t check for cross-project slips.')).toBeVisible({
      timeout: 20_000,
    });
  });
});

test.describe('Program schedule — a proposed cross-project link (ADR-0120 D2)', () => {
  const card = (id: string, title: string, hex: string, project: string, day: string) => ({
    id,
    title,
    hex_id: hex,
    project_id: project,
    project_name: project === 'proj-a' ? 'Helios Platform' : 'Helios Mobile',
    is_milestone: false,
    early_start: day,
    early_finish: day,
    is_critical: false,
  });
  const PENDING = {
    id: 'dep-1',
    predecessor: 't-a1',
    successor: 't-b1',
    dep_type: 'FS',
    lag: 0,
    pending_acceptance: true,
    predecessor_card: card('t-a1', 'Design API', 'A-1', 'proj-a', '2026-03-02'),
    successor_card: card('t-b1', 'Integrate API', 'B-1', 'proj-b', '2026-03-16'),
  };

  test('accepting it clears the review banner and re-reads the schedule', async ({ page }) => {
    let accepted = false;
    let scheduleReads = 0;
    // A pending edge is inert: the merged schedule carries it only once accepted.
    await setup(page, { status: 200, body: FIXTURE_SCHEDULE });
    await page.route(`**/api/v1/programs/${PROGRAM_ID}/schedule/`, async (r) => {
      scheduleReads += 1;
      await r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(
          accepted
            ? FIXTURE_SCHEDULE
            : { ...FIXTURE_SCHEDULE, links: [], cross_project_edge_count: 0 },
        ),
      });
    });
    await page.route('**/api/v1/dependencies/?*', async (r) => {
      const query = new URL(r.request().url()).searchParams;
      // Incoming for the downstream lane; either end for both lanes.
      const matches =
        query.get('pending_for_project') === 'proj-b' || query.has('involves_project');
      const results = matches && !accepted ? [PENDING] : [];
      await r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ count: results.length, next: null, previous: null, results }),
      });
    });
    await page.route('**/api/v1/dependencies/dep-1/accept/', async (r) => {
      accepted = true;
      await r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ...PENDING, pending_acceptance: false }),
      });
    });
    // Resource Manager on the downstream project, which is what may accept.
    await page.route('**/api/v1/projects/proj-b/members/?*', (r) =>
      r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([{ id: 'm1', role: 200, role_label: 'Resource Manager' }]),
      }),
    );
    await page.goto(`/programs/${PROGRAM_ID}/schedule`);

    const legend = page.getByRole('list', { name: 'Schedule legend' });
    await expect(legend.getByText('Awaiting acceptance')).toBeVisible();
    const banner = page
      .getByRole('status')
      .filter({ hasText: /awaiting your review in Helios Mobile/ });
    await expect(banner).toBeVisible();

    await banner.getByRole('button', { name: 'Review' }).click();
    const readsBefore = scheduleReads;
    await page.getByRole('button', { name: 'Accept cross-project link from Design API' }).click();

    await expect(banner).toHaveCount(0);
    await expect(legend.getByText('Awaiting acceptance')).toHaveCount(0);
    await expect.poll(() => scheduleReads).toBeGreaterThan(readsBefore);
  });
});
