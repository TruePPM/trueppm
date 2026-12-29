/**
 * The Schedule's two unscheduled diagnoses and their bulk acts (#2986).
 *
 * The server decides which tasks are in which half, so each test states the server's
 * answer and changes it after a write, the way a recalculation would.
 */
import { test, expect, type Page } from './fixtures/coverage';
import {
  expectNoA11yViolations,
  setupApiMocks,
  setupAuth,
  setupCatchAll,
  setupUnscheduled,
  unscheduledAnswer,
  useFullToolbar,
  type UnscheduledAnswer,
} from './fixtures';

const PROJECT_ID = 'e2e-unsch-0000-0000-0000-000000002986';
const BASE_URL = `/projects/${PROJECT_ID}/schedule`;

function row(id: string, wbs: string, name: string, over: Record<string, unknown> = {}) {
  return {
    id,
    wbs_path: wbs,
    name,
    early_start: '2026-04-06',
    early_finish: '2026-04-08',
    planned_start: null,
    duration: 3,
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
    ...over,
  };
}

const TASKS = [
  row('dated', '1', 'Vendor install', { planned_start: '2026-04-01' }),
  row('p1', '2', 'Commissioning'),
  row('p2', '3', 'Alarm tie-in'),
  row('u1', '4', 'Signage order'),
  row('u2', '5', 'Furniture order'),
];

const placeable = ['p1', 'p2'].map((id) => ({
  id,
  predecessor_id: 'dated',
  dep_type: 'FS',
  lag: 0,
  predecessor_count: 1,
  start: '2026-04-06',
  finish: '2026-04-08',
}));
const FULL = unscheduledAnswer({ placeable, unlinked_ids: ['u1', 'u2'], backlog: 36 });

interface Sent {
  path: string;
  body: Record<string, unknown>;
}

/** Serves `answers.now` for the split and records every write. */
async function open(page: Page, first: UnscheduledAnswer) {
  const answers = { now: first };
  const sent: Sent[] = [];
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, {
    projects: [{ id: PROJECT_ID, name: 'Tower', description: '', start_date: '2026-04-01' }],
    projectId: PROJECT_ID,
    tasks: TASKS,
  });
  await setupUnscheduled(page, () => answers.now);
  const record = async (path: string, status: number, respond: (body: Sent['body']) => unknown) =>
    page.route(`**/api/v1/projects/${PROJECT_ID}/${path}`, async (route) => {
      const body = route.request().postDataJSON() as Sent['body'];
      sent.push({ path, body });
      await route.fulfill({
        status,
        contentType: 'application/json',
        body: JSON.stringify(respond(body)),
      });
    });
  await record('unscheduled/accept/', 200, (body) => {
    answers.now = unscheduledAnswer({ unlinked_ids: ['u1', 'u2'], backlog: 36 });
    return {
      accepted: (body.task_ids as string[]).map((id) => ({ id, planned_start: '2026-04-06' })),
      rejected: [],
    };
  });
  await record('dependencies/dry-run/', 200, (body) => ({
    starts: (body.successor_ids as string[]).map((task_id) => ({
      task_id,
      current_start: '2026-04-01',
      start: '2026-04-09',
      finish: '2026-04-13',
    })),
    finish_change: { current: '2026-04-13', whatif: '2026-04-13', delta_working_days: 0 },
    over_allocated: [],
    over_allocated_count: 0,
    reason: null,
    _provenance: {
      schema_version: 1,
      engine_version: '0.5.0',
      api_version: '0.5.0',
      input_hash: 'sha256:0',
      computed_at: '2026-04-01T09:38:00Z',
    },
  }));
  await record('tasks/bulk/', 207, (body) => {
    const links = body.dependencies as
      | { created?: { predecessor: string; successor: string }[]; deleted?: string[] }
      | undefined;
    if (links?.created) answers.now = unscheduledAnswer({ placeable, backlog: 36 });
    else answers.now = FULL;
    return {
      applied: [],
      rejected: [],
      skipped: [],
      dependencies: {
        applied: (links?.created ?? []).map((link, index) => ({
          index,
          id: `00000000-0000-4000-8000-00000000000${index}`,
          predecessor: link.predecessor,
          successor: link.successor,
          pending_acceptance: false,
        })),
        rejected: [],
        deleted: links?.deleted ?? [],
      },
      capabilities_denied: [],
      operation_id: null,
      placement: null,
      delete_receipt: null,
      can_undo: true,
    };
  });
  await page.goto(BASE_URL);
  return sent;
}

