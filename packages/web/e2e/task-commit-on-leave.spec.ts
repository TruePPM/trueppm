import { test, expect, type Page } from './fixtures/coverage';
import { setupCatchAll } from './fixtures';
import { setupTaskStore } from './fixtures/task-store';

/**
 * Every task field commits when the user leaves it (#3261), and the shell says whether it
 * landed.
 *
 * Runs in shell v2, where the status slot carries the saved time and the Review list. The
 * list is the stateful `setupTaskStore`, so a value asserted after the write is the one a
 * refetch returned, not the optimistic one.
 */

const PROJECT_ID = '00000000-0000-4000-8000-000000003261';

const task = (id: string, wbs: string, name: string) => ({
  id,
  wbs_path: wbs,
  name,
  early_start: '2026-04-07',
  early_finish: '2026-04-14',
  planned_start: '2026-04-07',
  duration: 7,
  percent_complete: 0,
  is_critical: false,
  is_milestone: false,
  is_summary: false,
  parent_id: null,
  status: 'NOT_STARTED',
  total_float: 5,
  predecessor_count: 0,
  is_blocked: false,
  notes: '',
  server_version: 4,
  assignments: [],
});

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => ({
  status,
  contentType: 'application/json',
  headers,
  body: JSON.stringify(body),
});
const page1 = (results: unknown[]) => ({
  count: results.length,
  next: null,
  previous: null,
  results,
});

async function setup(page: Page) {
  await page.addInitScript(() => {
    localStorage.setItem(
      'trueppm-auth',
      JSON.stringify({
        state: { accessToken: 'e2e-token', refreshToken: 'e2e-refresh', isAuthenticated: true },
        version: 0,
      }),
    );
  });
  await setupCatchAll(page);
  const project = {
    id: PROJECT_ID,
    name: 'Meridian Tower',
    description: '',
    methodology: 'HYBRID',
    agile_features: false,
    start_date: '2026-04-01',
    calendar: 'default',
    can_author: true,
  };
  await page.route('**/api/v1/projects/', (route) => route.fulfill(json(page1([project]))));
  await page.route(`**/api/v1/projects/${PROJECT_ID}/`, (route) => route.fulfill(json(project)));
  await page.route('**/api/v1/projects/*/presence/', (route) => route.fulfill(json([])));
  await page.route(`**/api/v1/projects/${PROJECT_ID}/sprints/`, (route) =>
    route.fulfill(json(page1([]))),
  );
  await page.route('**/api/v1/dependencies/**', (route) => route.fulfill(json(page1([]))));
  await page.route('**/api/v1/projects/*/members/**', (route) => {
    const self = { id: 'mem-self', role: 300, role_label: 'Project Manager' };
    return route.fulfill(
      json(route.request().url().includes('self=true') ? [self] : page1([self])),
    );
  });
  // Accept and hold the project socket open (#5422). Unanswered, the reconnects fail
  // and the slot turns `sync-stale`, so `Synced` held only while the test ran fast.
  await page.route('**/api/v1/ws/ticket/', (route) =>
    route.fulfill(json({ ticket: 'e2e-ticket', expires_in: 30 })),
  );
  await page.routeWebSocket('**/ws/v1/projects/**', () => {
    /* accept and hold open */
  });
  return setupTaskStore(page, {
    tasks: [task('t1', '1', 'Permit submission'), task('t2', '2', 'Vendor install')],
  });
}

async function openTask(page: Page, id: string, name: string) {
  await page.goto(`/projects/${PROJECT_ID}/grid?task=${id}&ff=shell_v2`);
  const drawer = page.getByRole('dialog', { name: new RegExp(name) });
  await expect(drawer.getByLabel('Task name')).toHaveValue(name, { timeout: 10_000 });
  return drawer;
}

/** Refuse every PATCH until the returned function is called. */
async function refusePatches(page: Page, detail: string) {
  let refusing = true;
  await page.route(/\/api\/v1\/tasks\/[^/?]+\/$/, (route) =>
    refusing && route.request().method() === 'PATCH'
      ? route.fulfill(json({ detail }, 400))
      : route.fallback(),
  );
  return () => {
    refusing = false;
  };
}

