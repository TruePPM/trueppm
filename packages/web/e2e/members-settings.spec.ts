import { test, expect } from './fixtures/coverage';
import { setupCatchAll } from './fixtures/api-mocks';
import { breadcrumb } from './fixtures/shell2';
import { pinShellV1 } from './fixtures/shell-pin';

/**
 * Project Settings → Members E2E (#144).
 *
 * Golden path: navigate to Settings tab → Members sub-tab renders member list.
 * OWNER-only controls: role picker visible for Team Member, hidden for non-OWNER viewer.
 * Role change: PATCH dispatched on role picker change.
 * Remove member: DELETE dispatched on Remove click.
 * Invite: search typeahead + select + Add dispatches POST.
 * Leave: self-remove with confirmation dialog; sole-owner guard shows "Can't leave".
 */

const PROJECT_ID = 'e2e-members-00000000-0000-0000-0000-000000000144';
const ME_ID = 'user-alice';
const BOB_ID = 'user-bob';
const MEM_ALICE_ID = 'mem-alice';
const MEM_BOB_ID = 'mem-bob';

const FIXTURE_PROJECT = {
  id: PROJECT_ID,
  name: 'Members Test Project',
  description: '',
  start_date: '2026-01-01',
  calendar: 'default',
  methodology: 'HYBRID',
  // Default new-member role (ADR-0363, #157) — drives the Members-tab setting and
  // seeds the invite form's role picker.
  default_member_role: 100,
  default_member_role_label: 'Team Member',
};

const FIXTURE_ME = {
  can_access_admin_settings: true,
  id: ME_ID,
  username: 'alice',
  display_name: 'Alice',
  initials: 'AL',
  email: 'alice@example.com',
};

const FIXTURE_MEMBERS = [
  {
    id: MEM_ALICE_ID,
    server_version: 1,
    project: PROJECT_ID,
    user: ME_ID,
    user_detail: { id: ME_ID, username: 'alice', email: 'alice@example.com' },
    role: 400,
    role_label: 'Project Admin',
    joined_at: '2026-04-12T12:00:00Z',
    role_changed_at: null,
    other_active_project_count: 0,
    other_active_project_names: [],
  },
  {
    // bob's role was changed after joining — exercises the access-evidence
    // "Role changed" line (#590). bob is also on 2 other active projects, with
    // names visible to the viewer — exercises the resource-load badge (#598).
    id: MEM_BOB_ID,
    server_version: 1,
    project: PROJECT_ID,
    user: BOB_ID,
    user_detail: { id: BOB_ID, username: 'bob', email: 'bob@example.com' },
    role: 100,
    role_label: 'Team Member',
    joined_at: '2026-04-12T12:00:00Z',
    role_changed_at: '2026-05-01T12:00:00Z',
    other_active_project_count: 2,
    other_active_project_names: ['Apollo', 'Gemini'],
  },
];

const FIXTURE_SEARCH_RESULTS = [
  { id: 'user-carol', username: 'carol', display_name: 'Carol', initials: 'CA' },
];

type Page = import('@playwright/test').Page;

