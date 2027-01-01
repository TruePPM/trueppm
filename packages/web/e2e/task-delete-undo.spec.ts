import { test, expect, type Page } from './fixtures/coverage';
import { setupAuth, setupApiMocks, setupCatchAll } from './fixtures';
import { setupTaskStore, type TaskRow } from './fixtures/task-store';

/**
 * One delete, one toast, one Undo on the Board, the Grid and the Schedule (ADR-1719).
 * The list mock is the stateful store, so what is asserted after a delete or an Undo
 * is the refetch, not the optimistic row change.
 */

const PID = 'e2e-del-00000000-0000-0000-0000-000000001779';
const PROJECTS = [
  {
    id: PID,
    name: 'Meridian Tower',
    description: '',
    start_date: '2026-04-01',
    calendar: 'default',
  },
];

const row = (id: string, wbs: string, name: string, extra: TaskRow = {}): TaskRow => ({
  id,
  wbs_path: wbs,
  name,
  early_start: '2026-04-05',
  early_finish: '2026-04-10',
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
  can_edit: true,
  can_delete: true,
  ...extra,
});
const child = { parent_id: 'build' };
const TASKS = [
  row('build', '1', 'Build', { is_summary: true, status: 'IN_PROGRESS' }),
  row('permit', '1.1', 'Permit submission', child),
  row('facade', '1.2', 'Facade mockup', child),
  row('lift', '1.3', 'Elevator install', child),
];

async function open(page: Page, path: string, deleteReceipt?: Record<string, unknown>) {
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, { projects: PROJECTS, projectId: PID, tasks: TASKS });
  const store = await setupTaskStore(page, { tasks: TASKS, deleteReceipt });
  await page.goto(`/projects/${PID}/${path}`);
  return store;
}

const pill = (page: Page) => page.locator('[data-toast-slot="action"]');

