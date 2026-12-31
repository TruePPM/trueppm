import { test, expect, type Locator, type Page } from './fixtures/coverage';
import { setupCatchAll } from './fixtures/api-mocks';
import { statusSlot } from './fixtures/shell2';
import { delayRoute } from './fixtures/cold-load';

/**
 * Workspace settings — General, Members, and Groups pages.
 *
 * Golden path + one empty/error state per page.  All API calls are intercepted
 * via page.route() so no running backend is required.
 */

const pj = (data: unknown) => JSON.stringify(data);
// A single-page DRF envelope — /workspace/members/ is cursor-paginated (#1317),
// and the page fetches it via fetchAllPages (reads .results, follows .next).
const pjPage = (results: unknown[]) => JSON.stringify({ results, next: null });

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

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
  // Public-sharing cascade policy (ADR-0135, #978 / #2014) — the General page
  // renders "may override" vs the Enterprise ENFORCE lock seeded from this.
  public_sharing_override_policy: 'suggest',
  // Iteration-label cascade (ADR-0116, #1106) — the real /workspace/ payload always
  // carries these; without them IterationLabelField crashes on `value.trim()`.
  iteration_label: 'Sprint',
  iteration_label_override_policy: 'suggest',
  // Forecast-history config (ADR-0144, issue 1232) — the workspace root is non-null,
  // so the General page renders plain (non-inheritable) controls seeded from these.
  mc_history_enabled: true,
  mc_history_retention_cap: 100,
  mc_history_attribution_audience: 'admin_owner',
  mc_history_override_policy: 'suggest',
  // Near-critical threshold (working days) — the real /workspace/ payload always
  // carries it; without it the page seeds "undefined", which fails validation and
  // makes Save a no-op.
  near_critical_threshold_days: 10,
};

// The wire spelling of MCAttributionAudience (#2841) — Django TextChoices values,
// lowercase. The TS union carried SCREAMING_CASE, which the serializer 400s.
const MC_AUDIENCE_WIRE_VALUES: readonly string[] = ['admin_owner', 'scheduler_plus', 'none'];

const MEMBER = {
  id: 'u1',
  name: 'Alice Khoury',
  initials: 'AK',
  color: '#3E8C6D',
  email: 'alice@truescope.io',
  role: 'Admin',
  role_value: 300,
  groups: ['Leadership'],
  project_count: 5,
  last_active: '2h ago',
  status: 'active',
  sso: true,
  two_fa: true,
  availability_percent: 100,
  availability_effective_from: null,
  availability_effective_to: null,
  availability_notes: '',
};

const INVITE = {
  id: 'inv-1',
  email: 'bob@example.com',
  role: 'Member',
  role_value: 100,
  status: 'pending',
  invited_by: 'AK',
  created_at: '2026-05-20T10:00:00Z',
  expires_at: '2026-06-20T10:00:00Z',
};

const GROUP = {
  id: 'grp-1',
  name: 'Avionics',
  description: 'Flight computer and firmware',
  lead: 'AK',
  lead_user_id: 'u1',
  member_count: 1,
  members: [{ id: 'u1', name: 'Alice Khoury', initials: 'AK', color: '#3E8C6D' }],
  // #2253: project links now carry id + conferred role (not bare name strings).
  projects: [
    { id: 'p-orion', name: 'Orion', role: 100, role_label: 'Team Member' },
    { id: 'p-artemis', name: 'Artemis IV', role: 300, role_label: 'Project Manager' },
  ],
};

// A workspace member NOT yet in the group above — the only addable option in the
// Manage drawer's member picker (Alice/u1 is already a member).
const OTHER_MEMBER = {
  id: 'u2',
  name: 'Bob Stone',
  initials: 'BS',
  color: '#C17A10',
  email: 'bob@truescope.io',
  role: 'Team Member',
  role_value: 100,
  groups: [],
  project_count: 0,
  last_active: '1d ago',
  status: 'active',
  sso: false,
  two_fa: false,
};

// Projects the drawer's grant picker reads (/projects/). Orion + Artemis are
// already linked, so only Gemini is grantable.
const DRAWER_PROJECTS = [
  { id: 'p-orion', name: 'Orion', start_date: '2026-01-01', calendar: 'c1' },
  { id: 'p-artemis', name: 'Artemis IV', start_date: '2026-01-01', calendar: 'c1' },
  { id: 'p-gemini', name: 'Gemini', start_date: '2026-01-01', calendar: 'c1' },
];

// ---------------------------------------------------------------------------
// Common setup
// ---------------------------------------------------------------------------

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

  // Catch-all — prevents unmocked requests from 401ing into the session-expired loop.
  // Shared 404 catch-all (issue 1513): unmocked endpoints 404 loudly instead of
  // being masked by a permissive 200-list body (the #1190 flake class).
  await setupCatchAll(page);

  await page.route('**/api/v1/auth/me/', (r) =>
    r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: pj({
        id: 'u1',
        username: 'alice',
        display_name: 'Alice',
        initials: 'AL',
        email: 'alice@truescope.io',
        // Workspace admin — the threshold RequireWorkspaceAdmin gates on (#2012).
        can_access_admin_settings: true,
        workspace_role: 300,
        // Also the install operator so RateLimitDisabledBanner's health fetch
        // fires (#4219: the fetch is gated on is_workspace_operator, a NARROWER
        // population than can_access_admin_settings — a plain workspace Admin is
        // not enough). The System-group tests below depend on this to exercise
        // both the enabled and disabled rate-limiting states.
        is_workspace_operator: true,
      }),
    }),
  );

  await page.route('**/api/v1/projects/', (r) =>
    r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: pj({ count: 0, next: null, previous: null, results: [] }),
    }),
  );
}

// ---------------------------------------------------------------------------
// Workspace General page
// ---------------------------------------------------------------------------