async function setup(page: Page, { ownerCount = 1 }: { ownerCount?: number } = {}) {
  await page.addInitScript(() => {
    localStorage.setItem(
      'trueppm-auth',
      JSON.stringify({
        state: { accessToken: 'e2e-token', refreshToken: 'e2e-refresh', isAuthenticated: true },
        version: 0,
      }),
    );
  });

  const pj = (data: unknown) => JSON.stringify(data);

  // Catch-all 401-guard FIRST (ADR-0146): ProjectSettingsPage mounts every
  // section on one scrolling page, so sibling sections (workflow, guardrails,
  // integrations, notifications, …) fire their own endpoints too. Without this
  // net those unmocked requests hit the preview server, 401, and trip the
  // session-expired modal — which replaces the app and detaches the Members
  // controls (issue 1572 / #1190 class). Specific routes below override it.
  await setupCatchAll(page);
  await page.route('**/api/v1/projects/', (r) =>
    r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: pj({ count: 1, next: null, previous: null, results: [FIXTURE_PROJECT] }),
    }),
  );
  await page.route(`**/api/v1/projects/${PROJECT_ID}/`, (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: pj(FIXTURE_PROJECT) }),
  );
  await page.route('**/api/v1/auth/me/', (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: pj(FIXTURE_ME) }),
  );
  await page.route('**/api/v1/projects/*/presence/', (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: pj([]) }),
  );
  await page.route('**/api/v1/projects/*/status-summary/', (r) =>
    r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: pj({
        task_count: 0,
        health_band: 'on_track',
        monte_carlo_p80: null,
        at_risk_count: 0,
        critical_count: 0,
      }),
    }),
  );
  await page.route('**/api/v1/projects/*/attention/', (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: pj({ items: [] }) }),
  );
  await page.route('**/api/v1/projects/*/my-tasks/', (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: pj({ tasks: [] }) }),
  );

  // Members endpoint — distinguish ?self=true (role check) from list view
  const owners =
    ownerCount > 1
      ? [
          FIXTURE_MEMBERS[0],
          {
            ...FIXTURE_MEMBERS[0],
            id: 'mem-carol',
            user: 'user-carol',
            user_detail: { id: 'user-carol', username: 'carol', email: 'carol@example.com' },
            role: 400,
            role_label: 'Project Admin',
          },
        ]
      : [FIXTURE_MEMBERS[0]];
  const allMembers = [...owners.slice(0, ownerCount), FIXTURE_MEMBERS[1]];

  await page.route(`**/api/v1/projects/${PROJECT_ID}/members/**`, (r) => {
    const url = r.request().url();
    if (url.includes('self=true')) {
      return r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: pj([{ id: MEM_ALICE_ID, role: 400 }]),
      });
    }
    return r.fulfill({ status: 200, contentType: 'application/json', body: pj(allMembers) });
  });

  await page.route('**/api/v1/users/search/**', (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: pj(FIXTURE_SEARCH_RESULTS) }),
  );

  // Mention groups (#515) — MembersTab mounts MentionGroupsSection, which reads
  // this list endpoint. It returns a bare array (not a DRF page), so it MUST be
  // mocked explicitly; the catch-all's {count,results} object shape would crash
  // the section (CLAUDE object-endpoint rule). Empty by default; the
  // mention-groups describe below overrides it with fixtures.
  await page.route(`**/api/v1/projects/${PROJECT_ID}/mention-groups/`, (r) => {
    if (r.request().method() === 'GET') {
      return r.fulfill({ status: 200, contentType: 'application/json', body: pj([]) });
    }
    return r.continue();
  });
}

// ---------------------------------------------------------------------------
// Golden path — Settings tab + member list
// ---------------------------------------------------------------------------

