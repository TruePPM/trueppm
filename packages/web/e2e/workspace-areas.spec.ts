import { test, expect, type Locator } from './fixtures/coverage';
import { setupAuth } from './fixtures/auth';
import { setupCatchAll } from './fixtures/api-mocks';

/**
 * Workspace area switches (ADR-1460, #4888): an admin turns an area off under
 * Settings → Areas, its navigation leaves, and a direct link explains why.
 */

type Page = import('@playwright/test').Page;

const WORKSPACE = {
  name: 'TrueScope Aerospace',
  subdomain: 'truescope',
  timezone: 'America/Los_Angeles',
  fiscal_year_start_month: 1,
  fiscal_year_start_day: 1,
  fiscal_year_start_display: 'January 1',
  work_week: [true, true, true, true, true, false, false],
  default_project_view: 'Board',
  allow_guests: true,
  public_sharing: false,
  public_sharing_override_policy: 'suggest',
  iteration_label: 'Sprint',
  iteration_label_override_policy: 'suggest',
  mc_history_enabled: true,
  mc_history_retention_cap: 100,
  mc_history_attribution_audience: 'admin_owner',
  mc_history_override_policy: 'suggest',
  near_critical_threshold_days: 10,
  mcp_enabled: true,
};

const FIELDS = {
  agile: 'agile_enabled',
  resources: 'resources_enabled',
  time_cost: 'time_cost_enabled',
  agents: 'mcp_enabled',
} as const;

async function setup(page: Page, on: Record<string, boolean>) {
  const patches: Record<string, unknown>[] = [];
  await setupAuth(page);
  await setupCatchAll(page);
  await page.route('**/api/v1/auth/me/', (r) =>
    r.fulfill({
      json: {
        id: 'u1',
        username: 'alice',
        display_name: 'Alice',
        initials: 'AL',
        email: 'alice@truescope.io',
        can_access_admin_settings: true,
        workspace_role: 300,
      },
    }),
  );
  // Stateful, so the refetch after a save shows what was saved.
  await page.route('**/api/v1/workspace/', async (r) => {
    if (r.request().method() === 'PATCH') {
      const body = r.request().postDataJSON() as Record<string, unknown>;
      patches.push(body);
      for (const [key, field] of Object.entries(FIELDS)) {
        if (typeof body[field] === 'boolean') on[key] = body[field];
      }
    }
    await r.fulfill({
      json: {
        ...WORKSPACE,
        capabilities: Object.keys(FIELDS).map((key) => ({
          key,
          enabled: on[key] ?? true,
          enforced: key === 'agents',
          changed_by: null,
          changed_at: null,
        })),
      },
    });
  });
  return patches;
}

/** The account menu, shell v2's one route to the Timesheet. */
async function openAccountMenu(page: Page): Promise<Locator> {
  await page.getByRole('button', { name: /^Account/ }).click();
  const menu = page.getByRole('dialog', { name: 'User menu' });
  await expect(menu.getByRole('link', { name: 'My Work' })).toBeVisible();
  return menu;
}

test.describe('Workspace area switches', () => {
  test('an admin turns Time & cost off and the timesheet link leaves', async ({ page }) => {
    const patches = await setup(page, {});
    await page.goto('/settings#areas');

    const toggle = page.getByRole('switch', { name: 'Time & cost area' });
    await expect(toggle).toHaveAttribute('aria-checked', 'true');
    const menu = await openAccountMenu(page);
    await expect(menu.getByRole('link', { name: 'Timesheet' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    await openAccountMenu(page);
    await expect(menu.getByRole('link', { name: 'Timesheet' })).toHaveCount(0);
    expect(patches).toEqual([{ time_cost_enabled: false }]);
  });

  test('a direct link into an off area explains itself', async ({ page }) => {
    await setup(page, { time_cost: false });
    await page.goto('/me/timesheet');

    await expect(
      page.getByRole('heading', { name: 'Time & cost is off in TrueScope Aerospace' }),
    ).toBeVisible();
    await expect(page.getByRole('link', { name: 'Manage areas' })).toBeVisible();
    const menu = await openAccountMenu(page);
    await expect(menu.getByRole('link', { name: 'Timesheet' })).toHaveCount(0);
  });

  test('turning off an area with data shows the counts and echoes the stamp', async ({ page }) => {
    const patches = await setup(page, {});
    // Registered last, so it wins: refuse the first save the way the server does.
    let refused = false;
    await page.route('**/api/v1/workspace/', async (r) => {
      if (r.request().method() !== 'PATCH' || refused) return r.fallback();
      refused = true;
      await r.fulfill({
        status: 400,
        json: {
          code: 'counts_required',
          detail: 'This hides data. Send counts_as_of back to confirm.',
          counts: { time_cost: { time_entries: 4 } },
          counts_as_of: 'stamp-1',
        },
      });
    });
    await page.goto('/settings#areas');

    await page.getByRole('switch', { name: 'Time & cost area' }).click();
    await expect(page.getByText('time entries: 4', { exact: false })).toBeVisible();
    await page.getByRole('button', { name: 'Turn Time & cost off' }).click();

    await expect(page.getByRole('switch', { name: 'Time & cost area' })).toHaveAttribute(
      'aria-checked',
      'false',
    );
    expect(patches).toEqual([{ time_cost_enabled: false, counts_as_of: 'stamp-1' }]);
  });
});
