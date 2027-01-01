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

async function open(page: Page, path: string, listStatus = 200) {
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, {
    projects: [
      { id: PID, name: 'Views', description: '', start_date: '2026-04-01', calendar: 'default' },
    ],
    projectId: PID,
    selfRole: 100,
    tasks: TASKS,
    statusSummary: { task_count: TASKS.length },
  });
  await setupTaskStore(page, { tasks: TASKS });
  const views: Record<string, unknown>[] = [];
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
