/**
 * "Schedule selected…" placement (ADR-1485 D5, #5132): select undated tasks in the
 * outline, open the bulk-edit sheet, place them by dependencies, and read the result line.
 */
import { test, expect, type Page } from './fixtures/coverage';
import { setupAuth, setupApiMocks, setupCatchAll, useFullToolbar } from './fixtures';

const PROJECT_ID = 'e2e-place-0000-0000-0000-000000005132';
const BASE_URL = `/projects/${PROJECT_ID}/schedule`;

function undated(id: string, wbs: string, name: string) {
  return {
    id,
    wbs_path: wbs,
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
    status: 'NOT_STARTED',
    total_float: null,
    predecessor_count: 0,
    is_blocked: false,
    linked_risks_count: 0,
    linked_risks_max_severity: null,
  };
}

const TASKS = [undated('u1', '1', 'Survey site'), undated('u2', '2', 'Order steel')];

async function selectRows(page: Page, ids: string[]) {
  // Click the Name cell's text, not the row box: a click at the row's centre
  // lands on whichever cell sits there and can open it for edit, and
  // `handleBuildModeKeyDown` returns early while any cell is in edit — so the
  // Shift+↓ that follows is swallowed and the selection never grows.
  const firstName = TASKS.find((t) => t.id === ids[0])?.name as string;
  await expect(page.getByText(firstName)).toBeVisible();
  await page.getByText(firstName).click();
  const selected = page.locator('[role="row"][aria-selected="true"]');
  await expect(selected).toHaveCount(1);
  for (let n = 1; n < ids.length; n++) {
    // `:focus-within`, not `:focus`: the row handler is reached by bubbling, and
    // a click lands on a cell inside the row rather than the row element itself,
    // so the row only ever *contains* focus on that path. What matters is which
    // row would receive the next keydown — and that is the one focus is inside.
    await expect(page.locator(`[data-row-id="${ids[n - 1]}"]:focus-within`)).toHaveCount(1);
    await page.keyboard.press('Shift+ArrowDown');
    await expect(selected).toHaveCount(n + 1);
  }
}

/** The same way any selection reaches the bulk-edit sheet. */
async function openSheet(page: Page) {
  await selectRows(page, ['u1', 'u2']);
  await page.keyboard.press('ControlOrMeta+Shift+KeyK');
}

async function setup(page: Page): Promise<string[]> {
  const sent: string[] = [];
  await useFullToolbar(page);
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, {
    projects: [{ id: PROJECT_ID, name: 'Placement', description: '', start_date: '2026-03-01' }],
    projectId: PROJECT_ID,
    tasks: TASKS,
  });
  // Registered last, so it wins over the generic task routes (reverse precedence).
  await page.route(`**/api/v1/projects/${PROJECT_ID}/tasks/bulk/`, async (route) => {
    sent.push(route.request().postData() ?? '');
    await route.fulfill({
      status: 207,
      contentType: 'application/json',
      body: JSON.stringify({
        applied: [],
        rejected: [],
        skipped: [],
        dependencies: { applied: [], rejected: [] },
        capabilities_denied: [],
        operation_id: null,
        can_undo: true,
        placement: {
          floor_date: '2026-03-02',
          unlinked: 'start_on_floor',
          placed: [
            {
              id: 'u1',
              name: 'Survey site',
              planned_start: '2026-03-02',
              linked: false,
              chained: false,
            },
            {
              id: 'u2',
              name: 'Order steel',
              planned_start: '2026-03-02',
              linked: false,
              chained: false,
            },
          ],
          left_undated: [],
          unplaceable: [],
          recalculation_enqueued: true,
        },
      }),
    });
  });
  return sent;
}

test('select undated tasks, place them, and read what happened', async ({ page }) => {
  const sent = await setup(page);
  await page.goto(BASE_URL);
  await openSheet(page);

  const section = page.getByRole('region', { name: 'Place by dependencies' });
  await expect(section).toBeVisible();
  await expect(section.getByText('2 tasks have no dependencies:')).toBeVisible();
  await expect(section.getByText('Survey site')).toBeVisible();

  await section.getByRole('radio', { name: 'Start them on the floor date' }).check();
  await section.getByLabel('Start no earlier than').fill('2026-03-02');
  await section.getByRole('button', { name: 'Place 2 tasks' }).click();

  await expect(section.getByRole('status')).toHaveText(
    'Placed 2 tasks from 2026-03-02. Dates update after the schedule recalculates.',
  );
  expect(sent).toHaveLength(1);
  const body = JSON.parse(sent[0]) as {
    place_by_dependencies: { task_ids: string[]; unlinked: string; floor_date: string };
  };
  expect(body.place_by_dependencies).toEqual({
    task_ids: ['u1', 'u2'],
    floor_date: '2026-03-02',
    unlinked: 'start_on_floor',
  });
});

