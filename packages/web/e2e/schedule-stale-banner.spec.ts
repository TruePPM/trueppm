/**
 * A failed schedule recalculation stays visible after a reload, and clears on the
 * next success (#4831, #5186).
 *
 * The live `task_run_failed` frame only ever reached the tab connected when it
 * fired; the persisted `schedule_failed_at` on the project detail is what a
 * reload, a later visit, or a teammate reads. So this spec never sends a failure
 * frame at all: the banner must come from the detail alone, survive `reload()`,
 * and leave once a successful run clears the marker and the socket's success
 * handler re-reads the project.
 *
 * The detail mock is stateful (`state.failedAt`) so the re-read after the success
 * frame serves the cleared value, as a real server would; a stateless mock would
 * keep serving the old marker and the clear-on-success assertion could never pass.
 */
import { test, expect, type WebSocketRoute } from './fixtures/coverage';
import { setupAuth, setupApiMocks, setupCatchAll } from './fixtures';

const PROJECT_ID = 'e2e-stale-0000-0000-0000-000000004831';
const BASE_URL = `/projects/${PROJECT_ID}/schedule`;
const FAILED_AT = '2026-12-01T10:00:00Z';
const ENGINE_MESSAGE =
  'Task "Build" has an SS link from a summary task, which cannot be scheduled.';

const PROJECT = {
  id: PROJECT_ID,
  name: 'Stale Project',
  description: '',
  start_date: '2026-09-01',
  calendar: 'default',
};

const TASKS = [
  {
    id: 's-build',
    wbs_path: '1',
    name: 'Build',
    early_start: '2026-09-01',
    early_finish: '2026-09-04',
    planned_start: '2026-09-01',
    duration: 4,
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

async function setup(page: import('@playwright/test').Page, selfRole: number) {
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, {
    projects: [PROJECT],
    projectId: PROJECT_ID,
    tasks: TASKS,
    selfRole,
  });
  const state: {
    failedAt: string | null;
    runReads: number;
    detailReads: number;
    /** A server write that lands after the frame: applied once this many more reads are served. */
    pendingWrite: { value: string | null; afterReads: number } | null;
  } = {
    failedAt: FAILED_AT,
    runReads: 0,
    detailReads: 0,
    pendingWrite: null,
  };
  // Registered after setupApiMocks so they win (Playwright matches in reverse order).
  await page.route(`**/api/v1/projects/${PROJECT_ID}/`, async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    state.detailReads += 1;
    const served = state.failedAt;
    if (state.pendingWrite) {
      state.pendingWrite.afterReads -= 1;
      if (state.pendingWrite.afterReads <= 0) {
        state.failedAt = state.pendingWrite.value;
        state.pendingWrite = null;
      }
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ...PROJECT,
        can_author: true,
        can_undo_batch_operations: true,
        can_subscribe_live: true,
        recalculated_at: '2026-11-30T09:00:00Z',
        schedule_failed_at: served,
      }),
    });
  });
  await page.route(`**/api/v1/projects/${PROJECT_ID}/scheduler-runs/**`, async (route) => {
    state.runReads += 1;
    const results = [
      {
        id: 'run-failed',
        status: 'failed',
        progress_pct: 0,
        progress_msg: '',
        result_summary: null,
        error_detail: ENGINE_MESSAGE,
        initiated_by_username: null,
        created_at: FAILED_AT,
        started_at: FAILED_AT,
        completed_at: FAILED_AT,
      },
    ];
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ count: 1, next: null, previous: null, results }),
    });
  });
  return state;
}

function sendFrames(
  socket: WebSocketRoute,
  frames: readonly (readonly [string, Record<string, unknown>])[],
) {
  for (const [eventType, payload] of frames) {
    socket.send(JSON.stringify({ protocol_version: 1, event_type: eventType, payload, seq: null }));
  }
}

async function connectedSocket(page: import('@playwright/test').Page) {
  let socket: WebSocketRoute | undefined;
  await page.routeWebSocket('**/ws/v1/projects/**', (ws) => {
    socket = ws;
  });
  return async () => {
    await expect.poll(() => socket !== undefined, { timeout: 10_000 }).toBe(true);
    if (!socket) throw new Error('expected the project WebSocket to have connected');
    return socket;
  };
}

/**
 * The toolbar's create button, drawn only once the project detail has answered
 * `can_author` — so it proves the page read the detail the banner comes from, and
 * a banner's absence beside it is a real absence.
 */
const detailLoaded = (page: import('@playwright/test').Page) =>
  page.getByTestId('schedule-v2-add-task');

