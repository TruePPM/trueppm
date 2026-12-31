import { test, expect, type Page } from './fixtures/coverage';
import { setupApiMocks, setupAuth, setupCatchAll } from './fixtures';
import { expectNoA11yViolations } from './fixtures/a11y';
import { DEFAULT_USER } from './fixtures/api-mocks';
import { pinShellV1 } from './fixtures/shell-pin';

/**
 * Getting-started checklist (#1413, #3134, #3272).
 *
 * Shell v2, the default, shows it at the top of `/home`. The previous layout showed it in
 * the left rail (and as a row on My Work on a phone); the specs for that placement pin v1.
 *
 * `/auth/me/` and the profile PATCH share one state object: the app refetches
 * after a write, and a stateless mock would undo every dismissal.
 */

const PROJECT_ID = 'e2e00000-0000-0000-0000-000000001413';
const WORKSPACE_ADMIN = 300;

interface Options {
  projectCount?: number;
  refuseSave?: boolean;
  /** All four rows done. */
  finished?: boolean;
  /** The schedule has items but no links: "1 of 2". */
  partial?: boolean;
  /** Which shell v2 home `/home` serves. Leave out for the pinned previous layout. */
  v2Home?: 'contributor' | 'pm' | 'exec' | 'rm';
}

async function setup(
  page: Page,
  { projectCount = 1, refuseSave = false, finished = false, partial = false, v2Home }: Options = {},
) {
  const state = { dismissed: false };
  const json = (body: unknown, status = 200) => ({
    status,
    contentType: 'application/json',
    body: JSON.stringify(body),
  });

  await setupAuth(page);
  if (v2Home) {
    await page.addInitScript(() =>
      localStorage.setItem('trueppm.featureFlags', JSON.stringify({ shell_v2: true })),
    );
  }
  await setupCatchAll(page);
  await setupApiMocks(page, {
    projects: [
      {
        id: PROJECT_ID,
        name: 'Apollo',
        description: '',
        start_date: '2026-04-01',
        calendar: 'default',
        program: null,
        program_detail: null,
        health: 'ON_TRACK',
        methodology: 'HYBRID',
        effective_methodology: 'HYBRID',
      },
    ],
    projectId: PROJECT_ID,
    tasks: [],
  });
  await page.route('**/api/v1/me/work/**', (route) =>
    route.fulfill(
      json({ results: [], next: null, previous: null, active_sprints: [], due_today_count: 0 }),
    ),
  );
  // The delivery home reads the program list; no programs is its shortest page.
  await page.route('**/api/v1/programs/', (route) =>
    route.fulfill(json({ count: 0, next: null, previous: null, results: [] })),
  );
  await page.route('**/api/v1/auth/me/', (route) =>
    route.fulfill(
      json({
        ...DEFAULT_USER,
        ...(v2Home && {
          landing: {
            intent: 'my_work',
            path: '/me/work',
            resolved_by: 'role_policy',
            home: v2Home,
            home_program: null,
          },
        }),
        workspace_role: WORKSPACE_ADMIN,
        getting_started_dismissed: state.dismissed,
      }),
    ),
  );
  await page.route('**/api/v1/auth/me/profile/', async (route) => {
    if (refuseSave) {
      await route.fulfill(json({ detail: 'Server error.' }, 500));
      return;
    }
    const body = route.request().postDataJSON() as { getting_started_dismissed?: boolean };
    if (body.getting_started_dismissed !== undefined) {
      state.dismissed = body.getting_started_dismissed;
    }
    await route.fulfill(
      json({
        default_landing: 'my_work',
        hidden_views: [],
        getting_started_dismissed: state.dismissed,
      }),
    );
  });
  await page.route('**/api/v1/auth/me/getting-started/', (route) =>
    route.fulfill(
      json({
        project_count: projectCount,
        teammate_invited: finished,
        schedule_project_id: projectCount > 0 ? PROJECT_ID : null,
        schedule_has_items: finished || partial,
        schedule_has_dependencies: finished,
        commitment_set: finished,
      }),
    ),
  );
}

const panel = (page: Page) => page.getByRole('region', { name: /^Getting started/ });
const accountButton = (page: Page) => page.getByRole('button', { name: /Account/ });
const menuRow = (page: Page) => page.getByRole('button', { name: 'Getting started · 3 left' });

