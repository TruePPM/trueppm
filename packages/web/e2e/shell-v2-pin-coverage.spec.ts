import { test, expect, type Page } from './fixtures/coverage';
import { setupAuth, setupApiMocks, setupCatchAll } from './fixtures';
import { pinShellV2 } from './fixtures/shell-pin';
import { setupTaskStore, type TaskRow } from './fixtures/task-store';
import { measure } from './fixtures/tap-pad';
import { pinFixtureClock } from './fixtures/fixture-clock';

// The fixtures carry absolute 2026 dates, so every test runs on the fixture clock (#5120).
test.beforeEach(async ({ page }) => {
  await pinFixtureClock(page);
});

/**
 * Shell v2 coverage for behavior whose only browser test was a spec now pinned to the
 * previous layout: what a reader may not do, the writes the Board makes, and the two
 * reads that must not lie (a backlog idea's CPM fields, a failed load).
 */

const PID = 'e2e-pins-00000000-0000-0000-0000-000000004758';
const BASE = `/projects/${PID}`;
const PROJECT = {
  id: PID,
  name: 'Pin Coverage Project',
  description: '',
  start_date: '2026-04-01',
  calendar: 'default',
};
const SPRINT_ID = '55555555-5555-4555-8555-555555555501';

const ROLE_VIEWER = 1;
const ROLE_SCHEDULER = 200;

const shape = {
  early_start: '2026-04-05',
  early_finish: '2026-04-10',
  duration: 5,
  percent_complete: 0,
  is_critical: false,
  is_milestone: false,
  is_summary: false,
  total_float: null,
  predecessor_count: 0,
  is_blocked: false,
  linked_risks_count: 0,
  linked_risks_max_severity: null,
};
const PHASE = {
  ...shape,
  id: 'phase-1',
  wbs_path: '1',
  name: 'Discovery',
  early_finish: '2026-04-30',
  duration: 25,
  is_summary: true,
  parent_id: null,
  status: 'IN_PROGRESS',
};
const card = (n: number, name: string, status: string, extra: Record<string, unknown> = {}) => ({
  ...shape,
  id: `c${n}`,
  wbs_path: `1.${n}`,
  name,
  parent_id: 'phase-1',
  status,
  ...extra,
});
const sprint = (state: 'ACTIVE' | 'COMPLETED') => ({
  id: SPRINT_ID,
  server_version: 1,
  short_id: '0000000E',
  short_id_display: 'SP-14',
  qualified_id: 'SP-14',
  project: PID,
  name: 'Sprint 14',
  goal: 'Ship it.',
  notes: '',
  start_date: '2026-04-06',
  finish_date: '2099-04-17',
  state,
});

const json = (body: unknown, status = 200) => ({
  status,
  contentType: 'application/json',
  body: JSON.stringify(body),
});
const page0 = <T>(results: T[]) => ({
  count: results.length,
  next: null,
  previous: null,
  results,
});

async function mockProject(page: Page, tasks: TaskRow[], selfRole: number) {
  await pinShellV2(page);
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, {
    projects: [PROJECT],
    projectId: PID,
    tasks,
    selfRole,
    statusSummary: { task_count: tasks.length },
  });
  await page.route('**/api/v1/programs/', (r) => r.fulfill(json(page0([]))));
}

interface OpenOptions {
  selfRole?: number;
  sprintState?: 'ACTIVE' | 'COMPLETED';
  query?: string;
}

async function openBoard(page: Page, tasks: TaskRow[], opts: OpenOptions = {}) {
  await mockProject(page, tasks, opts.selfRole ?? ROLE_SCHEDULER);
  const store = await setupTaskStore(page, { tasks });
  const { sprintState } = opts;
  if (sprintState) {
    await page.route(`**/api/v1/projects/${PID}/sprints/`, (r) =>
      r.fulfill(json(page0([sprint(sprintState)]))),
    );
    // The sprint card opens by itself on the first view of a sprint; mark it seen.
    await page.route(`**/api/v1/projects/${PID}/views/`, (r) =>
      r.fulfill(
        json({
          views: [],
          lens: 'unified',
          seeded_lens: null,
          seed_line: null,
          lens_offer: null,
          landing: null,
          last_layouts: {},
          board_prefs: {},
          sprint_cards_seen: [SPRINT_ID],
        }),
      ),
    );
  }
  await page.goto(`${BASE}/board${opts.query ?? ''}`);
  await expect(page.getByTestId('board2')).toBeVisible({ timeout: 15_000 });
  return store;
}

const cardButton = (page: Page, id: string) => page.locator(`[data-board2-card="${id}"]`);

