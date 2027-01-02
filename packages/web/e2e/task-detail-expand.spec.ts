/**
 * Task detail expand-to-full-page (handoff "what changed" #13).
 *
 * The drawer's Expand control navigates to a full-page focus view of the same
 * task at /projects/:id/tasks/:taskId; the page renders the task title and the
 * registry-driven sections with a back link to the schedule.
 */
import { test, expect, type Page } from './fixtures/coverage';
import { setupAuth, setupApiMocks, setupCatchAll, holdRoute } from './fixtures';

const PROJECT_ID = 'e2e-expand-0000-0000-0000-000000000013';
const TASK_ID = 'exp1';

const FIXTURE_PROJECTS = [
  {
    id: PROJECT_ID,
    name: 'Expand Project',
    description: '',
    start_date: '2026-04-01',
    calendar: 'default',
  },
];

const FIXTURE_TASKS = [
  {
    id: TASK_ID,
    wbs_path: '1',
    name: 'Foundation',
    early_start: '2026-04-05',
    early_finish: '2026-04-09',
    planned_start: '2026-04-05',
    duration: 5,
    percent_complete: 0,
    is_critical: false,
    is_milestone: false,
    is_summary: false,
    parent_id: null,
    status: 'NOT_STARTED',
    total_float: null,
    predecessor_count: 0,
    is_blocked: false,
    linked_risks_count: 0,
    linked_risks_max_severity: null,
  },
];

async function openDrawer(page: Page) {
  await page.goto(`/projects/${PROJECT_ID}/schedule`);
  const grid = page.getByRole('treegrid', { name: 'Item list' });
  await grid.getByRole('button', { name: 'Open properties for Foundation' }).click();
  const drawer = page.getByRole('dialog', { name: /Foundation/ }).first();
  await expect(drawer).toBeVisible({ timeout: 5_000 });
  return drawer;
}

test.describe('Task detail expand-to-full-page', () => {
  test.beforeEach(async ({ page }) => {
    await setupAuth(page);
    await setupCatchAll(page);
    await setupApiMocks(page, {
      projects: FIXTURE_PROJECTS,
      projectId: PROJECT_ID,
      tasks: FIXTURE_TASKS,
    });
  });

  test('Expand from the drawer opens the full-page task view', async ({ page }) => {
    const drawer = await openDrawer(page);
    await drawer.getByRole('button', { name: 'Expand to full page' }).click();

    await expect(page).toHaveURL(new RegExp(`/projects/${PROJECT_ID}/tasks/${TASK_ID}`));
    // The accessible heading is kept sr-only; the visible title is the editable
    // name input.
    await expect(page.getByRole('heading', { level: 1, name: /Foundation/ })).toBeAttached();
    await expect(page.getByRole('textbox', { name: 'Task name' })).toHaveValue('Foundation');
    await expect(page.getByRole('link', { name: /Back to schedule/ })).toBeVisible();
  });

  test('a failed tasks fetch shows the error state with Retry, not the not-found state (#4619)', async ({
    page,
  }) => {
    // Registered after setupApiMocks so it wins (last route registered matches first).
    await page.route(
      (url) => url.pathname === '/api/v1/tasks/',
      async (route) => {
        if (route.request().method() !== 'GET') return route.fallback();
        return route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ detail: 'boom' }),
        });
      },
    );
    await page.goto(`/projects/${PROJECT_ID}/tasks/${TASK_ID}`);
    await expect(page.getByText("Couldn't load this task.")).toBeVisible({ timeout: 15_000 });
    await expect(
      page
        .getByRole('alert')
        .filter({ hasText: "Couldn't load this task." })
        .getByRole('button', { name: /retry/i }),
    ).toBeVisible();
    await expect(page.getByText('This task may have been deleted or moved')).toHaveCount(0);
  });

  test('the full page is reachable directly by URL', async ({ page }) => {
    await page.goto(`/projects/${PROJECT_ID}/tasks/${TASK_ID}`);
    await expect(page.getByRole('textbox', { name: 'Task name' })).toHaveValue('Foundation', {
      timeout: 5_000,
    });
  });

  test('name is editable, Description is present, and a name edit PATCHes on blur (#2154)', async ({
    page,
  }) => {
    // Intercept the blur-PATCH so the edit round-trips cleanly (the catch-all
    // would 404 it). GET falls through to the default list mock.
    await page.route(`**/api/v1/tasks/${TASK_ID}/`, async (route) => {
      if (route.request().method() === 'PATCH') {
        const body = route.request().postDataJSON() as { name?: string };
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ...FIXTURE_TASKS[0], name: body.name ?? 'Foundation' }),
        });
      }
      return route.fallback();
    });

    await page.goto(`/projects/${PROJECT_ID}/tasks/${TASK_ID}`);

    const nameInput = page.getByRole('textbox', { name: 'Task name' });
    await expect(nameInput).toBeEditable();
    // Description renders on the deep-work page (empty-state affordance here) —
    // #2154's headline regression was that it was dropped entirely.
    await expect(page.getByRole('button', { name: 'Description' })).toBeVisible();

    const patchPromise = page.waitForRequest(
      (r) => r.url().includes(`/tasks/${TASK_ID}/`) && r.method() === 'PATCH',
    );
    await nameInput.fill('Foundation A');
    await nameInput.blur();
    const req = await patchPromise;
    expect(req.postDataJSON()).toMatchObject({ name: 'Foundation A' });
  });
});

