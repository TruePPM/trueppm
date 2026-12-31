/**
 * What the shell v2 Schedule must keep from the previous layout (#4758): the reader's folds
 * survive an insert, the bar says who may edit and in which mode, Add item says where the
 * row goes, the session's changes are listed, sprint windows have a key and a switch, and
 * nothing in the More menu is enabled with nothing to act on.
 */
import { test, expect, type Page } from './fixtures/coverage';
import { setupAuth, setupApiMocks, setupCatchAll } from './fixtures';
import { pinShellV2 } from './fixtures/shell-pin';
import { openScheduleMore, runScheduleAction, scheduleToolbar } from './fixtures/shell2';
import { setupTaskStore } from './fixtures/task-store';

const PROJECT_ID = 'e2e-v2p-0000-0000-0000-000000004758';
const BASE_URL = `/projects/${PROJECT_ID}/schedule`;
const SPRINT_ID = 'e2e-v2p-sprint-0000-0000-000000004758';

const iso = (offsetDays: number) =>
  new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);

function row(
  id: string,
  wbs: string,
  name: string,
  from: number,
  to: number,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    wbs_path: wbs,
    name,
    early_start: iso(from),
    early_finish: iso(to),
    planned_start: iso(from),
    duration: 5,
    percent_complete: 0,
    is_critical: false,
    is_milestone: false,
    is_summary: false,
    parent_id: null,
    status: 'NOT_STARTED',
    total_float: 5,
    predecessor_count: 0,
    is_blocked: false,
    linked_risks_count: 0,
    linked_risks_max_severity: null,
    ...extra,
  };
}

const TASKS = [
  row('past', '1', 'Past phase', -60, -30, { is_summary: true }),
  row('past1', '1.1', 'Past child', -60, -30, { parent_id: 'past' }),
  row('now', '2', 'Current phase', -10, 40, { is_summary: true }),
  row('now1', '2.1', 'Design review', -5, 5, { parent_id: 'now', sprint: SPRINT_ID }),
  row('now2', '2.2', 'Field survey', 6, 12, { parent_id: 'now', sprint: SPRINT_ID }),
];

const BASELINE = {
  id: 'b1',
  project: PROJECT_ID,
  name: 'Contract plan',
  created_by: null,
  created_at: '2026-04-01T10:00:00Z',
  is_active: true,
  has_cpm_dates: true,
  task_count: 1,
};

const SPRINT = {
  id: SPRINT_ID,
  server_version: 1,
  short_id: 'SP01',
  short_id_display: 'SP-01',
  qualified_id: 'SP-01',
  name: 'Sprint 4',
  goal: '',
  notes: '',
  start_date: iso(-6),
  finish_date: iso(13),
  state: 'ACTIVE',
  target_milestone: null,
  target_milestone_detail: null,
  capacity_points: null,
  wip_limit: null,
  committed_points: null,
  committed_task_count: null,
  completed_points: null,
  completed_task_count: null,
  completion_ratio_points: null,
  completion_ratio_tasks: null,
  activated_at: null,
  closed_at: null,
  created_at: '2026-04-01T00:00:00Z',
  updated_at: '2026-04-01T00:00:00Z',
};

interface Options {
  canAuthor?: boolean;
  selfRole?: number;
  tasks?: Record<string, unknown>[];
  baseline?: boolean;
  sprint?: boolean;
  width?: number;
}

async function open(page: Page, opts: Options = {}) {
  const tasks = opts.tasks ?? TASKS;
  await page.setViewportSize({ width: opts.width ?? 1440, height: 900 });
  await pinShellV2(page);
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, {
    projects: [
      {
        id: PROJECT_ID,
        name: 'Parity Project',
        description: '',
        start_date: iso(-60),
        calendar: 'default',
        can_author: opts.canAuthor ?? true,
      },
    ],
    projectId: PROJECT_ID,
    tasks,
    ...(opts.selfRole === undefined ? {} : { selfRole: opts.selfRole }),
  });
  const store = await setupTaskStore(page, { tasks });
  const list = (results: unknown[]) => ({
    json: { count: results.length, next: null, previous: null, results },
  });
  if (opts.baseline) {
    await page.route(`**/api/v1/projects/${PROJECT_ID}/baselines/`, (r) =>
      r.fulfill(list([BASELINE])),
    );
    await page.route(`**/api/v1/projects/${PROJECT_ID}/baselines/b1/`, (r) =>
      r.fulfill({ json: { ...BASELINE, tasks: [] } }),
    );
  }
  if (opts.sprint) {
    await page.route(`**/api/v1/projects/${PROJECT_ID}/sprints/**`, (r) =>
      r.fulfill(list([SPRINT])),
    );
  }
  await page.goto(BASE_URL);
  if (tasks.length > 0) {
    await expect(page.getByText('Design review', { exact: true })).toBeVisible({ timeout: 20_000 });
  }
  return store;
}

