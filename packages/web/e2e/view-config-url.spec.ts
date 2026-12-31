/**
 * A copied address bar opens the same view (#3886): the Schedule's layout and zoom travel
 * in the URL, outrank the reader's own stored choice, and are not saved over it.
 */
import { test, expect, type Page } from './fixtures/coverage';
import { setupAuth, setupApiMocks, setupCatchAll } from './fixtures';
import { setupTaskStore } from './fixtures/task-store';

const PROJECT_ID = 'e2e-url-00000000-0000-0000-0000-000000003886';
const URL_PATH = `/projects/${PROJECT_ID}/schedule`;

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

test('a copied Schedule URL opens the same layout and zoom in a fresh context', async ({
  page,
  browser,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await open(page, `${URL_PATH}?layout=timeline&zoom=20`);
  await expect.poll(() => param(page, 'zoom')).toBe('20');
  const copied = page.url();

  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const fresh = await context.newPage();
  // The reader's own choice is Grid, which the link outranks without replacing it.
  await fresh.addInitScript(() => {
    localStorage.setItem('schedule.viewMode', 'grid');
  });
  await open(fresh, copied);
  await expect(fresh.getByRole('group', { name: 'Timeline zoom' })).toBeVisible();
  await expect.poll(() => param(fresh, 'layout')).toBe('timeline');
  await expect.poll(() => param(fresh, 'zoom')).toBe('20');
  expect(await fresh.evaluate(() => localStorage.getItem('schedule.viewMode'))).toBe('grid');
  await context.close();
});

test('an unreadable zoom or layout in a link is ignored', async ({ page }) => {
  await open(page, `${URL_PATH}?layout=sideways&zoom=huge`);
  // Grid, the default, is what draws: no Timeline zoom group.
  await expect(page.getByRole('group', { name: 'Timeline zoom' })).toHaveCount(0);
});
