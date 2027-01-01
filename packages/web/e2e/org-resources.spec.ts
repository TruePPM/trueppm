import { test, expect } from './fixtures/coverage';
import { railNav } from './fixtures/shell2';
import { setupCatchAll } from './fixtures/api-mocks';
import { assignmentVerdict } from './fixtures/assignment-check';
import type { Page } from '@playwright/test';

/**
 * Org-level resource management E2E (issue #155).
 * Covers: /resources page loads, create resource, deactivate, restore,
 * and inline-create from the roster combobox.
 */

const PROJECT_ID = 'e2e-proj-00000000-0000-0000-0000-000000000001';

const FIXTURE_PROJECTS = [
  {
    id: PROJECT_ID,
    name: 'Omega Launch',
    description: '',
    start_date: '2026-01-01',
    calendar: 'default',
  },
];

const FIXTURE_RESOURCES = [
  {
    id: 'res-1',
    server_version: 1,
    name: 'Alice Nguyen',
    email: 'alice@example.com',
    job_role: 'Frontend Engineer',
    max_units: '1.00',
    is_deleted: false,
    skills: [],
  },
  {
    id: 'res-2',
    server_version: 1,
    name: 'Bob Carter',
    email: 'bob@example.com',
    job_role: 'Designer',
    max_units: '0.50',
    is_deleted: false,
    skills: [],
  },
];

const FIXTURE_RESOURCES_WITH_DEACTIVATED = [
  ...FIXTURE_RESOURCES,
  {
    id: 'res-3',
    server_version: 2,
    name: 'Charlie Lee',
    email: 'charlie@example.com',
    job_role: 'Engineer',
    max_units: '1.00',
    is_deleted: true,
    skills: [],
  },
];

async function seedAuthAndNavigate(page: import('@playwright/test').Page, path = '/resources') {
  await page.addInitScript(() => {
    localStorage.setItem(
      'trueppm-auth',
      JSON.stringify({
        state: { accessToken: 'fake-jwt', refreshToken: 'fake-refresh', isAuthenticated: true },
        version: 0,
      }),
    );
  });
  await page.goto(path);
}

