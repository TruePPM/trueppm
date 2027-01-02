import { test, expect, type Page } from './fixtures/coverage';
import { setupCatchAll } from './fixtures/api-mocks';

/**
 * E2E for the global quick-log time popover (#1416, ADR-0185 §C, Pattern C).
 *
 * Golden path: open "Log time…" from the account menu → the log time popover's picker
 * offers tasks → pick one and a time → Log → a TimeEntry is POSTed and a success toast
 * offers Undo. Plus the Viewer/permission path (403 → the refusal stays in the form).
 *
 * All API calls are Playwright-mocked; no server required.
 */

const PROJECT_ID = 'e2e-qlog-00000000-0000-0000-0000-000000001416';
const TASK_ID = 'task-qlog-aaaa';

const TASK = {
  id: TASK_ID,
  short_id: 'PRJ-07',
  name: 'Write the release notes',
  project_id: PROJECT_ID,
  project_name: 'Design App',
  program_id: null,
  program_name: null,
  program_color: null,
  sprint_id: null,
  sprint_name: null,
  status: 'IN_PROGRESS',
  story_points: 2,
  remaining_points: 2,
  due: '2026-07-10',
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

/** The form's own reads: nothing logged this week and no recent tasks. */
async function setupTimeReads(page: Page): Promise<void> {
  await page.route('**/api/v1/me/time-entries/**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        results: [],
        totals: { by_day: {}, by_cell: {}, today_minutes: 0, week_minutes: 0 },
        submission: { week_start: '2026-07-06', submitted: false, submitted_at: null },
      }),
    }),
  );
  // Registered after, so it wins over the week's pattern above.
  await page.route('**/api/v1/me/time-entries/recent-tasks/**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ results: [] }),
    }),
  );
}

async function setupWithTask(page: Page): Promise<void> {
  await setupAuthenticatedPage(page);
  await setupTimeReads(page);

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
  // No timer running — the TimerChip stays hidden; the quick-log is the entry point.
  await page.route('**/api/v1/me/timer/', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ active: false }),
    }),
  );
}

// A membership-scoped project-search fallback so ad-hoc work on an *unassigned* task is
// loggable — no assigned tasks, but /me/search/?type=task finds one (#2174).
const SEARCH_TASK_ID = 'task-search-bbbb';
async function setupNoAssignedWithSearch(page: Page): Promise<void> {
  await setupAuthenticatedPage(page);
  await setupTimeReads(page);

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
  // No assigned work — the assigned-only picker would otherwise be a dead end.
  await page.route('**/api/v1/me/work/**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        results: [],
        next: null,
        previous: null,
        active_sprints: [],
        due_today_count: 0,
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
  // The project-wide task search fallback.
  await page.route('**/api/v1/me/search/**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        count: 1,
        next: null,
        previous: null,
        results: [
          {
            id: SEARCH_TASK_ID,
            kind: 'task',
            type: 'task',
            title: 'Help pour the footing',
            program_id: null,
            program_name: null,
            project_id: PROJECT_ID,
            project_name: 'Design App',
            parent_epic_id: null,
            parent_epic_name: null,
          },
        ],
      }),
    }),
  );
}

/**
 * Shell v2 has no top-bar "Log time" button. The account menu's "Log time…" opens the one
 * log time form, with its task picker.
 */
async function openLogTime(page: Page) {
  await page.getByRole('button', { name: /^Account/ }).click();
  await page
    .getByRole('dialog', { name: 'User menu' })
    .getByRole('button', { name: 'Log time…' })
    .click();
  return page.getByRole('dialog', { name: 'Log time' });
}