test.describe('Members Settings — golden path', () => {
  // The previous layout's top bar. Shell v2's counterpart is the spec below.
  test('top-bar location switcher is suppressed on settings routes (ADR-0128 §C)', async ({
    page,
  }) => {
    await pinShellV1(page);
    await setup(page);
    await page.goto(`/projects/${PROJECT_ID}/settings/members`);
    // The SettingsShell owns the scope switcher on settings routes (rule 123 /
    // ADR-0128 §C), so the top bar's `Location` switcher self-suppresses. Since
    // #1643 the canonical `View` landmark lives in the persistent left rail (not
    // the top bar), so it is present on every route — it is no longer the proxy
    // for "settings chrome is active"; the `Location` switcher is.
    await expect(page.getByRole('navigation', { name: 'Location' })).toHaveCount(0);
  });

  test('the breadcrumb on a settings route is not a second scope switcher (ADR-0128 §C)', async ({
    page,
  }) => {
    await setup(page);
    await page.goto(`/projects/${PROJECT_ID}/settings/members`);
    // The SettingsShell's own switcher is up, and the breadcrumb only names the place.
    await expect(breadcrumb(page)).toContainText('Settings');
    await expect(breadcrumb(page).getByRole('button')).toHaveCount(0);
  });

  test('settings shell chrome identifies the active project', async ({ page }) => {
    await setup(page);
    await page.goto(`/projects/${PROJECT_ID}/settings/members`);
    // Wayfinding in settings is the SettingsShell rail + context pill, not a
    // tab (rule 123): the sections nav is present and the pill names the project.
    // Scope to #main-content — the unified shell bar's adaptive breadcrumb (ADR-0134)
    // also names the project but is display:none while the rail is open, so an
    // unscoped `.first()` would resolve to that hidden node.
    await expect(page.getByRole('navigation', { name: 'Settings sections' })).toBeVisible();
    await expect(
      page.locator('#main-content').getByText('Members Test Project').first(),
    ).toBeVisible();
  });

  test('member list renders alice and bob', async ({ page }) => {
    await setup(page);
    await page.goto(`/projects/${PROJECT_ID}/settings/members`);
    // Two <p> elements per row contain 'alice' (username + email), so scope to row.
    await expect(page.locator('li').filter({ hasText: 'alice' }).first()).toBeVisible();
    await expect(page.locator('li').filter({ hasText: 'bob' }).first()).toBeVisible();
  });

  test('shows (you) label next to current user', async ({ page }) => {
    await setup(page);
    await page.goto(`/projects/${PROJECT_ID}/settings/members`);
    await expect(page.getByText('(you)')).toBeVisible();
  });

  test('shows access-evidence join date and role-change date (#590)', async ({ page }) => {
    await setup(page);
    await page.goto(`/projects/${PROJECT_ID}/settings/members`);
    // alice has never changed role since joining → join date only.
    const aliceRow = page.locator('li').filter({ hasText: 'alice' }).first();
    await expect(aliceRow.getByText(/Joined/)).toBeVisible();
    await expect(aliceRow.getByText(/Role changed/)).toHaveCount(0);
    // bob's role changed after joining → both lines present.
    const bobRow = page.locator('li').filter({ hasText: 'bob' }).first();
    await expect(bobRow.getByText(/Joined/)).toBeVisible();
    await expect(bobRow.getByText(/Role changed/)).toBeVisible();
  });

  test('OWNER badge shown for alice (Project Admin, non-editable)', async ({ page }) => {
    await setup(page);
    await page.goto(`/projects/${PROJECT_ID}/settings/members`);
    // Scope to alice's row — the consolidated settings shell (ADR-0146) mounts
    // every section on one page, and the Danger Zone's transfer-ownership copy
    // (#3524) also names "Project Admin", so an unscoped getByText collides
    // with it under Playwright's strict mode.
    const aliceRow = page.locator('li').filter({ hasText: 'alice' }).first();
    await expect(aliceRow.getByText('Project Admin', { exact: true })).toBeVisible();
  });

  test('shows the other-active-projects badge with names tooltip (#598)', async ({ page }) => {
    await setup(page);
    await page.goto(`/projects/${PROJECT_ID}/settings/members`);
    // bob is on 2 other active projects, with names visible to the viewer.
    const bobRow = page.locator('li').filter({ hasText: 'bob' }).first();
    const badge = bobRow.getByText('+2 other projects');
    await expect(badge).toBeVisible();
    await expect(badge).toHaveAttribute('title', 'Also on: Apollo, Gemini');
    // alice carries no other active projects → no badge on her row.
    const aliceRow = page.locator('li').filter({ hasText: 'alice' }).first();
    await expect(aliceRow.getByText(/other project/)).toHaveCount(0);
  });

  test('invite form visible to OWNER', async ({ page }) => {
    await setup(page);
    await page.goto(`/projects/${PROJECT_ID}/settings/members`);
    await expect(page.getByRole('heading', { name: /add member/i })).toBeVisible();
  });

  test('shows "must have account" hint in invite form', async ({ page }) => {
    await setup(page);
    await page.goto(`/projects/${PROJECT_ID}/settings/members`);
    await expect(page.getByText(/must have an existing TruePPM account/i)).toBeVisible();
  });
});

// ---------------------------------------------------------------------------
// Role change
// ---------------------------------------------------------------------------