test.describe('Workspace General page', () => {
  test('rail filter deep-links to the purge schedule, not the section top (#2324)', async ({
    page,
  }) => {
    await setup(page);
    await page.route('**/api/v1/health/retention/', (r) =>
      r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          policies: [],
          schedule: {
            frequency: 'daily',
            time_of_day_utc: '02:00:00',
            day_of_week: null,
            on_failure: 'continue',
          },
          runs: [],
        }),
      }),
    );
    await page.goto('/settings');
    await page.getByRole('searchbox', { name: 'Filter settings sections' }).fill('purge schedule');
    await page
      .getByRole('list', { name: 'Matching settings in Retention & purge' })
      .getByRole('button', { name: 'Purge schedule' })
      .click();

    const block = page.locator('[data-settings-field="Purge schedule"]');
    await expect(block).toBeInViewport();
    await expect(block.locator(':focus')).toHaveCount(1);
    await expect(page).toHaveURL(/\/settings#retention$/);
  });

  test('golden path — shows workspace name and subdomain', async ({ page }) => {
    await setup(page);
    await page.route('**/api/v1/workspace/', (r) =>
      r.fulfill({ status: 200, contentType: 'application/json', body: pj(WORKSPACE) }),
    );

    await page.goto('/settings/general');

    await expect(page.getByRole('heading', { name: 'General' })).toBeVisible();
    // Wait for the input to be seeded from the API response
    await expect(page.locator('input[value="TrueScope Aerospace"]')).toBeVisible();
    await expect(page.getByText('truescope', { exact: true })).toBeVisible();
  });

  test('golden path — work-week toggles reflect loaded state', async ({ page }) => {
    await setup(page);
    await page.route('**/api/v1/workspace/', (r) =>
      r.fulfill({ status: 200, contentType: 'application/json', body: pj(WORKSPACE) }),
    );

    await page.goto('/settings/general');

    // Monday should be pressed (true), Saturday should not
    await expect(page.getByRole('button', { name: 'Monday' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(page.getByRole('button', { name: 'Saturday' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
  });

  test('forecast history — group renders seeded controls and the toggle flips (ADR-0144)', async ({
    page,
  }) => {
    await setup(page);
    let patchBody: Record<string, unknown> | undefined;
    await page.route('**/api/v1/workspace/', (r) => {
      if (r.request().method() === 'PATCH') {
        patchBody = r.request().postDataJSON();
        return r.fulfill({
          status: 200,
          contentType: 'application/json',
          body: pj({ ...WORKSPACE, mc_history_enabled: false }),
        });
      }
      return r.fulfill({ status: 200, contentType: 'application/json', body: pj(WORKSPACE) });
    });

    await page.goto('/settings/general');

    // The group renders, seeded from the workspace payload.
    await expect(page.getByRole('heading', { name: 'Forecast history' })).toBeVisible();
    const keepToggle = page.getByRole('switch', { name: 'Keep Monte Carlo run history' });
    await expect(keepToggle).toHaveAttribute('aria-checked', 'true');
    await expect(page.getByRole('spinbutton', { name: 'Run history limit' })).toHaveValue('100');
    await expect(page.getByRole('combobox', { name: 'Run attribution visible to' })).toHaveValue(
      'admin_owner',
    );

    // The workspace-only override policy renders the Lock option as a disabled
    // affordance; it is omitted in community (rule 231).
    await expect(page.getByRole('radio', { name: /Lock workspace-wide/i })).toHaveCount(0);

    // Flipping the toggle arms the save bar and the PATCH carries the new value.
    await keepToggle.click();
    await expect(keepToggle).toHaveAttribute('aria-checked', 'false');
    await page.getByRole('button', { name: 'Save changes', exact: true }).click();
    await expect.poll(() => patchBody).toMatchObject({ mc_history_enabled: false });
  });

  test('forecast history — attribution audience round-trips select → save → reload (#2841)', async ({
    page,
  }) => {
    await setup(page);

    // Stateful route: the PATCH mutates the record the GETs serve, so the reload
    // reads back what was actually written. A stateless mock would re-serve the
    // seed and pass even if the client sent a value the API rejects.
    const stored: Record<string, unknown> = { ...WORKSPACE };
    let patchBody: Record<string, unknown> | undefined;
    await page.route('**/api/v1/workspace/', async (r) => {
      if (r.request().method() === 'PATCH') {
        patchBody = r.request().postDataJSON() as Record<string, unknown>;
        const audience = patchBody.mc_history_attribution_audience;
        // Mirror the serializer's ChoiceField: only the lowercase TextChoices
        // values are accepted. The uppercase spelling this control used to send
        // must fail the spec here rather than silently "pass" against a mock.
        if (audience !== undefined && !MC_AUDIENCE_WIRE_VALUES.includes(audience as string)) {
          await r.fulfill({
            status: 400,
            contentType: 'application/json',
            body: pj({
              mc_history_attribution_audience: [
                `"${JSON.stringify(audience)}" is not a valid choice.`,
              ],
            }),
          });
          return;
        }
        Object.assign(stored, patchBody);
        await r.fulfill({ status: 200, contentType: 'application/json', body: pj(stored) });
        return;
      }
      await r.fulfill({ status: 200, contentType: 'application/json', body: pj(stored) });
    });

    await page.goto('/settings/general');

    const audienceSelect = page.getByRole('combobox', { name: 'Run attribution visible to' });
    await expect(audienceSelect).toHaveValue('admin_owner');

    await audienceSelect.selectOption('none');
    await expect(audienceSelect).toHaveValue('none');

    await page.getByRole('button', { name: 'Save changes', exact: true }).click();
    await expect.poll(() => patchBody).toMatchObject({ mc_history_attribution_audience: 'none' });

    // The persisted value survives a full reload and re-renders as selected —
    // the read half of #2841, where the returned wire value matched no <option>.
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Forecast history' })).toBeVisible();
    await expect(page.getByRole('combobox', { name: 'Run attribution visible to' })).toHaveValue(
      'none',
    );
  });

  test('golden path — PATCH dispatched when Save is triggered via name change', async ({
    page,
  }) => {
    await setup(page);
    let patchBody: Record<string, unknown> | undefined;
    await page.route('**/api/v1/workspace/', (r) => {
      if (r.request().method() === 'PATCH') {
        patchBody = r.request().postDataJSON();
        return r.fulfill({
          status: 200,
          contentType: 'application/json',
          body: pj({ ...WORKSPACE, name: 'Updated Corp' }),
        });
      }
      return r.fulfill({ status: 200, contentType: 'application/json', body: pj(WORKSPACE) });
    });

    await page.goto('/settings/general');

    const nameInput = page.locator('input[value="TrueScope Aerospace"]');
    await nameInput.fill('Updated Corp');

    // The dirty form registers a save handler — invoke it via the shell's
    // save bar. No isVisible guard: if the save bar never renders, the test
    // must fail here rather than silently skip past the save-then-PATCH
    // path (issue 1574). Capture and assert the PATCH body like the
    // sibling forecast-history and fiscal-year tests above.
    await page.getByRole('button', { name: 'Save changes', exact: true }).click();
    await expect.poll(() => patchBody).toMatchObject({ name: 'Updated Corp' });
  });

  test('fiscal year — picking a preset chip dispatches the structured month/day', async ({
    page,
  }) => {
    await setup(page);
    let patchBody: Record<string, unknown> | undefined;
    await page.route('**/api/v1/workspace/', (r) => {
      if (r.request().method() === 'PATCH') {
        patchBody = r.request().postDataJSON();
        return r.fulfill({
          status: 200,
          contentType: 'application/json',
          body: pj({
            ...WORKSPACE,
            fiscal_year_start_month: 4,
            fiscal_year_start_display: 'April 1',
          }),
        });
      }
      return r.fulfill({ status: 200, contentType: 'application/json', body: pj(WORKSPACE) });
    });

    await page.goto('/settings/general');

    // Loaded value is January 1 — that chip is pressed.
    await expect(page.getByRole('button', { name: 'Jan 1' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );

    // Switch to the April-1 preset, then save via the shell save bar.
    await page.getByRole('button', { name: 'Apr 1' }).click();
    await expect(page.getByRole('button', { name: 'Apr 1' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await page.getByRole('button', { name: 'Save changes', exact: true }).click();

    await expect
      .poll(() => patchBody)
      .toMatchObject({
        fiscal_year_start_month: 4,
        fiscal_year_start_day: 1,
      });
  });

  test('fiscal year — Custom picker sends an oddball month/day (April 6)', async ({ page }) => {
    await setup(page);
    let patchBody: Record<string, unknown> | undefined;
    await page.route('**/api/v1/workspace/', (r) => {
      if (r.request().method() === 'PATCH') {
        patchBody = r.request().postDataJSON();
        return r.fulfill({
          status: 200,
          contentType: 'application/json',
          body: pj({
            ...WORKSPACE,
            fiscal_year_start_month: 4,
            fiscal_year_start_day: 6,
            fiscal_year_start_display: 'April 6',
          }),
        });
      }
      return r.fulfill({ status: 200, contentType: 'application/json', body: pj(WORKSPACE) });
    });

    await page.goto('/settings/general');

    await page.getByRole('button', { name: 'Custom…' }).click();
    await page.getByLabel('Fiscal year start month').selectOption('4');
    await page.getByLabel('Fiscal year start day').selectOption('6');
    // No preset matches April 6, so the Custom chip stays pressed.
    await expect(page.getByRole('button', { name: 'Custom…' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await page.getByRole('button', { name: 'Save changes', exact: true }).click();

    await expect
      .poll(() => patchBody)
      .toMatchObject({
        fiscal_year_start_month: 4,
        fiscal_year_start_day: 6,
      });
  });

  test('error state — shows loading skeleton when workspace fetch is slow', async ({ page }) => {
    await setup(page);
    // Override catch-all: make /workspace/ return empty object to trigger loading state
    // by never resolving during test startup (checking skeleton visibility window).
    let resolve!: (value: unknown) => void;
    const pending = new Promise((r) => {
      resolve = r;
    });

    await page.route('**/api/v1/workspace/', async (r) => {
      await pending;
      return r.fulfill({ status: 200, contentType: 'application/json', body: pj(WORKSPACE) });
    });

    await page.goto('/settings/general');

    // Loading skeleton is visible before data arrives
    await expect(page.locator('[class*="animate-pulse"]').first()).toBeVisible();

    // Unblock so the page can finish loading
    resolve(undefined);
  });

  test('error state — a failed GET surfaces a retry-capable error card, not a stuck skeleton (#2656)', async ({
    page,
  }) => {
    await setup(page);
    // Fail EVERY /workspace/ GET until the test's own Retry click flips this flag.
    // The query client retries a failed GET once, after a backoff delay
    // (src/lib/queryClient.ts); counting attempts ("fail the first two") made the
    // error state depend on when that automatic retry landed, which loses the race
    // under worker contention (#3349). A flag expresses "the server is down until
    // the user retries" without depending on how many attempts react-query makes.
    let serverRecovered = false;
    await page.route('**/api/v1/workspace/', (r) => {
      if (!serverRecovered) {
        return r.fulfill({
          status: 500,
          contentType: 'application/json',
          body: pj({ detail: 'Internal server error' }),
        });
      }
      return r.fulfill({ status: 200, contentType: 'application/json', body: pj(WORKSPACE) });
    });

    await page.goto('/settings/general');

    // The consolidated settings page (#2298) renders every section inline, and
    // /workspace/ backs several of them (SSO, Observability, Retention & purge
    // …), so more than one "Retry" card is on the page at once — scope to the
    // General region, matching the `aria-labelledby` scoping SettingsShell wires
    // per section.
    const general = page.getByRole('region', { name: 'General', exact: true });

    // The failed GET must read as broken — not the perpetual loading skeleton
    // (#2656) and not the form.
    await expect(general.getByText("Couldn't load workspace settings.")).toBeVisible();
    await expect(page.locator('input[value="TrueScope Aerospace"]')).not.toBeVisible();

    // Retry re-issues the GET; once it succeeds the form renders normally.
    serverRecovered = true;
    await general.getByRole('button', { name: 'Retry' }).click();
    await expect(page.locator('input[value="TrueScope Aerospace"]')).toBeVisible();
  });

  test('public-sharing override policy — renders the "may override" + Enterprise-locked radios (#2014)', async ({
    page,
  }) => {
    await setup(page);
    await page.route('**/api/v1/workspace/', (r) =>
      r.fulfill({ status: 200, contentType: 'application/json', body: pj(WORKSPACE) }),
    );

    await page.goto('/settings/general');

    // suggest (the seeded value) → "may override" is the checked, enabled option.
    const mayOverride = page.getByRole('radio', { name: /May narrow or widen this default/i });
    await expect(mayOverride).toBeChecked();
    await expect(mayOverride).toBeEnabled();
    // ENFORCE is the Enterprise lock — omitted on the OSS surface (rule 231).
    await expect(page.getByRole('radio', { name: /Enforce sharing workspace-wide/i })).toHaveCount(
      0,
    );
  });
});

// ---------------------------------------------------------------------------
// Attachments / Calendar / Feedback / Groups — failed GET (#3542)
//
// Attachments, Calendar, and Feedback all read the same `useWorkspaceSettings()`
// query as General, so a failed `GET /workspace/` fails all four sections'
// destructures at once — each previously guarded on `isLoading || !ws`, which
// never clears on a terminal failure (`isLoading` settles to false, `!ws` stays
// true forever), so each pulsed its own skeleton placeholder forever. Groups
// reads a separate query (`GET /workspace/groups/`) whose `data` defaults to
// `[]` on error, which read identically to "No groups yet" — a lie on a 500,
// not a stall, but no error and no way forward either.
// ---------------------------------------------------------------------------

test.describe('Workspace Attachments / Calendar / Feedback / Groups — failed GET (#3542)', () => {
  test('a failed workspace GET surfaces Retry on Attachments, Calendar, and Feedback — not stuck skeletons', async ({
    page,
  }) => {
    await setup(page);
    let serverRecovered = false;
    // Same retry accounting as the General-page #2656 spec: the query client
    // retries a failed GET once before settling into `isError`.
    await page.route('**/api/v1/workspace/', (r) => {
      if (!serverRecovered) {
        return r.fulfill({
          status: 500,
          contentType: 'application/json',
          body: pj({ detail: 'Internal server error' }),
        });
      }
      return r.fulfill({ status: 200, contentType: 'application/json', body: pj(WORKSPACE) });
    });

    await page.goto('/settings/attachments');

    const attachments = page.getByRole('region', { name: 'Attachments', exact: true });
    const calendar = page.getByRole('region', { name: 'Working calendar', exact: true });
    const feedback = page.getByRole('region', { name: 'Feedback', exact: true });

    await expect(attachments.getByText("Couldn't load attachment settings.")).toBeVisible();
    await expect(
      calendar.getByText("Couldn't load this workspace's working calendar."),
    ).toBeVisible();
    await expect(feedback.getByText("Couldn't load feedback settings.")).toBeVisible();
    // Load-bearing: "an error is shown" would also pass if a skeleton rendered too.
    await expect(attachments.locator('[class*="animate-pulse"]')).toHaveCount(0);
    await expect(calendar.locator('[class*="animate-pulse"]')).toHaveCount(0);
    await expect(feedback.locator('[class*="animate-pulse"]')).toHaveCount(0);

    // Retrying Attachments' own card re-issues the shared GET; once it succeeds
    // every section fed by it — Calendar and Feedback included — recovers too.
    serverRecovered = true;
    await attachments.getByRole('button', { name: 'Retry' }).click();
    await expect(attachments.getByRole('switch', { name: 'Allow file attachments' })).toBeVisible();
    await expect(
      calendar.getByRole('combobox', { name: /Default working calendar/i }),
    ).toBeVisible();
    await expect(feedback.getByRole('textbox', { name: 'Tracker URL' })).toBeVisible();
  });

  test('a failed groups GET surfaces Retry, not "No groups yet"', async ({ page }) => {
    await setup(page);
    await page.route('**/api/v1/workspace/', (r) =>
      r.fulfill({ status: 200, contentType: 'application/json', body: pj(WORKSPACE) }),
    );
    let serverRecovered = false;
    await page.route('**/api/v1/workspace/groups/**', (r) => {
      if (!serverRecovered) {
        return r.fulfill({
          status: 500,
          contentType: 'application/json',
          body: pj({ detail: 'Internal server error' }),
        });
      }
      return r.fulfill({ status: 200, contentType: 'application/json', body: pjPage([GROUP]) });
    });

    await page.goto('/settings/groups');

    // The section's accessible name carries the live count ("Groups & teams N
    // groups"), so match by substring rather than the bare title.
    const groups = page.getByRole('region', { name: /Groups & teams/ });
    // The first load plus the query's one retry (1s backoff) can pass 5s on a loaded runner.
    await expect(groups.getByText("Couldn't load groups.")).toBeVisible({ timeout: 15_000 });
    await expect(groups.getByText(/No groups yet/i)).not.toBeVisible();

    serverRecovered = true;
    await groups.getByRole('button', { name: 'Retry' }).click();
    await expect(groups.getByText('Avionics')).toBeVisible();
  });
});

// ---------------------------------------------------------------------------
// Workspace-admin route gate (#2012)
// ---------------------------------------------------------------------------

test.describe('Workspace settings — workspace-admin gate (#2012)', () => {
  test('a project-admin who is a plain workspace member is bounced off /settings', async ({
    page,
  }) => {
    await setup(page);
    // Re-mock /auth/me AFTER setup (last registration wins): admin of some project
    // (can_access_admin_settings) but a sub-ADMIN workspace_role — the exact #2012
    // profile that used to land on enabled-but-403 controls.
    await page.route('**/api/v1/auth/me/', (r) =>
      r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: pj({
          id: 'u1',
          username: 'alice',
          display_name: 'Alice',
          initials: 'AL',
          email: 'alice@truescope.io',
          can_access_admin_settings: true,
          workspace_role: 100,
        }),
      }),
    );
    // Personal notifications is the redirect target — mock its prefs so it renders.
    await page.route('**/api/v1/notification-preferences/', (r) =>
      r.fulfill({ status: 200, contentType: 'application/json', body: pj({}) }),
    );

    await page.goto('/settings/general');

    // RequireWorkspaceAdmin redirects; the workspace General heading never renders.
    await expect(page).toHaveURL(/\/me\/settings\/notifications/);
    await expect(page.getByRole('heading', { name: 'General' })).toHaveCount(0);
  });

  // #3330. The guard used to fall through — admitting anyone — whenever /auth/me
  // produced no verdict. It now renders the absence instead, and the two halves
  // of that absence render differently on purpose.
  test('a slow /auth/me holds a skeleton, then admits the admin — never a flash-redirect', async ({
    page,
  }) => {
    await setup(page);
    await page.route('**/api/v1/workspace/', (r) =>
      r.fulfill({ status: 200, contentType: 'application/json', body: pj(WORKSPACE) }),
    );
    // Registered after setup so it only defers the response, not its body.
    await delayRoute(page, '**/api/v1/auth/me/');

    // Straight to /settings, not /settings/general — the sub-slug is a
    // SectionRedirect to `/settings#general`, and asserting on the URL is the
    // point of both tests here.
    await page.goto('/settings');

    const skeleton = page.getByRole('status', { name: 'Loading workspace settings…' });
    await expect(skeleton).toBeVisible();
    // The whole point of the decision: a slow read is not a verdict, so the real
    // admin stays on /settings and gets the page once the answer lands.
    await expect(skeleton).toHaveCount(0, { timeout: 10_000 });
    await expect(page).toHaveURL(/\/settings$/);
    await expect(page.getByRole('heading', { name: 'General' })).toBeVisible();
  });

  test('a failed /auth/me shows an error with a retry — not the settings, not a redirect, not an endless skeleton', async ({
    page,
  }) => {
    await setup(page);
    await page.route('**/api/v1/workspace/', (r) =>
      r.fulfill({ status: 200, contentType: 'application/json', body: pj(WORKSPACE) }),
    );
    let meCalls = 0;
    await page.route('**/api/v1/auth/me/', (r) => {
      meCalls += 1;
      return r.fulfill({ status: 500, contentType: 'application/json', body: pj({}) });
    });

    await page.goto('/settings');

    const alert = page
      .getByRole('alert')
      .filter({ hasText: "Couldn't confirm your workspace role." });
    await expect(alert).toBeVisible();
    // Fail closed: the settings never render behind the error.
    await expect(page.getByRole('heading', { name: 'General' })).toHaveCount(0);
    // …and fail closed without locking a real admin out: no bounce off /settings.
    await expect(page).toHaveURL(/\/settings$/);
    // Rule 246 / #3298 — a terminal failure must not read as "still loading".
    await expect(page.getByRole('status', { name: 'Loading workspace settings…' })).toHaveCount(0);

    // `retry: false` on the query makes one failure terminal, so Retry is the
    // only way back short of a page reload. Assert it actually re-reads.
    const before = meCalls;
    await alert.getByRole('button', { name: 'Retry', exact: true }).click();
    await expect.poll(() => meCalls).toBeGreaterThan(before);
  });
});

// ---------------------------------------------------------------------------
// Workspace Members page
// ---------------------------------------------------------------------------

test.describe('Workspace Members page', () => {
  test('golden path — shows member name and email', async ({ page }) => {
    await setup(page);
    await page.route('**/api/v1/workspace/members/', (r) =>
      r.fulfill({ status: 200, contentType: 'application/json', body: pjPage([MEMBER]) }),
    );
    await page.route('**/api/v1/workspace/invites/', (r) =>
      r.fulfill({ status: 200, contentType: 'application/json', body: pjPage([]) }),
    );

    await page.goto('/settings/members');

    // All sections mount at once now (#1248); "Alice Khoury" also appears as an
    // option in the Danger section's transfer-owner select, so scope to the
    // members section to avoid a strict-mode collision.
    const members = page.locator('[data-settings-section="members"]');
    await expect(members.getByRole('heading', { name: 'Members' })).toBeVisible();
    await expect(members.getByText('Alice Khoury')).toBeVisible();
    await expect(members.getByText('alice@truescope.io')).toBeVisible();
  });

  test('golden path — pending invite section renders', async ({ page }) => {
    await setup(page);
    await page.route('**/api/v1/workspace/members/', (r) =>
      r.fulfill({ status: 200, contentType: 'application/json', body: pjPage([MEMBER]) }),
    );
    await page.route('**/api/v1/workspace/invites/', (r) =>
      r.fulfill({ status: 200, contentType: 'application/json', body: pjPage([INVITE]) }),
    );

    await page.goto('/settings/members');

    await expect(page.getByText('bob@example.com')).toBeVisible();
    await expect(page.getByText('1 pending invites')).toBeVisible();
  });

  test('golden path — POST dispatched when invite form is submitted', async ({ page }) => {
    await setup(page);
    await page.route('**/api/v1/workspace/members/', (r) =>
      r.fulfill({ status: 200, contentType: 'application/json', body: pjPage([MEMBER]) }),
    );
    await page.route('**/api/v1/workspace/invites/', (r) => {
      if (r.request().method() === 'POST') {
        return r.fulfill({ status: 201, contentType: 'application/json', body: pj(INVITE) });
      }
      return r.fulfill({ status: 200, contentType: 'application/json', body: pjPage([]) });
    });

    await page.goto('/settings/members');

    await page.getByRole('textbox', { name: /email/i }).fill('carol@example.com');
    await page.getByRole('button', { name: /invite members/i }).click();

    // Request is dispatched (the button text changes to "Sending…" then back).
    // We verify by the form clearing.
    await expect(page.getByRole('textbox', { name: /email/i })).toHaveValue('');
  });

  test('golden path — Export CSV downloads the visible members (issue 969)', async ({ page }) => {
    await setup(page);
    await page.route('**/api/v1/workspace/members/', (r) =>
      r.fulfill({ status: 200, contentType: 'application/json', body: pjPage([MEMBER]) }),
    );
    await page.route('**/api/v1/workspace/invites/', (r) =>
      r.fulfill({ status: 200, contentType: 'application/json', body: pjPage([]) }),
    );

    await page.goto('/settings/members');

    const exportBtn = page.getByRole('button', { name: 'Export CSV' });
    await expect(exportBtn).toBeEnabled();

    const [download] = await Promise.all([page.waitForEvent('download'), exportBtn.click()]);
    expect(download.suggestedFilename()).toBe('trueppm-workspace-members.csv');
  });

  test('availability baseline — edit dispatches PATCH and the column reflects it (#542)', async ({
    page,
  }) => {
    await setup(page);
    let row: Record<string, unknown> = { ...MEMBER };
    let patchBody: Record<string, unknown> | null = null;
    await page.route('**/api/v1/workspace/members/', (r) =>
      r.fulfill({ status: 200, contentType: 'application/json', body: pjPage([row]) }),
    );
    await page.route('**/api/v1/workspace/members/u1/', async (r) => {
      patchBody = r.request().postDataJSON() as Record<string, unknown>;
      row = { ...row, ...patchBody };
      await r.fulfill({ status: 200, contentType: 'application/json', body: pj(row) });
    });
    await page.route('**/api/v1/workspace/invites/', (r) =>
      r.fulfill({ status: 200, contentType: 'application/json', body: pjPage([]) }),
    );

    await page.goto('/settings/members');

    const members = page.locator('[data-settings-section="members"]');
    await members.getByRole('button', { name: /Availability for Alice Khoury: 100%/ }).click();

    const form = members.getByRole('form', { name: 'Availability for Alice Khoury' });
    await form.getByLabel('Availability (%)').fill('80');
    await form.getByLabel('Effective from').fill('2026-07-01');
    await form.getByLabel('Effective to').fill('2026-09-30');
    await form.getByLabel('Notes').fill('Part-time this quarter');
    await form.getByRole('button', { name: 'Save' }).click();

    await expect(form).toBeHidden();
    expect(patchBody).toEqual({
      availability_percent: 80,
      availability_effective_from: '2026-07-01',
      availability_effective_to: '2026-09-30',
      availability_notes: 'Part-time this quarter',
    });
    await expect(
      members.getByRole('button', { name: /Availability for Alice Khoury: 80%/ }),
    ).toBeFocused();
  });

  test('golden path — emails an SSO-only member a set-password link (#5066)', async ({ page }) => {
    await setup(page);
    const ssoOnly = {
      ...MEMBER,
      id: 'u2',
      name: 'Sam Reyes',
      email: 'sam@truescope.io',
      role: 'Member',
      role_value: 100,
      has_password: false,
    };
    let posted = 0;
    await page.route('**/api/v1/workspace/members/', (r) =>
      r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: pjPage([{ ...MEMBER, has_password: true }, ssoOnly]),
      }),
    );
    await page.route('**/api/v1/workspace/members/u2/send-set-password-link/', async (r) => {
      posted += 1;
      await r.fulfill({ status: 200, contentType: 'application/json', body: pj({ sent: true }) });
    });
    await page.route('**/api/v1/workspace/invites/', (r) =>
      r.fulfill({ status: 200, contentType: 'application/json', body: pjPage([]) }),
    );
    await page.goto('/settings/members');

    const members = page.locator('[data-settings-section="members"]');
    // Only the member without a local password is offered the action.
    await expect(
      members.getByRole('button', { name: 'Send set-password link to Alice Khoury' }),
    ).toHaveCount(0);
    await members.getByRole('button', { name: 'Send set-password link to Sam Reyes' }).click();
    expect(posted).toBe(0);
    const confirm = members.getByRole('group', { name: 'Confirm set-password link for Sam Reyes' });
    await confirm.getByRole('button', { name: 'Send', exact: true }).click();
    await expect.poll(() => posted).toBe(1);
    await expect(confirm).toBeHidden();
    // The row clears the confirm on refusal too, so success is proven by the toast
    // and by the absence of any error alert.
    await expect(page.getByText('Set-password link sent to sam@truescope.io.')).toBeVisible();
    await expect(members.getByRole('alert')).toHaveCount(0);
  });

  test('error state — a refused set-password link shows the specific reason (#5066)', async ({
    page,
  }) => {
    await setup(page);
    const ssoOnly = {
      ...MEMBER,
      id: 'u2',
      name: 'Sam Reyes',
      email: 'sam@truescope.io',
      role: 'Member',
      role_value: 100,
      has_password: false,
    };
    await page.route('**/api/v1/workspace/members/', (r) =>
      r.fulfill({ status: 200, contentType: 'application/json', body: pjPage([ssoOnly]) }),
    );
    await page.route('**/api/v1/workspace/members/u2/send-set-password-link/', (r) =>
      r.fulfill({
        status: 409,
        contentType: 'application/json',
        body: pj({
          code: 'member_has_no_email',
          detail: 'This member has no email address on record, so a link cannot be sent.',
        }),
      }),
    );
    await page.route('**/api/v1/workspace/invites/', (r) =>
      r.fulfill({ status: 200, contentType: 'application/json', body: pjPage([]) }),
    );
    await page.goto('/settings/members');

    const members = page.locator('[data-settings-section="members"]');
    await members.getByRole('button', { name: 'Send set-password link to Sam Reyes' }).click();
    await members
      .getByRole('group', { name: 'Confirm set-password link for Sam Reyes' })
      .getByRole('button', { name: 'Send', exact: true })
      .click();
    await expect(members.getByRole('alert').filter({ hasText: 'no email address' })).toBeVisible();
  });

  test('error state — an inverted date range is refused before any request (#542)', async ({
    page,
  }) => {
    await setup(page);
    let patched = false;
    await page.route('**/api/v1/workspace/members/', (r) =>
      r.fulfill({ status: 200, contentType: 'application/json', body: pjPage([MEMBER]) }),
    );
    await page.route('**/api/v1/workspace/members/u1/', async (r) => {
      patched = true;
      await r.fulfill({ status: 200, contentType: 'application/json', body: pj(MEMBER) });
    });
    await page.route('**/api/v1/workspace/invites/', (r) =>
      r.fulfill({ status: 200, contentType: 'application/json', body: pjPage([]) }),
    );

    await page.goto('/settings/members');

    const members = page.locator('[data-settings-section="members"]');
    await members.getByRole('button', { name: /Availability for Alice Khoury/ }).click();
    const form = members.getByRole('form', { name: 'Availability for Alice Khoury' });
    await form.getByLabel('Effective from').fill('2026-09-30');
    await form.getByLabel('Effective to').fill('2026-07-01');
    await form.getByRole('button', { name: 'Save' }).click();

    await expect(form.getByRole('alert')).toContainText('on or after the start date');
    expect(patched).toBe(false);
  });

  test('empty state — shows skeleton when loading', async ({ page }) => {
    await setup(page);
    // Both member endpoints are covered by catch-all returning [] which triggers
    // a resolved-empty state. Test the loading state instead with a slow route.
    let resolve!: (value: unknown) => void;
    const pending = new Promise((r) => {
      resolve = r;
    });

    await page.route('**/api/v1/workspace/members/', async (r) => {
      await pending;
      return r.fulfill({ status: 200, contentType: 'application/json', body: pjPage([]) });
    });
    await page.route('**/api/v1/workspace/invites/', (r) =>
      r.fulfill({ status: 200, contentType: 'application/json', body: pjPage([]) }),
    );

    await page.goto('/settings/members');

    await expect(page.locator('[class*="animate-pulse"]').first()).toBeVisible();
    resolve(undefined);
  });
});

// Role ceiling (#5249): a caller is offered only roles strictly below their own,
// a peer's row is locked, and their own row stays editable so they can step down.
test.describe('Workspace Members page — role ceiling (#5249)', () => {
  const PEER_ADMIN = { ...MEMBER, id: 'u2', name: 'Priya Nair', email: 'priya@truescope.io' };
  const PLAIN_MEMBER = {
    ...MEMBER,
    id: 'u3',
    name: 'Sam Ortiz',
    email: 'sam@truescope.io',
    role: 'Member',
    role_value: 100,
  };

  async function openAs(page: Page, workspaceRole: number) {
    await setup(page);
    await page.route('**/api/v1/auth/me/', (r) =>
      r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: pj({
          id: 'u1',
          username: 'alice',
          display_name: 'Alice',
          initials: 'AL',
          email: 'alice@truescope.io',
          can_access_admin_settings: true,
          workspace_role: workspaceRole,
        }),
      }),
    );
    await page.route('**/api/v1/workspace/members/', (r) =>
      r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: pjPage([MEMBER, PEER_ADMIN, PLAIN_MEMBER]),
      }),
    );
    await page.route('**/api/v1/workspace/invites/', (r) =>
      r.fulfill({ status: 200, contentType: 'application/json', body: pjPage([]) }),
    );
    await page.goto('/settings/members');
    const members = page.locator('[data-settings-section="members"]');
    // Page-rendered signal: the member rows are in the DOM.
    await expect(members.getByText('Priya Nair')).toBeVisible();
    return members;
  }

  const optionLabels = (select: Locator) =>
    select.locator('option:not([disabled])').allTextContents();

  test('golden path — an Admin is offered only Member; peer Admin locked; own row editable', async ({
    page,
  }) => {
    const members = await openAs(page, 300);

    expect(await optionLabels(members.getByLabel('Role', { exact: true }))).toEqual(['Member']);
    await expect(members.getByLabel('Role for Priya Nair')).toBeDisabled();
    await expect(members.getByLabel('Role for Alice Khoury')).toBeEnabled();
    await expect(members.getByLabel('Role for Sam Ortiz')).toBeEnabled();
    expect(await optionLabels(members.getByLabel('Role for Sam Ortiz'))).toEqual(['Member']);
  });

  test('an Owner is offered Admin as well, and a peer Admin row is editable', async ({ page }) => {
    const members = await openAs(page, 400);

    expect(await optionLabels(members.getByLabel('Role', { exact: true }))).toEqual([
      'Member',
      'Admin',
    ]);
    await expect(members.getByLabel('Role for Priya Nair')).toBeEnabled();
    expect(await optionLabels(members.getByLabel('Role for Priya Nair'))).toEqual([
      'Member',
      'Admin',
    ]);
  });
});

// ---------------------------------------------------------------------------
// Workspace logo upload (#969, ADR-0149) — General page
// ---------------------------------------------------------------------------

// A 1×1 PNG — valid magic bytes, so the client decode resolves and no soft
// dimension warning fires from the synchronous type/size pre-flight either way.
const PNG_1x1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

test.describe('Workspace logo (#969)', () => {
  test('golden path — Upload posts the file and the thumbnail swaps to the served logo', async ({
    page,
  }) => {
    await setup(page);
    let uploaded = false;
    let postContentType: string | undefined;
    await page.route('**/api/v1/workspace/', (r) => {
      if (r.request().method() === 'POST') {
        uploaded = true;
        postContentType = r.request().headers()['content-type'];
        return r.fulfill({
          status: 200,
          contentType: 'application/json',
          body: pj({ ...WORKSPACE, logo_url: '/api/v1/workspace/logo/?v=2' }),
        });
      }
      // After upload the settings refetch carries the logo_url so the picker
      // flips Upload → Replace.
      const body = uploaded ? { ...WORKSPACE, logo_url: '/api/v1/workspace/logo/?v=2' } : WORKSPACE;
      return r.fulfill({ status: 200, contentType: 'application/json', body: pj(body) });
    });
    // The dedicated logo endpoint is what the FormData POST targets.
    await page.route('**/api/v1/workspace/logo/', (r) => {
      uploaded = true;
      postContentType = r.request().headers()['content-type'];
      return r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: pj({ ...WORKSPACE, logo_url: '/api/v1/workspace/logo/?v=2' }),
      });
    });

    await page.goto('/settings/general');

    // Empty state: the picker reads "Upload".
    await expect(page.getByRole('button', { name: 'Upload', exact: true })).toBeVisible();

    await page.locator('input[type="file"]').setInputFiles({
      name: 'logo.png',
      mimeType: 'image/png',
      buffer: PNG_1x1,
    });

    await expect.poll(() => uploaded).toBe(true);
    expect(postContentType).toContain('multipart/form-data');
    // Refetch flips the control to Replace and renders the served image.
    await expect(page.getByRole('button', { name: 'Replace', exact: true })).toBeVisible();
    await expect(page.getByRole('img', { name: 'Workspace logo' })).toBeVisible();
  });

  test('client pre-flight blocks a non-raster file before any request', async ({ page }) => {
    await setup(page);
    let posted = false;
    await page.route('**/api/v1/workspace/logo/', (r) => {
      posted = true;
      return r.fulfill({ status: 200, contentType: 'application/json', body: pj(WORKSPACE) });
    });
    await page.route('**/api/v1/workspace/', (r) =>
      r.fulfill({ status: 200, contentType: 'application/json', body: pj(WORKSPACE) }),
    );

    await page.goto('/settings/general');

    // The accept attribute filters the OS picker, but a forced wrong type must
    // still be rejected client-side with a toast and no network call.
    await page.locator('input[type="file"]').setInputFiles({
      name: 'logo.svg',
      mimeType: 'image/svg+xml',
      buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
    });

    await expect(page.getByText('PNG or WebP only.')).toBeVisible();
    expect(posted).toBe(false);
  });

  test('remove — inline confirm dispatches DELETE and falls back to the letter-mark', async ({
    page,
  }) => {
    await setup(page);
    let removed = false;
    await page.route('**/api/v1/workspace/logo/', (r) => {
      if (r.request().method() === 'DELETE') {
        removed = true;
        return r.fulfill({
          status: 200,
          contentType: 'application/json',
          body: pj({ ...WORKSPACE, logo_url: null }),
        });
      }
      return r.fulfill({ status: 404, contentType: 'application/json', body: pj({}) });
    });
    await page.route('**/api/v1/workspace/', (r) => {
      const body = removed ? WORKSPACE : { ...WORKSPACE, logo_url: '/api/v1/workspace/logo/?v=1' };
      return r.fulfill({ status: 200, contentType: 'application/json', body: pj(body) });
    });

    await page.goto('/settings/general');

    // Logo present → Remove visible; clicking it asks for inline confirmation.
    await page.getByRole('button', { name: 'Remove', exact: true }).click();
    await expect(page.getByText('Remove?')).toBeVisible();
    await page.getByRole('button', { name: 'Yes, remove' }).click();

    await expect.poll(() => removed).toBe(true);
    // Refetch with no logo_url restores the Upload affordance.
    await expect(page.getByRole('button', { name: 'Upload', exact: true })).toBeVisible();
  });
});

// ---------------------------------------------------------------------------
// Resend pending invite (#969, ADR-0149) — Members page
// ---------------------------------------------------------------------------

test.describe('Resend invite (#969)', () => {
  test('per-row Resend posts to the invite resend endpoint and shows the Sent cue', async ({
    page,
  }) => {
    await setup(page);
    await page.route('**/api/v1/workspace/members/', (r) =>
      r.fulfill({ status: 200, contentType: 'application/json', body: pjPage([MEMBER]) }),
    );
    await page.route('**/api/v1/workspace/invites/', (r) =>
      r.fulfill({ status: 200, contentType: 'application/json', body: pjPage([INVITE]) }),
    );
    let resendPosted = false;
    await page.route('**/api/v1/workspace/invites/inv-1/resend/', (r) => {
      resendPosted = r.request().method() === 'POST';
      return r.fulfill({
        status: 202,
        contentType: 'application/json',
        body: pj({ queued: true }),
      });
    });

    await page.goto('/settings/members');

    await page.getByRole('button', { name: 'Resend invite to bob@example.com' }).click();

    await expect.poll(() => resendPosted).toBe(true);
    // The 202 is fire-and-forget; the admin's confirmation is the row cue. The check
    // is a house CheckIcon SVG rather than a "✓" glyph (issue 1749).
    await expect(page.getByTestId('invite-resent-cue')).toBeVisible();
  });

  test('bulk "Resend all" posts to the resend-all endpoint', async ({ page }) => {
    await setup(page);
    await page.route('**/api/v1/workspace/members/', (r) =>
      r.fulfill({ status: 200, contentType: 'application/json', body: pjPage([MEMBER]) }),
    );
    await page.route('**/api/v1/workspace/invites/', (r) =>
      r.fulfill({ status: 200, contentType: 'application/json', body: pjPage([INVITE]) }),
    );
    let resendAllPosted = false;
    await page.route('**/api/v1/workspace/invites/resend-all/', (r) => {
      resendAllPosted = r.request().method() === 'POST';
      return r.fulfill({ status: 202, contentType: 'application/json', body: pj({ requeued: 1 }) });
    });

    await page.goto('/settings/members');

    await page.getByRole('button', { name: 'Resend all →' }).click();

    await expect.poll(() => resendAllPosted).toBe(true);
  });

  test('throttled per-row resend (429) surfaces a wait-a-minute toast', async ({ page }) => {
    await setup(page);
    await page.route('**/api/v1/workspace/members/', (r) =>
      r.fulfill({ status: 200, contentType: 'application/json', body: pjPage([MEMBER]) }),
    );
    await page.route('**/api/v1/workspace/invites/', (r) =>
      r.fulfill({ status: 200, contentType: 'application/json', body: pjPage([INVITE]) }),
    );
    await page.route('**/api/v1/workspace/invites/inv-1/resend/', (r) =>
      r.fulfill({
        status: 429,
        contentType: 'application/json',
        body: pj({ detail: 'throttled' }),
      }),
    );

    await page.goto('/settings/members');

    await page.getByRole('button', { name: 'Resend invite to bob@example.com' }).click();

    await expect(page.getByText(/Too many resends/i)).toBeVisible();
    // The Sent cue must NOT appear on a throttled attempt.
    await expect(page.getByTestId('invite-resent-cue')).toHaveCount(0);
  });
});

// ---------------------------------------------------------------------------
// Account-menu nav entry (#2033) — workspace settings must be reachable from
// the UI: the UserMenu "Workspace settings" row is the only always-available
// path to /settings (members + invites) for a fresh workspace.
// ---------------------------------------------------------------------------

test.describe('Workspace settings nav entry (#2033)', () => {
  async function setupMembersSection(page: Page) {
    await page.route('**/api/v1/workspace/', (r) =>
      r.fulfill({ status: 200, contentType: 'application/json', body: pj(WORKSPACE) }),
    );
    await page.route('**/api/v1/workspace/members/', (r) =>
      r.fulfill({ status: 200, contentType: 'application/json', body: pjPage([MEMBER]) }),
    );
    await page.route('**/api/v1/workspace/invites/', (r) =>
      r.fulfill({ status: 200, contentType: 'application/json', body: pjPage([]) }),
    );
  }

  test('golden path — admin opens the account menu and lands on the Members section', async ({
    page,
  }) => {
    await setup(page);
    // Later route registrations win, so this admin-flavored /auth/me/ overrides
    // the base one from setup(): the menu row is gated on workspace-admin
    // (workspace_role >= 300), the same threshold RequireWorkspaceAdmin enforces
    // on the /settings route (#2012).
    await page.route('**/api/v1/auth/me/', (r) =>
      r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: pj({
          id: 'u1',
          username: 'alice',
          display_name: 'Alice',
          initials: 'AL',
          email: 'alice@truescope.io',
          can_access_admin_settings: true,
          workspace_role: 300,
        }),
      }),
    );
    await setupMembersSection(page);

    await page.goto('/settings/general');
    // "Page rendered" gate before touching chrome (data-driven route).
    await expect(page.getByRole('heading', { name: 'General' })).toBeVisible();

    await page.getByRole('button', { name: 'Account — Alice' }).last().click();
    // The account menu is a non-modal dialog (#2167); its rows are links/buttons,
    // not menuitems. Scope to the dialog so the row name is unambiguous.
    const menu = page.getByRole('dialog', { name: 'User menu' });
    const row = menu.getByRole('link', { name: 'Workspace settings' });
    await expect(row).toBeVisible();
    await row.click();

    await expect(page).toHaveURL(/\/settings#members$/);
    const members = page.locator('[data-settings-section="members"]');
    await expect(members.getByRole('heading', { name: 'Members' })).toBeVisible();
  });

  test('non-admin — the account menu has no "Workspace settings" row', async ({ page }) => {
    await setup(page);
    await page.route('**/api/v1/auth/me/', (r) =>
      r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: pj({
          id: 'u1',
          username: 'alice',
          display_name: 'Alice',
          initials: 'AL',
          email: 'alice@truescope.io',
          can_access_admin_settings: false,
        }),
      }),
    );
    await setupMembersSection(page);

    // Non-admins can't sit on /settings (RequireAdminSettings bounces them), so
    // open the menu from the personal settings page the sidebar gear targets.
    await page.goto('/me/settings/general');
    await expect(page.getByRole('heading', { name: 'Preferences' })).toBeVisible();

    await page.getByRole('button', { name: 'Account — Alice' }).last().click();
    // Account menu is a non-modal dialog (#2167); rows are links, not menuitems.
    const menu = page.getByRole('dialog', { name: 'User menu' });
    await expect(menu.getByRole('link', { name: 'My Work' })).toBeVisible();
    await expect(menu.getByRole('link', { name: 'Workspace settings' })).toHaveCount(0);
  });
});

