import { test, expect } from './fixtures/coverage';
import type { Page } from '@playwright/test';
import { setupCatchAll } from './fixtures/api-mocks';
import { setupTaskStore } from './fixtures/task-store';

/**
 * #4938: the web gates dating a sprint backlog item on the server's
 * `dates_locked_by_sprint` verdict (#2984) instead of re-deriving it.
 *
 * - Refusal: the edit form disables Planned start on a locked item and says why,
 *   rather than letting the save reach the server's 400.
 * - Golden path: an unlocked item in an ACTIVE sprint (the server would accept a
 *   date) is listed under the Schedule gutter's draggable Backlog section, not in
 *   the sprint's read-only group; a locked sibling stays in that group.
 */

const PROJECT_ID = 'e2e-4938-0000-0000-0000-000000004938';

const ACTIVE_SPRINT = {
  id: 's1',
  server_version: 1,
  short_id: 'SP-S1',
  short_id_display: 'SP-S1',
  qualified_id: 'SP-S1',
  name: 'Build Sprint 1',
  goal: '',
  notes: '',
  start_date: '2026-04-06',
  finish_date: '2026-04-17',
  state: 'ACTIVE',
  target_milestone: null,
  target_milestone_detail: null,
  committed_points: null,
  completed_points: null,
  capacity_points: 32,
};

function backlogRow(id: string, name: string, locked: boolean) {
  return {
    id,
    wbs_path: id === 'b1' ? '2' : '3',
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
    status: 'BACKLOG',
    sprint: 's1',
    dates_locked_by_sprint: locked,
    actual_start: null,
    actual_finish: null,
    total_float: null,
    assignee_is_overallocated: false,
    assignments: [],
    server_version: 1,
  };
}

const SCHEDULED = {
  id: 't1',
  wbs_path: '1',
  name: 'Design work',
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
  sprint: null,
  dates_locked_by_sprint: false,
  actual_start: null,
  actual_finish: null,
  total_float: 0,
  assignee_is_overallocated: false,
  assignments: [],
  server_version: 1,
};

const LOCKED = backlogRow('b1', 'Locked idea', true);
const UNLOCKED = backlogRow('b2', 'Datable idea', false);

const json = (body: unknown) => ({
  status: 200,
  contentType: 'application/json',
  body: JSON.stringify(body),
});
const page0 = (results: unknown[]) => ({
  count: results.length,
  next: null,
  previous: null,
  results,
});

