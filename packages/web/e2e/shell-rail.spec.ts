import { test, expect, type Page } from './fixtures/coverage';
import {
  setupAuth,
  setupApiMocks,
  setupCatchAll,
  setupPinned,
  type ProjectFixture,
} from './fixtures';
import { pinShellV1 } from './fixtures/shell-pin';

// The v1 left rail. v2 rail: shell-v2.spec.ts.
test.beforeEach(async ({ page }) => {
  await pinShellV1(page);
});

/**
 * Left-rail 3-tier restructure E2E (#1642).
 *
 * The rail now renders the active project's methodology-adaptive grouped views in
 * its "This project" tier — read from the SAME composition the TopBar view bar uses
 * (`useGroupedProjectViews`), so `activity`/`assets` and every future view appear
 * automatically. Off a project the tier collapses to the pinned list, never a view
 * band. This spec covers:
 *   - the rail shows the project's grouped views (Plan/Deliver/Track/People) on
 *     /projects/:id/overview, scoped to the rail's OWN "Project views" nav so it
 *     never collides with the TopBar's "View" nav (which still renders until #1643);
 *   - clicking the rail's Activity and Assets rows navigates to those views;
 *   - off a project the rail shows pinned projects, not view groups.
 *
 * Every project-scoped endpoint the Overview page reads is mocked with its real
 * shape (via `setupApiMocks` + the blocked roll-up) so the page never crashes on an
 * unmocked object endpoint (#1190 lesson) and tears the rail out mid-interaction.
 */

const PROJECT_ID = 'e2e-rail-00000000-0000-0000-0000-000000000042';

const PROJECT: ProjectFixture = {
  id: PROJECT_ID,
  name: 'Rail Restructure Project',
  description: '',
  start_date: '2026-01-01',
  calendar: 'default',
  program: null,
  program_detail: null,
  health: 'ON_TRACK',
  methodology: 'HYBRID',
  // The rail (like the bar) reads the SERVER-RESOLVED preset — HYBRID surfaces
  // every group so Activity + Assets (TRACK) are present (the regression guard).
  effective_methodology: 'HYBRID',
};

async function setup(page: Page) {
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, { projects: [PROJECT], projectId: PROJECT_ID });
  // Overview page mounts useProjectBlocked (ADR-0124); an unmocked 401/404 here
  // trips the session-expired modal and blocks the rail interaction.
  await page.route(`**/api/v1/projects/${PROJECT_ID}/blocked/`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ project_id: PROJECT_ID, count: 0, blocked: [] }),
    }),
  );
  // My Work (rail You-card badge + the off-project landing page) reads this.
  await page.route('**/api/v1/me/work/**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        results: [],
        next: null,
        previous: null,
        active_sprints: [],
        due_today_count: 0,
        retro_action_items: [],
      }),
    }),
  );
}

