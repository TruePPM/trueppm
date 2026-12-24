import { test, expect, type Page } from './fixtures/coverage';
import { PID, WORKSPACE, setupFirstRun } from './fixtures/onboarding';

/**
 * First-run setup end to end: the three stages in one sitting, left and resumed part-way,
 * and on a phone. Each stage's own errors are covered by its own spec.
 */

const heading = (page: Page, name: string) => page.getByRole('heading', { name, level: 1 });

/** From the chooser: pick the bundled sample and load it. */
async function loadSample(page: Page) {
  await expect(heading(page, 'Start your first project')).toBeVisible();
  await page.getByRole('radio', { name: /Explore with sample data/ }).check();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('radio', { name: /Atlas Platform Launch/ }).check();
  await page.getByRole('button', { name: 'Load sample' }).click();
  await expect(heading(page, 'Invite your team')).toBeVisible();
}

async function expectSeededBoard(page: Page) {
  await expect(page).toHaveURL(new RegExp(`/projects/${PID}/board`));
  await expect(page.getByText('Load test the API').first()).toBeVisible();
}

test.describe('first-run setup, start to finish', () => {
  test('names the workspace, loads sample data, invites, and opens the seeded board', async ({
    page,
  }) => {
    const captures = await setupFirstRun(page, { stage: 'workspace' });
    await page.goto('/');
    await expect(page).toHaveURL(/\/onboarding$/);
    const pane = page.getByRole('region', { name: 'Live preview' });

    await page.getByLabel('Workspace name').fill('Globex');
    await expect(pane.getByText('Globex')).toBeVisible();
    await page.getByRole('radio', { name: /Hybrid/ }).check({ force: true });
    await page.getByRole('button', { name: 'Continue' }).click();

    await loadSample(page);
    // The board beside the invite form is the loaded project's own.
    await expect(pane.getByText('Your workspace is live')).toBeVisible();
    await expect(pane.getByRole('region', { name: 'In progress' })).toContainText(
      'Load test the API',
    );

    await page.getByRole('textbox', { name: 'Email 1' }).fill('ana@example.com');
    await page.getByRole('button', { name: 'Open my workspace' }).click();
    await expectSeededBoard(page);

    expect(captures.workspacePatches).toEqual([{ name: 'Globex', methodology: 'HYBRID' }]);
    expect(captures.sampleLoads).toEqual([{ sample: 'atlas-platform-launch' }]);
    expect(captures.invites).toEqual([{ email: 'ana@example.com', role: 100 }]);
    expect(captures.onboardingPatches).toEqual([
      { stage: 'first_project' },
      { stage: 'invite' },
      { state: 'completed' },
    ]);
  });

  test('skipping the invites still opens the project and sends nothing', async ({ page }) => {
    const captures = await setupFirstRun(page);
    await page.goto('/onboarding');
    await loadSample(page);
    await page.getByRole('textbox', { name: 'Email 1' }).fill('ana@example.com');
    await page.getByRole('button', { name: 'Skip for now' }).click();
    await expectSeededBoard(page);
    expect(captures.invites).toEqual([]);
  });

  test('a reload part-way resumes on the same stage with the saved answers', async ({ page }) => {
    const captures = await setupFirstRun(page, { stage: 'workspace' });
    await page.goto('/onboarding');
    await page.getByLabel('Workspace name').fill('Globex');
    await page.getByRole('button', { name: 'Continue' }).click();
    await expect(heading(page, 'Start your first project')).toBeVisible();

    await page.reload();
    await expect(heading(page, 'Start your first project')).toBeVisible();
    await page.getByRole('button', { name: '← Back' }).click();
    await expect(page.getByLabel('Workspace name')).toHaveValue('Globex');

    await page.getByRole('button', { name: 'Continue' }).click();
    await loadSample(page);
    await page.reload();
    await expect(heading(page, 'Invite your team')).toBeVisible();
    expect(captures.sampleLoads).toHaveLength(1);
    // Which project to open lives in the page, so after a reload setup ends at the front page.
    await page.getByRole('button', { name: 'Open my workspace' }).click();
    await expect(page).toHaveURL(/\/me\/work/);
  });
});

