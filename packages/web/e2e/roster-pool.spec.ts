import { test, expect } from './fixtures/coverage';
import { setupCatchAll } from './fixtures';
import { expectNoA11yViolations } from './fixtures/a11y';

/**
 * Roster pool E2E — Team tab (Roster sub-view) with route mocking.
 * Covers: tab navigation, roster list renders, add-to-roster flow, cascade delete dialog.
 */

const PROJECT_ID = 'e2e-proj-00000000-0000-0000-0000-000000000001';

const FIXTURE_PROJECTS = [
  { id: PROJECT_ID, name: 'Omega Launch', description: '', start_date: '2026-01-01', calendar: 'default' },
];

const FIXTURE_ROSTER = [
  {
    id: 'pr-1',
    project: PROJECT_ID,
    resource: 'res-1',
    resource_detail: {
      id: 'res-1', name: 'Alice Nguyen', email: 'alice@example.com',
      job_role: 'Frontend Engineer', max_units: '1.00', calendar: null,
      skills: [
        { id: 'rs-1', resource: 'res-1', skill: 'sk-1', skill_name: 'React', proficiency: 3 },
        { id: 'rs-2', resource: 'res-1', skill: 'sk-2', skill_name: 'TypeScript', proficiency: 2 },
      ],
    },
    role_title: 'Lead Dev',
    units_override: null,
    effective_max_units: '1.00',
    notes: '',
  },
];

const DEFINITIONS = { 'allocation.load_pct': 'Weekly load as a percent of full time.' };
const AS_OF = '2026-03-02T09:00:00Z';

type Person = Record<string, unknown> & { booking: Record<string, unknown> | null };

/** Alice as the roster read returns her: 40% here, 30% on Apollo. Her workspace
 * availability is 80% in these weeks, so that is her ceiling though she is at 100% today. */
const ALICE_LOAD: Person = {
  id: 'pr-1',
  resource: 'res-1',
  resource_name: 'Alice Nguyen',
  role_title: 'Lead Dev',
  booking: { share_pct: 40, start: '2026-03-02', end: '2026-03-29' },
  ceiling_pct: 80,
  peak_pct: 70,
  peak_week: '2026-03-09',
  over: false,
  reason: null,
  shares: [
    { kind: 'this_project', project_id: PROJECT_ID, project_name: 'Omega Launch', pct: 40 },
    { kind: 'other_project', project_id: 'proj-2', project_name: 'Apollo', pct: 30 },
  ],
};

function rosterLoad(people: Person[]) {
  return {
    start: '2026-03-02',
    end: '2026-04-26',
    weeks: 8,
    people,
    as_of: AS_OF,
    definitions: DEFINITIONS,
  };
}

const FIXTURE_RESOURCE_CANDIDATES = [
  { id: 'res-2', name: 'Bob Carter', email: 'bob@example.com', job_role: 'Designer' },
];

interface SeedOptions {
  /** The caller's project role; Resource Manager unless a test says otherwise. */
  role?: number;
  roster?: typeof FIXTURE_ROSTER;
  /** Null unless the test also visits workspace settings, which need an Admin (300). */
  workspaceRole?: number | null;
}