test.describe('Members Settings — role change', () => {
  test('PATCH dispatched when role picker changes for bob', async ({ page }) => {
    await setup(page);

    let patchBody: unknown;
    await page.route(`**/api/v1/projects/${PROJECT_ID}/members/${MEM_BOB_ID}/`, (r) => {
      if (r.request().method() === 'PATCH') {
        patchBody = r.request().postDataJSON();
        return r.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ...FIXTURE_MEMBERS[1],
            role: 200,
            role_label: 'Resource Manager',
          }),
        });
      }
      return r.continue();
    });

    await page.goto(`/projects/${PROJECT_ID}/settings/members`);
    // Bob's row has the role picker (Team Member, role=100)
    const bobRow = page.locator('li').filter({ hasText: 'bob' }).first();
    await bobRow.getByRole('combobox').selectOption('200');

    await expect.poll(() => patchBody).toEqual({ role: 200 });
  });
});

// ---------------------------------------------------------------------------
// Remove member
// ---------------------------------------------------------------------------

test.describe('Members Settings — remove member', () => {
  test('DELETE dispatched when Remove is clicked for bob', async ({ page }) => {
    await setup(page);

    let deleteDispatched = false;
    await page.route(`**/api/v1/projects/${PROJECT_ID}/members/${MEM_BOB_ID}/`, (r) => {
      if (r.request().method() === 'DELETE') {
        deleteDispatched = true;
        return r.fulfill({ status: 204 });
      }
      return r.continue();
    });

    await page.goto(`/projects/${PROJECT_ID}/settings/members`);
    const bobRow = page.locator('li').filter({ hasText: 'bob' }).first();
    await bobRow.getByRole('button', { name: /remove bob/i }).click();
    await expect(bobRow.getByText('Remove bob?')).toBeVisible();
    expect(deleteDispatched).toBe(false);
    await bobRow.getByRole('button', { name: 'Remove', exact: true }).click();

    await expect.poll(() => deleteDispatched).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Invite form
// ---------------------------------------------------------------------------

test.describe('Members Settings — invite form', () => {
  test('search dropdown appears after typing 2+ characters', async ({ page }) => {
    await setup(page);
    await page.goto(`/projects/${PROJECT_ID}/settings/members`);
    await page.getByRole('combobox', { name: /search/i }).fill('ca');
    await expect(page.getByRole('option', { name: /carol/i })).toBeVisible();
  });

  test('Add button disabled before user is selected', async ({ page }) => {
    await setup(page);
    await page.goto(`/projects/${PROJECT_ID}/settings/members`);
    await expect(page.getByRole('button', { name: /^add$/i })).toBeDisabled();
  });

  test('POST dispatched after selecting user and clicking Add', async ({ page }) => {
    await setup(page);

    let postBody: unknown;
    await page.route(`**/api/v1/projects/${PROJECT_ID}/members/`, (r) => {
      if (r.request().method() === 'POST') {
        postBody = r.request().postDataJSON();
        return r.fulfill({
          status: 201,
          contentType: 'application/json',
          body: JSON.stringify({
            id: 'mem-carol',
            server_version: 1,
            project: PROJECT_ID,
            user: 'user-carol',
            user_detail: { id: 'user-carol', username: 'carol', email: 'carol@example.com' },
            role: 100,
            role_label: 'Team Member',
            joined_at: '2026-05-24T12:00:00Z',
            role_changed_at: null,
          }),
        });
      }
      return r.continue();
    });

    await page.goto(`/projects/${PROJECT_ID}/settings/members`);
    await page.getByRole('combobox', { name: /search/i }).fill('ca');
    await page.getByRole('option', { name: /carol/i }).click();
    await page.getByRole('button', { name: /^add$/i }).click();

    await expect.poll(() => postBody).toMatchObject({ user: 'user-carol', role: 100 });
  });
});

// ---------------------------------------------------------------------------
// Default role for new members (ADR-0363, #157)
// ---------------------------------------------------------------------------

test.describe('Members Settings — default member role', () => {
  test('setting is visible with the project current default (Admin+)', async ({ page }) => {
    await setup(page);
    await page.goto(`/projects/${PROJECT_ID}/settings/members`);
    await expect(
      page.getByRole('heading', { name: /default role for new members/i }),
    ).toBeVisible();
    // Reflects FIXTURE_PROJECT.default_member_role = 100 (Team Member).
    await expect(page.getByRole('combobox', { name: /default role for new members/i })).toHaveValue(
      '100',
    );
  });

  test('changing the picker PATCHes default_member_role on the project', async ({ page }) => {
    await setup(page);

    let patchBody: unknown;
    await page.route(`**/api/v1/projects/${PROJECT_ID}/`, (r) => {
      if (r.request().method() === 'PATCH') {
        patchBody = r.request().postDataJSON();
        return r.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ...FIXTURE_PROJECT, default_member_role: 300 }),
        });
      }
      return r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(FIXTURE_PROJECT),
      });
    });

    await page.goto(`/projects/${PROJECT_ID}/settings/members`);
    await page.getByRole('combobox', { name: /default role for new members/i }).selectOption('300');

    await expect.poll(() => patchBody).toEqual({ default_member_role: 300 });
  });

  // #3542 — before the fix, `isLoading || !project` never cleared on a failed
  // GET (`isLoading` settles to false on a terminal failure, but `!project`
  // stays true forever) — the setting pulsed a skeleton placeholder with no
  // error and no retry.
  test('a failed project GET surfaces Retry on the setting, not a perpetual skeleton', async ({
    page,
  }) => {
    await setup(page);

    let healed = false;
    await page.route(`**/api/v1/projects/${PROJECT_ID}/`, (r) => {
      // Fail until Retry is clicked: sections mount after the failure settles and re-fetch on mount (#3005).
      if (!healed) {
        return r.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ detail: 'boom' }),
        });
      }
      return r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(FIXTURE_PROJECT),
      });
    });

    await page.goto(`/projects/${PROJECT_ID}/settings/members`);

    // `useProject` backs several sections on this consolidated page (General,
    // Danger Zone, …), so more than one "Retry" card can be on the page at
    // once — scope to this setting's own `<section aria-labelledby>` region.
    const setting = page.getByRole('region', { name: /Default role for new members/i });
    // Two rounds of one retry each (#3005) put ~2 s of backoff before the error
    // settles; app boot on a CI runner eats the rest of the default 5 s.
    await expect(setting.getByText("Couldn't load this setting.")).toBeVisible({
      timeout: 15_000,
    });
    await expect(
      setting.getByRole('combobox', { name: /default role for new members/i }),
    ).toHaveCount(0);

    healed = true;
    await setting.getByRole('button', { name: 'Retry' }).click();
    await expect(
      setting.getByRole('combobox', { name: /default role for new members/i }),
    ).toBeVisible();
  });

  test('invite form role picker is seeded from the project default', async ({ page }) => {
    await setup(page);
    await page.goto(`/projects/${PROJECT_ID}/settings/members`);
    // The invite form's own Role picker (accessible name "Role") starts at the
    // project default (100), not a hardcoded value.
    await expect(page.getByRole('combobox', { name: /^role$/i })).toHaveValue('100');
  });
});