/** Pick a card up with Space, step it sideways, and drop it. */
async function keyboardMove(page: Page, id: string, arrow: 'ArrowLeft' | 'ArrowRight') {
  await cardButton(page, id).focus();
  await page.keyboard.press('Space');
  await page.keyboard.press(arrow);
  await page.keyboard.press('Space');
}

/** Space is the pick-up key; a card that cannot be moved stays down. */
async function expectCannotPickUp(page: Page, id: string) {
  await cardButton(page, id).focus();
  await page.keyboard.press('Space');
  await expect(cardButton(page, id)).toHaveAttribute('aria-pressed', 'false');
  await expect(cardButton(page, id)).toHaveAttribute('draggable', 'false');
}

test.use({ viewport: { width: 1440, height: 900 } });

test.describe('shell v2 Board: CPM fields on backlog ideas (#332, #381)', () => {
  test('a backlog idea is never drawn as critical or as having float', async ({ page }) => {
    // CPM leaves backlog rows out, so a row moved back keeps its last critical flag.
    await openBoard(page, [
      PHASE,
      card(1, 'Committed work', 'NOT_STARTED', {
        is_critical: true,
        planned_start: '2026-04-05',
      }),
      card(5, 'Undated idea', 'BACKLOG', { is_critical: true, total_float: 2 }),
      card(6, 'Dated idea', 'BACKLOG', { is_critical: true, planned_start: '2026-04-06' }),
    ]);
    // The control: committed work does say Critical.
    await expect(cardButton(page, 'c1').getByText('Critical')).toBeVisible();

    await page.getByRole('button', { name: /^Backlog, 2 items/ }).click();
    const pane = page.getByTestId('board2-backlog');
    await expect(pane.getByText('Undated idea', { exact: true })).toBeVisible();
    await expect(pane.getByText('Dated idea', { exact: true })).toBeVisible();
    await expect(pane.getByText(/critical/i)).toHaveCount(0);
    await expect(pane.getByText(/float/i)).toHaveCount(0);
  });
});