test.describe('first-run setup on a phone', () => {
  test.use({ viewport: { width: 375, height: 667 } });

  /** What every step owes a small screen, whatever its content. */
  async function expectCompactStep(page: Page, step: number, primary: string) {
    const strip = page.getByRole('group', { name: 'Setup progress' });
    await expect(strip.getByText(`Step ${step} of 3`)).toBeVisible();
    await expect(strip.locator('[data-state="active"]')).toHaveCount(1);
    await expect(strip.locator('[data-state="done"]')).toHaveCount(step - 1);
    await expect(page.getByRole('complementary', { name: 'Setup progress' })).toBeHidden();

    const button = page.getByRole('button', { name: primary, exact: true });
    await expect(button).toBeInViewport({ ratio: 1 });
    expect((await button.boundingBox())?.height).toBeGreaterThanOrEqual(52);

    const small = await page.getByRole('main').evaluate((main) =>
      [...main.querySelectorAll('button, select, input:not([type=radio])')]
        .concat([...main.querySelectorAll('input[type=radio]')].map((r) => r.closest('label')!))
        .filter((el) => el.getClientRects().length > 0)
        // The help toggle is a glyph inside a sentence, which 2.5.8 exempts.
        .filter((el) => !el.getAttribute('aria-label')?.startsWith('About'))
        .filter((el) => el.getBoundingClientRect().height < 44)
        .map((el) => el.outerHTML.slice(0, 120)),
    );
    expect(small).toEqual([]);
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
  }

  test('every step from workspace to invites fits, with its main button on screen', async ({
    page,
  }) => {
    await setupFirstRun(page, { stage: 'workspace' });
    await page.goto('/onboarding');
    await expect(page.getByLabel('Workspace name')).toHaveValue(WORKSPACE.name);
    await expectCompactStep(page, 1, 'Continue');
    await page.getByRole('button', { name: 'Continue' }).click();

    await expect(heading(page, 'Start your first project')).toBeVisible();
    await expectCompactStep(page, 2, 'Continue');
    await page.getByRole('button', { name: 'Continue' }).click();

    await page.getByRole('radio', { name: /Facility fit-out/ }).check();
    await expectCompactStep(page, 2, 'Preview schedule');
    await page.getByRole('button', { name: 'Preview schedule' }).click();

    const pane = page.getByRole('region', { name: 'Live preview' });
    await expect(pane.getByText('Jan 29, 2027', { exact: true })).toBeVisible();
    await page.getByLabel('Project name').fill('Clinic fit-out');
    // The preview is below the fold here, so its answer is repeated over the button.
    await expect(page.getByText('Planned finish Jan 29, 2027').last()).toBeInViewport();
    await page.getByLabel('Start date', { exact: true }).fill('2027-03-01');
    await expect(page.getByText('Planned finish Mar 26, 2027').last()).toBeInViewport();
    await expectCompactStep(page, 2, 'Create project');
    // The schedule scrolls into view above the footer, never under it.
    const lastRow = pane.getByRole('row', { name: /Order fixtures/ });
    await lastRow.scrollIntoViewIfNeeded();
    await expect(lastRow).toBeInViewport({ ratio: 1 });
    const rowBox = await lastRow.boundingBox();
    const create = page.getByRole('button', { name: 'Create project' });
    expect(rowBox!.y + rowBox!.height).toBeLessThanOrEqual((await create.boundingBox())!.y);
    await create.click();

    const invite = heading(page, 'Invite your team');
    await expect(invite).toBeFocused();
    await expect(invite).toBeInViewport();
    await expectCompactStep(page, 3, 'Open my workspace');
    await page.getByRole('button', { name: 'Open my workspace' }).click();
    await expect(page).toHaveURL(new RegExp(`/projects/${PID}/schedule`));
  });

  test('a very short screen scrolls as one page', async ({ page }) => {
    await page.setViewportSize({ width: 667, height: 375 });
    await setupFirstRun(page);
    await page.goto('/onboarding');
    await expect(heading(page, 'Start your first project')).toBeVisible();
    const last = page.getByRole('radio', { name: /Start blank/ });
    await last.focus();
    await expect(last).toBeInViewport();
    expect(
      await page.evaluate(() => document.documentElement.scrollHeight > window.innerHeight),
    ).toBe(true);
  });
});