async function mockResourceRoutes(
  page: import('@playwright/test').Page,
  resources = FIXTURE_RESOURCES,
) {
  const paginated = (results: object[]) => ({
    count: results.length,
    next: null,
    previous: null,
    results,
  });

  // Register the catch-all FIRST (last-registered wins) so unmocked shell
  // endpoints (auth/me, me/work, programs, workspace, token refresh) resolve to
  // a 404 instead of falling through and 401-ing — a 401 on refresh trips the
  // session-expired teardown, which races the resource list and flakes the
  // whole spec (surfaced while wiring inline skill add, issue 1612).
  await setupCatchAll(page);

  // These routes fulfill DELETE, /restore/ and ?include_deleted=true unconditionally,
  // which since #3569 models a caller holding **workspace ADMIN** — the floor the
  // server now enforces on the deactivation lifecycle.
  // The mocks are deliberately not made gate-aware: these specs cover the catalog UI's
  // behavior, and the gate itself is covered server-side in
  // packages/api/tests/apps/resources/test_org_resources.py. Read a passing spec here
  // as "the workspace-admin flow works", never as "any catalog admin can do this".
  //
  // The catalog toolbar's "Show deactivated" toggle renders only for a workspace
  // Admin (#3569) — ?include_deleted=true is silently ignored below that floor, so an
  // always-visible toggle would be a dead control. Without this /auth/me the catch-all
  // 404s it, the page sees no workspace_role, and the toggle is hidden.
  await page.route('**/api/v1/auth/me/', (route) =>
    route.fulfill({
      json: {
        id: 'u1',
        username: 'admin',
        display_name: 'Admin',
        initials: 'AD',
        email: 'admin@example.com',
        can_access_admin_settings: true,
        // 300 = WorkspaceRole.ADMIN
        workspace_role: 300,
      },
    }),
  );

  // Stateful lists so mutations are reflected in subsequent GET re-fetches.
  const deletedIds = new Set<string>();
  const created: typeof resources = [];

  await page.route('**/api/v1/projects/**', (route) =>
    route.fulfill({ json: paginated(FIXTURE_PROJECTS) }),
  );
  await page.route('**/api/v1/resources/**', async (route) => {
    const url = new URL(route.request().url());
    if (route.request().method() === 'GET') {
      const includeDeleted = url.searchParams.get('include_deleted') === 'true';
      if (includeDeleted) {
        return route.fulfill({ json: paginated(FIXTURE_RESOURCES_WITH_DEACTIVATED) });
      }
      const active = [...resources, ...created].filter((r) => !deletedIds.has(r.id));
      const id = /\/resources\/([^/]+)\/$/.exec(url.pathname)?.[1];
      if (id) {
        const found = active.find((r) => r.id === id);
        if (!found) return route.fulfill({ status: 404, json: { detail: 'Not found.' } });
        return route.fulfill({ json: found });
      }
      return route.fulfill({ json: paginated(active) });
    }
    if (route.request().method() === 'POST' && url.pathname.endsWith('/restore/')) {
      return route.fulfill({
        status: 200,
        json: { ...FIXTURE_RESOURCES_WITH_DEACTIVATED[2], is_deleted: false },
      });
    }
    if (route.request().method() === 'POST') {
      const body = JSON.parse(route.request().postData() ?? '{}') as { name: string };
      const newResource = { id: 'res-new', server_version: 1, name: body.name, email: '', job_role: '', max_units: '1.00', is_deleted: false, skills: [] };
      created.push(newResource);
      return route.fulfill({ status: 201, json: newResource });
    }
    if (route.request().method() === 'PATCH') {
      return route.fulfill({ status: 200, json: resources[0] });
    }
    if (route.request().method() === 'DELETE') {
      const id = url.pathname.replace(/\/$/, '').split('/').pop() ?? '';
      deletedIds.add(id);
      return route.fulfill({ status: 204, body: '' });
    }
    return route.continue();
  });
  // Assignments are their own shape; without this the broad resources route above
  // answers them with resource rows. Tests that need rows register after.
  await page.route('**/api/v1/resources/*/assignments/**', (route) =>
    route.fulfill({ json: paginated([]) }),
  );
  // Stateful resource-skills so an inline add is reflected on the next GET.
  const resourceSkills: object[] = [];
  await page.route('**/api/v1/resource-skills/**', (route) => {
    if (route.request().method() === 'POST') {
      const body = JSON.parse(route.request().postData() ?? '{}') as {
        resource: string;
        skill: string;
        proficiency: number;
      };
      const created = {
        id: `rs-${resourceSkills.length + 1}`,
        resource: body.resource,
        skill: body.skill,
        skill_name: body.skill === 'sk-react' ? 'React' : body.skill,
        proficiency: body.proficiency,
      };
      resourceSkills.push(created);
      return route.fulfill({ status: 201, json: created });
    }
    return route.fulfill({ json: paginated(resourceSkills) });
  });

  // Skill catalog autocomplete for the inline add-skill combobox.
  await page.route('**/api/v1/skills/**', (route) => {
    const search = new URL(route.request().url()).searchParams.get('search')?.toLowerCase() ?? '';
    const catalog = [
      { id: 'sk-react', name: 'React', normalized_name: 'react', category: 'Frontend' },
      { id: 'sk-django', name: 'Django', normalized_name: 'django', category: 'Backend' },
    ];
    return route.fulfill({
      json: paginated(catalog.filter((s) => s.name.toLowerCase().includes(search))),
    });
  });
}

// ---------------------------------------------------------------------------
// Golden path: page loads and shows resource list
// ---------------------------------------------------------------------------

test('resources page shows resource list', async ({ page }) => {
  await mockResourceRoutes(page);
  await seedAuthAndNavigate(page);

  await expect(page.getByRole('list', { name: 'Directory' }).first()).toBeVisible();
  await expect(page.getByRole('button', { name: /alice nguyen/i })).toBeVisible();
  await expect(page.getByRole('button', { name: /bob carter/i })).toBeVisible();
});

