/**
 * Shell v2 on an Agile project: the Plan tab opens on Grid (Schedule one click
 * away), and an empty Schedule says there is nothing dated yet rather than that
 * the view is outside the project's workflow.
 */
import { test, expect, type Page } from './fixtures/coverage';
import { setupAuth, setupApiMocks, setupCatchAll } from './fixtures';

const PROJECT_ID = 'e2e-agileplan-0000-0000-000000000001';

async function setup(page: Page) {
  await page.addInitScript(() => {
    localStorage.setItem('trueppm.featureFlags', JSON.stringify({ shell_v2: true }));
  });
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, {
    projects: [
      {
        id: PROJECT_ID,
        name: 'Atlas Sprints',
        description: '',
        start_date: '2026-04-01',
        calendar: 'default',
        methodology: 'AGILE',
        effective_methodology: 'AGILE',
      },
    ],
    projectId: PROJECT_ID,
    tasks: [],
  });
}

test.describe('shell v2, Agile project', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('Plan from Overview opens Grid, with Schedule one click away', async ({ page }) => {
    await setup(page);
    await page.goto(`/projects/${PROJECT_ID}/overview`);

    const tabs = page.getByRole('navigation', { name: 'Views' });
    await tabs.getByRole('link', { name: 'Plan' }).click();
    await expect(page).toHaveURL(new RegExp(`/projects/${PROJECT_ID}/grid$`));

    const layout = page.getByRole('navigation', { name: 'Plan layout' });
    await layout.getByRole('link', { name: 'Schedule' }).click();
    await expect(page).toHaveURL(new RegExp(`/projects/${PROJECT_ID}/schedule`));

    await expect(page.getByText('No dated work to show yet')).toBeVisible();
    await expect(page.getByText(/part of this project/i)).toHaveCount(0);
    await page.getByRole('button', { name: 'Go to Grid' }).click();
    await expect(page).toHaveURL(new RegExp(`/projects/${PROJECT_ID}/grid$`));
  });
});
