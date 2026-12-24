import { test, expect, type Page } from './fixtures/coverage';
import { setupApiMocks, setupAuth, setupCatchAll } from './fixtures';
import { DEFAULT_USER } from './fixtures/api-mocks';
import { expectNoA11yViolationsBothThemes } from './fixtures/a11y';
import { pinFixtureClock } from './fixtures/fixture-clock';

/**
 * Expenses on the shell v2 project Overview (#4905). The list is one live store: the page
 * refetches it after every write, so a fixed answer would undo what the test just did.
 */

const PID = 'e2e-expenses-00000000-0000-0000-0000-000000004905';
const RENTAL = '00000000-0000-0000-0000-0000000000e1';

type Row = Record<string, unknown> & { id: string };

const NO_RUN = {
  available: false,
  reason: 'no_simulation',
  as_of: null,
  n_simulations: null,
  stale: false,
};

function row(id: string, fields: Record<string, unknown>): Row {
  return {
    id,
    project: PID,
    task: null,
    category: 'other',
    kind: 'one_time',
    amount: '0.00',
    date: null,
    start: null,
    end: null,
    cadence: '',
    note: '',
    created_at: '2026-11-20T09:12:00Z',
    updated_at: '2026-11-20T09:12:00Z',
    ...fields,
  };
}

async function open(page: Page, { refuse = false } = {}) {
  await setupAuth(page);
  await pinFixtureClock(page);
  await setupCatchAll(page);
  await setupApiMocks(page, {
    tasks: [{ id: 't9', project: PID, name: 'Pour foundation' }],
    user: { ...DEFAULT_USER, workspace_role: 300 },
  });
  const json = (body: unknown, status = 200) => ({
    status,
    contentType: 'application/json',
    body: JSON.stringify(body),
  });
  const empty = { count: 0, next: null, previous: null, results: [] };
  const store: Row[] = [
    row(RENTAL, { category: 'rental', amount: '800.00', date: '2026-11-02', note: 'Crane' }),
  ];
  const writes: { method: string; body: unknown }[] = [];
  // Not a sum of the store: the page must show what the server says, not add rows up.
  let toDate = '7300.25';

  await page.route('**/api/v1/programs/', (r) => r.fulfill(json(empty)));
  await page.route(`**/api/v1/projects/${PID}/`, (r) =>
    r.fulfill(
      json({
        id: PID,
        name: 'Expenses Project',
        description: '',
        start_date: '2026-01-01',
        calendar: 'default',
        health: 'AUTO',
      }),
    ),
  );
  await page.route(`**/api/v1/projects/${PID}/members/**`, (r) =>
    r.fulfill(json([{ id: 'self', role: 300 }])),
  );
  await page.route(`**/api/v1/projects/${PID}/overview/`, (r) =>
    r.fulfill(
      json({ critical_task_count: 0, total_tasks: 1, complete_tasks: 0, next_milestone: null }),
    ),
  );
  await page.route(`**/api/v1/projects/${PID}/monte-carlo/latest/`, (r) =>
    r.fulfill(json({ detail: 'No simulation result available.' }, 404)),
  );
  await page.route(`**/api/v1/projects/${PID}/baselines/`, (r) => r.fulfill(json(empty)));
  await page.route(`**/api/v1/projects/${PID}/status-updates/**`, (r) => r.fulfill(json(empty)));
  await page.route(`**/api/v1/projects/${PID}/cost/`, (r) =>
    r.fulfill(
      json({
        project_id: PID,
        currency: 'USD',
        as_of: '2026-11-20T09:12:00Z',
        budget: null,
        actual: '0.00',
        actual_cost: toDate,
        expenses_to_date: toDate,
        cost_computable: true,
        missing_rate_count: 0,
        cost_people_count: 1,
        logged_hours: '0.00',
        priced_hours: '0.00',
        unpriced_hours: '0.00',
        cost_variance: { available: false, reason: 'no_budget' },
        p50_cost: NO_RUN,
        p80_cost: NO_RUN,
        p80_cost_vs_budget: { available: false, reason: 'no_budget' },
        by_role: [],
        definitions: {},
      }),
    ),
  );
  await page.route(`**/api/v1/projects/${PID}/expenses/**`, async (r) => {
    const method = r.request().method();
    if (method === 'GET') {
      await r.fulfill(json({ ...empty, count: store.length, results: store }));
      return;
    }
    const body = method === 'DELETE' ? null : (r.request().postDataJSON() as object);
    writes.push({ method, body });
    if (refuse) {
      await r.fulfill(json({ detail: 'This project is archived.' }, 403));
      return;
    }
    toDate = '9999.75';
    const id = r.request().url().split('/').at(-2) ?? '';
    const at = store.findIndex((e) => e.id === id);
    if (method === 'POST') {
      const added = row('00000000-0000-0000-0000-0000000000e2', { ...body });
      store.push(added);
      await r.fulfill(json(added, 201));
    } else if (method === 'PATCH') {
      store[at] = { ...store[at], ...body };
      await r.fulfill(json(store[at]));
    } else {
      store.splice(at, 1);
      await r.fulfill({ status: 204 });
    }
  });
  await page.goto(`/projects/${PID}/overview?ff=shell_v2`);
  const panel = page.getByRole('region', { name: 'Expenses' });
  await expect(panel.getByText('Crane')).toBeVisible({ timeout: 10_000 });
  return { panel, writes };
}