test.describe('Board v2', () => {
  const card = (page: Page, id: string) => page.locator(`[data-board2-card="${id}"]`);

  test('Del on a focused card deletes it, names the sprint, and Undo brings it back', async ({
    page,
  }) => {
    const store = await open(page, 'board?ff=shell_v2', {
      sprint_impact: [
        {
          scope_change_id: '11111111-1111-4111-8111-111111111111',
          kind: 'removal',
          sprint: '22222222-2222-4222-8222-222222222222',
          sprint_name: 'Sprint 14',
          task: '33333333-3333-4333-8333-333333333333',
          points: 3,
          points_before: 31,
          points_after: 28,
        },
      ],
    });
    await card(page, 'facade').focus();
    await page.keyboard.press('Delete');
    await expect(card(page, 'facade')).toHaveCount(0);
    await expect(page.getByRole('alertdialog')).toHaveCount(0);
    await expect(pill(page)).toContainText('Removed “Facade mockup” from Sprint 14 · 31 → 28 pts.');
    await expect(pill(page)).toContainText('The PO and SM are notified.');
    // Focus went to a neighbor, not to the page and not to the toast.
    await expect(page.locator('[data-board2-card]:focus')).toHaveCount(1);
    expect(store.deleteCalls).toEqual([['facade']]);

    await pill(page).getByRole('button', { name: 'Undo' }).click();
    await expect(card(page, 'facade')).toBeVisible();
    expect(store.rows().map((r) => r.id)).toEqual(TASKS.map((t) => t.id));
  });

  test('the card menu deletes, and Ctrl+Z undoes', async ({ page }) => {
    await open(page, 'board?ff=shell_v2');
    await page.getByRole('button', { name: 'Actions for Facade mockup' }).click();
    await page.getByRole('menuitem', { name: /Delete/ }).click();
    await expect(card(page, 'facade')).toHaveCount(0);
    await expect(pill(page)).toBeVisible();
    await page.keyboard.press('Control+z');
    await expect(card(page, 'facade')).toBeVisible();
  });

  test('beside the template banner, Ctrl+Z takes back the delete and not the template', async ({
    page,
  }) => {
    // Only a browser runs React between the two window listeners of one keypress.
    const APP = '33333333-4444-4555-8666-777777777777';
    const templateUndos: string[] = [];
    await open(page, 'grid');
    await page.route(`**/api/v1/template-applications/${APP}/**`, async (route) => {
      const undo = route.request().method() === 'POST';
      if (undo) templateUndos.push(route.request().url());
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          id: APP,
          template: '22222222-3333-4444-8555-666666666666',
          template_name: 'Scrum product team',
          template_version: 1,
          project: PID,
          status: undo ? 'undone' : 'success',
          result_summary: { tasks_created: 4 },
          error_detail: '',
          created_at: '2026-12-24T00:00:00Z',
          completed_at: '2026-12-24T00:00:01Z',
          undone_at: undo ? '2026-12-24T00:01:00Z' : null,
          ...(undo && { undo: { deleted: 4, kept: 0 } }),
        }),
      });
    });
    await page.goto(`/projects/${PID}/board?ff=shell_v2&templateApplication=${APP}`);
    await expect(page.getByTestId('seed-banner-undo')).toBeVisible();

    await card(page, 'facade').focus();
    await page.keyboard.press('Delete');
    await expect(pill(page)).toContainText('Deleted “Facade mockup”.');
    await expect(card(page, 'facade')).toHaveCount(0);
    await page.keyboard.press('Control+z');
    await expect(pill(page)).toHaveCount(0);
    await expect(card(page, 'facade')).toBeVisible();
    // The restore has been answered, so a template undo from the same press was sent too.
    expect(templateUndos).toEqual([]);
    await expect(page.getByText('Restored “Facade mockup”.')).toBeVisible();

    // With no delete left to take back, the key is the banner's.
    await page.keyboard.press('Control+z');
    await expect.poll(() => templateUndos.length).toBe(1);
  });

  test('the drawer menu deletes and closes the drawer', async ({ page }) => {
    await open(page, 'board?ff=shell_v2');
    await card(page, 'facade').click();
    const drawer = page.getByRole('dialog', { name: /Facade mockup/ });
    await drawer.getByRole('button', { name: 'Actions for Facade mockup' }).click();
    await page.getByRole('menuitem', { name: /Delete/ }).click();
    await expect(drawer).toHaveCount(0);
    await expect(pill(page)).toContainText('Deleted “Facade mockup”.');
    await expect(card(page, 'facade')).toHaveCount(0);
  });

  test('a card the viewer may not delete has no menu, and Del does nothing', async ({ page }) => {
    await setupAuth(page);
    await setupCatchAll(page);
    const tasks = TASKS.map((t) => ({ ...t, can_delete: false }));
    await setupApiMocks(page, { projects: PROJECTS, projectId: PID, tasks });
    const store = await setupTaskStore(page, { tasks });
    await page.goto(`/projects/${PID}/board?ff=shell_v2`);
    await card(page, 'facade').focus();
    await page.keyboard.press('Delete');
    await expect(page.getByRole('button', { name: /^Actions for/ })).toHaveCount(0);
    await expect(card(page, 'facade')).toBeVisible();
    expect(store.deleteCalls).toEqual([]);
  });
});

test.describe('Grid', () => {
  test('Del on two selected rows is one change with one Undo', async ({ page }) => {
    const store = await open(page, 'grid');
    await page.getByRole('button', { name: 'Flat list' }).click();
    await page.getByLabel('Select Facade mockup').check();
    await page.getByLabel('Select Permit submission').check();
    await page.keyboard.press('Delete');
    await expect(page.getByRole('row').filter({ hasText: 'Facade mockup' })).toHaveCount(0);
    await expect(page.getByRole('alertdialog')).toHaveCount(0);
    await expect(pill(page)).toContainText('Deleted 2 tasks as one change.');
    await expect(pill(page).getByRole('button', { name: 'In Trash' })).toHaveAttribute(
      'title',
      'Kept 90 days, then purged',
    );
    expect(store.deleteCalls).toHaveLength(1);
    await expect(page.getByLabel('Select all tasks')).toBeFocused();

    await pill(page).getByRole('button', { name: 'Undo' }).click();
    await expect(page.getByRole('row').filter({ hasText: 'Facade mockup' })).toBeVisible();
    await expect(page.getByRole('row').filter({ hasText: 'Permit submission' })).toBeVisible();
  });
});

