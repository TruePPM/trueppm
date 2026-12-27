import { test, expect, type Page } from './fixtures/coverage';
import { expectNoA11yViolations, setupApiMocks, setupAuth, setupCatchAll } from './fixtures';
import { DEFAULT_USER } from './fixtures/api-mocks';
import { pinFixtureClock } from './fixtures/fixture-clock';

/**
 * Project settings › Budget (#4810). The cost read is stateful: the page refetches it
 * after a save, so a fixed answer would put the old budget back.
 */

const PID = 'e2e-budget-00000000-0000-0000-0000-000000004810';

const NO_RUN = {
  available: false,
  reason: 'no_simulation',
  as_of: null,
  n_simulations: null,
  stale: false,
};

async function open(page: Page, { role = 300, missing = 0 } = {}) {
  await setupAuth(page);
  await pinFixtureClock(page);
  await setupCatchAll(page);
  await setupApiMocks(page, {
    tasks: [],
    user: { ...DEFAULT_USER, workspace_role: 300, can_access_admin_settings: true },
  });
  const seen = {
    shares: false,
    budget: null as string | null,
    patches: [] as unknown[],
    costReads: 0,
  };
  const json = (body: unknown) => ({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify(body),
  });
  const detail = {
    id: PID,
    name: 'Budget Project',
    description: '',
    start_date: '2026-01-01',
    calendar: null,
    methodology: 'WATERFALL',
    effective_methodology: 'WATERFALL',
    health: 'AUTO',
    my_role: role,
  };
  await page.route(`**/api/v1/projects/${PID}/`, async (r) => {
    if (r.request().method() === 'PATCH') {
      const body = r.request().postDataJSON() as {
        budget?: string | null;
        show_cost_on_share_links?: boolean;
      };
      seen.patches.push(body);
      if (body.budget !== undefined) seen.budget = body.budget && `${body.budget}.00`;
      seen.shares = body.show_cost_on_share_links ?? seen.shares;
    }
    await r.fulfill(json({ ...detail, show_cost_on_share_links: seen.shares }));
  });
  await page.route(`**/api/v1/projects/${PID}/members/**`, (r) =>
    r.fulfill(json([{ id: 'self', role }])),
  );
  await page.route(`**/api/v1/projects/${PID}/cost/`, (r) => {
    seen.costReads += 1;
    return r.fulfill(
      json({
        project_id: PID,
        currency: 'USD',
        as_of: '2026-11-20T09:12:00Z',
        budget: seen.budget,
        actual: '96100.50',
        actual_cost: '121000.75',
        expenses_to_date: '7300.25',
        cost_computable: missing === 0,
        missing_rate_count: missing,
        cost_people_count: 12,
        logged_hours: '1240.00',
        priced_hours: '1240.00',
        unpriced_hours: '0.00',
        cost_variance: { available: false, reason: 'no_budget' },
        p50_cost: NO_RUN,
        p80_cost: NO_RUN,
        p80_cost_vs_budget: { available: false, reason: 'no_budget' },
        by_role: [],
        definitions: {},
      }),
    );
  });
  await page.goto(`/projects/${PID}/settings?ff=shell_v2#budget`);
  await expect(page.getByRole('heading', { name: 'Budget', exact: true })).toBeVisible({
    timeout: 10_000,
  });
  return seen;
}

test.describe('project settings: Budget (#4810)', () => {
  test('sets a budget through the save bar', async ({ page }, testInfo) => {
    const seen = await open(page);
    const input = page.getByRole('textbox', { name: 'Budget in USD' });
    await expect(input).toHaveValue('');
    await expect(page.getByTestId('budget-actual')).toHaveText('$121,000.75');
    await input.fill('394000');
    await expect(page.getByText('Unsaved changes in Budget')).toBeVisible();
    await page.getByRole('button', { name: /Save changes/ }).click();
    await expect.poll(() => seen.patches).toEqual([{ budget: '394000' }]);
    await expect(page.getByText('Unsaved changes in Budget')).toHaveCount(0);
    await expect(input).toHaveValue('394000');
    await expectNoA11yViolations(page, testInfo);
  });

  test('cost on share links is off until it is switched on and saved', async ({
    page,
  }, testInfo) => {
    const seen = await open(page);
    const toggle = page.getByRole('switch', { name: 'Show cost on share links' });
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    await toggle.click();
    expect(seen.patches).toEqual([]);
    await page.getByRole('button', { name: /Save changes/ }).click();
    await expect.poll(() => seen.patches).toEqual([{ show_cost_on_share_links: true }]);
    await expect(page.getByText('Unsaved changes in Budget')).toHaveCount(0);
    await expect(toggle).toHaveAttribute('aria-checked', 'true');
    await expect(
      page.getByText(/anyone holding a status-update link that shows cost/),
    ).toBeVisible();
    await expectNoA11yViolations(page, testInfo);
  });

  test('a malformed amount is refused beside the field', async ({ page }) => {
    const seen = await open(page);
    await page.getByRole('textbox', { name: 'Budget in USD' }).fill('394,000');
    await page.getByRole('button', { name: /Save changes/ }).click();
    await expect(
      page.getByText('Enter an amount without commas, such as 250000 or 250000.50.', {
        exact: true,
      }),
    ).toBeVisible();
    expect(seen.patches).toEqual([]);
  });

  test('missing rates: the actual cost gives way to the fix', async ({ page }) => {
    await open(page, { missing: 9 });
    await expect(page.getByTestId('not-computable')).toContainText(
      'no cost rates are set for 9 of 12 people',
    );
    await expect(page.getByTestId('budget-actual')).toHaveCount(0);
  });

  test('a workspace admin below project Admin gets the reason, not a refused request', async ({
    page,
  }) => {
    const seen = await open(page, { role: 100 });
    await expect(
      page.getByText(/Only this project’s Project Managers and Project Admins/),
    ).toBeVisible();
    expect(seen.costReads).toBe(0);
  });
});