test.describe('project expenses (#4905)', () => {
  test('add a recurring expense, edit it, then delete the other one', async ({
    page,
  }, testInfo) => {
    const { panel, writes } = await open(page);
    await expect(page.getByTestId('overview2-cost-totals')).toContainText('$7,300.25');

    await panel.getByRole('button', { name: 'Add expense' }).click();
    const dialog = page.getByRole('dialog', { name: 'Add expense' });
    await dialog.getByLabel('Category').selectOption('Cloud');
    await dialog.getByRole('radio', { name: 'Recurring' }).check();
    await dialog.getByLabel('Amount each time (USD)').fill('1200');
    await dialog.getByLabel('First date').fill('2027-01-01');
    await dialog.getByLabel('Last date').fill('2027-12-31');
    await dialog.getByLabel('Task (optional)').selectOption('Pour foundation');
    await expectNoA11yViolationsBothThemes(page, testInfo);
    await dialog.getByRole('button', { name: 'Save expense' }).click();
    await expect(dialog).toHaveCount(0);
    const added = panel.getByRole('listitem').filter({ hasText: 'Cloud' });
    await expect(added).toContainText('$1,200.00 each month');
    await expect(added).toContainText('Task: Pour foundation');
    await expect(page.getByTestId('overview2-cost-totals')).toContainText('$9,999.75');

    await added.getByRole('button', { name: /^Edit Cloud/ }).click();
    const edit = page.getByRole('dialog', { name: 'Edit expense' });
    await edit.getByLabel('Amount each time (USD)').fill('1300');
    await edit.getByRole('button', { name: 'Save expense' }).click();
    await expect(added).toContainText('$1,300.00');

    await panel.getByRole('button', { name: 'Delete Rental, Crane' }).click();
    await page.getByRole('button', { name: 'Delete expense' }).click();
    await expect(panel.getByText('Crane')).toHaveCount(0);
    await expect(panel.getByRole('button', { name: 'Add expense' })).toBeFocused();
    expect(writes.map((w) => w.method)).toEqual(['POST', 'PATCH', 'DELETE']);
    expect(writes[1].body).toEqual({ amount: '1300' });
    await expectNoA11yViolationsBothThemes(page, testInfo);
  });

  test('a refused save keeps the form and says why', async ({ page }) => {
    const { panel } = await open(page, { refuse: true });
    await panel.getByRole('button', { name: 'Edit Rental, Crane' }).click();
    const dialog = page.getByRole('dialog', { name: 'Edit expense' });
    await dialog.getByLabel('Amount (USD)').fill('900');
    await dialog.getByRole('button', { name: 'Save expense' }).click();
    await expect(dialog.getByRole('alert')).toContainText('This project is archived.');
    await expect(dialog.getByLabel('Amount (USD)')).toHaveValue('900');
  });

  test('phone: rows and the dialog fit 360px, with 44px targets', async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 740 });
    const { panel } = await open(page);
    for (const name of ['Add expense', 'Edit Rental, Crane', 'Delete Rental, Crane']) {
      const box = await panel.getByRole('button', { name }).boundingBox();
      expect(box?.height ?? 0, name).toBeGreaterThanOrEqual(44);
    }
    await panel.getByRole('button', { name: 'Add expense' }).click();
    await expect(page.getByRole('button', { name: 'Save expense' })).toBeInViewport();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      ),
    ).toBeLessThanOrEqual(0);
  });
});