test('the rail leads to the resource directory', async ({ page }) => {
  await mockResourceRoutes(page);
  await seedAuthAndNavigate(page, '/');

  await railNav(page).getByRole('link', { name: 'People' }).click();
  await page.getByRole('tab', { name: 'Directory' }).click();
  await expect(page).toHaveURL(/\/people\?view=directory$/);
  await expect(page.getByRole('list', { name: 'Directory' }).first()).toBeVisible();
});

// ---------------------------------------------------------------------------
// Create resource
// ---------------------------------------------------------------------------

test('create resource — fills form and submits', async ({ page }) => {
  await mockResourceRoutes(page);
  await seedAuthAndNavigate(page);

  await page.getByRole('button', { name: '+ Add resource' }).click();
  await page.getByLabel('Name').fill('Maria Chen');
  await page.getByLabel('Email').fill('maria@company.com');

  await page.getByRole('button', { name: 'Create resource' }).click();

  // After creation, the new resource should be selected in the list
  await expect(page.getByRole('button', { name: /maria chen/i })).toBeVisible();
});

// ---------------------------------------------------------------------------
// Inline add skill (issue 1612)
// ---------------------------------------------------------------------------

test('add a skill from the resource detail panel', async ({ page }) => {
  await mockResourceRoutes(page);
  await seedAuthAndNavigate(page);

  // Select Alice to open the detail panel.
  await page.getByRole('button', { name: /alice nguyen/i }).click();

  // Expand the inline add-skill control.
  await page.getByRole('button', { name: /\+ add skill/i }).click();

  // Choose a proficiency, then search the catalog and select a skill.
  await page.getByRole('button', { name: 'Expert' }).click();
  await page.getByRole('combobox', { name: /search skills/i }).fill('React');
  await page.getByRole('option', { name: /react/i }).click();

  // The added skill appears as a chip in the Skills list, stating the proficiency
  // that was just chosen — the chip's text is `React` completed by an sr-only
  // `, Expert` (#3200), so `exact: true` on the bare name no longer matches it.
  await expect(page.getByTitle('React, Expert')).toBeVisible();
});

// ---------------------------------------------------------------------------
// Deactivate (soft-delete)
// ---------------------------------------------------------------------------

test('deactivate resource — shows confirm and soft-deletes', async ({ page }) => {
  await mockResourceRoutes(page);
  await seedAuthAndNavigate(page);

  // Select Alice
  await page.getByRole('button', { name: /alice nguyen/i }).click();

  // Click deactivate
  await page.getByRole('button', { name: /^deactivate$/i }).click();

  // Confirm dialog appears
  await expect(page.getByText(/deactivate alice nguyen/i)).toBeVisible();
  // #3584: the dialog says deactivation does not revoke login/memberships/tokens.
  const note = page.getByTestId('deactivate-not-revoked-note');
  await expect(note).toContainText('not revoke their login');
  await expect(note.getByRole('link', { name: 'workspace Members' })).toHaveAttribute(
    'href',
    '/settings/members',
  );
  await page.getByRole('button', { name: /^deactivate$/i }).click();

  // Resource is gone from default list
  await expect(page.getByRole('button', { name: /alice nguyen/i })).not.toBeVisible();
});

// ---------------------------------------------------------------------------
// Show deactivated toggle
// ---------------------------------------------------------------------------

test('show deactivated toggle surfaces deactivated resources', async ({ page }) => {
  await mockResourceRoutes(page);
  await seedAuthAndNavigate(page);

  await expect(page.getByRole('button', { name: /charlie lee/i })).not.toBeVisible();

  await page.getByRole('switch', { name: /show deactivated/i }).click();

  await expect(page.getByRole('button', { name: /charlie lee/i })).toBeVisible();
  await expect(page.getByText('Deactivated', { exact: true })).toBeVisible();
});