// ---------------------------------------------------------------------------
// Leave project
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// User-defined @mention groups (#515)
// ---------------------------------------------------------------------------

const FIXTURE_GROUP = {
  id: 'grp-subs',
  server_version: 1,
  project: PROJECT_ID,
  name: 'subcontractors',
  description: 'Site subs',
  email_default_on: false,
  members: [{ id: BOB_ID, username: 'bob' }],
  member_count: 1,
  muted_by_me: false,
};

test.describe('Members Settings — mention groups', () => {
  test('empty state renders when no groups exist', async ({ page }) => {
    // alice is OWNER (>= ADMIN) so the create hint shows.
    await setup(page);
    await page.goto(`/projects/${PROJECT_ID}/settings/members`);
    await expect(page.getByRole('heading', { name: /mention groups/i })).toBeVisible();
    await expect(page.getByText(/No mention groups yet/i)).toBeVisible();
  });

  test('renders an existing group with its @name, member count, and Mute', async ({ page }) => {
    await setup(page);
    await page.route(`**/api/v1/projects/${PROJECT_ID}/mention-groups/`, (r) => {
      if (r.request().method() === 'GET') {
        return r.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify([FIXTURE_GROUP]),
        });
      }
      return r.continue();
    });
    await page.goto(`/projects/${PROJECT_ID}/settings/members`);
    const row = page.getByRole('list', { name: 'Mention groups' }).locator('li').first();
    await expect(row.getByText('@subcontractors')).toBeVisible();
    await expect(row.getByRole('button', { name: /^Mute$/ })).toBeVisible();
  });

  test('POST dispatched when creating a group', async ({ page }) => {
    await setup(page);
    let postBody: unknown;
    await page.route(`**/api/v1/projects/${PROJECT_ID}/mention-groups/`, (r) => {
      if (r.request().method() === 'POST') {
        postBody = r.request().postDataJSON();
        return r.fulfill({
          status: 201,
          contentType: 'application/json',
          body: JSON.stringify({
            ...FIXTURE_GROUP,
            name: 'inspectors',
            members: [],
            member_count: 0,
          }),
        });
      }
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) });
    });
    await page.goto(`/projects/${PROJECT_ID}/settings/members`);
    await page.getByLabel('Group name').fill('inspectors');
    await page.getByRole('button', { name: /new group/i }).click();
    await expect.poll(() => postBody).toMatchObject({ name: 'inspectors' });
  });

  test('reserved-name error surfaces inline (error state)', async ({ page }) => {
    await setup(page);
    await page.route(`**/api/v1/projects/${PROJECT_ID}/mention-groups/`, (r) => {
      if (r.request().method() === 'POST') {
        return r.fulfill({
          status: 400,
          contentType: 'application/json',
          body: JSON.stringify({
            name: ["'@admins' is a reserved automatic group and cannot be used."],
          }),
        });
      }
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) });
    });
    await page.goto(`/projects/${PROJECT_ID}/settings/members`);
    await page.getByLabel('Group name').fill('admins');
    await page.getByRole('button', { name: /new group/i }).click();
    await expect(
      page.getByRole('alert').filter({ hasText: /reserved automatic group/i }),
    ).toBeVisible();
  });
});

