/**
 * Shell v2 status, presence, timer and quick-log parity (#4758): what the v1 top bar and
 * status bar carried, now stated by the v2 status slot, context header, ⌘K palette and
 * avatar menu.
 */
import { test, expect, type Page } from './fixtures/coverage';
import { setupAuth, setupApiMocks, setupCatchAll } from './fixtures';
import { pinShellV2 } from './fixtures/shell-pin';

const PROJECT_ID = 'e2e-s2st-0000-0000-0000-000000000001';

const PROJECTS = [
  {
    id: PROJECT_ID,
    name: 'Atlas Migration',
    description: '',
    start_date: '2026-04-01',
    calendar: 'default',
  },
];

const TIMER = {
  active: true,
  id: '5b0f6c1e-0000-4000-8000-000000000001',
  task: '5b0f6c1e-0000-4000-8000-000000000002',
  project: PROJECT_ID,
  task_short_id: 'T-1',
  task_name: 'Pour the slab',
  started_at: new Date(Date.now() - 24 * 60 * 1000).toISOString(),
  note: '',
  stale: false,
};

const json = (body: unknown) => ({
  status: 200,
  contentType: 'application/json',
  body: JSON.stringify(body),
});

async function setup(page: Page, { timer = false } = {}) {
  await pinShellV2(page);
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, {
    projects: PROJECTS,
    projectId: PROJECT_ID,
    statusSummary: { health_band: 'on_track' },
  });
  await page.routeWebSocket('**/ws/v1/projects/**', () => {
    /* accept and hold open, so the channel is live */
  });
  await page.route('**/api/v1/projects/*/presence/', (route) =>
    route.fulfill(
      json([
        { user_id: 'u-dana', display_name: 'Dana Li' },
        { user_id: 'e2e-user', display_name: 'E2E User' },
      ]),
    ),
  );
  await page.route('**/api/v1/me/timer/', (route) =>
    route.fulfill(json(timer ? TIMER : { active: false })),
  );
}

const statusSlot = (page: Page) => page.getByTestId('shell2-status-slot');
const syncDialog = (page: Page) => page.getByRole('dialog', { name: 'Sync status' });
const palette = (page: Page) => page.getByRole('dialog', { name: 'Command palette' });
const logForm = (page: Page) => page.getByRole('dialog', { name: 'Log time' });
const quickLogSearch = (page: Page) => logForm(page).getByRole('combobox', { name: 'Task' });

test.describe('shell v2 status and top bar parity', () => {
  test.describe('desktop 1440', () => {
    test.use({ viewport: { width: 1440, height: 900 } });

    test('presence in the context header, and the sync detail from the pill', async ({ page }) => {
      await setup(page);
      await page.goto(`/projects/${PROJECT_ID}/overview`);

      await expect(page.getByRole('img', { name: /Live — connected, 2 viewing/ })).toBeVisible({
        timeout: 10_000,
      });
      await expect(page.getByRole('status', { name: 'Dana Li viewing' })).toBeVisible();

      await expect(statusSlot(page)).toContainText('Synced');
      await page.getByRole('button', { name: /Sync status$/ }).click();
      await expect(syncDialog(page)).toContainText('Pending changes (0)');
      // Portaled out of the sheet: the scrim covers the rail too.
      await expect(syncDialog(page)).toHaveCSS('position', 'fixed');
      expect((await syncDialog(page).boundingBox())?.x).toBe(0);
      await page.getByRole('button', { name: 'Close sync status' }).click();
      await expect(syncDialog(page)).toHaveCount(0);
    });

    test('quick-log any task from ⌘K and from the avatar menu', async ({ page }) => {
      await setup(page);
      await page.goto(`/projects/${PROJECT_ID}/overview`);
      await expect(page.getByTestId('shell2')).toBeVisible({ timeout: 10_000 });

      await page
        .getByRole('button', { name: /Search tasks, people/ })
        .first()
        .click();
      await palette(page).getByRole('combobox').fill('log time');
      await palette(page)
        .getByRole('option', { name: /Log time…/ })
        .click();
      await expect(palette(page)).toHaveCount(0);
      await expect(quickLogSearch(page)).toBeFocused();
      await expect(logForm(page).getByLabel('Date')).toBeVisible();
      await expect(logForm(page).getByLabel(/Note/)).toBeVisible();
      await logForm(page).getByRole('button', { name: 'Close' }).click();
      await expect(logForm(page)).toHaveCount(0);

      await page.getByRole('button', { name: /account/i }).click();
      await page.getByRole('button', { name: 'Log time…' }).click();
      await expect(quickLogSearch(page)).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(logForm(page)).toHaveCount(0);
      await expect(page.getByRole('button', { name: /account/i })).toBeFocused();
    });

    test('a running timer is in the bar off a project too', async ({ page }) => {
      await setup(page, { timer: true });
      await page.goto('/home');
      await expect(page.getByTestId('timer-announcement')).toHaveText(
        /Timer running on T-1 · Pour the slab/,
        { timeout: 10_000 },
      );
      await expect(
        page.getByRole('button', { name: 'Stop timer and log time on T-1 · Pour the slab' }),
      ).toBeVisible();
    });

    test('offline: the slot says to keep the tab open', async ({ page }) => {
      await setup(page);
      await page.goto(`/projects/${PROJECT_ID}/overview`);
      await expect(statusSlot(page)).toContainText('Synced', { timeout: 10_000 });

      await page.context().setOffline(true);
      await expect(statusSlot(page)).toContainText('Keep this tab open');
      await page.getByRole('button', { name: /^Offline.*Sync status$/ }).click();
      await expect(syncDialog(page)).toContainText(
        'Keep this tab open; scheduling changes need a connection.',
      );
      await page.context().setOffline(false);
    });
  });

  test.describe('phone 390', () => {
    test.use({ viewport: { width: 390, height: 844 } });

    test('a running timer fits the bar beside the status', async ({ page }) => {
      await setup(page, { timer: true });
      await page.goto(`/projects/${PROJECT_ID}/overview`);
      const stop = page.getByRole('button', { name: /Stop timer and log time/ });
      await expect(stop).toBeVisible({ timeout: 10_000 });
      await expect(stop).toBeInViewport({ ratio: 1 });
      await expect(page.getByRole('button', { name: /account/i })).toBeInViewport({ ratio: 1 });
      const bar = page.locator('header').first();
      expect(await bar.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
    });
  });
});
