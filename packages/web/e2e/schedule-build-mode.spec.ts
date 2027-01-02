/**
 * Schedule build-mode v1 (#338 #339 #341 #342), on by default on desktop
 * since #2682 (ADR-0054's removal criteria were met and the flag deleted).
 *
 * Covers the user-visible acceptance criteria:
 * - The always-on toolbar pill and the cheatsheet on `?`
 * - Hint strip is contextual (#1250): hidden when idle (NoSelection), revealed
 *   once a row is focused so the Forecast bar owns the idle bottom band
 * - Right-click on a row opens the context menu with the expected items
 *
 * Deeper structural / mutation flows (Tab → indent server call, EditableCell
 * commit/rollback semantics, focus reducer state machine) are exercised at
 * the vitest layer where they can be asserted without canvas/network coupling.
 */
import { test, expect } from './fixtures/coverage';
import {
  setupAuth,
  setupApiMocks,
  setupCatchAll,
  useFullToolbar,
  readFields,
} from './fixtures';
import { deleteReceipt, setupTaskStore } from './fixtures/task-store';
import { setupScheduleColumns } from './fixtures/shell2';
import { expectScheduleMode, openScheduleCheatsheet } from './fixtures/schedule-mode';
import { flushPage } from './fixtures/settle';

const FIXTURE_PROJECT_ID = 'e2e-build-00000000-0000-0000-0000-000000000349';
const BASE_URL = `/projects/${FIXTURE_PROJECT_ID}/schedule`;

const FIXTURE_PROJECTS = [
  {
    id: FIXTURE_PROJECT_ID,
    name: 'Build Mode Project',
    description: '',
    start_date: '2026-04-01',
    calendar: 'default',
  },
];

const FIXTURE_TASKS = [
  {
    id: 'bm1',
    wbs_path: '1',
    name: 'Foundation',
    early_start: '2026-04-05',
    early_finish: '2026-04-09',
    planned_start: '2026-04-05',
    duration: 5,
    percent_complete: 0,
    is_critical: false,
    is_milestone: false,
    is_summary: false,
    parent_id: null,
    status: 'NOT_STARTED',
    total_float: null,
    predecessor_count: 0,
    is_blocked: false,
    linked_risks_count: 0,
    linked_risks_max_severity: null,
  },
  {
    id: 'bm2',
    wbs_path: '2',
    name: 'Framing',
    early_start: '2026-04-12',
    early_finish: '2026-04-16',
    planned_start: '2026-04-12',
    duration: 5,
    percent_complete: 0,
    is_critical: false,
    is_milestone: false,
    is_summary: false,
    parent_id: null,
    status: 'NOT_STARTED',
    total_float: null,
    predecessor_count: 0,
    is_blocked: false,
    linked_risks_count: 0,
    linked_risks_max_severity: null,
  },
];