test.describe('Getting-started checklist, previous layout desktop', () => {
  // The rail panel. Shell v2's counterpart is "sits on /home, dismisses, re-opens and
  // survives reloads without touching the rail" below.
  test('dismiss and re-open both survive a reload, with focus where the user needs it', async ({
    page,
  }) => {
    await pinShellV1(page);
    await setup(page);
    await page.goto('/me/work');

    await expect(panel(page).getByText('1 of 4 done')).toBeVisible();
    for (const name of ['Invite a teammate', 'Build a schedule']) {
      const box = await panel(page).getByRole('link', { name }).boundingBox();
      expect(box?.height).toBeGreaterThanOrEqual(24);
    }
    await panel(page).getByRole('button', { name: 'Dismiss' }).click();
    await expect(panel(page)).toHaveCount(0);
    await expect(accountButton(page)).toBeFocused();

    await page.reload();
    await expect(page.getByRole('heading', { name: /E2E User/ })).toBeVisible();
    await accountButton(page).click();
    await expect(menuRow(page)).toBeVisible();
    await expect(panel(page)).toHaveCount(0);

    await menuRow(page).click();
    await expect(panel(page)).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Getting started' })).toBeFocused();

    await page.reload();
    await expect(panel(page)).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Getting started' })).not.toBeFocused();
  });

  // 900px is tall enough that the sidebar navigation above the panel fits. 720px is not: with
  // nothing pinned the navigation holds only a hint, the panel squeezes it below that hint's
  // height, and it scrolls. The scan must pass at both, and at 720px the region has to be the
  // keyboard stop that makes it scrollable (and only then, so it is no redundant tab stop at 900).
  for (const height of [900, 720] as const) {
    for (const theme of ['light', 'dark'] as const) {
      test(`finished, ${theme}, ${height}px tall: four done rows, no links, and a menu row that says so`, async ({
        page,
      }, testInfo) => {
        // The rail squeeze below is v1's own; `/home` carries the finished state in v2.
        await pinShellV1(page);
        await page.setViewportSize({ width: 1280, height });
        await page.addInitScript((t) => localStorage.setItem('trueppm.theme', t), theme);
        await page.emulateMedia({ colorScheme: theme });
        await setup(page, { finished: true });
        await page.goto('/me/work');

        await expect(panel(page).getByText('4 of 4 done')).toBeVisible();
        await expect(page.locator('html')).toHaveClass(
          theme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b)/,
        );
        await expect(panel(page).getByRole('listitem').filter({ hasText: 'Done' })).toHaveCount(4);
        await expect(panel(page).getByRole('link')).toHaveCount(0);
        await expect(panel(page).getByRole('button')).toHaveText(['Dismiss']);

        const nav = page.getByRole('navigation', { name: 'Workspace navigation' });
        if (height === 720) {
          await expect(nav).toHaveAttribute('tabindex', '0');
          await nav.focus();
          await expect(nav).toBeFocused();
        } else {
          await expect(nav).not.toHaveAttribute('tabindex');
        }
        await expectNoA11yViolations(page, testInfo);

        await accountButton(page).click();
        await expect(
          page.getByRole('button', { name: 'Getting started · all done' }),
        ).toBeVisible();
      });
    }
  }
});

test.describe('Getting-started checklist, previous layout phone', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  // My Work hosts the row in the previous layout; shell v2's host is `/home`, below.
  test('is one collapsed 44px row on My Work and nothing on a project route', async ({ page }) => {
    await pinShellV1(page);
    await setup(page);
    await page.goto('/me/work');

    const summary = panel(page).getByRole('button', { name: /^Getting started/ });
    await expect(summary).toHaveAttribute('aria-expanded', 'false');
    expect((await summary.boundingBox())?.height).toBe(44);

    await summary.click();
    await expect(panel(page).getByRole('listitem')).toHaveCount(4);
    await panel(page).getByRole('button', { name: 'Dismiss' }).click();
    await expect(panel(page)).toHaveCount(0);

    await accountButton(page).click();
    await menuRow(page).click();
    await expect(summary).toHaveAttribute('aria-expanded', 'true');
    await expect(summary).toBeFocused();

    await page.goto(`/projects/${PROJECT_ID}/board`);
    await accountButton(page).click();
    await expect(
      page.getByRole('button', { name: /Keyboard shortcuts|Log out|Sign out/ }).first(),
    ).toBeVisible();
    await expect(page.getByRole('button', { name: /^Getting started/ })).toHaveCount(0);
  });
});

