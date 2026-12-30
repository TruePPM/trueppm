import { test, expect } from './fixtures/coverage';
import { setupCatchAll } from './fixtures/api-mocks';

/**
 * Programs E2E (#502, ADR-0070).
 *
 * Covers:
 *  - /programs empty state + "Create your first program" CTA opens the modal
 *  - Modal creates a program and navigates to /programs/{id}/projects
 *  - Members tab renders the auto-OWNER membership row
 *  - Backlog tab renders the backlog workspace (#742; detailed coverage lives
 *    in program-backlog.spec.ts)
 *  - Sidebar program scope picker lists the user's programs after creation (#959)
 */

const ME_ID = 'user-alice';
const PROGRAM_ID = 'e2e-program-00000000-0000-0000-0000-000000000502';
const MEMBERSHIP_ID = 'e2e-prog-mem-alice';

const FIXTURE_ME = {
  id: ME_ID,
  username: 'alice',
  display_name: 'Alice',
  initials: 'AL',
  email: 'alice@example.com',
  // Admin+ in at least one project (ADR-0122). `RequireAdminSettings` no longer
  // admits on a verdict-less /auth/me (#3350), and `can_access_admin_settings` is a
  // declared MeSerializer field, so a payload omitting it was never representable.
  can_access_admin_settings: true,
};

const FIXTURE_PROGRAM = {
  id: PROGRAM_ID,
  server_version: 1,
  name: 'Phase 2 Modernization',
  description: 'Q3 platform rebuild',
  methodology: 'HYBRID',
  effective_methodology: 'HYBRID',
  created_by: ME_ID,
  created_at: '2026-05-18T00:00:00Z',
  updated_at: '2026-05-18T00:00:00Z',
  my_role: 400,
  my_role_label: 'Program Admin',
  project_count: 0,
  member_count: 1,
  is_pinned: false,
};

const FIXTURE_MEMBERSHIP = {
  id: MEMBERSHIP_ID,
  server_version: 1,
  program: PROGRAM_ID,
  user: ME_ID,
  user_detail: { id: ME_ID, username: 'alice', email: 'alice@example.com' },
  role: 400,
  role_label: 'Project Admin',
};

// Default program rollup (#713). project_count > 0 with a mix of a count KPI,
// a health KPI, and a deferred KPI so the overview renders all three treatments.
const FIXTURE_ROLLUP = {
  aggregation_policy: 'worst',
  policy_available: true,
  project_count: 2,
  program_health: 'at_risk',
  kpis: {
    schedule_health: { available: true, value: 'at_risk' },
    critical_tasks: { available: true, value: 5 },
    cost_variance: { available: false, reason: 'missing_rates', missing_rate_count: 2 },
  },
};

type Page = import('@playwright/test').Page;

async function setup(page: Page, { existingPrograms = [] as (typeof FIXTURE_PROGRAM)[] } = {}) {
  await page.addInitScript(() => {
    localStorage.setItem(
      'trueppm-auth',
      JSON.stringify({
        state: {
          accessToken: 'e2e-token',
          refreshToken: 'e2e-refresh',
          isAuthenticated: true,
        },
        version: 0,
      }),
    );
  });

  const pj = (data: unknown) => JSON.stringify(data);
  let programs = [...existingPrograms];

  // Catch-all 401-guard (registered FIRST → lowest precedence; every specific
  // route below is more-recent and wins). Without it, any endpoint the shell
  // touches but this spec does not mock (notifications, presence, …) hits the
  // real network, 401s, and trips the session-expired modal — which then
  // intercepts pointer events and cascades into unrelated failures. Returns the
  // empty list shape; object endpoints the page reads are all mocked explicitly
  // below, so none fall through to this net.
  // Shared 404 catch-all (issue 1513): unmocked endpoints 404 loudly instead of
  // being masked by a permissive 200-list body (the #1190 flake class).
  await setupCatchAll(page);

  await page.route('**/api/v1/auth/me/', (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: pj(FIXTURE_ME) }),
  );
  await page.route('**/api/v1/edition/', (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: pj({ edition: 'community' }) }),
  );
  await page.route('**/api/v1/projects/', (r) =>
    r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: pj({ results: [], count: 0, next: null, previous: null }),
    }),
  );
  await page.route('**/api/v1/me/work/**', (r) =>
    r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: pj({ results: [], due_today_count: 0 }),
    }),
  );

  await page.route('**/api/v1/programs/', (r) => {
    if (r.request().method() === 'POST') {
      programs = [...programs, FIXTURE_PROGRAM];
      return r.fulfill({ status: 201, contentType: 'application/json', body: pj(FIXTURE_PROGRAM) });
    }
    return r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: pj({ results: programs, count: programs.length, next: null, previous: null }),
    });
  });

  await page.route(`**/api/v1/programs/${PROGRAM_ID}/`, (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: pj(FIXTURE_PROGRAM) }),
  );
  await page.route(`**/api/v1/programs/${PROGRAM_ID}/projects/`, (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: pj([]) }),
  );
  await page.route(`**/api/v1/programs/${PROGRAM_ID}/backlog-items/**`, (r) =>
    r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: pj({ count: 0, next: null, previous: null, results: [] }),
    }),
  );
  await page.route(`**/api/v1/programs/${PROGRAM_ID}/members/**`, (r) =>
    r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: pj([FIXTURE_MEMBERSHIP]),
    }),
  );
  await page.route(`**/api/v1/programs/${PROGRAM_ID}/rollup/`, (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: pj(FIXTURE_ROLLUP) }),
  );
}

test.describe('Programs — empty state and creation', () => {
  test('shows hero empty state with CTA', async ({ page }) => {
    await setup(page);
    await page.goto('/programs');
    await expect(page.getByText(/Programs group related projects/i)).toBeVisible();
    await expect(page.getByRole('button', { name: /Create your first program/i })).toBeVisible();
  });

  test('create modal includes the cascading-access onboarding hint', async ({ page }) => {
    await setup(page);
    await page.goto('/programs');
    await page.getByRole('button', { name: /Create your first program/i }).click();
    await expect(
      page.getByText(/Project access is managed separately on each project/i),
    ).toBeVisible();
  });

  test('creating a program navigates to its Projects tab', async ({ page }) => {
    await setup(page);
    await page.goto('/programs');
    await page.getByRole('button', { name: /Create your first program/i }).click();
    await page.getByLabel(/^name/i).fill('Phase 2 Modernization');
    await page.getByRole('button', { name: /Create program/i }).click();
    await expect(page).toHaveURL(`/programs/${PROGRAM_ID}/projects`);
  });
});

