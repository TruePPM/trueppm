/**
 * PWA outbox on My Work (ADR-1523 §6, #1427/#1428).
 *
 * Golden path: the user is on My Work, connectivity drops, they log time through
 * "Log time · saves offline", the row shows Pending, the page is RELOADED while
 * still offline (surviving a reload is the point of the outbox) and the entry is
 * still Pending; on reconnect the banner reads "Back online — syncing 1 change…",
 * the replay carries the Idempotency-Key minted when the entry was queued, and the
 * row flips to Synced. The same for an offline check-off, whose replay carries
 * X-Base-Version. Error state: the replay is refused (403) and the change lands in
 * "Offline changes that weren't saved", where Discard drops it and "Try again"
 * sends it at once while online, under a new key. Empty state: nothing queued, so
 * no badge, no panel.
 *
 * Connectivity is simulated in the page (`navigator.onLine` is a flag the spec
 * flips, kept in sessionStorage so it survives a reload, plus the
 * `online`/`offline` events) so the app stays loaded and the mocked API keeps
 * answering: what is under test is the outbox, not the worker.
 */
import { test, expect } from './fixtures/coverage';
import { setupCatchAll } from './fixtures';
import { pinShellV1 } from './fixtures/shell-pin';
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
  /** The Idempotency-Key header of each of those POSTs, in order. */
  keys: (string | undefined)[];
  /** Headers of each PATCH /tasks/:id/ (the status replay). */
  patches: { body: Record<string, unknown>; headers: Record<string, string> }[];
  /** Resolve to let a held time-entry POST answer (see `holdPosts`). */
  release: () => void;
}

interface SetupOptions {
  /** Refuse every time-entry POST with a 403. */
  refuse?: boolean;
  /** Refuse only the first time-entry POST with a 403. */
  refuseFirst?: boolean;
  /** Hold each time-entry POST until `release()`, so a transient state can be seen. */
  holdPosts?: boolean;
  tasks?: unknown[];
}

async function setup(page: Page, opts: SetupOptions = {}): Promise<Setup> {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const state: Setup = { posts: [], keys: [], patches: [], release: () => release() };
  await page.addInitScript(() => {
    const w = window as unknown as { __online: boolean };
    w.__online = sessionStorage.getItem('e2e-online') !== '0';
    Object.defineProperty(navigator, 'onLine', {
      get: () => w.__online,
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
  // Every endpoint the shell and My Work read, in its real shape (the catch-all's
  // list envelope is wrong for the object-shaped ones).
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
  await json(page, '**/api/v1/me/time-entries/**', {
    results: [],
    totals: { by_day: {}, by_cell: {}, today_minutes: 0, week_minutes: 0 },
    submission: { week_start: '2026-11-30', submitted: false, submitted_at: null },
  });
  await page.route(`**/api/v1/tasks/${TASK_ID}/`, async (route) => {
    if (route.request().method() !== 'PATCH') {
      await route.fallback();
      return;
    }
    state.patches.push({
      body: route.request().postDataJSON() as Record<string, unknown>,
      headers: route.request().headers(),
    });
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ id: TASK_ID, name: TASK.name, status: 'COMPLETE', server_version: 5 }),
    });
  });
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
    state.keys.push(route.request().headers()['idempotency-key']);
    if (opts.holdPosts) await gate;
    if (opts.refuse || (opts.refuseFirst && state.posts.length === 1)) {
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
    sessionStorage.setItem('e2e-online', on ? '1' : '0');
    window.dispatchEvent(new Event(on ? 'online' : 'offline'));
  }, online);
}

/** Open the offline sheet, log 30 minutes against the only task, and save. */
async function logHalfHourOffline(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Log time · saves offline' }).click();
  const sheet = page.getByRole('dialog', { name: 'Log time' });
  await expect(sheet).toBeVisible();
  // The one log time form: pick the task, then the time.
  await sheet.getByRole('option', { name: new RegExp(TASK.name) }).click();
  await sheet.getByRole('button', { name: /^30m$|^0\.5h$|^30 ?min$/ }).click();
  await sheet.getByRole('button', { name: /^Save / }).click();
  await expect(sheet).toHaveCount(0);
}