test.describe('Schedule', () => {
  const scheduleRow = (page: Page, name: string) => page.getByRole('row').filter({ hasText: name });

  test('Backspace on a phase deletes the subtree at once and Undo restores it', async ({
    page,
  }) => {
    const store = await open(page, 'schedule');
    await page.locator('[data-row-id="build"]').focus();
    await page.keyboard.press('Backspace');
    await expect(scheduleRow(page, 'Permit submission')).toHaveCount(0);
    await expect(page.getByRole('alertdialog')).toHaveCount(0);
    await expect(pill(page)).toContainText('Deleted “Build” and 3 tasks.');
    await expect(pill(page)).toContainText('Forecast updating…');
    expect(store.deleteCalls).toEqual([['build']]);

    await pill(page).getByRole('button', { name: 'Undo' }).click();
    for (const t of TASKS) await expect(scheduleRow(page, String(t.name))).toHaveCount(1);
    expect(store.rows().map((r) => r.id)).toEqual(TASKS.map((t) => t.id));
  });

  test('the row menu deletes one task, and ⌘Z undoes it through the trail', async ({ page }) => {
    await open(page, 'schedule');
    await scheduleRow(page, 'Facade mockup').click({ button: 'right' });
    await page
      .getByRole('menu', { name: 'Row actions' })
      .getByRole('menuitem', { name: /Delete/ })
      .click();
    await expect(scheduleRow(page, 'Facade mockup')).toHaveCount(0);
    await expect(pill(page)).toBeVisible();
    await page.locator('[data-row-id="permit"]').focus();
    await page.keyboard.press('ControlOrMeta+z');
    await expect(scheduleRow(page, 'Facade mockup')).toHaveCount(1);
  });
});

test.describe('failures', () => {
  test('a delete the server did not answer puts the row back and offers Retry', async ({
    page,
  }) => {
    await open(page, 'board?ff=shell_v2');
    let fail = true;
    await page.route(`**/api/v1/tasks/facade/`, (route) =>
      fail && route.request().method() === 'DELETE'
        ? route.fulfill({ status: 503, json: { detail: 'Busy.' } })
        : route.fallback(),
    );
    const card = page.locator('[data-board2-card="facade"]');
    await card.focus();
    await page.keyboard.press('Delete');
    await expect(pill(page)).toContainText('Couldn’t delete “Facade mockup”. It’s back in place.');
    await expect(card).toBeVisible();
    fail = false;
    await pill(page).getByRole('button', { name: 'Retry' }).click();
    await expect(card).toHaveCount(0);
  });

  test('a refused Undo gives the reason and opens Trash', async ({ page }) => {
    await open(page, 'board?ff=shell_v2');
    await page.route('**/api/v1/tasks/restore/', (route) =>
      route.fulfill({
        status: 409,
        json: { detail: 'WBS position 1.2 is now held by "New".', code: 'wbs_path_occupied' },
      }),
    );
    await page.route('**/api/v1/tasks/trash/*', (route) =>
      route.fulfill({ json: { results: [], truncated: false, retention_days: 90 } }),
    );
    await page.locator('[data-board2-card="facade"]').focus();
    await page.keyboard.press('Delete');
    await pill(page).getByRole('button', { name: 'Undo' }).click();
    await expect(pill(page)).toContainText('WBS position 1.2 is now held by "New".');
    await pill(page).getByRole('button', { name: 'Open Trash' }).click();
    const trash = page.getByRole('dialog', { name: 'Recently deleted' });
    await expect(trash).toContainText('Kept 90 days, then purged.');
  });
});

test.describe('phone', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('deletes from the card menu, with a one-line snackbar above the tab bar', async ({
    page,
  }) => {
    await open(page, 'board?ff=shell_v2');
    await page.getByRole('button', { name: 'Actions for Facade mockup' }).click();
    await page.getByRole('menuitem', { name: /Delete/ }).click();
    await expect(pill(page)).toContainText('Deleted “Facade mockup”.');
    await expect(page.getByTestId('toast-detail')).toBeHidden();
    const undo = pill(page).getByRole('button', { name: 'Undo' });
    const box = (await undo.boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(44);
    const bar = (await page.getByRole('navigation', { name: 'Primary navigation' }).boundingBox())!;
    expect(box.y + box.height).toBeLessThanOrEqual(bar.y);
    await undo.click();
    await expect(page.locator('[data-board2-card="facade"]')).toBeVisible();
  });
});