// ---------------------------------------------------------------------------
// Workspace Groups page
// ---------------------------------------------------------------------------

test.describe('Workspace Groups page', () => {
  test('golden path — shows group name and description', async ({ page }) => {
    await setup(page);
    await page.route('**/api/v1/workspace/groups/', (r) =>
      r.fulfill({ status: 200, contentType: 'application/json', body: pjPage([GROUP]) }),
    );

    await page.goto('/settings/groups');

    await expect(page.getByRole('heading', { name: 'Groups & teams' })).toBeVisible();
    await expect(page.getByText('Avionics')).toBeVisible();
    await expect(page.getByText('Flight computer and firmware')).toBeVisible();
    // #2295: a small group shows member names on the card, not anonymous dots.
    await expect(page.getByText('Alice Khoury')).toBeVisible();
  });

  test('golden path — POST dispatched when create group form is submitted', async ({ page }) => {
    await setup(page);
    let postBody: unknown;
    await page.route('**/api/v1/workspace/groups/', (r) => {
      if (r.request().method() === 'POST') {
        postBody = r.request().postDataJSON();
        return r.fulfill({
          status: 201,
          contentType: 'application/json',
          body: pj({ ...GROUP, id: 'grp-new', name: 'Propulsion' }),
        });
      }
      return r.fulfill({ status: 200, contentType: 'application/json', body: pjPage([GROUP]) });
    });

    await page.goto('/settings/groups');

    await page.getByRole('button', { name: /create group/i }).click();
    await page.getByPlaceholder(/e\.g\. Avionics/i).fill('Propulsion');
    await page.getByRole('button', { name: /^create$/i }).click();

    await expect.poll(() => postBody).toMatchObject({ name: 'Propulsion' });
  });

  test('empty state — shows empty-state message when no groups exist', async ({ page }) => {
    await setup(page);
    await page.route('**/api/v1/workspace/groups/', (r) =>
      r.fulfill({ status: 200, contentType: 'application/json', body: pjPage([]) }),
    );

    await page.goto('/settings/groups');

    await expect(page.getByText(/No groups yet/i)).toBeVisible();
  });

  test('error-adjacent — shows skeleton when loading', async ({ page }) => {
    await setup(page);
    let resolve!: (value: unknown) => void;
    const pending = new Promise((r) => {
      resolve = r;
    });

    await page.route('**/api/v1/workspace/groups/', async (r) => {
      await pending;
      return r.fulfill({ status: 200, contentType: 'application/json', body: pjPage([GROUP]) });
    });

    await page.goto('/settings/groups');

    await expect(page.locator('[class*="animate-pulse"]').first()).toBeVisible();
    resolve(undefined);
  });
});