test.describe('PWA outbox on My Work (ADR-1523 §6)', () => {
  // These assert the v1 banner. Shell v2's status pill is covered below and in
  // pwa-offline.spec.ts, so the pin keeps both shells tested whatever the default is.
  test.beforeEach(({ page }) => pinShellV1(page));

  test('a time entry queued offline survives a reload and syncs on reconnect, Pending to Synced', async ({
    page,
  }) => {
    const server = await setup(page, { holdPosts: true });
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

    // A reload while still offline: an in-memory queue would be gone here.
    await page.reload();
    await expect(page.getByText(TASK.name).first()).toBeVisible();
    await expect(page.getByTestId('outbox-badge-pending')).toBeVisible();
    expect(server.posts).toHaveLength(0);

    await setConnectivity(page, true);
    await expect.poll(() => server.posts.length).toBe(1);
    // The POST is held, so the reconnect state is observable before it settles.
    await expect(
      page.getByRole('status').filter({ hasText: 'Back online — syncing 1 change made offline' }),
    ).toBeVisible();
    server.release();
    expect(server.posts[0]).toMatchObject({ minutes: 30 });
    // The key minted when the entry was queued rides on the replay.
    expect(server.keys[0]).toMatch(/^[0-9a-z-]{8,}$/);
    await expect(page.getByTestId('outbox-badge-synced')).toBeVisible();
    await expect(page.getByTestId('outbox-badge-pending')).toHaveCount(0);
    await expect(page.getByTestId('offline-changes-panel')).toHaveCount(0);
    await expect(page.getByRole('status').filter({ hasText: 'Back online' })).toHaveCount(0);
  });

  test('an offline check-off is queued, survives a reload, and replays with X-Base-Version', async ({
    page,
  }) => {
    const server = await setup(page);
    await page.goto('/me/work');
    await expect(page.getByText(TASK.name).first()).toBeVisible();

    await setConnectivity(page, false);
    await page.getByRole('button', { name: `Mark ${TASK.name} complete` }).click();
    await expect(page.getByTestId('outbox-badge-pending')).toBeVisible();
    await page.reload();
    await expect(page.getByTestId('outbox-badge-pending')).toBeVisible();
    expect(server.patches).toHaveLength(0);

    await setConnectivity(page, true);
    await expect.poll(() => server.patches.length).toBe(1);
    expect(server.patches[0].body).toEqual({ status: 'COMPLETE' });
    expect(server.patches[0].headers['x-base-version']).toBe(String(TASK.server_version));
    await expect(page.getByTestId('outbox-badge-synced')).toBeVisible();
    await expect(page.getByTestId('outbox-badge-pending')).toHaveCount(0);
  });

  test('"Try again" while online sends a refused entry at once, under a new key', async ({
    page,
  }) => {
    const server = await setup(page, { refuseFirst: true });
    await page.goto('/me/work');
    await expect(page.getByText(TASK.name).first()).toBeVisible();

    await setConnectivity(page, false);
    await logHalfHourOffline(page);
    await setConnectivity(page, true);
    const panel = page.getByTestId('offline-changes-panel');
    await expect(panel).toContainText('You no longer have access to this project.');

    // No connectivity change and no reload: the click alone must send it.
    await panel.getByRole('button', { name: 'Try again' }).click();
    await expect.poll(() => server.posts.length).toBe(2);
    // The server replays its cached 403 for a key it still holds, so a retry of a
    // refused entry must not reuse it.
    expect(server.keys[1]).toBeTruthy();
    expect(server.keys[1]).not.toBe(server.keys[0]);
    await expect(page.getByTestId('outbox-badge-synced')).toBeVisible();
    await expect(panel).toHaveCount(0);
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

/** Monday of the week holding `date`, and `date` itself, as local ISO days. */
function isoDays(date: Date): { day: string; monday: string } {
  const iso = (d: Date) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const monday = new Date(date);
  monday.setDate(date.getDate() - ((date.getDay() + 6) % 7));
  return { day: iso(date), monday: iso(monday) };
}

/** One entry as `GET /me/time-entries/` lists it. */
function weekEntry(id: string, minutes: number, day: string) {
  return {
    id,
    task: TASK_ID,
    task_short_id: TASK.short_id,
    task_name: TASK.name,
    project: PROJECT_ID,
    project_code: 'PRJ',
    project_name: TASK.project_name,
    minutes,
    entry_date: day,
    note: '',
    source: 'manual',
    category: 'task',
    server_version: 1,
    created_at: '2026-11-07T10:00:00Z',
  };
}

/**
 * A server that keeps entries by the id the device sent, as ADR-1810 §5 has it: the same
 * id a second time returns the entry it already has. `loseFirst` saves the first POST and
 * drops its answer.
 */
async function entryServer(page: Page, day: string, opts: { loseFirst?: boolean } = {}) {
  const entries = new Map<string, ReturnType<typeof weekEntry>>();
  const postedIds: string[] = [];
  await page.route('**/api/v1/me/time-entries/**', (route) => {
    const results = [...entries.values()];
    const total = results.reduce((sum, e) => sum + e.minutes, 0);
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        results,
        totals: {
          by_day: { [day]: total },
          by_cell: { [`${TASK_ID}|${day}`]: total },
          today_minutes: total,
          week_minutes: total,
        },
        submission: {
          week_start: isoDays(new Date()).monday,
          submitted: false,
          submitted_at: null,
        },
      }),
    });
  });
  await page.route(`**/api/v1/tasks/${TASK_ID}/time-entries/`, async (route) => {
    const body = route.request().postDataJSON() as {
      id: string;
      minutes: number;
      entry_date: string;
    };
    postedIds.push(body.id);
    const known = entries.get(body.id);
    if (!known) entries.set(body.id, weekEntry(body.id, body.minutes, body.entry_date));
    if (opts.loseFirst && postedIds.length === 1) {
      await route.abort('connectionreset');
      return;
    }
    await route.fulfill({
      status: known ? 200 : 201,
      contentType: 'application/json',
      body: JSON.stringify({
        id: body.id,
        task: TASK_ID,
        user: 1,
        minutes: body.minutes,
        entry_date: body.entry_date,
        note: '',
        source: 'manual',
        server_version: 1,
        created_at: '2026-11-07T10:00:00Z',
      }),
    });
  });
  return { entries, postedIds };
}