test.describe('Global quick-log time popover (#1416, ADR-0185 §C)', () => {
  test('empty state is a CTA, and a project search logs ad-hoc unassigned work (#2174)', async ({
    page,
  }) => {
    await setupCatchAll(page);
    await setupNoAssignedWithSearch(page);

    let posted: Record<string, unknown> | null = null;
    await page.route(`**/api/v1/tasks/${SEARCH_TASK_ID}/time-entries/`, async (route) => {
      posted = route.request().postDataJSON();
      await route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({
          id: 'entry-search-1',
          task: SEARCH_TASK_ID,
          minutes: 60,
          entry_date: '2026-07-06',
          note: '',
          source: 'manual',
          server_version: 1,
          created_at: new Date().toISOString(),
        }),
      });
    });

    await page.goto('/me/work');
    const dialog = await openLogTime(page);
    await expect(dialog).toBeVisible();

    // With no recent or assigned tasks the picker names the path forward — not a dead end.
    await expect(
      dialog.getByText('Search to log time to any task in your projects.'),
    ).toBeVisible();

    // Type a query → the membership-scoped search surfaces the unassigned task.
    await dialog.getByRole('combobox', { name: 'Task' }).fill('pour');
    await dialog.getByRole('option', { name: /Help pour the footing/ }).click();

    // Log it — the entry POSTs against the searched task.
    await dialog.getByRole('button', { name: '1h' }).click();
    await dialog.getByRole('button', { name: 'Log 1:00' }).click();
    await expect(page.getByText('Logged 1:00 to Help pour the footing')).toBeVisible();
    await expect(dialog).toHaveCount(0);
    expect(posted).toEqual({
      // The entry's own id, made on the device, is what stops it being logged twice.
      id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      note: '',
      minutes: 60,
      entry_date: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
    });
  });

  test('open from the account menu → pick a task + preset → Log → success toast with Undo', async ({
    page,
  }) => {
    await setupCatchAll(page);
    await setupWithTask(page);

    let posted: Record<string, unknown> | null = null;
    await page.route(`**/api/v1/tasks/${TASK_ID}/time-entries/`, async (route) => {
      posted = route.request().postDataJSON();
      await route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({
          id: 'entry-qlog-1',
          task: TASK_ID,
          minutes: 30,
          entry_date: '2026-07-06',
          note: '',
          source: 'manual',
          server_version: 1,
          created_at: new Date().toISOString(),
        }),
      });
    });

    await page.goto('/me/work');

    // Open the global "Log time" form from the account menu.
    const dialog = await openLogTime(page);
    await expect(dialog).toBeVisible();

    // The picker comes first, focused, and nothing is chosen for the person (AC4.2).
    await expect(dialog.getByRole('combobox', { name: 'Task' })).toBeFocused();
    await dialog.getByRole('option', { name: /Write the release notes/ }).click();

    // Pick 30m and log.
    await dialog.getByRole('button', { name: '30m' }).click();
    await dialog.getByRole('button', { name: 'Log 0:30' }).click();

    // Success toast with Undo; popover closes.
    await expect(page.getByText('Logged 0:30 to Write the release notes')).toBeVisible();
    await expect(page.getByRole('button', { name: /Undo/ })).toBeVisible();
    await expect(dialog).toHaveCount(0);

    expect(posted).toEqual({
      // The entry's own id, made on the device, is what stops it being logged twice.
      id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      note: '',
      minutes: 30,
      entry_date: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
    });
  });

  test('mobile: the bottom bar logs time from a bottom sheet (#1770)', async ({ page }) => {
    // Below md the phone's one-thumb path is the bottom bar's "Log time" sheet.
    await page.setViewportSize({ width: 390, height: 844 });
    await setupCatchAll(page);
    await setupWithTask(page);

    let posted: Record<string, unknown> | null = null;
    await page.route(`**/api/v1/tasks/${TASK_ID}/time-entries/`, async (route) => {
      posted = route.request().postDataJSON() as Record<string, unknown>;
      await route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({
          id: 'entry-qlog-m1',
          task: TASK_ID,
          minutes: 30,
          entry_date: '2026-07-06',
          note: '',
          source: 'manual',
          server_version: 1,
          created_at: new Date().toISOString(),
        }),
      });
    });

    await page.goto('/me/work');

    await page
      .getByRole('navigation', { name: 'Primary navigation' })
      .getByRole('button', { name: 'Log time' })
      .click();
    const dialog = page.getByRole('dialog', { name: 'Log time' });
    await expect(dialog).toBeVisible();
    // The scrim is the tell that the mobile surface is the shared BottomSheet.
    await expect(page.getByTestId('bottom-sheet-scrim')).toBeVisible();

    // #1800: the sheet must not overflow horizontally, and the primary action sits fully
    // within the viewport.
    const overflow = await dialog.evaluate(
      (el) => (el as HTMLElement).scrollWidth - (el as HTMLElement).clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(1);
    await dialog.getByRole('button', { name: 'Increase hours on Write the release notes' }).click();
    const save = dialog.getByRole('button', { name: /^Save / });
    const box = await save.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x + box!.width).toBeLessThanOrEqual(390 + 1);

    await save.click();
    await expect.poll(() => posted).not.toBeNull();
    expect(posted).toMatchObject({ entry_date: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) });
    await expect(dialog).toHaveCount(0);
  });

  test('a Viewer (403) sees a friendly permission message', async ({ page }) => {
    await setupCatchAll(page);
    await setupWithTask(page);

    await page.route(`**/api/v1/tasks/${TASK_ID}/time-entries/`, (route) =>
      route.fulfill({
        status: 403,
        contentType: 'application/json',
        body: JSON.stringify({ detail: 'You do not have permission to perform this action.' }),
      }),
    );

    await page.goto('/me/work');

    const dialog = await openLogTime(page);
    await dialog.getByRole('option', { name: /Write the release notes/ }).click();
    await dialog.getByRole('button', { name: '1h' }).click();
    await dialog.getByRole('button', { name: 'Log 1:00' }).click();

    // The server's own message, in the form, which keeps what was typed (AC4.8).
    await expect(dialog.getByRole('alert')).toContainText('permission');
    await expect(dialog.getByRole('textbox', { name: 'Time' })).toHaveValue('1:00');
  });
});
