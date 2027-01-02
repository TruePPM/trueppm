/**
 * Tap-to-pin (#481): on touch, a tap pins the dependency chain that hover shows
 * with a mouse. The sprint chip (#480) is the DOM-visible readout of which task
 * the chain starts from.
 */
import { test, expect } from './fixtures/coverage';
import { setupAuth, setupApiMocks, setupCatchAll } from './fixtures';
import { setupScheduleColumns } from './fixtures/shell2';

const PROJECT_ID = 'e2e-blast0-0000-0000-0000-000000000480';
const SPRINT_ID = '7d1f2c3a-0000-4000-8000-000000000480';

function row(id: string, wbs: string, name: string, sprint: string | null) {
  return {
    id,
    wbs_path: wbs,
    name,
    early_start: '2026-04-06',
    early_finish: '2026-04-10',
    planned_start: '2026-04-06',
    duration: 5,
    percent_complete: 0,
    is_critical: false,
    is_milestone: false,
    is_summary: false,
    parent_id: null,
    status: 'NOT_STARTED',
    assignments: [],
    total_float: 0,
    predecessor_count: 0,
    is_blocked: false,
    linked_risks_count: 0,
    linked_risks_max_severity: null,
    notes: '',
    sprint,
  };
}

const TASKS = [
  row('blast-1', '1', 'Upstream design', null),
  row('blast-2', '2', 'Committed build', SPRINT_ID),
  row('blast-3', '3', 'Committed test', SPRINT_ID),
];

const DEPENDENCIES = [
  { id: 'blast-d1', predecessor: 'blast-1', successor: 'blast-2', dep_type: 'FS', lag: 0 },
  { id: 'blast-d2', predecessor: 'blast-2', successor: 'blast-3', dep_type: 'FS', lag: 0 },
];

const SPRINT = {
  id: SPRINT_ID,
  server_version: 1,
  short_id: 'B480',
  short_id_display: 'SP-B480',
  qualified_id: 'SP-B480',
  name: 'Sprint 4',
  goal: '',
  notes: '',
  start_date: '2026-04-01',
  finish_date: '2026-04-14',
  state: 'ACTIVE',
  target_milestone: null,
  target_milestone_detail: null,
  capacity_points: null,
  committed_points: 5,
  committed_task_count: 2,
  pending_count: 0,
  completed_points: 0,
  completed_task_count: 0,
  completion_ratio_points: 0,
  completion_ratio_tasks: 0,
  activated_at: '2026-04-01T00:00:00Z',
  closed_at: null,
  created_at: '2026-04-01T00:00:00Z',
  updated_at: '2026-04-01T00:00:00Z',
};

test.use({ hasTouch: true, isMobile: false, viewport: { width: 1440, height: 900 } });

test.beforeEach(async ({ page }) => {
  await setupAuth(page);
  await setupScheduleColumns(page, ['finish']);
  await page.clock.setFixedTime(new Date('2026-04-03T12:00:00Z'));
  await setupCatchAll(page);
  await setupApiMocks(page, {
    projects: [
      {
        id: PROJECT_ID,
        name: 'Blast Project',
        description: '',
        start_date: '2026-04-01',
        calendar: 'default',
      },
    ],
    projectId: PROJECT_ID,
    tasks: TASKS,
    dependencies: DEPENDENCIES,
  });
  await page.route(`**/api/v1/projects/${PROJECT_ID}/sprints/**`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ count: 1, next: null, previous: null, results: [SPRINT] }),
    }),
  );
  await page.goto(`/projects/${PROJECT_ID}/schedule`);
});

test('tap pins the chain; same task and empty canvas clear it; another re-pins', async ({
  page,
}) => {
  const upstream = page.getByRole('row', { name: /Upstream design/ });
  const middle = page.getByRole('row', { name: /Committed build/ });
  const chip = page.getByTestId('sprint-blast-chip');
  // Tap a read-only date cell: a second tap on the name also opens its editor.
  // Taps are spaced past the double-click window: two quick taps are a
  // double-click, which opens the row's name editor. The window is the browser's
  // own and raises no event when it closes, so this pause is a fixed time.
  const tapRow = async (row: typeof upstream) => {
    await page.waitForTimeout(600);
    await row.getByRole('gridcell', { name: /finishes/ }).tap();
  };
  await expect(upstream).toBeVisible();

  await tapRow(upstream);
  await expect(chip).toHaveText('2 sprint-committed downstream');
  await tapRow(upstream);
  await expect(chip).toHaveCount(0);

  await tapRow(upstream);
  await expect(chip).toHaveText('2 sprint-committed downstream');
  await tapRow(middle);
  await expect(chip).toHaveText('1 sprint-committed downstream');

  // Well below the last bar, inside the timeline.
  const canvas = page.locator('canvas').last();
  const box = (await canvas.boundingBox())!;
  await page.touchscreen.tap(box.x + box.width / 2, box.y + 300);
  await expect(chip).toHaveCount(0);
});

test('tapping a canvas bar pins that task', async ({ page }) => {
  const chip = page.getByTestId('sprint-blast-chip');
  const row = page.getByRole('row', { name: /Upstream design/ });
  await expect(row).toBeVisible();
  // The bar shares its row's vertical center. Its x depends on the fitted
  // timescale, so sweep until a tap lands on it. Measure on every sweep: a band
  // above the schedule can load after the rows and push them down.
  await expect(async () => {
    const canvas = (await page.locator('canvas').last().boundingBox())!;
    const rowBox = (await row.boundingBox())!;
    for (let x = canvas.x + 20; x < canvas.x + canvas.width; x += 30) {
      await page.touchscreen.tap(x, rowBox.y + rowBox.height / 2);
      // Stop at the first hit: a second tap on the same bar would unpin it.
      const hit = await chip.waitFor({ timeout: 500 }).then(
        () => true,
        () => false,
      );
      if (hit) break;
    }
    await expect(chip).toHaveText('2 sprint-committed downstream', { timeout: 500 });
  }).toPass();
});