async function seedAuthAndNavigate(
  page: import('@playwright/test').Page,
  { role = 200, roster = FIXTURE_ROSTER, workspaceRole = null }: SeedOptions = {},
) {
  await page.addInitScript(() => {
    localStorage.setItem(
      'trueppm-auth',
      JSON.stringify({ state: { accessToken: 'e2e-token', refreshToken: 'e2e-refresh', isAuthenticated: true }, version: 0 }),
    );
  });

  // 401-guard net (registered FIRST so the specific routes below win): without it,
  // any endpoint this sparse spec doesn't mock falls through to the preview proxy
  // and, under the 3-tier rail's added shell reads (#1642), pops the session-expired
  // modal that blanks the roster. A 404 catch-all keeps unmocked reads inert.
  await setupCatchAll(page);

  // Shell/auth endpoints the app boots on. The 3-tier rail (#1642) resolves more
  // of these synchronously (identity, edition), so a missing /auth/me (previously
  // tolerated as an ECONNREFUSED on the preview proxy) now loses the race and the
  // session-expired modal pops mid-render, blanking the roster. Mock them so the
  // shell boots cleanly and no 401/session-expired can fire.
  await page.route('**/api/v1/auth/me/', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ id: 'e2e-user', username: 'e2euser', display_name: 'E2E User', initials: 'EU', email: 'e2e@example.com', max_project_role: 200, workspace_role: workspaceRole, can_access_admin_settings: true, default_landing: 'my_work', landing: { intent: 'my_work', path: '/me/work', resolved_by: 'preference' }, hidden_views: [], role_context: 'unified' }) }),
  );
  await page.route('**/api/v1/edition/', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ edition: 'community' }) }),
  );
  await page.route('**/api/v1/ws/ticket/', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ticket: 'e2e-ticket', expires_in: 30 }) }),
  );
  await page.route('**/api/v1/me/notifications/**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ count: 0, next: null, previous: null, results: [] }) }),
  );
  await page.route('**/api/v1/me/active-sprints/', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) }),
  );
  await page.route('**/api/v1/projects/', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ count: 1, next: null, previous: null, results: FIXTURE_PROJECTS }) }),
  );
  // The 3-tier rail's "This project" tier (#1642) reads the project DETAIL for
  // methodology/health/name (useProject → the same query ProjectShell gates on,
  // issue #1111). Without this the bare GET /projects/:id/ falls through to the
  // preview proxy and ProjectShell renders its "not available" state, replacing
  // the roster page. Mock it with a HYBRID shape so the rail (and shell) resolve.
  await page.route(`**/api/v1/projects/${PROJECT_ID}/`, async (route) => {
    if (route.request().method() === 'GET') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ...FIXTURE_PROJECTS[0], program: null, program_detail: null, health: 'AUTO', methodology: 'HYBRID', effective_methodology: 'HYBRID' }),
      });
    }
    return route.continue();
  });
  // The rail also reads /me/work (You-card badge) and /programs (Jump switcher);
  // mock both so their fetches resolve instead of hanging on the proxy.
  await page.route('**/api/v1/me/work/**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ results: [], next: null, previous: null, active_sprints: [], due_today_count: 0, retro_action_items: [] }) }),
  );
  await page.route('**/api/v1/programs/', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ count: 0, next: null, previous: null, results: [] }) }),
  );
  await page.route('**/api/v1/projects/*/presence/', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) }),
  );
  await page.route('**/api/v1/projects/*/status-summary/', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        task_count: 0,
        health_band: 'on_track',
        monte_carlo_p80: null,
        at_risk_count: 0,
        critical_count: 0,
        at_risk_tasks: [],
        critical_tasks: [],
        last_saved: null,
        recalculated_at: null,
      }),
    }),
  );
  await page.route(`**/api/v1/projects/${PROJECT_ID}/overview/`, (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ schedule_health: 'unknown', spi: null, tasks_late_count: 0, critical_task_count: 0, total_tasks: 0, complete_tasks: 0, next_milestone: null, team_utilization_pct: null, owner_name: null, start_date: '2026-01-01' }) }),
  );
  await page.route(`**/api/v1/projects/${PROJECT_ID}/attention/`, (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ items: [] }) }),
  );
  await page.route(`**/api/v1/projects/${PROJECT_ID}/my-tasks/`, (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ tasks: [] }) }),
  );
  await page.route('**/api/v1/tasks/**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ count: 0, next: null, previous: null, results: [] }) }),
  );
  await page.route('**/api/v1/project-resources/**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ count: roster.length, next: null, previous: null, results: roster }) }),
  );
  await page.route(`**/api/v1/projects/${PROJECT_ID}/roster-load/**`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(rosterLoad(roster.length > 0 ? [ALICE_LOAD] : [])),
    }),
  );
  await page.route('**/api/v1/resources/**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ count: 1, next: null, previous: null, results: FIXTURE_RESOURCE_CANDIDATES }) }),
  );
  // useCurrentUserRole() fetches members/?self=true — must return SCHEDULER (role 2)
  // so ViewTabs shows the Team tab. Without this mock, the request hits ECONNREFUSED
  // in CI (no backend) and the hook returns null, pessimistically hiding the tab.
  await page.route('**/api/v1/projects/*/members/**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{ id: 'mem-sched', role }]) }),
  );

  await page.goto(`/projects/${PROJECT_ID}/resources/roster`);
  // Gate on the roster sub-nav rendering (the resources view has mounted and its
  // reads resolved) rather than `networkidle`, which never settles cleanly while
  // the app-wide hooks poll and the WebSocket handshake runs.
  await expect(page.getByRole('link', { name: 'Roster' })).toBeVisible({ timeout: 10_000 });
}

