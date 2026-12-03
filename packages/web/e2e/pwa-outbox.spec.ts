/**
 * PWA outbox on My Work (ADR-1523 §6, #1427/#1428).
 *
 * Golden path: the user is on My Work, connectivity drops, they log time through
 * "Log time · saves offline", the row shows Pending, and on reconnect the banner
 * reads "Back online — syncing 1 change…" and the row flips to Synced. Error
 * state: the replay is refused (403) and the change lands in "Offline changes that
 * weren't saved" with Discard. Empty state: nothing queued, so no badge, no panel.
 *
 * Connectivity is simulated in the page (`navigator.onLine` is a flag the spec
 * flips, plus the `online`/`offline` events) so the app stays loaded and the
 * mocked API keeps answering: what is under test is the outbox, not the worker.
 */
import { test, expect } from './fixtures/coverage';
import { setupCatchAll } from './fixtures';
import type { Page } from '@playwright/test';

const PROJECT_ID = 'proj-outbox-aaaa';
const TASK_ID = 'task-outbox-bbbb';
const TASK = {
  id: TASK_ID,
  short_id: 'PRJ-02b',
  name: 'Pour the west footing',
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
  url: `/projects/${PROJECT_ID}/schedule?task=${TASK_ID}`,
};

async function json(page: Page, glob: string, body: unknown): Promise<void> {
  await page.route(glob, (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) }),
  );
}

interface Setup {
  /** Bodies the server received on POST /tasks/:id/time-entries/. */
  posts: Record<string, unknown>[];
}

async function setup(page: Page, opts: { refuse?: boolean; tasks?: unknown[] } = {}): Promise<Setup> {
  const state: Setup = { posts: [] };
  await page.addInitScript(() => {
    (window as unknown as { __online: boolean }).__online = true;
    Object.defineProperty(navigator, 'onLine', {
      get: () => (window as unknown as { __online: boolean }).__online,
      configurable: true,
    });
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
  const tasks = opts.tasks ?? [TASK];
  await json(page, '**/api/v1/me/work/**', {
    results: tasks,
    next: null,
    previous: null,
    active_sprints: [],
    due_today_count: tasks.length,
  });
  await page.route('**/api/v1/me/timer/', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ active: false }),
    }),
  );
  await page.route(`**/api/v1/tasks/${TASK_ID}/time-entries/`, async (route) => {
    state.posts.push(route.request().postDataJSON() as Record<string, unknown>);
    if (opts.refuse) {
      await route.fulfill({
        status: 403,
        contentType: 'application/json',
        body: JSON.stringify({ detail: 'You no longer have access to this project.' }),
      });
      return;
    }
    await route.fulfill({
      status: 201,
      contentType: 'application/json',
      body: JSON.stringify({
        id: 'entry-outbox-1',
        task: TASK_ID,
        user: 1,
        minutes: 30,
        entry_date: '2026-11-07',
        note: '',
        source: 'manual',
        server_version: 1,
        created_at: '2026-11-07T10:00:00Z',
      }),
    });
  });
  return state;
}

async function setConnectivity(page: Page, online: boolean): Promise<void> {
  await page.evaluate((on) => {
    (window as unknown as { __online: boolean }).__online = on;
    window.dispatchEvent(new Event(on ? 'online' : 'offline'));
  }, online);
}

/** Open the offline sheet, log 30 minutes against the only task, and save. */
async function logHalfHourOffline(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Log time · saves offline' }).click();
  const sheet = page.getByRole('dialog', { name: 'Log time' });
  await expect(sheet).toBeVisible();
  await sheet.getByRole('button', { name: /^30m$|^0\.5h$|^30 ?min$/ }).click();
  await sheet.getByRole('button', { name: /^Save / }).click();
  await expect(sheet).toHaveCount(0);
}

test.describe('PWA outbox on My Work (ADR-1523 §6)', () => {
  test('a time entry queued offline syncs on reconnect and its row flips Pending to Synced', async ({
    page,
  }) => {
    const server = await setup(page);
    await page.goto('/me/work');
    await expect(page.getByText(TASK.name).first()).toBeVisible();
    // Empty state first: nothing queued means no badge and no dead-letter panel.
    await expect(page.getByTestId('outbox-badge-pending')).toHaveCount(0);
    await expect(page.getByTestId('offline-changes-panel')).toHaveCount(0);
    await expect(page.getByTestId('offline-log-time-cta')).toHaveCount(0);

    await setConnectivity(page, false);
    await expect(page.getByTestId('offline-log-time-cta')).toBeVisible();
    await logHalfHourOffline(page);
    await expect(page.getByTestId('outbox-badge-pending')).toBeVisible();
    expect(server.posts).toHaveLength(0);

    await setConnectivity(page, true);
    await expect.poll(() => server.posts.length).toBe(1);
    expect(server.posts[0]).toMatchObject({ minutes: 30 });
    await expect(page.getByTestId('outbox-badge-synced')).toBeVisible();
    await expect(page.getByTestId('outbox-badge-pending')).toHaveCount(0);
    await expect(page.getByTestId('offline-changes-panel')).toHaveCount(0);
  });

  test('a replay the server refuses is listed under offline changes that were not saved', async ({
    page,
  }) => {
    const server = await setup(page, { refuse: true });
    await page.goto('/me/work');
    await expect(page.getByText(TASK.name).first()).toBeVisible();

    await setConnectivity(page, false);
    await logHalfHourOffline(page);
    await expect(page.getByTestId('outbox-badge-pending')).toBeVisible();

    await setConnectivity(page, true);
    await expect.poll(() => server.posts.length).toBe(1);
    const panel = page.getByTestId('offline-changes-panel');
    await expect(panel).toBeVisible();
    await expect(panel).toContainText('You no longer have access to this project.');
    await expect(page.getByTestId('outbox-badge-attention')).toBeVisible();

    await panel.getByRole('button', { name: 'Discard' }).click();
    await expect(panel).toHaveCount(0);
    await expect(page.getByTestId('outbox-badge-attention')).toHaveCount(0);
  });
});
