/**
 * Wave 10 — WIP-limit overload detection E2E (issue #232).
 *
 * Verifies the at-limit and over-limit chips render on the board column
 * headers, and that moving a task into a column over its WIP limit triggers
 * the confirm prompt.
 */
import { test, expect } from './fixtures/coverage';
import { setupAuth, setupApiMocks, setupCatchAll } from './fixtures';
import { boardColumn, openBoardOptions } from './fixtures/shell2';

const PROJECT_ID = 'e2e-wip-00000000-0000-0000-0000-000000000070';
const BASE_URL = `/projects/${PROJECT_ID}/board`;

const FIXTURE_PROJECTS = [
  {
    id: PROJECT_ID,
    name: 'WIP Project',
    description: '',
    start_date: '2026-04-01',
    calendar: 'default',
    methodology: 'HYBRID',
    agile_features: false,
    estimation_mode: 'open',
    server_version: 1,
  },
];

const FIXTURE_TASKS = [
  // Summary phase
  {
    id: 'phase-1',
    wbs_path: '1',
    name: 'Phase 1',
    early_start: '2026-04-01',
    early_finish: '2026-04-30',
    duration: 30,
    percent_complete: 0,
    is_critical: false,
    is_milestone: false,
    is_summary: true,
    parent_id: null,
    status: 'IN_PROGRESS',
    total_float: null,
    predecessor_count: 0,
    is_blocked: false,
    linked_risks_count: 0,
    linked_risks_max_severity: null,
    server_version: 1,
  },
  // Two leaves in IN_PROGRESS — wip_limit will be set to 1, so the column
  // is over-limit on initial load (count=2, limit=1).
  {
    id: 'task-a',
    wbs_path: '1.1',
    name: 'Wire telemetry',
    early_start: '2026-04-01',
    early_finish: '2026-04-05',
    duration: 5,
    percent_complete: 50,
    is_critical: false,
    is_milestone: false,
    is_summary: false,
    parent_id: 'phase-1',
    status: 'IN_PROGRESS',
    total_float: null,
    predecessor_count: 0,
    is_blocked: false,
    linked_risks_count: 0,
    linked_risks_max_severity: null,
    server_version: 1,
  },
  {
    id: 'task-b',
    wbs_path: '1.2',
    name: 'Calibrate sensors',
    early_start: '2026-04-06',
    early_finish: '2026-04-10',
    duration: 5,
    percent_complete: 25,
    is_critical: false,
    is_milestone: false,
    is_summary: false,
    parent_id: 'phase-1',
    status: 'IN_PROGRESS',
    total_float: null,
    predecessor_count: 0,
    is_blocked: false,
    linked_risks_count: 0,
    linked_risks_max_severity: null,
    server_version: 1,
  },
  // One TO DO task to move-to IN_PROGRESS (which is at WIP limit). This
  // used to be a BACKLOG fixture; after #381 BACKLOG cards live in the
  // BacklogBand rail and have no overflow menu, so the move-to confirm
  // dialog can't be triggered from there. NOT_STARTED preserves the test
  // intent (WIP-limit confirm prompt + cancel) without depending on the
  // old BACKLOG column.
  {
    id: 'task-c',
    wbs_path: '1.3',
    name: 'Draft FAT plan',
    early_start: '2026-04-11',
    early_finish: '2026-04-15',
    duration: 5,
    percent_complete: 0,
    is_critical: false,
    is_milestone: false,
    is_summary: false,
    parent_id: 'phase-1',
    status: 'NOT_STARTED',
    total_float: null,
    predecessor_count: 0,
    is_blocked: false,
    linked_risks_count: 0,
    linked_risks_max_severity: null,
    server_version: 1,
  },
];

const BOARD_CONFIG = {
  columns: [
    { status: 'BACKLOG', label: 'Backlog', visible: true, wip_limit: null, color: '#94A3B8' },
    { status: 'NOT_STARTED', label: 'To Do', visible: true, wip_limit: null, color: '#64748B' },
    { status: 'IN_PROGRESS', label: 'In Progress', visible: true, wip_limit: 1, color: '#3B82F6' },
    { status: 'REVIEW', label: 'Review', visible: true, wip_limit: null, color: '#A855F7' },
    { status: 'COMPLETE', label: 'Done', visible: true, wip_limit: null, color: '#22C55E' },
  ],
};

async function setupCommon(page: import('@playwright/test').Page) {
  // Shared harness (e2e/fixtures): setupCatchAll returns 404 for any stray
  // endpoint instead of letting it fail at the preview proxy (nothing answers).
  // It must not be a 401, which cascades through auth/token/refresh into the
  // session-expired modal, which then intercepts board clicks. setupApiMocks
  // supplies correct shapes for every board endpoint (tasks, members?self,
  // board-config, monte-carlo/latest, ws/ticket, notifications, sprints, …).
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, {
    projects: FIXTURE_PROJECTS,
    projectId: PROJECT_ID,
    tasks: FIXTURE_TASKS,
    boardConfig: BOARD_CONFIG,
    statusSummary: { task_count: FIXTURE_TASKS.length },
    overview: { total_tasks: FIXTURE_TASKS.length, start_date: '2026-04-01' },
  });
}

