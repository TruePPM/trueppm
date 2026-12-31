/**
 * Offline banner as a phone bottom sheet (#5246): below `md` it sits above the
 * bottom nav without covering it.
 */
import { test, expect } from './fixtures/coverage';
import { setupAuth, setupApiMocks, setupCatchAll } from './fixtures';
import { pinShellV1 } from './fixtures/shell-pin';
import { statusSlot } from './fixtures/shell2';

const PROJECT_ID = 'e2e-offsheet-0000-0000-0000-000000005246';

test.describe('offline banner bottom sheet', () => {
  test('is said in the top bar on a phone, clear of the bottom bar', async ({ page, context }) => {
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
    // Shell v2 has no offline sheet: the top bar's status pill says it (shell-v2-status.spec.ts).
    const nav = page.getByRole('navigation', { name: 'Primary navigation' });
    await expect(nav).toBeVisible({ timeout: 10_000 });
    const slot = statusSlot(page);
    await expect(slot).toBeVisible();
    await expect(slot).not.toHaveAttribute('data-kind', 'offline');
    const resting = (await nav.boundingBox())!;

    await context.setOffline(true);
    await expect(slot).toHaveAttribute('data-kind', 'offline');
    await expect(slot).toBeInViewport({ ratio: 1 });
    // The warning takes none of the bottom bar's room.
    expect((await nav.boundingBox())!.y).toBe(resting.y);
    const pill = (await slot.boundingBox())!;
    expect(pill.y + pill.height).toBeLessThanOrEqual(resting.y);
  });

  test('the board FAB and compose bar move above the sheet', async ({ page, context }) => {
    // v1 only: shell v2 has neither the offline sheet nor the board's add-task button.
    await pinShellV1(page);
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
