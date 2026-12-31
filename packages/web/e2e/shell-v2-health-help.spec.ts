import { test, expect, type Page } from '@playwright/test';
import { setupAuth, setupApiMocks, setupCatchAll } from './fixtures';

/**
 * The shell v2 header's "Not computable" chip says why and leads to the fix (#5655).
 * The reason is the server's `health_reason`; role gating is pinned in vitest.
 */

const PROJECT_ID = 'e2e-health-help-0000-0000-0000-000000005655';

async function setup(page: Page, reason: 'no_commitment' | 'no_forecast') {
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, {
    projectId: PROJECT_ID,
    projects: [
      {
        id: PROJECT_ID,
        name: 'New Project',
        description: '',
        start_date: '2026-01-01',
        calendar: 'default',
        methodology: 'WATERFALL',
      },
    ],
    statusSummary: {
      health_band: 'not_computable',
      health_band_source: 'derived',
      band_basis: 'p80_vs_commitment',
      engine_band: 'not_computable',
      health_reason: reason,
    },
  });
  await page.goto(`/projects/${PROJECT_ID}/board`);
}

const chip = (page: Page) => page.getByTestId('shell2-health');
const panel = (page: Page) => page.getByRole('dialog', { name: 'Why health is not computable' });

test.describe('Header health help (#5655)', () => {
  test('hover explains it, and Set commitment opens the dialog', async ({ page }) => {
    await setup(page, 'no_commitment');
    await chip(page).hover();
    await expect(page.getByRole('tooltip')).toContainText('this project has none');

    await chip(page).click();
    await expect(panel(page)).toContainText('commit a baseline');
    await expect(page.getByRole('tooltip')).toHaveCount(0);

    await page.keyboard.press('Escape');
    await expect(panel(page)).toHaveCount(0);
    await expect(chip(page)).toBeFocused();

    await chip(page).press('Enter');
    await panel(page).getByRole('button', { name: 'Set commitment' }).click();
    await expect(page.getByRole('dialog', { name: 'Set commitment' })).toBeVisible();
  });

  test('with no forecast, the panel leads to where one is run', async ({ page }) => {
    await setup(page, 'no_forecast');
    await chip(page).click();
    await panel(page).getByRole('link', { name: 'Run the forecast' }).click();
    await expect(page).toHaveURL(new RegExp(`/projects/${PROJECT_ID}/forecast$`));
    await expect(panel(page)).toHaveCount(0);
  });

  test.describe('on a phone', () => {
    test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

    test('a tap opens the panel inside the viewport, on a 44px target', async ({ page }) => {
      await setup(page, 'no_commitment');
      // The scan reads the hit area the browser resolves, which a class cannot prove.
      const reach = await chip(page).evaluate((el) => {
        const box = el.getBoundingClientRect();
        const x = box.left + box.width / 2;
        let count = 0;
        for (let y = box.top - 30; y <= box.bottom + 30; y += 1) {
          if (el.contains(document.elementFromPoint(x, y))) count += 1;
        }
        return count;
      });
      expect(reach).toBeGreaterThanOrEqual(43);

      await chip(page).tap();
      await expect(panel(page)).toBeVisible();
      await expect(page.getByRole('tooltip')).toHaveCount(0);
      const box = await panel(page).boundingBox();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(390);

      // A second tap closes it, and the tooltip does not take its place.
      await chip(page).tap();
      await expect(panel(page)).toHaveCount(0);
      await expect(page.getByRole('tooltip')).toHaveCount(0);
    });
  });
});