const treeRow = (page: Page, id: string) => page.locator(`[data-row-id="${id}"]`);

test('adding a child keeps every phase as it was, and the new row in sight', async ({ page }) => {
  const store = await open(page);
  await page.getByRole('button', { name: /^Expand Past phase/ }).click();
  await expect(page.getByText('Past child', { exact: true })).toBeVisible();

  await treeRow(page, 'past1').focus();
  await page.keyboard.press('Meta+Enter');
  await expect.poll(() => store.creates.length).toBe(1);
  expect(store.creates[0].parent_id).toBe('past1');

  // The new row is named in place, in a phase that is not today's.
  await expect(page.locator('[data-row-id] input')).toBeVisible();
  await expect(page.getByText('Past child', { exact: true })).toBeVisible();
  await expect(page.getByText('Design review', { exact: true })).toBeVisible();
});

test('Export PDF is offered but disabled on an empty schedule', async ({ page }) => {
  await open(page, { tasks: [] });
  const menu = await openScheduleMore(page);
  await expect(menu.getByRole('menuitem', { name: 'Export PDF…' })).toHaveAttribute(
    'aria-disabled',
    'true',
  );
});

test('the bar lists this session’s structural changes and undoes the newest', async ({ page }) => {
  await open(page);
  const operation = '00000000-0000-4000-8000-000000004758';
  await page.route('**/api/v1/projects/*/tasks/now2/indent/', (r) =>
    r.fulfill({
      json: {
        updated: [{ id: 'now2', wbs_path: '2.1.1' }],
        warning: null,
        operation_id: operation,
      },
    }),
  );
  const undone: string[] = [];
  await page.route('**/api/v1/structural-operations/*/undo/', (r) => {
    undone.push(r.request().url());
    return r.fulfill({
      json: {
        id: operation,
        status: 'undone',
        undo: {
          restored: 1,
          created_removed: 0,
          deleted_restored: 0,
          dependencies_restored: 0,
          dependencies_skipped: 0,
        },
      },
    });
  });
  const trail = scheduleToolbar(page).getByRole('button', { name: /structural change/ });
  await expect(trail).toHaveCount(0);

  await treeRow(page, 'now2').focus();
  await page.keyboard.press('Alt+ArrowRight');
  await expect(trail).toHaveAccessibleName('1 structural change this session. Review.');
  await trail.click();
  const dialog = page.getByRole('dialog', { name: 'Structural changes this session' });
  await dialog.getByRole('button', { name: /^Undo: / }).click();
  await expect.poll(() => undone.length).toBe(1);
});

test('a reader without edit rights is told so, and whom to ask', async ({ page }) => {
  await open(page, { canAuthor: false, selfRole: 0 });
  const badge = scheduleToolbar(page).getByTestId('schedule-view-only');
  await expect(badge).toContainText('View only');
  await badge.getByText('View only').hover();
  await expect(
    page.getByText('Ask the project owner for edit rights to change anything here.').first(),
  ).toBeVisible();
});

test('a reader who may only link tasks is told that instead', async ({ page }) => {
  await open(page, { canAuthor: false, selfRole: 200 });
  await expect(scheduleToolbar(page).getByTestId('schedule-view-only')).toContainText('Links only');
});

test('Read mode and the baseline it protects are on screen, and lead back to editing', async ({
  page,
}) => {
  await open(page, { baseline: true });
  const chip = scheduleToolbar(page).getByTestId('schedule-mode-chip');
  await expect(chip).toHaveText('Author');
  await runScheduleAction(page, 'Switch to Read mode');
  await expect(chip).toContainText('Read only');
  await expect(chip).toContainText('Contract plan');
  await expect(chip).toBeInViewport({ ratio: 1 });
  await chip.click();
  await page.getByRole('menuitemcheckbox', { name: /Author mode/ }).click();
  await expect(page.getByRole('alertdialog').or(page.getByRole('dialog'))).toBeVisible();
});