test.describe('Left-rail 3-tier restructure (#1642)', () => {
  // The rail is the `complementary` landmark; scope every rail assertion to it so
  // its view links/groups never collide with the TopBar's identical "View" nav
  // (which still renders until #1643).
  const railOf = (page: Page) => page.getByRole('complementary', { name: 'Primary navigation' });

  test('the "This project" tier shows the grouped views on a project route', async ({ page }) => {
    await setup(page);
    await page.goto(`/projects/${PROJECT_ID}/overview`);

    // Page-rendered signal: the rail's "This project" section header.
    const rail = railOf(page);
    await expect(rail.getByText('This project')).toBeVisible({ timeout: 10_000 });

    // Three verb bands in lifecycle order, then the WORKSPACE scope band — each
    // carrying its sentence-case accessible name (rule 172, ADR-0942 §11 correction B).
    // PEOPLE is retired (ADR-0942 §5).
    await expect(rail.getByRole('group', { name: 'Plan views' })).toBeVisible();
    await expect(rail.getByRole('group', { name: 'Deliver views' })).toBeVisible();
    await expect(rail.getByRole('group', { name: 'Track views' })).toBeVisible();
    await expect(rail.getByRole('group', { name: 'Workspace views' })).toBeVisible();
    await expect(rail.getByRole('group', { name: 'People views' })).toHaveCount(0);

    // Dashboard leads TRACK (ADR-0942 §7/§8); Activity + Assets are present.
    const track = rail.getByRole('group', { name: 'Track views' });
    await expect(track.getByRole('link', { name: 'Dashboard', exact: true })).toBeVisible();
    await expect(track.getByRole('link', { name: 'Activity' })).toBeVisible();
    await expect(track.getByRole('link', { name: 'Assets' })).toBeVisible();

    // The scope band ends the rail: Team beside Settings, outside the verb sequence.
    const workspace = rail.getByRole('group', { name: 'Workspace views' });
    await expect(workspace.getByRole('link', { name: 'Team' })).toBeVisible();
    await expect(workspace.getByRole('link', { name: 'Settings' })).toBeVisible();
  });

  test('clicking the rail Activity row navigates to the activity view', async ({ page }) => {
    await setup(page);
    await page.goto(`/projects/${PROJECT_ID}/overview`);
    const rail = railOf(page);
    await expect(rail.getByText('This project')).toBeVisible({ timeout: 10_000 });

    await rail.getByRole('link', { name: 'Activity' }).click();
    await expect(page).toHaveURL(new RegExp(`/projects/${PROJECT_ID}/activity$`));
  });

  test('clicking the rail Assets row navigates to the assets view', async ({ page }) => {
    await setup(page);
    await page.goto(`/projects/${PROJECT_ID}/overview`);
    const rail = railOf(page);
    await expect(rail.getByText('This project')).toBeVisible({ timeout: 10_000 });

    // `exact` to avoid the sidebar "My Assets" personal link (#1980).
    await rail.getByRole('link', { name: 'Assets', exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/projects/${PROJECT_ID}/assets$`));
  });

  test('off a project the rail shows the pinned band, not view groups', async ({ page }) => {
    await setup(page);
    // Pin the project so the off-project tier has a row to show. Pins are server
    // state as of #2390 — seeded through the endpoint, not localStorage.
    await setupPinned(page, [
      { kind: 'project', id: PROJECT_ID, name: 'Rail Restructure Project' },
    ]);
    await page.goto('/me/work');

    // The rail (complementary landmark) renders the pinned band off a project.
    const rail = railOf(page);
    await expect(rail).toBeVisible({ timeout: 10_000 });
    await expect(rail.getByText('Pinned', { exact: true })).toBeVisible();
    // No "This project" view band / group landmarks off a project.
    await expect(rail.getByText('This project')).toHaveCount(0);
    await expect(rail.getByRole('group', { name: 'Track views' })).toHaveCount(0);
  });

  test('the "You" card shows the role label under the name (#1919)', async ({ page }) => {
    await setup(page);
    await page.goto(`/projects/${PROJECT_ID}/overview`);

    // The identity block role line reads role_label off the same self-membership
    // row `useCurrentUserRole` fetches (mocked as "Project Manager" in the
    // fixture's ?self=true response) — not a client-reformatted string.
    const rail = railOf(page);
    await expect(rail).toBeVisible({ timeout: 10_000 });
    // On a project route the tier is folded (#3473), so the role line arrives with
    // the disclosure. It is still the ONLY place the rail states the user's role.
    await rail.getByRole('button', { name: /Show personal destinations/ }).click();
    await expect(rail.getByText('Project Manager')).toBeVisible();
  });

  test('the Notifications row shows an unread-count badge that clears when read (#1919)', async ({
    page,
  }) => {
    let unreadCount = 4;
    await setup(page);
    await page.route('**/api/v1/me/notifications/**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ count: unreadCount, next: null, previous: null, results: [] }),
      }),
    );
    await page.goto('/me/work');

    const rail = railOf(page);
    await expect(rail).toBeVisible({ timeout: 10_000 });
    await expect(rail.getByRole('link', { name: 'Notifications, 4 unread' })).toBeVisible();

    // Simulate the count clearing (all read) and re-navigate to force a refetch;
    // the badge disappears and the row falls back to the bare "Notifications" name.
    unreadCount = 0;
    await page.goto('/me/timesheet');
    await page.goto('/me/work');
    await expect(rail.getByRole('link', { name: 'Notifications' })).toBeVisible();
    await expect(rail.getByRole('link', { name: 'Notifications, 4 unread' })).toHaveCount(0);
  });

  test('the footer gear opens personal settings from the rail (#1793)', async ({ page }) => {
    // The gear under the "Signed in" identity must lead to the user's own
    // settings — a destination every role can reach — not the admin-gated
    // workspace `/settings` hub (which silently redirects non-admins away).
    await setup(page);
    await page.goto('/me/work');

    const rail = railOf(page);
    await expect(rail).toBeVisible({ timeout: 10_000 });

    const gear = rail.getByRole('link', { name: 'Personal settings' });
    await expect(gear).toHaveAttribute('href', '/me/settings/general');
    await gear.click();
    await expect(page).toHaveURL(/\/me\/settings\/general$/);
  });

  test('pins a PROGRAM from the Browse switcher into the Pinned band (#1682)', async ({ page }) => {
    const PROGRAM_ID = 'e2e-prog-00000000-0000-0000-0000-000000001682';
    let pinnedNow = false;
    await setup(page);
    // usePrograms reads GET /programs/ — the base fixture leaves it empty, so
    // mock one program the switcher can render a pin toggle for.
    await page.route('**/api/v1/programs/', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          count: 1,
          next: null,
          previous: null,
          results: [
            {
              id: PROGRAM_ID,
              name: 'Atlas Program',
              code: 'ATL',
              color: null,
              health: 'ON_TRACK',
              methodology: 'HYBRID',
              project_count: 0,
              member_count: 1,
              is_pinned: pinnedNow,
            },
          ],
        }),
      }),
    );

    // Pins are server state (#2390), so the mock must BE stateful: the toggle
    // POSTs, then `onSettled` refetches both the program list and the pins
    // collection. A stateless mock would answer the refetch with the pre-click
    // world and visibly un-pin the item the user just pinned.
    await page.route(`**/api/v1/programs/${PROGRAM_ID}/pin/`, (route) => {
      pinnedNow = route.request().method() === 'POST';
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    });
    await page.route('**/api/v1/me/pinned/', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(
          pinnedNow
            ? [
                {
                  kind: 'program',
                  id: PROGRAM_ID,
                  name: 'Atlas Program',
                  code: 'ATL',
                  program_id: null,
                  program_name: null,
                  pinned_at: '2026-01-01T00:00:00Z',
                },
              ]
            : [],
        ),
      }),
    );
    await page.goto('/me/work');

    const rail = railOf(page);
    await expect(rail).toBeVisible({ timeout: 10_000 });

    // Programs live in the Tier-3 Browse switcher; open it, then pin the program
    // header's pin toggle (hover-revealed; Playwright hovers as part of click).
    await rail.getByRole('button', { name: 'Browse projects and programs' }).click();
    await rail.getByRole('button', { name: 'Pin Atlas Program' }).click();

    // App-wide toast confirms, and the program now shows in the Pinned band
    // (the "Workspace navigation" landmark), scoped so the switcher header copy
    // doesn't collide in strict mode.
    await expect(page.getByText('Pinned Atlas Program')).toBeVisible();
    const pinnedBand = rail.getByRole('navigation', { name: 'Workspace navigation' });
    await expect(pinnedBand.getByRole('button', { name: 'Unpin Atlas Program' })).toBeVisible();
  });

  // Browse type-to-filter (#2060). Programs read GET /programs/, projects read the
  // setupApiMocks project list; both are mocked with real shapes.
  const ATLAS_ID = 'e2e-prog-00000000-0000-0000-0000-000000002060';
  const BOREALIS_ID = 'e2e-prog-00000000-0000-0000-0000-000000002061';
  const browseProject = (n: number, name: string, program: string | null): ProjectFixture => ({
    id: `e2e-bf-00000000-0000-0000-0000-${String(n).padStart(12, '0')}`,
    name,
    description: '',
    start_date: '2026-01-01',
    calendar: 'default',
    program,
    program_detail: null,
    health: 'ON_TRACK',
    methodology: 'HYBRID',
    effective_methodology: 'HYBRID',
  });
  async function setupBrowse(page: Page, projects: ProjectFixture[], programNames: string[]) {
    await setupAuth(page);
    await setupCatchAll(page);
    await setupApiMocks(page, { projects, projectId: projects[0].id });
    const ids = [ATLAS_ID, BOREALIS_ID];
    await page.route('**/api/v1/programs/', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          count: programNames.length,
          next: null,
          previous: null,
          results: programNames.map((name, i) => ({
            id: ids[i],
            name,
            code: name.slice(0, 3).toUpperCase(),
            color: null,
            health: 'ON_TRACK',
            methodology: 'HYBRID',
            project_count: 1,
            member_count: 1,
            is_pinned: false,
          })),
        }),
      }),
    );
    await page.route('**/api/v1/me/work/**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          results: [],
          next: null,
          previous: null,
          active_sprints: [],
          due_today_count: 0,
          retro_action_items: [],
        }),
      }),
    );
  }
  const MANY = [
    browseProject(1, 'Atlas Launch', ATLAS_ID),
    browseProject(2, 'Borealis Dock', BOREALIS_ID),
    browseProject(3, 'Cedar Alpha', null),
    browseProject(4, 'Cedar Beta', null),
    browseProject(5, 'Delta One', null),
    browseProject(6, 'Delta Two', null),
    browseProject(7, 'Echo Seven', null),
    browseProject(8, 'Foxtrot Eight', null),
  ];

  test('the Browse filter box is absent below 8 programs + projects (#2060)', async ({ page }) => {
    await setupBrowse(page, MANY.slice(0, 3), ['Atlas Program']);
    await page.goto('/me/work');
    const rail = railOf(page);
    await expect(rail).toBeVisible({ timeout: 10_000 });
    await rail.getByRole('button', { name: 'Browse projects and programs' }).click();
    await expect(rail.getByRole('link', { name: /Resources catalog/i })).toBeVisible();
    await expect(rail.getByRole('button', { name: 'Atlas Program', exact: true })).toBeVisible();
    await expect(rail.getByRole('searchbox', { name: 'Filter programs and projects' })).toHaveCount(
      0,
    );
  });

  test('the Browse filter opens the matching program, hides the rest, and resets on reopen (#2060)', async ({
    page,
  }) => {
    await setupBrowse(page, MANY, ['Atlas Program', 'Borealis Program']);
    await page.goto('/me/work');
    const rail = railOf(page);
    await expect(rail).toBeVisible({ timeout: 10_000 });
    const trigger = rail.getByRole('button', { name: 'Browse projects and programs' });
    await trigger.click();
    const filter = rail.getByRole('searchbox', { name: 'Filter programs and projects' });
    await expect(filter).toBeVisible();

    // Program groups start collapsed; a project-name hit expands only its program.
    await expect(rail.getByRole('button', { name: 'Expand Atlas Program' })).toBeVisible();
    await filter.fill('borealis dock');
    await expect(rail.getByRole('button', { name: 'Collapse Borealis Program' })).toBeVisible();
    await expect(rail.getByRole('button', { name: /^Borealis Dock/ }).first()).toBeVisible();
    await expect(rail.getByRole('button', { name: 'Atlas Program', exact: true })).toHaveCount(0);
    await expect(rail.getByRole('button', { name: /^Cedar Alpha/ })).toHaveCount(0);

    // A query that matches nothing shows no program or project rows.
    await filter.fill('zzz-no-such-thing');
    await expect(rail.getByRole('button', { name: 'Borealis Program', exact: true })).toHaveCount(
      0,
    );
    await expect(rail.getByRole('button', { name: /^Cedar Alpha/ })).toHaveCount(0);
    await expect(rail.getByRole('heading', { name: 'Projects' })).toHaveCount(0);

    // Close and reopen: the filter is cleared and the full tree is back.
    await filter.fill('cedar');
    await page.keyboard.press('Escape');
    await expect(rail.getByRole('link', { name: /Resources catalog/i })).toHaveCount(0);
    await trigger.click();
    const reopened = rail.getByRole('searchbox', { name: 'Filter programs and projects' });
    await expect(reopened).toHaveValue('');
    await expect(rail.getByRole('button', { name: 'Atlas Program', exact: true })).toBeVisible();
    await expect(rail.getByRole('button', { name: /^Foxtrot Eight/ })).toBeVisible();
  });

  test('selecting a project from the Browse switcher navigates AND closes the popover (#1964)', async ({
    page,
  }) => {
    await setup(page);
    await page.goto('/me/work');

    const rail = railOf(page);
    await expect(rail).toBeVisible({ timeout: 10_000 });

    // Open the Tier-3 switcher. The Organization group's "Resources" link is the
    // open-state signal — it only renders while the popover is open.
    await rail.getByRole('button', { name: 'Browse projects and programs' }).click();
    await expect(rail.getByRole('link', { name: /Resources catalog/i })).toBeVisible();

    // Select the standalone project from the switcher's Projects list. The
    // row-open button's name carries the health word ("…, on track"); matching it
    // avoids the sibling "Pin Rail Restructure Project" toggle (strict mode).
    await rail.getByRole('button', { name: /Rail Restructure Project, on track/ }).click();

    // Selecting a destination is terminal: the route changes AND the popover
    // dismisses itself (#1964) — no manual close needed.
    await expect(page).toHaveURL(new RegExp(`/projects/${PROJECT_ID}/today`));
    await expect(rail.getByRole('link', { name: /Resources catalog/i })).toHaveCount(0);
  });
});