// ---------------------------------------------------------------------------
// Restore
// ---------------------------------------------------------------------------

test('restore deactivated resource', async ({ page }) => {
  await mockResourceRoutes(page);
  await seedAuthAndNavigate(page);

  // Spy on the restore call so we assert the outcome, not just that the click
  // landed. Registered after mockResourceRoutes so this more-specific route wins.
  let restorePosted = false;
  await page.route('**/api/v1/resources/*/restore/', (route) => {
    restorePosted = route.request().method() === 'POST';
    return route.fulfill({
      status: 200,
      json: { ...FIXTURE_RESOURCES_WITH_DEACTIVATED[2], is_deleted: false },
    });
  });

  await page.getByRole('switch', { name: /show deactivated/i }).click();
  await page.getByRole('button', { name: /charlie lee/i }).click();

  await page.getByRole('button', { name: /restore resource/i }).click();

  await expect.poll(() => restorePosted).toBe(true);
});

// ---------------------------------------------------------------------------
// Assignments section (issue #2047) — admin-gated "what are they working on"
// ---------------------------------------------------------------------------

const FIXTURE_ASSIGNMENTS = [
  {
    id: 'asg-1',
    task: 'task-1',
    task_name: 'Design homepage',
    project: 'proj-a',
    project_name: 'Omega Launch',
    status: 'IN_PROGRESS',
    percent_complete: 40,
    units: '1.00',
    can_edit_units: true,
  },
  {
    id: 'asg-2',
    task: 'task-2',
    task_name: 'Ship public API',
    project: 'proj-b',
    project_name: 'Bravo Rollout',
    status: 'NOT_STARTED',
    percent_complete: 0,
    units: '0.50',
    can_edit_units: true,
  },
];

// Named for the workspace admin, not "admin": since #3569 the assignments endpoint
// requires IsWorkspaceAdminStrict, so a *project* admin holding no workspace role gets
// a 403 and the section renders nothing (covered in
// ResourceAssignmentsSection.test.tsx). `/auth/me/` therefore sets workspace_role: 300
// — the client gates on the same signal the server does, so mocking only
// can_access_admin_settings would now hide the section and this spec would fail.
test('a workspace admin sees the Assignments section grouped by project', async ({
  page,
}) => {
  await mockResourceRoutes(page);
  // Registered AFTER mockResourceRoutes so these more-specific handlers win
  // (Playwright runs the most-recently-added matching route first).
  await page.route('**/api/v1/resources/*/assignments/**', (route) =>
    route.fulfill({
      json: { count: FIXTURE_ASSIGNMENTS.length, next: null, previous: null, results: FIXTURE_ASSIGNMENTS },
    }),
  );
  await page.route('**/api/v1/auth/me/', (route) =>
    route.fulfill({
      json: {
        id: 'u1',
        username: 'admin',
        display_name: 'Admin',
        initials: 'AD',
        email: 'admin@example.com',
        can_access_admin_settings: true,
        // 300 = WorkspaceRole.ADMIN — what ResourceAssignmentsSection now gates on.
        workspace_role: 300,
      },
    }),
  );
  await seedAuthAndNavigate(page);

  await page.getByRole('button', { name: /alice nguyen/i }).click();

  // Section renders with a neutral cross-project count (no utilization scoring).
  await expect(page.getByText('Assignments')).toBeVisible();
  await expect(page.getByText('2 tasks across 2 projects')).toBeVisible();
  // A task row links to the task in its project schedule.
  await expect(
    page.getByRole('link', { name: /Design homepage, Omega Launch/ }),
  ).toHaveAttribute('href', '/projects/proj-a/schedule?task=task-1');
  // Project group header links to that project's allocation view.
  await expect(
    page.getByRole('link', { name: 'Bravo Rollout — open allocation view' }),
  ).toHaveAttribute('href', '/projects/proj-b/resources/allocation');
});

