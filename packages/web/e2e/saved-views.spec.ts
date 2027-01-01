import { test, expect, type Page } from './fixtures/coverage';
import { setupAuth, setupApiMocks, setupCatchAll } from './fixtures';
import { E2E_ME_RESOURCE } from './fixtures/task-match';
import { setupTaskStore } from './fixtures/task-store';

/** A filter saved on the Grid is a name the Schedule can open too (ADR-1795). */

const PID = 'e2e-views-00000000-0000-0000-0000-000000002445';
const VIEW_ID = '24450000-0000-4000-8000-000000000001';

const row = (n: number, name: string, extra: Record<string, unknown> = {}) => ({
  id: `v${n}`,
  wbs_path: `${n}`,
  name,
  parent_id: null,
  status: 'NOT_STARTED',
  early_start: '2026-04-05',
  early_finish: '2099-04-10',
  duration: 5,
  percent_complete: 0,
  is_critical: false,
  is_milestone: false,
  is_summary: false,
  total_float: null,
  predecessor_count: 0,
  is_blocked: false,
  linked_risks_count: 0,
  linked_risks_max_severity: null,
  sprint: null,
  ...extra,
});
const TASKS = [
  row(1, 'Write brief', {
    assignments: [{ resource_id: E2E_ME_RESOURCE, resource_name: 'Me Myself', units: '1.00' }],
  }),
  row(2, 'Interview users'),
];

const seeded = (name: string, config: Record<string, unknown>, id = VIEW_ID) => ({
  id,
  name,
  config,
  schema_version: 4,
  created_by: null,
  server_version: 1,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
});

const story = (id: string, name: string, dor: string) => ({
  id,
  wbs_path: null,
  name,
  short_id: id,
  type: 'story',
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
  dor,
  story_points: null,
});

async function mockBacklog(page: Page) {
  await page.route('**/api/v1/projects/*/product-backlog/', (route) =>
    route.fulfill({
      json: {
        epics: [],
        ungrouped: [story('S1', 'Ready story', 'ready'), story('S2', 'Rough idea', 'idea')],
        health: {
          dor_pct: 50,
          ready_count: 1,
          ready_points: 0,
          capacity_points: 20,
          unestimated: 2,
          ac_met: 0,
          ac_total: 0,
          story_count: 2,
        },
        scoring: { model: 'none' },
      },
    }),
  );
  await page.route('**/api/v1/projects/*/sprints/**', (route) =>
    route.fulfill({ json: { count: 0, next: null, previous: null, results: [] } }),
  );
}

async function open(
  page: Page,
  path: string,
  listStatus = 200,
  { initial = [] as Record<string, unknown>[], role = 100 } = {},
) {
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, {
    projects: [
      { id: PID, name: 'Views', description: '', start_date: '2026-04-01', calendar: 'default' },
    ],
    projectId: PID,
    selfRole: role,
    tasks: TASKS,
    statusSummary: { task_count: TASKS.length },
  });
  await setupTaskStore(page, { tasks: TASKS });
  const views: Record<string, unknown>[] = [...initial];
  await mockBacklog(page);
  await page.route(`**/api/v1/projects/${PID}/board-views/*/`, async (route) => {
    if (route.request().method() !== 'DELETE') return route.fallback();
    const id = route.request().url().split('/').at(-2);
    views.splice(
      views.findIndex((v) => v.id === id),
      1,
    );
    await route.fulfill({ status: 204 });
  });
  await page.route(`**/api/v1/projects/${PID}/board-views/`, async (route) => {
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      const view = {
        id: VIEW_ID,
        ...body,
        schema_version: 4,
        created_by: null,
        server_version: 1,
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
      };
      views.push(view);
      await route.fulfill({ status: 201, json: view });
      return;
    }
    await route.fulfill(
      listStatus === 200 ? { json: views } : { status: listStatus, json: { detail: 'Failed' } },
    );
  });
  await page.goto(`/projects/${PID}${path}`);
}

const panel = (page: Page) => page.getByRole('region', { name: /^Saved views/ });

test('a filter saved on the Grid opens by name on the Schedule', async ({ page }) => {
  await open(page, '/grid?owner=me');
  await expect(page.getByTestId('filter-result')).toHaveText('1 of 2 rows');
  await page.getByRole('button', { name: /^Filter/ }).click();
  await panel(page).getByRole('button', { name: 'Save as a view' }).click();
  await page.getByRole('textbox', { name: 'View name' }).fill('My week');
  await page.getByRole('textbox', { name: 'View name' }).press('Enter');
  await expect(
    panel(page)
      .getByRole('button', { name: /My week/ })
      .first(),
  ).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`view=${VIEW_ID}`));

  // The link alone, as a colleague would receive it: the view supplies the filter.
  await page.goto(`/projects/${PID}/schedule?view=${VIEW_ID}`);
  await expect(page).toHaveURL(/owner=me/);
  await expect(page.getByRole('button', { name: 'Remove Owner: Me filter' })).toBeVisible();
});

