/**
 * Offline shell (ADR-1523 §4-§6, #1427/#1428).
 *
 * Golden path: My Work loads online (and is saved on the device), the app is then
 * cold-launched with no network, the precached shell boots, My Work renders the
 * saved copy without a sign-in modal or an empty list, a time entry is queued
 * against it, and on reconnect it goes "syncing" and then "Synced". Fallback: an
 * uncached route on that cold launch shows "This view isn't cached", whose "Back
 * to My Work" returns to the saved copy, and opening `/` (what the Home Screen
 * icon does) goes straight to it. Both shells mount the offline gate, so each
 * path runs under both.
 *
 * "Offline" is `context.setOffline(true)` (so the worker must serve the shell), an
 * aborting `/api/` route registered last (a fulfilled mock would otherwise still
 * answer), and `navigator.onLine` read from a sessionStorage flag (Chromium under
 * a controlling worker keeps reporting `true` after setOffline).
 */
import { test, expect } from './fixtures/coverage';
import { setupCatchAll } from './fixtures';
import { pinShellV1, pinShellV2 } from './fixtures/shell-pin';
import type { Page } from '@playwright/test';

test.use({ serviceWorkers: 'allow' });

const PROJECT_ID = 'proj-pwa-aaaa';
const TASK = {
  id: 'task-pwa-bbbb',
  short_id: 'PRJ-01b',
  name: 'Pour the east footing',
  project_id: PROJECT_ID,
  project_name: 'Harbor Clinic',
  program_id: null,
  program_name: null,
  program_color: null,
  sprint_id: null,
  sprint_name: null,
  status: 'IN_PROGRESS',
  story_points: null,
  remaining_points: null,
  due: '2026-11-30',
  due_source: 'planned',
  is_critical: false,
  group: 'today',
  is_blocked: false,
  blocked_reason: '',
  blocker_type: '',
  blocked_age_seconds: null,
  server_version: 4,
  url: `/projects/${PROJECT_ID}/schedule?task=task-pwa-bbbb`,
};

const SHELLS = [
  { name: 'shell v2', pin: pinShellV2, v2: true },
  { name: 'shell v1', pin: pinShellV1, v2: false },
] as const;
type Shell = (typeof SHELLS)[number];

async function json(page: Page, glob: string, body: unknown): Promise<void> {
  await page.route(glob, (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) }),
  );
}

async function setupSignedInMyWork(page: Page, shell: Shell): Promise<void> {
  await shell.pin(page);
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'onLine', {
      get: () => sessionStorage.getItem('e2e-offline') !== '1',
      configurable: true,
    });
  });
  await page.addInitScript(() => {
    localStorage.setItem(
      'trueppm-auth',
      JSON.stringify({ state: { accessToken: 'e2e-token', isAuthenticated: true }, version: 0 }),
    );
  });
  await setupCatchAll(page);
  await json(page, '**/api/v1/auth/me/', {
    id: 'e2e-user',
    username: 'dana',
    display_name: 'Dana',
    initials: 'D',
    email: 'dana@example.com',
    max_project_role: 100,
    workspace_role: null,
    can_access_admin_settings: false,
    default_landing: 'my_work',
    landing: { intent: 'my_work', path: '/me/work', resolved_by: 'preference' },
  });
  await json(page, '**/api/v1/edition/', { edition: 'community' });
  await json(page, '**/api/v1/projects/', { count: 0, next: null, previous: null, results: [] });
  await json(page, '**/api/v1/me/active-sprints/', []);
  // The shell's own reads, in their real shapes (the catch-all's list envelope is
  // wrong for the object-shaped ones).
  await json(page, '**/api/v1/programs/', { count: 0, next: null, previous: null, results: [] });
  await json(page, '**/api/v1/me/notifications/**', {
    count: 0,
    next: null,
    previous: null,
    results: [],
  });
  await json(page, '**/api/v1/workspace/', {
    name: 'Harbor Clinic',
    subdomain: 'harbor',
    timezone: '',
    fiscal_year_start_month: 1,
    fiscal_year_start_day: 1,
    fiscal_year_start_display: 'January 1',
    work_week: [true, true, true, true, true, false, false],
  });
  await json(page, '**/api/v1/me/timer/', { active: false });
  await json(page, '**/api/v1/me/commitment-requests/', {
    pending_count: 0,
    slip_count: 0,
    injection_count: 0,
    oldest_requested_at: null,
    oldest_age_seconds: null,
    requests: [],
    truncated: false,
    as_of: '2026-11-30T10:00:00Z',
  });
  await json(page, '**/api/v1/me/time-entries/**', {
    results: [],
    totals: { by_day: {}, by_cell: {}, today_minutes: 0, week_minutes: 0 },
    submission: { week_start: '2026-11-30', submitted: false, submitted_at: null },
  });
  await json(page, '**/api/v1/me/work/**', {
    results: [TASK],
    next: null,
    previous: null,
    active_sprints: [],
    due_today_count: 1,
  });
}

