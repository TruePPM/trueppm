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
  bulkPosts: Array<{ invites: Array<{ email: string; role: number }> }>;
  linkPosts: number;
}

const NO_LINK = {
  active: false,
  role: 'Member',
  created_at: null,
  expires_at: null,
  redemption_count: 0,
  max_redemptions: 0,
};

function invitedRow(email: string, role: number) {
  return {
    email,
    outcome: 'invited',
    invite: {
      id: `inv-${email}`,
      email,
      role: role === 300 ? 'Admin' : 'Member',
      role_value: role,
      status: 'pending',
      invited_by: 'KH',
      created_at: '2026-12-02T00:00:00Z',
      expires_at: '2026-12-09T00:00:00Z',
      accepted_at: null,
      accepted_by: null,
    },
  };
}

async function setup(
  page: Page,
  opts: { stage?: Stage; state?: State; failWorkspacePatch?: boolean; signedOut?: boolean } = {},
): Promise<Captures> {
  const server = { stage: opts.stage ?? 'workspace', state: opts.state ?? 'pending' };
  const captures: Captures = {
    workspacePatches: [],
    onboardingPatches: [],
    bulkPosts: [],
    linkPosts: 0,
  };
  let link: Record<string, unknown> = { ...NO_LINK };
  if (!opts.signedOut) await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page);
  await page.route('**/api/v1/auth/me/', (route) =>
    route.fulfill(
      pj({
        ...DEFAULT_USER,
        // The Owner: only the Owner is offered the Admin invite role.
        workspace_role: 400,
        onboarding_required: server.state === 'pending',
      }),
    ),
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
  await page.route('**/api/v1/workspace/invite-link/', async (route) => {
    if (route.request().method() === 'POST') {
      captures.linkPosts += 1;
      link = {
        ...NO_LINK,
        active: true,
        created_at: '2026-12-02T00:00:00Z',
        expires_at: '2026-12-09T00:00:00Z',
        max_redemptions: 50,
      };
      await route.fulfill(pj({ ...link, token: 'tok_e2e_link' }, 201));
      return;
    }
    await route.fulfill(pj(link));
  });
  await page.route('**/api/v1/workspace/invites/bulk/', async (route) => {
    const body = route.request().postDataJSON() as Captures['bulkPosts'][number];
    captures.bulkPosts.push(body);
    await route.fulfill(pj({ results: body.invites.map((r) => invitedRow(r.email, r.role)) }));
  });
  return captures;
}