test.describe('Members Settings — leave project', () => {
  test('sole owner sees "Can\'t leave" instead of Leave button', async ({ page }) => {
    // ownerCount=1 → alice is sole owner
    await setup(page, { ownerCount: 1 });
    await page.goto(`/projects/${PROJECT_ID}/settings/members`);
    await expect(page.getByText("Can't leave")).toBeVisible();
  });

  test('non-sole owner sees Leave button that opens confirmation', async ({ page }) => {
    // ownerCount=2 → two owners, alice can leave
    await setup(page, { ownerCount: 2 });
    await page.goto(`/projects/${PROJECT_ID}/settings/members`);
    const aliceRow = page.locator('li').filter({ hasText: 'alice' }).first();
    await aliceRow.getByRole('button', { name: /leave project/i }).click();
    await expect(aliceRow.getByText('Leave project?')).toBeVisible();
  });

  test('Cancel in leave dialog dismisses without DELETE', async ({ page }) => {
    await setup(page, { ownerCount: 2 });

    let deleteDispatched = false;
    await page.route(`**/api/v1/projects/${PROJECT_ID}/members/${MEM_ALICE_ID}/`, (r) => {
      if (r.request().method() === 'DELETE') deleteDispatched = true;
      return r.continue();
    });

    await page.goto(`/projects/${PROJECT_ID}/settings/members`);
    const aliceRow = page.locator('li').filter({ hasText: 'alice' }).first();
    await aliceRow.getByRole('button', { name: /leave project/i }).click();
    await aliceRow.getByRole('button', { name: /cancel/i }).click();

    await expect(aliceRow.getByText('Leave project?')).not.toBeVisible();
    expect(deleteDispatched).toBe(false);
  });
});
