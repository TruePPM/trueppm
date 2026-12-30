import { test, expect } from './fixtures/coverage';
import { openMoreViews, viewTabs } from './fixtures/shell2';
import { setupCatchAll } from './fixtures/api-mocks';

/**
 * Program view navigation E2E (#1920).
 *
 * The program header is the SOLE navigation home for the eight program views: shell v2
 * shows Overview, Plan, Deliver and People as tabs and keeps the rest under More. This
 * spec confirms each view has a link with its own route and that clicking it arrives, so
 * no view is orphaned.
 */

const ME_ID = 'user-alice';
const PROGRAM_ID = 'e2e-program-00000000-0000-0000-0000-000000001920';

const FIXTURE_ME = {
  id: ME_ID,
  username: 'alice',
  display_name: 'Alice',
  initials: 'AL',
  email: 'alice@example.com',
  can_access_admin_settings: true,
};

const FIXTURE_PROGRAM = {
  id: PROGRAM_ID,
  server_version: 1,
  name: 'Phase 2 Modernization',
  description: 'Q3 platform rebuild',
  methodology: 'HYBRID',
  effective_methodology: 'HYBRID',
  created_by: ME_ID,
  created_at: '2026-05-18T00:00:00Z',
  updated_at: '2026-05-18T00:00:00Z',
  my_role: 400,
  my_role_label: 'Program Admin',
  project_count: 0,
  member_count: 1,
};

const FIXTURE_ROLLUP = {
  aggregation_policy: 'worst',
  policy_available: true,
  project_count: 0,
  program_health: 'unknown',
  kpis: {},
};

// The eight program views (ADR-0095), as [route segment, label on screen].
const TAB_VIEWS = [
  ['overview', 'Overview'],
  ['schedule', 'Plan'],
  ['backlog', 'Deliver'],
  ['resources', 'People'],
] as const;
const MORE_VIEWS = [
  ['projects', 'Projects'],
  ['members', 'Members'],
  ['assets', 'Assets'],
  ['settings', 'Settings'],
] as const;

type Page = import('@playwright/test').Page;

async function setup(page: Page) {
  await page.addInitScript(() => {
    localStorage.setItem(
      'trueppm-auth',
      JSON.stringify({
        state: {
          accessToken: 'e2e-token',
          refreshToken: 'e2e-refresh',
          isAuthenticated: true,
        },
        version: 0,
      }),
    );
  });

  const pj = (data: unknown) => JSON.stringify(data);
  const ok = (data: unknown) => (r: import('@playwright/test').Route) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: pj(data) });

  await setupCatchAll(page);

  await page.route('**/api/v1/auth/me/', ok(FIXTURE_ME));
  await page.route('**/api/v1/edition/', ok({ edition: 'community' }));
  await page.route('**/api/v1/projects/', ok({ results: [], count: 0, next: null, previous: null }));
  await page.route('**/api/v1/me/work/**', ok({ results: [], due_today_count: 0 }));
  await page.route('**/api/v1/programs/', ok({ results: [FIXTURE_PROGRAM], count: 1, next: null, previous: null }));
  await page.route(`**/api/v1/programs/${PROGRAM_ID}/`, ok(FIXTURE_PROGRAM));

  // Each program-view page's primary read, mocked to a benign empty/200 shape so
  // the view renders its real (empty-state) content rather than 404-ing into the
  // shell-preserving error boundary.
  await page.route(`**/api/v1/programs/${PROGRAM_ID}/rollup/`, ok(FIXTURE_ROLLUP));
  await page.route(`**/api/v1/programs/${PROGRAM_ID}/projects/`, ok([]));
  await page.route(`**/api/v1/programs/${PROGRAM_ID}/backlog-items/**`, ok({ results: [], count: 0, next: null, previous: null }));
  await page.route(`**/api/v1/programs/${PROGRAM_ID}/members/**`, ok([]));
  await page.route(
    `**/api/v1/programs/${PROGRAM_ID}/schedule/`,
    ok({
      program_id: PROGRAM_ID,
      start_date: null,
      finish_date: null,
      projects: [],
      tasks: [],
      links: [],
      critical_path: [],
      cross_project_edge_count: 0,
    }),
  );
  await page.route(`**/api/v1/programs/${PROGRAM_ID}/resource-contention/**`, ok({ resources: [] }));
  await page.route(`**/api/v1/programs/${PROGRAM_ID}/assets/`, ok({ results: [], count: 0, next: null, previous: null }));
  await page.route('**/api/v1/ws/ticket/', ok({ ticket: 'e2e' }));
}

test.describe('Program views are reachable from the header (#1920)', () => {
  test('the program header exposes every program view with the right href', async ({ page }) => {
    await setup(page);
    await page.goto(`/programs/${PROGRAM_ID}/overview`);

    for (const [view, tab] of TAB_VIEWS) {
      await expect(viewTabs(page).getByRole('link', { name: tab })).toHaveAttribute(
        'href',
        `/programs/${PROGRAM_ID}/${view}`,
      );
    }
    const more = await openMoreViews(page);
    for (const [view, label] of MORE_VIEWS) {
      await expect(more.getByRole('menuitem', { name: label })).toHaveAttribute(
        'href',
        `/programs/${PROGRAM_ID}/${view}`,
      );
    }
  });

  test('clicking each header link navigates to that view — no orphaned views', async ({ page }) => {
    await setup(page);
    await page.goto(`/programs/${PROGRAM_ID}/overview`);

    for (const [view, tab] of TAB_VIEWS) {
      const link = viewTabs(page).getByRole('link', { name: tab });
      await link.click();
      await page.waitForURL(`**/programs/${PROGRAM_ID}/${view}`);
      await expect(link).toHaveAttribute('aria-current', 'page');
    }
    for (const [view, label] of MORE_VIEWS) {
      await (await openMoreViews(page)).getByRole('menuitem', { name: label }).click();
      await page.waitForURL(`**/programs/${PROGRAM_ID}/${view}`);
      // The header persists across every jump, and the open view reads as current.
      const menu = await openMoreViews(page);
      await expect(menu.getByRole('menuitem', { name: label })).toHaveAttribute(
        'aria-current',
        'page',
      );
      await page.keyboard.press('Escape');
      await expect(menu).toHaveCount(0);
    }
  });
});
