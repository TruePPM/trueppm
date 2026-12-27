import { test, expect } from './fixtures/coverage';
import { setupAuth, setupApiMocks, setupCatchAll, setupTaskStore } from './fixtures';

type Page = import('@playwright/test').Page;

/**
 * "Why these dates" — the schedule derivation in the task drawer (#3460, #1778).
 *
 * The mock is the real `ScheduleCpmDerivation` shape; the schema guard (installed by
 * `setupCatchAll`) validates it on every fulfill.
 */

const PROJECT_ID = 'e2e-why-dates-0000-0000-000000003460';
const SCHEDULE_URL = `/projects/${PROJECT_ID}/schedule`;

function taskRow(id: string, wbs: string, name: string) {
  return {
    id,
    wbs_path: wbs,
    name,
    early_start: '2026-04-06',
    early_finish: '2026-04-10',
    planned_start: null,
    duration: 5,
    percent_complete: 0,
    is_critical: false,
    is_milestone: false,
    is_summary: false,
    parent_id: null,
    status: 'NOT_STARTED',
    assignments: [],
    total_float: 40,
    predecessor_count: 0,
    is_blocked: false,
    linked_risks_count: 0,
    linked_risks_max_severity: null,
  };
}

const LINK = {
  kind: 'predecessor_fs',
  source_task_id: 'frame',
  source_qualified_id: 'WHY-T-1',
  source_task_name: 'Frame walls',
  dep_type: 'FS',
  lag_days: 2,
  imposed_date: '2026-04-13',
  calendar_days_added: 0,
  slack_days: null,
  is_binding: true,
};

const ANSWER = {
  task_id: 'roof',
  qualified_id: 'WHY-T-2',
  task_name: 'Roof',
  quantity: 'early_start',
  value: '2026-04-13',
  pass: 'forward',
  is_critical: false,
  binding: LINK,
  contributions: [LINK],
  external_predecessors: [],
};

async function setup(page: Page) {
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, {
    projects: [
      {
        id: PROJECT_ID,
        name: 'Why Dates Project',
        description: '',
        start_date: '2026-04-01',
        calendar: 'default',
      },
    ],
    projectId: PROJECT_ID,
  });
  await setupTaskStore(page, {
    tasks: [taskRow('frame', '1', 'Frame walls'), taskRow('roof', '2', 'Roof')],
  });
}

test.describe('Why these dates in the Schedule drawer', () => {
  test('asks only on a click, and a linked task opens', async ({ page }) => {
    await setup(page);
    const asked: string[] = [];
    await page.route(/\/schedule\/derivation\//, async (route) => {
      asked.push(new URL(route.request().url()).search);
      await route.fulfill({ status: 200, json: ANSWER });
    });
    await page.goto(`${SCHEDULE_URL}?task=roof`);
    const s = page.getByTestId('date-explanation');
    await expect(s.getByRole('heading', { name: 'Why these dates' })).toBeVisible();
    expect(asked).toEqual([]);

    await s.getByRole('button', { name: 'Start', exact: true }).click();
    await expect(s).toContainText('Start: Apr 13, 2026.');
    await expect(s).toContainText('Sets this value: Link from another task (finish-to-start)');
    await expect(s).toContainText('Lag 2 calendar days');
    expect(asked).toEqual(['?task_id=roof&quantity=early_start']);

    await s.getByRole('button', { name: 'WHY-T-1 Frame walls' }).click();
    await expect(page.getByTestId('date-explanation').getByRole('list')).toHaveCount(0);
    expect(asked).toHaveLength(1);
  });

  test('a task the engine does not calculate says so', async ({ page }) => {
    await setup(page);
    await page.route(/\/schedule\/derivation\//, async (route) => {
      await route.fulfill({
        status: 404,
        json: { detail: 'Task is not in the scheduled network.' },
      });
    });
    await page.goto(`${SCHEDULE_URL}?task=roof`);
    const s = page.getByTestId('date-explanation');
    await s.getByRole('button', { name: 'Finish', exact: true }).click();
    await expect(s.getByRole('alert')).toContainText('does not calculate this task');
  });
});
