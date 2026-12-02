/**
 * A failed schedule recalculation stays visible after a reload (#4831, ADR-1533).
 *
 * The live `task_run_failed` event reaches only the clients connected when it fires,
 * so the chip used to read healthy for anyone who loaded the page later. The project
 * detail now carries `schedule_failed_at` and the engine's `schedule_failure_reason`;
 * the Schedule summary chip reads them. These specs drive the reload path both ways:
 * stale with the engine's reason, then healthy once the server clears the marker.
 */
import { test, expect } from './fixtures/coverage';
import { setupAuth, setupApiMocks, setupCatchAll } from './fixtures';

const PROJECT_ID = 'e2e-stale-00000000-0000-0000-0000-000000004831';
const BASE_URL = `/projects/${PROJECT_ID}/schedule`;
// The engine's real wording, with the summary's uuid resolved to its name and short
// id by the API before it is stored (ADR-1533).
const REASON =
  "Start-to-Start/Start-to-Finish dependency from summary task 'Phase 1' (T-3) is not " +
  'supported (ADR-0024); link to a specific leaf task instead.';

const TASKS = [
  {
    id: 'st1',
    wbs_path: '1',
    name: 'Foundation',
    early_start: '2026-04-06',
    early_finish: '2026-04-10',
    planned_start: '2026-04-06',
    duration: 5,
    percent_complete: 0,
    is_critical: true,
    is_milestone: false,
    is_summary: false,
    parent_id: null,
    status: 'NOT_STARTED',
    total_float: 0,
    predecessor_count: 0,
    is_blocked: false,
    linked_risks_count: 0,
    linked_risks_max_severity: null,
  },
];

// The list serializer does not carry the detail-only fields, and the schema guard
// rejects a list row that does, so the list gets the base row and the detail route
// is overridden per test.
const LIST_ROW = {
  id: PROJECT_ID,
  name: 'Stale Schedule Project',
  description: '',
  start_date: '2026-04-01',
  calendar: null,
};

function project(failed: boolean, reason: string | null) {
  return {
    ...LIST_ROW,
    recalculated_at: '2026-04-01T09:00:00Z',
    schedule_failed_at: failed ? '2026-04-02T09:00:00Z' : null,
    schedule_failure_reason: failed ? reason : null,
  };
}

test.describe('Schedule summary chip — persistent recalculation failure (#4831)', () => {
  test.beforeEach(async ({ page }) => {
    await setupAuth(page);
    await setupCatchAll(page);
  });

  test('a reload shows the stale schedule with the engine reason, and clears after a success', async ({
    page,
  }) => {
    // Stateful detail: the "server" clears the marker between the two loads, as a
    // later successful recalculation does.
    let current = project(true, REASON);
    await setupApiMocks(page, { projects: [LIST_ROW], projectId: PROJECT_ID, tasks: TASKS });
    await page.route(`**/api/v1/projects/${PROJECT_ID}/`, async (route) => {
      if (route.request().method() !== 'GET') return route.continue();
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(current),
      });
    });

    await page.goto(BASE_URL);
    await expect(page.getByText('Foundation')).toBeVisible();
    const chip = page.getByTestId('schedule-summary-chip');
    await expect(chip).toHaveAttribute('data-schedule-stale', 'true');
    await expect(chip).toHaveAttribute(
      'aria-label',
      new RegExp(
        'CPM error\\. Schedule not recalculated; the dates shown are from the last ' +
          'successful run\\. Start-to-Start/Start-to-Finish dependency from summary task ' +
          '.Phase 1. \\(T-3\\) is not supported',
      ),
    );
    await expect(page.getByTestId('cpm-healthy-check')).toHaveCount(0);

    // The reason is reachable by keyboard: the stale chip takes focus and its
    // tooltip carries the engine's sentence.
    await chip.focus();
    await expect(page.getByText(REASON, { exact: false })).toBeVisible();

    current = project(false, null);
    await page.reload();
    await expect(page.getByText('Foundation')).toBeVisible();
    await expect(chip).not.toHaveAttribute('data-schedule-stale', 'true');
    await expect(chip).toHaveAttribute('aria-label', /CPM healthy$/);
  });

  test('a timeout with no reason still reads as stale, with the generic sentence', async ({
    page,
  }) => {
    await setupApiMocks(page, { projects: [LIST_ROW], projectId: PROJECT_ID, tasks: TASKS });
    await page.route(`**/api/v1/projects/${PROJECT_ID}/`, async (route) => {
      if (route.request().method() !== 'GET') return route.continue();
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(project(true, null)),
      });
    });
    await page.goto(BASE_URL);
    await expect(page.getByText('Foundation')).toBeVisible();
    await expect(page.getByTestId('schedule-summary-chip')).toHaveAttribute(
      'aria-label',
      /CPM error\. .*The recalculation failed\.$/,
    );
  });
});