/**
 * The slim Schedule bootstrap (#3382) must never seed the page's Description draft.
 * A slim row carries no `notes`; a draft seeded from it and blurred untouched once
 * PATCHed `notes: ''` over the stored description. The bootstrap route is served
 * here (every other spec leaves it to the catch-all 404), and every PATCH is
 * recorded, so an untouched blur that writes anything fails the spec.
 */
test.describe('Task page over the slim Schedule bootstrap (#3382)', () => {
  const NOTES = 'Pour footings before the frost';

  function slimRow() {
    return {
      id: TASK_ID,
      short_id: '00000001',
      short_id_display: 'T-1',
      name: 'Foundation',
      wbs_path: '1',
      status: 'NOT_STARTED',
      status_source: 'committed',
      board_lane: '',
      structure_role: 'work',
      own_status: null,
      own_estimate: null,
      auto_container: false,
      is_milestone: false,
      milestone_at_day_end: false,
      is_subtask: false,
      is_summary: false,
      is_phase: false,
      parent_id: null,
      duration: 5,
      remaining_duration: 5,
      percent_complete: 0,
      planned_start: '2026-04-05',
      deadline: null,
      early_start: '2026-04-05',
      early_finish: '2026-04-09',
      scheduled_start: '2026-04-05',
      late_finish: '2026-04-09',
      total_float: 0,
      free_float: 0,
      is_critical: false,
      actual_start: null,
      actual_finish: null,
      optimistic_duration: null,
      most_likely_duration: null,
      pessimistic_duration: null,
      estimate_status: null,
      sprint: null,
      story_points: null,
      remaining_points: null,
      type: 'task',
      governance_class: 'gated',
      delivery_mode: 'waterfall',
      executor_kind: 'human',
      server_version: 1,
      assignments: [],
      labels: [],
    };
  }

  let patches: unknown[];
  let bootstrapReads: number;

  test.beforeEach(async ({ page }) => {
    patches = [];
    bootstrapReads = 0;
    await setupAuth(page);
    await setupCatchAll(page);
    await setupApiMocks(page, {
      projects: FIXTURE_PROJECTS,
      projectId: PROJECT_ID,
      tasks: [{ ...FIXTURE_TASKS[0], notes: NOTES }],
    });
    await page.route('**/api/v1/schedule-tasks/**', async (route) => {
      bootstrapReads += 1;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ count: 1, next: null, previous: null, results: [slimRow()] }),
      });
    });
    await page.route(`**/api/v1/tasks/${TASK_ID}/`, async (route) => {
      if (route.request().method() === 'PATCH') {
        patches.push(route.request().postDataJSON());
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ...FIXTURE_TASKS[0], notes: NOTES }),
        });
      }
      return route.fallback();
    });
  });

  async function blurDescriptionUntouched(page: Page) {
    await page.getByRole('button', { name: 'Description' }).click();
    const textarea = page.getByRole('textbox', { name: 'Description' });
    await expect(textarea).toHaveValue(NOTES);
    await textarea.blur();
    await expect(page.getByRole('button', { name: 'Description' })).toContainText(NOTES);
  }

  test('a cold deep link shows the stored notes and an untouched blur writes nothing', async ({
    page,
  }) => {
    await page.goto(`/projects/${PROJECT_ID}/tasks/${TASK_ID}`);
    await expect(page.getByRole('button', { name: 'Description' })).toContainText(NOTES);
    await blurDescriptionUntouched(page);
    expect(patches).toEqual([]);
    // The task page is not a bootstrap surface: it reads the full rows directly.
    expect(bootstrapReads).toBe(0);
  });

  test('expanding from a Schedule that painted slim shows the stored notes, writes nothing', async ({
    page,
  }) => {
    // Hold the full list back so the Schedule really paints from the slim rows first
    // (an instant mock would land before the bootstrap and it would be skipped).
    // The pattern matches the list only, not `/tasks/{id}/`.
    const releaseList = await holdRoute(page, /\/api\/v1\/tasks\/(\?.*)?$/);
    await page.goto(`/projects/${PROJECT_ID}/schedule`);
    const grid = page.getByRole('treegrid', { name: 'Item list' });
    await grid.getByRole('button', { name: 'Open properties for Foundation' }).click();
    // The slot waits on the full row, which proves the click landed on a slim paint.
    await expect(page.getByRole('complementary', { name: 'Task detail' })).toContainText(
      'Loading task…',
    );
    releaseList();
    const drawer = page.getByRole('dialog', { name: /Foundation/ }).first();
    await expect(drawer).toBeVisible();
    expect(bootstrapReads).toBe(1);
    await drawer.getByRole('button', { name: 'Expand to full page' }).click();
    await expect(page).toHaveURL(new RegExp(`/projects/${PROJECT_ID}/tasks/${TASK_ID}`));
    await expect(page.getByRole('button', { name: 'Description' })).toContainText(NOTES);
    await blurDescriptionUntouched(page);
    expect(patches).toEqual([]);
  });
});