test.describe('Programs — creation error paths (#1365)', () => {
  // Drive the create modal to both an error class and assert it degrades the
  // same safe way: the failure is surfaced (role="alert"), the dialog stays
  // open over /programs (no optimistic navigation to a program that was never
  // created), and the submit button re-enables so the user can retry. The
  // happy path above only proved the success branch.
  async function openCreateModalAndSubmit(page: Page) {
    await page.goto('/programs');
    await page.getByRole('button', { name: /Create your first program/i }).click();
    await page.getByLabel(/^name/i).fill('Phase 2 Modernization');
    await page.getByRole('button', { name: /Create program/i }).click();
    return page.getByRole('dialog', { name: /New program/i });
  }

  test('keeps the modal open and alerts when the create POST 500s', async ({ page }) => {
    await setup(page);
    // Override the create POST to fail; GET still lists (registered last → wins).
    await page.route('**/api/v1/programs/', (r) => {
      if (r.request().method() === 'POST') {
        return r.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ detail: 'Internal server error.' }),
        });
      }
      return r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ results: [], count: 0, next: null, previous: null }),
      });
    });

    const dialog = await openCreateModalAndSubmit(page);
    await expect(dialog.getByRole('alert')).toBeVisible();
    await expect(dialog).toBeVisible();
    await expect(page).toHaveURL(/\/programs$/);
    // Button reset out of its "Creating…" pending state so a retry is possible.
    await expect(dialog.getByRole('button', { name: /Create program/i })).toBeEnabled();
  });

  test('keeps the modal open and alerts on a duplicate-name 400', async ({ page }) => {
    await setup(page);
    await page.route('**/api/v1/programs/', (r) => {
      if (r.request().method() === 'POST') {
        return r.fulfill({
          status: 400,
          contentType: 'application/json',
          body: JSON.stringify({ name: ['program with this name already exists.'] }),
        });
      }
      return r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ results: [], count: 0, next: null, previous: null }),
      });
    });

    const dialog = await openCreateModalAndSubmit(page);
    await expect(dialog.getByRole('alert')).toBeVisible();
    await expect(dialog).toBeVisible();
    await expect(page).toHaveURL(/\/programs$/);
  });
});

test.describe('Programs — New project derives methodology from the program (#2728)', () => {
  // #2728 replaced the old 3-step modal's step-3 "Use program defaults" opt-in
  // (#1909) and manual methodology picker with a single derived, read-only line:
  // creating under a program always carries that program's effective_methodology,
  // with no toggle to turn on or off. Golden path: assert the create POST carries
  // the program's methodology with no explicit opt-in needed.
  test('creating a project under a program shows the derived methodology and sends none', async ({
    page,
  }) => {
    await setup(page, { existingPrograms: [FIXTURE_PROGRAM] });

    // Distinct from FIXTURE_PROGRAM's own stored `methodology` (HYBRID) so a pass
    // can only come from actually reading `effective_methodology`, not from
    // coincidentally landing on the same fallback default.
    await page.route('**/api/v1/programs/', (r) => {
      // Non-GET (program creation) is not exercised by this test — hand it back
      // to setup()'s earlier-registered handler rather than hitting the network.
      if (r.request().method() !== 'GET') return r.fallback();
      return r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          results: [
            { ...FIXTURE_PROGRAM, effective_methodology: 'AGILE', calendar_source: 'workspace' },
          ],
          count: 1,
          next: null,
          previous: null,
        }),
      });
    });

    const captures: { post?: Record<string, unknown> } = {};
    await page.route('**/api/v1/projects/', (r) => {
      if (r.request().method() === 'POST') {
        captures.post = JSON.parse(r.request().postData() ?? '{}') as Record<string, unknown>;
        return r.fulfill({
          status: 201,
          contentType: 'application/json',
          body: JSON.stringify({ id: 'e2e-new-project-2728', name: 'Seeded Project' }),
        });
      }
      return r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ results: [], count: 0, next: null, previous: null }),
      });
    });

    await page.goto(`/programs/${PROGRAM_ID}/projects`);
    // Gate on the page-loaded signal (the "New project" admin control) before driving
    // the sheet, per the data-driven-route rule (avoids the #1190 detach flake).
    const newProjectBtn = page.getByRole('button', { name: 'New project', exact: true });
    await expect(newProjectBtn).toBeVisible();
    await newProjectBtn.click();

    const dialog = page.getByRole('dialog', { name: /new project/i });
    await dialog.getByLabel(/^name/i).fill('Seeded Project');
    // The programs/ override above resolves this program's effective_methodology
    // to AGILE (distinct from its own stored HYBRID) — the derived line states it
    // without any toggle or picker.
    await expect(dialog.getByText(/agile —/i)).toBeVisible();
    await dialog.getByRole('button', { name: /create project/i }).click();

    await expect.poll(() => captures.post?.program).toBe(PROGRAM_ID);
    // The server fills the same value; sending it would record a choice nobody made.
    expect(captures.post).not.toHaveProperty('methodology');
    expect(captures.post).not.toHaveProperty('inherit_program_defaults');
    expect(captures.post).not.toHaveProperty('copy_settings_from');
  });
});

