/**
 * Schedule summary chip critical count (#5225): a critical task whose only child
 * is an epic has WBS children, but CPM scheduled it as a leaf, so the server's
 * `is_cpm_rollup=false` answer has to reach the chip for it to be counted.
 */
import { test, expect } from './fixtures/coverage';
import { setupAuth, setupApiMocks, setupCatchAll, useFullToolbar } from './fixtures';
import { pinShellV1 } from './fixtures/shell-pin';

// The v1 counts chip on the Schedule toolbar.
test.beforeEach(async ({ page }) => {
  await pinShellV1(page);
});

const PROJECT_ID = 'e2e-chip-00000000-0000-0000-0000-000000005225';

const PARENT = {
  id: 't-parent',
  wbs_path: '1',
  name: 'Critical parent',
  early_start: '2026-04-05',
  early_finish: '2026-04-09',
  planned_start: '2026-04-05',
  duration: 5,
  percent_complete: 0,
  is_critical: true,
  is_milestone: false,
  is_summary: true,
  is_subtask: false,
  parent_id: null,
  status: 'NOT_STARTED',
};

const EPIC_CHILD = {
  ...PARENT,
  id: 't-epic',
  wbs_path: '1.1',
  name: 'Epic child',
  type: 'epic',
  is_critical: false,
  is_summary: false,
  parent_id: PARENT.id,
};

test('counts a critical task whose only child is an epic (#5225)', async ({ page }) => {
  await useFullToolbar(page);
  await setupCatchAll(page);
  await setupAuth(page);
  await setupApiMocks(page, {
    projects: [
      {
        id: PROJECT_ID,
        name: 'Chip Project',
        description: '',
        start_date: '2026-04-01',
        calendar: 'default',
      },
    ],
    projectId: PROJECT_ID,
    tasks: [PARENT, EPIC_CHILD],
  });
  await page.route('**/api/v1/tasks/?**is_cpm_rollup=false**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ count: 1, next: null, previous: null, results: [PARENT] }),
    }),
  );

  await page.goto(`/projects/${PROJECT_ID}/schedule`);

  await expect(page.getByTestId('schedule-summary-chip')).toHaveAttribute(
    'aria-label',
    /\b2 items, .*\b1 critical\b/,
  );
});
