import { test, expect } from './fixtures/coverage';
import type { Page } from './fixtures/coverage';
import { DEFAULT_USER, setupCatchAll } from './fixtures/api-mocks';
import { PID, setupFirstRun } from './fixtures/onboarding';
import { pinShellV1 } from './fixtures/shell-pin';

/**
 * Where keyboard focus goes from the actions a person with no projects is offered
 * (#3134 `T11`). Only a real browser shows this: jsdom keeps focus on a button that becomes
 * disabled.
 *
 * Shell v2 offers them on the `/home` empty state. The previous layout also offered them in
 * its left rail, which has no v2 counterpart, so those specs pin v1.
 */

const pj = (data: unknown, status = 200) => ({
  status,
  contentType: 'application/json',
  body: JSON.stringify(data),
});

/** A set-up workspace with no projects, until `arrive()` is called. */
async function setupEmptyWorkspace(page: Page) {
  await setupCatchAll(page);
  await setupFirstRun(page);
  let arrived = false;
  await page.route('**/api/v1/auth/me/', (route) =>
    route.fulfill(pj({ ...DEFAULT_USER, workspace_role: 400, onboarding_required: false })),
  );
  await page.route('**/api/v1/projects/', async (route) => {
    if (route.request().method() !== 'GET' || arrived) return route.fallback();
    await route.fulfill(pj({ count: 0, next: null, previous: null, results: [] }));
  });
  // `/home` needs the real shape: the catch-all's bare list reads as a failed load.
  await page.route('**/api/v1/me/work/**', (route) =>
    route.fulfill(
      pj({ results: [], next: null, previous: null, active_sprints: [], due_today_count: 0 }),
    ),
  );
  return {
    arrive: () => {
      arrived = true;
    },
  };
}

/** The previous layout's rail. */
const rail = (page: Page) => page.getByRole('navigation', { name: 'Workspace navigation' });

/** Hold the sample load open until the test answers it. */
async function holdSampleLoad(page: Page) {
  let answer: (status: number) => void = () => {};
  const answered = new Promise<number>((resolve) => {
    answer = resolve;
  });
  await page.route('**/api/v1/programs/load-sample/', async (route) => {
    const status = await answered;
    await route.fulfill(
      status === 201
        ? pj(
            {
              program: {
                id: '55555555-6666-4777-8888-999999999999',
                name: 'Atlas Platform Launch',
                is_sample: true,
              },
              landing_project_id: PID,
              sample_key: 'atlas-platform-launch',
            },
            status,
          )
        : pj({ detail: 'boom' }, status),
    );
  });
  return (status: number) => answer(status);
}

test.describe('previous layout: the rail actions keep keyboard focus', () => {
  test('a failed demo load leaves focus on "Load a demo"', async ({ page }) => {
    await pinShellV1(page);
    await setupEmptyWorkspace(page);
    const answer = await holdSampleLoad(page);
    await page.goto('/me/work');

    await rail(page).getByRole('button', { name: 'Load a demo' }).focus();
    await page.keyboard.press('Enter');
    const pending = rail(page).getByRole('button', { name: 'Loading demo…' });
    await expect(pending).toHaveAttribute('aria-disabled', 'true');
    await expect(pending).toBeFocused();

    answer(500);
    await expect(rail(page).getByRole('button', { name: 'Load a demo' })).toBeFocused();
  });

  test('a successful demo load hands focus to the page it opens', async ({ page }) => {
    await pinShellV1(page);
    const { arrive } = await setupEmptyWorkspace(page);
    const answer = await holdSampleLoad(page);
    await page.goto('/me/work');

    await rail(page).getByRole('button', { name: 'Load a demo' }).focus();
    await page.keyboard.press('Enter');
    await expect(rail(page).getByRole('button', { name: 'Loading demo…' })).toBeFocused();

    arrive();
    answer(201);
    await expect(page).toHaveURL(new RegExp(`/projects/${PID}/board`));
    await expect(page.locator('#main-content')).toBeFocused();
  });

  test('creating from the modal, whose opener is gone, focuses the new page', async ({ page }) => {
    await pinShellV1(page);
    const { arrive } = await setupEmptyWorkspace(page);
    await page.goto('/me/work');

    await rail(page).getByRole('button', { name: '+ New project' }).focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: /New project/i });
    await dialog.getByRole('textbox', { name: /^Name/ }).fill('Hangar refit');
    arrive();
    await dialog.getByRole('button', { name: /^Create/ }).click();

    await expect(dialog).toBeHidden();
    await expect(page).toHaveURL(new RegExp(`/projects/${PID}`));
    await expect(page.locator('#main-content')).toBeFocused();
  });
});

test.describe('the /home actions keep keyboard focus', () => {
  const demoButton = (page: Page) => page.getByRole('button', { name: 'Explore a demo project' });

  test('a failed demo load leaves focus on "Explore a demo project"', async ({ page }) => {
    await setupEmptyWorkspace(page);
    const answer = await holdSampleLoad(page);
    await page.goto('/home');

    await demoButton(page).focus();
    await page.keyboard.press('Enter');
    const pending = page.getByRole('button', { name: 'Loading demo…' });
    await expect(pending).toBeVisible();
    await expect(pending).toBeFocused();

    answer(500);
    await expect(demoButton(page)).toBeFocused();
  });

  test('a successful demo load hands focus to the page it opens', async ({ page }) => {
    const { arrive } = await setupEmptyWorkspace(page);
    const answer = await holdSampleLoad(page);
    await page.goto('/home');

    await demoButton(page).focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('button', { name: 'Loading demo…' })).toBeVisible();

    arrive();
    answer(201);
    await expect(page).toHaveURL(new RegExp(`/projects/${PID}/board`));
    await expect(page.locator('#main-content')).toBeFocused();
  });

  test('creating from the modal, whose opener is gone, focuses the new page', async ({ page }) => {
    const { arrive } = await setupEmptyWorkspace(page);
    await page.goto('/home');

    await page.getByRole('button', { name: 'Create your first project' }).focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: /New project/i });
    await dialog.getByRole('textbox', { name: /^Name/ }).fill('Hangar refit');
    arrive();
    await dialog.getByRole('button', { name: /^Create/ }).click();

    await expect(dialog).toBeHidden();
    await expect(page).toHaveURL(new RegExp(`/projects/${PID}`));
    await expect(page.locator('#main-content')).toBeFocused();
  });
});
