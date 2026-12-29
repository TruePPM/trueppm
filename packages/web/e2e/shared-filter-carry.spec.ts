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

async function open(page: Page, path: string, selfRole?: number) {
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, {
    projects: [
      { id: PID, name: 'Carry', description: '', start_date: '2026-04-01', calendar: 'default' },
    ],
    projectId: PID,
    selfRole,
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

test('a Member who clears Mine on the Grid does not get it back on the Board', async ({ page }) => {
  await open(page, '/board', 100);
  // The Member default seeds Mine, and the Grid receives it.
  await expect(page).toHaveURL(/[?&]owner=me/);
  // The URL changes before the next view has rendered, so each step waits for
  // something only the arriving view draws before it presses anything.
  const chip = page.getByRole('button', { name: 'Remove Owner: Me filter' });
  await expect(chip).toBeVisible();
  await tab(page, 'Plan').click();
  await page
    .getByRole('link', { name: 'Grid', exact: true })
    .or(page.getByRole('tab', { name: 'Grid', exact: true }))
    .click();
  await expect(page).toHaveURL(/\/grid\?.*owner=me/);
  // The Grid's own wording: the Schedule says "2 / 3".
  await expect(page.getByTestId('filter-result')).toHaveText('2 of 3 rows');
  await chip.click();
  await expect(chip).toHaveCount(0);
  await expect(page.getByText('Interview users')).toBeVisible();

  await tab(page, 'Deliver').click();
  await expect(page.locator('[data-board2-card="c2"]')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Remove Owner: Me filter' })).toHaveCount(0);
  await expect(page).not.toHaveURL(/owner=me/);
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

/** The Grid | Schedule switch inside Plan. */
const layout = (page: Page, name: string) =>
  page.getByRole('link', { name, exact: true }).or(page.getByRole('tab', { name, exact: true }));

test('a filter set on the Grid dims the Schedule instead of hiding its rows', async ({ page }) => {
  await open(page, '/grid?owner=me&q=brief');
  await expect(page.getByText('Interview users')).toBeHidden();
  await layout(page, 'Schedule').first().click();
  await expect(page).toHaveURL(/\/schedule\?/);
  const carried = new URL(page.url()).searchParams;
  expect([carried.get('owner'), carried.get('q')]).toEqual(['me', 'brief']);
  await expect(page.getByRole('button', { name: 'Filter, 2 active' })).toBeVisible();
  await expect(page.getByTestId('filter-result')).toHaveText('1 / 3');
  const outline = page.getByRole('treegrid');
  // Every row is still there; the ones that do not match say so.
  const other = outline.getByRole('row').filter({ hasText: 'Interview users' });
  await expect(other).toBeVisible();
  await expect(other).toHaveAttribute('aria-description', "doesn't match filter");
  await expect(outline.getByRole('row').filter({ hasText: 'Write brief' })).not.toHaveAttribute(
    'aria-description',
    /.*/,
  );

  await page.getByRole('button', { name: 'Filter, 2 active' }).click();
  await page.getByRole('checkbox', { name: 'Only matching rows' }).check();
  await expect(other).toHaveCount(0);
});

test('F and M work on the Schedule, whose closed task drawer stays mounted (#1783)', async ({
  page,
}) => {
  // Wide enough that the chip is in the bar rather than behind "+1 more".
  await page.setViewportSize({ width: 1680, height: 900 });
  await open(page, '/schedule');
  await expect(page.getByRole('treegrid').getByText('Write brief')).toBeVisible();
  await expect(page.locator('[aria-modal="true"][aria-hidden="true"]').first()).toBeAttached();

  await page.keyboard.press('m');
  await expect(page).toHaveURL(/[?&]owner=me/);
  await expect(page.getByTestId('filter-result')).toHaveText('2 / 3');
  await expect(page.getByTestId('filter-chips')).toBeVisible();
  await page.keyboard.press('f');
  await expect(page.getByTestId('filter-chips')).toHaveCount(0);
});

test('Status: Backlog is dashed on the Schedule and dims nothing', async ({ page }) => {
  // Wide enough that the chip is in the bar rather than behind "+1 more".
  await page.setViewportSize({ width: 1680, height: 900 });
  await open(page, '/schedule?status=BACKLOG');
  await expect(
    page.getByRole('button', { name: /^Remove Status: Backlog, not applied on Schedule/ }),
  ).toBeVisible();
  await expect(page.locator('li[data-inactive="true"]')).toHaveCSS('border-top-style', 'dashed');
  const row = page.getByRole('treegrid').getByRole('row').filter({ hasText: 'Write brief' });
  await expect(row).toBeVisible();
  await expect(row).not.toHaveAttribute('aria-description', /.*/);
});

test('a filter that matches nothing keeps the Schedule at full contrast and says so', async ({
  page,
}) => {
  await open(page, '/schedule?q=zzz');
  await expect(page.getByTestId('schedule-filter-zero-match')).toHaveText(
    'Nothing to highlight — all rows shown at full contrast',
  );
  await expect(page.getByTestId('filter-result')).toHaveText('0 / 3');
});

for (const theme of ['light', 'dark'] as const) {
  test(`axe is clean on a dimmed Schedule (${theme})`, async ({ page }, testInfo) => {
    await page.addInitScript((t) => localStorage.setItem('trueppm.theme', t), theme);
    await open(page, '/schedule?owner=me');
    await expect(page.getByTestId('filter-result')).toHaveText('2 / 3');
    await expectNoA11yViolations(page, testInfo);
  });
}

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