test.describe('Programs — shell nav', () => {
  // #790 / ADR-0095 / #1920: program navigation lives in the left rail's "This
  // program" tier (mirroring the project "This project" tier) and includes a
  // discoverable Settings entry. Detailed reachability of all 8 views lives in
  // program-rail-nav.spec.ts.
  test('program nav is in the rail and includes a Settings entry', async ({ page }) => {
    await setup(page, { existingPrograms: [FIXTURE_PROGRAM] });
    await page.goto(`/programs/${PROGRAM_ID}/overview`);

    const nav = page.getByRole('navigation', { name: 'Program' });
    await expect(nav).toBeVisible();
    await expect(nav.getByRole('link', { name: /Backlog/i })).toBeVisible();
    // Assets (ADR-0215, #971) is a discoverable rail entry too.
    await expect(nav.getByRole('link', { name: /Assets/i })).toBeVisible();
    await nav.getByRole('link', { name: /Settings/i }).click();

    // Lands on the consolidated program settings page (ADR-0146; no per-section
    // route redirect anymore), and the Settings entry stays active there.
    await page.waitForURL(`**/programs/${PROGRAM_ID}/settings`);
    await expect(
      page.getByRole('navigation', { name: 'Program' }).getByRole('link', { name: /Settings/i }),
    ).toHaveAttribute('aria-current', 'page');
  });

  test('Backlog tab renders the backlog workspace (empty)', async ({ page }) => {
    // backlog-items is mocked to [] in setup(), so the workspace shows its
    // empty state. Populated behavior is covered in program-backlog.spec.ts.
    await setup(page, { existingPrograms: [FIXTURE_PROGRAM] });
    await page.goto(`/programs/${PROGRAM_ID}/backlog`);
    // exact: the empty-state h2 ("The program backlog is empty") also contains
    // "backlog", so a substring name match would resolve to two headings.
    await expect(page.getByRole('heading', { name: 'Backlog', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'The program backlog is empty' })).toBeVisible();
  });

  test('Projects tab shows empty state for an empty program', async ({ page }) => {
    await setup(page, { existingPrograms: [FIXTURE_PROGRAM] });
    await page.goto(`/programs/${PROGRAM_ID}/projects`);
    await expect(page.getByText(/No projects in this program yet/i)).toBeVisible();
    await expect(page.getByText(/These projects belong to the program/i)).toBeVisible();
  });

  test('a program KPI card drills into the projects list, at-risk-sorted (#2155)', async ({
    page,
  }) => {
    await setup(page, { existingPrograms: [FIXTURE_PROGRAM] });
    // A rollup with both task-count KPIs, and a populated, annotated projects
    // list so the drill-through lands somewhere the PM can act. Registered after
    // setup()'s stubs → wins.
    await page.route(`**/api/v1/programs/${PROGRAM_ID}/rollup/`, (r) =>
      r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ...FIXTURE_ROLLUP,
          kpis: {
            critical_tasks: { available: true, value: 5 },
            at_risk_tasks: { available: true, value: 3 },
          },
        }),
      }),
    );
    await page.route(`**/api/v1/programs/${PROGRAM_ID}/projects/`, (r) =>
      r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([
          {
            id: 'pa',
            name: 'Low Risk',
            methodology: 'HYBRID',
            program: PROGRAM_ID,
            overdue_count: 0,
            at_risk_count: 1,
          },
          {
            id: 'pb',
            name: 'High Risk',
            methodology: 'HYBRID',
            program: PROGRAM_ID,
            overdue_count: 2,
            at_risk_count: 6,
          },
        ]),
      }),
    );

    await page.goto(`/programs/${PROGRAM_ID}/overview`);

    // The at-risk card is a drill-through link that sorts the offending projects first.
    const atRiskCard = page.getByRole('link', {
      name: /At-risk tasks: 3\. View at-risk projects\./,
    });
    await expect(atRiskCard).toBeVisible({ timeout: 5_000 });
    await atRiskCard.click();

    await expect(page).toHaveURL(`/programs/${PROGRAM_ID}/projects?sort=at-risk`);
    // Highest at_risk_count floats to the top of the annotated list.
    const rowNames = page.getByRole('list', { name: 'Projects in this program' }).getByRole('link');
    await expect(rowNames.first()).toHaveText('High Risk');
  });

  test('Projects tab shows Add existing, Import, and New project buttons (admin)', async ({
    page,
  }) => {
    await setup(page, { existingPrograms: [FIXTURE_PROGRAM] });
    await page.goto(`/programs/${PROGRAM_ID}/projects`);
    // Scope to the toolbar so we don't hit the sidebar or empty-state copies.
    const toolbar = page.getByRole('toolbar', { name: /program projects actions/i });
    await expect(toolbar.getByRole('button', { name: /^New project$/i })).toBeVisible();
    await expect(toolbar.getByRole('button', { name: /^Add existing$/i })).toBeVisible();
    await expect(toolbar.getByRole('button', { name: /^Import$/i })).toBeVisible();
  });

  test('Import button creates a project assigned to the program', async ({ page }) => {
    const NEW_PROJECT_ID = 'e2e-imported-project-uuid-001';
    let sentProgramField = false;

    await setup(page, { existingPrograms: [FIXTURE_PROGRAM] });

    // The create-from-import endpoint returns the new project's id synchronously
    // (202); the caller then navigates to it (ADR-0092). Inspect the multipart
    // body to prove the import lands assigned to this program.
    await page.route('**/api/v1/projects/import/msproject/', (route) => {
      const body = route.request().postData() ?? '';
      sentProgramField = body.includes('name="program"') && body.includes(PROGRAM_ID);
      return route.fulfill({
        status: 202,
        contentType: 'application/json',
        body: JSON.stringify({
          queued: true,
          project_id: NEW_PROJECT_ID,
          import_request_id: 'e2e-imported-project-import-req-001',
        }),
      });
    });

    // Stub the navigated-to project so the redirect doesn't 404.
    await page.route(`**/api/v1/projects/${NEW_PROJECT_ID}/`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          id: NEW_PROJECT_ID,
          server_version: 1,
          name: 'Imported Plan',
          description: '',
          start_date: '2026-05-18',
          methodology: 'HYBRID',
          program: PROGRAM_ID,
        }),
      }),
    );

    await page.goto(`/programs/${PROGRAM_ID}/projects`);
    await page
      .getByRole('toolbar', { name: /program projects actions/i })
      .getByRole('button', { name: /^Import$/i })
      .click();

    const dialog = page.getByRole('dialog', { name: 'Import a project' });
    await expect(dialog).toBeVisible();
    const hint = dialog.getByText(/Will be added to the/i);
    await expect(hint).toContainText(FIXTURE_PROGRAM.name);
    // The server seeds the imported project with the program's methodology (#3432);
    // the dialog says so at the point of import rather than in a settings hint.
    await expect(hint).toContainText('start with its Hybrid methodology');

    await dialog.locator('input[type="file"]').setInputFiles({
      name: 'plan.xml',
      mimeType: 'application/xml',
      buffer: Buffer.from('<Project><Tasks/></Project>'),
    });
    await dialog.getByRole('button', { name: 'Import', exact: true }).click();

    await expect(page).toHaveURL(`/projects/${NEW_PROJECT_ID}/overview`);
    expect(sentProgramField).toBe(true);
  });

  test('New project button creates a project assigned to the program', async ({ page }) => {
    const NEW_PROJECT_ID = 'e2e-new-project-uuid-0001';
    let capturedBody: Record<string, unknown> | null = null;

    await setup(page, { existingPrograms: [FIXTURE_PROGRAM] });

    // Override the default /projects/ stub so POST records the body and
    // returns a created project. GET continues to return an empty list —
    // navigation happens immediately so the cache invalidation is a follow-up.
    await page.route('**/api/v1/projects/', (r) => {
      if (r.request().method() === 'POST') {
        capturedBody = r.request().postDataJSON() as Record<string, unknown>;
        return r.fulfill({
          status: 201,
          contentType: 'application/json',
          body: JSON.stringify({
            id: NEW_PROJECT_ID,
            server_version: 1,
            name: capturedBody.name,
            description: capturedBody.description ?? '',
            start_date: capturedBody.start_date,
            calendar: null,
            methodology: capturedBody.methodology ?? 'HYBRID',
            program: capturedBody.program ?? null,
          }),
        });
      }
      return r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ results: [], count: 0, next: null, previous: null }),
      });
    });

    // Stub the project overview endpoints the navigated-to page will fetch
    // so the redirect doesn't 404 in the test environment.
    await page.route(`**/api/v1/projects/${NEW_PROJECT_ID}/`, (r) =>
      r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          id: NEW_PROJECT_ID,
          server_version: 1,
          name: 'Tower A Buildout',
          description: '',
          start_date: '2026-05-18',
          methodology: 'HYBRID',
          program: PROGRAM_ID,
        }),
      }),
    );

    await page.goto(`/programs/${PROGRAM_ID}/projects`);
    // Scope to the toolbar so the sidebar's "New project" button (no programId) is not picked.
    await page
      .getByRole('toolbar', { name: /program projects actions/i })
      .getByRole('button', { name: /^New project$/i })
      .click();
    await page.getByLabel(/^name/i).fill('Tower A Buildout');
    // One screen (#2728) — no step navigation between name and Create.
    await page.getByRole('button', { name: /create project/i }).click();

    // Blank is the default way, and a blank create lands on the Schedule outline
    // the Start sheet's Blank card names (#3311) — not Overview.
    await expect(page).toHaveURL(`/projects/${NEW_PROJECT_ID}/schedule`);
    expect(capturedBody).not.toBeNull();
    expect(capturedBody!.program).toBe(PROGRAM_ID);
    expect(capturedBody!.name).toBe('Tower A Buildout');
  });

  test('New project working-calendar picker sends an explicit override (#2728, ADR-0441)', async ({
    page,
  }) => {
    // #2728 moved the working calendar up onto the Start sheet itself, replacing
    // the old step-3 "Copy settings from" picker's calendar-copying side effect
    // (#1659, ADR-0242) with a direct, single-select field. This is the closest
    // reachable equivalent of that picker's old create-time calendar behavior.
    const NEW_PROJECT_ID = 'e2e-new-project-uuid-0002';
    const CALENDAR_ID = 'e2e-calendar-uuid-0001';
    let capturedBody: Record<string, unknown> | null = null;

    await setup(page, { existingPrograms: [FIXTURE_PROGRAM] });

    await page.route('**/api/v1/calendars/', (r) =>
      r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          results: [
            {
              id: CALENDAR_ID,
              server_version: 1,
              name: 'Compressed 4x10',
              working_days: 30,
              hours_per_day: 10,
              timezone: 'UTC',
              exceptions: [],
            },
          ],
          count: 1,
          next: null,
          previous: null,
        }),
      }),
    );

    await page.route('**/api/v1/projects/', (r) => {
      if (r.request().method() === 'POST') {
        capturedBody = r.request().postDataJSON() as Record<string, unknown>;
        return r.fulfill({
          status: 201,
          contentType: 'application/json',
          body: JSON.stringify({
            id: NEW_PROJECT_ID,
            server_version: 1,
            name: capturedBody.name,
            description: '',
            start_date: capturedBody.start_date,
            calendar: capturedBody.calendar ?? null,
            methodology: capturedBody.methodology ?? 'HYBRID',
            program: capturedBody.program ?? null,
          }),
        });
      }
      return r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ results: [], count: 0, next: null, previous: null }),
      });
    });

    await page.route(`**/api/v1/projects/${NEW_PROJECT_ID}/`, (r) =>
      r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          id: NEW_PROJECT_ID,
          server_version: 1,
          name: 'Seeded Project',
          description: '',
          start_date: '2026-05-18',
          methodology: 'HYBRID',
          program: PROGRAM_ID,
        }),
      }),
    );

    await page.goto(`/programs/${PROGRAM_ID}/projects`);
    await page
      .getByRole('toolbar', { name: /program projects actions/i })
      .getByRole('button', { name: /^New project$/i })
      .click();
    const dialog = page.getByRole('dialog', { name: /new project/i });
    await dialog.getByLabel(/^name/i).fill('Seeded Project');
    await dialog.getByRole('combobox', { name: /working calendar/i }).selectOption(CALENDAR_ID);
    await dialog.getByRole('button', { name: /create project/i }).click();

    // Blank is the default way, and a blank create lands on the Schedule outline
    // the Start sheet's Blank card names (#3311) — not Overview.
    await expect(page).toHaveURL(`/projects/${NEW_PROJECT_ID}/schedule`);
    expect(capturedBody).not.toBeNull();
    expect(capturedBody!.calendar).toBe(CALENDAR_ID);
    expect(capturedBody!.name).toBe('Seeded Project');
  });

  test('Members tab shows the auto-OWNER row', async ({ page }) => {
    await setup(page, { existingPrograms: [FIXTURE_PROGRAM] });
    await page.goto(`/programs/${PROGRAM_ID}/members`);
    const aliceRow = page.locator('li').filter({ hasText: 'alice' }).first();
    await expect(aliceRow).toBeVisible();
    await expect(aliceRow.getByText('(you)')).toBeVisible();
    // The role badge names the ordinal in PROGRAM vocabulary (#3476). The
    // fixture's `role_label` is deliberately the project-scoped string the API
    // actually sends for a program membership (#3503), so this assertion is also
    // what proves the client re-scopes it rather than echoing the wire.
    await expect(aliceRow.getByText('Program Admin', { exact: true })).toBeVisible();
    await expect(aliceRow.getByText('Project Admin', { exact: true })).toHaveCount(0);
  });
});

