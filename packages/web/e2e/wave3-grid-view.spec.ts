/**
 * E2E for the unified Grid view (issue #334 / ADR-0053).
 *
 * Covers the user-visible acceptance criteria from #334:
 * - Single Grid entry; Table and WBS no longer appear as separate top-level views
 * - Mode toggle switches between Flat / Outline / Grouped without route change
 * - Last-used mode persists across reloads (localStorage per project)
 * - Group-by selector visible only in Grouped mode
 * - Data continuity — same task names visible across modes
 * - Legacy /wbs and /list URLs redirect to /grid
 *
 * The deep edit/keyboard-drag flows of Outline mode are covered by the vitest
 * unit suite (jsdom does not exercise @dnd-kit drag at e2e fidelity reliably).
 */
import { test, expect } from './fixtures/coverage';
import { setupCatchAll } from './fixtures';

const FIXTURE_PROJECT_ID = 'e2e-grid-00000000-0000-0000-0000-000000000334';
const BASE_URL = `/projects/${FIXTURE_PROJECT_ID}`;

const FIXTURE_PROJECTS = [
  {
    id: FIXTURE_PROJECT_ID,
    name: 'Grid View Project',
    description: '',
    start_date: '2026-04-01',
    calendar: 'default',
  },
];

const PHASE_TASK = {
  id: 'p1', wbs_path: '1', name: 'Discovery',
  early_start: '2026-04-05', early_finish: '2026-04-30',
  planned_start: '2026-04-05',
  duration: 20, percent_complete: 50, is_critical: false,
  is_milestone: false, is_summary: true, parent_id: null,
  status: 'IN_PROGRESS', total_float: null,
  predecessor_count: 0, is_blocked: false,
  linked_risks_count: 0, linked_risks_max_severity: null,
};

const LEAF_TASK = {
  id: 't1', wbs_path: '1.1', name: 'Stakeholder interviews',
  early_start: '2026-04-07', early_finish: '2026-04-14',
  planned_start: '2026-04-07',
  duration: 7, percent_complete: 30, is_critical: false,
  is_milestone: false, is_summary: false, parent_id: 'p1',
  status: 'IN_PROGRESS',
  total_float: 5,
  predecessor_count: 0, is_blocked: false,
  linked_risks_count: 0, linked_risks_max_severity: null,
  readiness: 'ready',
};

async function setup(page: import('@playwright/test').Page) {
  await page.addInitScript(() => {
    localStorage.setItem(
      'trueppm-auth',
      JSON.stringify({
        state: { accessToken: 'e2e-token', refreshToken: 'e2e-refresh', isAuthenticated: true },
        version: 0,
      }),
    );
  });

  const tasks = [PHASE_TASK, LEAF_TASK];

  // Catch-all FIRST so an unmocked endpoint returns a typed 404 instead of
  // falling through and 401ing, which trips the token-refresh session
  // teardown and races the page render (#2366). Routes below win.
  await setupCatchAll(page);

  await page.route('**/api/v1/projects/', (route) =>
    route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ count: 1, next: null, previous: null, results: FIXTURE_PROJECTS }),
    }),
  );
  // Project detail with HYBRID methodology — defaults Grid to Outline mode.
  await page.route(`**/api/v1/projects/${FIXTURE_PROJECT_ID}/`, (route) =>
    route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({
        id: FIXTURE_PROJECT_ID, name: 'Grid View Project',
        methodology: 'HYBRID', agile_features: false,
        start_date: '2026-04-01',
        // The Grid's write gate since #3034 (ADR-0773 §(d)): the server's
        // `can_author`, not the role ordinal. Without it "+ Task" is correctly
        // absent and this spec's layout assertions have nothing to measure.
        can_author: true,
      }),
    }),
  );
  await page.route('**/api/v1/projects/*/presence/', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) }),
  );
  await page.route('**/api/v1/projects/*/status-summary/', (route) =>
    route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({
        task_count: tasks.length, health_band: 'on_track', monte_carlo_p80: null,
        at_risk_count: 0, critical_count: 0, at_risk_tasks: [], critical_tasks: [],
        last_saved: null, recalculated_at: null,
      }),
    }),
  );
  await page.route(`**/api/v1/projects/${FIXTURE_PROJECT_ID}/sprints/`, (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ count: 0, next: null, previous: null, results: [] }) }),
  );
  await page.route('**/api/v1/tasks/**', (route) =>
    route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ count: tasks.length, next: null, previous: null, results: tasks }),
    }),
  );
  await page.route('**/api/v1/dependencies/**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ count: 0, next: null, previous: null, results: [] }) }),
  );
  // Current-user role (#2145): the Grid gates its create/select/delete controls
  // on Member+; without this the ?self=true query 404s and the pessimistic gate
  // hides "+ Task" and the select box. Return an Admin (300) self-membership.
  await page.route('**/api/v1/projects/*/members/**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: route.request().url().includes('self=true')
        ? JSON.stringify([{ id: 'mem-self', role: 300, role_label: 'Project Manager' }])
        : JSON.stringify({ count: 1, next: null, previous: null, results: [{ id: 'mem-self', role: 300, role_label: 'Project Manager' }] }),
    }),
  );
}

