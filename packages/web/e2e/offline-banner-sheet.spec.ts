/**
 * Offline banner as a phone bottom sheet (#5246): below `md` it sits above the
 * bottom nav without covering it.
 */
import { test, expect } from './fixtures/coverage';
import { setupAuth, setupApiMocks, setupCatchAll } from './fixtures';

const PROJECT_ID = 'e2e-offsheet-0000-0000-0000-000000005246';

test.describe('offline banner bottom sheet', () => {
  test('sits above the bottom nav on a phone, and takes no space online', async ({
    page,
    context,
  }) => {
    await page.setViewportSize({ width: 390, height: 800 });
    await setupAuth(page);
    await setupCatchAll(page);
    await setupApiMocks(page, {
      projects: [
        {
          id: PROJECT_ID,
          name: 'Sheet Project',
          description: '',
          start_date: '2026-04-01',
          calendar: 'default',
        },
      ],
      projectId: PROJECT_ID,
      tasks: [],
    });
    await page.goto(`/projects/${PROJECT_ID}/grid`);
    const nav = page.getByRole('navigation', { name: 'View' });
    await expect(nav).toBeVisible({ timeout: 10_000 });
    const banner = page.getByRole('status').filter({ hasText: /You’re offline/ });
    await expect(banner).toHaveCount(0);

    await context.setOffline(true);
    await expect(banner).toBeVisible();
    const sheet = (await banner.boundingBox())!;
    const bar = (await nav.boundingBox())!;
    expect(sheet.y).toBeGreaterThan(400);
    expect(sheet.height).toBeGreaterThanOrEqual(44);
    expect(sheet.y + sheet.height).toBeLessThanOrEqual(bar.y + 1);
  });
});
