/**
 * Sprint blast-radius hint (#480): hovering a row, or opening its menu, says how
 * many sprint-committed tasks sit downstream. Read-only; checked in both shells.
 */
import { test, expect } from './fixtures/coverage';
import { setupAuth, setupApiMocks, setupCatchAll } from './fixtures';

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

const OLD_SPRINT = {
  ...SPRINT,
  id: '7d1f2c3a-0000-4000-8000-000000000001',
  name: 'Sprint 1',
  state: 'COMPLETED',
};

for (const shellV2 of [false, true]) {
  test.describe(`Schedule sprint blast-radius hint (shell_v2=${shellV2})`, () => {
    test.beforeEach(async ({ page }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await setupAuth(page);
      await page.addInitScript((on) => {
        localStorage.setItem('trueppm.featureFlags', JSON.stringify({ shell_v2: on }));
      }, shellV2);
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
      // The live sprint sits past the first page of the unfiltered list (oldest
      // first), so only a ?state= read can find it.
      await page.route(`**/api/v1/projects/${PROJECT_ID}/sprints/**`, (route) => {
        const state = new URL(route.request().url()).searchParams.get('state');
        const results = state === 'ACTIVE' ? [SPRINT] : state ? [] : [OLD_SPRINT];
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            count: state ? results.length : 51,
            next: null,
            previous: null,
            results,
          }),
        });
      });
      await page.goto(`/projects/${PROJECT_ID}/schedule`);
    });

    test('hover and row menu show the downstream count; a leaf shows none', async ({ page }) => {
      const upstream = page.getByRole('row', { name: /Upstream design/ });
      const leaf = page.getByRole('row', { name: /Committed test/ });
      const chip = page.getByTestId('sprint-blast-chip');
      await expect(upstream).toBeVisible();

      await upstream.hover();
      await expect(chip).toHaveText('2 sprint-committed downstream');

      await upstream.click({ button: 'right' });
      const item = page.getByRole('menuitem', { name: /Add dependency/ });
      await expect(item).toContainText('2 sprint-committed downstream');
      await expect(item).toBeEnabled();
      await page.keyboard.press('Escape');

      await leaf.hover();
      await expect(chip).toHaveCount(0);
      await leaf.click({ button: 'right' });
      await expect(page.getByRole('menuitem', { name: /Add dependency/ })).toBeVisible();
      await expect(page.getByText(/sprint-committed/)).toHaveCount(0);
    });
  });
}