test.describe('shell v2 Board: who may write', () => {
  const TASKS = [PHASE, card(1, 'Write brief', 'NOT_STARTED', { can_delete: true })];

  test('a Scheduler may add, drag, delete and set WIP limits', async ({ page }) => {
    await openBoard(page, TASKS);
    await expect(cardButton(page, 'c1')).toHaveAttribute('draggable', 'true');
    await expect(page.getByRole('button', { name: 'Add card' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Actions for Write brief' })).toHaveCount(1);
    await page.getByRole('button', { name: /More board options/ }).click();
    await page.getByRole('menuitem', { name: 'Columns & WIP limits…' }).click();
    await expect(
      page.getByRole('dialog', { name: 'Board columns' }).getByRole('button', { name: 'Save' }),
    ).toBeVisible();
  });

  test('a Viewer may do none of it, by pointer or keyboard', async ({ page }) => {
    const store = await openBoard(page, TASKS, { selfRole: ROLE_VIEWER });
    await expectCannotPickUp(page, 'c1');
    await expect(page.getByRole('button', { name: 'Add card' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Actions for Write brief' })).toHaveCount(0);
    await cardButton(page, 'c1').focus();
    await page.keyboard.press('Delete');
    await page.getByRole('button', { name: /More board options/ }).click();
    await page.getByRole('menuitem', { name: 'Columns & WIP limits…' }).click();
    const panel = page.getByRole('dialog', { name: 'Board columns' });
    await expect(panel).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Save' })).toHaveCount(0);
    expect(store.patches).toHaveLength(0);
    expect(store.deleteCalls).toHaveLength(0);
  });

  test('a Viewer on a phone gets no "Move to…"', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openBoard(page, TASKS, { selfRole: ROLE_VIEWER });
    await expect(cardButton(page, 'c1')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Move Write brief to…' })).toHaveCount(0);
  });

  test('a closed sprint is read-only for a Scheduler too (#1141)', async ({ page }) => {
    const store = await openBoard(
      page,
      [PHASE, card(1, 'Write brief', 'NOT_STARTED', { sprint: SPRINT_ID })],
      { sprintState: 'COMPLETED', query: `?sprint=${SPRINT_ID}` },
    );
    await expect(page.getByText(/Closed sprint — read only/)).toBeVisible();
    await expectCannotPickUp(page, 'c1');
    await expect(page.getByRole('button', { name: 'Add card' })).toHaveCount(0);
    await keyboardMove(page, 'c1', 'ArrowRight');
    expect(store.patches).toHaveLength(0);
  });
});

test.describe('shell v2 Board: card moves', () => {
  test('a refused move leaves the card in its column and says so (#1518)', async ({ page }) => {
    await openBoard(page, [PHASE, card(1, 'Write brief', 'NOT_STARTED')]);
    let attempts = 0;
    await page.route('**/api/v1/tasks/c1/', (r) => {
      if (r.request().method() !== 'PATCH') return r.fallback();
      attempts += 1;
      return r.fulfill(json({ detail: 'boom' }, 500));
    });
    const column = await cardButton(page, 'c1').getAttribute('data-col');
    await keyboardMove(page, 'c1', 'ArrowRight');
    await expect.poll(() => attempts).toBeGreaterThan(0);
    await expect(page.getByText("Couldn't move the card — try again.")).toBeVisible();
    await expect(cardButton(page, 'c1')).toHaveAttribute('data-col', column ?? '');
  });

  test('moving a card back to the backlog writes status BACKLOG', async ({ page }) => {
    const store = await openBoard(page, [PHASE, card(1, 'Write brief', 'NOT_STARTED')]);
    await keyboardMove(page, 'c1', 'ArrowLeft');
    await expect.poll(() => store.patches.at(-1)).toMatchObject({ status: 'BACKLOG' });
    await expect(page.getByRole('button', { name: /^Backlog, 1 item/ })).toBeVisible();
  });

  test('pulling a backlog idea onto a sprint board puts it in the sprint (#2170)', async ({
    page,
  }) => {
    const idea = card(5, 'Loose idea', 'BACKLOG');
    await openBoard(
      page,
      [PHASE, card(1, 'Write brief', 'NOT_STARTED', { sprint: SPRINT_ID }), idea],
      { sprintState: 'ACTIVE', query: `?sprint=${SPRINT_ID}` },
    );
    let sent: unknown;
    await page.route('**/api/v1/tasks/c5/', (r) => {
      if (r.request().method() !== 'PATCH') return r.fallback();
      sent = r.request().postDataJSON();
      return r.fulfill(
        json({ id: 'c5', name: 'Loose idea', status: 'NOT_STARTED', sprint: SPRINT_ID }),
      );
    });
    await page.getByRole('button', { name: /^Backlog, 1 item/ }).click();
    await keyboardMove(page, 'c5', 'ArrowRight');
    // `sprint` is the field the server writes (PatchedTaskRequest). It drops a key it
    // does not know, so any other spelling leaves the card outside the sprint.
    await expect.poll(() => sent).toMatchObject({ status: 'NOT_STARTED', sprint: SPRINT_ID });
  });
});

test.describe('shell v2 Board: reads', () => {
  test('Tech debt only narrows the cards (#1076)', async ({ page }) => {
    await openBoard(page, [
      PHASE,
      card(1, 'Write brief', 'NOT_STARTED'),
      card(2, 'Replace the old queue', 'NOT_STARTED', { type: 'tech_debt' }),
    ]);
    await expect(cardButton(page, 'c1')).toBeVisible();
    await page.getByRole('button', { name: 'Filter', exact: true }).click();
    await page.getByRole('checkbox', { name: 'Tech debt only' }).check();
    await expect(cardButton(page, 'c2')).toBeVisible();
    await expect(cardButton(page, 'c1')).toHaveCount(0);
  });

  test('a failed load offers a retry, never an empty board', async ({ page }) => {
    await mockProject(page, [], ROLE_SCHEDULER);
    await page.route('**/api/v1/tasks/**', (r) => r.fulfill(json({ detail: 'boom' }, 500)));
    await page.goto(`${BASE}/board`);
    await expect(page.getByText('The board could not be loaded.')).toBeVisible({
      timeout: 30_000,
    });
    await expect(page.getByRole('button', { name: /retry|try again/i })).toBeVisible();
    await expect(page.getByTestId('board2-lane')).toHaveCount(0);
  });

  test('the phone Board controls are 44px targets (#4966)', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openBoard(page, [PHASE, card(1, 'Write brief', 'NOT_STARTED', { can_delete: true })]);
    const controls = {
      filter: page.getByRole('button', { name: /^Filter/ }),
      options: page.getByRole('button', { name: /board options/i }),
      lane: page.getByRole('tabpanel').getByRole('button', { name: /^.?\s*Discovery/ }),
      cardMenu: page.getByRole('button', { name: 'Actions for Write brief' }),
      move: page.getByRole('button', { name: 'Move Write brief to…' }),
    };
    for (const [name, control] of Object.entries(controls)) {
      await expect(control, name).toBeVisible();
      // The hit area, pads included, which is what a thumb meets (rule 5).
      const target = await measure(control);
      expect(target.height, `${name} height`).toBeGreaterThanOrEqual(44);
      expect(target.width, `${name} width`).toBeGreaterThanOrEqual(44);
    }
  });
});

const MC_RESULT = {
  project_id: PID,
  runs: 500,
  p50: '2026-11-15',
  p80: '2026-12-10',
  p95: '2026-12-28',
  histogram_buckets: [{ date: '2026-11-02', count: 90 }],
  confidence_curve: [{ date: '2026-11-15', pct: 50 }],
  forecast_staleness: 'project_changed',
  plan_version: 1,
  plan_version_current: 2,
  last_run_at: '2026-05-12T10:00:00Z',
  cpm_finish: '2026-11-30',
  delta_vs_cpm: { p50: -15, p80: 10, p95: 28 },
};

test.describe('shell v2 Forecast: who may run it (#2492, #5181)', () => {
  async function openForecast(page: Page, selfRole: number, hasRun: boolean) {
    await mockProject(page, [card(1, 'Write brief', 'NOT_STARTED')], selfRole);
    await page.route(`**/api/v1/projects/${PID}/monte-carlo/history/`, (r) =>
      r.fulfill(json({ results: [], cap: 100 })),
    );
    await page.route(`**/api/v1/projects/${PID}/monte-carlo/latest/`, (r) =>
      r.fulfill(hasRun ? json(MC_RESULT) : json({ detail: 'No simulation has been run.' }, 404)),
    );
    await page.goto(`${BASE}/forecast`);
    return page.getByRole('main');
  }

  test('a Scheduler can rerun a stale forecast', async ({ page }) => {
    const main = await openForecast(page, ROLE_SCHEDULER, true);
    await expect(main.getByText('P80', { exact: true }).first()).toBeVisible();
    await expect(main.getByRole('button', { name: 'Run forecast' })).toBeVisible();
  });

  test('a Viewer reads a stale forecast and is offered no run', async ({ page }) => {
    const main = await openForecast(page, ROLE_VIEWER, true);
    await expect(main.getByText('P80', { exact: true }).first()).toBeVisible();
    await expect(main.getByRole('button', { name: 'Run forecast' })).toHaveCount(0);
  });

  test('a Viewer with no forecast is told who can run one', async ({ page }) => {
    const main = await openForecast(page, ROLE_VIEWER, false);
    await expect(main.getByText(/Only Schedulers and above/)).toBeVisible();
    await expect(main.getByRole('button', { name: 'Run forecast' })).toHaveCount(0);
  });
});

test.describe('shell v2 Overview: reporting health (#1606)', () => {
  async function openDialog(page: Page, patchStatus: number) {
    await mockProject(page, [], 300);
    const patches: unknown[] = [];
    await page.route(`**/api/v1/projects/${PID}/overview/`, (r) =>
      r.fulfill(
        json({
          schedule_health: 'on_track',
          tasks_late_count: 0,
          critical_task_count: 0,
          total_tasks: 1,
          complete_tasks: 0,
          next_milestone: null,
          start_date: '2026-04-01',
        }),
      ),
    );
    await page.route(`**/api/v1/projects/${PID}/`, (r) => {
      if (r.request().method() === 'PATCH') {
        patches.push(r.request().postDataJSON());
        return r.fulfill(
          patchStatus === 200
            ? json({ ...PROJECT, health: 'AT_RISK' })
            : json({ health: ['You need at least Project Manager role.'] }, patchStatus),
        );
      }
      return r.fulfill(json({ ...PROJECT, health: 'AUTO' }));
    });
    await page.goto(`${BASE}/overview`);
    await page.getByRole('button', { name: 'Update status' }).click();
    const dialog = page.getByRole('dialog', { name: /update project status/i });
    await dialog.getByRole('button', { name: 'At risk' }).click();
    await dialog.getByRole('button', { name: /save status/i }).click();
    return { dialog, patches };
  }

  test('a saved report sends the health and closes the dialog', async ({ page }) => {
    const { dialog, patches } = await openDialog(page, 200);
    await expect.poll(() => patches.at(-1)).toMatchObject({ health: 'AT_RISK' });
    await expect(dialog).toBeHidden();
  });

  test('a refused report keeps the dialog open with the reason', async ({ page }) => {
    const { dialog } = await openDialog(page, 400);
    await expect(dialog.getByRole('alert')).toContainText(/Project Manager role/);
    await expect(dialog).toBeVisible();
  });
});
