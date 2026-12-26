/**
 * "Open this project" lands on the view last used there, whether it is opened by a
 * rail row or by the bare `/projects/:id` URL. A URL that names a view is left alone.
 */
import { test, expect, type Page } from './fixtures/coverage';
import { setupAuth, setupApiMocks, setupCatchAll } from './fixtures';

const PROJECT_ID = 'e2e-lastview-0000-0000-000000000001';

async function setup(page: Page) {
  await page.addInitScript(() => {
    localStorage.setItem('trueppm.featureFlags', JSON.stringify({ shell_v2: false }));
  });
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, {
    projects: [
      {
        id: PROJECT_ID,
        name: 'Orchard Release',
        description: '',
        start_date: '2026-04-01',
        calendar: 'default',
        methodology: 'HYBRID',
        effective_methodology: 'HYBRID',
      },
    ],
    projectId: PROJECT_ID,
  });
  await page.route(`**/api/v1/projects/${PROJECT_ID}/product-backlog/`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        epics: [],
        ungrouped: [],
        health: {
          dor_pct: 0,
          ready_count: 0,
          ready_points: 0,
          capacity_points: null,
          unestimated: 0,
          ac_met: 0,
          ac_total: 0,
          story_count: 0,
        },
        scoring: { model: 'none' },
      }),
    }),
  );
}

test.describe('open a project on its last view', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('Backlog, leave, then return by rail row and by bare URL', async ({ page }) => {
    await setup(page);
    const backlog = new RegExp(`/projects/${PROJECT_ID}/product-backlog$`);

    await page.goto(`/projects/${PROJECT_ID}/product-backlog`);
    await expect(page.getByRole('heading', { name: 'Product backlog' })).toBeVisible();

    await page.goto('/me/work');
    const rail = page.getByRole('complementary', { name: 'Primary navigation' });
    await rail.getByRole('button', { name: 'Browse projects and programs' }).click();
    // Anchored, so the sibling "Pin Orchard Release" toggle is not matched.
    await rail.getByRole('button', { name: /^Orchard Release/ }).click();
    await expect(page).toHaveURL(backlog);

    await page.goto('/me/work');
    await page.goto(`/projects/${PROJECT_ID}`);
    await expect(page).toHaveURL(backlog);

    // A URL that names a view is never redirected.
    await page.goto(`/projects/${PROJECT_ID}/overview`);
    await expect(page).toHaveURL(new RegExp(`/projects/${PROJECT_ID}/overview$`));
  });
});