test('Team tab is present in ViewTabs and labelled "Team"', async ({ page }) => {
  await seedAuthAndNavigate(page);
  // Scope to the TopBar's view nav: the left-rail "This project" tier (issue 1642)
  // now also renders a "Team" row, so an unscoped locator is strict-mode ambiguous.
  await expect(
    page.getByRole('navigation', { name: 'View' }).getByRole('link', { name: 'Team' }),
  ).toBeVisible();
});

test('Roster sub-nav shows Roster and Allocation tabs', async ({ page }) => {
  await seedAuthAndNavigate(page);
  await expect(page.getByRole('link', { name: 'Roster' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Allocation' })).toBeVisible();
});

test('Roster list renders rostered resources', async ({ page }) => {
  await seedAuthAndNavigate(page);
  await expect(page.getByText('Alice Nguyen', { exact: true })).toBeVisible();
  await expect(page.getByText('Frontend Engineer')).toBeVisible();
  // This assertion used to read `getByText('100%')`, which passes whether the row
  // means availability or load — it is exactly what let the load ramp ship (#3235).
  // Assert the word too, and assert the row does NOT claim overallocation: the fixture
  // is `effective_max_units: '1.00'` with no assignments anywhere in it.
  await expect(page.getByText('100% available')).toBeVisible();
  await expect(page.getByTestId('overalloc-chip')).toHaveCount(0);
});

test('Roster list shows skill chips', async ({ page }) => {
  await seedAuthAndNavigate(page);
  await expect(page.getByText('React')).toBeVisible();
  await expect(page.getByText('TypeScript')).toBeVisible();
});

test('Selecting a roster item shows the detail panel', async ({ page }) => {
  await seedAuthAndNavigate(page);
  await page.getByRole('button', { name: /Alice Nguyen.*available/i }).click();
  await expect(page.getByRole('heading', { name: 'Alice Nguyen' })).toBeVisible();
  await expect(page.getByText('Lead Dev')).toBeVisible();
});

test('Detail panel shows full skill list', async ({ page }) => {
  await seedAuthAndNavigate(page);
  await page.getByRole('button', { name: /Alice Nguyen.*available/i }).click();
  // SkillChips have title="Name, Proficiency"; use title to avoid strict-mode
  // collision with any plain-text "React" label elsewhere in the panel.
  await expect(page.getByTitle('React, Expert')).toBeVisible();
  await expect(page.getByTitle('TypeScript, Intermediate')).toBeVisible();
});

test('Roster row states each skill proficiency in its accessible name', async ({ page }) => {
  // #3200 / rule 328(b). The title asserted above is a pointer convenience with no
  // touch affordance, and the proficiency dots are aria-hidden — so before the fix
  // the row's accessible name was the bare skill names and the level was reachable
  // by nobody without a mouse. Assert the name, which is the channel that carries
  // it at rest.
  //
  // `\s*` around the comma, not the literal `React, Expert` the unit test asserts:
  // the two accessible-name implementations disagree on separator whitespace. The
  // chip states the skill as text and completes it with an `sr-only` span, and
  // jsdom's `dom-accessibility-api` concatenates the two contributions directly
  // (`React, Expert`) while Playwright's inserts a space between them
  // (`React , Expert`). Both are inaudible; neither is a defect. Pinning either
  // spelling here would red on the other engine.
  await seedAuthAndNavigate(page);
  await expect(
    page.getByRole('button', { name: /React\s*,\s*Expert/ }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: /TypeScript\s*,\s*Intermediate/ }),
  ).toBeVisible();
});

test('Add to project opens combobox with candidates', async ({ page }) => {
  await seedAuthAndNavigate(page);
  await page.getByRole('button', { name: 'Add to project' }).click();
  await expect(page.getByRole('combobox', { name: 'Search by name…' })).toBeVisible();
  await expect(page.getByRole('option', { name: /Bob Carter/i })).toBeVisible();
});

/** The 409 body of `DELETE /project-resources/{id}/`, as the server sends it (#5348). */
function rosterConflict(count: number) {
  const tasks = Array.from({ length: count }, (_, i) => ({
    id: `00000000-0000-0000-0000-00000000000${i + 1}`,
    name: `Task ${i + 1}`,
  }));
  return {
    code: 'roster_has_assignments',
    detail: 'Resource has task assignments.',
    affected_tasks: tasks,
    task_names: tasks.map((t) => t.name),
    assignment_count: count,
  };
}

test('Cascade delete dialog appears when server returns 409', async ({ page }) => {
  await seedAuthAndNavigate(page);

  // Override: first DELETE returns 409 with assignment count
  await page.route(`**/api/v1/project-resources/pr-1/`, async (route) => {
    if (route.request().method() === 'DELETE') {
      await route.fulfill({
        status: 409,
        contentType: 'application/json',
        body: JSON.stringify(rosterConflict(3)),
      });
    } else {
      await route.continue();
    }
  });

  await page.getByRole('button', { name: /Alice Nguyen.*available/i }).click();
  await page.getByRole('button', { name: 'Remove from project' }).click();

  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(page.getByText(/3 task assignments/)).toBeVisible();
});

test('Cancel in cascade delete dialog dismisses it', async ({ page }) => {
  await seedAuthAndNavigate(page);

  await page.route(`**/api/v1/project-resources/pr-1/`, async (route) => {
    if (route.request().method() === 'DELETE') {
      await route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify(rosterConflict(2)) });
    } else {
      await route.continue();
    }
  });

  await page.getByRole('button', { name: /Alice Nguyen.*available/i }).click();
  await page.getByRole('button', { name: 'Remove from project' }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByRole('dialog')).toBeHidden();
});

