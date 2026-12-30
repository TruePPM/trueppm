/**
 * The critical-downstream badge (#610): count on the card, list on click, link to the
 * Schedule, and nothing at all for a reader the server says not to show it to.
 */
import { test, expect } from './fixtures/coverage';
import { setupAuth, setupApiMocks, setupCatchAll } from './fixtures';
import type { Page } from '@playwright/test';

const PROJECT_ID = 'e2e-downstream-0000-0000-0000-000000000610';

const TASKS = [
  {
    id: 'cd-1',
    wbs_path: '1',
    name: 'Pour slab',
    early_start: '2026-04-01',
    early_finish: '2026-04-03',
    planned_start: '2026-04-01',
    duration: 3,
    percent_complete: 0,
    is_critical: true,
    is_milestone: false,
    is_summary: false,
    parent_id: null,
    status: 'NOT_STARTED',
    assignments: [],
    labels: [],
    total_float: 0,
    predecessor_count: 0,
    is_blocked: false,
    linked_risks_count: 0,
    linked_risks_max_severity: null,
  },
];

async function open(page: Page, showsPlanningDetail: boolean, search = ''): Promise<string[]> {
  const asked: string[] = [];
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, {
    projects: [
      {
        id: PROJECT_ID,
        name: 'Downstream',
        description: '',
        start_date: '2026-04-01',
        calendar: 'default',
        methodology: 'HYBRID',
        effective_methodology: 'HYBRID',
        shows_planning_detail: showsPlanningDetail,
      },
    ],
    projectId: PROJECT_ID,
    tasks: TASKS,
  });
  await page.route(`**/api/v1/projects/${PROJECT_ID}/critical-downstream/**`, async (route) => {
    const path = new URL(route.request().url()).pathname;
    asked.push(path);
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(
        path.endsWith('/critical-downstream/')
          ? { tasks: [{ task_id: 'cd-1', downstream_count: 2 }] }
          : {
              task_id: 'cd-1',
              downstream_count: 2,
              tasks: [
                {
                  task_id: 'cd-2',
                  qualified_id: 'T-2',
                  name: 'Structural steel',
                  finish: '2026-04-10',
                  is_milestone: false,
                },
                {
                  task_id: 'cd-3',
                  qualified_id: 'T-3',
                  name: 'Handover',
                  finish: '2026-04-20',
                  is_milestone: true,
                },
              ],
              truncated: false,
            },
      ),
    });
  });
  await page.goto(`/projects/${PROJECT_ID}/board${search}`);
  await expect(page.getByText('Pour slab').first()).toBeVisible({ timeout: 10_000 });
  return asked;
}

for (const [board, search] of [
  ['current', ''],
  ['redesigned', '?ff=shell_v2'],
]) {
  test(`${board} board: badge, list, Schedule link`, async ({ page }) => {
    await open(page, true, search);
    await page
      .getByRole('button', { name: '2 critical tasks downstream of Pour slab. Show the list.' })
      .click();
    const list = page.getByRole('dialog', { name: '2 critical tasks downstream of Pour slab' });
    await expect(list.getByText('Structural steel')).toBeVisible();
    await expect(list.getByText('Handover')).toBeVisible();
    await list.getByRole('link', { name: 'View in Schedule' }).click();
    await expect(page).toHaveURL(new RegExp(`/projects/${PROJECT_ID}/schedule`));
  });

  test(`${board} board: a contributor sees no badge and asks for none`, async ({ page }) => {
    const asked = await open(page, false, search);
    await expect(page.getByText('downstream', { exact: true })).toHaveCount(0);
    expect(asked).toEqual([]);
  });
}