test.describe('Getting-started checklist, shell v2 desktop', () => {
  test('a refused save brings the panel back and says why', async ({ page }) => {
    await setup(page, { refuseSave: true, v2Home: 'contributor' });
    await page.goto('/home');

    await panel(page).getByRole('button', { name: 'Dismiss' }).click();
    await expect(page.getByText(/Couldn't save your getting-started choice/)).toBeVisible();
    await expect(panel(page)).toBeVisible();
  });

  for (const theme of ['light', 'dark'] as const) {
    test(`finished, ${theme}: four done rows, no links, and a menu row that says so`, async ({
      page,
    }, testInfo) => {
      await page.addInitScript((t) => localStorage.setItem('trueppm.theme', t), theme);
      await page.emulateMedia({ colorScheme: theme });
      await setup(page, { finished: true, v2Home: 'contributor' });
      await page.goto('/home');

      await expect(panel(page).getByText('4 of 4 done')).toBeVisible();
      await expect(page.locator('html')).toHaveClass(
        theme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b)/,
      );
      await expect(panel(page).getByRole('listitem').filter({ hasText: 'Done' })).toHaveCount(4);
      await expect(panel(page).getByRole('link')).toHaveCount(0);
      await expect(panel(page).getByRole('button')).toHaveText(['Dismiss']);
      await expectNoA11yViolations(page, testInfo);

      await accountButton(page).click();
      await expect(page.getByRole('button', { name: 'Getting started · all done' })).toBeVisible();
    });
  }

  for (const theme of ['light', 'dark'] as const) {
    for (const partial of [false, true]) {
      test(`${partial ? 'partly done' : 'first appearance'}, ${theme}: no accessibility violations`, async ({
        page,
      }, testInfo) => {
        await page.addInitScript((t) => localStorage.setItem('trueppm.theme', t), theme);
        await page.emulateMedia({ colorScheme: theme });
        await setup(page, { partial, v2Home: 'contributor' });
        await page.goto('/home');
        await expect(panel(page).getByText('1 of 4 done')).toBeVisible();
        await expect(panel(page).getByText('1 of 2')).toHaveCount(partial ? 1 : 0);
        await expect(panel(page).getByRole('link', { name: 'Set a commitment' })).toHaveAttribute(
          'href',
          `/projects/${PROJECT_ID}/overview?commitment=1`,
        );
        await expectNoA11yViolations(page, testInfo);
        await page.keyboard.press('Escape');
        await expect(panel(page)).toBeVisible();
      });
    }
  }

  test('a workspace with no projects shows no checklist and no menu row', async ({ page }) => {
    await setup(page, { projectCount: 0, v2Home: 'contributor' });
    // Wait for the facts, so the absence below is a verdict and not an unfinished read.
    const facts = page.waitForResponse('**/api/v1/auth/me/getting-started/');
    await page.goto('/home');
    await facts;

    await accountButton(page).click();
    await expect(page.getByRole('button', { name: /Keyboard shortcuts/ })).toBeVisible();
    await expect(page.getByRole('button', { name: /^Getting started/ })).toHaveCount(0);
    await expect(panel(page)).toHaveCount(0);
  });

  test('sits on /home, dismisses, re-opens and survives reloads without touching the rail', async ({
    page,
  }) => {
    await setup(page, { v2Home: 'contributor' });
    await page.goto('/home');

    await expect(panel(page)).toHaveCount(1);
    await expect(panel(page).getByText('1 of 4 done')).toBeVisible();
    // The person collapsed the rail; re-opening the checklist must not undo that.
    await page.getByRole('button', { name: 'Collapse navigation' }).click();
    await expect(page.getByRole('button', { name: 'Expand navigation' })).toBeVisible();

    await panel(page).getByRole('button', { name: 'Dismiss' }).click();
    await expect(panel(page)).toHaveCount(0);
    await expect(accountButton(page)).toBeFocused();

    await page.reload();
    await expect(page.getByRole('heading', { name: /E2E User/ })).toBeVisible();
    await accountButton(page).click();
    await expect(menuRow(page)).toBeVisible();
    await expect(panel(page)).toHaveCount(0);

    await menuRow(page).click();
    await expect(page.getByRole('heading', { name: 'Getting started' })).toBeFocused();
    await expect(page.getByRole('button', { name: 'Expand navigation' })).toBeVisible();

    await page.reload();
    await expect(panel(page)).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Getting started' })).not.toBeFocused();
  });

  test('is on Home only: another route has no panel and no menu row', async ({ page }) => {
    await setup(page, { v2Home: 'contributor' });
    await page.goto('/me/work');

    await expect(page.getByRole('heading', { name: /E2E User/ })).toBeVisible();
    await accountButton(page).click();
    await expect(page.getByRole('button', { name: /Keyboard shortcuts/ })).toBeVisible();
    await expect(page.getByRole('button', { name: /^Getting started/ })).toHaveCount(0);
    await expect(panel(page)).toHaveCount(0);
  });

  for (const theme of ['light', 'dark'] as const) {
    for (const v2Home of ['contributor', 'pm'] as const) {
      test(`above the ${v2Home} home, ${theme}: no accessibility violations`, async ({
        page,
      }, testInfo) => {
        await page.addInitScript((t) => localStorage.setItem('trueppm.theme', t), theme);
        await page.emulateMedia({ colorScheme: theme });
        await setup(page, { partial: true, v2Home });
        await page.goto('/home');
        await expect(panel(page).getByText('1 of 2')).toBeVisible();
        await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
        for (const target of await panel(page).getByRole('link').all()) {
          expect((await target.boundingBox())?.height).toBeGreaterThanOrEqual(44);
        }
        await expectNoA11yViolations(page, testInfo);
      });
    }
  }
});

test.describe('Getting-started checklist, shell v2 phone', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  for (const theme of ['light', 'dark'] as const) {
    test(`collapsed and expanded, ${theme}: no accessibility violations`, async ({
      page,
    }, testInfo) => {
      await page.addInitScript((t) => localStorage.setItem('trueppm.theme', t), theme);
      await page.emulateMedia({ colorScheme: theme });
      await setup(page, { partial: true, v2Home: 'contributor' });
      await page.goto('/home');
      const summary = panel(page).getByRole('button', { name: /^Getting started/ });
      await expect(summary).toHaveAttribute('aria-expanded', 'false');
      await expectNoA11yViolations(page, testInfo);
      await summary.click();
      await expect(panel(page).getByRole('listitem')).toHaveCount(4);
      await expectNoA11yViolations(page, testInfo);
    });
  }

  test('is one collapsed 44px row on /home and nothing on a project route', async ({ page }) => {
    await setup(page, { v2Home: 'contributor' });
    await page.goto('/home');

    const summary = panel(page).getByRole('button', { name: /^Getting started/ });
    await expect(summary).toHaveAttribute('aria-expanded', 'false');
    expect((await summary.boundingBox())?.height).toBe(44);

    await page.goto(`/projects/${PROJECT_ID}/board`);
    await accountButton(page).click();
    await expect(
      page.getByRole('button', { name: /Keyboard shortcuts|Log out|Sign out/ }).first(),
    ).toBeVisible();
    await expect(page.getByRole('button', { name: /^Getting started/ })).toHaveCount(0);
  });

  test('is one collapsed row on /home that dismisses, re-opens and survives a reload', async ({
    page,
  }, testInfo) => {
    await setup(page, { v2Home: 'contributor' });
    await page.goto('/home');

    const summary = panel(page).getByRole('button', { name: /^Getting started/ });
    await expect(summary).toHaveAttribute('aria-expanded', 'false');
    await expect(panel(page)).toHaveCount(1);
    await summary.click();
    await expect(panel(page).getByRole('listitem')).toHaveCount(4);
    await expectNoA11yViolations(page, testInfo);
    await panel(page).getByRole('button', { name: 'Dismiss' }).click();
    await expect(panel(page)).toHaveCount(0);
    await expect(accountButton(page)).toBeFocused();

    await page.reload();
    await expect(page.getByRole('heading', { name: /E2E User/ })).toBeVisible();
    await expect(panel(page)).toHaveCount(0);
    await accountButton(page).click();
    await menuRow(page).click();
    await expect(summary).toHaveAttribute('aria-expanded', 'true');
    await expect(summary).toBeFocused();

    await page.reload();
    await expect(summary).toHaveAttribute('aria-expanded', 'false');

    // One home route per shell: My Work no longer carries the row.
    await page.goto('/me/work');
    await expect(page.getByRole('heading', { name: /E2E User/ })).toBeVisible();
    await expect(panel(page)).toHaveCount(0);
  });
});
