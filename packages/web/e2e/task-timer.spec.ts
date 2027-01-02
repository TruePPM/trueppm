import { test, expect, type Page } from './fixtures/coverage';
import { setupCatchAll } from './fixtures/api-mocks';

/**
 * E2E for the live running timer (#1415, ADR-0185 §C).
 *
 * Golden path: start a timer from a My Work row → the app-wide header chip shows
 * the running state → stop → a TimeEntry is logged and a success toast offers
 * Undo. Plus the Viewer/permission error path (403 → friendly toast, no chip).
 *
 * All API calls are Playwright-mocked; no server required. The running state is
 * driven by the start mutation's response writing the timer into the query cache
 * (the chip does not depend on a re-poll of GET /me/timer/).
 */

const PROJECT_ID = 'e2e-timer-00000000-0000-0000-0000-000000001415';
const TASK_ID = 'task-timer-aaaa';

const TASK = {
  id: TASK_ID,
  short_id: 'PRJ-01a',
  name: 'Build the login form',
  project_id: PROJECT_ID,
  project_name: 'Design App',
  program_id: 'prog-timer-cccc',
  program_name: 'Apollo Program',
  program_color: '#3366cc',
  sprint_id: null,
  sprint_name: null,
  status: 'IN_PROGRESS',
  story_points: 3,
  remaining_points: 2,
  due: '2026-05-30',
  due_source: 'planned',
  is_critical: false,
  group: 'today',
  is_blocked: false,
  blocked_reason: '',
  blocker_type: '',
  blocked_age_seconds: null,
  server_version: 100,
  url: `/projects/${PROJECT_ID}/schedule?task=${TASK_ID}`,
};

const PROJECT_DETAIL = {
  id: PROJECT_ID,
  name: 'Design App',
  description: '',
  start_date: '2026-04-01',
  calendar: 'default',
  estimation_mode: 'open',
  agile_features: true,
  methodology: 'HYBRID',
};

const ACTIVE_TIMER = {
  id: 'timer-e2e-1',
  task: TASK_ID,
  task_short_id: 'PRJ-01a',
  task_name: 'Build the login form',
  project: PROJECT_ID,
  // ~24 minutes ago so the chip shows a non-zero clock immediately.
  started_at: new Date(Date.now() - 24 * 60 * 1000).toISOString(),
  elapsed_seconds: 24 * 60,
  note: '',
  stale: false,
};

async function setupAuthenticatedPage(page: Page): Promise<void> {
  await page.addInitScript(() => {
    localStorage.setItem(
      'trueppm-auth',
      JSON.stringify({
        state: { accessToken: 'e2e-token', refreshToken: 'e2e-refresh', isAuthenticated: true },
        version: 0,
      }),
    );
  });

  await page.route('**/api/v1/auth/me/', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        id: 'e2e-user',
        username: 'priya',
        display_name: 'Priya',
        initials: 'P',
        email: 'priya@example.com',
        max_project_role: 100,
        workspace_role: null,
        can_access_admin_settings: false,
        default_landing: 'my_work',
        landing: { intent: 'my_work', path: '/me/work', resolved_by: 'preference' },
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
}

async function setupWithTask(page: Page): Promise<void> {
  await setupAuthenticatedPage(page);

  await page.route('**/api/v1/projects/', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ count: 1, next: null, previous: null, results: [PROJECT_DETAIL] }),
    }),
  );
  await page.route('**/api/v1/me/active-sprints/', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) }),
  );
  await page.route('**/api/v1/me/work/**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        results: [TASK],
        next: null,
        previous: null,
        active_sprints: [],
        due_today_count: 1,
      }),
    }),
  );
  // No timer running on first load.
  await page.route('**/api/v1/me/timer/', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ active: false }),
    }),
  );
}