test('Add item says where it will put the row', async ({ page }) => {
  await open(page);
  const add = scheduleToolbar(page).getByRole('button', { name: 'Add item' });
  await expect(add).not.toHaveAttribute('aria-describedby', /.+/);
  await page.getByText('Design review', { exact: true }).click();
  await expect(add).toHaveAccessibleDescription('⏎ adds a row after 2.2 · same level');
});

test('sprint windows have a key, and a switch that brings hidden ones back', async ({ page }) => {
  await page.addInitScript(() => {
    if (sessionStorage.getItem('seeded')) return;
    sessionStorage.setItem('seeded', '1');
    localStorage.setItem(
      'trueppm.schedule.chartDisplay.v1',
      JSON.stringify({ sprintBandsVisible: false }),
    );
  });
  await open(page, { sprint: true });
  const legend = page.getByRole('list', { name: 'Schedule legend' });
  await expect(legend.getByText('Today', { exact: true })).toBeVisible();
  await expect(legend.getByText('Sprint window', { exact: true })).toHaveCount(0);
  await runScheduleAction(page, 'Sprint windows');
  await expect(legend.getByText('Sprint window', { exact: true })).toBeVisible();
});

test('hiding the how-to bar puts focus on the menu that brings it back', async ({ page }) => {
  await open(page);
  // It names the create button as this toolbar draws it.
  await expect(scheduleToolbar(page).getByText('+ Item', { exact: true })).toBeVisible();
  await expect(page.getByRole('group', { name: 'How the outline works' })).toContainText(
    '“+ Item”',
  );
  await page
    .getByRole('button', { name: 'Hide the how-to bar — bring it back from the More menu' })
    .click();
  await expect(page.getByRole('button', { name: /^More schedule actions/ })).toBeFocused();
});

for (const width of [1440, 1280, 1024, 768]) {
  test(`the readouts never push a control out of the bar at ${width}px`, async ({ page }) => {
    await open(page, { baseline: true, sprint: true, width });
    const bar = scheduleToolbar(page);
    await expect(bar.getByTestId('schedule-mode-chip')).toBeVisible();
    await expect
      .poll(() =>
        bar.evaluate((el) => {
          const edge = el.getBoundingClientRect().right;
          return Array.from(el.children).filter((c) => {
            const r = c.getBoundingClientRect();
            return r.width > 0 && !c.classList.contains('sr-only') && r.right > edge + 1;
          }).length;
        }),
      )
      .toBe(0);
  });
}

test('the header toggle opens every phase, then folds them all (#5658)', async ({ page }) => {
  await open(page);
  const header = page.getByRole('columnheader', { name: 'Item', exact: true });
  await expect(page.getByText('Past child', { exact: true })).toHaveCount(0);

  await header.getByRole('button', { name: /^Expand all$/ }).click();
  await expect(page.getByText('Past child', { exact: true })).toBeVisible();
  await expect(page.getByText('All items expanded.')).toHaveCount(1);

  await header.getByRole('button', { name: /^Collapse all$/ }).click();
  await expect(page.getByText('Past child', { exact: true })).toHaveCount(0);
  await expect(page.getByText('Design review', { exact: true })).toHaveCount(0);
  await expect(page.getByText('Current phase', { exact: true })).toBeVisible();

  // The same two acts live in More.
  await runScheduleAction(page, 'Expand all');
  await expect(page.getByText('Design review', { exact: true })).toBeVisible();
});

test('folding is off while showing items with no committed start (#5658)', async ({ page }) => {
  await open(page, {
    tasks: [
      ...TASKS,
      row('now3', '2.3', 'Uncommitted item', 13, 15, {
        parent_id: 'now',
        planned_start: null,
        status: 'IN_PROGRESS',
      }),
    ],
  });
  await page.getByTestId('schedule-no-start-filter').click();
  const toggle = page
    .getByRole('columnheader', { name: 'Item', exact: true })
    .getByRole('button', { name: /^(Expand|Collapse) all$/ });
  await expect(toggle).toHaveAttribute('aria-disabled', 'true');
  const menu = await openScheduleMore(page);
  for (const name of ['Expand all', 'Collapse all']) {
    await expect(menu.getByRole('menuitem', { name, exact: true })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
  }
});