// ---------------------------------------------------------------------------
// Workspace Groups — Manage drawer (#2253): add members + grant project access
// ---------------------------------------------------------------------------

test.describe('Workspace Groups — Manage drawer (#2253)', () => {
  async function setupManage(page: Page) {
    await setup(page);
    await page.route('**/api/v1/workspace/groups/', (r) => {
      if (r.request().method() === 'GET') {
        return r.fulfill({ status: 200, contentType: 'application/json', body: pjPage([GROUP]) });
      }
      return r.continue();
    });
    // The drawer reads the workspace roster (member picker) and the project list
    // (grant picker); mock both with their real shapes.
    await page.route('**/api/v1/workspace/members/', (r) =>
      r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: pjPage([MEMBER, OTHER_MEMBER]),
      }),
    );
    await page.route('**/api/v1/workspace/invites/', (r) =>
      r.fulfill({ status: 200, contentType: 'application/json', body: pjPage([]) }),
    );
    await page.route('**/api/v1/projects/', (r) =>
      r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: pj({
          count: DRAWER_PROJECTS.length,
          next: null,
          previous: null,
          results: DRAWER_PROJECTS,
        }),
      }),
    );
  }

  test('golden path — Manage opens a drawer listing members and project grants', async ({
    page,
  }) => {
    await setupManage(page);
    await page.goto('/settings/groups');
    await expect(page.getByText('Avionics')).toBeVisible();

    await page.getByRole('button', { name: 'Manage Avionics' }).click();

    const dialog = page.getByRole('dialog', { name: 'Avionics' });
    await expect(dialog).toBeVisible();
    // Existing member and existing project grant (with its conferred role) render.
    await expect(dialog.getByText('Alice Khoury')).toBeVisible();
    await expect(dialog.getByText('Orion')).toBeVisible();
    await expect(
      dialog.getByRole('button', { name: /Revoke Avionics access to Orion/i }),
    ).toBeVisible();
  });

  test('golden path — adding a member POSTs the chosen user id', async ({ page }) => {
    await setupManage(page);
    let postBody: unknown;
    await page.route('**/api/v1/workspace/groups/grp-1/members/', (r) => {
      postBody = r.request().postDataJSON();
      return r.fulfill({ status: 201, contentType: 'application/json', body: pj(GROUP) });
    });

    await page.goto('/settings/groups');
    await page.getByRole('button', { name: 'Manage Avionics' }).click();
    const dialog = page.getByRole('dialog', { name: 'Avionics' });
    await expect(dialog).toBeVisible();

    // Alice is already a member, so Bob is the only addable option. Scope to the
    // combobox's own listbox — the Danger section (also mounted on the consolidated
    // page) has a transfer-owner <select> whose native "Bob Stone" option collides.
    // Exact match: Playwright's `name` is a substring match by default, so a
    // stale 'Add' locator would silently keep matching the new accessible name
    // "Add member" (#3540).
    await dialog.getByRole('button', { name: 'Add member', exact: true }).click();
    await page
      .getByRole('listbox', { name: 'Select member' })
      .getByRole('option', { name: 'Bob Stone' })
      .click();

    await expect.poll(() => postBody).toMatchObject({ user: 'u2' });
  });

  test('golden path — granting project access POSTs the project and chosen role', async ({
    page,
  }) => {
    await setupManage(page);
    let postBody: unknown;
    await page.route('**/api/v1/workspace/groups/grp-1/projects/', (r) => {
      postBody = r.request().postDataJSON();
      return r.fulfill({ status: 201, contentType: 'application/json', body: pj(GROUP) });
    });

    await page.goto('/settings/groups');
    await page.getByRole('button', { name: 'Manage Avionics' }).click();
    const dialog = page.getByRole('dialog', { name: 'Avionics' });
    await expect(dialog).toBeVisible();

    // Orion + Artemis are already linked, so Gemini is the only grantable project.
    await dialog.getByRole('button', { name: 'Choose project', exact: true }).click();
    await page
      .getByRole('listbox', { name: 'Select project' })
      .getByRole('option', { name: 'Gemini' })
      .click();
    await dialog.getByLabel('Role to confer').selectOption('200'); // Resource Manager
    await dialog.getByRole('button', { name: 'Grant' }).click();

    await expect.poll(() => postBody).toMatchObject({ project: 'p-gemini', role: 200 });
  });

  test('revoke — removing a grant DELETEs by project id', async ({ page }) => {
    await setupManage(page);
    let deleted = false;
    await page.route('**/api/v1/workspace/groups/grp-1/projects/p-orion/', (r) => {
      deleted = r.request().method() === 'DELETE';
      return r.fulfill({ status: 204, body: '' });
    });

    await page.goto('/settings/groups');
    await page.getByRole('button', { name: 'Manage Avionics' }).click();
    const dialog = page.getByRole('dialog', { name: 'Avionics' });
    await expect(dialog).toBeVisible();

    await dialog.getByRole('button', { name: /Revoke Avionics access to Orion/i }).click();

    await expect.poll(() => deleted).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Workspace Danger page — transfer / export / delete (#641)
// ---------------------------------------------------------------------------

const DANGER_MEMBER = {
  // Numeric id — real workspace member ids are the integer auth.User PK as a
  // string, which the transfer select coerces with Number().
  id: '2',
  name: 'Bob Stone',
  initials: 'BS',
  color: '#C17A10',
  email: 'bob@truescope.io',
  role: 'Member',
  role_value: 100,
  groups: [],
  project_count: 1,
  last_active: '1d ago',
  status: 'active',
  sso: false,
  two_fa: false,
};

// Export / Transfer ownership / Delete are Owner-only server-side (#4210:
// `IsWorkspaceOwner`, and the inline `request_is_workspace_owner()` check on
// delete). `setup()` seeds a plain workspace Admin (300, matching every other
// spec in this file), so tests exercising the three actions must promote to
// Owner explicitly — route registration order means this re-mock (after
// `setup()`) wins.
async function setupDanger(page: Page, opts: { workspaceRole?: number } = {}) {
  await setup(page);
  await page.route('**/api/v1/workspace/members/', (r) =>
    r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: pjPage([MEMBER, DANGER_MEMBER]),
    }),
  );
  await page.route('**/api/v1/auth/me/', (r) =>
    r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: pj({
        id: 'u1',
        username: 'alice',
        display_name: 'Alice',
        initials: 'AL',
        email: 'alice@truescope.io',
        can_access_admin_settings: true,
        workspace_role: opts.workspaceRole ?? 400, // Owner, unless a test asks otherwise.
      }),
    }),
  );
}