test.describe('Live running timer (#1415, ADR-0185 §C)', () => {
  test('start from a My Work row → header chip runs → stop → logged with Undo', async ({
    page,
  }) => {
    await setupCatchAll(page);
    await setupWithTask(page);

    // Stateful, like the server: shell v2 mounts the header chip only once a timer exists, so
    // the chip's own first read follows the start. A mock still saying "none" would erase it.
    let running = false;
    await page.route('**/api/v1/me/timer/', (route) =>
      route.fulfill({ json: running ? { active: true, ...ACTIVE_TIMER } : { active: false } }),
    );

    // Start writes the active timer; the chip + row read it from the cache.
    await page.route('**/api/v1/me/timer/start/', (route) => {
      running = true;
      return route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({ active_timer: ACTIVE_TIMER, finalized_entry: null }),
      });
    });
    // Stop logs a 24-minute entry.
    await page.route('**/api/v1/me/timer/stop/', (route) => {
      running = false;
      return route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({
          id: 'entry-e2e-1',
          task: TASK_ID,
          minutes: 24,
          entry_date: '2026-07-05',
          note: '',
          source: 'timer',
          server_version: 1,
          created_at: new Date().toISOString(),
        }),
      });
    });

    await page.goto('/me/work');

    const assigned = page.getByRole('region', { name: 'Assigned to me' });
    await expect(assigned.getByRole('link', { name: 'Build the login form' })).toBeVisible();

    // Start the timer from the row.
    await assigned.getByRole('button', { name: 'Start timer on Build the login form' }).click();

    // The app-wide header chip appears in the running state.
    const chip = page.getByRole('group', { name: 'Running timer' });
    await expect(chip).toBeVisible();
    await expect(chip).toContainText('0:24');
    await expect(page.getByTestId('timer-announcement')).toHaveText(
      'Timer running on PRJ-01a · Build the login form.',
    );

    // Pressing the chip opens the log time form on that task; Escape goes back to the chip.
    const open = chip.getByRole('button', { name: /open the running timer/ });
    await open.click();
    const form = page.getByRole('dialog', { name: 'Log time' });
    await expect(form.getByRole('button', { name: 'Stop and log' })).toBeVisible();
    await expect(form.getByText('Build the login form')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(form).toHaveCount(0);
    await expect(open).toBeFocused();

    // The row mirrors the running state — the Start control is replaced by a Stop.
    await expect(
      assigned.getByRole('button', { name: 'Start timer on Build the login form' }),
    ).toHaveCount(0);
    await expect(
      assigned.getByRole('button', { name: 'Stop timer on Build the login form and log time' }),
    ).toBeVisible();

    // Stop from the header chip → success toast with Undo.
    await chip.getByRole('button', { name: /Stop timer and log time/ }).click();

    await expect(page.getByText('Logged 24m on PRJ-01a · Build the login form')).toBeVisible();
    await expect(page.getByRole('button', { name: /Undo/ })).toBeVisible();

    // The chip clears once stopped.
    await expect(chip).toHaveCount(0);
    await expect(page.getByTestId('timer-announcement')).toHaveText('Timer stopped.');
  });

  test('on a phone the form is a bottom sheet, with every control at least 44px', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await setupCatchAll(page);
    await setupWithTask(page);
    await page.route('**/api/v1/me/timer/', (route) =>
      route.fulfill({
        json: { active: true, ...ACTIVE_TIMER, task: 'task-other', task_name: 'Other work' },
      }),
    );
    // The toast's Edit opens the entry form, which has more controls than the timer view.
    await page.route('**/api/v1/me/timer/stop/', (route) =>
      route.fulfill({
        status: 201,
        json: {
          id: 'entry-e2e-1',
          task: 'task-other',
          minutes: 24,
          entry_date: new Date().toISOString().slice(0, 10),
          note: '',
          source: 'timer',
          server_version: 1,
          created_at: new Date().toISOString(),
        },
      }),
    );
    await page.goto('/me/work');
    await page.getByRole('button', { name: /Stop timer and log time/ }).click();
    await page.getByRole('button', { name: 'Edit', exact: true }).click();

    const sheet = page.getByRole('dialog', { name: 'Change time' });
    await expect(sheet).toBeVisible();
    await expect(page.getByTestId('bottom-sheet-scrim')).toBeVisible();
    await expect(sheet.getByRole('textbox', { name: 'Time' })).toHaveValue('0:24');
    const sizes = await sheet.locator('button, input, a[href]').evaluateAll((nodes) =>
      nodes.map((node) => {
        const { width, height } = node.getBoundingClientRect();
        return { name: node.getAttribute('aria-label') ?? node.textContent, width, height };
      }),
    );
    expect(sizes.length).toBeGreaterThan(8);
    expect(sizes.filter((s) => s.width < 44 || s.height < 44)).toEqual([]);
    expect(await sheet.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
  });

  test('a Viewer (403) sees a friendly permission message and no chip', async ({ page }) => {
    await setupCatchAll(page);
    await setupWithTask(page);

    await page.route('**/api/v1/me/timer/start/', (route) =>
      route.fulfill({
        status: 403,
        contentType: 'application/json',
        body: JSON.stringify({ detail: 'You do not have permission to perform this action.' }),
      }),
    );

    await page.goto('/me/work');

    const assigned = page.getByRole('region', { name: 'Assigned to me' });
    await assigned.getByRole('button', { name: 'Start timer on Build the login form' }).click();

    await expect(
      page.getByText("You don't have permission to log time on this project."),
    ).toBeVisible();
    await expect(page.getByRole('group', { name: 'Running timer' })).toHaveCount(0);
  });

  test('switching timers names the running task and logs it once (AC4.6)', async ({ page }) => {
    await setupCatchAll(page);
    await setupWithTask(page);

    // Another task's timer is already running.
    const other = {
      ...ACTIVE_TIMER,
      id: 'timer-e2e-0',
      task: 'task-timer-other',
      task_short_id: 'PRJ-09',
      task_name: 'Permit submission',
    };
    let current: typeof ACTIVE_TIMER = other;
    await page.route('**/api/v1/me/timer/', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ active: true, ...current }),
      }),
    );
    const starts: unknown[] = [];
    await page.route('**/api/v1/me/timer/start/', (route) => {
      starts.push(route.request().postDataJSON());
      current = ACTIVE_TIMER;
      return route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({
          active_timer: ACTIVE_TIMER,
          finalized_entry: {
            id: 'entry-switch-1',
            task: other.task,
            user: 1,
            minutes: 24,
            entry_date: new Date().toISOString().slice(0, 10),
            note: '',
            source: 'timer',
            server_version: 1,
            created_at: new Date().toISOString(),
          },
        }),
      });
    });

    await page.goto('/me/work');
    const assigned = page.getByRole('region', { name: 'Assigned to me' });
    await expect(page.getByRole('group', { name: 'Running timer' })).toContainText(
      'Permit submission',
    );

    await assigned.getByRole('button', { name: 'Log time on Build the login form' }).click();
    const form = page.getByRole('dialog', { name: 'Log time' });
    await expect(form.getByText(/Permit submission is running/)).toBeVisible();
    await expect(
      form.getByText('Starting this timer stops that one and logs its 0:24.'),
    ).toBeVisible();

    await form.getByRole('button', { name: 'Switch timer' }).click();

    await expect(form).toHaveCount(0);
    await expect(page.getByRole('group', { name: 'Running timer' })).toContainText(
      'Build the login form',
    );
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ task: TASK_ID });
  });
});