test('a list that cannot be read says so and can be retried', async ({ page }) => {
  await open(page, '/grid?owner=me', 500);
  await page.getByRole('button', { name: /^Filter/ }).click();
  await expect(panel(page).getByText("Couldn't load saved views.")).toBeVisible();
  await expect(panel(page).getByRole('button', { name: 'Retry' })).toBeVisible();
});

test('a project with no saved views says how to make one', async ({ page }) => {
  await open(page, '/grid');
  await page.getByRole('button', { name: /^Filter/ }).click();
  await expect(panel(page).getByText(/No saved views yet/)).toBeVisible();
  await expect(panel(page).getByRole('button', { name: 'Save as a view' })).toHaveCount(0);
});

test('the Product backlog saves its own filter and opens it again by link', async ({ page }) => {
  await open(page, '/product-backlog?dor=ready');
  await expect(page.getByRole('button', { name: 'Open story Rough idea' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Saved views' }).click();
  await panel(page).getByRole('button', { name: 'Save as a view' }).click();
  await page.getByRole('textbox', { name: 'View name' }).fill('Ready ones');
  await page.getByRole('textbox', { name: 'View name' }).press('Enter');
  await expect(page).toHaveURL(new RegExp(`view=${VIEW_ID}`));

  await page.goto(`/projects/${PID}/product-backlog?view=${VIEW_ID}`);
  await expect(page).toHaveURL(/dor=ready/);
  await expect(page.getByRole('button', { name: 'Open story Ready story' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Open story Rough idea' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'View: Ready ones' })).toBeVisible();
});

test('deleting asks first, Escape cancels, and focus lands on the list heading', async ({
  page,
}) => {
  await open(page, '/grid', 200, {
    role: 200,
    initial: [seeded('Mine only', { home_view: 'grid', filter_assignees: ['me'] })],
  });
  await page.getByRole('button', { name: /^Filter/ }).click();
  const remove = panel(page).getByRole('button', { name: 'Delete saved view Mine only' });
  await remove.click();
  await page.keyboard.press('Escape');
  await expect(remove).toBeFocused();

  await remove.click();
  await panel(page).getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(panel(page).getByText(/No saved views yet/)).toBeVisible();
  await expect(panel(page).getByRole('heading', { name: /^Saved views/ })).toBeFocused();
});

test('the popover takes focus, closes on Escape and gives focus back', async ({ page }) => {
  await open(page, '/product-backlog');
  const trigger = page.getByRole('button', { name: 'Saved views' });
  await trigger.focus();
  await page.keyboard.press('Enter');
  await expect(panel(page).getByRole('heading', { name: /^Saved views/ })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'Saved views' })).toHaveCount(0);
  await expect(trigger).toBeFocused();
});

test('a reader who cannot save is not told to', async ({ page }) => {
  await open(page, '/grid?owner=me', 200, { role: 0 });
  await page.getByRole('button', { name: /^Filter/ }).click();
  await expect(panel(page).getByText('No saved views yet.')).toBeVisible();
  await expect(panel(page).getByText(/save it here/)).toHaveCount(0);
  await expect(panel(page).getByRole('button', { name: 'Save as a view' })).toHaveCount(0);
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test('the control is a full-size target and opens a sheet that fits', async ({ page }) => {
    await open(page, '/product-backlog', 200, {
      role: 200,
      initial: [
        seeded('A view with a very long name that has to be cut short somewhere', {
          home_view: 'grid',
          filter_priority: ['high'],
          filter_assignees: ['me'],
        }),
      ],
    });
    const trigger = page.getByRole('button', { name: 'Saved views' });
    await expect(trigger).toBeVisible();
    expect((await trigger.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await trigger.click();
    const sheet = page.getByRole('dialog', { name: 'Saved views' });
    await expect(sheet.getByText(/Not on Product backlog/)).toBeVisible();
    for (const name of [/^A view with/, /^Delete saved view/]) {
      const box = (await sheet.getByRole('button', { name }).boundingBox())!;
      expect(box.height).toBeGreaterThanOrEqual(44);
      expect(box.x + box.width).toBeLessThanOrEqual(390);
    }
  });
});