test.describe('Programs — overview rollup (#713)', () => {
  test('Overview is the default landing tab and renders the health hero', async ({ page }) => {
    await setup(page, { existingPrograms: [FIXTURE_PROGRAM] });
    // Bare program URL redirects to the Overview tab (router index Navigate).
    await page.goto(`/programs/${PROGRAM_ID}`);
    await expect(page).toHaveURL(`/programs/${PROGRAM_ID}/overview`);
    await expect(page.getByLabel('Program health: At risk')).toBeVisible();
    await expect(page.getByText('Worst-case across 2 projects')).toBeVisible();
  });

  test('renders enabled KPI values and a deferred KPI with its reason', async ({ page }) => {
    await setup(page, { existingPrograms: [FIXTURE_PROGRAM] });
    await page.goto(`/programs/${PROGRAM_ID}/overview`);
    const kpis = page.getByRole('region', { name: /program kpis/i });
    await expect(kpis.getByText('5')).toBeVisible(); // critical_tasks
    await expect(kpis.getByText('At risk')).toBeVisible(); // schedule_health band
    // Deferred KPI is shown with its reason, not hidden.
    await expect(kpis.getByText('Cost variance')).toBeVisible();
    await expect(kpis.getByText('2 people have no rate')).toBeVisible();
  });

  // ADR-1447: a project with no planned duration has no earned value. The server
  // leaves it out of the program's cost variance and counts it; the KPI goes
  // unavailable only when every project is in that state. Both mocks are the shapes
  // `program_cost_kpis` emits (`kpi_entry` + the three detail counts).
  const costRollup = (costVariance: Record<string, unknown>) => ({
    ...FIXTURE_ROLLUP,
    kpis: {
      cost_variance: costVariance,
      budget_utilization: {
        available: true,
        value: 0.42,
        unit: 'ratio',
        projects_without_budget: 0,
        missing_rate_count: 0,
        projects_without_planned_duration: 1,
      },
    },
  });

  test('counts unscheduled projects left out of the cost variance total', async ({ page }) => {
    await setup(page, { existingPrograms: [FIXTURE_PROGRAM] });
    await page.route(`**/api/v1/programs/${PROGRAM_ID}/rollup/`, (r) =>
      r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(
          costRollup({
            available: true,
            value: '-1500.00',
            unit: 'USD',
            projects_without_budget: 0,
            missing_rate_count: 0,
            projects_without_planned_duration: 1,
          }),
        ),
      }),
    );
    await page.goto(`/programs/${PROGRAM_ID}/overview`);
    const kpis = page.getByRole('region', { name: /program kpis/i });
    await expect(kpis.getByText('Cost variance')).toBeVisible();
    await expect(kpis.getByText('over budget · 1 project not yet scheduled')).toBeVisible();
    await expect(kpis.getByText('42%')).toBeVisible(); // utilization still a real total
  });

  test('shows cost variance unavailable when no project is scheduled yet', async ({ page }) => {
    await setup(page, { existingPrograms: [FIXTURE_PROGRAM] });
    await page.route(`**/api/v1/programs/${PROGRAM_ID}/rollup/`, (r) =>
      r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(
          costRollup({
            available: false,
            reason: 'no_planned_duration',
            projects_without_budget: 0,
            missing_rate_count: 0,
            projects_without_planned_duration: 2,
          }),
        ),
      }),
    );
    await page.goto(`/programs/${PROGRAM_ID}/overview`);
    const kpis = page.getByRole('region', { name: /program kpis/i });
    await expect(kpis.getByText('Cost variance')).toBeVisible();
    await expect(kpis.getByText('2 projects not yet scheduled')).toBeVisible();
  });

  test('shows the empty state when the program has no projects', async ({ page }) => {
    await setup(page, { existingPrograms: [FIXTURE_PROGRAM] });
    await page.route(`**/api/v1/programs/${PROGRAM_ID}/rollup/`, (r) =>
      r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          aggregation_policy: 'worst',
          policy_available: true,
          project_count: 0,
          program_health: 'unknown',
          kpis: {},
        }),
      }),
    );
    await page.goto(`/programs/${PROGRAM_ID}/overview`);
    await expect(page.getByText('No projects in this program yet.')).toBeVisible();
  });
});

