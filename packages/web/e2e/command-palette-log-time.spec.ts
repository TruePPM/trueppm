import { test, expect, type Page } from './fixtures/coverage';
import {
  openCommandPalette,
  setupAuth,
  setupApiMocks,
  setupCatchAll,
  type ProjectFixture,
} from './fixtures';
import type { Locator } from '@playwright/test';
import { searchButton } from './fixtures/shell2';

/**
 * E2E for the ⌘K "Log time on <last task>" quick action (#1211, carved from #647).
 *
 * The last-opened task is a client-side signal (localStorage, keyed by user id), so
 * the specs seed it directly. Golden path: open → action → the palette closes and the
 * log time popover opens on that task → type a time → submit. Edge states: a refused
 * write stays in the form, a Viewer never sees the action, and focus moves into the form
 * and back to the page.
 */

const PROJECT: ProjectFixture = { id: 'cmdk-lt-proj', name: 'Apollo Redesign' };
const TASK_ID = 'cmdk-lt-task-1';

async function setup(page: Page, opts: { selfRole?: number; seed?: boolean } = {}): Promise<void> {
  const seed = opts.seed ?? true;
  await page.addInitScript(
    ({ key, value, seedIt }) => {
      if (seedIt) localStorage.setItem(key, value);
    },
    {
      key: 'trueppm:last-task:e2e-user',
      value: JSON.stringify({
        taskId: TASK_ID,
        projectId: PROJECT.id,
        name: 'Wire the settings form',
        ref: 'APO-T-7',
      }),
      seedIt: seed,
    },
  );
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, {
    projects: [PROJECT],
    projectId: PROJECT.id,
    selfRole: opts.selfRole,
  });
  await page.goto('/me/work');
  // `goto` resolves before the app has mounted (the shell also waits on the
  // /edition/ read), and a ⌘K pressed before then is dropped. Wait for the shell.
  await expect(searchButton(page)).toBeVisible();
}

const CREATED = {
  id: 'entry-lt-1',
  task: TASK_ID,
  user: 1,
  minutes: 45,
  entry_date: new Date().toISOString().slice(0, 10),
  note: '',
  source: 'manual',
  server_version: 1,
  created_at: new Date().toISOString(),
};

/** The one-row action for the last task opened; "Log time…" beside it opens the full form. */
const lastTaskRow = (dialog: Locator) =>
  dialog.getByRole('option', { name: /Log time on Wire the settings form/ });

const logForm = (page: Page) => page.getByRole('dialog', { name: 'Log time' });
const timeField = (form: Locator) => form.getByRole('textbox', { name: 'Time' });

test.describe('command palette: log time on last task', () => {
  test('open → action → time → submit logs once on that task', async ({ page }) => {
    await setup(page);
    let body: Record<string, unknown> | null = null;
    await page.route('**/api/v1/tasks/*/time-entries/', async (route) => {
      body = route.request().postDataJSON() as Record<string, unknown>;
      await route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify(CREATED),
      });
    });

    const { dialog, search } = await openCommandPalette(page);
    await search.fill('log time');
    const option = lastTaskRow(dialog);
    await expect(option).toBeVisible();
    await option.click();

    await expect(dialog).toBeHidden();
    const form = logForm(page);
    await expect(form.getByText('Wire the settings form')).toBeVisible();
    await expect(timeField(form)).toBeFocused();
    await timeField(form).fill('45m');
    await timeField(form).press('Enter');

    await expect(form).toHaveCount(0);
    await expect(page.getByText('Logged 0:45 to Wire the settings form')).toBeVisible();
    expect(body).toMatchObject({ minutes: 45 });
  });

  test('a refused write stays in the form with the server reason (AC4.8)', async ({ page }) => {
    await setup(page);
    await page.route('**/api/v1/tasks/*/time-entries/', (route) =>
      route.fulfill({
        status: 400,
        contentType: 'application/json',
        body: JSON.stringify({ entry_date: ['Time cannot be logged in the future.'] }),
      }),
    );

    const { dialog, search } = await openCommandPalette(page);
    await search.fill('log time');
    await lastTaskRow(dialog).click();
    const form = logForm(page);
    await timeField(form).fill('30m');
    await timeField(form).press('Enter');

    await expect(form.getByRole('alert')).toHaveText('Time cannot be logged in the future.');
    await expect(timeField(form)).toHaveValue('30m');
  });

  test('Escape closes the form and puts focus back on the page', async ({ page }) => {
    await setup(page);
    const { dialog, search } = await openCommandPalette(page);
    await search.fill('log time');
    await lastTaskRow(dialog).click();
    await expect(timeField(logForm(page))).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(logForm(page)).toHaveCount(0);
    await expect(page.locator('#main-content')).toBeFocused();
  });

  test('the action is absent for a Viewer', async ({ page }) => {
    await setup(page, { selfRole: 1 });
    const { dialog, search } = await openCommandPalette(page);
    await search.fill('log time');
    // "Log time…" is the full form for any of the person's tasks, not this project's.
    await expect(dialog.getByRole('option', { name: /^Log time…/ })).toBeVisible();
    await expect(dialog.getByRole('option', { name: /Log time on/ })).toHaveCount(0);
  });

  test('the action is absent when no task has been opened', async ({ page }) => {
    await setup(page, { seed: false });
    const { dialog, search } = await openCommandPalette(page);
    await search.fill('log time');
    await expect(dialog.getByRole('option', { name: /Log time on/ })).toHaveCount(0);
  });

  test('a 404 (task gone) is refused in the form and the stale action is forgotten', async ({
    page,
  }) => {
    await setup(page);
    await page.route('**/api/v1/tasks/*/time-entries/', (route) =>
      route.fulfill({
        status: 404,
        contentType: 'application/json',
        body: JSON.stringify({ detail: 'Not found.' }),
      }),
    );

    const first = await openCommandPalette(page);
    await first.search.fill('log time');
    await lastTaskRow(first.dialog).click();
    const form = logForm(page);
    await timeField(form).fill('30m');
    await timeField(form).press('Enter');
    await expect(form.getByRole('alert')).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(form).toHaveCount(0);
    const again = await openCommandPalette(page);
    await again.search.fill('log time');
    await expect(again.dialog.getByRole('option', { name: /Log time on/ })).toHaveCount(0);
  });
});
