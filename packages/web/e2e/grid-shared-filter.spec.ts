/**
 * The shared filter on the Grid: set from the toolbar, held in the URL, answered by the
 * server's match read. Which rows match each key is tested in the API; these cover the
 * control working end to end, including links made before the keys were shared.
 */
import { test, expect, type Page } from './fixtures/coverage';
import { setupCatchAll } from './fixtures';
import { taskMatchBody } from './fixtures/task-match';

const FIXTURE_PROJECT_ID = 'e2e-fcts-00000000-0000-0000-0000-000000002387';
const GRID_URL = `/projects/${FIXTURE_PROJECT_ID}/grid`;

const REYES = { id: '11111111-1111-4111-8111-111111111111', name: 'A. Reyes' };
const OSEI = { id: '22222222-2222-4222-8222-222222222222', name: 'M. Osei' };
// On the project roster, on none of the rows — the visible `0` case.
const CHEN = { id: '33333333-3333-4333-8333-333333333333', name: 'B. Chen' };

const REVIEW = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Needs review', color: 'teal' };

function task(
  id: string,
  wbs: string,
  name: string,
  status: string,
  assignees: { id: string; name: string }[],
  labels: { id: string; name: string; color: string }[] = [],
) {
  return {
    id,
    wbs_path: wbs,
    name,
    early_start: '2026-04-07',
    early_finish: '2026-04-14',
    planned_start: '2026-04-07',
    duration: 7,
    percent_complete: 0,
    is_critical: false,
    is_milestone: false,
    is_summary: false,
    parent_id: null,
    status,
    assignments: assignees.map((a) => ({
      resource_id: a.id,
      resource_name: a.name,
      units: '1.00',
    })),
    total_float: 5,
    predecessor_count: 0,
    is_blocked: false,
    linked_risks_count: 0,
    linked_risks_max_severity: null,
    labels,
  };
}

const TASKS = [
  task('t1', '1', 'Pour footings', 'IN_PROGRESS', [REYES], [REVIEW]),
  task('t2', '2', 'Rebar inspection sign-off', 'ON_HOLD', [OSEI]),
  task('t3', '3', 'Submit slab mix design', 'IN_PROGRESS', [REYES, OSEI]),
  task('t4', '4', 'Crane pad survey', 'NOT_STARTED', []),
];

async function setup(page: Page) {
  await page.addInitScript(() => {
    localStorage.setItem(
      'trueppm-auth',
      JSON.stringify({
        state: { accessToken: 'e2e-token', refreshToken: 'e2e-refresh', isAuthenticated: true },
        version: 0,
      }),
    );
    // Pin Flat mode so assertions do not depend on the methodology default.
    localStorage.setItem(
      'trueppm.grid.mode.e2e-fcts-00000000-0000-0000-0000-000000002387.v1',
      'flat',
    );
  });

  // Catch-all FIRST so an unmocked endpoint cannot 401 and tear the app down
  // mid-render (#2366). The specific routes below win.
  await setupCatchAll(page);

  await page.route('**/api/v1/projects/', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        count: 1,
        next: null,
        previous: null,
        results: [
          {
            id: FIXTURE_PROJECT_ID,
            name: 'Grid Facets Project',
            description: '',
            start_date: '2026-04-01',
            calendar: 'default',
          },
        ],
      }),
    }),
  );
  // The project detail MUST be mocked — a 404 unmounts the page as ProjectNotFound.
  await page.route(`**/api/v1/projects/${FIXTURE_PROJECT_ID}/`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        id: FIXTURE_PROJECT_ID,
        name: 'Grid Facets Project',
        methodology: 'AGILE',
        agile_features: false,
        start_date: '2026-04-01',
      }),
    }),
  );
  // The Owner facet's catalog. The catch-all would return an empty list here,
  // which reads as "no roster" and silently disables the whole facet — exactly
  // the object-vs-list trap the catch-all rule warns about.
  await page.route('**/api/v1/project-resources/**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        count: 3,
        next: null,
        previous: null,
        results: [REYES, OSEI, CHEN].map((r, i) => ({
          id: `pr-${i}`,
          project: FIXTURE_PROJECT_ID,
          resource: r.id,
          resource_detail: {
            id: r.id,
            name: r.name,
            email: `${r.id}@example.test`,
            job_role: '',
            max_units: '1.00',
            calendar: null,
            skills: [],
          },
          role_title: '',
          units_override: null,
          effective_max_units: '1.00',
          notes: '',
        })),
      }),
    }),
  );
  await page.route(`**/api/v1/projects/${FIXTURE_PROJECT_ID}/labels/`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        count: 1,
        next: null,
        previous: null,
        results: [{ ...REVIEW, position: 0, server_version: 1 }],
      }),
    }),
  );
  await page.route('**/api/v1/projects/*/presence/', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) }),
  );
  await page.route('**/api/v1/projects/*/status-summary/', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        task_count: TASKS.length,
        health_band: 'on_track',
        monte_carlo_p80: null,
        at_risk_count: 0,
        critical_count: 0,
        at_risk_tasks: [],
        critical_tasks: [],
        last_saved: null,
        recalculated_at: null,
      }),
    }),
  );
  await page.route('**/api/v1/projects/*/sprints/', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ count: 0, next: null, previous: null, results: [] }),
    }),
  );
  await page.route('**/api/v1/tasks/**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(
        taskMatchBody(route.request().url(), TASKS) ?? {
          count: TASKS.length,
          next: null,
          previous: null,
          results: TASKS,
        },
      ),
    }),
  );
  await page.route('**/api/v1/dependencies/**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ count: 0, next: null, previous: null, results: [] }),
    }),
  );
  await page.route('**/api/v1/projects/*/members/**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: route.request().url().includes('self=true')
        ? JSON.stringify([{ id: 'mem-self', role: 300, role_label: 'Project Manager' }])
        : JSON.stringify({
            count: 1,
            next: null,
            previous: null,
            results: [{ id: 'mem-self', role: 300, role_label: 'Project Manager' }],
          }),
    }),
  );
}