/** Count of saved My Work copies, without creating the database if it is absent. */
async function savedCopies(page: Page): Promise<number> {
  return page.evaluate(async () => {
    const dbs = await indexedDB.databases();
    if (!dbs.some((d) => d.name === 'trueppm-pwa')) return 0;
    return new Promise<number>((resolve) => {
      const req = indexedDB.open('trueppm-pwa');
      req.onsuccess = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('myWorkSnapshot')) return resolve(0);
        const count = db.transaction('myWorkSnapshot').objectStore('myWorkSnapshot').count();
        count.onsuccess = () => resolve(count.result);
      };
      req.onerror = () => resolve(0);
    });
  });
}

/** Load `path` online, then reload once so the worker controls the page. */
async function loadWithWorker(page: Page, path: string): Promise<void> {
  await page.goto(path);
  await expect(page.getByText(TASK.name).first()).toBeVisible();
  await expect.poll(() => savedCopies(page)).toBe(1);
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  await page.reload();
  await expect
    .poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null))
    .toBe(true);
}

async function goOffline(page: Page): Promise<void> {
  await page.context().setOffline(true);
  // Registered last, so it beats every API mock: nothing under /api/ answers.
  await page.route('**/api/**', (route) => route.abort('internetdisconnected'));
  await page.evaluate(() => sessionStorage.setItem('e2e-offline', '1'));
}

async function goOnline(page: Page): Promise<void> {
  await page.unroute('**/api/**');
  await page.context().setOffline(false);
  await page.evaluate(() => sessionStorage.removeItem('e2e-offline'));
}

/** The offline marker: shell v2's status pill, shell v1's banner. */
async function expectOfflineMarker(page: Page, shell: Shell): Promise<void> {
  const marker = shell.v2
    ? page.getByTestId('shell2-status-slot')
    : page
        .getByRole('status')
        .filter({ hasText: /offline/i })
        .first();
  await expect(marker).toContainText(/offline/i);
}

for (const shell of SHELLS) {
  test.describe(`PWA offline shell (ADR-1523), ${shell.name}`, () => {
    test('cold offline launch: saved My Work, queue a time entry, reconnect, Synced', async ({
      page,
    }) => {
      const posts: unknown[] = [];
      let release = (): void => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      await setupSignedInMyWork(page, shell);
      await loadWithWorker(page, '/me/work');

      await goOffline(page);
      await page.reload();

      await expectOfflineMarker(page, shell);
      await expect(page.getByTestId('my-work-offline-copy')).toContainText('saved on this device');
      await expect(page.getByText(TASK.name).first()).toBeVisible();
      // No sign-in modal over the offline shell.
      await expect(page.getByRole('dialog')).toHaveCount(0);

      // Log time against the saved task: it waits on the device as Pending.
      await page.getByRole('button', { name: 'Log time · saves offline' }).click();
      const sheet = page.getByRole('dialog', { name: 'Log time' });
      // The one log time form: pick the task, then the time.
      await sheet.getByRole('option', { name: new RegExp(TASK.name) }).click();
      await sheet.getByRole('button', { name: /^30m$|^0\.5h$|^30 ?min$/ }).click();
      await sheet.getByRole('button', { name: /^Save / }).click();
      await expect(sheet).toHaveCount(0);
      await expect(page.getByTestId('outbox-badge-pending')).toBeVisible();

      // Reconnect: the API answers again, the replay is held so "syncing" shows.
      // The replay's route goes in BEFORE the network returns: the app sends the
      // queued entry as soon as it is back online and `/auth/me/` answers, and an
      // earlier mock would swallow that POST.
      await page.route(`**/api/v1/tasks/${TASK.id}/time-entries/`, async (route) => {
        posts.push(route.request().postDataJSON());
        await held;
        await route.fulfill({
          status: 201,
          contentType: 'application/json',
          body: JSON.stringify({
            id: 'entry-pwa-1',
            task: TASK.id,
            user: 1,
            minutes: 30,
            entry_date: '2026-11-30',
            note: '',
            source: 'manual',
            server_version: 1,
            created_at: '2026-11-30T10:00:00Z',
          }),
        });
      });
      await goOnline(page);
      await page.evaluate(() => window.dispatchEvent(new Event('online')));

      await expect.poll(() => posts.length).toBe(1);
      const syncing = shell.v2
        ? page.getByTestId('shell2-status-slot').filter({ hasText: /Syncing 1/ })
        : page.getByRole('status').filter({ hasText: 'Back online — syncing 1 change' });
      await expect(syncing).toBeVisible();
      release();
      await expect(page.getByTestId('outbox-badge-synced')).toBeVisible();
      expect(posts[0]).toMatchObject({ minutes: 30 });
    });

    test('an uncached view on a cold launch says so, and offers a way back', async ({ page }) => {
      await setupSignedInMyWork(page, shell);
      await loadWithWorker(page, '/me/work');
      await goOffline(page);

      await page.goto(`/projects/${PROJECT_ID}/schedule`);
      await expect(page.getByRole('heading', { name: 'This view isn’t cached' })).toBeVisible();
      // "Retry connection" is a working control: still offline, it reloads onto the same fallback.
      await page.getByRole('button', { name: 'Retry connection' }).click();
      await expect(page.getByRole('heading', { name: 'This view isn’t cached' })).toBeVisible();
      await page.getByRole('link', { name: 'Back to My Work' }).click();
      await expect(page.getByTestId('my-work-offline-copy')).toBeVisible();
      await expect(page.getByText(TASK.name).first()).toBeVisible();

      await page.context().setOffline(false);
    });

    test('opening the Home Screen icon (`/`) with no network shows the saved My Work', async ({
      page,
    }) => {
      await setupSignedInMyWork(page, shell);
      await loadWithWorker(page, '/me/work');
      await goOffline(page);

      await page.goto('/');
      await expect(page).toHaveURL(/\/me\/work$/);
      await expect(page.getByTestId('my-work-offline-copy')).toBeVisible();
      await expect(page.getByText(TASK.name).first()).toBeVisible();

      await page.context().setOffline(false);
    });

    test('"Retry connection" on an uncached view loads it once the network is back', async ({
      page,
    }) => {
      await setupSignedInMyWork(page, shell);
      await loadWithWorker(page, '/me/work');

      // The notification inbox: uncached offline, and its reads are few enough to
      // mock every one in its real shape once the network is back.
      await goOffline(page);
      await page.goto('/me/notifications');
      const fallback = page.getByRole('heading', { name: 'This view isn’t cached' });
      await expect(fallback).toBeVisible();

      // The network comes back.
      await goOnline(page);
      await setupSignedInMyWork(page, shell);
      await json(page, '**/api/v1/me/notification-settings/**', { dnd_enabled: false });

      await page.getByRole('button', { name: 'Retry connection' }).click();
      await expect(fallback).toHaveCount(0);
      await expect(page).toHaveURL(/\/me\/notifications$/);
      // The page rendered from its reads: heading up, loading done, no load error.
      await expect(page.getByRole('heading', { name: 'Notifications', level: 1 })).toBeVisible();
      await expect(page.getByRole('status', { name: 'Loading notifications' })).toHaveCount(0);
      await expect(page.getByRole('tablist', { name: 'Filter notifications' })).toBeVisible();
      // The empty inbox the mocked read returned, not a load error.
      await expect(page.getByText("You're all caught up")).toBeVisible();
    });
  });
}