test.describe('Schedule build-mode — default on desktop (#2682)', () => {
  test.beforeEach(async ({ page }) => {
    // The pill is a toolbar control, so since #3076 its presence is a function
    // of width: at Playwright's 1280 default the fit ladder has collapsed
    // `Read / Author` into a single chip and there is no pill to click. This
    // spec is about build mode and the cheatsheet, not about the ladder — what
    // the bar does as it narrows belongs to schedule-toolbar-fit.spec.ts.
    await useFullToolbar(page);
    await setupAuth(page);
    await setupScheduleColumns(page, ['dur', 'start', 'finish', 'progress']);
    await setupCatchAll(page);
    await setupApiMocks(page, {
      projects: FIXTURE_PROJECTS,
      projectId: FIXTURE_PROJECT_ID,
      tasks: FIXTURE_TASKS,
    });
  });

  test('the Schedule opens in Author and ? opens the cheatsheet', async ({ page }) => {
    // #3263 retired `BuildModePill` into `ScheduleModeChip`. The pill's only
    // act was opening this dialog, so the chip's `Keyboard shortcuts…` item is
    // the same affordance under a different roof — still always in the bar,
    // still never behind the `···` overflow.
    await page.goto(BASE_URL);
    await expectScheduleMode(page, 'author');
    await openScheduleCheatsheet(page);
    // Esc dismisses.
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog', { name: 'Schedule shortcuts' })).toHaveCount(0);
  });

  test('hint strip is hidden when idle and reveals contextual hints once a row is focused (#1250)', async ({
    page,
  }) => {
    await page.goto(BASE_URL);
    // Gate on the page having rendered before asserting the strip's absence.
    await expect(page.getByText('Foundation')).toBeVisible();
    const strip = page.getByTestId('build-mode-hint-strip');
    // Idle (NoSelection): no strip — the Forecast bar owns the bottom band.
    await expect(strip).toHaveCount(0);
    // Focusing a row reveals the strip in RowFocused with its contextual hints.
    await page.getByText('Foundation').click();
    await expect(strip).toBeVisible();
    await expect(strip).toHaveAttribute('data-mode', 'RowFocused');
    await expect(strip).toContainText('Indent');
  });

  test('? opens cheatsheet from anywhere outside an input', async ({ page }) => {
    await page.goto(BASE_URL);
    await expect(page.getByText('Foundation')).toBeVisible();
    await page.keyboard.press('Shift+?');
    await expect(page.getByRole('dialog', { name: 'Schedule shortcuts' })).toBeVisible();
    // ? toggles closed too.
    await page.keyboard.press('Shift+?');
    await expect(page.getByRole('dialog', { name: 'Schedule shortcuts' })).toHaveCount(0);
  });

  test('cheatsheet renders every section (Quick actions + Dependencies added in #475+#477)', async ({
    page,
  }) => {
    await page.goto(BASE_URL);
    await openScheduleCheatsheet(page);
    const dialog = page.getByRole('dialog', { name: 'Schedule shortcuts' });
    // Scoped to the `<dt>` section headings, not bare text (#3053). An unscoped
    // `getByText('Dependencies')` also matches any ENTRY label containing the
    // word — which the Dependencies section itself now has ("Open the task, then
    // its Dependencies section") — so the assertion strict-mode-violates the
    // moment the sheet documents the thing it is a heading for. Headings are the
    // subject here; say so in the locator.
    const heading = (name: string) => dialog.locator('dt').filter({ hasText: name });
    await expect(heading('Selecting rows')).toBeVisible();
    await expect(heading('Editing cells')).toBeVisible();
    await expect(heading('Structuring (the WBS tree)')).toBeVisible();
    await expect(heading('Quick actions')).toBeVisible();
    await expect(heading('Dependencies')).toBeVisible();
    await expect(heading('Help')).toBeVisible();
  });

  test('row menu moves real focus into the items and closes on Tab (#1621)', async ({ page }) => {
    await page.goto(BASE_URL);
    await page.getByText('Foundation').click({ button: 'right' });
    const menu = page.getByRole('menu', { name: 'Row actions' });
    await expect(menu).toBeVisible();
    // DOM focus (not a background highlight) is what a screen reader announces.
    await expect(menu.getByRole('menuitem').first()).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(menu.getByRole('menuitem').nth(1)).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(menu).toBeHidden();
  });

  test('right-click on a row opens the row menu with expected items', async ({ page }) => {
    await page.goto(BASE_URL);
    const row = page.getByText('Foundation');
    await row.click({ button: 'right' });
    const menu = page.getByRole('menu', { name: 'Row actions' });
    await expect(menu).toBeVisible();
    await expect(menu.getByRole('menuitem', { name: /Edit/ })).toBeVisible();
    // Items added in #477 — Mark complete, Add dependency (one item since
    // #3113: direction is a field in the dialog), Duplicate.
    await expect(menu.getByRole('menuitem', { name: /Mark complete/ })).toBeVisible();
    await expect(menu.getByRole('menuitem', { name: /Indent/ })).toBeVisible();
    await expect(menu.getByRole('menuitem', { name: /Outdent/ })).toBeVisible();
    // Added in #2954 — the drag's twin: ⌥→/⌥← only step one level, drag can
    // move a row under any phase, so the menu carries the same reach.
    await expect(menu.getByRole('menuitem', { name: /Move to/ })).toBeVisible();
    await expect(menu.getByRole('menuitem', { name: /Add dependency/ })).toBeVisible();
    await expect(menu.getByRole('menuitem', { name: /Duplicate/ })).toBeVisible();
    // Added in #2736 — the discoverable twin of ⌘⇧M.
    await expect(menu.getByRole('menuitem', { name: /Classification/ })).toBeVisible();
    await expect(menu.getByRole('menuitem', { name: /Delete/ })).toBeVisible();
    // Esc dismisses.
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
  });
});