test.describe('Workspace Danger page', () => {
  test('golden path — delete is gated by typed confirmation and sends the confirm header', async ({
    page,
  }) => {
    await setupDanger(page);
    let confirmHeader: string | null = null;
    await page.route('**/api/v1/workspace/', async (r) => {
      if (r.request().method() === 'DELETE') {
        confirmHeader = r.request().headers()['x-confirm-workspace'] ?? null;
        return r.fulfill({ status: 204, body: '' });
      }
      return r.fulfill({ status: 200, contentType: 'application/json', body: pj(WORKSPACE) });
    });

    await page.goto('/settings/danger');

    const deleteBtn = page.getByRole('button', { name: 'Delete workspace permanently' });
    await expect(deleteBtn).toBeDisabled();

    const confirmInput = page.getByRole('textbox', { name: /^Type .+ to delete this workspace/ });
    await confirmInput.fill('wrong name');
    await expect(deleteBtn).toBeDisabled();

    await confirmInput.fill('TrueScope Aerospace');
    await expect(deleteBtn).toBeEnabled();
    await deleteBtn.click();

    // Post-delete we bounce to /login. clearTokens() flips isAuthenticated,
    // so RequireAuth (still mounted on /settings) may win a race with the
    // page's own navigate('/login') and append a `?next=%2Fsettings` capture.
    // Both outcomes are correct — assert with the /login regex the auth specs
    // use rather than an exact glob that rejects the query (#1646 flake).
    await page.waitForURL(/\/login/);
    expect(confirmHeader).toBe('TrueScope Aerospace');
  });

  test('links the backup and restore runbook from the Danger zone (#2864)', async ({ page }) => {
    await setupDanger(page);
    await page.goto('/settings/danger');

    const runbook = page.getByRole('link', { name: /Backup and restore runbook/ });
    await expect(runbook).toBeVisible();
    await expect(runbook).toHaveAttribute('href', /administration\/backup-restore\/?$/);
  });

  test('golden path — Export all data queues a job and shows the queued state', async ({
    page,
  }) => {
    await setupDanger(page);
    await page.route('**/api/v1/workspace/', (r) =>
      r.fulfill({ status: 200, contentType: 'application/json', body: pj(WORKSPACE) }),
    );
    let exportPosted = false;
    await page.route('**/api/v1/workspace/export/', (r) => {
      exportPosted = true;
      return r.fulfill({
        status: 202,
        contentType: 'application/json',
        body: pj({ id: 'exp-1', status: 'pending', download_url: null }),
      });
    });
    await page.route('**/api/v1/workspace/export/exp-1/', (r) =>
      r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: pj({ id: 'exp-1', status: 'pending', download_url: null }),
      }),
    );

    await page.goto('/settings/danger');
    await page.getByRole('button', { name: 'Export all data' }).click();

    // The POST leaves a tick after click() resolves, so wait for it rather than read the flag.
    await expect.poll(() => exportPosted).toBe(true);
    await expect(page.getByText(/Export queued/i)).toBeVisible();
  });

  test('transfer — lists eligible members and dispatches the chosen owner', async ({ page }) => {
    await setupDanger(page);
    await page.route('**/api/v1/workspace/', (r) =>
      r.fulfill({ status: 200, contentType: 'application/json', body: pj(WORKSPACE) }),
    );
    let transferBody: Record<string, unknown> | undefined;
    await page.route('**/api/v1/workspace/transfer-ownership/', (r) => {
      transferBody = r.request().postDataJSON();
      return r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: pj({ detail: 'Workspace ownership transferred.', new_owner_user_id: 2 }),
      });
    });

    await page.goto('/settings/danger');

    const transferBtn = page.getByRole('button', { name: /Transfer ownership/i });
    await expect(transferBtn).toBeDisabled();
    await page.getByLabel('New owner').selectOption('2');
    await expect(transferBtn).toBeEnabled();
    await transferBtn.click();

    await expect(page.getByText(/ownership transferred/i)).toBeVisible();
    expect(transferBody?.new_owner_user_id).toBe(2);
  });

  // #4210 — Export / Transfer / Delete are Owner-only server-side; a plain
  // Admin used to see all three enabled and 403 on every click. Every write
  // endpoint below is mocked to fail the pipeline (500) rather than succeed, so
  // this proves the point by construction: if any control were reachable, the
  // spec would surface that failure instead of passing quietly.
  test('an Admin (workspace_role 300) gets no enabled danger-zone button that 403s', async ({
    page,
  }) => {
    await setupDanger(page, { workspaceRole: 300 });
    await page.route('**/api/v1/workspace/', (r) =>
      r.fulfill({ status: 200, contentType: 'application/json', body: pj(WORKSPACE) }),
    );
    await page.route('**/api/v1/workspace/export/', (r) =>
      r.fulfill({
        status: 403,
        contentType: 'application/json',
        body: pj({ detail: 'Only the workspace Owner can perform this action.' }),
      }),
    );
    await page.route('**/api/v1/workspace/transfer-ownership/', (r) =>
      r.fulfill({
        status: 403,
        contentType: 'application/json',
        body: pj({ detail: 'Only the workspace Owner can perform this action.' }),
      }),
    );
    await page.route('**/api/v1/workspace/', async (r) => {
      if (r.request().method() === 'DELETE') {
        await r.fulfill({
          status: 403,
          contentType: 'application/json',
          body: pj({ detail: 'Only the workspace Owner can delete the workspace.' }),
        });
        return;
      }
      await r.fulfill({ status: 200, contentType: 'application/json', body: pj(WORKSPACE) });
    });

    await page.goto('/settings/danger');

    const exportBtn = page.getByRole('button', { name: 'Export all data' });
    const transferBtn = page.getByRole('button', { name: /Transfer ownership/i });
    const ownerSelect = page.getByLabel('New owner');
    const confirmInput = page.getByRole('textbox', { name: /^Type .+ to delete this workspace/ });
    const deleteBtn = page.getByRole('button', { name: 'Delete workspace permanently' });

    await expect(exportBtn).toBeDisabled();
    await expect(transferBtn).toBeDisabled();
    await expect(ownerSelect).toBeDisabled();
    await expect(confirmInput).toBeDisabled();
    await expect(deleteBtn).toBeDisabled();

    // The reason is stated, not just implied by a disabled attribute.
    await expect(page.getByText('Requires the workspace Owner role.')).toHaveCount(3);

    // A workspace Admin still has a project-admin front door to /auth/me's
    // can_access_admin_settings, so the page itself renders (no redirect) —
    // the gate is the disabled state above, not route access.
    await expect(page.getByRole('heading', { name: 'Archive / Delete' })).toBeVisible();
  });
});

