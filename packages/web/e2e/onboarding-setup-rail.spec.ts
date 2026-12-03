import { test, expect } from './fixtures/coverage';
import { DEFAULT_USER, setupApiMocks, setupCatchAll } from './fixtures/api-mocks';
import { setupAuth } from './fixtures/auth';

/**
 * First-run onboarding: setup rail shell, stage routing, and step 1 (workspace
 * profile). The server holds the stage, so the mocks are STATEFUL: the
 * onboarding row and `/auth/me/`'s derived `onboarding_required` both follow
 * the PATCHes the page makes, exactly as the real API does.
 */

type Page = import('@playwright/test').Page;
type Stage = 'workspace' | 'first_project' | 'invite';
type State = 'pending' | 'dismissed' | 'completed';

const pj = (data: unknown, status = 200) => ({
  status,
  contentType: 'application/json',
  body: JSON.stringify(data),
});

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
  methodology: 'AGILE',
  methodology_override_policy: 'suggest',
};

interface Captures {
  workspacePatches: Array<Record<string, unknown>>;
  onboardingPatches: Array<Record<string, unknown>>;
}

async function setup(
  page: Page,
  opts: { stage?: Stage; state?: State; failWorkspacePatch?: boolean } = {},
): Promise<Captures> {
  const server = { stage: opts.stage ?? 'workspace', state: opts.state ?? 'pending' };
  const captures: Captures = { workspacePatches: [], onboardingPatches: [] };
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page);
  await page.route('**/api/v1/auth/me/', (route) =>
    route.fulfill(pj({ ...DEFAULT_USER, onboarding_required: server.state === 'pending' })),
  );
  await page.route('**/api/v1/workspace/', async (route) => {
    if (route.request().method() === 'PATCH') {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      captures.workspacePatches.push(body);
      if (opts.failWorkspacePatch) {
        await route.fulfill(pj({ detail: 'nope' }, 500));
        return;
      }
      Object.assign(WORKSPACE, body);
    }
    await route.fulfill(pj(WORKSPACE));
  });
  await page.route('**/api/v1/workspace/onboarding/', async (route) => {
    if (route.request().method() === 'PATCH') {
      const body = route.request().postDataJSON() as { stage?: Stage; state?: State };
      captures.onboardingPatches.push(body);
      if (body.stage) server.stage = body.stage;
      if (body.state) server.state = body.state;
    }
    await route.fulfill(
      pj({
        state: server.state,
        stage: server.stage,
        completed_at: server.state === 'completed' ? '2026-12-02T00:00:00Z' : null,
      }),
    );
  });
  return captures;
}

test.describe('first-run onboarding rail', () => {
  test('landing redirects to /onboarding; Continue saves the profile and advances to stage 2', async ({
    page,
  }) => {
    const captures = await setup(page);
    await page.goto('/');
    await expect(page).toHaveURL(/\/onboarding$/);
    await expect(page.getByRole('heading', { name: 'Set up your workspace', level: 1 })).toBeVisible();
    const name = page.getByLabel('Workspace name');
    await expect(name).toHaveValue('TrueScope Aerospace');
    await expect(name).toBeFocused();
    // Footer and header controls clear the 44px touch floor (rule 5).
    for (const label of ['Continue', 'Set up later']) {
      const box = await page.getByRole('button', { name: label }).boundingBox();
      expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
    }
    await name.fill('Globex');
    await page.getByRole('radio', { name: /Hybrid/ }).check({ force: true });
    await page.getByRole('button', { name: 'Continue' }).click();

    await expect(page.getByRole('heading', { name: 'Start your first project', level: 1 })).toBeVisible();
    expect(captures.workspacePatches).toEqual([{ name: 'Globex', methodology: 'HYBRID' }]);
    expect(captures.onboardingPatches).toEqual([{ stage: 'first_project' }]);
    const rail = page.getByRole('complementary', { name: 'Setup progress' });
    await expect(rail.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '67');
    await expect(page.getByText('Step 2 of 3', { exact: true })).toBeVisible();
  });

  test('resumes on the stage the server stored, and Open my workspace completes setup', async ({
    page,
  }) => {
    const captures = await setup(page, { stage: 'invite' });
    await page.goto('/onboarding');
    await expect(page.getByRole('heading', { name: 'Invite your team', level: 1 })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Skip for now' })).toBeVisible();
    await page.getByRole('button', { name: 'Open my workspace' }).click();
    await expect(page).toHaveURL(/\/me\/work/);
    expect(captures.onboardingPatches).toEqual([{ state: 'completed' }]);
  });

  test('Set up later dismisses setup and leaves for the app', async ({ page }) => {
    const captures = await setup(page);
    await page.goto('/onboarding');
    await page.getByRole('button', { name: 'Set up later' }).click();
    await expect(page).toHaveURL(/\/me\/work/);
    expect(captures.onboardingPatches).toEqual([{ state: 'dismissed' }]);
  });

  test('a deep link is never hijacked into setup', async ({ page }) => {
    await setup(page);
    await page.goto('/me/work');
    await expect(page).toHaveURL(/\/me\/work/);
  });

  test('a failed save shows an alert, keeps the typed name, and does not advance', async ({
    page,
  }) => {
    const captures = await setup(page, { failWorkspacePatch: true });
    await page.goto('/onboarding');
    const name = page.getByLabel('Workspace name');
    await name.fill('Globex');
    await page.getByRole('button', { name: 'Continue' }).click();
    await expect(page.getByRole('alert')).toContainText(/couldn.t save/i);
    await expect(name).toHaveValue('Globex');
    await expect(page.getByRole('heading', { name: 'Set up your workspace', level: 1 })).toBeVisible();
    expect(captures.onboardingPatches).toEqual([]);
  });
});