// One allocation on several assignments (#3463). The list is stateful: the save is what
// the section reads back.
async function openBulkEdit(page: Page, loadFor: (pct: number) => number) {
  const rows = [
    ...FIXTURE_ASSIGNMENTS,
    {
      ...FIXTURE_ASSIGNMENTS[1],
      id: 'asg-3',
      task: 'task-3',
      task_name: 'Plan audit',
      project: 'proj-c',
      project_name: 'Closed Books',
      can_edit_units: false,
    },
  ].map((r) => ({ ...r }));
  const saves: Record<string, unknown>[] = [];
  await mockResourceRoutes(page);
  await page.route('**/api/v1/resources/*/assignments/**', (route) => {
    const request = route.request();
    if (request.method() === 'GET') {
      return route.fulfill({
        json: { count: rows.length, next: null, previous: null, results: rows },
      });
    }
    const body = request.postDataJSON() as {
      assignments: string[];
      units: string;
      accept_overages?: { project: string; reason: string }[];
    };
    const pct = Math.round(Number(body.units) * 100);
    const touched = rows.filter((r) => body.assignments.includes(r.id));
    const projects = touched.map((r) => {
      const verdict = assignmentVerdict(pct, loadFor(pct));
      return {
        project: r.project,
        project_name: r.project_name,
        changing: r.units === body.units ? 0 : 1,
        fits: verdict.fits,
        not_judged_reasons: [],
        verdict: verdict.fits ? null : { ...verdict, resolutions: null },
      };
    });
    if (new URL(request.url()).searchParams.get('dry_run')) {
      return route.fulfill({ json: { dry_run: true, saved: false, changed: 0, projects } });
    }
    saves.push(body);
    for (const r of touched) r.units = body.units;
    return route.fulfill({
      json: { dry_run: false, saved: true, changed: touched.length, projects },
    });
  });
  await page.route('**/api/v1/auth/me/', (route) =>
    route.fulfill({
      json: {
        id: 'u1',
        username: 'admin',
        display_name: 'Admin',
        initials: 'AD',
        email: 'admin@example.com',
        can_access_admin_settings: true,
        workspace_role: 300,
      },
    }),
  );
  await seedAuthAndNavigate(page);
  await page.getByRole('button', { name: /alice nguyen/i }).click();
  await page.getByRole('button', { name: 'Edit allocations' }).click();
  return saves;
}

