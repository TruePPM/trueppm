import { test, expect, type Locator, type Page, type Route } from './fixtures/coverage';
import { setupAuth, setupApiMocks, setupCatchAll } from './fixtures';

/**
 * E2E for the phone's whole-day list (#3358, ADR-1810 §1): the bottom bar's Log button opens
 * the tasks due today, overdue or in progress, with a typed or stepped time on each and one
 * Save. At 390px: the golden path, several rows with one refused, what is already logged,
 * the time last logged, the single form, Submit week, and the offline queue.
 *
 * The clock is pinned: the list is about today.
 */

const PROJECT_ID = 'e2e-qlsheet-0000-0000-0000-000000000001';
const TASK_A = 'task-qls-aaaa';
const TASK_B = 'task-qls-bbbb';
const TASK_C = 'task-qls-cccc';

/** A Tuesday, and the Friday of the same week. */
const TUESDAY = new Date(2026, 3, 7, 12, 0);
const FRIDAY = new Date(2026, 3, 10, 12, 0);

const task = (id: string, name: string, group: string, status = 'IN_PROGRESS') => ({
  id,
  short_id: '00000001',
  short_id_display: 'T-1',
  name,
  project_id: PROJECT_ID,
  project_name: 'Atlas Migration',
  program_id: null,
  program_name: null,
  program_color: null,
  sprint_id: null,
  sprint_name: null,
  status,
  story_points: null,
  remaining_points: null,
  due: '2026-04-01',
  due_source: 'planned',
  is_critical: false,
  group,
  is_blocked: false,
  blocked_reason: '',
  blocker_type: '',
  blocked_age_seconds: null,
  server_version: 1,
  url: `/projects/${PROJECT_ID}/schedule?task=${id}`,
});

const json = (route: Route, body: unknown, status = 200) =>
  route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

const entry = (id: string, taskId: string, minutes: number, entryDate = '2026-04-07') => ({
  id,
  task: taskId,
  minutes,
  entry_date: entryDate,
  note: '',
  source: 'manual',
  server_version: 1,
  created_at: '2026-04-07T10:00:00Z',
});

interface Server {
  /** Minutes already logged, keyed `<task>|<date>`, as the weekly read folds them. */
  byCell: Record<string, number>;
  recent: Record<string, unknown>[];
  submitted: boolean;
  submits: string[];
  /** Bodies of the time entries the app asked to create, by task. */
  posts: { task: string; body: Record<string, unknown> }[];
}

async function setup(
  page: Page,
  tasks: ReturnType<typeof task>[],
  { byCell = {}, recent = [] }: Partial<Pick<Server, 'byCell' | 'recent'>> = {},
  now: Date = TUESDAY,
): Promise<Server> {
  const server: Server = { byCell, recent, submitted: false, submits: [], posts: [] };
  await page.addInitScript(() => {
    localStorage.setItem('trueppm.featureFlags', JSON.stringify({ shell_v2: true }));
  });
  await page.clock.setFixedTime(now);
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, {
    projects: [
      {
        id: PROJECT_ID,
        name: 'Atlas Migration',
        description: '',
        start_date: '2026-04-01',
        calendar: 'default',
      },
    ],
    projectId: PROJECT_ID,
  });
  await page.route('**/api/v1/me/work/**', (route) =>
    json(route, {
      results: tasks,
      next: null,
      previous: null,
      active_sprints: [],
      due_today_count: tasks.length,
    }),
  );
  await page.route('**/api/v1/me/timer/', (route) => json(route, { active: false }));
  await page.route('**/api/v1/me/time-entries/**', (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/recent-tasks/')) return json(route, { results: server.recent });
    return json(route, {
      results: [],
      totals: { by_day: {}, by_cell: server.byCell, today_minutes: 330, week_minutes: 705 },
      submission: {
        week_start: url.searchParams.get('start'),
        submitted: server.submitted,
        submitted_at: server.submitted ? '2026-04-10T12:00:00Z' : null,
        status: server.submitted ? 'submitted' : 'draft',
        reviewer: null,
        reviewed_at: null,
        return_reason: '',
      },
    });
  });
  await page.route('**/api/v1/me/timesheets/*/submit/', (route) => {
    const week = new URL(route.request().url()).pathname.split('/').at(-3) ?? '';
    server.submits.push(week);
    server.submitted = true;
    return json(route, {
      week_start: week,
      submitted_at: '2026-04-10T12:00:00Z',
      status: 'submitted',
    });
  });
  await page.route('**/api/v1/tasks/*/time-entries/', (route) => {
    const taskId = new URL(route.request().url()).pathname.split('/').at(-3) ?? '';
    const body = route.request().postDataJSON() as Record<string, unknown>;
    server.posts.push({ task: taskId, body });
    return json(route, entry(`te-${server.posts.length}`, taskId, body.minutes as number), 201);
  });
  return server;
}