test.describe('Programs — ungrouped projects (#697, ADR-0171)', () => {
  const STANDALONE_ID = 'e2e-standalone-uuid-00000697';

  const FIXTURE_UNGROUPED = {
    id: STANDALONE_ID,
    name: 'Neptune Cryo Rig',
    code: 'NEP',
    health: 'ON_TRACK',
    percent_complete: 38,
    member_count: 4,
  };

  test('renders the ungrouped section below the program cards', async ({ page }) => {
    await setup(page, { existingPrograms: [FIXTURE_PROGRAM] });
    // The ungrouped GET carries a query string the setup `**/projects/` glob
    // does not match — a regex route handles it and takes precedence.
    await page.route(/\/api\/v1\/projects\/\?.*program__isnull=true/, (r) =>
      r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          results: [FIXTURE_UNGROUPED],
          count: 1,
          next: null,
          previous: null,
        }),
      }),
    );

    await page.goto('/programs');
    await expect(page.getByRole('heading', { name: /^Ungrouped projects$/i })).toBeVisible();
    await expect(page.getByText('1 need a home')).toBeVisible();
    const row = page.getByRole('listitem').filter({ hasText: 'Neptune Cryo Rig' });
    await expect(row).toBeVisible();
    await expect(row.getByText('NEP', { exact: true })).toBeVisible();
    await expect(row.getByText('38% complete')).toBeVisible();
    await expect(row.getByText('4 members')).toBeVisible();
  });

  test('moves a standalone project into a program, then the section self-hides', async ({
    page,
  }) => {
    let ungrouped: Array<typeof FIXTURE_UNGROUPED> = [FIXTURE_UNGROUPED];
    let patchedProgram: unknown = null;

    await setup(page, { existingPrograms: [FIXTURE_PROGRAM] });
    await page.route(/\/api\/v1\/projects\/\?.*program__isnull=true/, (r) =>
      r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          results: ungrouped,
          count: ungrouped.length,
          next: null,
          previous: null,
        }),
      }),
    );
    await page.route(`**/api/v1/projects/${STANDALONE_ID}/`, (r) => {
      if (r.request().method() === 'PATCH') {
        patchedProgram = (r.request().postDataJSON() as Record<string, unknown>).program;
        ungrouped = []; // now grouped → drops out of the ungrouped list
        return r.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ id: STANDALONE_ID, server_version: 2, program: PROGRAM_ID }),
        });
      }
      return r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ id: STANDALONE_ID }),
      });
    });

    await page.goto('/programs');
    const row = page.getByRole('listitem').filter({ hasText: 'Neptune Cryo Rig' });
    await row.getByRole('button', { name: /Move to program/i }).click();

    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await dialog.getByRole('radio', { name: /Phase 2 Modernization/i }).click();
    await dialog.getByRole('button', { name: /^Move project$/i }).click();

    // Dialog closes and the section self-hides once the list is empty.
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByRole('heading', { name: /^Ungrouped projects$/i })).toHaveCount(0);
    // Polled, not sampled: the route handler records the body, and nothing above
    // proves the dialog close waited on the PATCH.
    await expect.poll(() => patchedProgram).toBe(PROGRAM_ID);
  });
});

test.describe('Programs — directory filter & sort (#1796)', () => {
  // A small directory of programs with distinct names, methodologies, health, and
  // updated_at so filter, methodology facet, and each sort key are observable.
  const DIRECTORY = [
    {
      ...FIXTURE_PROGRAM,
      id: 'dir-apollo',
      name: 'Apollo Migration',
      description: 'billing platform rebuild',
      methodology: 'WATERFALL',
      health: 'ON_TRACK',
      updated_at: '2026-03-01T00:00:00Z',
    },
    {
      ...FIXTURE_PROGRAM,
      id: 'dir-zephyr',
      name: 'Zephyr Mobile',
      description: 'field app',
      methodology: 'AGILE',
      health: 'CRITICAL',
      updated_at: '2026-06-01T00:00:00Z',
    },
    {
      ...FIXTURE_PROGRAM,
      id: 'dir-meridian',
      name: 'Meridian Data',
      description: 'warehouse',
      methodology: 'HYBRID',
      health: 'AT_RISK',
      updated_at: '2026-01-01T00:00:00Z',
    },
  ];

  async function gotoDirectory(page: Page) {
    await setup(page, { existingPrograms: DIRECTORY as unknown as (typeof FIXTURE_PROGRAM)[] });
    await page.goto('/programs');
    // Page-rendered signal: the grid resolved before we touch the toolbar chrome.
    await expect(page.getByRole('link', { name: /Apollo Migration/i })).toBeVisible();
  }

  function cardNames(page: Page) {
    return page.getByRole('list', { name: 'Programs' }).getByRole('heading', { level: 2 });
  }

  test('golden path: filter narrows cards; sort changes and persists across reload', async ({
    page,
  }) => {
    await gotoDirectory(page);

    // Default sort is "Recently active" (updated_at desc): Zephyr → Apollo → Meridian.
    await expect(cardNames(page)).toHaveText([
      'Zephyr Mobile',
      'Apollo Migration',
      'Meridian Data',
    ]);

    // Filter narrows as you type.
    await page.getByRole('searchbox', { name: /Filter programs by name/i }).fill('merid');
    await expect(cardNames(page)).toHaveText(['Meridian Data']);
    await page.getByRole('button', { name: 'Clear filter' }).click();
    await expect(cardNames(page)).toHaveCount(3);

    // Sort by name A→Z is visible in the ordering.
    await page.getByRole('combobox', { name: /Sort/i }).selectOption('name');
    await expect(cardNames(page)).toHaveText([
      'Apollo Migration',
      'Meridian Data',
      'Zephyr Mobile',
    ]);

    // The choice persists per-browser across a reload.
    await page.reload();
    await expect(page.getByRole('combobox', { name: /Sort/i })).toHaveValue('name');
    await expect(cardNames(page)).toHaveText([
      'Apollo Migration',
      'Meridian Data',
      'Zephyr Mobile',
    ]);
  });

  test('empty-filter-result state appears when no program matches', async ({ page }) => {
    await gotoDirectory(page);
    await page
      .getByRole('searchbox', { name: /Filter programs by name/i })
      .fill('nonexistent-program');
    await expect(
      page.getByRole('heading', { name: /No programs match your filter/i }),
    ).toBeVisible();
    // Recovering via the empty-state action restores the full directory. Scope to
    // the empty-state block — the search box also exposes a "Clear filter"
    // affordance while a query is active. Scoped by testid since #3198: the block
    // no longer carries a role of its own (ADR-0989).
    await page
      .getByTestId('empty-state')
      .getByRole('button', { name: /Clear filter/i })
      .click();
    await expect(cardNames(page)).toHaveCount(3);
  });

  test('methodology facet narrows the directory', async ({ page }) => {
    await gotoDirectory(page);
    await page
      .getByRole('radiogroup', { name: 'Filter by methodology' })
      .getByRole('radio', { name: 'Agile' })
      .click();
    await expect(cardNames(page)).toHaveText(['Zephyr Mobile']);
  });
});