// ───────────────────────────────────────────────────────────────────────────
// #806 — deleting a row must not block right-click on subsequent rows.
//
// Reported as "deleting a phase on the critical path grays out the row and
// right-click stops working until manual refresh". Root cause was a race
// between cache invalidation (which unmounts the deleted row) and the
// BuildModeRowMenu portal that lived on its parent — the portal's global
// Escape/click-outside listeners outlived the row and blocked new menu opens.
// ───────────────────────────────────────────────────────────────────────────
test.describe('Schedule build-mode — delete does not block subsequent right-clicks (#806)', () => {
  // Module-scope mutable list so the post-delete handler can splice it out
  // before the catch-all GET refetch reads it back — mirrors the live
  // invalidation path that unmounts the deleted row.
  let currentTasks: typeof FIXTURE_TASKS;

  test.beforeEach(async ({ page }) => {
    await setupAuth(page);
    await setupScheduleColumns(page, ['dur', 'start', 'finish', 'progress']);
    await setupCatchAll(page);
    currentTasks = [...FIXTURE_TASKS];
    await setupApiMocks(page, {
      projects: FIXTURE_PROJECTS,
      projectId: FIXTURE_PROJECT_ID,
      tasks: currentTasks,
    });
    // Register AFTER setupApiMocks: Playwright matches routes in LIFO order,
    // so this DELETE-specific handler wins over the catch-all `tasks/**` GET
    // registered inside setupApiMocks. The GET catch-all reads the same
    // `currentTasks` array by reference, so the post-splice refetch returns
    // the truncated list and the deleted row unmounts as it does in prod.
    await page.route('**/api/v1/tasks/bm1/', (route) => {
      if (route.request().method() === 'DELETE') {
        const idx = currentTasks.findIndex((t) => t.id === 'bm1');
        if (idx >= 0) currentTasks.splice(idx, 1);
        return route.fulfill({ json: deleteReceipt([FIXTURE_TASKS[0]]) });
      }
      return route.continue();
    });
  });

  test('after deleting one row, right-click on a sibling row still opens its menu', async ({
    page,
  }) => {
    await page.goto(BASE_URL);
    const firstRow = page.getByText('Foundation');
    await expect(firstRow).toBeVisible();

    // Open the menu on Foundation, then activate Delete.
    await firstRow.click({ button: 'right' });
    const firstMenu = page.getByRole('menu', { name: 'Row actions' });
    await expect(firstMenu).toBeVisible();
    await firstMenu.getByRole('menuitem', { name: /Delete/ }).click();

    // The deleted row eventually drops out of the list (cache invalidates,
    // refetch returns the truncated set). Scope to the grid row, not any text:
    // the #1762 delete-undo toast also names the task ("Deleted “Foundation”").
    await expect(page.getByRole('row').filter({ hasText: 'Foundation' })).toHaveCount(0);

    // The bug: right-click on the surviving sibling did nothing until a full
    // page refresh. With the fix the menu opens normally.
    const secondRow = page.getByText('Framing');
    await secondRow.click({ button: 'right' });
    await expect(page.getByRole('menu', { name: 'Row actions' })).toBeVisible();
  });
});

