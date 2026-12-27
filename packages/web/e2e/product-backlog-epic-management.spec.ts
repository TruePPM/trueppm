/**
 * E2E for epic management on the Product Backlog grooming view (#1339, #1346).
 *
 * Backend is unchanged — create/edit/delete reuse the generic `/tasks/` endpoints —
 * so this spec asserts the UI exposure: the gated "+ Add epic" affordance, the detail
 * drawer that edits an epic's name + description (#1346), and the delete confirmation
 * that states the ungroup-not-delete outcome. The permission gating is verified three
 * ways: a backlog manager (PO facet + per-epic can_edit/can_delete) gets all three; a
 * Product Owner who lacks delete (can_delete:false) can edit but sees no delete kebab; a
 * plain viewer (can_edit:false) sees a read-only header with no edit button at all.
 */
import { expect, test } from './fixtures/coverage';
import { expectNoA11yViolations, setupApiMocks, setupAuth, setupCatchAll } from './fixtures';

const FIXTURE_PROJECT_ID = 'e2e-epic-00000000-0000-0000-0000-000000001339';
const BASE_URL = `/projects/${FIXTURE_PROJECT_ID}`;

const FIXTURE_PROJECTS = [
  {
    id: FIXTURE_PROJECT_ID,
    name: 'Epic Mgmt Project',
    description: '',
    start_date: '2026-04-01',
    calendar: 'default',
  },
];

function apiStory(over: Record<string, unknown>): Record<string, unknown> {
  return {
    id: 'T',
    wbs_path: null,
    name: 'Story',
    early_start: null,
    early_finish: null,
    planned_start: null,
    duration: 1,
    percent_complete: 0,
    is_critical: false,
    status: 'BACKLOG',
    is_milestone: false,
    is_summary: false,
    parent_id: null,
    server_version: 1,
    ...over,
  };
}

function groomingPayload({ canDelete = true }: { canDelete?: boolean } = {}) {
  return {
    epics: [
      {
        epic: apiStory({
          id: 'EP1',
          name: 'Telemetry',
          short_id: 'EP-1',
          type: 'epic',
          notes: 'Original telemetry scope.',
          can_edit: true,
          can_delete: canDelete,
        }),
        stories: [
          apiStory({
            id: 'S1',
            name: 'Failover handling',
            short_id: 'ST-1',
            type: 'story',
            parent_epic: 'EP1',
            dor: 'ready',
            story_points: 5,
          }),
          apiStory({
            id: 'S2',
            name: 'Signal smoothing',
            short_id: 'ST-2',
            type: 'story',
            parent_epic: 'EP1',
            dor: 'refine',
            story_points: 3,
          }),
        ],
        rollup: { story_count: 2, points_total: 8, points_done: 0 },
      },
    ],
    ungrouped: [],
    health: {
      dor_pct: 50,
      ready_count: 1,
      ready_points: 5,
      capacity_points: null,
      unestimated: 0,
      ac_met: 0,
      ac_total: 0,
      story_count: 2,
    },
    scoring: { model: 'none' },
  };
}