test.describe('Commit on leave (#3261)', () => {
  test('a drawer edit lands on blur, without a Save, and the slot shows the server time', async ({
    page,
  }) => {
    const store = await setup(page);
    // Answer the write with a Date the client clock could not have produced.
    await page.route(/\/api\/v1\/tasks\/[^/?]+\/$/, async (route) => {
      if (route.request().method() !== 'PATCH') return route.fallback();
      const body = route.request().postDataJSON() as Record<string, unknown>;
      store.updateRow('t1', (row) => ({ ...row, ...body }));
      return route.fulfill(json(store.rows()[0], 200, { Date: 'Sun, 06 Dec 2026 09:41:00 GMT' }));
    });
    const drawer = await openTask(page, 't1', 'Permit submission');
    const name = drawer.getByLabel('Task name');
    await name.fill('Permit package');
    await expect(page.getByRole('button', { name: 'Save', exact: true })).toHaveCount(0);
    await name.blur();

    const shown = await page.evaluate(() =>
      new Date('2026-12-06T09:41:00Z').getMinutes().toString().padStart(2, '0'),
    );
    await expect(page.getByTestId('shell2-status-slot')).toContainText('Synced ·');
    await expect(page.getByTestId('shell2-status-slot')).toContainText(`:${shown}`);
    // The drawer's own name follows the rename.
    await expect(
      page.getByRole('dialog', { name: /Permit package/ }).getByTestId('task-save-readout'),
    ).toContainText(`:${shown}`);
    expect(store.rows()[0].name).toBe('Permit package');
    await expect(page.getByRole('row', { name: /Permit package/ }).first()).toBeVisible();
  });

  test('a refused edit keeps the value with Retry, survives closing, and is listed in Review', async ({
    page,
  }) => {
    const store = await setup(page);
    const accept = await refusePatches(page, 'That name is reserved.');
    const drawer = await openTask(page, 't1', 'Permit submission');
    const name = drawer.getByLabel('Task name');
    await name.fill('Reserved');
    await name.blur();

    await expect(drawer.getByRole('alert')).toContainText('Not saved. That name is reserved.');
    await expect(name).toHaveValue('Reserved');
    await expect(name).toHaveAttribute('aria-invalid', 'true');

    await drawer.getByRole('button', { name: 'Description' }).click();
    await drawer.getByRole('textbox', { name: 'Description' }).fill('Call the county.');
    await drawer.getByRole('button', { name: 'Close task detail' }).click();
    await expect(drawer).not.toBeVisible();

    const slot = page.getByTestId('shell2-status-slot');
    await expect(slot).toContainText('2 changes not saved');
    await page.getByRole('button', { name: /Review changes not saved/ }).click();
    const review = page.getByRole('dialog', { name: 'Changes not saved' });
    await expect(review.getByRole('listitem')).toHaveCount(2);
    await expect(review).toContainText('Your value: Reserved');

    await review.getByRole('button', { name: 'Revert Name of Permit submission' }).click();
    await expect(review.getByRole('listitem')).toHaveCount(1);
    await expect(
      review.getByRole('button', { name: 'Retry Description of Permit submission' }),
    ).toBeFocused();

    accept();
    await review.getByRole('button', { name: 'Retry all' }).click();
    await expect(review).toContainText('Nothing left to review.');
    await review.getByRole('button', { name: 'Close' }).click();
    await expect(slot).toContainText('Synced');
    expect(store.rows()[0]).toMatchObject({
      name: 'Permit submission',
      notes: 'Call the county.',
    });
  });

  test('on a phone the drawer counts the refused field and leaving the sheet keeps it', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await setup(page);
    await refusePatches(page, 'No.');
    const drawer = await openTask(page, 't1', 'Permit submission');
    const name = drawer.getByLabel('Task name');
    await name.fill('Phone edit');
    await name.blur();
    await expect(drawer.getByTestId('task-save-readout')).toHaveText('1 not saved');
    // The Grid row behind the sheet shows the same refusal and must not open over it.
    await expect(page.getByRole('group', { name: 'Name not saved' })).toHaveCount(0);
    const retry = drawer.getByRole('button', { name: 'Retry Name of Permit submission' });
    expect((await retry.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await drawer.getByRole('button', { name: 'Close task detail' }).click();
    await expect(page.getByTestId('shell2-status-slot')).toContainText('1 change not saved');
  });
});