test.describe('Programs — mobile touch affordances (#1802, #2390)', () => {
  // Reveal is a POINTER CAPABILITY, not a breakpoint (#2390, design §3.4).
  // `hasTouch` + `isMobile` are what make `(pointer: coarse)` / `(hover: none)`
  // actually match — a bare `setViewportSize` leaves Chromium on a fine pointer,
  // so the old viewport-only version of this test would have passed against a
  // `md:`-gated reveal that is broken on every real tablet.
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('an UNPINNED pin renders at 60% on a coarse pointer — enough to invite a tap', async ({
    page,
  }) => {
    await setup(page, { existingPrograms: [FIXTURE_PROGRAM] });
    await page.goto('/programs');

    const pin = page.getByRole('button', { name: `Pin ${FIXTURE_PROGRAM.name}` });
    await expect(pin).toBeVisible();
    // Not opacity-0 (untappable) and deliberately not 1 either: a dozen fully-lit
    // pins would out-shout the program names they sit beside.
    await expect(pin).toHaveCSS('opacity', '0.6');
    const box = await pin.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.width).toBeGreaterThanOrEqual(44);
    expect(box!.height).toBeGreaterThanOrEqual(44);
  });

  test('a PINNED pin stays at full strength — a pin you cannot see cannot be undone', async ({
    page,
  }) => {
    await setup(page, { existingPrograms: [{ ...FIXTURE_PROGRAM, is_pinned: true }] });
    await page.goto('/programs');

    const pin = page.getByRole('button', { name: `Unpin ${FIXTURE_PROGRAM.name}` });
    await expect(pin).toBeVisible();
    await expect(pin).toHaveCSS('opacity', '1');
  });
});

test.describe('Programs — sidebar entry', () => {
  test('the rail lists the program in the Programs tree after creation', async ({ page }) => {
    await setup(page, { existingPrograms: [FIXTURE_PROGRAM] });
    await page.goto(`/programs/${PROGRAM_ID}/projects`);
    const sidebar = page.locator('aside[aria-label="Primary navigation"]');
    await expect(sidebar).toBeVisible();
    // 3-tier rail (#1642): the Programs tree relocated into the Tier-3 "Browse"
    // switcher — open it, then the program is a row (name = the open button's name).
    await sidebar.getByRole('button', { name: 'Browse projects and programs' }).click();
    await expect(
      sidebar.getByRole('button', { name: 'Phase 2 Modernization', exact: true }),
    ).toBeVisible();
  });

  test('the rail Programs header links to the /programs gateway (#1334 regression)', async ({
    page,
  }) => {
    await setup(page, { existingPrograms: [FIXTURE_PROGRAM] });
    await page.goto(`/programs/${PROGRAM_ID}/projects`);
    const sidebar = page.locator('aside[aria-label="Primary navigation"]');
    // The Programs gateway link now lives in the Tier-3 "Browse" switcher (#1642);
    // it is still a link to /programs (where the "Load demo data" on-ramp lives),
    // so the #1334 regression (no clickable path to /programs) can't return silently.
    await sidebar.getByRole('button', { name: 'Browse projects and programs' }).click();
    const gateway = sidebar.getByRole('link', { name: 'Programs', exact: true });
    await expect(gateway).toBeVisible();
    await gateway.click();
    await expect(page).toHaveURL(/\/programs$/);
    await expect(page.getByRole('heading', { name: 'Programs', level: 1 })).toBeVisible();
  });
});

test.describe('Programs — Projects-tab rollup surfacing (#560 / #564)', () => {
  const PROGRAM_PROJECTS = [
    {
      id: 'pp-alpha',
      name: 'Alpha',
      methodology: 'WATERFALL',
      program: PROGRAM_ID,
      overdue_count: 2,
      at_risk_count: 1,
    },
    {
      id: 'pp-bravo',
      name: 'Bravo',
      methodology: 'AGILE',
      program: PROGRAM_ID,
      overdue_count: 0,
      at_risk_count: 0,
    },
  ];

  test('shows the program target date and per-project overdue / at-risk chips (#560)', async ({
    page,
  }) => {
    await setup(page);
    await page.route(`**/api/v1/programs/${PROGRAM_ID}/`, (r) =>
      r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ...FIXTURE_PROGRAM, target_date: '2026-09-30', project_count: 2 }),
      }),
    );
    await page.route(`**/api/v1/programs/${PROGRAM_ID}/projects/`, (r) =>
      r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(PROGRAM_PROJECTS),
      }),
    );
    await page.goto(`/programs/${PROGRAM_ID}/projects`);

    // Page-rendered signal: the project list resolved before asserting chrome.
    await expect(page.getByRole('link', { name: 'Alpha' })).toBeVisible();
    await expect(page.getByText(/^Target /)).toBeVisible();

    const alpha = page.getByRole('listitem').filter({ hasText: 'Alpha' });
    await expect(alpha.getByText('2 overdue')).toBeVisible();
    await expect(alpha.getByText('1 at risk')).toBeVisible();

    // A project with zero counts shows neither chip.
    const bravo = page.getByRole('listitem').filter({ hasText: 'Bravo' });
    await expect(bravo.getByText(/overdue/)).toHaveCount(0);
    await expect(bravo.getByText(/at risk/)).toHaveCount(0);
  });

  test('add-project modal shows methodology badges and filters by methodology (#564)', async ({
    page,
  }) => {
    await setup(page);
    // Non-empty program list → only the toolbar "Add existing" renders (the
    // empty-state duplicate would be a strict-mode collision).
    await page.route(`**/api/v1/programs/${PROGRAM_ID}/projects/`, (r) =>
      r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(PROGRAM_PROJECTS),
      }),
    );
    // The modal reads the global project list (useProjects) for candidates.
    await page.route('**/api/v1/projects/', (r) =>
      r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          results: [
            { id: 'c-wf', name: 'Riverside Waterfall', methodology: 'WATERFALL', program: null },
            { id: 'c-ag', name: 'Riverside Agile', methodology: 'AGILE', program: null },
          ],
          count: 2,
          next: null,
          previous: null,
        }),
      }),
    );
    await page.goto(`/programs/${PROGRAM_ID}/projects`);
    await page.getByRole('button', { name: 'Add existing' }).click();

    const dialog = page.getByRole('dialog');
    await expect(dialog.getByText('Riverside Waterfall')).toBeVisible();
    // Per-row methodology badge (scoped to its row, exact so it matches only the
    // badge — not the "Riverside Waterfall" name, nor the filter radio outside it).
    await expect(
      dialog
        .locator('label')
        .filter({ hasText: 'Riverside Waterfall' })
        .getByText('Waterfall', { exact: true }),
    ).toBeVisible();

    // Filter to Agile — scope to the methodology radiogroup so it doesn't collide
    // with the per-row project-selection radios (whose names also contain "Agile").
    const methodologyGroup = dialog.getByRole('radiogroup', { name: 'Filter by methodology' });
    await methodologyGroup.getByRole('radio', { name: 'Agile' }).click();
    await expect(dialog.getByText('Riverside Agile')).toBeVisible();
    await expect(dialog.getByText('Riverside Waterfall')).toHaveCount(0);
  });
});

