import { test, expect, type Page } from './fixtures/coverage';
import type { WebSocketRoute } from '@playwright/test';
import { setupAuth, setupApiMocks, setupCatchAll } from './fixtures';
import { setupTaskStore, type TaskRow } from './fixtures/task-store';

/**
 * Two people on one Board (#1306): client A moves a card and client B sees it
 * move without a reload. Each client is its own browser context with its own
 * mocked API; the test plays the server, committing A's write into B's store and
 * then sending B the `task_updated` frame the API broadcasts for it.
 */

const PID = 'e2e-board-live-00000000-0000-0000-0000-000000001306';
const PEER = 'e2e-peer-user';
const PROJECTS = [
  {
    id: PID,
    name: 'Live Board Project',
    description: '',
    start_date: '2026-04-01',
    calendar: 'default',
  },
];

const shape = {
  early_start: '2026-04-05',
  early_finish: '2026-04-10',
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
const card = (n: number, name: string, status: string) => ({
  ...shape,
  id: `c${n}`,
  wbs_path: `1.${n}`,
  name,
  parent_id: 'phase-1',
  status,
});
const TASKS: TaskRow[] = [
  {
    ...shape,
    id: 'phase-1',
    wbs_path: '1',
    name: 'Discovery',
    is_summary: true,
    parent_id: null,
    status: 'IN_PROGRESS',
  },
  card(1, 'Write brief', 'NOT_STARTED'),
  card(2, 'Interview users', 'IN_PROGRESS'),
];

async function openBoard(page: Page) {
  await page.addInitScript(() =>
    localStorage.setItem('trueppm.featureFlags', JSON.stringify({ shell_v2: true })),
  );
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, {
    projects: PROJECTS,
    projectId: PID,
    tasks: TASKS,
    statusSummary: { task_count: TASKS.length },
  });
  await page.route('**/api/v1/programs/', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ count: 0, next: null, previous: null, results: [] }),
    }),
  );
  const store = await setupTaskStore(page, { tasks: TASKS });
  const socket: { current?: WebSocketRoute } = {};
  await page.routeWebSocket('**/ws/v1/projects/**', (ws) => {
    socket.current = ws;
  });
  await page.goto(`/projects/${PID}/board`);
  await expect(page.getByTestId('board2')).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => socket.current !== undefined).toBe(true);
  return { store, socket };
}

const column = (page: Page, name: string) =>
  page.getByRole('list', { name: `${name} in Discovery` });

test.describe('live board collaboration (#1306)', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("a peer's card move reaches a second client without a reload, mid-drag", async ({
    page,
    browser,
    baseURL,
  }) => {
    const otherContext = await browser.newContext({
      baseURL,
      viewport: { width: 1440, height: 900 },
    });
    const pageB = await otherContext.newPage();
    const a = await openBoard(page);
    const b = await openBoard(pageB);
    await expect(column(pageB, 'In Progress').getByText('Write brief')).toHaveCount(0);

    // B is part-way through moving another card when A's move lands.
    await pageB.locator('[data-board2-card="c2"]').focus();
    await pageB.keyboard.press('Space');
    await pageB.keyboard.press('ArrowRight');

    // A moves "Write brief" one column to the right.
    await page.locator('[data-board2-card="c1"]').focus();
    await page.keyboard.press('Space');
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('Space');
    await expect.poll(() => a.store.patches.length).toBe(1);
    expect(a.store.patches[0]).toMatchObject({ status: 'IN_PROGRESS' });

    // The server commits it, then tells B's project channel which fields moved.
    let listReads = 0;
    pageB.on('request', (request) => {
      if (request.method() === 'GET' && new URL(request.url()).pathname === '/api/v1/tasks/') {
        listReads += 1;
      }
    });
    b.store.updateRow('c1', (row) => ({ ...row, status: 'IN_PROGRESS', server_version: 2 }));
    b.socket.current?.send(
      JSON.stringify({
        protocol_version: 1,
        event_type: 'task_updated',
        payload: {
          id: 'c1',
          changed_fields: ['actual_start', 'status'],
          version: 2,
          actor_id: PEER,
        },
        seq: 1,
      }),
    );

    await expect(column(pageB, 'In Progress').getByText('Write brief')).toBeVisible();
    // Only the moved row and its phase were read back (#4950).
    expect(listReads).toBe(0);

    // B's own move was not disturbed: dropping the held card still lands it.
    await pageB.keyboard.press('Space');
    await expect.poll(() => b.store.patches.length).toBe(1);
    expect(b.store.patches[0]).toMatchObject({ status: 'REVIEW' });
    await expect(column(pageB, 'Review').getByText('Interview users')).toBeVisible();
    await expect(column(pageB, 'In Progress').getByText('Write brief')).toBeVisible();

    await otherContext.close();
  });
});
