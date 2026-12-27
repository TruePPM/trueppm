import { test, expect } from './fixtures/coverage';
import type { Page } from './fixtures/coverage';
import { DEFAULT_USER, setupCatchAll } from './fixtures/api-mocks';
import { PID, setupFirstRun } from './fixtures/onboarding';

/**
 * Where keyboard focus goes from the rail's zero-project actions (#3134 `T11`). Only a
 * real browser shows this: jsdom keeps focus on a button that becomes disabled.
 */

const pj = (data: unknown, status = 200) => ({
  status,
  contentType: 'application/json',
  body: JSON.stringify(data),
});

/** A set-up workspace with no projects, until `arrive()` is called. */
async function setupEmptyRail(page: Page) {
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
  return {
    rail: page.getByRole('navigation', { name: 'Workspace navigation' }),
    arrive: () => {
      arrived = true;
    },
  };
}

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

test.describe('rail zero-project actions keep keyboard focus', () => {
  test('a failed demo load leaves focus on "Load a demo"', async ({ page }) => {
    const { rail } = await setupEmptyRail(page);
    const answer = await holdSampleLoad(page);
    await page.goto('/me/work');

    await rail.getByRole('button', { name: 'Load a demo' }).focus();
    await page.keyboard.press('Enter');
    const pending = rail.getByRole('button', { name: 'Loading demo…' });
    await expect(pending).toHaveAttribute('aria-disabled', 'true');
    await expect(pending).toBeFocused();

    answer(500);
    await expect(rail.getByRole('button', { name: 'Load a demo' })).toBeFocused();
  });

  test('a successful demo load hands focus to the page it opens', async ({ page }) => {
    const { rail, arrive } = await setupEmptyRail(page);
    const answer = await holdSampleLoad(page);
    await page.goto('/me/work');

    await rail.getByRole('button', { name: 'Load a demo' }).focus();
    await page.keyboard.press('Enter');
    await expect(rail.getByRole('button', { name: 'Loading demo…' })).toBeFocused();

    arrive();
    answer(201);
    await expect(page).toHaveURL(new RegExp(`/projects/${PID}/board`));
    await expect(page.locator('#main-content')).toBeFocused();
  });

  test('creating from the modal, whose opener is gone, focuses the new page', async ({ page }) => {
    const { rail, arrive } = await setupEmptyRail(page);
    await page.goto('/me/work');

    await rail.getByRole('button', { name: '+ New project' }).focus();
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
