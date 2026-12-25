import { test, expect } from './fixtures/coverage';
import { mockAssignmentCheck, setupCatchAll } from './fixtures';
import { setupTaskStore, type TaskStoreHandle } from './fixtures/task-store';

/**
 * Task drawer Owner follows a reassignment (#5354).
 *
 * The Grid opens tasks in the app-wide drawer, which used to render the row its
 * opener handed it and never re-read it. Reassigning the task in the drawer's own
 * Assignees section rewrote the assignments, so the section and the Schedule's Owner
 * column showed the new person while At a glance → Owner kept the old one.
 *
 * The task list is the stateful `setupTaskStore`, and the assignment routes write
 * into it: after a write the drawer's refetch reads the row the server would now
 * return. A stateless list mock would re-serve the original owner forever and pass
 * or fail for reasons unrelated to the fix.
 */

const PROJECT_ID = '00000000-0000-4000-8000-000000005354';
const BASE_URL = `/projects/${PROJECT_ID}`;

const TASK = {
  id: 't22',
  wbs_path: '1',
  name: 'Demo script',
  early_start: '2026-04-07',
  early_finish: '2026-04-14',
  planned_start: '2026-04-07',
  duration: 7,
  percent_complete: 0,
  is_critical: false,
  is_milestone: false,
  is_summary: false,
  parent_id: null,
  status: 'NOT_STARTED',
  total_float: 5,
  predecessor_count: 0,
  is_blocked: false,
  notes: '',
  assignments: [{ resource_id: 'res-clara', resource_name: 'Clara Mendes', units: '1.00' }],
};

const RESOURCES = [
  { id: 'res-clara', name: 'Clara Mendes' },
  { id: 'res-alex', name: 'Alex Rivera' },
].map((r) => ({
  ...r,
  email: '',
  job_role: '',
  max_units: '1.00',
  calendar: null,
  skills: [],
  skill_fit: 'missing',
  missing_skills: [],
}));

const json = (body: unknown, status = 200) => ({
  status,
  contentType: 'application/json',
  body: JSON.stringify(body),
});

const page1 = (results: unknown[]) => ({ count: results.length, next: null, previous: null, results });

interface Assignment {
  id: string;
  task: string;
  resource: string;
  resource_name: string;
  units: string;
}

/**
 * `/task-resources/` backed by a live list that mirrors every write into the task
 * row's `assignments` — the server serializes the row's assignments from the same
 * table, so the two can never disagree.
 */
async function setupAssignments(page: import('@playwright/test').Page, store: TaskStoreHandle) {
  const assignments: Assignment[] = [
    { id: 'tr-clara', task: TASK.id, resource: 'res-clara', resource_name: 'Clara Mendes', units: '1.00' },
  ];
  const syncRow = () =>
    store.updateRow(TASK.id, (row) => ({
      ...row,
      assignments: assignments.map((a) => ({
        resource_id: a.resource,
        resource_name: a.resource_name,
        units: a.units,
      })),
    }));

  await page.route('**/api/v1/task-resources/**', async (route) => {
    const request = route.request();
    const method = request.method();
    if (method === 'POST') {
      const body = request.postDataJSON() as { task: string; resource: string };
      const resource = RESOURCES.find((r) => r.id === body.resource)!;
      const created: Assignment = {
        id: `tr-${resource.id}`,
        task: body.task,
        resource: resource.id,
        resource_name: resource.name,
        units: '1.00',
      };
      assignments.push(created);
      syncRow();
      return route.fulfill(json({ ...created, warnings: [] }, 201));
    }
    if (method === 'DELETE') {
      const id = new URL(request.url()).pathname.split('/').filter(Boolean).pop();
      const index = assignments.findIndex((a) => a.id === id);
      if (index !== -1) assignments.splice(index, 1);
      syncRow();
      return route.fulfill({ status: 204, body: '' });
    }
    return route.fulfill(json(page1(assignments)));
  });
}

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

  // Catch-all FIRST so an unmocked endpoint returns a typed 404 instead of a 401
  // that tears the session down (#2366). Routes registered below win.
  await setupCatchAll(page);
  await mockAssignmentCheck(page);

  const project = {
    id: PROJECT_ID,
    name: 'GTM Readiness',
    description: '',
    methodology: 'HYBRID',
    agile_features: false,
    start_date: '2026-04-01',
    calendar: 'default',
    can_author: true,
  };
  await page.route('**/api/v1/projects/', (route) => route.fulfill(json(page1([project]))));
  await page.route(`**/api/v1/projects/${PROJECT_ID}/`, (route) => route.fulfill(json(project)));
  await page.route('**/api/v1/projects/*/presence/', (route) => route.fulfill(json([])));
  await page.route(`**/api/v1/projects/${PROJECT_ID}/sprints/`, (route) =>
    route.fulfill(json(page1([]))),
  );
  await page.route('**/api/v1/dependencies/**', (route) => route.fulfill(json(page1([]))));
  await page.route('**/api/v1/resources/**', (route) => route.fulfill(json(page1(RESOURCES))));
  // The drawer's write controls are gated on the caller's role (ADR-0133).
  await page.route('**/api/v1/projects/*/members/**', (route) => {
    const self = { id: 'mem-self', role: 300, role_label: 'Project Manager' };
    return route.fulfill(
      json(route.request().url().includes('self=true') ? [self] : page1([self])),
    );
  });

  const store = await setupTaskStore(page, { tasks: [TASK] });
  await setupAssignments(page, store);
  return store;
}