// ---------------------------------------------------------------------------
// System group on the consolidated page (#2298)
// ---------------------------------------------------------------------------

// 5 components: 3 ok, 1 warn, 1 unknown → "2 of 5 components degraded"; 2 parked.
const SYS_HEALTH = {
  generated_at: '2026-05-25T12:00:00Z',
  components: [
    { key: 'outbox', label: 'Outbox dispatcher', status: 'ok', state_label: 'Healthy', meta: '' },
    { key: 'beat', label: 'Celery Beat', status: 'ok', state_label: 'Live', meta: '' },
    {
      key: 'dead_letter',
      label: 'Dead-letter alerting',
      status: 'warn',
      state_label: '2 parked',
      meta: '',
    },
    {
      key: 'notify',
      label: 'Notification dispatcher',
      status: 'ok',
      state_label: 'Draining',
      meta: '',
    },
    {
      key: 'retention_purge',
      label: 'Retention purge',
      status: 'unknown',
      state_label: 'No telemetry',
      meta: '',
    },
  ],
  beat: {
    last_heartbeat: '2026-05-25T11:59:52Z',
    seconds_since: 8,
    stale: false,
    stale_threshold_seconds: 120,
  },
  scheduled_tasks: [],
  dead_letter: {
    parked: 2,
    oldest_age_seconds: 8400,
    top_cause: 'ConnectionError',
    by_status: { dead: 2 },
  },
  retention: [],
  telemetry: {
    enabled: true,
    endpoint: 'otel-collector.internal:4317',
    endpoint_configured: true,
    protocol: 'grpc',
    service_name: 'trueppm-api',
    service_version: '0.5.0',
    edition: 'community',
    traces_enabled: true,
    metrics_enabled: true,
    sampler: 'parentbased_always_on',
    sampler_arg: '',
    live: {
      available: true,
      window_seconds: 60,
      pods_reporting: 3,
      traces: {
        state: 'healthy',
        last_success_at: '2026-05-25T11:59:52Z',
        last_success_age_seconds: 8,
        items_per_window: 1204,
        last_error: null,
        last_error_at: null,
        pods_reporting: 2,
      },
      metrics: {
        state: 'healthy',
        last_success_at: '2026-05-25T11:59:52Z',
        last_success_age_seconds: 8,
        items_per_window: 340,
        last_error: null,
        last_error_at: null,
        pods_reporting: 3,
      },
    },
  },
  // #2316: read-only rate-limiting posture — enabled in the baseline fixture.
  security: { rate_limiting_enabled: true },
};