test.describe('Grid view mode switching (#334)', () => {
  test('Outline mode is the default for HYBRID methodology', async ({ page }) => {
    await setup(page);
    await page.goto(`${BASE_URL}/grid`);
    await expect(page.getByRole('treegrid', { name: 'Outline task tree' }))
      .toBeVisible({ timeout: 10_000 });
  });

  test('mode toggle switches Outline → Flat → Grouped and keeps the mode in the URL', async ({ page }) => {
    await setup(page);
    await page.goto(`${BASE_URL}/grid`);
    await expect(page.getByRole('treegrid', { name: 'Outline task tree' })).toBeVisible({ timeout: 10_000 });

    await page.getByRole('button', { name: 'Flat list' }).click();
    await expect(page.getByRole('grid', { name: 'Item list' })).toBeVisible();
    await expect(page).toHaveURL(/\/grid\?mode=flat$/);

    await page.getByRole('button', { name: 'Grouped' }).click();
    await expect(page.getByLabel('Group by dimension')).toBeVisible();
    await expect(page).toHaveURL(/\/grid\?mode=grouped$/);
  });

  test('selected mode persists across reloads (per-project localStorage)', async ({ page }) => {
    await setup(page);
    await page.goto(`${BASE_URL}/grid`);
    await page.getByRole('button', { name: 'Flat list' }).click();
    await expect(page.getByRole('grid', { name: 'Item list' })).toBeVisible();

    await page.reload();
    // Flat mode (role="grid") should be active again, NOT the methodology default Outline.
    await expect(page.getByRole('grid', { name: 'Item list' })).toBeVisible({ timeout: 10_000 });
    await expect(page.getByRole('button', { name: 'Flat list' })).toHaveAttribute('aria-pressed', 'true');
  });

  test('legacy /wbs URL redirects to /grid (Outline mode)', async ({ page }) => {
    await setup(page);
    await page.goto(`${BASE_URL}/wbs`);
    await expect(page).toHaveURL(/\/grid$/, { timeout: 10_000 });
    await expect(page.getByRole('treegrid', { name: 'Outline task tree' })).toBeVisible();
  });

  test('legacy /list URL redirects to /grid', async ({ page }) => {
    await setup(page);
    await page.goto(`${BASE_URL}/list`);
    await expect(page).toHaveURL(/\/grid$/, { timeout: 10_000 });
  });

});

