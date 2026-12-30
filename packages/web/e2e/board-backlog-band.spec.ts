/**
 * E2E for the Board BACKLOG rail (epic #361 child A, ADR-0057, Claude Design).
 *
 * Drag-and-drop with dnd-kit is notoriously brittle in Playwright (pointer
 * events go to the canvas surrounded by sortable contexts), so this spec
 * focuses on the structural / configurational claims:
 *   - BACKLOG cards render in the left rail, not in a phase column
 *   - Header eyebrow + count reflect the data (no stalled treatment — see #381)
 *   - Collapse toggle hides the body and reveals the 44px vertical strip
 *   - Empty state copy renders with no backlog cards
 *
 * The drag rules (TO DO → confirm, IN_PROGRESS+ blocked) are exercised by
 * the BoardView and BacklogDemoteConfirmDialog unit tests; this E2E asserts
 * the surface those flows depend on.
 */
import { test, expect } from './fixtures/coverage';
import { setupAuth, setupApiMocks, setupCatchAll } from './fixtures';
import { setupTaskStore } from './fixtures/task-store';
import { pinShellV1 } from './fixtures/shell-pin';

// The v1 Backlog rail. v2's Backlog pane: board-v2.spec.ts and
// shell-v2-pin-coverage.spec.ts.
test.beforeEach(async ({ page }) => {
  await pinShellV1(page);
});

const FIXTURE_PROJECT_ID = 'e2e-band-00000000-0000-0000-0000-000000000361';
const BASE_URL = `/projects/${FIXTURE_PROJECT_ID}`;

const FIXTURE_PROJECTS = [
  {
    id: FIXTURE_PROJECT_ID,
    name: 'Backlog Rail Test Project',
    description: '',
    start_date: '2026-04-01',
    calendar: 'default',
  },
];

function commonTaskShape() {
  return {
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
}

const SUMMARY_TASK = {
  id: 'phase-1', wbs_path: '1', name: 'Discovery',
  early_start: '2026-04-05', early_finish: '2026-04-30',
  duration: 25, percent_complete: 30, is_critical: false,
  is_milestone: false, is_summary: true, parent_id: null,
  status: 'IN_PROGRESS', total_float: null,
  predecessor_count: 0, is_blocked: false,
  linked_risks_count: 0, linked_risks_max_severity: null,
};

const COMMITTED_TASK = {
  id: 'committed-1', wbs_path: '1.1', name: 'Stakeholder interviews',
  parent_id: 'phase-1', status: 'IN_PROGRESS',
  ...commonTaskShape(),
};

const BACKLOG_TASK_A = {
  id: 'backlog-a', wbs_path: '1.2', name: 'Tone-of-voice study',
  parent_id: 'phase-1', status: 'BACKLOG',
  ...commonTaskShape(),
  // Recent — not stalled.
  status_changed_at: new Date(Date.now() - 1 * 86_400_000).toISOString(),
};

const BACKLOG_TASK_B = {
  id: 'backlog-b', wbs_path: '1.3', name: 'Audit existing UX flows',
  parent_id: 'phase-1', status: 'BACKLOG',
  ...commonTaskShape(),
  // 7 days old — stalled (≥ 5d).
  status_changed_at: new Date(Date.now() - 7 * 86_400_000).toISOString(),
};

/** Search is demoted below BACKLOG_SEARCH_MIN_IDEAS (8) — pad the backlog past
 *  the threshold so the filter field renders (#1973). Padding names never match
 *  a search term under test. */
function padBacklog(n: number): object[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `backlog-pad-${i}`,
    wbs_path: `1.${10 + i}`,
    name: `Padding idea ${i}`,
    parent_id: 'phase-1',
    status: 'BACKLOG',
    ...commonTaskShape(),
    status_changed_at: new Date(Date.now() - 1 * 86_400_000).toISOString(),
  }));
}

