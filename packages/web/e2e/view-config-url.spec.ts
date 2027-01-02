/**
 * A copied address bar opens the same view (#3886). On the Schedule the layout and zoom
 * travel in the URL, outrank the reader's own stored choice, and are not saved over it. On
 * the Board the sort and card switches do, next to the shared filters. The Grid's mode and
 * grouping do too.
 */
import { test, expect, type Page } from './fixtures/coverage';
import { setupAuth, setupApiMocks, setupCatchAll } from './fixtures';
import { openBoardOptions, setScheduleLayout } from './fixtures/shell2';
import { setupTaskStore } from './fixtures/task-store';
import { flushPage } from './fixtures/settle';

const PROJECT_ID = 'e2e-url-00000000-0000-0000-0000-000000003886';
const SCHEDULE = `/projects/${PROJECT_ID}/schedule`;
const BOARD = `/projects/${PROJECT_ID}/board`;

const TASKS = [
  {
    id: 't1',
    wbs_path: '1',
    name: 'Pour footings',
    early_start: '2026-04-07',
    early_finish: '2026-04-14',
    planned_start: '2026-04-07',
    duration: 6,
    percent_complete: 0,
    is_critical: false,
    is_milestone: false,
    is_summary: false,
    parent_id: null,
    status: 'NOT_STARTED',
    total_float: 5,
    predecessor_count: 0,
    is_blocked: false,
    linked_risks_count: 0,
    linked_risks_max_severity: null,
  },
];

async function open(page: Page, url: string) {
  await page.addInitScript(() => {
    localStorage.setItem('trueppm.featureFlags', JSON.stringify({ shell_v2: true }));
  });
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, {
    projects: [
      {
        id: PROJECT_ID,
        name: 'Linked Project',
        description: '',
        start_date: '2026-04-01',
        calendar: 'default',
      },
    ],
    projectId: PROJECT_ID,
    tasks: TASKS,
  });
  await setupTaskStore(page, { tasks: TASKS });
  await page.goto(url);
  await expect(page.getByText('Pour footings', { exact: true }).first()).toBeVisible({
    timeout: 15_000,
  });
}

const param = (page: Page, key: string) => new URL(page.url()).searchParams.get(key);
/** The zoom readout, which follows the chart and not the address bar. */
const tier = (page: Page, name: string) =>
  page.getByRole('group', { name: 'Timeline zoom' }).getByText(name, { exact: true }).first();
/** The Timeline list has three columns; the Grid at this width has four. */
const columns = (page: Page) => page.getByRole('columnheader');

test.use({ viewport: { width: 1440, height: 900 } });

test('a copied Schedule URL opens the same layout and zoom in a fresh context', async ({
  page,
  browser,
}) => {
  test.slow(); // Loads the app twice.
  await open(page, SCHEDULE);
  await expect(tier(page, 'Week')).toBeVisible();
  await expect(columns(page)).toHaveCount(4);
  expect(new URL(page.url()).search).toBe('');

  await setScheduleLayout(page, 'Timeline');
  await expect(columns(page)).toHaveCount(3);
  const zoomIn = page.getByRole('button', { name: 'Zoom in' });
  await expect(async () => {
    await zoomIn.click();
    await expect(tier(page, 'Day')).toBeVisible({ timeout: 250 });
  }).toPass();
  await expect.poll(() => param(page, 'layout')).toBe('timeline');
  // The URL takes the settled zoom, so it can still hold the step before: wait for a value
  // that is itself in the Day tier (from about 22px a day).
  await expect.poll(() => Number(param(page, 'zoom'))).toBeGreaterThan(22);
  const copied = page.url();

  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const fresh = await context.newPage();
  // The reader's own choice is Grid, which the link outranks without replacing it.
  await fresh.addInitScript(() => {
    localStorage.setItem('schedule.viewMode', 'grid');
  });
  await open(fresh, copied);
  await expect(columns(fresh)).toHaveCount(3);
  await expect(tier(fresh, 'Day')).toBeVisible();
  expect(fresh.url()).toBe(copied);
  expect(await fresh.evaluate(() => localStorage.getItem('schedule.viewMode'))).toBe('grid');
  await context.close();
});

test('a zoom in a link outranks the stored zoom and is not saved over it', async ({ page }) => {
  // The key the Schedule remembers a zoom under: the signed-in mock user, this project.
  const key = `trueppm.schedule.layout.e2e-user.${PROJECT_ID}`;
  const stored = JSON.stringify({ pxPerDay: 3 });
  await page.addInitScript(
    ([k, v]) => {
      localStorage.setItem(k, v);
    },
    [key, stored] as const,
  );
  await page.clock.install();
  await open(page, `${SCHEDULE}?zoom=30`);
  await expect(tier(page, 'Day')).toBeVisible();
  // The URL is written only once the opening zoom has settled (a debounce), so run
  // the clock past it to give a wrong save its chance.
  await page.clock.runFor(1_000);
  await flushPage(page);
  await expect(tier(page, 'Day')).toBeVisible();
  expect(param(page, 'zoom')).toBe('30');
  expect(await page.evaluate((k) => localStorage.getItem(k), key)).toBe(stored);
});

test('an unreadable zoom or layout in a link is ignored', async ({ page }) => {
  await open(page, `${SCHEDULE}?layout=sideways&zoom=huge`);
  await expect(columns(page)).toHaveCount(4);
  await expect(tier(page, 'Week')).toBeVisible();
});

test('a copied Board URL keeps the sort, the card switches and the filters', async ({
  page,
  browser,
}) => {
  test.slow(); // Loads the app twice.
  await open(page, `${BOARD}?q=footings`);
  await openBoardOptions(page);
  await page.getByRole('menuitemradio', { name: '% complete' }).click();
  await expect.poll(() => param(page, 'sort')).toBe('percent_complete');
  if (!(await page.getByRole('menu', { name: /^More board options/ }).isVisible())) {
    await openBoardOptions(page);
  }
  await page.getByRole('menuitemcheckbox', { name: 'SPI on cards' }).click();
  await expect.poll(() => param(page, 'spi')).toBe('1');
  expect(param(page, 'sort')).toBe('percent_complete');
  expect(param(page, 'q')).toBe('footings');

  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const fresh = await context.newPage();
  await open(fresh, page.url());
  await expect(fresh.getByRole('button', { name: 'Filter, 1 active' })).toBeVisible();
  await openBoardOptions(fresh);
  await expect(fresh.getByRole('menuitemradio', { name: '% complete' })).toBeChecked();
  await expect(fresh.getByRole('menuitemcheckbox', { name: 'SPI on cards' })).toBeChecked();
  await context.close();
});

test('a copied Grid URL keeps the mode and grouping, over the reader’s own', async ({
  page,
  browser,
}) => {
  test.slow(); // Loads the app twice.
  await open(page, `/projects/${PROJECT_ID}/grid`);
  await page.getByRole('button', { name: 'Grouped' }).click();
  await page.getByLabel('Group by dimension').selectOption('status');
  await expect.poll(() => param(page, 'group')).toBe('status');
  expect(param(page, 'mode')).toBe('grouped');

  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const fresh = await context.newPage();
  const key = `trueppm.grid.mode.${PROJECT_ID}.v1`;
  await fresh.addInitScript((k) => localStorage.setItem(k, 'flat'), key);
  await open(fresh, page.url());
  await expect(fresh.getByLabel('Group by dimension')).toHaveValue('status');
  expect(await fresh.evaluate((k) => localStorage.getItem(k), key)).toBe('flat');
  await context.close();
});