test.describe('Programs — remove-from-program safety (#2176)', () => {
  const PROGRAM_PROJECTS = [
    { id: 'pp-alpha', name: 'Alpha', methodology: 'WATERFALL', program: PROGRAM_ID },
  ];

  test('Remove asks for confirmation, states the consequence, and only PATCHes on confirm', async ({
    page,
  }) => {
    let patchFired = false;
    await setup(page, { existingPrograms: [FIXTURE_PROGRAM] });
    await page.route(`**/api/v1/programs/${PROGRAM_ID}/projects/`, (r) =>
      r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(PROGRAM_PROJECTS),
      }),
    );
    // Record the unassign PATCH; return the project with a null program.
    await page.route('**/api/v1/projects/pp-alpha/', (r) => {
      if (r.request().method() === 'PATCH') {
        patchFired = true;
        return r.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ id: 'pp-alpha', name: 'Alpha', program: null }),
        });
      }
      return r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(PROGRAM_PROJECTS[0]),
      });
    });

    await page.goto(`/programs/${PROGRAM_ID}/projects`);
    // Page-rendered signal before touching chrome.
    await expect(page.getByRole('link', { name: 'Alpha' })).toBeVisible();

    await page.getByRole('button', { name: /Remove Alpha from this program/i }).click();

    // Confirm dialog states the consequence — nothing has been PATCHed yet.
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText(/shared backlog, rollup, and combined schedule/i);
    expect(patchFired).toBe(false);

    // Cancel first — still no PATCH.
    await dialog.getByRole('button', { name: /cancel/i }).click();
    await expect(dialog).toBeHidden();
    expect(patchFired).toBe(false);

    // Reopen and confirm — now the PATCH fires.
    await page.getByRole('button', { name: /Remove Alpha from this program/i }).click();
    await page
      .getByRole('alertdialog')
      .getByRole('button', { name: /Remove from program/i })
      .click();
    await expect.poll(() => patchFired).toBe(true);
  });

  test('surfaces a retryable error state when the projects list fails to load', async ({
    page,
  }) => {
    let serverRecovered = false;
    await setup(page, { existingPrograms: [FIXTURE_PROGRAM] });
    // The queryClient retries a 5xx once (retry: failureCount < 1), so the
    // initial load makes two attempts. Fail every GET until Retry (not the first N:
    // the retry's backoff makes an attempt count a race under load, #3349).
    await page.route(`**/api/v1/programs/${PROGRAM_ID}/projects/`, (r) => {
      if (!serverRecovered) {
        return r.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ detail: 'boom' }),
        });
      }
      return r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(PROGRAM_PROJECTS),
      });
    });

    await page.goto(`/programs/${PROGRAM_ID}/projects`);
    // `QueryErrorState variant="inline"` renders role="status"; scoping to it (not
    // just the text node) gives the Retry below a real container. A page-wide Retry
    // locator would click any other component's error-state Retry (the #3401 class).
    const errorState = page
      .getByRole('status')
      .filter({ hasText: /Couldn't load this program's projects/i });
    await expect(errorState).toBeVisible();

    // Retry re-runs just the failed request; the second attempt succeeds.
    serverRecovered = true;
    await errorState.getByRole('button', { name: /^Retry$/i }).click();
    await expect(page.getByRole('link', { name: 'Alpha' })).toBeVisible();
  });
});

test.describe('Programs — pin state on the Projects tab (#2553)', () => {
  const PIN_URL = '**/api/v1/projects/pp-alpha/pin/';
  const row = (is_pinned: boolean) => [
    { id: 'pp-alpha', name: 'Alpha', methodology: 'WATERFALL', program: PROGRAM_ID, is_pinned },
  ];

  test('an already-pinned project renders as pinned, not as an invitation to pin it', async ({
    page,
  }) => {
    // The regression: the endpoint did not annotate `is_pinned` and the hook did
    // not map it, so a pinned project showed the OUTLINE glyph — and because an
    // unpinned toggle is hover-revealed on a fine pointer, showed nothing at all
    // at rest. Clicking it re-POSTed a pin that already existed, and the project
    // could never be unpinned from this surface.
    await setup(page, { existingPrograms: [FIXTURE_PROGRAM] });
    await page.route(`**/api/v1/programs/${PROGRAM_ID}/projects/`, (r) =>
      r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(row(true)) }),
    );

    await page.goto(`/programs/${PROGRAM_ID}/projects`);
    // Page-rendered signal before asserting on row chrome.
    await expect(page.getByRole('link', { name: 'Alpha' })).toBeVisible();

    const pin = page.getByRole('button', { name: 'Unpin Alpha' });
    await expect(pin).toBeVisible();
    await expect(pin).toHaveAttribute('aria-pressed', 'true');
    // Pinned is never hover-revealed — a pin you cannot see is a pin you cannot undo.
    await expect(pin).toHaveCSS('opacity', '1');
  });

  test('pinning from this tab flips the row without waiting for a refetch', async ({ page }) => {
    // The second half of #2553: these rows are cached under
    // ['programs', {id}, 'projects'], which the toggle's ['projects'] prefix
    // never reached — so even with the glyph fixed, clicking it left the row
    // unchanged until something else invalidated the list.
    let pinned = false;
    await setup(page, { existingPrograms: [FIXTURE_PROGRAM] });
    await page.route(`**/api/v1/programs/${PROGRAM_ID}/projects/`, (r) =>
      r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(row(pinned)),
      }),
    );
    await page.route(PIN_URL, (r) => {
      pinned = r.request().method() === 'POST';
      return r.fulfill({
        status: pinned ? 200 : 204,
        contentType: 'application/json',
        body: JSON.stringify({ is_pinned: pinned }),
      });
    });

    await page.goto(`/programs/${PROGRAM_ID}/projects`);
    await expect(page.getByRole('link', { name: 'Alpha' })).toBeVisible();

    await page.getByRole('button', { name: 'Pin Alpha' }).click();

    const pin = page.getByRole('button', { name: 'Unpin Alpha' });
    await expect(pin).toBeVisible();
    await expect(pin).toHaveAttribute('aria-pressed', 'true');
  });
});