// ───────────────────────────────────────────────────────────────────────────
// #1666 — Enter = new sibling row (the previously broken insertBelow/Enter
// binding). Enter on a focused row creates a sibling under the SAME parent
// (not the WBS root) and drops the cursor into its Name cell; Enter in the
// Name cell commits and continues (a fresh sibling below); Enter on a blank
// new row is a no-op (double-Enter guard); Escape reverts without deleting.
// ───────────────────────────────────────────────────────────────────────────
test.describe('Schedule build-mode — Enter inserts a sibling row (#1666)', () => {
  // A nested fixture so "sibling under the same parent, not root" is
  // observable: focusing the child and pressing Enter must POST parent_id =
  // the summary, never null/root.
  const NESTED_TASKS = [
    {
      id: 'phase',
      wbs_path: '1',
      name: 'Design Phase',
      early_start: '2026-04-05',
      early_finish: '2026-04-20',
      planned_start: '2026-04-05',
      duration: 12,
      percent_complete: 0,
      is_critical: false,
      is_milestone: false,
      is_summary: true,
      parent_id: null,
      status: 'IN_PROGRESS',
      total_float: null,
      predecessor_count: 0,
      is_blocked: false,
      linked_risks_count: 0,
      linked_risks_max_severity: null,
    },
    {
      id: 'task-a',
      wbs_path: '1.1',
      name: 'Wireframes',
      early_start: '2026-04-05',
      early_finish: '2026-04-09',
      planned_start: '2026-04-05',
      duration: 5,
      percent_complete: 0,
      is_critical: false,
      is_milestone: false,
      is_summary: false,
      parent_id: 'phase',
      delivery_mode: 'scrum',
      status: 'NOT_STARTED',
      total_float: null,
      predecessor_count: 0,
      is_blocked: false,
      linked_risks_count: 0,
      linked_risks_max_severity: null,
    },
    {
      id: 'task-b',
      wbs_path: '1.2',
      name: 'Mockups',
      early_start: '2026-04-05',
      early_finish: '2026-04-09',
      planned_start: '2026-04-05',
      duration: 5,
      percent_complete: 0,
      is_critical: false,
      is_milestone: false,
      is_summary: false,
      parent_id: 'phase',
      status: 'NOT_STARTED',
      total_float: null,
      predecessor_count: 0,
      is_blocked: false,
      linked_risks_count: 0,
      linked_risks_max_severity: null,
    },
  ];

  let currentTasks: Array<Record<string, unknown>>;
  let postBodies: Array<{ parent_id?: string | null; name?: string; delivery_mode?: string }>;
  let reorderBodies: Array<{ parent_path?: string; ordered_ids?: string[] }>;
  let createdCount: number;
  let deleteCount: number;

  test.beforeEach(async ({ page }) => {
    await setupAuth(page);
    await setupScheduleColumns(page, ['dur', 'start', 'finish', 'progress']);
    await setupCatchAll(page);
    currentTasks = NESTED_TASKS.map((t) => ({ ...t }));
    postBodies = [];
    reorderBodies = [];
    createdCount = 0;
    deleteCount = 0;
    await setupApiMocks(page, {
      projects: FIXTURE_PROJECTS,
      projectId: FIXTURE_PROJECT_ID,
      tasks: currentTasks,
    });

    // Reorder endpoint — used by insertAbove (#2727) to move the newly
    // created row before the focused one (the create endpoint only appends).
    await page.route('**/api/v1/projects/**/tasks/reorder/', (route) => {
      reorderBodies.push(
        route.request().postDataJSON() as { parent_path?: string; ordered_ids?: string[] },
      );
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    });

    // Stateful tasks endpoint (registered AFTER setupApiMocks so it wins, LIFO).
    // GET returns the live list; POST appends a new task (mirroring the create
    // → invalidate → refetch cycle so the new row mounts); PATCH updates a name.
    await page.route('**/api/v1/tasks/**', (route) => {
      const req = route.request();
      const method = req.method();
      if (method === 'POST') {
        const body = req.postDataJSON() as {
          name?: string;
          duration?: number;
          parent_id?: string | null;
          delivery_mode?: string;
        };
        postBodies.push({
          parent_id: body.parent_id,
          name: body.name,
          delivery_mode: body.delivery_mode,
        });
        createdCount += 1;
        const id = `new-${createdCount}`;
        const parentId = body.parent_id ?? null;
        currentTasks.push({
          id,
          wbs_path: `1.${createdCount + 1}`,
          name: body.name ?? '',
          early_start: '2026-04-10',
          early_finish: '2026-04-10',
          planned_start: '2026-04-10',
          duration: body.duration ?? 1,
          percent_complete: 0,
          is_critical: false,
          is_milestone: false,
          is_summary: false,
          parent_id: parentId,
          status: 'NOT_STARTED',
          total_float: null,
          predecessor_count: 0,
          is_blocked: false,
          linked_risks_count: 0,
          linked_risks_max_severity: null,
        });
        return route.fulfill({
          status: 201,
          contentType: 'application/json',
          body: JSON.stringify({
            id,
            name: body.name ?? '',
            project: FIXTURE_PROJECT_ID,
            wbs_path: `1.${createdCount + 1}`,
            duration: body.duration ?? 1,
            status: 'NOT_STARTED',
            percent_complete: 0,
          }),
        });
      }
      if (method === 'PATCH') {
        const url = req.url();
        const idMatch = url.match(/tasks\/([^/]+)\//);
        const body = req.postDataJSON() as { name?: string };
        if (idMatch) {
          const t = currentTasks.find((x) => x.id === idMatch[1]);
          if (t && typeof body.name === 'string') t.name = body.name;
        }
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            id: idMatch?.[1],
            name: body.name ?? '',
            project: FIXTURE_PROJECT_ID,
            wbs_path: '1.1',
            duration: 5,
            status: 'NOT_STARTED',
            percent_complete: 0,
          }),
        });
      }
      if (method === 'DELETE') {
        deleteCount += 1;
        const deleteIdMatch = req.url().match(/tasks\/([^/]+)\//);
        const idx = currentTasks.findIndex((t) => t.id === deleteIdMatch?.[1]);
        if (idx >= 0) currentTasks.splice(idx, 1);
        return route.fulfill({ json: deleteReceipt([FIXTURE_TASKS[0]]) });
      }
      // GET
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          count: currentTasks.length,
          next: null,
          previous: null,
          results: currentTasks,
        }),
      });
    });
  });

  const nameInput = (page: import('@playwright/test').Page) =>
    page.locator('input[aria-label^="Rename item"]');

  test("Enter inherits the focused row's delivery mode (#2727)", async ({ page }) => {
    await page.goto(BASE_URL);
    const row = page.locator('[data-row-id="task-a"]');
    await expect(row).toBeVisible();
    await row.focus();
    await page.keyboard.press('Enter');

    await expect.poll(() => postBodies.length).toBe(1);
    // task-a is delivery_mode: 'scrum' — the new sibling must inherit it
    // rather than silently falling back to the server default (ADR-0776).
    expect(postBodies[0].delivery_mode).toBe('scrum');
  });

  test('Shift+Enter inserts a sibling above the focused row (#2727)', async ({ page }) => {
    await page.goto(BASE_URL);
    const row = page.locator('[data-row-id="task-b"]');
    await expect(row).toBeVisible();
    await row.focus();
    await page.keyboard.press('Shift+Enter');

    await expect.poll(() => postBodies.length).toBe(1);
    expect(postBodies[0].parent_id).toBe('phase');

    // The create endpoint only appends — insertAbove composes a reorder call
    // to move the new row immediately before task-b (its original siblings
    // were task-a, task-b; the new row must land between them).
    await expect.poll(() => reorderBodies.length).toBe(1);
    expect(reorderBodies[0].ordered_ids).toEqual(['task-a', 'new-1', 'task-b']);

    await expect(nameInput(page)).toBeVisible();
  });

  test('Enter on a focused canvas BAR inserts a row too (#2784)', async ({ page }) => {
    // Parity with the outline row above, and the one assertion jsdom cannot
    // fully stand in for: the row insert happens in the overlay's React handler
    // while `useKeyboardReschedule` listens on `document` and fires after it in
    // bubble order. In a real browser this must insert exactly one row and start
    // no reschedule.
    await page.goto(BASE_URL);
    const bar = page.getByRole('option', { name: /Wireframes/ }).first();
    await expect(bar).toBeVisible();
    await bar.focus();
    await page.keyboard.press('Enter');

    await expect.poll(() => postBodies.length).toBe(1);
    // The reschedule instruction strip (rule 51) must be absent — Enter created
    // a row, it did not start a keyboard move.
    await expect(page.getByText(/Esc cancel/i)).toHaveCount(0);
  });

  test('Alt+Enter on a focused canvas bar opens the drawer, not a row (#2784/#2979)', async ({
    page,
  }) => {
    await page.goto(BASE_URL);
    const bar = page.getByRole('option', { name: /Wireframes/ }).first();
    await expect(bar).toBeVisible();
    await bar.focus();
    await page.keyboard.press('Alt+Enter');

    await expect(page.getByRole('dialog')).toBeVisible();
    expect(postBodies).toHaveLength(0);
  });

  test('⌘+Enter inserts a child of the focused row (#2727)', async ({ page }) => {
    await page.goto(BASE_URL);
    const row = page.locator('[data-row-id="task-a"]');
    await expect(row).toBeVisible();
    await row.focus();
    await page.keyboard.press('Meta+Enter');

    await expect.poll(() => postBodies.length).toBe(1);
    // parent_id is task-a's OWN id — a level deeper, not a sibling.
    expect(postBodies[0].parent_id).toBe('task-a');
    await expect(nameInput(page)).toBeVisible();
  });

  test('Enter on a focused child row inserts a sibling under the same parent and opens its Name cell', async ({
    page,
  }) => {
    await page.goto(BASE_URL);
    const row = page.locator('[data-row-id="task-a"]');
    await expect(row).toBeVisible();

    await row.focus();
    await page.keyboard.press('Enter');

    // Sibling insert: the POST carries the focused row's parent (the summary),
    // NOT null/root — the depth assertion that proves the fix.
    await expect.poll(() => postBodies.length).toBe(1);
    expect(postBodies[0].parent_id).toBe('phase');

    // Focus lands in the new row's Name cell in edit mode.
    await expect(nameInput(page)).toBeVisible();
  });

  test('typing a name + Enter commits and continues; Enter on the blank new row is a no-op', async ({
    page,
  }) => {
    await page.goto(BASE_URL);
    const row = page.locator('[data-row-id="task-a"]');
    await expect(row).toBeVisible();
    await row.focus();
    await page.keyboard.press('Enter');

    const input = nameInput(page);
    await expect(input).toBeVisible();
    await expect.poll(() => createdCount).toBe(1);

    // Commit-and-continue: name + Enter commits the edit and spawns a second
    // sibling below, cursor into ITS Name cell.
    await input.fill('Homepage');
    await input.press('Enter');
    await expect.poll(() => createdCount).toBe(2);
    // Both new siblings live under the same parent as the focused child.
    expect(postBodies[1].parent_id).toBe('phase');
    // A fresh editing Name cell is present for the second new row.
    await expect(nameInput(page)).toBeVisible();

    // Double-Enter guard: Enter on the still-blank second row spawns nothing.
    await nameInput(page).press('Enter');
    // A create is sent by the key handler itself, so one from the blank Enter has
    // reached the mock by the time the flush resolves.
    await flushPage(page);
    expect(createdCount).toBe(2);
    // Cursor stays — the editing cell is still open.
    await expect(nameInput(page)).toBeVisible();
  });

  test('Escape in a still-pristine new row Name cell discards the row (#2727)', async ({
    page,
  }) => {
    await page.goto(BASE_URL);
    const row = page.locator('[data-row-id="task-a"]');
    await expect(row).toBeVisible();
    await row.focus();
    await page.keyboard.press('Enter');

    const input = nameInput(page);
    await expect(input).toBeVisible();
    await expect.poll(() => currentTasks.length).toBe(4); // phase + task-a + task-b + new-1

    // Escape on the still-pristine row (never typed into) discards it — there
    // is no "last committed value" to revert to (ADR-0776 §4). This flips the
    // pre-#2727 behavior on purpose: ADR-0776 documents the reversal.
    await input.press('Escape');
    await expect(nameInput(page)).toHaveCount(0);
    await expect.poll(() => deleteCount).toBe(1);
    await expect.poll(() => currentTasks.length).toBe(3);
  });

  test('Escape after typing into a new row reverts to the last committed value, no delete (#2727)', async ({
    page,
  }) => {
    await page.goto(BASE_URL);
    const row = page.locator('[data-row-id="task-a"]');
    await expect(row).toBeVisible();
    await row.focus();
    await page.keyboard.press('Enter');

    const input = nameInput(page);
    await expect(input).toBeVisible();
    await expect.poll(() => currentTasks.length).toBe(4);

    // The row is no longer pristine once the user types into it — Escape now
    // reverts to the last committed value (the server placeholder name) and
    // does NOT discard the row.
    await input.fill('Homepage draft');
    await input.press('Escape');
    await expect(nameInput(page)).toHaveCount(0);
    // A discard sends its DELETE from the Escape handler itself, so one has reached
    // the mock by the time the flush resolves.
    await flushPage(page);
    expect(deleteCount).toBe(0);
    expect(currentTasks.length).toBe(4);
  });

  test('Backspace on an emptied row merges it into the previous row, caret at the end (#2727)', async ({
    page,
  }) => {
    await page.goto(BASE_URL);
    const rowB = page.locator('[data-row-id="task-b"]');
    await expect(rowB).toBeVisible();
    // Aim at a named cell, not the row's centre: `dblclick()` targets the middle
    // of the box, and the outline's middle is whichever column sits there —
    // Duration at seven columns, the Links CONTROL at eight (#3023, web rule
    // 327(d)). The row's own dblclick handler opens the Name cell from any
    // inert cell; landing on the Links control opened the picker instead.
    await rowB.getByRole('gridcell', { name: /^Duration:/ }).dblclick();

    const input = nameInput(page);
    await expect(input).toBeVisible();
    await input.fill('');
    await page.keyboard.press('Backspace');

    // task-b is deleted and the caret lands in task-a's Name cell.
    await expect.poll(() => deleteCount).toBe(1);
    await expect(page.locator('[data-row-id="task-b"]')).toHaveCount(0);
    const mergedInput = page.locator('input[aria-label="Rename item Wireframes"]');
    await expect(mergedInput).toBeVisible();

    // Caret at the END (not select-all): typing appends rather than replaces.
    await page.keyboard.type('!');
    await expect(mergedInput).toHaveValue('Wireframes!');
  });
});