test.describe('Time logged offline is sent once (ADR-1810 §6)', () => {
  test.beforeEach(({ page }) => pinShellV1(page));

  const { day } = isoDays(new Date());
  const todayIndex = (new Date().getDay() + 6) % 7;

  test('a timesheet cell typed offline survives a reload and is sent once', async ({ page }) => {
    // Due today, so the week has a row for it with nothing logged yet.
    await setup(page, { tasks: [{ ...TASK, due: day }] });
    const server = await entryServer(page, day);
    await page.goto('/me/timesheet');
    const cell = page
      .getByRole('grid', { name: 'Weekly timesheet' })
      .getByRole('row')
      .filter({ hasText: TASK.name })
      .getByRole('gridcell')
      .nth(todayIndex)
      .locator('input');
    await expect(page.getByRole('grid', { name: 'Weekly timesheet' })).toBeVisible();
    await setConnectivity(page, false);
    await cell.fill('1:30');
    await cell.press('Enter');
    await expect(page.getByTestId('timesheet-offline-pill')).toContainText('· 1');

    await page.reload();
    await expect(cell).toHaveValue('1:30');
    expect(server.postedIds).toHaveLength(0);

    await setConnectivity(page, true);
    await expect.poll(() => server.postedIds.length).toBe(1);
    await expect(page.getByTestId('timesheet-offline-pill')).toHaveCount(0);
    // The server's copy and the device's are one entry, not two.
    await expect(cell).toHaveValue('1:30');
    await expect(page.getByLabel('Week total 1:30')).toBeVisible();
    expect(server.postedIds).toHaveLength(1);
  });

  test('a request that landed but got no answer is repeated under its id: one entry', async ({
    page,
  }) => {
    await setup(page);
    const server = await entryServer(page, day, { loseFirst: true });
    await page.goto('/me/work');
    await expect(page.getByText(TASK.name).first()).toBeVisible();
    await setConnectivity(page, false);
    await logHalfHourOffline(page);
    await setConnectivity(page, true);

    await expect.poll(() => server.postedIds.length, { timeout: 15_000 }).toBe(2);
    await expect(page.getByTestId('outbox-badge-synced')).toBeVisible();
    expect(server.postedIds[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(server.postedIds[1]).toBe(server.postedIds[0]);
    expect(server.entries.size).toBe(1);
  });

  test('time that waited 8 days asks, beside what is already logged, and keeps its id', async ({
    page,
  }) => {
    await setup(page);
    const server = await entryServer(page, day);
    server.entries.set('already', weekEntry('already', 45, day));
    // Saved by the previous version of the app: the upgrade has to keep it.
    await page.route('**/seed.html', (route) =>
      route.fulfill({ contentType: 'text/html', body: '<title>seed</title>' }),
    );
    await page.goto('/seed.html');
    const entryId = '0b9c2f9e-5d53-4a51-9d6c-3f6f6f1f0a01';
    await page.evaluate(
      async ({ id, taskId, name, entryDate }) => {
        await new Promise<void>((resolve, reject) => {
          const open = indexedDB.open('trueppm-pwa', 2);
          open.onupgradeneeded = () => {
            open.result.createObjectStore('myWorkSnapshot', { keyPath: 'key' });
            open.result.createObjectStore('outbox', { keyPath: 'id' });
          };
          open.onerror = () => reject(new Error('seed failed'));
          open.onsuccess = () => {
            const db = open.result;
            const tx = db.transaction('outbox', 'readwrite');
            tx.objectStore('outbox').put({
              id,
              kind: 'log_time',
              userId: 'e2e-user',
              createdAt: Date.now() - 8 * 24 * 60 * 60 * 1000,
              state: 'pending',
              attempts: 0,
              payload: {
                entryId: id,
                taskId,
                taskName: name,
                minutes: 120,
                entryDate,
                note: '',
                idempotencyKey: 'seeded-key',
              },
            });
            tx.oncomplete = () => {
              db.close();
              resolve();
            };
          };
        });
      },
      { id: entryId, taskId: TASK_ID, name: TASK.name, entryDate: day },
    );

    await page.goto('/me/work');
    const panel = page.getByTestId('offline-changes-panel');
    await expect(panel).toContainText(`Log 2:00 on ${TASK.name}`);
    await expect(panel).toContainText('Not sent');
    await expect(panel.getByTestId('offline-already-logged')).toContainText('0:45');
    expect(server.postedIds).toHaveLength(0);

    await panel.getByRole('button', { name: 'Send anyway' }).click();
    await expect.poll(() => server.postedIds).toEqual([entryId]);
    await expect(panel).toHaveCount(0);
  });
});

test.describe('Shell v2 status slot carries the offline states (#5244)', () => {
  const slot = (page: Page) => page.getByTestId('shell2-status-slot');
  const useShellV2 = (page: Page) =>
    page.addInitScript(() => {
      localStorage.setItem('trueppm.featureFlags', JSON.stringify({ shell_v2: true }));
    });

  test('offline, syncing and synced, with the outbox count, in the one pill', async ({ page }) => {
    await useShellV2(page);
    const server = await setup(page, { holdPosts: true });
    await page.goto('/me/work');
    await expect(page.getByText(TASK.name).first()).toBeVisible();
    await expect(slot(page)).toHaveAttribute('data-kind', 'synced');

    await setConnectivity(page, false);
    await logHalfHourOffline(page);
    await expect(slot(page)).toHaveAttribute('data-kind', 'offline');
    await expect(slot(page)).toContainText('Offline · 1 change pending');
    // The live region announces the discrete state, not the counter.
    await expect(
      page.getByRole('status').filter({ hasText: 'You are offline. Changes will sync' }),
    ).toBeAttached();

    await setConnectivity(page, true);
    await expect.poll(() => server.posts.length).toBe(1);
    await expect(slot(page)).toHaveAttribute('data-kind', 'syncing');
    server.release();
    await expect(slot(page)).toHaveAttribute('data-kind', 'synced');
  });

  test('a phone user sees the offline state in the pill (#5246)', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await useShellV2(page);
    await setup(page);
    await page.goto('/me/work');
    await expect(page.getByText(TASK.name).first()).toBeVisible();

    await setConnectivity(page, false);
    await expect(slot(page)).toBeInViewport({ ratio: 1 });
    await expect(slot(page)).toContainText('Offline');
  });

  test('a refused offline change is named in the pill once back online', async ({ page }) => {
    await useShellV2(page);
    await setup(page, { refuse: true });
    await page.goto('/me/work');
    await expect(page.getByText(TASK.name).first()).toBeVisible();

    await setConnectivity(page, false);
    await logHalfHourOffline(page);
    await setConnectivity(page, true);
    await expect(slot(page)).toHaveAttribute('data-kind', 'offline-unsaved');
    await expect(slot(page)).toContainText('1 offline change not saved');
  });
});
