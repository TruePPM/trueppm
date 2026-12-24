import { test, expect, type Page } from './fixtures/coverage';
import { expectNoA11yViolations, setupAuth, setupApiMocks, setupCatchAll } from './fixtures';
import { E2E_ME_RESOURCE } from './fixtures/task-match';
import { setupTaskStore } from './fixtures/task-store';

/**
 * One filter across Grid and Board (shell v2): it follows the layout links, and a value
 * the next view cannot apply stays visible as a dashed chip instead of silently vanishing.
 */

const PID = 'e2e-carry-00000000-0000-0000-0000-000000002443';
const BASE = `/projects/${PID}`;
const SPRINT = '55555555-5555-4555-8555-555555555555';

const row = (n: number, name: string, extra: Record<string, unknown> = {}) => ({
  id: `c${n}`,
  wbs_path: `${n}`,
  name,
  parent_id: null,
  status: 'NOT_STARTED',
  early_start: '2026-04-05',
  early_finish: '2099-04-10',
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
  sprint: null,
  ...extra,
});
const MINE = [{ resource_id: E2E_ME_RESOURCE, resource_name: 'Me Myself', units: '1.00' }];
const TASKS = [
  row(1, 'Write brief', { assignments: MINE, sprint: SPRINT }),
  row(2, 'Interview users', { sprint: SPRINT }),
  row(3, 'Someday idea', { status: 'BACKLOG', assignments: MINE }),
];

async function open(page: Page, path: string) {
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, {
    projects: [
      { id: PID, name: 'Carry', description: '', start_date: '2026-04-01', calendar: 'default' },
    ],
    projectId: PID,
    tasks: TASKS,
    statusSummary: { task_count: TASKS.length },
  });
  await setupTaskStore(page, { tasks: TASKS });
  await page.goto(`${BASE}${path}${path.includes('?') ? '&' : '?'}ff=shell_v2`);
}
/** The project tab row: Plan leads to the Grid or Schedule, Deliver to the Board. */
const tab = (page: Page, name: string) => page.getByRole('link', { name, exact: true }).first();

test('a filter set on the Grid follows to the Board and back', async ({ page }) => {
  await open(page, '/grid');
  await expect(page.getByText('Interview users')).toBeVisible();
  await page.keyboard.press('m');
  await expect(page.getByText('Interview users')).toBeHidden();
  await expect(page.getByTestId('filter-result')).toHaveText('2 of 3 rows');

  await tab(page, 'Deliver').click();
  await expect(page.getByTestId('board2')).toBeVisible();
  await expect(page).toHaveURL(/\/board\?owner=me$/);
  await expect(page.getByRole('button', { name: 'Remove Owner: Me filter' })).toBeVisible();
  await expect(page.locator('[data-board2-card="c1"]')).toBeVisible();
  await expect(page.locator('[data-board2-card="c2"]')).toHaveCount(0);
});

test('Status: Backlog is dashed on a sprint-scoped Board and hides nothing', async ({ page }) => {
  await open(page, `/board?status=BACKLOG&sprint=${SPRINT}`);
  await expect(page.locator('[data-board2-card="c1"]')).toBeVisible();
  await expect(page.locator('[data-board2-card="c2"]')).toBeVisible();
  const remove = page.getByRole('button', {
    name: 'Remove Status: Backlog, not applied on Board, not in a sprint filter',
  });
  await expect(remove).toBeVisible();
  const chip = page.locator('li[data-inactive="true"]');
  await expect(chip).toHaveCSS('border-top-style', 'dashed');
  await expect(chip).toContainText('⊘');
  await expect(chip).toContainText('· not in a sprint');
  await expect(page.getByRole('button', { name: 'Filter, 1 active' })).toBeVisible();
});

for (const theme of ['light', 'dark'] as const) {
  test(`axe is clean with chips and the panel open (${theme})`, async ({ page }, testInfo) => {
    await page.addInitScript((t) => localStorage.setItem('trueppm.theme', t), theme);
    await open(page, `/board?status=BACKLOG&critical=1&owner=me&sprint=${SPRINT}`);
    await page.getByRole('button', { name: 'Filter, 3 active' }).click();
    await expect(page.getByRole('dialog', { name: /^Filters/ })).toBeVisible();
    await expectNoA11yViolations(page, testInfo);
  });
}

test.describe('phone', () => {
  test.use({ viewport: { width: 390, height: 844 } });
  test('the filter is a sheet with touch-size controls and a result button', async ({ page }) => {
    await open(page, '/board?owner=me');
    const chip = page.getByRole('button', { name: 'Remove Owner: Me filter' });
    const box = await chip.boundingBox();
    expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
    expect(box?.width ?? 0).toBeGreaterThanOrEqual(44);
    await page.getByRole('button', { name: 'Filter, 1 active' }).click();
    await page.getByRole('button', { name: 'Show 1 task' }).click();
    await expect(page.getByRole('dialog', { name: /^Filters/ })).toBeHidden();
    const over = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth,
    );
    expect(over).toBe(false);
  });
});
