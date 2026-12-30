/**
 * Opt-in live-state badges on the project view tabs (#1465): the state reaches
 * the link's accessible name, and nothing is shown or fetched by default.
 */
import { test, expect, type Page } from './fixtures/coverage';
import { setupAuth, setupApiMocks, setupCatchAll } from './fixtures';

const PROJECT_ID = 'e2e-vb-00000000-0000-0000-0000-000000001465';
const PROJECTS = [
  {
    id: PROJECT_ID,
    name: 'Atlas Platform Launch',
    description: '',
    start_date: '2026-04-01',
    calendar: 'default',
  },
];

const VIEW_KEYS = [
  'overview',
  'schedule',
  'grid',
  'calendar',
  'product-backlog',
  'sprints',
  'board',
  'today',
  'risk',
  'reports',
  'activity',
  'assets',
  'resources',
  'settings',
];

async function goto(page: Page, optedIn: boolean) {
  const asked: string[] = [];
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, { projects: PROJECTS, projectId: PROJECT_ID, tasks: [] });
  await page.route('**/api/v1/auth/me/', (route) =>
    route.fulfill({
      json: {
        id: '1',
        username: 'e2e',
        email: 'e2e@example.com',
        display_name: 'E2E User',
        initials: 'EU',
        hidden_views: [],
        view_badges: optedIn,
      },
    }),
  );
  await page.route(`**/api/v1/projects/${PROJECT_ID}/status-summary/?view_badges=true`, (route) => {
    asked.push(route.request().url());
    return route.fulfill({
      json: {
        view_badges: {
          sprint: { day: 6, total: 10, trend_points: -7 },
          wip_over: true,
          critical_overdue_count: 1,
        },
      },
    });
  });
  // The resolved view set: the More menu offers "Customize views…" only once it has answered.
  await page.route(`**/api/v1/projects/${PROJECT_ID}/views/`, (route) =>
    route.fulfill({
      json: {
        views: VIEW_KEYS.map((key) => ({
          key,
          visible: true,
          source: 'default',
          binding: 'advisory',
          lens: null,
          at: null,
        })),
        lens: 'unified',
        seeded_lens: null,
        seed_line: null,
        lens_offer: null,
        landing: null,
        last_layouts: {},
      },
    }),
  );
  await page.goto(`/projects/${PROJECT_ID}/overview`);
  return asked;
}

test.describe('view-tab live-state badges (#1465)', () => {
  test('an opted-in user reads the state from the Plan and Deliver tab names', async ({ page }) => {
    await goto(page, true);
    const tabs = page.getByRole('navigation', { name: 'Views' });
    await expect(tabs.getByRole('link', { name: /Plan.*1 critical task overdue/ })).toBeVisible();
    await expect(tabs.getByRole('link', { name: /Deliver.*over WIP limit/ })).toBeVisible();
    await expect(
      tabs.getByRole('link', { name: /Deliver.*day 6 of 10, 7 points behind/ }),
    ).toBeVisible();
  });

  test('badges are off by default and cost no request', async ({ page }) => {
    const asked = await goto(page, false);
    await expect(
      page.getByRole('navigation', { name: 'Views' }).getByRole('link', { name: 'Deliver' }),
    ).toBeVisible();
    await expect(page.getByRole('link', { name: /over WIP limit/ })).toHaveCount(0);
    expect(asked).toEqual([]);
  });
});

test('Customize views turns the badges on for the caller (#1465)', async ({ page }) => {
  await goto(page, false);
  await page
    .getByRole('navigation', { name: 'Views' })
    .getByRole('button', { name: 'More', exact: true })
    .click();
  await page.getByRole('menuitem', { name: 'Customize views…' }).click();
  const toggle = page
    .getByRole('dialog', { name: 'Views in Atlas Platform Launch' })
    .getByRole('switch', { name: 'Live-state badges on tabs' });
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  const patch = page.waitForRequest(
    (r) => r.method() === 'PATCH' && r.url().includes('/auth/me/profile/'),
  );
  await toggle.click();
  expect((await patch).postDataJSON()).toEqual({ view_badges: true });
});
