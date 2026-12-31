import { test, expect, type Page } from './fixtures/coverage';
import { expectNoA11yViolations, setupAuth, setupApiMocks, setupCatchAll } from './fixtures';
import { setupTaskStore } from './fixtures/task-store';

/**
 * The backlog actions of the shell v2 Board (#4758): quick capture, File under… and
 * Schedule…. Each is asserted on the wire, because a phase move that only looks done is
 * the defect File under fixes: the server ignores `parent_id` on a task PATCH.
 */

const PID = 'e2e-board2-backlog-0000-0000-000000004758';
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
  can_edit: true,
  can_delete: true,
};
const TASKS = [
  {
    ...shape,
    id: 'phase-1',
    wbs_path: '1',
    name: 'Mobile',
    is_summary: true,
    parent_id: null,
    status: 'IN_PROGRESS',
  },
  {
    ...shape,
    id: 'c1',
    wbs_path: '1.1',
    name: 'Write brief',
    parent_id: 'phase-1',
    status: 'NOT_STARTED',
  },
  {
    ...shape,
    id: 'i1',
    wbs_path: '2',
    name: 'Offline receipts',
    parent_id: null,
    status: 'BACKLOG',
  },
  { ...shape, id: 'i2', wbs_path: '3', name: 'Share sheet', parent_id: null, status: 'BACKLOG' },
];

async function open(page: Page) {
  await page.addInitScript(() => {
    localStorage.setItem('trueppm.featureFlags', JSON.stringify({ shell_v2: true }));
  });
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, {
    projects: [
      { id: PID, name: 'Aurora', description: '', start_date: '2026-04-01', calendar: 'default' },
    ],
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
  // The backlog pane is saved open, so the spec starts on it.
  await page.route(`**/api/v1/projects/${PID}/views/`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        views: [],
        lens: 'unified',
        seeded_lens: null,
        seed_line: null,
        lens_offer: null,
        landing: null,
        last_layouts: {},
        sprint_cards_seen: [],
        board_prefs: { backlog_open: true },
      }),
    }),
  );
  const store = await setupTaskStore(page, { tasks: TASKS });
  await page.goto(`/projects/${PID}/board`);
  const pane = page.getByTestId('board2-backlog');
  await expect(pane.getByText('Offline receipts')).toBeVisible({ timeout: 15_000 });
  return { store, pane };
}

async function cardAction(page: Page, card: string, ...items: string[]) {
  await page.getByRole('button', { name: `Actions for ${card}` }).click();
  for (const name of items) await page.getByRole('menuitem', { name }).click();
}

test('captures an idea, files one under a phase and schedules another', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const { store, pane } = await open(page);
  const reparents: unknown[] = [];
  await page.route('**/api/v1/projects/*/tasks/*/reparent/', async (route) => {
    reparents.push(route.request().postDataJSON());
    store.updateRow('i1', (row) => ({ ...row, parent_id: 'phase-1' }));
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ updated: [], warning: null }),
    });
  });

  const capture = pane.getByRole('textbox', { name: 'Capture a backlog idea' });
  await capture.fill('Spike auth provider');
  await capture.press('Enter');
  await expect(pane.getByText('Spike auth provider')).toBeVisible();
  await expect(capture).toHaveValue('');
  expect(store.creates[0]).toMatchObject({ status: 'BACKLOG', duration: 0 });

  await page.getByRole('button', { name: 'Actions for Offline receipts' }).click();
  await page.getByRole('menuitem', { name: 'File under…' }).click();
  await expectNoA11yViolations(page, testInfo);
  await page.getByRole('menuitem', { name: 'Mobile' }).click();
  await expect(pane.getByText('Offline receipts')).toHaveCount(0);
  await expect(
    page.getByTestId('board2-cell-NOT_STARTED').getByText('Offline receipts'),
  ).toBeVisible();
  // The client adds `surface` to a write body, so match the field that matters.
  expect(reparents).toEqual([expect.objectContaining({ new_parent_id: 'phase-1' })]);
  expect(store.patches[0]).toMatchObject({ status: 'NOT_STARTED' });
  expect(store.patches[0]).not.toHaveProperty('parent_id');

  await cardAction(page, 'Share sheet', 'Schedule…');
  await page
    .getByRole('dialog')
    .getByRole('button', { name: /^Add to/ })
    .click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(pane.getByText('Share sheet')).toHaveCount(0);
  expect(store.patches[1]).toMatchObject({ status: 'NOT_STARTED' });
  expect(store.patches[1]).toHaveProperty('planned_start');
});

test('a refused File under leaves the idea where it was and says why', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const { store, pane } = await open(page);
  await page.route('**/api/v1/projects/*/tasks/*/reparent/', (route) =>
    route.fulfill({
      status: 400,
      contentType: 'application/json',
      body: JSON.stringify({
        code: 'summary_start_link',
        detail: '“Mobile” drives “Release” (SS), so it cannot hold tasks.',
      }),
    }),
  );

  await cardAction(page, 'Offline receipts', 'File under…', 'Mobile');

  await expect(page.getByText('drives “Release” (SS)')).toBeVisible();
  await expect(pane.getByText('Offline receipts')).toBeVisible();
  expect(store.patches).toEqual([]);
});