// ───────────────────────────────────────────────────────────────────────────
// #2919 — a duplicate carries no assignees or dependencies, so the closing
// toast says so and, when the source row had assignees, offers to copy them
// across by PATCHing the write-only `owners` field on the clone.
// ───────────────────────────────────────────────────────────────────────────
test.describe('Schedule build-mode — duplicate names what was not cloned (#2919)', () => {
  const ASSIGNED_TASK = {
    ...FIXTURE_TASKS[0],
    id: 'bm3',
    wbs_path: '3',
    name: 'Welding',
    assignments: [{ resource_id: 'res-1', resource_name: 'Ana', units: '0.50' }],
  };
  const tasks = [
    ...FIXTURE_TASKS.map((t) => ({ ...t, assignments: [] as unknown[] })),
    ASSIGNED_TASK,
  ];

  async function setup(page: import('@playwright/test').Page) {
    await setupAuth(page);
    await setupScheduleColumns(page, ['dur', 'start', 'finish', 'progress']);
    await setupCatchAll(page);
    await setupApiMocks(page, {
      projects: FIXTURE_PROJECTS,
      projectId: FIXTURE_PROJECT_ID,
      tasks,
    });
    // `owners` is write-only and reads back as `assignments`; the default shallow
    // merge would put a field on the row the real API never returns.
    return setupTaskStore(page, {
      tasks,
      applyPatch: (body, current) => {
        const { owners, ...rest } = body;
        const next = { ...current, ...readFields(rest) };
        if (Array.isArray(owners)) {
          next.assignments = (owners as { resource: string; units: number | string }[]).map(
            (o) => ({
              resource_id: o.resource,
              resource_name: 'Ana',
              units: Number(o.units).toFixed(2),
            }),
          );
        }
        return next;
      },
    });
  }

  async function duplicate(page: import('@playwright/test').Page, name: string) {
    await page.goto(BASE_URL);
    await expect(page.getByText(name, { exact: true })).toBeVisible();
    await page.getByText(name, { exact: true }).click({ button: 'right' });
    await page
      .getByRole('menu', { name: 'Row actions' })
      .getByRole('menuitem', { name: /Duplicate/ })
      .click();
  }

  test('offers Copy assignees and PATCHes owners onto the clone', async ({ page }) => {
    const store = await setup(page);
    await duplicate(page, 'Welding');

    await expect(
      page.getByText('Duplicated. Assignees and dependencies were not copied.'),
    ).toBeVisible();
    await page.getByRole('button', { name: 'Copy assignees' }).click();

    await expect.poll(() => store.patches.length, { timeout: 10_000 }).toBeGreaterThan(0);
    // The task mapper reads the decimal string as a number (#4484); the server's field accepts it.
    expect(store.patches[0]).toMatchObject({ owners: [{ resource: 'res-1', units: 0.5 }] });
    await expect(page.getByText('Assignees copied')).toBeVisible();
  });

  test('names what was not cloned but offers no action when the source had no assignees', async ({
    page,
  }) => {
    await setup(page);
    await duplicate(page, 'Foundation');

    await expect(
      page.getByText('Duplicated. Assignees and dependencies were not copied.'),
    ).toBeVisible();
    await expect(page.getByRole('button', { name: 'Copy assignees' })).toHaveCount(0);
  });
});