async function setup(
  page: import('@playwright/test').Page,
  {
    productOwner = true,
    canDelete = true,
    role = 300,
  }: { productOwner?: boolean; canDelete?: boolean; role?: number } = {},
) {
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, {
    projects: FIXTURE_PROJECTS,
    projectId: FIXTURE_PROJECT_ID,
    // role drives the other canManageBacklog input (role>=ADMIN); 300=Admin, 0=Viewer.
    members: [{ id: 'mem', role }],
  });

  const json = (body: unknown) => ({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify(body),
  });

  // Grant (or withhold) the Product-Owner facet → drives canManageBacklog (the "+ Add epic" gate).
  await page.route(`**/api/v1/projects/${FIXTURE_PROJECT_ID}/`, (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    return route.fulfill(
      json({
        ...FIXTURE_PROJECTS[0],
        my_facets: { is_product_owner: productOwner, is_scrum_master: false },
      }),
    );
  });
  // The shared fixture hardcodes the ?self=true membership to Admin (role 300); override
  // it so `role` actually drives useCurrentUserRole → canManageBacklog (the "+ Add epic" gate).
  await page.route(`**/api/v1/projects/${FIXTURE_PROJECT_ID}/members/**`, (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    return route.fulfill(json([{ id: 'mem', role, user: 'me' }]));
  });
  await page.route('**/api/v1/projects/*/product-backlog/', (route) =>
    route.fulfill(json(groomingPayload({ canDelete }))),
  );

  const created: Array<Record<string, unknown>> = [];
  const patched: Array<Record<string, unknown>> = [];
  let deleted = false;

  await page.route('**/api/v1/tasks/', (route) => {
    if (route.request().method() === 'POST') {
      created.push(route.request().postDataJSON());
      return route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify(apiStory({ id: 'NEW', name: 'created', type: 'epic' })),
      });
    }
    return route.fulfill(json({ count: 0, next: null, previous: null, results: [] }));
  });
  await page.route('**/api/v1/tasks/EP1/', (route) => {
    const method = route.request().method();
    if (method === 'PATCH') {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      patched.push(body);
      return route.fulfill(json(apiStory({ id: 'EP1', type: 'epic', ...body })));
    }
    if (method === 'DELETE') {
      deleted = true;
      return route.fulfill({ status: 204, body: '' });
    }
    return route.fulfill(json(apiStory({ id: 'EP1', type: 'epic' })));
  });

  return { created, patched, isDeleted: () => deleted };
}

