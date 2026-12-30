/**
 * iOS Add-to-Home-Screen nudge (ADR-1523 §7, #1426/#1428).
 *
 * The nudge is pure client-side detection, so these specs emulate the platform
 * (user agent, `navigator.standalone`) rather than install anything. Golden path:
 * iPhone Safari sees the card, "Show me how" reveals the steps, and a dismissal
 * survives a reload. Suppression cases: the installed app, Chrome on iOS, desktop.
 * Both shells mount it, so the golden and suppression paths run under each; the
 * phone-layout assertions (44px buttons, above the bottom bar, under a sheet) are
 * measured in shell v2.
 */
import { test, expect } from './fixtures/coverage';
import { setupAuth, setupApiMocks, setupCatchAll } from './fixtures';
import { pinShellV1, pinShellV2 } from './fixtures/shell-pin';
import type { Page } from '@playwright/test';

const IPHONE_SAFARI =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';
const IPHONE_CHROME =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0 Mobile/15E148 Safari/604.1';

const SHELLS = [
  { name: 'shell v2', pin: pinShellV2 },
  { name: 'shell v1', pin: pinShellV1 },
] as const;

async function openSignedInShell(page: Page, pin: (page: Page) => Promise<void>): Promise<void> {
  await pin(page);
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page);
  // The reads of the shell and of either shell's landing page that the shared
  // mocks do not cover, in their real shapes.
  const empty = { count: 0, next: null, previous: null, results: [] };
  const reads: Record<string, unknown> = {
    '**/api/v1/programs/': empty,
    '**/api/v1/workspace/': {
      name: 'Harbor Clinic',
      subdomain: 'harbor',
      timezone: '',
      fiscal_year_start_month: 1,
      fiscal_year_start_day: 1,
      fiscal_year_start_display: 'January 1',
      work_week: [true, true, true, true, true, false, false],
    },
    '**/api/v1/me/timer/': { active: false },
    '**/api/v1/me/work/**': {
      results: [],
      next: null,
      previous: null,
      active_sprints: [],
      due_today_count: 0,
    },
  };
  for (const [glob, body] of Object.entries(reads)) {
    await page.route(glob, (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) }),
    );
  }
  await page.goto('/');
  // Gate on the rendered shell before asserting presence or absence of the nudge.
  await expect(page.getByRole('main')).toBeVisible();
}

for (const shell of SHELLS) {
  test.describe(`iOS install nudge, ${shell.name}`, () => {
    test.describe('iPhone Safari', () => {
      test.use({ userAgent: IPHONE_SAFARI, viewport: { width: 390, height: 844 }, hasTouch: true });

      test('shows, explains the Share steps, and stays dismissed after a reload', async ({
        page,
      }) => {
        await openSignedInShell(page, shell.pin);
        const nudge = page.getByRole('region', { name: 'Install TruePPM' });
        await expect(nudge).toBeVisible();
        await expect(nudge).toContainText('Share, then Add to Home Screen');

        await nudge.getByRole('button', { name: 'Show me how' }).click();
        const steps = nudge.getByRole('list', { name: 'How to install' });
        await expect(steps).toBeFocused();
        await expect(steps).toContainText('Add to Home Screen');

        await nudge.getByRole('button', { name: 'Done' }).click();
        await expect(nudge).toBeHidden();

        await page.reload();
        await expect(page.getByRole('main')).toBeVisible();
        await expect(page.getByRole('region', { name: 'Install TruePPM' })).toHaveCount(0);
      });

      test('is suppressed inside the installed (standalone) app', async ({ page }) => {
        await page.addInitScript(() => {
          Object.defineProperty(navigator, 'standalone', { value: true, configurable: true });
        });
        await openSignedInShell(page, shell.pin);
        await expect(page.getByRole('region', { name: 'Install TruePPM' })).toHaveCount(0);
      });
    });

    test.describe('Chrome on iOS', () => {
      test.use({ userAgent: IPHONE_CHROME, viewport: { width: 390, height: 844 } });
      test('does not show', async ({ page }) => {
        await openSignedInShell(page, shell.pin);
        await expect(page.getByRole('region', { name: 'Install TruePPM' })).toHaveCount(0);
      });
    });

    test('does not show on desktop', async ({ page }) => {
      await openSignedInShell(page, shell.pin);
      await expect(page.getByRole('region', { name: 'Install TruePPM' })).toHaveCount(0);
    });
  });
}

test.describe('iOS install nudge, phone layout in shell v2', () => {
  test.use({ userAgent: IPHONE_SAFARI, viewport: { width: 390, height: 844 }, hasTouch: true });

  test('has 44px buttons, sits above the bottom bar and under an open sheet', async ({ page }) => {
    await openSignedInShell(page, pinShellV2);
    const nudge = page.getByRole('region', { name: 'Install TruePPM' });
    await expect(nudge).toBeVisible();

    for (const name of ['Not now', 'Show me how']) {
      const box = await nudge.getByRole('button', { name }).boundingBox();
      expect(box!.height).toBeGreaterThanOrEqual(44);
    }

    const bar = page.getByRole('navigation', { name: 'Primary navigation' });
    const barBox = await bar.boundingBox();
    const card = await nudge.boundingBox();
    expect(card!.y + card!.height).toBeLessThanOrEqual(barBox!.y);

    // A sheet opened from the bar covers the card, so the card cannot eat the
    // sheet's buttons.
    await bar.getByRole('button', { name: 'Log time' }).click();
    await expect(page.getByRole('dialog')).toBeVisible();
    const center = { x: card!.x + card!.width / 2, y: card!.y + card!.height / 2 };
    await expect
      .poll(() =>
        page.evaluate(
          ({ x, y }) =>
            !!document.elementFromPoint(x, y)?.closest('[data-testid="pwa-install-prompt"]'),
          center,
        ),
      )
      .toBe(false);
  });
});