async function setup(page: import('@playwright/test').Page, tasks: object[]) {
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, {
    projects: FIXTURE_PROJECTS,
    projectId: FIXTURE_PROJECT_ID,
    tasks,
    statusSummary: { task_count: tasks.length },
  });
  await page.route('**/api/v1/tasks/**', (route) => {
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ count: tasks.length, next: null, previous: null, results: tasks }),
    });
  });
}

test.describe('Board BACKLOG rail (ADR-0057, epic #361 child A)', () => {
  test.beforeEach(() => {
    // Each test starts with the rail expanded. Playwright runs in a fresh
    // browser context per test so localStorage is empty by default; this is
    // a defensive guard for parallel runs reusing the preview server.
  });

  test('renders BACKLOG cards inside the left rail, not a phase column', async ({ page }) => {
    await setup(page, [SUMMARY_TASK, COMMITTED_TASK, BACKLOG_TASK_A, BACKLOG_TASK_B]);
    await page.goto(`${BASE_URL}/board`);

    const rail = page.getByTestId('backlog-band');
    await expect(rail).toBeVisible({ timeout: 10_000 });
    await expect(rail.getByText('Inbox · backlog')).toBeVisible();
    await expect(rail.getByText('Tone-of-voice study')).toBeVisible();
    await expect(rail.getByText('Audit existing UX flows')).toBeVisible();
    // Plural copy on the rail header — the aside carries the accessible name
    // from the count heading via aria-labelledby.
    await expect(
      page.getByRole('complementary', { name: /2 ideas in the inbox/i }),
    ).toBeVisible();
  });

  test('uses singular copy for one backlog idea', async ({ page }) => {
    await setup(page, [SUMMARY_TASK, COMMITTED_TASK, BACKLOG_TASK_A]);
    await page.goto(`${BASE_URL}/board`);

    await expect(
      page.getByRole('complementary', { name: /1 idea in the inbox/i }),
    ).toBeVisible({ timeout: 10_000 });
  });

  test('renders the empty-state hint when no backlog cards exist', async ({ page }) => {
    await setup(page, [SUMMARY_TASK, COMMITTED_TASK]);
    await page.goto(`${BASE_URL}/board`);

    const rail = page.getByTestId('backlog-band');
    await expect(rail).toBeVisible({ timeout: 10_000 });
    await expect(rail.getByText(/No backlog yet/)).toBeVisible();
  });

  test('does not surface a stalled signal even when an idea has been sitting for days', async ({ page }) => {
    // Stalled is a commitment-progression concept — it does not apply to
    // BACKLOG ideas. An old idea in the inbox isn't a problem; that's
    // literally what the inbox is for. Guards against the badge accidentally
    // re-leaking onto rail cards (#381 follow-up).
    await setup(page, [SUMMARY_TASK, COMMITTED_TASK, BACKLOG_TASK_A, BACKLOG_TASK_B]);
    await page.goto(`${BASE_URL}/board`);

    const rail = page.getByTestId('backlog-band');
    await expect(rail.getByText(/Inbox · backlog/i)).toBeVisible({ timeout: 10_000 });
    await expect(rail.locator('[aria-label*="stalled" i]')).toHaveCount(0);
    await expect(rail.getByText(/stalled/i)).toHaveCount(0);
  });

  test('empty backlog-only root lane defaults task creation to BACKLOG (issue #387)', async ({ page }) => {
    // #387 — Option C from the VoC panel. On a phase-less project the
    // project-node lane is intake scaffolding, so its "+" reads "Add to backlog"
    // and creation defaults to BACKLOG. Phase lanes are unaffected (covered by
    // board.spec.ts).
    //
    // The "+" opens a one-field compose rather than a form since #2952 — but the
    // BACKLOG default is exactly what that change had to preserve, so this test
    // still exists and still asserts it. It asserts the POST, not a select's
    // value: the status is no longer something the user can see and override, so
    // the only honest question is what the write actually carries.
    const PHASE_LESS_BACKLOG = {
      id: 'idea-387',
      wbs_path: '1',
      name: 'Refine landing copy',
      parent_id: null,
      status: 'BACKLOG',
      ...commonTaskShape(),
      status_changed_at: new Date().toISOString(),
    };
    await setup(page, [PHASE_LESS_BACKLOG]);
    await page.goto(`${BASE_URL}/board`);

    const addBtn = page.getByRole('button', { name: 'Add to backlog' });
    await expect(addBtn).toBeVisible({ timeout: 10_000 });
    await addBtn.click();

    const field = page.getByTestId('lane-compose-field');
    await expect(field).toBeVisible();
    await expect(field.getByRole('textbox', { name: /lands in BACKLOG/i })).toBeVisible();

    await field.getByRole('textbox').fill('Refine the hero image');
    const [request] = await Promise.all([
      page.waitForRequest((r) => r.url().includes('/api/v1/tasks/') && r.method() === 'POST'),
      field.getByRole('textbox').press('Enter'),
    ]);
    const body = request.postDataJSON();
    expect(body).toMatchObject({ name: 'Refine the hero image', status: 'BACKLOG' });
    // Root level is expressed by ABSENCE — `useCreateTask` omits a null `parent_id`
    // rather than sending it, so asserting `parent_id: null` would fail against a
    // body that is behaving correctly.
    expect(body.parent_id ?? null).toBeNull();
  });

  test('phase-less project still renders the project-node lane as a drop target (issue #386)', async ({ page }) => {
    // Fixture: ONE backlog card, NO summary tasks, NO committed cards.
    // Without #386 the grid renders the empty-state copy and the rail's
    // promote affordance ("File under…", and the drag it names, #2952) has no
    // target; with the fix the project-node lane appears with the four status
    // columns.
    const PHASE_LESS_BACKLOG = {
      id: 'idea-phaseless',
      wbs_path: '1',
      name: 'Polish onboarding copy',
      parent_id: null,
      status: 'BACKLOG',
      ...commonTaskShape(),
      status_changed_at: new Date().toISOString(),
    };
    await setup(page, [PHASE_LESS_BACKLOG]);
    await page.goto(`${BASE_URL}/board`);

    // Rail still shows the idea so it can be dragged.
    const rail = page.getByTestId('backlog-band');
    await expect(rail.getByText('Polish onboarding copy')).toBeVisible({ timeout: 10_000 });

    // Empty-state copy must NOT render — the synthetic lane keeps the grid alive.
    // (#1934: the board's zero-task state is now the warm shared EmptyState.)
    await expect(page.getByText(/No tasks yet on this board/)).toHaveCount(0);

    // The project-node lane appears with the four status columns to drop onto.
    // It carries the project's own name now, not a synthetic label (#2947), so
    // scope to the swimlane role — the name also appears in the board header.
    await expect(
      page.getByRole('group', { name: 'Backlog Rail Test Project swimlane' }),
    ).toBeVisible();
    await expect(page.getByRole('heading', { name: /^To Do,/ })).toBeVisible();
    await expect(page.getByRole('heading', { name: /^In Progress,/ })).toBeVisible();
    await expect(page.getByRole('heading', { name: /^Review,/ })).toBeVisible();
    await expect(page.getByRole('heading', { name: /^Done,/ })).toBeVisible();
  });

  test('captures a backlog idea inline from the top field, clearing for the next (#1973)', async ({ page }) => {
    await setup(page, [SUMMARY_TASK, COMMITTED_TASK, BACKLOG_TASK_A]);
    await page.goto(`${BASE_URL}/board`);

    const rail = page.getByTestId('backlog-band');
    await expect(rail.getByText('Tone-of-voice study')).toBeVisible({ timeout: 10_000 });

    const capture = rail.getByRole('textbox', { name: /Capture a backlog idea/i });
    await expect(capture).toBeVisible();
    await capture.fill('Spike the new onboarding');
    await capture.press('Enter');
    // The field clears for the next idea (rapid intake).
    await expect(capture).toHaveValue('');
  });

  test('hides the search field below the threshold, capture field stays (#1973)', async ({ page }) => {
    await setup(page, [SUMMARY_TASK, COMMITTED_TASK, BACKLOG_TASK_A, BACKLOG_TASK_B]);
    await page.goto(`${BASE_URL}/board`);

    const rail = page.getByTestId('backlog-band');
    await expect(rail.getByText('Tone-of-voice study')).toBeVisible({ timeout: 10_000 });
    // 2 ideas → below threshold → no filter field, but the capture field is present.
    await expect(rail.getByRole('textbox', { name: /Filter backlog ideas/i })).toHaveCount(0);
    await expect(rail.getByRole('textbox', { name: /Capture a backlog idea/i })).toBeVisible();
  });

  test('filters the rail to matching cards as the user types, then clears (issue 1609)', async ({ page }) => {
    await setup(page, [SUMMARY_TASK, COMMITTED_TASK, BACKLOG_TASK_A, BACKLOG_TASK_B, ...padBacklog(6)]);
    await page.goto(`${BASE_URL}/board`);

    const rail = page.getByTestId('backlog-band');
    await expect(rail.getByText('Tone-of-voice study')).toBeVisible({ timeout: 10_000 });
    await expect(rail.getByText('Audit existing UX flows')).toBeVisible();

    const search = rail.getByRole('textbox', { name: /Filter backlog ideas/i });
    await search.fill('tone');

    await expect(rail.getByText('Tone-of-voice study')).toBeVisible();
    await expect(rail.getByText('Audit existing UX flows')).toHaveCount(0);

    // Clearing restores the full list.
    await rail.getByRole('button', { name: /Clear backlog search/i }).click();
    await expect(rail.getByText('Tone-of-voice study')).toBeVisible();
    await expect(rail.getByText('Audit existing UX flows')).toBeVisible();
  });

  test('shows a distinct no-match empty state when the query matches nothing (issue 1609)', async ({ page }) => {
    await setup(page, [SUMMARY_TASK, COMMITTED_TASK, BACKLOG_TASK_A, ...padBacklog(7)]);
    await page.goto(`${BASE_URL}/board`);

    const rail = page.getByTestId('backlog-band');
    await expect(rail.getByText('Tone-of-voice study')).toBeVisible({ timeout: 10_000 });

    await rail.getByRole('textbox', { name: /Filter backlog ideas/i }).fill('zzz-no-such-idea');

    await expect(rail.getByText(/No ideas match/i)).toBeVisible();
    // The base "No backlog yet" state must not appear while ideas exist.
    await expect(rail.getByText(/No backlog yet/i)).toHaveCount(0);
  });

  test('⌘K handoff opens the global command palette (issue 1609)', async ({ page }) => {
    await setup(page, [SUMMARY_TASK, COMMITTED_TASK, BACKLOG_TASK_A, ...padBacklog(7)]);
    await page.goto(`${BASE_URL}/board`);

    const rail = page.getByTestId('backlog-band');
    await expect(rail.getByText('Tone-of-voice study')).toBeVisible({ timeout: 10_000 });

    await rail.getByRole('button', { name: /Open command palette/i }).click();
    await expect(page.getByRole('dialog', { name: 'Command palette' })).toBeVisible();
  });

  test('collapses to a 44px vertical strip and re-expands via the toggle', async ({ page }) => {
    await setup(page, [SUMMARY_TASK, COMMITTED_TASK, BACKLOG_TASK_A]);
    await page.goto(`${BASE_URL}/board`);

    const rail = page.getByTestId('backlog-band');
    await expect(rail.getByText('Tone-of-voice study')).toBeVisible({ timeout: 10_000 });

    await page.getByRole('button', { name: 'Collapse backlog rail' }).click();
    await expect(rail.getByText('Tone-of-voice study')).not.toBeVisible();

    await page.getByRole('button', { name: /Expand inbox rail/i }).click();
    await expect(rail.getByText('Tone-of-voice study')).toBeVisible();
  });
});

