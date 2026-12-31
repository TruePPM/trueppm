import { test, expect, type Page } from './fixtures/coverage';
import {
  paletteSearch,
  setupAuth,
  setupApiMocks,
  setupCatchAll,
  type UserFixture,
} from './fixtures';
import { boardColumn, searchButton } from './fixtures/shell2';

/**
 * Role-context lens — "View focus" (issue 1263, ADR-0162).
 *
 * The lens is a presentation-only per-user preference. Two behaviors are covered
 * end-to-end: the settings switcher writes `role_context` and the choice survives
 * a reload (the AC), and the project index lands on the lens's default view
 * (PM → Schedule, Scrum Master → Board, Unified → Today — ADR-0180).
 */

const PROJECT_ID = 'e2e-rolectx-0000-0000-0000-000000000001';

const FIXTURE_PROJECTS = [
  { id: PROJECT_ID, name: 'Apollo Platform', description: '', start_date: '2026-01-01', calendar: 'default' },
];

function userWithLens(lens: string): UserFixture {
  return {
    id: 'e2e-user',
    username: 'e2euser',
    display_name: 'E2E User',
    initials: 'EU',
    email: 'e2e@example.com',
    default_landing: 'my_work',
    landing: { intent: 'my_work', path: '/me/work', resolved_by: 'preference' },
    hidden_views: [],
    role_context: lens,
  };
}

function json(body: unknown, status = 200) {
  return { status, contentType: 'application/json', body: JSON.stringify(body) };
}

async function setup(page: Page, lens: string) {
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, {
    projects: FIXTURE_PROJECTS,
    projectId: PROJECT_ID,
    user: userWithLens(lens),
  });
}

test.describe('Role-context lens (ADR-0162)', () => {
  test('the View focus switcher writes the lens and it persists across reload', async ({ page }) => {
    await setup(page, 'unified');

    // Stateful /auth/me/ + profile PATCH (registered after setup → take precedence)
    // so the new lens is reflected on refetch and survives a reload.
    let lens = 'unified';
    await page.route('**/api/v1/auth/me/', (route) => route.fulfill(json(userWithLens(lens))));
    await page.route('**/api/v1/auth/me/profile/', async (route) => {
      const body = route.request().postDataJSON() as { role_context?: string };
      if (body.role_context) lens = body.role_context;
      await route.fulfill(json({ default_landing: 'my_work', hidden_views: [], role_context: lens }));
    });

    await page.goto('/me/settings/general');

    const group = page.getByRole('radiogroup', { name: 'View focus' });
    await expect(group.getByRole('radio', { name: /Unified Today/ })).toHaveAttribute('aria-checked', 'true');

    // Switch to PM — optimistic + persisted (the PATCH updates the stateful mock).
    const saved = page.waitForResponse(
      (res) => res.url().includes('/auth/me/profile/') && res.request().method() === 'PATCH',
    );
    await group.getByRole('radio', { name: /^PM/ }).click();
    await expect(group.getByRole('radio', { name: /^PM/ })).toHaveAttribute('aria-checked', 'true');

    // The radio is optimistic: reloading before the PATCH answers would cancel the save.
    await saved;

    // Reload — the lens is re-read from /auth/me/ and stays PM.
    await page.reload();
    await expect(
      page.getByRole('radiogroup', { name: 'View focus' }).getByRole('radio', { name: /^PM/ }),
    ).toHaveAttribute('aria-checked', 'true');
  });

  // Each destination carries a per-view "rendered" locator — a content node that
  // only appears once that view actually mounted — so the redirect test proves the
  // landed view rendered, not merely that the URL changed (a redirect can land the
  // URL and then error the view out).
  for (const { lens, view, rendered } of [
    { lens: 'pm', view: 'schedule', rendered: (p: Page) => p.getByRole('treegrid', { name: 'Item list' }) },
    { lens: 'scrum_master', view: 'board', rendered: (p: Page) => boardColumn(p, 'To Do') },
    { lens: 'unified', view: 'today', rendered: (p: Page) => p.getByRole('heading', { level: 1, name: 'Today' }) },
  ]) {
    test(`the ${lens} lens lands the project index on ${view}`, async ({ page }) => {
      await setup(page, lens);
      await page.goto(`/projects/${PROJECT_ID}`);
      await page.waitForURL(`**/projects/${PROJECT_ID}/${view}`);
      expect(page.url()).toContain(`/projects/${PROJECT_ID}/${view}`);
      // The landed view actually rendered its content, not just the URL bar.
      await expect(rendered(page)).toBeVisible({ timeout: 10_000 });
    });
  }

  // Project *entry* was lens-aware from the start, but every deep-link hardcoded
  // Schedule — so a Scrum Master who found a story in the ⌘K palette (which speaks
  // deliberate agile vocabulary) was dropped onto the CPM Gantt (#2441).
  test('the scrum_master lens deep-links a palette story result to the Board drawer', async ({
    page,
  }) => {
    await setup(page, 'scrum_master');
    await page.route('**/api/v1/me/search/**', (route) =>
      route.fulfill(
        json({
          count: 1,
          next: null,
          previous: null,
          results: [
            {
              id: 'story-login',
              kind: 'task',
              type: 'story',
              title: 'Login form validation',
              program_id: 'prog-1',
              program_name: 'Platform',
              project_id: PROJECT_ID,
              project_name: 'Apollo Platform',
              parent_epic_id: 'epic-login',
              parent_epic_name: 'Login flow',
            },
          ],
        }),
      ),
    );

    await page.goto('/me/work');
    await expect(searchButton(page)).toBeVisible();
    await page.keyboard.press('Control+k');
    const dialog = page.getByRole('dialog', { name: 'Command palette' });
    await expect(dialog).toBeVisible();
    await paletteSearch(page).fill('login');

    const storyRow = dialog.getByRole('option', { name: /Login form validation.*Story/ });
    await expect(storyRow).toBeVisible();
    await storyRow.click();

    // Board, not schedule — and the drawer parameter survives the jump.
    await page.waitForURL(`**/projects/${PROJECT_ID}/board?task=story-login`);
    await expect(boardColumn(page, 'To Do')).toBeVisible({ timeout: 10_000 });
  });
});