test.describe('Schedule build-mode — Delete skips rows inside a folded phase', () => {
  const row = (id: string, wbs: string, name: string, parent: string | null) => ({
    ...FIXTURE_TASKS[0],
    id,
    wbs_path: wbs,
    name,
    parent_id: parent,
    is_summary: id === 'fold-phase',
    assignments: [] as unknown[],
  });
  const tasks = [
    row('fold-first', '1', 'Survey', null),
    row('fold-phase', '2', 'Groundworks', null),
    row('fold-child', '2.1', 'Trenching', 'fold-phase'),
    row('fold-last', '3', 'Handover', null),
  ];

  test('the request carries only the selected rows still on the list', async ({ page }) => {
    await setupAuth(page);
    await setupScheduleColumns(page, ['dur', 'start', 'finish', 'progress']);
    await setupCatchAll(page);
    await setupApiMocks(page, {
      projects: FIXTURE_PROJECTS,
      projectId: FIXTURE_PROJECT_ID,
      tasks,
    });
    await setupTaskStore(page, { tasks });
    await page.goto(BASE_URL);

    const grid = page.getByRole('treegrid');
    const rowNamed = (name: string) => grid.getByRole('row').filter({ hasText: name });
    await rowNamed('Survey').click();
    await rowNamed('Handover').click({ modifiers: ['Shift'] });
    await expect(rowNamed('Trenching')).toHaveAttribute('aria-selected', 'true');

    await rowNamed('Groundworks').getByRole('button', { name: /collapse/i }).click();
    await expect(rowNamed('Trenching')).toHaveCount(0);

    const sent = page.waitForRequest(
      (r) => r.method() === 'POST' && r.url().endsWith('/tasks/bulk/'),
    );
    await rowNamed('Handover').press('Delete');
    const body = (await sent).postDataJSON() as { operations: unknown };
    expect(body.operations).toEqual(
      ['fold-first', 'fold-phase', 'fold-last'].map((id) => ({ op: 'delete', id })),
    );
  });
});