const SYS_RETENTION = {
  policies: [
    {
      key: 'HISTORY_RETENTION_DAYS',
      label: 'Event history',
      note: 'Event history note',
      unit: 'days',
      value: 90,
      enabled: true,
      row_count: 1234,
      bytes: 480_000_000,
    },
  ],
  schedule: {
    frequency: 'daily',
    time_of_day_utc: '02:00:00',
    day_of_week: null,
    on_failure: 'continue',
  },
  runs: [],
};

const SYS_TRASH = [
  {
    id: 't1',
    name: 'Orion',
    code: 'ORN',
    deleted_by_name: 'AK',
    deleted_at: '2026-05-20T10:00:00Z',
    days_remaining: 25,
    can_restore: true,
  },
  {
    id: 't2',
    name: 'Gemini',
    code: '',
    deleted_by_name: 'AK',
    deleted_at: '2026-05-21T10:00:00Z',
    days_remaining: 26,
    can_restore: false,
  },
];

async function setupWithSystem(page: Page) {
  await setup(page);
  await page.route('**/api/v1/health/system/', (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: pj(SYS_HEALTH) }),
  );
  await page.route('**/api/v1/health/retention/', (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: pj(SYS_RETENTION) }),
  );
  await page.route('**/api/v1/projects/trash/', (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: pj(SYS_TRASH) }),
  );
}