test.describe('first-run onboarding rail', () => {
  test('a password sign-in on a workspace still in setup lands on /onboarding', async ({
    page,
  }) => {
    // The admin's first sign-in on a fresh install goes through the login form,
    // never through `/`, so the redirect has to happen on the sign-in path too.
    await setup(page, { signedOut: true });
    await page.route('**/api/v1/auth/token/', (route) =>
      route.fulfill(pj({ access: 'mock-access-token' })),
    );
    await page.goto('/login');
    await page.getByLabel('Email').fill('admin@example.com');
    await page.getByLabel('Password', { exact: true }).fill('correct-password');
    await page.getByRole('button', { name: 'Sign in' }).click();

    await expect(page).toHaveURL(/\/onboarding$/);
    await expect(
      page.getByRole('heading', { name: 'Set up your workspace', level: 1 }),
    ).toBeVisible();
  });

  test('landing redirects to /onboarding; Continue saves the profile and advances to stage 2', async ({
    page,
  }) => {
    const captures = await setup(page);
    await page.goto('/');
    await expect(page).toHaveURL(/\/onboarding$/);
    await expect(
      page.getByRole('heading', { name: 'Set up your workspace', level: 1 }),
    ).toBeVisible();
    const name = page.getByLabel('Workspace name');
    await expect(name).toHaveValue('TrueScope Aerospace');
    await expect(name).toBeFocused();
    // The rail carries the brand lockup over the grid texture (#5248). The
    // texture is CSS only, so a real browser is the one place it can be checked.
    const setupRail = page.getByRole('complementary', { name: 'Setup progress' });
    await expect(setupRail.getByRole('img', { name: 'TruePPM' })).toBeVisible();
    await expect(setupRail).toHaveCSS('background-image', /linear-gradient/);
    // Footer and header controls clear the 44px touch floor (rule 5).
    for (const label of ['Continue', 'Set up later']) {
      const box = await page.getByRole('button', { name: label }).boundingBox();
      expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
    }
    await name.fill('Globex');
    await page.getByRole('radio', { name: /Hybrid/ }).check({ force: true });
    await page.getByRole('button', { name: 'Continue' }).click();

    await expect(
      page.getByRole('heading', { name: 'Start your first project', level: 1 }),
    ).toBeVisible();
    expect(captures.workspacePatches).toEqual([{ name: 'Globex', methodology: 'HYBRID' }]);
    expect(captures.onboardingPatches).toEqual([{ stage: 'first_project' }]);
    const rail = page.getByRole('complementary', { name: 'Setup progress' });
    await expect(rail.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '67');
    await expect(page.getByRole('main').getByText('Step 2 of 3', { exact: true })).toBeVisible();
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
    expect(captures.bulkPosts).toEqual([]);
  });

  test('step 3 sends the typed invites, then Open my workspace completes setup', async ({
    page,
  }) => {
    const captures = await setup(page, { stage: 'invite' });
    await page.goto('/onboarding');
    await page.getByRole('textbox', { name: 'Email 1' }).fill('ana@example.com');
    await page.getByRole('button', { name: '+ Add another' }).click();
    await page.getByRole('textbox', { name: 'Email 2' }).fill('raj@example.com');
    await page.getByRole('combobox', { name: 'Role 2' }).selectOption('300');
    for (const label of ['+ Add another', 'Create invite link', 'Skip for now']) {
      const box = await page.getByRole('button', { name: label }).boundingBox();
      expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
    }
    await page.getByRole('button', { name: 'Open my workspace' }).click();
    await expect(page).toHaveURL(/\/me\/work/);
    expect(captures.bulkPosts).toEqual([
      {
        invites: [
          { email: 'ana@example.com', role: 100 },
          { email: 'raj@example.com', role: 300 },
        ],
      },
    ]);
    expect(captures.onboardingPatches).toEqual([{ state: 'completed' }]);
  });

  test('Skip for now finishes setup and sends nothing typed', async ({ page }) => {
    const captures = await setup(page, { stage: 'invite' });
    await page.goto('/onboarding');
    await page.getByRole('textbox', { name: 'Email 1' }).fill('ana@example.com');
    await page.getByRole('button', { name: 'Skip for now' }).click();
    await expect(page).toHaveURL(/\/me\/work/);
    expect(captures.bulkPosts).toEqual([]);
    expect(captures.onboardingPatches).toEqual([{ state: 'completed' }]);
  });

  test('Create invite link shows a copyable link with the token in the fragment', async ({
    page,
  }) => {
    const captures = await setup(page, { stage: 'invite' });
    await page.goto('/onboarding');
    await page.getByRole('button', { name: 'Create invite link' }).click();
    const field = page.getByRole('textbox', { name: 'Invite link' });
    await expect(field).toHaveValue(/\/join#tok_e2e_link$/);
    await expect(page.getByRole('button', { name: 'Copy', exact: true })).toBeVisible();
    expect(captures.linkPosts).toBe(1);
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
    await expect(
      page.getByRole('heading', { name: 'Set up your workspace', level: 1 }),
    ).toBeVisible();
    expect(captures.onboardingPatches).toEqual([]);
  });
});

test.describe('join page for a shared invite link', () => {
  async function mockRedeem(page: Page, status: number) {
    const bodies: Array<Record<string, unknown>> = [];
    await setupCatchAll(page);
    await page.route('**/api/v1/workspace/invites/accept/link/', async (route) => {
      bodies.push(route.request().postDataJSON() as Record<string, unknown>);
      await route.fulfill(
        status === 202
          ? pj(
              {
                queued: true,
                detail: 'If that address can join, an invitation is on its way to it.',
              },
              202,
            )
          : pj({ detail: 'This invite link is invalid or has expired.' }, 400),
      );
    });
    return bodies;
  }

  test('posts the fragment token and email, then says to check email', async ({ page }) => {
    const bodies = await mockRedeem(page, 202);
    await page.goto('/join#tok_shared');
    await page.getByLabel('Email').fill('new@example.com');
    await page.getByRole('button', { name: 'Send me an invite' }).click();
    await expect(page.getByRole('main').getByRole('status')).toContainText('Check your email');
    expect(bodies).toEqual([{ token: 'tok_shared', email: 'new@example.com' }]);
  });

  test('a dead link says so', async ({ page }) => {
    await mockRedeem(page, 400);
    await page.goto('/join#tok_dead');
    await page.getByLabel('Email').fill('new@example.com');
    await page.getByRole('button', { name: 'Send me an invite' }).click();
    await expect(page.getByRole('main').getByRole('alert')).toContainText('invalid or has expired');
  });
});