/** Shell v2 has no "Move to…" card menu on a desktop: Space picks the card up, an arrow picks the column. */
async function moveDraftIntoInProgress(page: import('@playwright/test').Page) {
  const card = page.locator('[data-board2-card="task-c"]');
  await expect(card).toBeVisible({ timeout: 15_000 });
  await card.focus();
  await page.keyboard.press('Space');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Enter');
}

test.describe('Wave 10 — WIP-limit overload detection', () => {
  test('renders the over-limit chip on a column whose count exceeds its WIP limit', async ({
    page,
  }) => {
    await setupCommon(page);
    await page.goto(BASE_URL);
    // A column name is drawn once the board's reads resolve.
    await expect(boardColumn(page, 'In Progress')).toBeVisible({ timeout: 15_000 });
    // IN_PROGRESS has 2 leaves and wip_limit=1: the column head says so in words.
    const head = page.getByTestId('board2-colhead-IN_PROGRESS');
    await expect(head.getByRole('img', { name: '2 cards' })).toBeVisible();
    await expect(head).toContainText('▲ WIP 2/1 over limit');
  });

  test('move-to a WIP-breached column shows a styled confirm; declining cancels the move (#2050)', async ({
    page,
  }) => {
    await setupCommon(page);
    // A native window.confirm would surface as a page 'dialog' event; the #2050
    // fix replaces it with a styled role="alertdialog", so a fired native dialog
    // is now a regression. Fail loudly if one appears.
    page.on('dialog', (dlg) => {
      throw new Error(`Unexpected native dialog: ${dlg.message()}`);
    });

    let patchCalled = false;
    await page.route('**/api/v1/tasks/task-c/', (route) => {
      if (route.request().method() === 'PATCH') {
        patchCalled = true;
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ id: 'task-c', status: 'IN_PROGRESS' }),
        });
      }
      return route.continue();
    });

    await page.goto(BASE_URL);

    // Try to move the TO DO card into IN PROGRESS.
    await moveDraftIntoInProgress(page);

    // The styled alertdialog names the column and its breached limit.
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText(/at or over its WIP limit \(2\/1\)/i);
    // Cancel-first: "Keep it here" is the safe default and cancels the move.
    await dialog.getByRole('button', { name: /Keep it here/i }).click();
    await expect(dialog).toHaveCount(0);
    expect(patchCalled).toBe(false);
  });

  test('breach confirm still fires with the "Show WIP limits" display toggle OFF (#2169)', async ({
    page,
  }) => {
    await setupCommon(page);
    // The cosmetic display toggle must not disable the process guardrail — a
    // breach is a signal, not an opt-in detail (rules 176/261). Turning it off
    // used to silently drop the over-limit confirm entirely (#2169).
    page.on('dialog', (dlg) => {
      throw new Error(`Unexpected native dialog: ${dlg.message()}`);
    });

    let patchCalled = false;
    await page.route('**/api/v1/tasks/task-c/', (route) => {
      if (route.request().method() === 'PATCH') {
        patchCalled = true;
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ id: 'task-c', status: 'IN_PROGRESS' }),
        });
      }
      return route.continue();
    });

    await page.goto(BASE_URL);
    await expect(boardColumn(page, 'In Progress')).toBeVisible({ timeout: 15_000 });

    // Turn OFF the "WIP limits" display toggle in the board options menu.
    const menu = await openBoardOptions(page);
    const toggle = menu.getByRole('menuitemcheckbox', { name: 'WIP limits' });
    await expect(toggle).toHaveAttribute('aria-checked', 'true');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('board2-colhead-IN_PROGRESS')).not.toContainText('WIP 2/1');

    // Move into the breached column: the styled confirm must still appear.
    await moveDraftIntoInProgress(page);

    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText(/at or over its WIP limit \(2\/1\)/i);
    await dialog.getByRole('button', { name: /Keep it here/i }).click();
    await expect(dialog).toHaveCount(0);
    expect(patchCalled).toBe(false);
  });

  test('confirming the WIP-breach dialog completes the move (#2050)', async ({ page }) => {
    await setupCommon(page);
    page.on('dialog', (dlg) => {
      throw new Error(`Unexpected native dialog: ${dlg.message()}`);
    });

    let patchStatus: string | null = null;
    await page.route('**/api/v1/tasks/task-c/', (route) => {
      if (route.request().method() === 'PATCH') {
        const body = route.request().postDataJSON() as { status?: string };
        patchStatus = body.status ?? null;
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ id: 'task-c', status: 'IN_PROGRESS' }),
        });
      }
      return route.continue();
    });

    await page.goto(BASE_URL);
    await moveDraftIntoInProgress(page);

    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: /Move anyway/i }).click();
    await expect(dialog).toHaveCount(0);
    await expect.poll(() => patchStatus).toBe('IN_PROGRESS');
  });
});
