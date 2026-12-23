import { test, expect, type Page } from './fixtures/coverage';
import { openCommandPalette, setupApiMocks, setupAuth, setupCatchAll } from './fixtures';

/**
 * ⌘K findability: the in-context project's settings sections (#2322) and the
 * off-project empty state. All API calls are route-mocked.
 */
const PROJECT_ID = '00000000-0000-0000-0000-000000002322';

async function setup(page: Page): Promise<void> {
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, {
    projects: [{ id: PROJECT_ID, name: 'Apollo' }],
    projectId: PROJECT_ID,
  });
  await page.route(`**/api/v1/projects/${PROJECT_ID}/`, (r) =>
    r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        id: PROJECT_ID,
        name: 'Apollo',
        methodology: 'HYBRID',
        my_role: 300,
        iteration_label: null,
      }),
    }),
  );
}

test.describe('Command palette findability', () => {
  test('from the Schedule, deep-links a section of the project in context', async ({ page }) => {
    await setup(page);
    await page.goto(`/projects/${PROJECT_ID}/schedule`);
    await expect(page.getByRole('button', { name: /command palette/i }).first()).toBeVisible();

    const { dialog, search } = await openCommandPalette(page);
    await search.fill('working calendar');
    const option = dialog.getByRole('option', { name: /Working calendars.*Project · Apollo/ });
    await expect(option).toBeVisible();
    await option.click();
    await expect(page).toHaveURL(new RegExp(`/projects/${PROJECT_ID}/settings#calendars`));
  });

  test('off any project, says project settings are not listed', async ({ page }) => {
    await setup(page);
    await page.goto('/me/work');
    await expect(page.getByRole('button', { name: /command palette/i }).first()).toBeVisible();

    const { dialog, search } = await openCommandPalette(page);
    await search.fill('guardrails');
    await expect(dialog.getByText(/^Project settings aren’t listed here/)).toBeVisible();
    await expect(dialog.getByRole('option')).toHaveCount(0);
  });

  test('lists a section visited from the rail under Recent settings until typing', async ({
    page,
  }) => {
    await setup(page);
    // Recents are stored per user id, so the session needs one.
    await page.route('**/api/v1/auth/me/', (r) =>
      r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ id: 'u1', username: 'pm' }),
      }),
    );
    await page.goto(`/projects/${PROJECT_ID}/settings`);
    await page
      .getByRole('navigation', { name: 'Settings sections' })
      .getByRole('button', { name: 'Working calendars' })
      .click();
    await expect(page).toHaveURL(/#calendars$/);

    const { dialog, search } = await openCommandPalette(page);
    const recents = dialog.getByRole('group', { name: 'Recent settings' });
    await expect(recents.getByRole('option', { name: /Working calendars/ })).toBeVisible();

    await search.fill('working');
    await expect(dialog.getByRole('option', { name: /Working calendars/ }).first()).toBeVisible();
    await expect(recents).toHaveCount(0);
  });

  test('badges an operator-status section as read-only', async ({ page }) => {
    await setup(page);
    await page.route('**/api/v1/auth/me/', (r) =>
      r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ id: 'u1', username: 'ops', workspace_role: 300 }),
      }),
    );
    await page.goto('/me/work');
    await expect(page.getByRole('button', { name: /command palette/i }).first()).toBeVisible();

    const { dialog, search } = await openCommandPalette(page);
    await search.fill('rate limiting');
    await expect(
      dialog.getByRole('option', { name: /API rate limiting.*Read-only/ }),
    ).toBeVisible();
  });

  test('is reachable by tap from the Schedule in shell v2 and says what it finds', async ({
    page,
  }) => {
    await setup(page);
    await page.goto(`/projects/${PROJECT_ID}/schedule?ff=shell_v2`);
    await page
      .locator('header')
      .getByRole('button', { name: 'Search tasks, people, epics, projects and settings' })
      .click();
    await expect(
      page.getByRole('dialog', { name: 'Command palette' }).getByRole('combobox'),
    ).toHaveAttribute('placeholder', /tasks, people, epics, projects, settings/);
  });

  // v1 only: the sidebar holds the shell's one ⌘K opener, and it is not on screen
  // on a phone (closed drawer) or at the collapsed rail.
  for (const [where, width] of [
    ['on a phone', 390],
    ['with the sidebar collapsed', 900],
  ] as const) {
    test(`is reachable by click from the Schedule ${where}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 });
      await setup(page);
      await page.goto(`/projects/${PROJECT_ID}/schedule`);
      await page
        .getByRole('button', { name: 'Search tasks, people, epics, projects and settings' })
        .click();
      await expect(page.getByRole('dialog', { name: 'Command palette' })).toBeVisible();
    });
  }
});