test('Filter input narrows the roster list', async ({ page }) => {
  await seedAuthAndNavigate(page);
  await page.getByLabel('Filter team members').fill('bob');
  await expect(page.getByText('Alice Nguyen', { exact: true })).toBeHidden();
  await expect(page.getByText('No matching team members')).toBeVisible();
});

// ---------------------------------------------------------------------------
// Booking a share of someone from the roster
// ---------------------------------------------------------------------------

const NO_WINDOW = { available: false, start: null, end: null, peak_pct: null, peak_reason: null };

function verdictFor(share: number, start: string, end: string, ceiling = 80) {
  const load = share + 30;
  const fits = share === 0 || load <= ceiling;
  const week = {
    week_start: '2026-03-16',
    load_pct: load,
    current_load_pct: 70,
    reason: null,
    ceiling_pct: ceiling,
  };
  return {
    fits,
    ceiling_pct: ceiling,
    peak_pct: load,
    peak_reason: null,
    first_breaking_week: fits
      ? null
      : {
          ...week,
          contributions: [
            { kind: 'this_change', project_id: PROJECT_ID, project_name: 'Omega Launch', pct: share },
            { kind: 'other_project', project_id: 'proj-2', project_name: 'Apollo', pct: 30 },
          ],
        },
    weeks: [{ ...week, over: !fits, breaks: !fits }],
    resolutions: fits
      ? null
      : {
          shorten: { ...NO_WINDOW, available: true, start, end: '2026-03-15', peak_pct: 75 },
          move: NO_WINDOW,
          accept: { ...NO_WINDOW, available: true, start, end, peak_pct: load },
        },
    as_of: AS_OF,
    definitions: DEFINITIONS,
  };
}

interface AllocationBody {
  share_pct: number;
  start: string;
  end: string;
  accept_overage?: boolean;
  reason?: string;
}

/**
 * A stateful `/allocations/`: a save changes what the roster read returns, so a value
 * asserted after a save survives the refetch the app makes. Returns the saves it took.
 */