test.describe('Task focus view — log time (#1669)', () => {
  async function openWithPermission(page: Page, status: number) {
    await setupAuth(page);
    await setupCatchAll(page);
    await setupApiMocks(page, {
      projects: FIXTURE_PROJECTS,
      projectId: PROJECT_ID,
      tasks: [{ ...FIXTURE_TASKS[0], can_log_time: true }],
    });
    await page.route(`**/api/v1/tasks/${TASK_ID}/time-entries/`, (route) =>
      route.fulfill({
        status,
        contentType: 'application/json',
        body: JSON.stringify(status === 201 ? { id: 'te-1' } : { detail: 'nope' }),
      }),
    );
    await page.goto(`/projects/${PROJECT_ID}/tasks/${TASK_ID}`);
    const main = page.getByRole('main');
    await main.getByRole('button', { name: 'Log time', exact: true }).click();
    await main.getByRole('button', { name: 'Log hours' }).click();
    const form = page.getByRole('group', { name: 'Log time on Foundation' });
    await form.getByRole('textbox', { name: 'Time' }).fill('1.5');
    await form.getByRole('button', { name: 'Log 1:30' }).click();
    return form;
  }

  test('logs time and collapses the form', async ({ page }) => {
    const form = await openWithPermission(page, 201);
    await expect(form).toHaveCount(0);
    await expect(page.getByText('Logged 1:30 to Foundation')).toBeVisible();
  });

  test('keeps the form open with an error when the write fails', async ({ page }) => {
    const form = await openWithPermission(page, 400);
    // The server's own reason (AC4.8).
    await expect(form.getByRole('alert')).toContainText('nope');
  });
});