test.describe('Product backlog epic management (#1339)', () => {
  test('a backlog manager adds an epic from the "+ Add epic" affordance', async ({ page }) => {
    const { created } = await setup(page);
    await page.goto(`${BASE_URL}/product-backlog`);

    await expect(page.getByRole('heading', { name: 'Product backlog' })).toBeVisible({
      timeout: 10_000,
    });

    await page.getByRole('button', { name: '+ Add epic' }).click();
    const input = page.getByRole('textbox', { name: 'New epic name' });
    await expect(input).toBeFocused();
    await input.fill('Platform Core');
    await input.press('Enter');

    await expect(input).toHaveValue('');
    await expect.poll(() => created.length).toBeGreaterThan(0);
    expect(created[0]).toMatchObject({
      name: 'Platform Core',
      type: 'epic',
      status: 'BACKLOG',
      project: FIXTURE_PROJECT_ID,
    });
  });

  test('a backlog manager edits an epic name + description from the detail drawer', async ({
    page,
  }) => {
    const { patched } = await setup(page);
    await page.goto(`${BASE_URL}/product-backlog`);

    await expect(page.getByText('Telemetry')).toBeVisible({ timeout: 10_000 });
    // The epic name itself is the edit affordance — clicking it opens the detail drawer.
    await page.getByRole('button', { name: 'Edit epic Telemetry' }).click();

    const drawer = page.getByRole('dialog', { name: 'Telemetry' });
    await expect(drawer).toBeVisible();
    await expect(drawer.getByLabel('Epic description')).toHaveValue('Original telemetry scope.');

    await drawer.getByLabel('Epic name').fill('Telemetry & Alerting');
    await drawer.getByLabel('Epic description').fill('Telemetry, alerting, and on-call rotation.');
    await drawer.getByRole('button', { name: 'Save' }).click();

    await expect.poll(() => patched.length).toBeGreaterThan(0);
    // Both changed scalars batch into one PATCH.
    expect(patched[0]).toEqual({
      name: 'Telemetry & Alerting',
      notes: 'Telemetry, alerting, and on-call rotation.',
    });
  });

  test('closing the drawer with unsaved edits guards, then Discard closes it (web-rule 217)', async ({
    page,
  }) => {
    const { patched } = await setup(page);
    await page.goto(`${BASE_URL}/product-backlog`);

    await expect(page.getByText('Telemetry')).toBeVisible({ timeout: 10_000 });
    await page.getByRole('button', { name: 'Edit epic Telemetry' }).click();

    const drawer = page.getByRole('dialog', { name: 'Telemetry' });
    await expect(drawer).toBeVisible();

    // Make the form dirty, then try to dismiss via the close button.
    await drawer.getByLabel('Epic description').fill('Half-typed edit that must not vanish.');
    await drawer.getByRole('button', { name: 'Close epic detail' }).click();

    // The unsaved-changes guard interrupts instead of silently committing/discarding.
    const guard = page.getByRole('alertdialog');
    await expect(guard).toBeVisible();
    await expect(guard).toContainText('Discard unsaved changes?');

    // Keep editing returns to the drawer with the edit intact.
    await guard.getByRole('button', { name: 'Keep editing' }).click();
    await expect(page.getByRole('alertdialog')).toHaveCount(0);
    await expect(drawer.getByLabel('Epic description')).toHaveValue(
      'Half-typed edit that must not vanish.',
    );

    // Close again and Discard — the drawer closes and nothing was PATCHed.
    await drawer.getByRole('button', { name: 'Close epic detail' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Discard changes' }).click();
    await expect(page.getByRole('dialog', { name: 'Telemetry' })).toHaveCount(0);
    expect(patched.length).toBe(0);
  });

  test('delete shows a confirmation stating the ungroup outcome, then deletes', async ({ page }) => {
    const { isDeleted } = await setup(page);
    await page.goto(`${BASE_URL}/product-backlog`);

    await expect(page.getByText('Telemetry')).toBeVisible({ timeout: 10_000 });
    await page.getByRole('button', { name: 'Epic actions: Telemetry' }).click();
    await page.getByRole('menuitem', { name: 'Delete epic' }).click();

    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText(
      'This epic has 2 stories. They will move to Ungrouped — they are not deleted.',
    );

    await dialog.getByRole('button', { name: 'Delete epic' }).click();
    await expect.poll(() => isDeleted()).toBe(true);
  });

  test('the delete-epic confirmation passes axe in dark mode (#4669)', async ({ page }, testInfo) => {
    await page.addInitScript(() => localStorage.setItem('trueppm.theme', 'dark'));
    await page.emulateMedia({ colorScheme: 'dark' });
    await setup(page);
    await page.goto(`${BASE_URL}/product-backlog`);
    await page.getByRole('button', { name: 'Epic actions: Telemetry' }).click();
    await page.getByRole('menuitem', { name: 'Delete epic' }).click();
    await expect(page.getByRole('alertdialog')).toBeVisible();
    await expect(page.locator('html')).toHaveClass(/dark/);

    // The rows behind the dialog carry a structural nested-interactive finding that
    // is not this scan's subject; the dialog itself is what #4669 asks about.
    await expectNoA11yViolations(page, testInfo, {
      exclude: ['[data-backlog-row-id]'],
      gateModerate: true,
    });
  });

  test('a Product Owner without delete rights can edit but has no delete kebab', async ({
    page,
  }) => {
    await setup(page, { canDelete: false });
    await page.goto(`${BASE_URL}/product-backlog`);

    await expect(page.getByText('Telemetry')).toBeVisible({ timeout: 10_000 });
    // Can edit (the name is a button)…
    await expect(page.getByRole('button', { name: 'Edit epic Telemetry' })).toBeVisible();
    // …but with no delete affordance, the kebab (its only action) is omitted entirely.
    await expect(page.getByRole('button', { name: 'Epic actions: Telemetry' })).toHaveCount(0);
  });

  test('a viewer (no backlog-manage rights) sees no epic-management affordances', async ({
    page,
  }) => {
    await setup(page, { productOwner: false, canDelete: false, role: 1 }); // 1 = Viewer
    // Withhold per-epic edit rights too (a real viewer's payload has can_edit:false).
    await page.route('**/api/v1/projects/*/product-backlog/', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ...groomingPayload(),
          epics: [
            {
              epic: apiStory({
                id: 'EP1',
                name: 'Telemetry',
                short_id: 'EP-1',
                type: 'epic',
                can_edit: false,
                can_delete: false,
              }),
              stories: [],
              rollup: { story_count: 0, points_total: 0, points_done: 0 },
            },
          ],
        }),
      }),
    );
    await page.goto(`${BASE_URL}/product-backlog`);

    await expect(page.getByText('Telemetry')).toBeVisible({ timeout: 10_000 });
    await expect(page.getByRole('button', { name: '+ Add epic' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Epic actions: Telemetry' })).toHaveCount(0);
    // The name is plain read-only text — not an edit button.
    await expect(page.getByRole('button', { name: 'Edit epic Telemetry' })).toHaveCount(0);
  });
});