async function mockAllocations(
  page: import('@playwright/test').Page,
  { failSaves = false, ceiling = () => 80 }: { failSaves?: boolean; ceiling?: () => number } = {},
) {
  let alice: Person = ALICE_LOAD;
  const saves: AllocationBody[] = [];
  await page.route(`**/api/v1/projects/${PROJECT_ID}/roster-load/**`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(rosterLoad([alice])),
    }),
  );
  await page.route('**/api/v1/allocations/**', async (route) => {
    const body = route.request().postDataJSON() as AllocationBody;
    const dryRun = new URL(route.request().url()).searchParams.get('dry_run') === '1';
    const verdict = verdictFor(body.share_pct, body.start, body.end, ceiling());
    if (!dryRun) {
      saves.push(body);
      if (failSaves) {
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({
            code: 'allocation_check_unavailable',
            detail: 'The allocation check could not complete. Nothing was saved.',
          }),
        });
        return;
      }
      const load = body.share_pct + 30;
      alice = {
        ...ALICE_LOAD,
        booking:
          body.share_pct > 0
            ? { share_pct: body.share_pct, start: body.start, end: body.end }
            : null,
        peak_pct: load,
        over: load > 80,
        shares: [
          {
            kind: 'this_project',
            project_id: PROJECT_ID,
            project_name: 'Omega Launch',
            pct: body.share_pct,
          },
          { kind: 'other_project', project_id: 'proj-2', project_name: 'Apollo', pct: 30 },
        ],
      };
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        dry_run: dryRun,
        saved: !dryRun,
        allocation_id: dryRun ? null : 'pr-1',
        verdict,
      }),
    });
  });
  return saves;
}

const raiseAlice = (page: import('@playwright/test').Page) =>
  page.getByRole('button', { name: "Increase Alice Nguyen's share of this project" });

test('books a share within the ceiling after the check', async ({ page }) => {
  await seedAuthAndNavigate(page);
  const saves = await mockAllocations(page);
  await expect(page.getByText('This project 40% · Apollo 30%')).toBeVisible();

  await raiseAlice(page).click();
  await raiseAlice(page).click();
  await expect(page.getByText('Fits. Peak 80% against a ceiling of 80%.')).toBeVisible();
  expect(saves).toHaveLength(0);

  await page.getByRole('button', { name: 'Save booking' }).click();
  await expect(page.getByText('This project 50% · Apollo 30%')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Save booking' })).toHaveCount(0);
  await expect(page.getByTestId('overalloc-chip')).toHaveCount(0);
  expect(saves).toHaveLength(1);
});

test('a booking over the availability ceiling saves only with a reason', async ({ page }) => {
  await seedAuthAndNavigate(page);
  const saves = await mockAllocations(page);

  await raiseAlice(page).click({ clickCount: 3 });
  await expect(page.getByText('This booking takes Alice Nguyen to 85%')).toBeVisible();
  const accept = page.getByRole('button', { name: 'Save over the ceiling' });
  await accept.click();
  await expect(page.getByText('Enter a reason to save over the ceiling.')).toBeVisible();
  expect(saves).toHaveLength(0);

  await page.getByLabel(/why is this OK/).fill('Release week');
  await accept.click();
  await expect(page.getByText('This project 55% · Apollo 30%')).toBeVisible();
  await expect(page.getByTestId('overalloc-chip')).toHaveText(/85%/);
  expect(saves).toHaveLength(1);
  expect(saves[0]).toMatchObject({ accept_overage: true, reason: 'Release week' });
});

test('a refused save keeps the change and says nothing was saved', async ({ page }) => {
  await seedAuthAndNavigate(page);
  await mockAllocations(page, { failSaves: true });

  await raiseAlice(page).click();
  await expect(page.getByText(/^Fits\. Peak 75%/)).toBeVisible();
  await page.getByRole('button', { name: 'Save booking' }).click();
  await expect(
    page.getByText('The allocation check could not complete. Nothing was saved.'),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Save booking' })).toBeVisible();
  await expect(page.getByText('This project 40% · Apollo 30%')).toBeVisible();
});

test('an empty roster says so and offers no booking controls', async ({ page }) => {
  await seedAuthAndNavigate(page, { roster: [] });
  await expect(page.getByText('No one on this project yet')).toBeVisible();
  await expect(page.getByRole('button', { name: /share of this project/ })).toHaveCount(0);
});

test('below Resource Manager the roster is read-only and load reads as withheld', async ({
  page,
}) => {
  await seedAuthAndNavigate(page, { role: 100 });
  await page.route(`**/api/v1/projects/${PROJECT_ID}/roster-load/**`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(
        rosterLoad([
          {
            ...ALICE_LOAD,
            ceiling_pct: null,
            peak_pct: null,
            peak_week: null,
            over: null,
            reason: 'withheld',
            shares: [],
          },
        ]),
      ),
    }),
  );
  await page.reload();
  await expect(page.getByText('Load withheld')).toBeVisible();
  await expect(page.getByText('Withheld', { exact: true })).toHaveCount(2);
  await expect(page.getByText(/needs the Resource Manager role/)).toBeVisible();
  await expect(page.getByRole('button', { name: /share of this project/ })).toHaveCount(0);
});