test.describe('Schedule stale-dates banner (#4831, #5186)', () => {
  test('an Admin sees the persisted failure and its reason after a reload, and it clears on success', async ({
    page,
  }) => {
    const state = await setup(page, 300);
    let socket: WebSocketRoute | undefined;
    await page.routeWebSocket('**/ws/v1/projects/**', (ws) => {
      socket = ws;
    });

    await page.goto(BASE_URL);
    const banner = page.getByRole('status', { name: 'Schedule dates are out of date.' });
    await expect(banner).toBeVisible();
    await expect(page.getByTestId('schedule-stale-banner-detail')).toHaveText(
      `Reason: ${ENGINE_MESSAGE}`,
    );

    // No failure frame was ever sent: the reload has only the server's fact to go on.
    await page.reload();
    await expect(banner).toBeVisible();
    await expect(page.getByTestId('schedule-stale-banner-detail')).toHaveText(
      `Reason: ${ENGINE_MESSAGE}`,
    );

    // A later recalculation succeeds: the server clears the marker, and the
    // socket's success handler re-reads the project.
    await expect.poll(() => socket !== undefined, { timeout: 10_000 }).toBe(true);
    if (!socket) throw new Error('expected the project WebSocket to have connected');
    state.failedAt = null;
    for (const [eventType, payload] of [
      [
        'task_run_started',
        { task_run_id: 'run-ok', task_name: 'scheduling.recalculate', project_id: PROJECT_ID },
      ],
      ['task_run_completed', { task_run_id: 'run-ok', result_summary: null }],
    ] as const) {
      socket.send(
        JSON.stringify({ protocol_version: 1, event_type: eventType, payload, seq: null }),
      );
    }
    await expect(banner).toHaveCount(0);
    await expect(detailLoaded(page)).toBeVisible();
  });

  test('a Member is told the dates are stale but is never sent for the reason', async ({
    page,
  }) => {
    const state = await setup(page, 100);
    await page.goto(BASE_URL);
    await expect(
      page.getByRole('status', { name: 'Schedule dates are out of date.' }),
    ).toBeVisible();
    await expect(page.getByTestId('schedule-stale-banner-detail')).toHaveText(
      'A project admin can see why it failed.',
    );
    await expect(page.getByText(ENGINE_MESSAGE)).toHaveCount(0);
    expect(state.runReads).toBe(0);
  });

  // The server sends the frame BEFORE it writes schedule_failed_at, so the first
  // re-read after the frame still serves the old marker. The hook must keep
  // re-reading (bounded) until it agrees, with no reload.
  test('a failure frame that beats the marker write still raises the banner', async ({ page }) => {
    const state = await setup(page, 300);
    state.failedAt = null;
    const getSocket = await connectedSocket(page);
    await page.goto(BASE_URL);
    const banner = page.getByRole('status', { name: 'Schedule dates are out of date.' });
    await expect(detailLoaded(page)).toBeVisible();
    await expect(banner).toHaveCount(0);

    const socket = await getSocket();
    const readsBefore = state.detailReads;
    // The write lands only after the first re-read has been served the old value.
    state.pendingWrite = { value: FAILED_AT, afterReads: 1 };
    sendFrames(socket, [
      [
        'task_run_started',
        { task_run_id: 'run-bad', task_name: 'scheduling.recalculate', project_id: PROJECT_ID },
      ],
      ['task_run_failed', { task_run_id: 'run-bad', error_detail: '' }],
    ]);
    await expect(banner).toBeVisible();
    expect(state.detailReads - readsBefore).toBeGreaterThanOrEqual(2);
  });

  test('a success frame that beats the marker clear still drops the banner', async ({ page }) => {
    const state = await setup(page, 300);
    const getSocket = await connectedSocket(page);
    await page.goto(BASE_URL);
    const banner = page.getByRole('status', { name: 'Schedule dates are out of date.' });
    await expect(banner).toBeVisible();

    const socket = await getSocket();
    const readsBefore = state.detailReads;
    state.pendingWrite = { value: null, afterReads: 1 };
    sendFrames(socket, [
      [
        'task_run_started',
        { task_run_id: 'run-ok', task_name: 'scheduling.recalculate', project_id: PROJECT_ID },
      ],
      ['task_run_completed', { task_run_id: 'run-ok', result_summary: null }],
    ]);
    await expect(banner).toHaveCount(0);
    await expect(detailLoaded(page)).toBeVisible();
    expect(state.detailReads - readsBefore).toBeGreaterThanOrEqual(2);
  });
});