test('a refused placement names the task and the reason', async ({ page }) => {
  await setup(page);
  await page.route(`**/api/v1/projects/${PROJECT_ID}/tasks/bulk/`, async (route) => {
    await route.fulfill({
      status: 207,
      contentType: 'application/json',
      body: JSON.stringify({
        applied: [],
        rejected: [],
        skipped: [],
        dependencies: { applied: [], rejected: [] },
        capabilities_denied: ['dependencies'],
        operation_id: null,
        can_undo: false,
        placement: {
          floor_date: '2026-03-02',
          unlinked: 'chain_in_list_order',
          placed: [],
          left_undated: [],
          unplaceable: [
            { id: 'u1', name: 'Survey site', code: 'chain_forbidden', message: 'm' },
            { id: 'u2', name: 'Order steel', code: 'chain_forbidden', message: 'm' },
          ],
          recalculation_enqueued: false,
        },
      }),
    });
  });
  await page.goto(BASE_URL);
  await openSheet(page);
  const section = page.getByRole('region', { name: 'Place by dependencies' });
  await section.getByRole('radio', { name: 'Chain them in list order' }).check();
  await section.getByRole('button', { name: 'Place 2 tasks' }).click();
  await expect(section.getByRole('status')).toContainText(
    'Not placed: Survey site (chaining needs the dependency permission)',
  );
});

test('committed work past sprint end asks for a reason and sends it on the retry', async ({
  page,
}) => {
  await setup(page);
  const bodies: unknown[] = [];
  const keys: (string | undefined)[] = [];
  await page.route(`**/api/v1/projects/${PROJECT_ID}/tasks/bulk/`, async (route) => {
    const request = route.request();
    bodies.push(request.postDataJSON());
    keys.push(request.headers()['idempotency-key']);
    const first = bodies.length === 1;
    await route.fulfill({
      status: 207,
      contentType: 'application/json',
      body: JSON.stringify({
        applied: [],
        rejected: [],
        skipped: [],
        dependencies: { applied: [], rejected: [] },
        capabilities_denied: [],
        operation_id: null,
        can_undo: !first,
        placement: {
          floor_date: '2026-03-02',
          unlinked: 'start_on_floor',
          placed: first
            ? [
                {
                  id: 'u2',
                  name: 'Order steel',
                  planned_start: '2026-03-02',
                  linked: false,
                  chained: false,
                },
              ]
            : [
                {
                  id: 'u1',
                  name: 'Survey site',
                  planned_start: '2026-03-02',
                  linked: false,
                  chained: false,
                },
              ],
          left_undated: [],
          unplaceable: first
            ? [{ id: 'u1', name: 'Survey site', code: 'slip_reason_required', message: 'm' }]
            : [],
          recalculation_enqueued: true,
        },
      }),
    });
  });
  await page.goto(BASE_URL);
  await openSheet(page);
  const section = page.getByRole('region', { name: 'Place by dependencies' });
  await section.getByRole('radio', { name: 'Start them on the floor date' }).check();
  await section.getByLabel('Start no earlier than').fill('2026-03-02');
  const reason = section.getByLabel('Reason for moving committed work later');
  await expect(reason).toHaveCount(0);

  await section.getByRole('button', { name: 'Place 2 tasks' }).click();
  await expect(section.getByRole('status')).toContainText(
    'Not placed: Survey site (moves committed work past the sprint end; add a reason)',
  );
  await expect(reason).toBeVisible();

  await reason.fill('Vendor slipped');
  await section.getByRole('button', { name: 'Place 2 tasks' }).click();
  await expect(section.getByRole('status')).toContainText('Placed 1 task from 2026-03-02.');
  await expect(reason).toHaveCount(0);

  expect(bodies).toHaveLength(2);
  const [firstBody, secondBody] = bodies as {
    place_by_dependencies: { slip_reason?: string };
  }[];
  expect(firstBody.place_by_dependencies).not.toHaveProperty('slip_reason');
  expect(secondBody.place_by_dependencies.slip_reason).toBe('Vendor slipped');
  expect(keys[0]).toBeTruthy();
  expect(keys[1]).toBeTruthy();
  expect(keys[1]).not.toBe(keys[0]);
});