test("editing a member's availability changes what the booking check warns about", async ({
  page,
}) => {
  await seedAuthAndNavigate(page, { workspaceRole: 300 });
  // One member row behind both screens: the settings page writes it, the check judges by it.
  let member: Record<string, unknown> = {
    id: 'u1', name: 'Alice Nguyen', initials: 'AN', color: '#3E8C6D', email: 'alice@example.com',
    role: 'Member', role_value: 100, groups: [], project_count: 1, last_active: '2h ago',
    status: 'active', sso: false, two_fa: false, availability_percent: 100,
    availability_effective_from: null, availability_effective_to: null, availability_notes: '',
  };
  await mockAllocations(page, { ceiling: () => Number(member.availability_percent) });
  const json = (body: unknown) => ({
    status: 200, contentType: 'application/json', body: JSON.stringify(body),
  });
  await page.route('**/api/v1/workspace/members/', (route) =>
    route.fulfill(json({ next: null, previous: null, results: [member] })),
  );
  await page.route('**/api/v1/workspace/members/u1/', async (route) => {
    member = { ...member, ...(route.request().postDataJSON() as Record<string, unknown>) };
    await route.fulfill(json(member));
  });
  await page.route('**/api/v1/workspace/invites/', (route) =>
    route.fulfill(json({ next: null, previous: null, results: [] })),
  );

  await raiseAlice(page).click({ clickCount: 3 });
  await expect(page.getByText('Fits. Peak 85% against a ceiling of 100%.')).toBeVisible();

  await page.goto('/settings/members');
  const members = page.locator('[data-settings-section="members"]');
  await members.getByRole('button', { name: /Availability for Alice Nguyen: 100%/ }).click();
  const form = members.getByRole('form', { name: 'Availability for Alice Nguyen' });
  await form.getByLabel('Availability (%)').fill('80');
  await form.getByRole('button', { name: 'Save' }).click();
  await expect(
    members.getByRole('button', { name: /Availability for Alice Nguyen: 80%/ }),
  ).toBeVisible();

  await page.goto(`/projects/${PROJECT_ID}/resources/roster`);
  await raiseAlice(page).click({ clickCount: 3 });
  await expect(
    page.getByText('This booking takes Alice Nguyen to 85% against a ceiling of 80%.'),
  ).toBeVisible();
});

test('on a phone the rows stack without scrolling sideways', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await seedAuthAndNavigate(page);
  await mockAllocations(page);
  await raiseAlice(page).click({ clickCount: 3 });
  const sheet = page.getByRole('dialog', { name: 'Over the ceiling: Alice Nguyen' });
  await expect(sheet.getByRole('button', { name: 'Save over the ceiling' })).toBeVisible();
  // Closing the sheet decides nothing: the change is still there to come back to.
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
  await page.getByRole('button', { name: 'Review' }).click();
  await expect(sheet).toBeVisible();
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
  const box = await raiseAlice(page).boundingBox();
  expect(box?.height).toBeGreaterThanOrEqual(44);
});

// The theme is set before load: toggling it live lets the scan catch the app's own color
// transitions halfway.
for (const theme of ['light', 'dark'] as const) {
  test(`the open conflict panel is axe clean in the ${theme} theme`, async ({ page }, testInfo) => {
    await page.addInitScript((t) => localStorage.setItem('trueppm.theme', t), theme);
    await seedAuthAndNavigate(page);
    await mockAllocations(page);
    await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /dark/ : /^(?!.*dark)/);
    await raiseAlice(page).click({ clickCount: 3 });
    await page.getByRole('button', { name: 'Save over the ceiling' }).click();
    await expect(page.getByText('Enter a reason to save over the ceiling.')).toBeVisible();
    await expectNoA11yViolations(page, testInfo);
  });
}
