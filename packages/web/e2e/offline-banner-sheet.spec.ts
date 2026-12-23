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

  test('the board FAB and compose bar move above the sheet', async ({ page, context }) => {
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
      statusSummary: { task_count: 0 },
    });
    await page.goto(`/projects/${PROJECT_ID}/board`);
    const fab = page.getByRole('button', { name: 'Add task', exact: true });
    await expect(fab).toBeVisible({ timeout: 10_000 });
    const resting = (await fab.boundingBox())!;

    await context.setOffline(true);
    const banner = page.getByRole('status').filter({ hasText: /You’re offline/ });
    await expect(banner).toBeVisible();
    // Positive overlap means the control sits on the sheet.
    const overlap = async (control: typeof fab) => {
      const c = (await control.boundingBox())!;
      const b = (await banner.boundingBox())!;
      return c.y + c.height - b.y;
    };
    await expect.poll(() => overlap(fab)).toBeLessThanOrEqual(0);

    await fab.click();
    const bar = page.getByTestId('mobile-compose-bar');
    await expect(bar).toBeVisible();
    await expect.poll(() => overlap(bar)).toBeLessThanOrEqual(0.5);

    await context.setOffline(false);
    await expect(banner).toHaveCount(0);
    await bar.getByRole('button', { name: 'Close compose bar' }).click();
    await expect.poll(async () => (await fab.boundingBox())!.y).toBe(resting.y);
  });
});