/**
 * "File under…" (#2952) — the rail's keyboard and touch promotion path.
 *
 * The rail's only promotion affordance used to be a drag, described by a static
 * hint. A drag is unavailable to a keyboard user and awkward on a phone, on the
 * one surface whose entire job is getting an item out of the inbox.
 *
 * These assert the OUTCOME — the row lands in the container and reads back as
 * To Do — not that a menu item was clicked. `setupTaskStore` is what makes the
 * post-write DOM assertion stable: the default list mock is stateless and the
 * app's own `onSuccess` invalidate re-serves the pre-write rows.
 */
test.describe('Backlog rail — File under… (#2952)', () => {
  test('files an idea under a phase and lands it in To Do', async ({ page }) => {
    // A root-level idea, so filing it is a real phase move and not just a status change.
    const rootIdea = { ...BACKLOG_TASK_A, wbs_path: '2', parent_id: null };
    const tasks = [SUMMARY_TASK, COMMITTED_TASK, rootIdea];
    await setup(page, tasks);
    const store = await setupTaskStore(page, { tasks });
    const reparents: unknown[] = [];
    // The server ignores `parent_id` on a task PATCH; a phase move is this action.
    await page.route('**/api/v1/projects/*/tasks/*/reparent/', async (route) => {
      reparents.push(route.request().postDataJSON());
      store.updateRow(rootIdea.id, (row) => ({ ...row, parent_id: 'phase-1' }));
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ updated: [], warning: null }),
      });
    });

    await page.goto(`${BASE_URL}/board`);
    const rail = page.getByTestId('backlog-band');
    await expect(rail.getByText('Tone-of-voice study')).toBeVisible({ timeout: 10_000 });

    await page.getByRole('button', { name: 'Actions for Tone-of-voice study' }).click();
    await page.getByRole('menuitem', { name: 'File under…' }).click();
    await page.getByRole('menuitem', { name: 'Discovery' }).click();

    // Same move the rail→phase drag performs, through the same mutation.
    await expect.poll(() => store.patches.length, { timeout: 10_000 }).toBeGreaterThan(0);
    expect(store.patches[0]).toMatchObject({ status: 'NOT_STARTED' });
    expect(store.patches[0]).not.toHaveProperty('parent_id');
    expect(reparents).toEqual([expect.objectContaining({ new_parent_id: 'phase-1' })]);

    // And the outcome the user sees: the idea has left the inbox.
    await expect(rail.getByText('Tone-of-voice study')).toHaveCount(0);
  });

  test('the hint names the action, not only the drag', async ({ page }) => {
    await setup(page, [SUMMARY_TASK, BACKLOG_TASK_A]);
    await page.goto(`${BASE_URL}/board`);
    const rail = page.getByTestId('backlog-band');
    await expect(rail.getByText(/File under…/)).toBeVisible({ timeout: 10_000 });
    await expect(rail.getByText(/Dragging it right onto a phase does the same/)).toBeVisible();
  });

  test('a Viewer gets no ··· and no capture field — absence, not disabled', async ({ page }) => {
    const tasks = [SUMMARY_TASK, BACKLOG_TASK_A];
    await setup(page, tasks);
    await page.route(`**/api/v1/projects/${FIXTURE_PROJECT_ID}/members/**`, (route) => {
      const url = new URL(route.request().url());
      if (route.request().method() === 'GET' && url.searchParams.get('self') === 'true') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify([{ id: 'mem-viewer', role: 1, role_label: 'Viewer' }]),
        });
      }
      return route.continue();
    });

    await page.goto(`${BASE_URL}/board`);
    const rail = page.getByTestId('backlog-band');
    await expect(rail.getByText('Tone-of-voice study')).toBeVisible({ timeout: 10_000 });

    // Both actions in that menu write, so the trigger itself is gone rather
    // than opening onto a menu the server would refuse every item of.
    await expect(page.getByRole('button', { name: 'Actions for Tone-of-voice study' })).toHaveCount(
      0,
    );
    await expect(rail.getByRole('textbox', { name: /Capture a backlog idea/i })).toHaveCount(0);
    // And no sentence describing a promotion path they do not have.
    await expect(rail.getByText(/File under…/)).toHaveCount(0);
    await expect(rail.getByText(/Drag right onto a phase/)).toHaveCount(0);
  });
});