test.describe('Workspace settings — System group is part of the scroll surface (#2298)', () => {
  test('System items are scroll-spy sections, not route departures', async ({ page }) => {
    await setupWithSystem(page);
    await page.goto('/settings');

    // The rail lists the four System items as scroll-spy BUTTONS (no `to`), not
    // external route links — and the old "Opens a separate page" caption is gone.
    const nav = page.getByRole('navigation', { name: 'Settings sections' });
    await nav.getByRole('button', { name: 'Advanced' }).click();
    for (const name of [
      'System health',
      'API rate limiting',
      'Observability',
      'Retention & purge',
      'Trash',
    ]) {
      await expect(nav.getByRole('button', { name })).toBeVisible();
    }
    await expect(page.getByText('Opens a separate page')).toHaveCount(0);

    // The API rate-limiting card shows the enabled status from the baseline fixture.
    const rateLimitCard = page.locator('[data-settings-section="rate-limit"]');
    await expect(rateLimitCard.getByRole('heading', { name: 'API rate limiting' })).toBeVisible();
    // `exact` so the status chip doesn't collide with "…_ENABLED" in the env-var note.
    await expect(rateLimitCard.getByText('Enabled', { exact: true })).toBeVisible();

    // The System-health landing card shows a rolled-up status + dead-letter token
    // and links to the live console (which stays on its own route).
    await expect(page.getByText('2 of 5 components degraded')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Dead-letters: 2' })).toHaveAttribute(
      'href',
      /\/settings\/health\/dead-letters$/,
    );
    await expect(page.getByRole('link', { name: /Open console/ })).toHaveAttribute(
      'href',
      /\/settings\/health$/,
    );

    // Observability + Retention render their real forms inline (not cards).
    await expect(page.getByRole('heading', { name: 'Observability' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Retention & purge' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Retention windows' })).toBeVisible();
  });

  test('scrolling the content reaches the System sections down to Trash', async ({ page }) => {
    await setupWithSystem(page);
    await page.goto('/settings');

    const scroll = page.getByTestId('settings-content-scroll');
    await expect(scroll).toBeVisible();

    // Trash is now the LAST scroll section — before, the scroll dead-ended at
    // Archive/Delete and System was unreachable.
    const trashRail = page
      .getByRole('navigation', { name: 'Settings sections' })
      .getByRole('button', {
        name: 'Trash',
      });
    await expect(trashRail).toHaveCount(0); // folded under Advanced until reached (#3718)

    await scroll.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });

    // The at-bottom guard advances the rail highlight to the final (Trash) item,
    // and the Trash landing card is on-screen with its "Open trash" jump.
    await expect(trashRail).toHaveAttribute('aria-current', 'true');
    await expect(page.getByText('2 deleted projects')).toBeVisible();
    await expect(page.getByRole('link', { name: /Open trash/ })).toHaveAttribute(
      'href',
      /\/settings\/trash$/,
    );
  });

  test('surfaces the admin banner and a critical card when API rate limiting is off (#2316)', async ({
    page,
  }) => {
    await setup(page);
    // Same System-group setup, but the operator has switched off all throttling.
    await page.route('**/api/v1/health/system/', (r) =>
      r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: pj({ ...SYS_HEALTH, security: { rate_limiting_enabled: false } }),
      }),
    );
    await page.route('**/api/v1/health/retention/', (r) =>
      r.fulfill({ status: 200, contentType: 'application/json', body: pj(SYS_RETENTION) }),
    );
    await page.route('**/api/v1/projects/trash/', (r) =>
      r.fulfill({ status: 200, contentType: 'application/json', body: pj(SYS_TRASH) }),
    );

    await page.goto('/settings');

    // The shell's status slot announces the disabled posture on every page.
    await expect(statusSlot(page)).toHaveAttribute('data-kind', 'rate-limit');
    await expect(statusSlot(page)).toContainText('Rate limiting off');

    // The System-group card shows the critical "Disabled" status + env-var note.
    const rateLimitCard = page.locator('[data-settings-section="rate-limit"]');
    await expect(rateLimitCard.getByRole('heading', { name: 'API rate limiting' })).toBeVisible();
    await expect(rateLimitCard.getByText('Disabled')).toBeVisible();
    await expect(rateLimitCard.getByText('TRUEPPM_RATE_LIMIT_ENABLED')).toBeVisible();
  });
});

test.describe('Fiscal year custom picker on a tablet (#5657)', () => {
  // The 13px month and day selects do not both fit the column: the day wraps
  // rather than spill out of it (web-rules 366, 516).
  test('month and day stay inside their column at 768px', async ({ page }) => {
    await setup(page);
    await page.route('**/api/v1/workspace/', (r) =>
      r.fulfill({ status: 200, contentType: 'application/json', body: pj(WORKSPACE) }),
    );
    await page.goto('/settings/general');
    await page.getByRole('button', { name: 'Custom…' }).click();
    // Resize after opening, as a tablet rotating would.
    await page.setViewportSize({ width: 768, height: 900 });
    const spill = await page.getByLabel('Fiscal year start month').evaluate((el) => {
      const row = el.parentElement!;
      return row.scrollWidth - row.clientWidth;
    });
    expect(spill).toBeLessThanOrEqual(0);
  });
});