test.describe('The timesheet offline (ADR-1810 §6)', () => {
  test('opens on a cold launch with the saved week, and keeps a cell typed there', async ({
    page,
  }) => {
    const shell = SHELLS[0];
    await setupSignedInMyWork(page, shell);
    // The server echoes the week asked for, so the entry always sits on its Monday.
    await page.route('**/api/v1/me/time-entries/**', (route) => {
      const monday = new URL(route.request().url()).searchParams.get('start') ?? '';
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          results: [
            {
              id: 'entry-saved-1',
              task: TASK.id,
              task_short_id: TASK.short_id,
              task_name: TASK.name,
              project: PROJECT_ID,
              project_code: 'PRJ',
              project_name: TASK.project_name,
              minutes: 90,
              entry_date: monday,
              note: '',
              source: 'manual',
              category: 'task',
              server_version: 1,
              created_at: '2026-11-30T10:00:00Z',
            },
          ],
          totals: { by_day: {}, by_cell: {}, today_minutes: 0, week_minutes: 90 },
          submission: { week_start: monday, submitted: false, submitted_at: null },
        }),
      });
    });
    await loadWithWorker(page, '/me/work');
    await page.goto('/me/timesheet');
    const cell = page
      .getByRole('grid', { name: 'Weekly timesheet' })
      .getByRole('row')
      .filter({ hasText: TASK.name })
      .getByRole('gridcell')
      .nth(0)
      .locator('input');
    await expect(cell).toHaveValue('1:30');

    await goOffline(page);
    await page.goto('/me/timesheet');
    await expect(page.getByTestId('timesheet-offline-copy')).toContainText('saved on this device');
    await expect(cell).toHaveValue('1:30');

    await cell.fill('2');
    await cell.press('Enter');
    await expect(page.getByTestId('timesheet-offline-pill')).toContainText('· 1');
    await page.reload();
    await expect(cell).toHaveValue('2:00');

    await page.context().setOffline(false);
  });
});

test.describe('PWA offline shell (ADR-1523), shell v2 contributor home', () => {
  const shell = SHELLS[0];

  test('a contributor who only ever opened Home has a saved copy offline', async ({ page }) => {
    await setupSignedInMyWork(page, shell);
    await page.goto('/home');
    await expect(page.getByRole('region', { name: 'My Work' })).toBeVisible();
    await loadWithWorker(page, '/home');
    await goOffline(page);

    await page.goto('/');
    await expect(page.getByTestId('my-work-offline-copy')).toBeVisible();
    await expect(page.getByText(TASK.name).first()).toBeVisible();

    await page.context().setOffline(false);
  });
});
