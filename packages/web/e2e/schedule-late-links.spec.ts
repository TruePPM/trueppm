/**
 * The first bar does not wait for the `/dependencies/` walk (#3382).
 *
 * The walk is held open, or failed, while the bootstrap and task list answer: the
 * outline and bars must be there, and the links must read as not loaded rather
 * than as none.
 *
 * Shell v2 keeps the Links column off by default (#5106), so there the notice alone
 * carries the state; the per-row cases turn the column on, as a reader would.
 */
import type { Page } from '@playwright/test';
import { test, expect } from './fixtures/coverage';
import { setupAuth, setupApiMocks, setupCatchAll } from './fixtures';

const PROJECT_ID = 'e2e-latelink-0000-0000-000000003382';

const PROJECTS = [
  {
    id: PROJECT_ID,
    name: 'Late Links Project',
    description: '',
    start_date: '2026-04-01',
    calendar: 'default',
  },
];

function task(id: string, wbs: string, name: string, start: string, finish: string) {
  return {
    id,
    wbs_path: wbs,
    name,
    early_start: start,
    early_finish: finish,
    planned_start: start,
    duration: 5,
    percent_complete: 0,
    is_critical: false,
    is_milestone: false,
    is_summary: false,
    parent_id: null,
    status: 'NOT_STARTED',
    total_float: null,
    predecessor_count: id === 'b' ? 1 : 0,
    can_edit: true,
  };
}

const TASKS = [
  task('a', '1', 'Foundation', '2026-04-06', '2026-04-10'),
  task('b', '2', 'Framing', '2026-04-13', '2026-04-17'),
];

const LINK = { id: 'l1', predecessor: 'a', successor: 'b', dep_type: 'FS', lag: 0 };

async function setup(
  page: Page,
  dependencies: () => Promise<number>,
  { linksColumn = true }: { linksColumn?: boolean } = {},
) {
  await setupAuth(page);
  if (linksColumn) {
    await page.addInitScript(() => {
      localStorage.setItem('trueppm.schedule.columnVisibility.v1', JSON.stringify({ links: true }));
    });
  }
  await setupCatchAll(page);
  await setupApiMocks(page, { projects: PROJECTS, projectId: PROJECT_ID, tasks: TASKS });
  await page.route('**/api/v1/dependencies/**', async (route) => {
    const status = await dependencies();
    await route.fulfill({
      status,
      contentType: 'application/json',
      body: JSON.stringify(
        status === 200
          ? { count: 1, next: null, previous: null, results: [LINK] }
          : { detail: 'Bad gateway' },
      ),
    });
  });
}

/** The PDF item of shell v2's More menu. */
async function openPdfItem(page: Page) {
  await page.getByLabel('Schedule toolbar').getByRole('button', { name: /^More/ }).click();
  return page.locator('[role="menu"] [role^="menuitem"]', { hasText: /PDF/ });
}

test.describe('Schedule with a slow or failing dependency read (#3382)', () => {
  test('draws the tasks while the walk is open, then adds the links', async ({ page }) => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await setup(page, async () => {
      await gate;
      return 200;
    });
    await page.goto(`/projects/${PROJECT_ID}/schedule`);

    await expect(page.getByRole('row', { name: /Framing/ }).first()).toBeVisible();
    await expect(page.getByRole('option', { name: /Framing/ })).toBeAttached();
    await expect(page.getByTestId('schedule-loading-notice')).toContainText('Loading dependencies');
    await expect(
      page.getByRole('gridcell', { name: 'Dependencies of Framing are loading' }),
    ).toBeVisible();

    const blocked = await openPdfItem(page);
    await expect(blocked).toBeDisabled();
    const said = `${await blocked.textContent()} ${await blocked.getAttribute('title')}`;
    expect(said).toMatch(/dependencies (are still )?loading/i);
    await page.keyboard.press('Escape');

    release();
    await expect(page.getByTestId('schedule-loading-notice')).toHaveCount(0);
    await expect(page.getByRole('gridcell', { name: /Dependencies of Framing/ })).toHaveCount(0);
    await expect(page.getByTestId('links-cell-control').first()).toBeAttached();
    await expect(await openPdfItem(page)).toBeEnabled();
  });

  test('keeps the tasks when the walk fails, and Retry brings the links', async ({ page }) => {
    let fail = true;
    await setup(page, () => Promise.resolve(fail ? 502 : 200));
    await page.goto(`/projects/${PROJECT_ID}/schedule`);

    const notice = page.getByTestId('schedule-links-error');
    await expect(notice).toContainText("Couldn't load dependencies", { timeout: 20_000 });
    await expect(page.getByRole('row', { name: /Framing/ }).first()).toBeVisible();
    await expect(
      page.getByRole('gridcell', { name: "Dependencies of Framing couldn't load" }),
    ).toBeVisible();

    fail = false;
    await notice.getByRole('button', { name: 'Retry' }).click();
    await expect(notice).toHaveCount(0);
    await expect(page.getByTestId('links-cell-control').first()).toBeAttached();
  });

  test('on a phone, a failed walk says so and Retry is reachable', async ({ page }) => {
    let fail = true;
    await page.setViewportSize({ width: 390, height: 844 });
    await setup(page, () => Promise.resolve(fail ? 502 : 200), { linksColumn: false });
    await page.goto(`/projects/${PROJECT_ID}/schedule`);

    const notice = page.getByTestId('schedule-links-error');
    await expect(notice).toContainText("Couldn't load dependencies", { timeout: 20_000 });
    await expect(page.getByText('Framing').first()).toBeVisible();

    fail = false;
    await notice.getByRole('button', { name: 'Retry' }).click();
    await expect(notice).toHaveCount(0);
  });
});