test.describe('Unscheduled strip on the desktop (#2986)', () => {
  test.beforeEach(async ({ page }) => {
    await useFullToolbar(page);
  });

  test('accepts several engine dates as one act, and one Undo takes them back', async ({
    page,
  }, testInfo) => {
    const sent = await open(page, FULL);
    const half = page.getByRole('group', { name: 'Can be placed, 2 tasks' });
    await expect(half).toBeVisible();
    await expect(page.getByText(/\+ 36 Backlog items aren't counted/)).toBeVisible();
    await half.getByRole('button').click();

    const tray = page.getByRole('region', { name: /^Can be placed/ });
    await expect(tray.getByText('FS after 1 Vendor install').first()).toBeVisible();
    await expect(tray.getByText(/^engine run · /).first()).toBeVisible();
    await expectNoA11yViolations(page, testInfo);

    await tray.getByRole('checkbox', { name: 'Select every task in this list' }).check();
    await tray.getByRole('button', { name: 'Accept 2 engine dates' }).click();
    await expect(page.getByText('Accepted the engine’s dates for 2 tasks.').first()).toBeVisible();
    await expect(half).toHaveCount(0);

    await page.getByRole('button', { name: 'Undo', exact: true }).first().click();
    await expect(half).toBeVisible();
    expect(sent.map((s) => s.path)).toEqual(['unscheduled/accept/', 'tasks/bulk/']);
    expect(sent[0].body).toEqual({
      task_ids: ['p1', 'p2'],
      plan_version: 41,
      computed_at: '2026-04-01T09:38:00Z',
    });
    expect(sent[1].body.operations).toEqual(
      ['p1', 'p2'].map((id) => ({
        op: 'update',
        id,
        data: { planned_start: null },
      })),
    );
  });

  test('links several tasks after one, showing the result first', async ({ page }, testInfo) => {
    const sent = await open(page, FULL);
    await page.getByRole('button', { name: /^Link or date/ }).click();
    const tray = page.getByRole('region', { name: /^Not linked/ });
    await tray.getByRole('checkbox', { name: 'Select every task in this list' }).check();
    await expect(tray.getByRole('button', { name: /Accept/ })).toHaveCount(0);
    await tray.getByRole('button', { name: 'Link 2 after…' }).click();

    const form = page.getByRole('dialog', { name: 'Link after a task' });
    await form.getByRole('searchbox').fill('vendor');
    await form.getByRole('radio', { name: /Vendor install/ }).check();
    await expect(form.getByRole('status')).toHaveText(
      'Result: 2 tasks start Apr 9. Project finish unchanged (Apr 13).',
    );
    await expectNoA11yViolations(page, testInfo);
    await form.getByRole('button', { name: 'Add 2 links' }).click();

    await expect(page.getByText('Linked 2 tasks after Vendor install.').first()).toBeVisible();
    await expect(page.getByRole('group', { name: /^Not linked/ })).toHaveCount(0);
    expect(sent.filter((s) => s.path === 'tasks/bulk/')).toHaveLength(1);
  });

  test('is not there when nothing is unscheduled', async ({ page }) => {
    await open(page, unscheduledAnswer({ backlog: 36 }));
    await expect(page.getByRole('treegrid', { name: 'Item list' })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Unscheduled tasks' })).toHaveCount(0);
    await expect(page.getByText(/aren't counted/)).toHaveCount(0);
  });

  test('F7 walks Can be placed, then Not linked, and names the half', async ({ page }) => {
    await open(page, FULL);
    await expect(page.getByRole('group', { name: 'Not linked, 2 tasks' })).toBeVisible();
    const outline = page.getByRole('treegrid', { name: 'Item list' });
    await outline.getByText('Vendor install').click();
    for (const [id, status] of [
      ['p1', 'Can be placed, 1 of 2'],
      ['p2', 'Can be placed, 2 of 2'],
      ['u1', 'Not linked, 1 of 2'],
    ]) {
      await page.keyboard.press('F7');
      await expect(page.locator(`[data-row-id="${id}"]`)).toBeFocused();
      await expect(page.getByText(status, { exact: true }).first()).toBeVisible();
    }
  });
});

/** A 207 for a placement of the four datable rows. */
const placementResponse = () => ({
  applied: [],
  rejected: [],
  skipped: [],
  dependencies: { applied: [], rejected: [] },
  capabilities_denied: [],
  operation_id: null,
  can_undo: false,
  structural_operation_id: null,
  bulk_edit_operation_id: null,
  placement: {
    floor_date: '2026-04-06',
    unlinked: 'start_on_floor',
    placed: ['p1', 'p2', 'u1', 'u2'].map((id) => ({
      id,
      name: id,
      planned_start: '2026-04-06',
      linked: id.startsWith('p'),
      chained: false,
    })),
    left_undated: [],
    unplaceable: [],
    recalculation_enqueued: true,
  },
});

test('on a phone, a card opens the list and accepts from it (5C)', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const sent = await open(page, FULL);
  await page.getByRole('button', { name: 'Can be placed, 2 tasks' }).click();
  const sheet = page.getByRole('dialog', { name: /Can be placed/ });
  // Both rows arrive chosen.
  await expect(sheet.getByRole('button', { name: 'Accept 2 engine dates' })).toBeVisible();
  await sheet.getByRole('checkbox', { name: 'Select Alarm tie-in' }).uncheck();
  await expectNoA11yViolations(page, testInfo);
  await sheet.getByRole('button', { name: 'Accept 1 engine date' }).click();
  await expect(sheet).toHaveCount(0);
  expect(sent[0].body.task_ids).toEqual(['p1']);
});

test('on a phone, the action bar and the bulk forms keep the 44px touch floor', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page, FULL);
  const tall = async (name: string | RegExp) => {
    const box = await page.getByRole('dialog').getByRole('button', { name }).boundingBox();
    expect(box?.height, String(name)).toBeGreaterThanOrEqual(44);
  };
  await page.getByRole('button', { name: 'Can be placed, 2 tasks' }).click();
  await tall('Accept 2 engine dates');
  await page.getByRole('dialog').getByRole('button', { name: /Plan/ }).click();

  await page.getByRole('button', { name: 'Not linked, 2 tasks' }).click();
  const sheet = page.getByRole('dialog');
  await sheet.getByRole('button', { name: 'Select all' }).click();
  await sheet.getByRole('button', { name: 'More actions' }).click();
  for (const name of ['More actions', /^Link 2 after/, /^Set start for 2/, /^Assign 2 to/]) {
    await tall(name);
  }
  for (const [opener, submit] of [
    [/^Link 2 after/, 'Add 2 links'],
    [/^Set start for 2/, 'Set start'],
    [/^Assign 2 to/, 'Assign'],
  ] as const) {
    // "Set start" and "Assign" sit behind More, which closes when a form opens.
    const trigger = sheet.getByRole('button', { name: opener });
    if (!(await trigger.isVisible())) {
      await sheet.getByRole('button', { name: 'More actions' }).click();
    }
    await trigger.click();
    await tall(submit);
    await tall('Cancel');
    await sheet.getByRole('button', { name: 'Cancel' }).click();
  }
});

test('on a phone, one action places every datable row and the tray empties', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const sent = await open(page, FULL);
  let key: string | undefined;
  // Registered after `open`, so it answers the bulk route first.
  await page.route(`**/api/v1/projects/${PROJECT_ID}/tasks/bulk/`, async (route) => {
    key = route.request().headers()['idempotency-key'];
    const body = route.request().postDataJSON() as Sent['body'];
    sent.push({ path: 'tasks/bulk/', body });
    await page.unroute(`**/api/v1/projects/${PROJECT_ID}/unscheduled/`);
    await setupUnscheduled(page, () => unscheduledAnswer({ backlog: 36 }));
    await route.fulfill({
      status: 207,
      contentType: 'application/json',
      body: JSON.stringify(placementResponse()),
    });
  });

  await page.getByRole('button', { name: 'Place 4 tasks by dependencies…' }).click();
  const sheet = page.getByRole('dialog', { name: /Unscheduled/ });
  await sheet.getByLabel('Start no earlier than').fill('2026-04-06');
  await sheet.getByRole('radio', { name: 'Start them on the floor date' }).check();
  await expectNoA11yViolations(page, testInfo);
  await sheet.getByRole('button', { name: 'Place 4 tasks' }).click();

  // The result stays on screen although the tray behind it is now empty.
  await expect(sheet.getByRole('status')).toContainText('Placed 4 tasks from 2026-04-06.');
  await expect(page.getByRole('button', { name: /Can be placed|Not linked/ })).toHaveCount(0);
  await sheet.getByRole('button', { name: 'Plan' }).click();
  await expect(sheet).toHaveCount(0);
  expect(key).toBeTruthy();
  expect(sent[0].body.place_by_dependencies).toEqual({
    task_ids: ['p1', 'p2', 'u1', 'u2'],
    floor_date: '2026-04-06',
    unlinked: 'start_on_floor',
  });
});

test('on a phone, a failed placement says so and keeps the tray', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page, FULL);
  await page.route(`**/api/v1/projects/${PROJECT_ID}/tasks/bulk/`, (route) =>
    route.fulfill({ status: 500, contentType: 'application/json', body: '{}' }),
  );
  await page.getByRole('button', { name: 'Place 4 tasks by dependencies…' }).click();
  const sheet = page.getByRole('dialog', { name: /Unscheduled/ });
  await sheet.getByRole('button', { name: 'Place 4 tasks' }).click();
  await expect(sheet.getByRole('status')).toContainText('not saved');
  await sheet.getByRole('button', { name: 'Plan' }).click();
  await expect(page.getByRole('button', { name: 'Can be placed, 2 tasks' })).toBeVisible();
});

test('on a phone, an Undo refused offline is offered again on reconnect', async ({
  page,
  context,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const sent = await open(page, FULL);
  await page.getByRole('button', { name: 'Can be placed, 2 tasks' }).click();
  await page
    .getByRole('dialog', { name: /Can be placed/ })
    .getByRole('button', { name: 'Accept 2 engine dates' })
    .click();
  const undo = page.getByTestId('toast-pill').getByRole('button', { name: 'Undo' });
  await expect(undo).toBeVisible();

  await context.setOffline(true);
  await undo.click();
  await expect(undo).toHaveCount(0);
  expect(sent).toHaveLength(1);

  await context.setOffline(false);
  await undo.click();
  await expect.poll(() => sent.length).toBe(2);
  expect(sent[1].path).toBe('tasks/bulk/');
});