async function setup(page: Page) {
  // Pinned inside the active sprint so nothing about "today" varies by run date.
  await page.clock.setFixedTime(new Date('2026-04-08T12:00:00Z'));
  await page.addInitScript(() => {
    localStorage.removeItem('trueppm.gantt.unscheduledGutter.collapsed');
    localStorage.setItem(
      'trueppm-auth',
      JSON.stringify({
        state: { accessToken: 'e2e-token', refreshToken: 'e2e-refresh', isAuthenticated: true },
        version: 0,
      }),
    );
  });
  await setupCatchAll(page);
  await page.route('**/api/v1/auth/me/', (r) =>
    r.fulfill(json({ id: 'u1', email: 'pm@example.com' })),
  );
  const project = {
    id: PROJECT_ID,
    name: 'Sprint Lock Project',
    description: '',
    start_date: '2026-04-01',
    calendar: 'default',
    agile_features: true,
  };
  await page.route('**/api/v1/projects/', (r) => r.fulfill(json(page0([project]))));
  await page.route(`**/api/v1/projects/${PROJECT_ID}/`, (r) => r.fulfill(json(project)));
  await page.route('**/api/v1/projects/*/presence/', (r) => r.fulfill(json([])));
  await page.route('**/api/v1/projects/*/status-summary/', (r) =>
    r.fulfill(
      json({
        task_count: 3,
        health_band: 'on_track',
        monte_carlo_p80: null,
        at_risk_count: 0,
        critical_count: 0,
        at_risk_tasks: [],
        critical_tasks: [],
        last_saved: null,
        recalculated_at: null,
      }),
    ),
  );
  await page.route(`**/api/v1/projects/${PROJECT_ID}/overview/`, (r) =>
    r.fulfill(
      json({
        schedule_health: 'unknown',
        spi: null,
        tasks_late_count: 0,
        critical_task_count: 0,
        total_tasks: 3,
        complete_tasks: 0,
        next_milestone: null,
        team_utilization_pct: null,
        owner_name: null,
        start_date: '2026-04-01',
      }),
    ),
  );
  await page.route(`**/api/v1/projects/${PROJECT_ID}/attention/`, (r) =>
    r.fulfill(json({ items: [] })),
  );
  await page.route(`**/api/v1/projects/${PROJECT_ID}/my-tasks/`, (r) =>
    r.fulfill(json({ tasks: [] })),
  );
  await page.route('**/api/v1/projects/*/sprints/**', (r) =>
    r.fulfill(json(page0([ACTIVE_SPRINT]))),
  );
  await page.route('**/api/v1/dependencies/**', (r) => r.fulfill(json(page0([]))));
  await page.route(`**/api/v1/projects/${PROJECT_ID}/risks/**`, (r) => r.fulfill(json(page0([]))));
  await page.route(`**/api/v1/projects/${PROJECT_ID}/board-views/`, (r) => r.fulfill(json([])));
  await page.route(`**/api/v1/projects/${PROJECT_ID}/resource-allocation/**`, (r) =>
    r.fulfill(
      json({
        project_id: PROJECT_ID,
        window_start: '2026-04-01',
        window_end: '2026-05-30',
        resources: [],
      }),
    ),
  );
  await page.route('**/api/v1/projects/*/members/**', (r) =>
    r.fulfill(
      r.request().url().includes('self=true')
        ? json([{ id: 'mem-self', role: 300, role_label: 'Project Manager' }])
        : json(page0([{ id: 'mem-self', role: 300, role_label: 'Project Manager' }])),
    ),
  );
  await page.route(`**/api/v1/projects/${PROJECT_ID}/board-config/`, (r) =>
    r.fulfill(
      json({
        columns: [
          { status: 'BACKLOG', label: 'Backlog', visible: true, wip_limit: null, color: '#94A3B8' },
          {
            status: 'NOT_STARTED',
            label: 'To Do',
            visible: true,
            wip_limit: null,
            color: '#64748B',
          },
          {
            status: 'IN_PROGRESS',
            label: 'In Progress',
            visible: true,
            wip_limit: null,
            color: '#3B82F6',
          },
          { status: 'REVIEW', label: 'Review', visible: true, wip_limit: null, color: '#A855F7' },
          { status: 'COMPLETE', label: 'Done', visible: true, wip_limit: null, color: '#22C55E' },
        ],
      }),
    ),
  );
  // Stateful task rows: a GET after any write serves what the write left.
  return setupTaskStore(page, { tasks: [SCHEDULED, LOCKED, UNLOCKED] });
}

test.describe('Sprint date lock (#4938)', () => {
  test('the edit form disables Planned start on a locked backlog item and says why', async ({
    page,
  }) => {
    await setup(page);
    await page.goto(`/projects/${PROJECT_ID}/board`);
    const card = page.getByRole('button', { name: /^Locked idea, backlog idea/ });
    await expect(card).toBeVisible({ timeout: 10_000 });
    await card.click();
    await page
      .getByRole('dialog', { name: /^Locked idea$/ })
      .getByRole('button', { name: 'Edit' })
      .click();
    const dialog = page.getByRole('dialog', { name: /Locked idea/ }).last();
    await expect(dialog).toBeVisible();
    const start = dialog.getByLabel('Planned start');
    await expect(start).toBeDisabled();
    await expect(
      dialog.getByText(/Sprint planning sets the dates for this backlog item/),
    ).toBeVisible();
  });

  test('an unlocked item in an active sprint is draggable from the Backlog section', async ({
    page,
  }) => {
    await setup(page);
    await page.goto(`/projects/${PROJECT_ID}/schedule`);
    await expect(page.getByRole('treegrid', { name: 'Item list' })).toBeVisible({
      timeout: 10_000,
    });

    const backlog = page.getByRole('group', { name: /^Backlog, / });
    await expect(backlog.getByText('Datable idea', { exact: true })).toBeVisible();
    // Only a draggable row carries the row actions (promote / pick a date).
    await expect(backlog.getByRole('button', { name: 'Actions for Datable idea' })).toBeVisible();

    const sprintGroup = page.getByRole('group', { name: /Targeted for Build Sprint 1/ });
    await expect(sprintGroup.getByText('Locked idea', { exact: true })).toBeVisible();
    await expect(sprintGroup.getByText('Datable idea', { exact: true })).toHaveCount(0);
  });
});