test.describe('Programs — Projects tab at phone width (#3474)', () => {
  // 390px is the reported width and the narrowest phone the design system
  // supports. `hasTouch`/`isMobile` come along because the row also carries a
  // PinToggle, whose reveal is gated on pointer coarseness (#2390) — a fine
  // pointer would hide it and quietly remove one of the shrink-0 siblings that
  // squeezes the name.
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  // The worst case the row can be asked to render: a long name beside every
  // optional sibling at once — methodology, both rollup chips, the pin, and the
  // admin-only Remove. Each of those is `shrink-0`, so together they are what
  // used to leave the `flex-1` name with no free space at all.
  const LONG_NAME = 'Riverside Water Treatment Plant Modernization';
  const PHONE_PROJECTS = [
    {
      id: 'pp-long',
      name: LONG_NAME,
      methodology: 'WATERFALL',
      program: PROGRAM_ID,
      overdue_count: 2,
      at_risk_count: 6,
    },
  ];

  async function gotoProjects(page: Page) {
    await setup(page, { existingPrograms: [FIXTURE_PROGRAM] });
    await page.route(`**/api/v1/programs/${PROGRAM_ID}/projects/`, (r) =>
      r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(PHONE_PROJECTS),
      }),
    );
    await page.goto(`/programs/${PROGRAM_ID}/projects`);
    // Page-rendered signal before measuring anything.
    await expect(page.getByRole('list', { name: 'Projects in this program' })).toBeVisible();
  }

  test('the project name keeps a readable box beside the chips, the pin and Remove', async ({
    page,
  }) => {
    await gotoProjects(page);

    const name = page.getByRole('link', { name: LONG_NAME });
    await expect(name).toBeVisible();

    // The measurement, not `toBeVisible()`, is the assertion. The reported bug
    // left the name a few pixels wide ("the fourth row shows 2…"), which is a
    // non-empty box — visible to Playwright and useless to a reader.
    //
    // Expressed as a fraction of the row rather than an absolute pixel count:
    // the row's own width is what the name is competing for, and the pin and
    // Remove control legitimately claim a fixed part of it. Measures ~51% today
    // (184px of a 358px row); the floor is set well below that so ordinary
    // padding or type changes do not turn this into a maintenance tax, while a
    // return of the collapse (which lands at single digits) still fails it.
    const list = page.getByRole('list', { name: 'Projects in this program' });
    const rowBox = await list.getByRole('listitem').first().boundingBox();
    const box = await name.boundingBox();
    expect(rowBox).not.toBeNull();
    expect(box).not.toBeNull();
    expect(box!.width).toBeGreaterThan(rowBox!.width * 0.4);
  });

  test('the row does not overflow its card — Remove stays inside the right edge', async ({
    page,
  }) => {
    await gotoProjects(page);

    const list = page.getByRole('list', { name: 'Projects in this program' });
    const row = list.getByRole('listitem').first();
    await expect(row).toBeVisible();

    // Nothing spills past the row box. `scrollWidth - clientWidth` catches the
    // overflow even though the row neither clips nor scrolls, which is why the
    // original report could see Remove past the card edge while every element
    // still reported itself visible.
    const overflow = await row.evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(overflow).toBeLessThanOrEqual(1);

    const rowBox = await row.boundingBox();
    const remove = row.getByRole('button', { name: `Remove ${LONG_NAME} from this program` });
    await expect(remove).toBeVisible();
    const removeBox = await remove.boundingBox();
    expect(rowBox).not.toBeNull();
    expect(removeBox).not.toBeNull();
    expect(removeBox!.x + removeBox!.width).toBeLessThanOrEqual(rowBox!.x + rowBox!.width + 0.5);
  });

  test('the metadata chips wrap below the name rather than competing with it', async ({ page }) => {
    await gotoProjects(page);

    const name = page.getByRole('link', { name: LONG_NAME });
    const chip = page.getByText('2 overdue');
    await expect(name).toBeVisible();
    await expect(chip).toBeVisible();

    // Below `md` the metadata group takes its own line. Asserting the geometry
    // rather than the class keeps this true if the mechanism changes; the name's
    // box above is what it buys.
    const nameBox = await name.boundingBox();
    const chipBox = await chip.boundingBox();
    expect(nameBox).not.toBeNull();
    expect(chipBox).not.toBeNull();
    expect(chipBox!.y).toBeGreaterThanOrEqual(nameBox!.y + nameBox!.height);
  });
});

test.describe('Programs — a running import survives navigation and reload (#3803)', () => {
  const JOB_URL = `**/api/v1/programs/${PROGRAM_ID}/import/jobs/j1/`;
  const job = (status: string, error_detail = '') => ({
    id: 'j1',
    program: PROGRAM_ID,
    status,
    filename: 'seed.json',
    replace: false,
    replaced_program_id: null,
    result_summary: {},
    error_detail,
    expires_at: null,
    created_at: '2026-06-01T00:00:00Z',
    started_at: '2026-06-01T00:00:01Z',
    completed_at: null,
  });

  async function startImport(page: Page) {
    await setup(page, { existingPrograms: [FIXTURE_PROGRAM] });
    const state = { status: 'running', error: '' };
    await page.route('**/api/v1/programs/import/', (r) =>
      r.fulfill({
        status: 202,
        contentType: 'application/json',
        body: JSON.stringify({ queued: true, program_id: PROGRAM_ID, import_request_id: 'j1' }),
      }),
    );
    await page.route(JOB_URL, (r) =>
      r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(job(state.status, state.error)),
      }),
    );
    await page.goto('/programs');
    await page.getByTestId('program-seed-file-input').setInputFiles({
      name: 'seed.json',
      mimeType: 'application/json',
      buffer: Buffer.from('{}'),
    });
    await expect(page.getByRole('button', { name: 'Building…' })).toBeVisible();
    return state;
  }

  test('after a reload the job is found again and offers the finished program', async ({
    page,
  }) => {
    const state = await startImport(page);
    await page.reload();
    await expect(page.getByRole('button', { name: 'Building…' })).toBeVisible();
    state.status = 'success';
    await expect(page.getByRole('link', { name: 'Open program' })).toBeVisible();
    await expect(page).toHaveURL(/\/programs$/);
  });

  test('a job that fails after a reload reports why', async ({ page }) => {
    const state = await startImport(page);
    await page.reload();
    await expect(page.getByRole('button', { name: 'Building…' })).toBeVisible();
    // Fail only once the reloaded page holds the job: the page being unloaded still polls,
    // and if it reads the failure first it drops the job before the reload.
    state.error = 'Calendar missing';
    state.status = 'failed';
    await expect(page.getByRole('alert').filter({ hasText: 'Calendar missing' })).toBeVisible();
  });
});