// Scoped to the bottom bar so the locator stays unambiguous if another Log time control mounts.
const bar = (page: Page) =>
  page
    .getByRole('navigation', { name: 'Primary navigation' })
    .getByRole('button', { name: 'Log time' });

const field = (sheet: Locator, name: string) =>
  sheet.getByRole('textbox', { name: `Time on ${name}` });

const overflow = (sheet: Locator) => sheet.evaluate((el) => el.scrollWidth - el.clientWidth);

/** Open My Work, wait for the row the page filled the cache with, and open the list. */
async function openList(page: Page, firstTask: string): Promise<Locator> {
  await page.goto('/me/work');
  await expect(page.getByText(firstTask).first()).toBeVisible({ timeout: 10_000 });
  await bar(page).click();
  const sheet = page.getByRole('dialog', { name: 'Log time' });
  await expect(sheet.getByRole('button', { name: firstTask, exact: true })).toBeVisible();
  return sheet;
}

test.describe('the phone’s whole-day list (#3358)', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('golden path: open, step, save posts minutes, focus returns to the button', async ({
    page,
  }) => {
    const server = await setup(page, [
      task(TASK_A, 'Write the spec', 'today'),
      task(TASK_B, 'Later thing', 'upcoming', 'NOT_STARTED'),
    ]);
    const sheet = await openList(page, 'Write the spec');
    await expect(sheet.getByText('Later thing')).toHaveCount(0);

    const inc = sheet.getByRole('button', { name: 'Increase hours on Write the spec' });
    const dec = sheet.getByRole('button', { name: 'Decrease hours on Write the spec' });
    for (const control of [inc, dec, field(sheet, 'Write the spec')]) {
      const box = (await control.boundingBox())!;
      expect(box.height).toBeGreaterThanOrEqual(44);
      expect(box.width).toBeGreaterThanOrEqual(44);
    }
    // Keyboard operation: Enter on the focused stepper steps it.
    await inc.focus();
    await page.keyboard.press('Enter');
    await expect(field(sheet, 'Write the spec')).toHaveValue('0:30');
    for (let i = 0; i < 2; i++) await inc.click();
    await expect(field(sheet, 'Write the spec')).toHaveValue('1:30');
    expect(await overflow(sheet)).toBeLessThanOrEqual(1);

    await sheet.getByRole('button', { name: 'Save 1 entry · 1:30' }).click();
    await expect(sheet).toHaveCount(0);
    expect(server.posts).toHaveLength(1);
    expect(server.posts[0].body).toMatchObject({ minutes: 90, entry_date: '2026-04-07' });
    await expect(page.getByText('Logged 1:30 to Write the spec')).toBeVisible();
    await expect(bar(page)).toBeFocused();
  });

  test('Escape closes the sheet and returns focus to the button', async ({ page }) => {
    await setup(page, [task(TASK_A, 'Write the spec', 'today')]);
    await openList(page, 'Write the spec');
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog', { name: 'Log time' })).toHaveCount(0);
    await expect(bar(page)).toBeFocused();
  });

  test('tapping the scrim closes the sheet and returns focus to the button', async ({ page }) => {
    await setup(page, [task(TASK_A, 'Write the spec', 'today')]);
    await openList(page, 'Write the spec');
    await page.getByTestId('bottom-sheet-scrim').dispatchEvent('pointerdown');
    await expect(page.getByRole('dialog', { name: 'Log time' })).toHaveCount(0);
    await expect(bar(page)).toBeFocused();
  });

  test('empty state offers another task and the timesheet', async ({ page }) => {
    await setup(page, []);
    await page.goto('/me/work');
    await bar(page).click();
    const sheet = page.getByRole('dialog', { name: 'Log time' });
    await expect(sheet.getByTestId('daylog-empty')).toBeVisible();
    await expect(sheet.getByRole('button', { name: 'Another task…' })).toBeVisible();
    await expect(sheet.getByRole('link', { name: 'Open timesheet' })).toHaveAttribute(
      'href',
      '/me/timesheet',
    );
  });

  test('several rows with one refused: it stays with its reason, and only it is sent again', async ({
    page,
  }) => {
    const server = await setup(page, [
      task(TASK_A, 'Write the spec', 'today'),
      task(TASK_B, 'Structural review', 'today'),
    ]);
    let refused = false;
    await page.route(`**/api/v1/tasks/${TASK_B}/time-entries/`, (route) => {
      if (refused) return route.fallback();
      refused = true;
      return json(route, { detail: 'You cannot log time here.' }, 403);
    });
    const sheet = await openList(page, 'Write the spec');
    await field(sheet, 'Write the spec').fill('1.5');
    // A bare number over 10 asks first, inside the same row.
    await field(sheet, 'Structural review').fill('15');
    expect(await overflow(sheet)).toBeLessThanOrEqual(1);
    await sheet.getByRole('button', { name: '15 minutes' }).click();

    await sheet.getByRole('button', { name: 'Save 2 entries · 1:45' }).click();
    await expect(sheet.getByRole('alert')).toContainText(
      'Structural review: You cannot log time here.',
    );
    await expect(field(sheet, 'Structural review')).toHaveValue('0:15');
    await expect(field(sheet, 'Write the spec')).toHaveValue('');
    expect(await overflow(sheet)).toBeLessThanOrEqual(1);

    await sheet.getByRole('button', { name: 'Save 1 entry · 0:15' }).click();
    await expect(sheet).toHaveCount(0);
    expect(server.posts.map((p) => [p.task, p.body.minutes])).toEqual([
      [TASK_A, 90],
      [TASK_B, 15],
    ]);
  });

  test('shows what is already logged, timers included, and fills the last time in one tap', async ({
    page,
  }) => {
    const server = await setup(
      page,
      [task(TASK_A, 'Write the spec', 'today'), task(TASK_B, 'Order anchors', 'today')],
      {
        // 3:30 on the first task, part of it from a stopped timer: the server folds both.
        byCell: { [`${TASK_A}|2026-04-07`]: 210 },
        recent: [
          {
            task: TASK_B,
            name: 'Order anchors',
            ref: 'AT-T-2',
            project: PROJECT_ID,
            project_name: 'Atlas Migration',
            last_minutes: 90,
            last_entry_date: '2026-04-02',
          },
        ],
      },
    );
    const sheet = await openList(page, 'Write the spec');
    await expect(sheet.getByTestId(`daylog-row-${TASK_A}`)).toContainText('3:30 logged today');
    await expect(sheet.getByTestId(`daylog-row-${TASK_A}`)).toContainText('Overdue');
    await expect(sheet.getByTestId(`daylog-row-${TASK_B}`)).toContainText('Nothing today');
    await expect(sheet.getByTestId('daylog-totals')).toContainText('Today 5:30 · week 11:45');

    const last = sheet.getByRole('button', { name: /Last 1:30/ });
    expect((await last.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await last.tap();
    await expect(field(sheet, 'Order anchors')).toHaveValue('1:30');
    await expect(sheet.getByRole('button', { name: 'Save 1 entry · 1:30' })).toBeVisible();
    expect(server.posts).toHaveLength(0);
  });

  test('a task’s name opens the single form with its timer, and closing it comes back', async ({
    page,
  }) => {
    await setup(page, [task(TASK_A, 'Write the spec', 'today')]);
    const sheet = await openList(page, 'Write the spec');
    await sheet.getByRole('button', { name: 'Increase hours on Write the spec' }).click();
    await sheet.getByRole('button', { name: 'Write the spec', exact: true }).click();

    // One sheet: the form takes the list's place.
    const form = page.getByRole('dialog', { name: 'Log time' });
    await expect(form).toHaveCount(1);
    await expect(form.getByRole('button', { name: 'Start timer' })).toBeVisible();
    await form.getByRole('button', { name: 'Close' }).click();

    await expect(field(sheet, 'Write the spec')).toHaveValue('0:30');
    await expect(sheet.getByRole('button', { name: 'Write the spec', exact: true })).toBeFocused();
  });

  test('offers Submit week once the last working day is here', async ({ page }) => {
    const server = await setup(page, [task(TASK_A, 'Write the spec', 'today')], {}, FRIDAY);
    const sheet = await openList(page, 'Write the spec');
    const submit = sheet.getByRole('button', { name: 'Submit week · 11:45' });
    await submit.click();
    await expect(sheet.getByTestId('daylog-submitted')).toContainText('Apr 6');
    await expect(submit).toHaveCount(0);
    // The banner is optimistic, so it shows before the request arrives.
    await expect.poll(() => server.submits).toEqual(['2026-04-06']);
  });

  test('offline: says the 7-day limit above Save, then the queued writes drain on reconnect', async ({
    page,
    context,
  }) => {
    const server = await setup(page, [
      task(TASK_A, 'Write the spec', 'today'),
      task(TASK_B, 'Structural review', 'today'),
    ]);
    await page.goto('/me/work');
    // The list reads the My Work cache the page filled; going offline before that fetch
    // lands leaves a never-fetched query paused, so gate on the row first.
    await expect(page.getByText('Write the spec').first()).toBeVisible({ timeout: 10_000 });
    await context.setOffline(true);
    await bar(page).click();
    const sheet = page.getByRole('dialog', { name: 'Log time' });
    await expect(sheet.getByTestId('daylog-offline')).toContainText('for up to 7 days');
    await sheet.getByRole('button', { name: 'Increase hours on Write the spec' }).click();
    await sheet.getByRole('button', { name: 'Increase hours on Structural review' }).click();
    await sheet.getByRole('button', { name: 'Save 2 entries · 1:00' }).click();
    await expect(sheet).toHaveCount(0);
    await expect(page.getByText(/Saved 1:00 on this device for 2 tasks/)).toBeVisible();
    expect(server.posts).toHaveLength(0);
    await context.setOffline(false);
    await expect.poll(() => server.posts.length).toBe(2);
    expect(server.posts.map((p) => p.body.minutes)).toEqual([30, 30]);
  });

  test('logs an in-progress task from page 2 for yesterday, queued offline', async ({
    page,
    context,
  }) => {
    const server = await setup(page, []);
    await page.route('**/api/v1/me/work/**', (route) => {
      const second = new URL(route.request().url()).searchParams.has('offset');
      return json(route, {
        results: second
          ? [task(TASK_C, 'Due next month', 'upcoming')]
          : [task(TASK_B, 'Later thing', 'upcoming', 'NOT_STARTED')],
        next: second ? null : 'http://localhost/api/v1/me/work/?limit=200&offset=200&open=1',
        previous: null,
        active_sprints: [],
        due_today_count: 0,
      });
    });
    await page.goto('/me/work');
    await bar(page).click();
    const sheet = page.getByRole('dialog', { name: 'Log time' });
    await expect(sheet.getByTestId(`daylog-row-${TASK_C}`)).toContainText('In progress');
    await expect(sheet.getByText('Later thing')).toHaveCount(0);
    await context.setOffline(true);
    await expect(sheet.getByTestId('daylog-offline')).toBeVisible();
    await sheet.getByRole('group', { name: 'Day to log' }).getByText('Yesterday').click();
    await sheet.getByRole('button', { name: 'Increase hours on Due next month' }).click();
    await sheet.getByRole('button', { name: 'Save 1 entry · 0:30 for yesterday' }).click();
    await expect(sheet).toHaveCount(0);
    expect(server.posts).toHaveLength(0);
    await page.clock.setFixedTime(new Date(2026, 3, 8, 0, 30));
    await context.setOffline(false);
    await expect.poll(() => server.posts.length).toBe(1);
    expect(server.posts[0].body).toMatchObject({ minutes: 30, entry_date: '2026-04-06' });
  });
});
