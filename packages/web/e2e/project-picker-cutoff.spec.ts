import { test, expect } from '@playwright/test';
import { setupApiMocks, setupAuth, setupCatchAll } from './fixtures';

/** A project list past one page says so, and its search reaches the rest (#5619). */
const ID = 'e2e00000-0000-0000-0000-000000000001';
const FAR = 'e2e00000-0000-0000-0000-0000000000ff';

test.beforeEach(async ({ page }) => {
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page);
  await page.route('**/api/v1/projects/?search=*', (route) =>
    route.fulfill({
      json: {
        count: 1,
        next: null,
        previous: null,
        results: [
          {
            id: FAR,
            name: 'Zephyr Far',
            description: '',
            start_date: '2026-01-01',
            calendar: 'default',
          },
        ],
      },
    }),
  );
  await page.route('**/api/v1/projects/', (route) =>
    route.fulfill({
      json: {
        count: 201,
        next: null,
        previous: null,
        results: [
          {
            id: ID,
            name: 'Alpha Platform',
            description: '',
            start_date: '2026-01-01',
            calendar: 'default',
          },
        ],
      },
    }),
  );
});

test('the breadcrumb project picker says it is cut off and searches the server', async ({
  page,
}) => {
  await page.goto('/me/work');
  await page.getByRole('button', { name: 'Jump to a project' }).click();
  await expect(page.getByText('Showing 1 of 201 projects — type to search the rest')).toBeVisible();
  await page.getByRole('combobox', { name: 'Find a project' }).fill('zephyr');
  await expect(page.getByRole('option', { name: 'Zephyr Far' })).toBeVisible();
});