test('one allocation is set on assignments in several projects in one save (#3463)', async ({
  page,
}) => {
  const saves = await openBulkEdit(page, (pct) => pct);
  const form = page.getByRole('form', { name: 'Edit allocations for Alice Nguyen' });
  await expect(page.getByRole('checkbox', { name: 'Select Plan audit, Closed Books' })).toHaveCount(0);
  await page.getByRole('checkbox', { name: 'Select Design homepage, Omega Launch' }).check();
  await page.getByRole('checkbox', { name: 'Select Ship public API, Bravo Rollout' }).check();
  await form.getByLabel('New allocation (%)').fill('40');
  await expect(form.getByRole('status')).toContainText('Nothing goes over the ceiling');
  await form.getByRole('button', { name: 'Save' }).click();

  await expect(page.getByText('Saved. 2 assignments changed to 40%.')).toBeVisible();
  await expect(page.getByRole('link', { name: /Design homepage, .* 0.4 allocation units/ })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Edit allocations' })).toBeFocused();
  expect(saves).toEqual([{ assignments: ['asg-1', 'asg-2'], units: '0.40', accept_overages: [] }]);
});

test('a change over the ceiling is held until each project has a reason (#3463)', async ({
  page,
}) => {
  const saves = await openBulkEdit(page, (pct) => pct + 50);
  const form = page.getByRole('form', { name: 'Edit allocations for Alice Nguyen' });
  await form.getByRole('button', { name: 'Select all 2' }).click();
  await form.getByLabel('New allocation (%)').fill('80');

  await expect(form.getByText('Omega Launch (1 of 2 projects over the ceiling)')).toBeVisible();
  await expect(form.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
  await form.getByLabel(/why is this OK/).fill('Launch week');
  await form.getByRole('button', { name: 'Accept and review next' }).click();

  await expect(form.getByText('Bravo Rollout (2 of 2 projects over the ceiling)')).toBeFocused();
  expect(saves).toEqual([]);
  await form.getByLabel(/why is this OK/).fill('Cover');
  await form.getByRole('button', { name: 'Save over the ceiling' }).click();

  await expect(page.getByText('Saved. 2 assignments changed to 80%.')).toBeVisible();
  expect(saves).toEqual([
    {
      assignments: ['asg-1', 'asg-2'],
      units: '0.80',
      accept_overages: [
        { project: 'proj-a', reason: 'Launch week' },
        { project: 'proj-b', reason: 'Cover' },
      ],
    },
  ]);
});

// ---------------------------------------------------------------------------
// Touch targets (#2168) — daily-path resource controls meet the 44px floor on
// mobile (WCAG 2.5.5), shrinking to desktop density at md+.
// ---------------------------------------------------------------------------

test('resource controls meet the 44px touch-target floor on mobile (#2168)', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockResourceRoutes(page);
  await seedAuthAndNavigate(page);

  const atLeast44 = async (locator: ReturnType<typeof page.getByRole>) => {
    await expect(locator).toBeVisible();
    const box = await locator.boundingBox();
    expect(box, 'control should have a bounding box').not.toBeNull();
    expect(box!.height).toBeGreaterThanOrEqual(44);
  };

  await atLeast44(page.getByRole('searchbox', { name: 'Search the Directory' }));
  await atLeast44(page.getByRole('button', { name: '+ Add resource' }));

  // The switch's tap area is its wrapping label (the 14px checkbox is decorative).
  const switchLabel = page.getByText('Show deactivated', { exact: true });
  const labelBox = await switchLabel.boundingBox();
  expect(labelBox!.height).toBeGreaterThanOrEqual(44);

  // Detail-panel actions (View mode: Save changes + Deactivate). Use exact names
  // so 'Save' doesn't collide with the "…all changes saved." sync status button.
  await page.getByRole('button', { name: /alice nguyen/i }).click();
  await atLeast44(page.getByRole('button', { name: 'Deactivate', exact: true }));
  await atLeast44(page.getByRole('button', { name: 'Save changes', exact: true }));
});

// ---------------------------------------------------------------------------
// Findability polish (#2060, #2188)
// ---------------------------------------------------------------------------

test('selecting a person writes ?person= and a deep link restores the selection', async ({
  page,
}) => {
  await mockResourceRoutes(page);
  await seedAuthAndNavigate(page);

  await page.getByRole('button', { name: /bob carter/i }).click();
  await expect(page).toHaveURL(/[?&]person=res-2/);

  await page.reload();
  await expect(page.getByRole('button', { name: /bob carter/i })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(page.getByRole('button', { name: /alice nguyen/i })).toHaveAttribute(
    'aria-pressed',
    'false',
  );
});

test('the list says how many people are hidden when the page is truncated', async ({ page }) => {
  await mockResourceRoutes(page);
  // Registered after the helper's catalog route, so it wins (last-registered wins).
  await page.route('**/api/v1/resources/?**', (route) =>
    route.fulfill({ json: { count: 120, next: 'x', previous: null, results: FIXTURE_RESOURCES } }),
  );
  await seedAuthAndNavigate(page);

  await expect(page.getByText('Showing 2 of 120 resources', { exact: false })).toBeVisible();
});

test('no truncation cue when every person is loaded', async ({ page }) => {
  await mockResourceRoutes(page);
  await seedAuthAndNavigate(page);

  await expect(page.getByRole('button', { name: /alice nguyen/i })).toBeVisible();
  await expect(page.getByText(/Showing \d+ of \d+ resources/)).toHaveCount(0);
});

test('a stale ?person= falls back to the first person and drops the param', async ({ page }) => {
  await mockResourceRoutes(page);
  await seedAuthAndNavigate(page, '/resources?person=nonexistent');

  await expect(page.getByRole('button', { name: /alice nguyen/i })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(page).not.toHaveURL(/[?&]person=/);
});

test('a plain /resources load auto-selects the first person', async ({ page }) => {
  await mockResourceRoutes(page);
  await seedAuthAndNavigate(page, '/resources');

  await expect(page.getByRole('button', { name: /alice nguyen/i })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(page).not.toHaveURL(/[?&]person=/);
});

test('a search that excludes the selected person does not reselect or rewrite the URL', async ({
  page,
}) => {
  await mockResourceRoutes(page);
  // Registered after the helper's catalog route, so it wins (last-registered wins).
  await page.route('**/api/v1/resources/?**', (route) => {
    const q = (new URL(route.request().url()).searchParams.get('search') ?? '').toLowerCase();
    const results = FIXTURE_RESOURCES.filter((r) => r.name.toLowerCase().includes(q));
    return route.fulfill({ json: { count: results.length, next: null, previous: null, results } });
  });
  await seedAuthAndNavigate(page, '/resources?person=res-1');
  await expect(page.getByRole('button', { name: /alice nguyen/i })).toHaveAttribute(
    'aria-pressed',
    'true',
  );

  await page.getByLabel('Search the Directory').fill('bob');
  await expect(page.getByRole('button', { name: /bob carter/i })).toHaveAttribute(
    'aria-pressed',
    'false',
  );
  await expect(page.getByRole('textbox', { name: /^Name/ })).toHaveValue('Alice Nguyen');
  await expect(page).toHaveURL(/[?&]person=res-1/);
});

test('canceling "Add resource" restores a selection', async ({ page }) => {
  await mockResourceRoutes(page);
  await seedAuthAndNavigate(page, '/resources?person=res-2');
  await expect(page.getByRole('button', { name: /bob carter/i })).toHaveAttribute(
    'aria-pressed',
    'true',
  );

  await page.getByRole('button', { name: '+ Add resource' }).click();
  await expect(page).not.toHaveURL(/[?&]person=/);
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();

  await expect(page.getByRole('button', { name: /alice nguyen/i })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(page).not.toHaveURL(/[?&]person=/);
});

test('on mobile a ?person= link opens the detail, a plain load and reload show the list', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockResourceRoutes(page);
  await seedAuthAndNavigate(page, '/resources?person=res-2');

  await expect(page.getByRole('button', { name: 'Save changes', exact: true })).toBeVisible();
  await expect(page.getByLabel('Name')).toHaveValue('Bob Carter');

  await page.goto('/resources');
  await expect(page.getByRole('button', { name: /alice nguyen/i })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('button', { name: /alice nguyen/i })).toBeVisible();
  await expect(page).not.toHaveURL(/[?&]person=/);
});

// ---------------------------------------------------------------------------
// Catalog writes are workspace-Admin only (#3583)
// ---------------------------------------------------------------------------

test('a non-admin sees the catalog read-only: no add button, disabled fields, no save', async ({
  page,
}) => {
  await mockResourceRoutes(page);
  // Registered after the helper's admin /auth/me, so it wins (last-registered wins).
  await page.route('**/api/v1/auth/me/', (route) =>
    route.fulfill({
      json: {
        id: 'u2',
        username: 'pm',
        display_name: 'PM',
        initials: 'PM',
        email: 'pm@example.com',
        can_access_admin_settings: false,
        // 100 = WorkspaceRole.MEMBER — a project Admin without workspace Admin
        workspace_role: 100,
      },
    }),
  );
  await seedAuthAndNavigate(page);

  await expect(page.getByLabel('Name')).toBeDisabled();
  await expect(page.getByRole('button', { name: '+ Add resource' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Save changes', exact: true })).toHaveCount(0);
});

// ---------------------------------------------------------------------------
// Linked account (#5237) — a workspace Admin links a resource to the account it
// represents, which is what makes it "me" / My tasks for that person (#3665).
// ---------------------------------------------------------------------------

const LINK_MEMBERS = [
  {
    id: '7',
    name: 'Maria Chen',
    initials: 'MC',
    color: '#3366ff',
    email: 'maria@example.com',
    role: 'Member',
    role_value: 100,
    groups: [],
    project_count: 1,
    last_active: null,
    status: 'active',
    availability_percent: 100,
    availability_effective_from: null,
    availability_effective_to: null,
    availability_notes: '',
    sso: false,
    two_fa: false,
  },
];

/**
 * Stateful: the list GET serves `rows`, which the link handler mutates, so the list
 * refetch the mutation's own invalidation fires echoes the write instead of erasing it.
 */
async function mockLinkRoutes(
  page: import('@playwright/test').Page,
  onLink: (
    route: import('@playwright/test').Route,
    rows: Array<(typeof FIXTURE_RESOURCES)[number] & { user: number | null }>,
  ) => Promise<void>,
) {
  // An admin sees `user` on each row; null = unlinked.
  const rows = FIXTURE_RESOURCES.map((r) => ({ ...r, user: null as number | null }));
  await mockResourceRoutes(page, rows);
  await page.route(/\/api\/v1\/workspace\/members\//, (route) =>
    route.fulfill({ json: { results: LINK_MEMBERS, next: null, previous: null } }),
  );
  await page.route(/\/api\/v1\/workspace\/invites\//, (route) =>
    route.fulfill({ json: { count: 0, results: [], next: null, previous: null } }),
  );
  await page.route('**/api/v1/resources/*/link-user/', (route) => onLink(route, rows));
}

test('a workspace admin links a resource to a member account', async ({ page }) => {
  let linkedBody: unknown = null;
  await mockLinkRoutes(page, async (route, rows) => {
    linkedBody = route.request().postDataJSON();
    rows[0].user = 7;
    await route.fulfill({ json: rows[0] });
  });
  await seedAuthAndNavigate(page);

  await page.getByRole('button', { name: /alice nguyen/i }).click();
  await expect(page.getByText(/Not linked/)).toBeVisible();
  await page.getByRole('button', { name: 'Link account' }).click();
  await page.getByRole('option', { name: /Maria Chen/ }).click();

  await expect(page.getByTestId('resource-linked-account')).toContainText('Maria Chen');
  expect(linkedBody).toEqual({ user: 7 });
  await expect(
    page.getByRole('button', { name: 'Unlink Maria Chen from Alice Nguyen' }),
  ).toBeVisible();
});

test('linking a member who already has a resource shows the refusal', async ({ page }) => {
  await mockLinkRoutes(page, async (route) => {
    await route.fulfill({
      status: 409,
      json: {
        detail:
          'Maria Chen is already linked to the resource "Maria (old)". Unlink that resource first.',
        code: 'user_already_linked',
      },
    });
  });
  await seedAuthAndNavigate(page);

  await page.getByRole('button', { name: /alice nguyen/i }).click();
  await page.getByRole('button', { name: 'Link account' }).click();
  await page.getByRole('option', { name: /Maria Chen/ }).click();

  await expect(page.getByRole('alert')).toContainText(
    'already linked to the resource "Maria (old)"',
  );
  await expect(page.getByText(/Not linked/)).toBeVisible();
});

test('on a phone each sheet names the project it is about and keeps focus (#3463)', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openBulkEdit(page, (pct) => pct + 50);
  await page.getByRole('button', { name: 'Select all 2' }).click();
  await page.getByLabel('New allocation (%)').fill('80');

  const first = page.getByRole('dialog', { name: /Alice Nguyen, Omega Launch \(1 of 2/ });
  await expect(first.getByText('Omega Launch (1 of 2 projects over the ceiling)')).toBeVisible();
  await first.getByLabel(/why is this OK/).fill('Launch week');
  await first.getByRole('button', { name: 'Accept and review next' }).click();

  const second = page.getByRole('dialog', { name: /Alice Nguyen, Bravo Rollout \(2 of 2/ });
  await expect(second.getByText('Bravo Rollout (2 of 2 projects over the ceiling)')).toBeVisible();
  await expect(second.locator(':focus')).toHaveCount(1);
});