test.describe('Grid view responsive layout (#1701)', () => {
  const PHONE = { width: 390, height: 844 };

  test('Outline grid reflows to a legible two-line card on a phone (no clipped columns)', async ({ page }) => {
    await page.setViewportSize(PHONE);
    await setup(page);
    await page.goto(`${BASE_URL}/grid`);

    const tree = page.getByRole('treegrid', { name: 'Outline task tree' });
    await expect(tree).toBeVisible({ timeout: 10_000 });

    // Both card lines render: name (line 1) and dates + duration (line 2).
    await expect(page.getByText('Stakeholder interviews')).toBeVisible();
    await expect(page.getByText('7d')).toBeVisible();
    // The date-range separator is mobile-only — its presence proves line 2 rendered.
    await expect(page.getByText('→').first()).toBeVisible();

    // The desktop column-header row (with the "Predecessors" label) is hidden < md.
    await expect(page.getByText('Predecessors')).not.toBeVisible();

    // The row content fits the viewport — no horizontal overflow of the scroll
    // container (the pre-fix bug was ~744px of fixed columns overflowing a phone).
    const overflow = await tree.evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(overflow).toBeLessThanOrEqual(1);
    const bodyOverflow = await page.evaluate(
      () => document.body.scrollWidth - document.documentElement.clientWidth,
    );
    expect(bodyOverflow).toBeLessThanOrEqual(1);
  });

  test('Flat grid also fits a phone without horizontal overflow', async ({ page }) => {
    await page.setViewportSize(PHONE);
    // Preseed Flat mode so the page renders Flat directly — avoids a second
    // navigation/click, which deterministically trips the documented auth flake
    // (session-expired modal) at this depth.
    await page.addInitScript((projectId) => {
      localStorage.setItem(`trueppm.grid.mode.${projectId}.v1`, 'flat');
    }, FIXTURE_PROJECT_ID);
    await setup(page);
    await page.goto(`${BASE_URL}/grid`);

    const grid = page.getByRole('grid', { name: 'Item list' });
    await expect(grid).toBeVisible({ timeout: 10_000 });
    await expect(page.getByText('Stakeholder interviews')).toBeVisible();

    const overflow = await grid.evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(overflow).toBeLessThanOrEqual(1);
  });

  for (const width of [320, 360, 390]) {
    test(`toolbar does not overlap the list at ${width}px (#1708, #1710)`, async ({ page }) => {
      // 320px is the narrowest supported width — the toolbar wraps to multiple
      // rows here. The pre-fix bug clamped the wrapping toolbar to a fixed `h-9`,
      // so the wrapped rows overflowed the box and rendered on top of the first
      // task row (the "+ Task"/"CSV" controls overlapping the list).
      await page.setViewportSize({ width, height: 800 });
      await setup(page);
      await page.goto(`${BASE_URL}/grid`);

      const tree = page.getByRole('treegrid', { name: 'Outline task tree' });
      await expect(tree).toBeVisible({ timeout: 10_000 });

      // The bottom-most toolbar control (the overflow trigger) must sit fully above
      // the first task row — no vertical overlap.
      const triggerBottom = await page
        .getByRole('button', { name: 'Grid secondary controls' })
        .evaluate((el) => el.getBoundingClientRect().bottom);
      const firstRowTop = await tree
        .getByRole('row')
        .first()
        .evaluate((el) => el.getBoundingClientRect().top);
      expect(firstRowTop).toBeGreaterThanOrEqual(triggerBottom - 1);

      // The filter takes its own line on a phone, at full touch size.
      const filter = page.getByRole('button', { name: 'Filter', exact: true });
      expect((await filter.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);

      // #1710: secondary controls live in the overflow menu below md.
      await expect(page.getByRole('button', { name: 'Export tasks as CSV' })).toHaveCount(0);
      await page.getByRole('button', { name: 'Grid secondary controls' }).click();
      await expect(page.getByRole('menuitem', { name: 'Export tasks as CSV' })).toBeVisible();
      await expect(page.getByRole('menuitem', { name: 'Expand all' })).toBeVisible();
    });
  }

  test('overflow menu selects every row in flat mode (#1710)', async ({ page }) => {
    await page.setViewportSize(PHONE);
    await page.addInitScript((projectId) => {
      localStorage.setItem(`trueppm.grid.mode.${projectId}.v1`, 'flat');
    }, FIXTURE_PROJECT_ID);
    await setup(page);
    await page.goto(`${BASE_URL}/grid`);
    await expect(page.getByRole('grid', { name: 'Item list' })).toBeVisible({ timeout: 10_000 });

    await page.getByRole('button', { name: 'Grid secondary controls' }).click();
    await page.getByRole('menuitemcheckbox', { name: 'Select all tasks' }).click();
    await expect(page.getByText('2 selected')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Delete', exact: true })).toBeVisible();
  });

  test('overflow menu adds a child of the selected outline row (#1710)', async ({ page }) => {
    await page.setViewportSize(PHONE);
    await setup(page);
    await page.goto(`${BASE_URL}/grid`);
    const tree = page.getByRole('treegrid', { name: 'Outline task tree' });
    await expect(tree).toBeVisible({ timeout: 10_000 });

    await tree.getByText('Stakeholder interviews').click();
    await page.getByRole('button', { name: 'Grid secondary controls' }).click();
    await page.getByRole('menuitem', { name: 'Add child task' }).click();
    await expect(page.getByRole('dialog')).toBeVisible();
  });
});

test.describe('Grid toolbar in grouped mode on a tablet (#5657)', () => {
  // The group-by select is wider at 14px: the toolbar wraps rather than clip the
  // mode toggle beside it (web-rules 366, 516).
  test('the mode toggle keeps its three buttons whole at 768px', async ({ page }) => {
    await page.setViewportSize({ width: 768, height: 800 });
    await setup(page);
    await page.goto(`${BASE_URL}/grid`);
    await page.getByRole('button', { name: 'Grouped' }).click();
    await expect(page.getByLabel('Group by dimension')).toBeVisible();
    const clipped = await page
      .getByRole('group', { name: 'Display mode' })
      .evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(clipped).toBeLessThanOrEqual(0);
  });
});
