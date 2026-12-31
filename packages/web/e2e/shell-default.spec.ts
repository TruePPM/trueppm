import { test, expect, type Page } from './fixtures/coverage';
import { expectNoA11yViolations, setupApiMocks, setupAuth, setupCatchAll } from './fixtures';

/**
 * Shell v2 is the default and the v1 shell is an opt-out for one release (ADR-1774).
 * Nothing here seeds the flag: every state is reached the way a person reaches it, and
 * must survive a reload.
 */
const PROJECT_ID = 'e2e00000-0000-0000-0000-000000004758';
const PATH = `/projects/${PROJECT_ID}/risk`;

test.beforeEach(async ({ page }) => {
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, {
    projects: [
      {
        id: PROJECT_ID,
        name: 'Atlas Migration',
        description: '',
        start_date: '2026-04-01',
        calendar: 'default',
      },
    ],
    projectId: PROJECT_ID,
  });
});

const newShell = (page: Page) => page.getByTestId('shell2');
const v1Rail = (page: Page) => page.getByRole('navigation', { name: 'Workspace navigation' });
const storedFlags = (page: Page) =>
  page.evaluate(() => localStorage.getItem('trueppm.featureFlags'));

async function chooseFromAccountMenu(page: Page, name: string) {
  await page.getByRole('button', { name: /^Account/ }).click();
  await page
    .getByRole('dialog', { name: 'User menu' })
    .getByRole('button', { name, exact: true })
    .click();
}

test('a browser with nothing stored gets shell v2, and the default is not saved', async ({
  page,
}) => {
  await page.goto(PATH);
  await expect(newShell(page)).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Views' })).toBeVisible();
  expect(await storedFlags(page)).toBeNull();
});

for (const width of [1280, 390]) {
  test(`the account menu switches to the previous layout and back, across reloads (${width}px)`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(PATH);
    await expect(newShell(page)).toBeVisible();

    await chooseFromAccountMenu(page, 'Switch to previous layout');
    await expect(newShell(page)).toHaveCount(0);
    await expect(page.getByText(/You are using the previous layout/)).toBeVisible();
    await expect(page.getByRole('main')).toBeFocused();
    // The page the person was on stays open.
    expect(new URL(page.url()).pathname).toBe(PATH);

    await page.reload();
    await expect(page.getByRole('button', { name: /^Account/ })).toBeVisible();
    await expect(newShell(page)).toHaveCount(0);

    await chooseFromAccountMenu(page, 'Switch to new layout');
    await expect(newShell(page)).toBeVisible();
    await page.reload();
    await expect(newShell(page)).toBeVisible();
  });
}

test('?ff=-shell_v2 opts out and ?ff=shell_v2 opts back in; both stick', async ({ page }) => {
  await page.goto(`${PATH}?ff=-shell_v2`);
  await expect(v1Rail(page)).toBeVisible();
  await expect(newShell(page)).toHaveCount(0);
  expect(page.url()).not.toContain('ff=');
  await page.reload();
  await expect(v1Rail(page)).toBeVisible();
  await expect(newShell(page)).toHaveCount(0);

  await page.goto(`${PATH}?ff=shell_v2`);
  await expect(newShell(page)).toBeVisible();
  await page.reload();
  await expect(newShell(page)).toBeVisible();
});

for (const theme of ['light', 'dark'] as const) {
  test(`${theme}: a page shared with v1 sits on the sheet, not on a second canvas`, async ({
    page,
  }, testInfo) => {
    await page.addInitScript((t) => localStorage.setItem('trueppm.theme', t), theme);
    await page.emulateMedia({ colorScheme: theme });
    await page.goto(PATH);
    const shared = page.locator('#main-content .bg-app-canvas').first();
    await expect(shared).toBeVisible();
    const [canvas, sheet] = await shared.evaluate((el) => {
      // Painted to a canvas because one color is rgb() and the other oklch().
      const px = (color: string) => {
        const ctx = document.createElement('canvas').getContext('2d')!;
        ctx.fillStyle = color;
        ctx.fillRect(0, 0, 1, 1);
        return [...ctx.getImageData(0, 0, 1, 1).data];
      };
      const sheetEl = el.closest('[class*="bg-p1-surface-1"]')!;
      return [
        px(getComputedStyle(el).backgroundColor),
        px(getComputedStyle(sheetEl).backgroundColor),
      ];
    });
    canvas.forEach((v, i) => expect(Math.abs(v - sheet[i])).toBeLessThanOrEqual(1));

    await page.getByRole('button', { name: /^Account/ }).click();
    await expect(page.getByRole('button', { name: 'Switch to previous layout' })).toBeVisible();
    await expectNoA11yViolations(page, testInfo);
  });
}
