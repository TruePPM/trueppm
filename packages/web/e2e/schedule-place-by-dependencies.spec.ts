/**
 * "Schedule selected…" placement (ADR-1485 D5, #5132): select undated tasks from the
 * unscheduled tray, place them by dependencies, and read the result line.
 */
import { test, expect, type Page } from './fixtures/coverage';
import { setupAuth, setupApiMocks, setupCatchAll, useFullToolbar } from './fixtures';

const PROJECT_ID = 'e2e-place-0000-0000-0000-000000005132';
const BASE_URL = `/projects/${PROJECT_ID}/schedule`;

function undated(id: string, wbs: string, name: string) {
  return {
    id,
    wbs_path: wbs,
    name,
    early_start: null,
    early_finish: null,
    planned_start: null,
    duration: 3,
    percent_complete: 0,
    is_critical: false,
    is_milestone: false,
    is_summary: false,
    parent_id: null,
    status: 'NOT_STARTED',
    total_float: null,
    predecessor_count: 0,
    is_blocked: false,
    linked_risks_count: 0,
    linked_risks_max_severity: null,
  };
}

const TASKS = [undated('u1', '1', 'Survey site'), undated('u2', '2', 'Order steel')];

async function setup(page: Page): Promise<string[]> {
  const sent: string[] = [];
  await useFullToolbar(page);
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, {
    projects: [{ id: PROJECT_ID, name: 'Placement', description: '', start_date: '2026-03-01' }],
    projectId: PROJECT_ID,
    tasks: TASKS,
  });
  // Registered last, so it wins over the generic task routes (reverse precedence).
  await page.route(`**/api/v1/projects/${PROJECT_ID}/tasks/bulk/`, async (route) => {
    sent.push(route.request().postData() ?? '');
    await route.fulfill({
      status: 207,
      contentType: 'application/json',
      body: JSON.stringify({
        applied: [],
        rejected: [],
        skipped: [],
        dependencies: { applied: [], rejected: [] },
        capabilities_denied: [],
        operation_id: null,
        can_undo: true,
        placement: {
          floor_date: '2026-03-02',
          unlinked: 'start_on_floor',
          placed: [
            {
              id: 'u1',
              name: 'Survey site',
              planned_start: '2026-03-02',
              linked: false,
              chained: false,
            },
            {
              id: 'u2',
              name: 'Order steel',
              planned_start: '2026-03-02',
              linked: false,
              chained: false,
            },
          ],
          left_undated: [],
          unplaceable: [],
          recalculation_enqueued: true,
        },
      }),
    });
  });
  return sent;
}

test('select undated tasks, place them, and read what happened', async ({ page }) => {
  const sent = await setup(page);
  await page.goto(BASE_URL);
  await page.getByRole('button', { name: /^Schedule 2/ }).click();

  const section = page.getByRole('region', { name: 'Place by dependencies' });
  await expect(section).toBeVisible();
  await expect(section.getByText('2 tasks have no dependencies:')).toBeVisible();
  await expect(section.getByText('Survey site')).toBeVisible();

  await section.getByRole('radio', { name: 'Start them on the floor date' }).check();
  await section.getByLabel('Start no earlier than').fill('2026-03-02');
  await section.getByRole('button', { name: 'Place 2 tasks' }).click();

  await expect(section.getByRole('status')).toHaveText(
    'Placed 2 tasks from 2026-03-02. Dates update after the schedule recalculates.',
  );
  expect(sent).toHaveLength(1);
  const body = JSON.parse(sent[0]) as {
    place_by_dependencies: { task_ids: string[]; unlinked: string; floor_date: string };
  };
  expect(body.place_by_dependencies).toEqual({
    task_ids: ['u1', 'u2'],
    floor_date: '2026-03-02',
    unlinked: 'start_on_floor',
  });
});

test('a refused placement names the task and the reason', async ({ page }) => {
  await setup(page);
  await page.route(`**/api/v1/projects/${PROJECT_ID}/tasks/bulk/`, async (route) => {
    await route.fulfill({
      status: 207,
      contentType: 'application/json',
      body: JSON.stringify({
        applied: [],
        rejected: [],
        skipped: [],
        dependencies: { applied: [], rejected: [] },
        capabilities_denied: ['dependencies'],
        operation_id: null,
        can_undo: false,
        placement: {
          floor_date: '2026-03-02',
          unlinked: 'chain_in_list_order',
          placed: [],
          left_undated: [],
          unplaceable: [
            { id: 'u1', name: 'Survey site', code: 'chain_forbidden', message: 'm' },
            { id: 'u2', name: 'Order steel', code: 'chain_forbidden', message: 'm' },
          ],
          recalculation_enqueued: false,
        },
      }),
    });
  });
  await page.goto(BASE_URL);
  await page.getByRole('button', { name: /^Schedule 2/ }).click();
  const section = page.getByRole('region', { name: 'Place by dependencies' });
  await section.getByRole('radio', { name: 'Chain them in list order' }).check();
  await section.getByRole('button', { name: 'Place 2 tasks' }).click();
  await expect(section.getByRole('status')).toContainText(
    'Not placed: Survey site (chaining needs the dependency permission)',
  );
});
