/**
 * Shell v2 pages that showed the previous layout or no heading (#4758): Today draws the
 * shell v2 Board, and three pages name themselves while they load and when they fail.
 */
import { test, expect } from './fixtures/coverage';
import { setupAuth, setupApiMocks, setupCatchAll } from './fixtures';
import { pinShellV2 } from './fixtures/shell-pin';

const PROJECT_ID = 'e2e-v2h-0000-0000-0000-000000004758';
const PROJECTS = [
  {
    id: PROJECT_ID,
    name: 'Headings Project',
    description: '',
    start_date: '2026-04-01',
    calendar: 'default',
  },
];

test.beforeEach(async ({ page }) => {
  await pinShellV2(page);
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, {
    projects: PROJECTS,
    projectId: PROJECT_ID,
    tasks: Array.from({ length: 20 }, (_, i) => ({
      id: `t${i}`,
      name: `Checkout ${i}`,
      status: 'NOT_STARTED',
      wbs_path: `${i + 1}`,
    })),
  });
});

test('Today shows the same Board as the Board view', async ({ page }) => {
  await page.goto(`/projects/${PROJECT_ID}/today`);
  const board = page.getByRole('region', { name: 'Sprint board' });
  // The shell v2 Board's options button; the previous Board has no control of that name.
  await expect(board.getByRole('button', { name: /^More board options/ })).toBeVisible({
    timeout: 20_000,
  });
  // The last card scrolls into view, with the pulse still above it.
  await board.getByText('Checkout 19', { exact: true }).scrollIntoViewIfNeeded();
  await expect(board.getByText('Checkout 19', { exact: true })).toBeInViewport();
  await expect(page.getByTestId('schedule-pulse')).toBeInViewport();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(['Today']);
});

for (const { name, path, api, heading, width = 1280 } of [
  {
    name: 'notification preferences',
    path: '/me/settings/notifications',
    api: '**/api/v1/me/notification-preferences/**',
    heading: 'Notification preferences',
  },
  {
    name: 'connected accounts',
    path: '/me/settings/connected-accounts',
    api: '**/api/v1/me/credentials/**',
    heading: 'Connected accounts',
  },
  {
    name: 'the product backlog',
    path: `/projects/${PROJECT_ID}/product-backlog`,
    api: `**/api/v1/projects/${PROJECT_ID}/product-backlog/**`,
    heading: 'Product backlog',
  },
  {
    name: 'the product backlog on a phone',
    path: `/projects/${PROJECT_ID}/product-backlog`,
    api: `**/api/v1/projects/${PROJECT_ID}/product-backlog/**`,
    heading: 'Product backlog',
    width: 390,
  },
]) {
  test(`${name} keeps its heading while loading and after a failed read`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    let fail = () => {};
    const held = new Promise<void>((resolve) => {
      fail = resolve;
    });
    await page.route(api, async (route) => {
      await held;
      await route.fulfill({ status: 500, json: { detail: 'boom' } });
    });
    await page.goto(path);
    const h1 = page.getByRole('heading', { level: 1, name: heading });
    await expect(h1).toHaveCount(1, { timeout: 20_000 });
    fail();
    await expect(page.getByRole('alert').filter({ hasText: /Could/ })).toBeVisible({
      timeout: 30_000,
    });
    await expect(h1).toBeVisible();
  });
}