test.describe('Task drawer Owner after a reassignment (#5354)', () => {
  test('At a glance → Owner follows the Assignees section in the Grid-opened drawer', async ({
    page,
  }) => {
    const store = await setup(page);
    // `?task=` deep-links the Grid's app-wide drawer open on the task.
    await page.goto(`${BASE_URL}/grid?task=${TASK.id}`);

    const drawer = page.getByRole('dialog', { name: /Demo script/ });
    await expect(drawer).toBeVisible({ timeout: 10_000 });
    const owner = drawer.getByRole('group', { name: 'Task summary' }).getByRole('group', {
      name: 'Owner',
    });
    await expect(owner).toContainText('Clara Mendes');

    const assignees = drawer.getByRole('region', { name: 'Assignees' });
    await assignees.getByRole('button', { name: /Add resource/i }).click();
    await drawer.getByRole('option', { name: 'Alex Rivera' }).click();
    await expect(assignees.getByText('Alex Rivera', { exact: true })).toBeVisible();
    await assignees.getByRole('button', { name: 'Remove Clara Mendes from task' }).click();
    await expect(assignees.getByText('Clara Mendes')).toHaveCount(0);

    // The server now reports only Alex; the drawer's summary must say so too.
    await expect
      .poll(() => (store.rows()[0].assignments as { resource_name: string }[]).map((a) => a.resource_name))
      .toEqual(['Alex Rivera']);
    await expect(owner).toContainText('Alex Rivera');
    await expect(owner).not.toContainText('Clara Mendes');
  });
});

test('on a phone the ceiling warning is a sheet over the drawer, and closing it keeps both', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await setup(page);
  await mockAssignmentCheck(page, { loadFor: (pct) => pct + 30 });
  const store = await setupTaskStore(page, { tasks: [TASK] });
  await setupAssignments(page, store);
  await page.goto(`${BASE_URL}/grid?task=${TASK.id}`);
  const drawer = page.getByRole('dialog', { name: new RegExp(TASK.name) });
  await drawer.getByRole('button', { name: /Add resource/i }).click();
  await drawer.getByRole('option', { name: /Alex Rivera/ }).click();

  const sheet = page.getByRole('dialog', { name: 'Over the ceiling: Alex Rivera' });
  await expect(sheet.getByRole('button', { name: 'Save over the ceiling' })).toBeVisible();
  await expect(sheet.getByRole('alert')).toContainText('130% against a ceiling of 100%');
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
  await expect(drawer).toBeVisible();
  await drawer.getByRole('button', { name: 'Review' }).click();
  await sheet.getByLabel(/why is this OK/).fill('Cover for leave');
  await sheet.getByRole('button', { name: 'Save over the ceiling' }).click();
  await expect(sheet).toHaveCount(0);
  await expect(drawer.getByRole('spinbutton', { name: /for Alex Rivera/ })).toBeVisible();
});