/** Wait for the Grid's rows, not just the toolbar — the chrome paints before the
 *  task read resolves, and opening the filter early races the render. */
async function gotoGrid(page: Page, query = '') {
  await page.goto(`${GRID_URL}${query}`);
  await expect(page.getByText('Pour footings')).toBeVisible();
}

const filterButton = (page: Page) => page.getByRole('button', { name: /^Filter/ });

test.describe('Grid shared filter', () => {
  test('picking a person narrows the rows, shows a chip, and clears back', async ({ page }) => {
    await setup(page);
    await gotoGrid(page);

    await filterButton(page).click();
    const panel = page.getByRole('dialog', { name: /^Filters/ });
    // Someone with nothing here is listed with a truthful 0, before you pick them.
    await expect(panel.getByRole('checkbox', { name: /B\. Chen/ })).toHaveAccessibleName(/0 tasks/);
    await panel.getByRole('checkbox', { name: /M\. Osei/ }).check();
    // The panel stays open so results update behind it.
    await expect(panel).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(panel).toBeHidden();

    await expect(page.getByText('Rebar inspection sign-off')).toBeVisible();
    await expect(page.getByText('Pour footings')).toBeHidden();
    await expect(page.getByTestId('filter-result')).toHaveText('2 of 4 rows');
    await expect(filterButton(page)).toHaveAccessibleName('Filter, 1 active');
    await expect(page).toHaveURL(new RegExp(`owner=${OSEI.id}`));

    await page.getByRole('button', { name: 'Remove Owner: M. Osei filter' }).click();
    await expect(page.getByText('Pour footings')).toBeVisible();
    await expect(page).not.toHaveURL(/owner=/);
  });

  test('values of one field widen, and fields narrow each other', async ({ page }) => {
    await setup(page);
    await gotoGrid(page);
    await filterButton(page).click();
    const panel = page.getByRole('dialog', { name: /^Filters/ });
    await panel.getByRole('button', { name: /^Status/ }).click();
    await panel.getByRole('checkbox', { name: /^In progress/ }).check();
    await panel.getByRole('checkbox', { name: /^On hold/ }).check();
    await panel.getByRole('button', { name: /^Owner/ }).click();
    await panel.getByRole('checkbox', { name: /M\. Osei/ }).check();
    await page.keyboard.press('Escape');
    await expect(page.getByText('Rebar inspection sign-off')).toBeVisible();
    await expect(page.getByText('Submit slab mix design')).toBeVisible();
    await expect(page.getByText('Pour footings')).toBeHidden();
    await expect(page.getByText('Crane pad survey')).toBeHidden();
  });

  test('a link made with an owner name and the older label key still works', async ({ page }) => {
    await setup(page);
    await page.goto(`${GRID_URL}?owner=A.%20Reyes&fl=${REVIEW.id}`);
    await expect(page.getByText('Pour footings')).toBeVisible();
    await expect(page.getByText('Submit slab mix design')).toBeHidden();
    await expect(page.getByRole('button', { name: 'Remove Owner: A. Reyes filter' })).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`label=${REVIEW.id}`));
    await expect(page).not.toHaveURL(/fl=/);
  });

  test('a link the page cannot read says so and shows the rest', async ({ page }) => {
    await setup(page);
    await page.goto(`${GRID_URL}?status=CANCELLED,ON_HOLD`);
    await expect(page.getByText("1 filter in the link wasn't understood")).toBeVisible();
    await expect(page.getByText('Rebar inspection sign-off')).toBeVisible();
    await expect(page.getByText('Pour footings')).toBeHidden();
    // The seeded Flat mode is the reader's choice, so the URL carries it too (ADR-1795).
    await expect(page).toHaveURL(/status=ON_HOLD&mode=flat$/);
  });

  test('Clear all empties the filter and Undo puts it back', async ({ page }) => {
    await setup(page);
    await page.goto(`${GRID_URL}?owner=${OSEI.id}&status=IN_PROGRESS`);
    await expect(page.getByText('Submit slab mix design')).toBeVisible();
    await page.getByRole('button', { name: 'Clear all' }).click();
    await expect(page.getByText('Pour footings')).toBeVisible();
    await expect(filterButton(page)).toBeFocused();
    await expect(page.getByText('2 filters cleared.')).toBeVisible();
    await page.getByRole('button', { name: 'Undo' }).click();
    await expect(page.getByText('Pour footings')).toBeHidden();
    await expect(page).toHaveURL(new RegExp(`owner=${OSEI.id}&status=IN_PROGRESS`));
  });

  test('nothing matching says so and offers to clear', async ({ page }) => {
    await setup(page);
    await page.goto(`${GRID_URL}?owner=${CHEN.id}`);
    // Scoped: the headline is also echoed into the shell's live region.
    const empty = page.getByTestId('grid-filtered-empty');
    await expect(empty.getByText('No tasks match these filters')).toBeVisible();
    await expect(page.getByTestId('filter-result')).toHaveText('0 of 4 rows');
    await empty.getByRole('button', { name: 'Clear filters' }).click();
    await expect(page.getByText('Crane pad survey')).toBeVisible();
  });

  test('a failed filter keeps every row, says so, and Retry applies it', async ({ page }) => {
    await setup(page);
    let down = true;
    await page.route(/\/api\/v1\/tasks\/\?.*ids_only=1/, (route) =>
      down
        ? route.fulfill({ status: 503, contentType: 'application/json', body: '{"detail":"down"}' })
        : route.fallback(),
    );
    await page.goto(`${GRID_URL}?owner=${OSEI.id}`);
    await expect(page.getByText('Filter not applied, showing all')).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.getByText('Pour footings')).toBeVisible();
    down = false;
    await page.getByTestId('filter-bar').getByRole('button', { name: 'Retry' }).click();
    await expect(page.getByText('Pour footings')).toBeHidden();
  });

  test('chips that do not fit collapse to "+N more" and never push the toolbar', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1024, height: 768 });
    await setup(page);
    await page.goto(
      `${GRID_URL}?owner=${REYES.id},${OSEI.id},${CHEN.id}&status=IN_PROGRESS,ON_HOLD&label=${REVIEW.id}`,
    );
    const more = page.getByRole('button', { name: /^\+\d more$/ });
    await expect(more).toBeVisible();
    await expect(page.getByRole('button', { name: 'Clear all' })).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole('button', { name: 'Export tasks as CSV' })).toBeInViewport({
      ratio: 1,
    });
    await more.click();
    const panel = page.getByRole('dialog', { name: /^Filters/ });
    await expect(panel.getByRole('heading', { name: 'Active', exact: true })).toBeFocused();
    await expect(panel.getByRole('button', { name: /^Remove / })).toHaveCount(6);
  });
});
