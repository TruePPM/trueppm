import { test, expect, type Page } from './fixtures/coverage';
import { setupCatchAll } from './fixtures/api-mocks';
import { pinShellV1 } from './fixtures/shell-pin';

/**
 * E2E coverage for the My Work contributor surface (ADR-0065 Gap 2, issue #499).
 *
 * Verifies:
 *   - the page renders the task list grouped by active sprint
 *   - the status chip opens a picker and the selection POSTs to
 *     PATCH /api/v1/tasks/{id}/ with the X-Source: my_work header
 *   - the empty state renders distinct flavors for "no projects" vs
 *     "projects but no assignments"
 *
 * All API calls are intercepted with Playwright route mocking; no server
 * required.
 */

const PROJECT_ID = 'e2e-mywork-00000000-0000-0000-0000-000000000499';
const TASK_ID = 'task-mywork-aaaa';
const SPRINT_ID = 'sprint-mywork-bbbb';
const FORECAST_DEFINITION =
  'The latest P80 finish among your member projects that are not drafts, each read from ' +
  "that project's latest Monte Carlo result: the same date its forecast endpoint serves. " +
  'The risk register is not included.';

const ACTIVE_SPRINT = {
  id: SPRINT_ID,
  name: 'Sprint 12',
  qualified_id: 'SP-12',
  project_id: PROJECT_ID,
  project_name: 'Design App',
  finish_date: '2026-06-01',
  days_remaining: 4,
  task_count: 1,
};

const TASK = {
  id: TASK_ID,
  short_id: 'PRJ-01a',
  name: 'Build the login form',
  project_id: PROJECT_ID,
  project_name: 'Design App',
  // #964: program identity for cross-program wayfinding on the My Work row.
  program_id: 'prog-mywork-cccc',
  program_name: 'Apollo Program',
  program_color: '#3366cc',
  sprint_id: SPRINT_ID,
  sprint_name: 'Sprint 12',
  status: 'IN_PROGRESS',
  story_points: 3,
  remaining_points: 2,
  due: '2026-05-30',
  due_source: 'planned',
  is_critical: true,
  // #484/#855: server-computed bucket + explicit human blocker flag.
  group: 'this_sprint',
  is_blocked: false,
  blocked_reason: '',
  // ADR-0124 #1135 structured blocker.
  blocker_type: '',
  blocked_age_seconds: null,
  server_version: 100,
  url: `/projects/${PROJECT_ID}/schedule?task=${TASK_ID}`,
};

/** My Work row keys `PATCH /tasks/{id}/` does not send: it answers with TaskSerializer. */
const MY_WORK_ONLY_KEYS = new Set([
  'due',
  'due_source',
  'group',
  'program_color',
  'program_id',
  'program_name',
  'project_id',
  'project_name',
  'sprint_id',
  'sprint_name',
  'url',
]);

function taskWriteResponse(row: object): Record<string, unknown> {
  return Object.fromEntries(Object.entries(row).filter(([key]) => !MY_WORK_ONLY_KEYS.has(key)));
}

const PROJECT_DETAIL = {
  id: PROJECT_ID,
  name: 'Design App',
  description: '',
  start_date: '2026-04-01',
  calendar: 'default',
  estimation_mode: 'open',
  agile_features: true,
  methodology: 'HYBRID',
};

async function setupAuthenticatedPage(page: Page): Promise<void> {
  await page.addInitScript(() => {
    localStorage.setItem(
      'trueppm-auth',
      JSON.stringify({
        state: { accessToken: 'e2e-token', refreshToken: 'e2e-refresh', isAuthenticated: true },
        version: 0,
      }),
    );
  });

  await page.route('**/api/v1/auth/me/', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        id: 'e2e-user',
        username: 'priya',
        display_name: 'Priya',
        initials: 'P',
        email: 'priya@example.com',
        max_project_role: 100,
        workspace_role: null,
        can_access_admin_settings: false,
        // ADR-0129: default_landing + resolved landing so LandingContextHint
        // and LandingPrimaryUsePrompt have the correct shape and render correctly.
        // A concrete preference ('my_work') means neither the hint nor the prompt
        // show (prompt requires default_landing==='auto', hint requires role_policy
        // or fallback resolved_by), so the My Work tests are unaffected.
        default_landing: 'my_work',
        landing: { intent: 'my_work', path: '/me/work', resolved_by: 'preference' },
      }),
    }),
  );

  await page.route('**/api/v1/edition/', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ edition: 'community' }),
    }),
  );
}

async function setupWithTasks(page: Page) {
  await setupAuthenticatedPage(page);

  await page.route('**/api/v1/projects/', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ count: 1, next: null, previous: null, results: [PROJECT_DETAIL] }),
    }),
  );

  await page.route('**/api/v1/me/active-sprints/', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) }),
  );

  await page.route('**/api/v1/me/work/**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        results: [TASK],
        next: null,
        previous: null,
        active_sprints: [ACTIVE_SPRINT],
        due_today_count: 1,
      }),
    }),
  );
}

test.describe('My Work — contributor surface (#499, ADR-0065 Gap 2)', () => {
  test('renders task grouped by active sprint with critical indicator and due-source label', async ({
    page,
  }) => {
    // Shared 404 catch-all (issue 1513/1572): unmocked endpoints 404 loudly
    // instead of being masked by a permissive 200-list body (the #1190 flake
    // class). Registered first — last-registered-wins lets setupWithTasks'
    // specific routes override it.
    await setupCatchAll(page);
    await setupWithTasks(page);
    await page.goto('/me/work');

    // v2 home (#1228): the page <h1> is now the time-aware greeting, not the
    // literal "My Work". The greeting names the user from /auth/me/.
    await expect(
      page.getByRole('heading', { level: 1, name: /Good (morning|afternoon|evening), Priya\./ }),
    ).toBeVisible();

    // Section header for the server-computed bucket (#484): the task is in the
    // active sprint, so it renders under "This Sprint".
    const groupHeader = page.getByRole('heading', {
      name: /This Sprint, 1 task/i,
    });
    await expect(groupHeader).toBeVisible();

    // Task row content. Scope to the "Assigned to me" list region (#1228): a
    // critical task now also surfaces in the right-column critical-path mini, so
    // an unscoped link/label would match in two places.
    const assigned = page.getByRole('region', { name: 'Assigned to me' });
    await expect(assigned.getByRole('link', { name: 'Build the login form' })).toBeVisible();
    await expect(assigned.getByText('PRJ-01a')).toBeVisible();
    await expect(assigned.getByText('Due May 30 (planned)')).toBeVisible();

    // Critical-path indicator: icon present with the plain-English aria-label;
    // the literal words "critical path" do NOT appear in the visible row.
    await expect(assigned.getByLabel('On the critical path')).toBeVisible();
    const row = assigned.locator('li', { hasText: 'Build the login form' });
    // The full visible row text should not say "critical path".
    await expect(row).not.toContainText(/critical path/i);

    // The project-scoped health chip is suppressed off a project route (rule 123 /
    // ADR-0128 §C) — My Work is not project-scoped, so the chip must be absent.
    await expect(page.getByTestId('shell2-health')).toHaveCount(0);
  });

  test('row shows the program identity square (decorative) with the program name as the a11y signal (#964)', async ({
    page,
  }) => {
    // Shared 404 catch-all (issue 1513/1572): unmocked endpoints 404 loudly
    // instead of being masked by a permissive 200-list body (the #1190 flake
    // class). Registered first — last-registered-wins lets setupWithTasks'
    // specific routes override it.
    await setupCatchAll(page);
    await setupWithTasks(page);
    await page.goto('/me/work');

    const assigned = page.getByRole('region', { name: 'Assigned to me' });
    const row = assigned.locator('li', { hasText: 'Build the login form' });
    await expect(row).toBeVisible();

    // The program NAME is the accessible signal (the square is aria-hidden).
    await expect(row.getByText('Apollo Program')).toBeVisible();

    // The identity square renders and carries the program accent via style (not
    // a hex class), and is decorative (aria-hidden) so it is not double-announced.
    const square = row.locator('span[aria-hidden="true"][style*="background"]').first();
    await expect(square).toBeAttached();
  });

  test('“N blocked” chip filters the list to flagged-blocked tasks (#1198)', async ({ page }) => {
    // 401-guard net first (last-registered-wins); specific mocks below override it.
    // Shared 404 catch-all (issue 1513): unmocked endpoints 404 loudly instead
    // of being masked by a permissive 200-list body (the #1190 flake class).
    await setupCatchAll(page);
    await setupWithTasks(page);

    // Override /me/work/ with one blocked + one unblocked task.
    const BLOCKED_TASK = {
      ...TASK,
      id: '22222222-2222-2222-2222-222222222222',
      short_id: 'PRJ-09z',
      name: 'Wire the payments API',
      is_critical: false,
      is_blocked: true,
      blocked_reason: 'Waiting on the vendor sandbox',
      blocker_type: 'dependency',
      blocked_age_seconds: 7200,
    };
    await page.route('**/api/v1/me/work/**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          results: [TASK, BLOCKED_TASK],
          next: null,
          previous: null,
          active_sprints: [ACTIVE_SPRINT],
          due_today_count: 1,
        }),
      }),
    );

    await page.goto('/me/work');

    const assigned = page.getByRole('region', { name: 'Assigned to me' });
    await expect(assigned.getByRole('link', { name: 'Build the login form' })).toBeVisible();
    await expect(assigned.getByRole('link', { name: 'Wire the payments API' })).toBeVisible();

    // Tap the chip → list narrows to the blocked task; the unblocked one is gone.
    await page.getByRole('button', { name: /Filter to 1 blocked task/i }).click();
    await expect(assigned.getByRole('link', { name: 'Wire the payments API' })).toBeVisible();
    await expect(assigned.getByRole('link', { name: 'Build the login form' })).toHaveCount(0);

    // Tap again → filter clears, both return.
    await page.getByRole('button', { name: /Showing only 1 blocked task/i }).click();
    await expect(assigned.getByRole('link', { name: 'Build the login form' })).toBeVisible();
  });

  test('project facet narrows the list and survives a reload (#2446)', async ({ page }) => {
    await setupCatchAll(page);
    await setupWithTasks(page);
    const OTHER = {
      ...TASK,
      id: '33333333-3333-3333-3333-333333333333',
      short_id: 'PRJ-02b',
      name: 'Pour the footings',
      project_id: '44444444-4444-4444-4444-444444444444',
      project_name: 'Bayside',
      is_critical: false,
    };
    await page.route('**/api/v1/me/work/**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          results: [TASK, OTHER],
          next: null,
          previous: null,
          active_sprints: [ACTIVE_SPRINT],
          due_today_count: 1,
        }),
      }),
    );
    await page.goto('/me/work');

    const assigned = page.getByRole('region', { name: 'Assigned to me' });
    const facet = page.getByRole('combobox', { name: 'Filter by project' });
    await expect(assigned.getByRole('link', { name: 'Build the login form' })).toBeVisible();
    await facet.selectOption({ label: 'Bayside' });
    await expect(assigned.getByRole('link', { name: 'Pour the footings' })).toBeVisible();
    await expect(assigned.getByRole('link', { name: 'Build the login form' })).toHaveCount(0);
    await expect(page).toHaveURL(/[?&]project=44444444/);

    await page.reload();
    await expect(assigned.getByRole('link', { name: 'Pour the footings' })).toBeVisible();
    await expect(assigned.getByRole('link', { name: 'Build the login form' })).toHaveCount(0);

    await facet.selectOption({ label: 'All projects' });
    await expect(assigned.getByRole('link', { name: 'Build the login form' })).toBeVisible();
  });

  test('a linked project on page two loads every page and narrows the view (#2446)', async ({
    page,
  }) => {
    await setupCatchAll(page);
    await setupWithTasks(page);
    const BAYSIDE_ID = '44444444-4444-4444-4444-444444444444';
    const BLOCKED_ELSEWHERE = {
      ...TASK,
      id: '22222222-2222-2222-2222-222222222222',
      short_id: 'PRJ-09z',
      name: 'Wire the payments API',
      is_critical: false,
      is_blocked: true,
      blocked_reason: 'Waiting on the vendor sandbox',
      blocker_type: 'dependency',
      blocked_age_seconds: 7200,
    };
    const PAGE_TWO = {
      ...BLOCKED_ELSEWHERE,
      id: '33333333-3333-3333-3333-333333333333',
      short_id: 'PRJ-02b',
      name: 'Pour the footings',
      project_id: BAYSIDE_ID,
      project_name: 'Bayside',
    };
    await page.route('**/api/v1/me/work/**', (route) => {
      const second = new URL(route.request().url()).searchParams.get('page') === '2';
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(
          second
            ? {
                results: [PAGE_TWO],
                next: null,
                previous: null,
                active_sprints: [],
                due_today_count: 0,
              }
            : {
                results: [TASK, BLOCKED_ELSEWHERE],
                next: 'http://api.example.test/api/v1/me/work/?page=2',
                previous: null,
                active_sprints: [ACTIVE_SPRINT],
                due_today_count: 0,
                retro_action_items: [
                  {
                    suggestion_state: 'owned',
                    suggestion_id: null,
                    task_id: '55555555-5555-5555-5555-555555555555',
                    task_status: 'NOT_STARTED',
                    task_short_id: 'PRJ-77r',
                    text: 'Tighten the review checklist',
                    from_retro_id: '66666666-6666-6666-6666-666666666666',
                    from_sprint_id: SPRINT_ID,
                    from_sprint_short_id: 'SP-11',
                    suggested_by_id: null,
                    suggested_by_username: null,
                    reason: '',
                    age_days: 3,
                    story_points: null,
                  },
                ],
                external_items: [
                  {
                    id: 'ewi-1',
                    source_type: 'jira',
                    key: 'RIV-482',
                    title: 'API gateway returns 502 under load',
                    external_status: 'In Review',
                    status_category: 'in_progress',
                    due_date: null,
                    url: 'https://truescope.atlassian.net/browse/RIV-482',
                    synced_at: '2026-07-06T09:31:00Z',
                  },
                ],
                external_sources: [
                  {
                    source_type: 'jira',
                    label: 'Jira',
                    site_url: 'truescope.atlassian.net',
                    status: 'connected',
                    last_synced_at: '2026-07-06T09:31:00Z',
                  },
                ],
              },
        ),
      });
    });
    await page.goto(`/me/work?project=${BAYSIDE_ID}`);

    const assigned = page.getByRole('region', { name: 'Assigned to me' });
    await expect(assigned.getByRole('link', { name: 'Pour the footings' })).toBeVisible();
    await expect(assigned.getByRole('link', { name: 'Build the login form' })).toHaveCount(0);
    await expect(assigned.getByRole('link', { name: 'Wire the payments API' })).toHaveCount(0);
    await expect(assigned.getByText('RIV-482')).toHaveCount(0);
    await expect(assigned.getByText('Tighten the review checklist')).toHaveCount(0);
    await expect(page.getByRole('button', { name: /Filter to 1 blocked task/i })).toBeVisible();

    // Control: the same rows are all there, and counted, with no project picked.
    await page.getByRole('combobox', { name: 'Filter by project' }).selectOption({
      label: 'All projects',
    });
    await expect(assigned.getByRole('link', { name: 'Wire the payments API' })).toBeVisible();
    await expect(assigned.getByText('RIV-482')).toBeVisible();
    await expect(assigned.getByText('Tighten the review checklist')).toBeVisible();
    await expect(page.getByRole('button', { name: /Filter to 2 blocked tasks/i })).toBeVisible();
  });

  test('no project facet when the work is in one project (#2446)', async ({ page }) => {
    await setupCatchAll(page);
    await setupWithTasks(page);
    await page.goto('/me/work');

    const assigned = page.getByRole('region', { name: 'Assigned to me' });
    await expect(assigned.getByRole('link', { name: 'Build the login form' })).toBeVisible();
    await expect(page.getByRole('combobox', { name: 'Filter by project' })).toHaveCount(0);
  });

  test('no “blocked” chip when nothing is blocked (#1198)', async ({ page }) => {
    // Shared 404 catch-all (issue 1513): unmocked endpoints 404 loudly instead
    // of being masked by a permissive 200-list body (the #1190 flake class).
    await setupCatchAll(page);
    await setupWithTasks(page); // default fixture task is is_blocked: false
    await page.goto('/me/work');

    await expect(
      page.getByRole('heading', { level: 1, name: /Good (morning|afternoon|evening), Priya\./ }),
    ).toBeVisible();
    await expect(page.getByRole('button', { name: /blocked task/i })).toHaveCount(0);
  });

  test('status chip opens picker and selecting Complete PATCHes with X-Source: my_work', async ({
    page,
  }) => {
    // 401-guard safety net (CLAUDE.md): registered FIRST so the specific mocks
    // below win (last-registered-wins). Without it an unmocked request can 401
    // during the click-retry window and the session-expired modal intercepts.
    // Shared 404 catch-all (issue 1513): unmocked endpoints 404 loudly instead
    // of being masked by a permissive 200-list body (the #1190 flake class).
    await setupCatchAll(page);
    await setupWithTasks(page);

    // Capture the PATCH request to verify the body + header.
    const patchRequest = page.waitForRequest(
      (req) => req.url().includes(`/api/v1/tasks/${TASK_ID}/`) && req.method() === 'PATCH',
    );
    await page.route(`**/api/v1/tasks/${TASK_ID}/`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(taskWriteResponse({ ...TASK, status: 'COMPLETE' })),
      }),
    );

    await page.goto('/me/work');

    // Tap the status chip.
    const chip = page.getByRole('button', { name: /Status: In progress, change/i });
    await expect(chip).toBeVisible();
    await chip.click();

    // Picker opens.
    const picker = page.getByRole('dialog', { name: /Move .*Build the login form.* to/i });
    await expect(picker).toBeVisible();

    // Pick Complete.
    await picker.getByRole('option', { name: 'Complete' }).click();

    // PATCH fires with the X-Source header.
    const req = await patchRequest;
    expect(req.headers()['x-source']).toBe('my_work');
    expect(req.postDataJSON()).toEqual({ status: 'COMPLETE' });
  });

  test('completing a task via the checkbox fires the warm "done" toast (#1226)', async ({
    page,
  }) => {
    // 401-guard safety net (CLAUDE.md): registered FIRST so the specific mocks
    // below win (Playwright uses last-registered-wins). Without it, an unmocked
    // request can 401 during the click-retry window and the session-expired
    // modal intercepts the click.
    // Shared 404 catch-all (issue 1513): unmocked endpoints 404 loudly instead
    // of being masked by a permissive 200-list body (the #1190 flake class).
    await setupCatchAll(page);
    await setupWithTasks(page);
    await page.route(`**/api/v1/tasks/${TASK_ID}/`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(taskWriteResponse({ ...TASK, status: 'COMPLETE' })),
      }),
    );

    await page.goto('/me/work');

    // The one-tap complete checkbox (the contributor's signature action).
    const checkbox = page.getByRole('button', { name: 'Mark Build the login form complete' });
    await expect(checkbox).toBeVisible();
    await checkbox.click();

    // The global toast celebrates the confirmed completion (warm copy).
    await expect(page.getByText('Nice — Build the login form done.')).toBeVisible();
  });

  test('Sidebar surfaces a "due today" badge when due_today_count > 0', async ({ page }) => {
    // Only the previous layout has the "due today" badge on My Work (#5638).
    await pinShellV1(page);
    // Shared 404 catch-all (issue 1513/1572): unmocked endpoints 404 loudly
    // instead of being masked by a permissive 200-list body (the #1190 flake
    // class). Registered first — last-registered-wins lets setupWithTasks'
    // specific routes override it.
    await setupCatchAll(page);
    await setupWithTasks(page);
    await page.goto('/me/work');
    // The expanded Sidebar shows "My Work" with the count chip; both
    // accessible names are merged via aria-label when count is set.
    await expect(page.getByRole('link', { name: /My Work, 1 due today/i })).toBeVisible();
  });

  test('empty state — no projects — shows the Explore a demo project CTA and docs link', async ({
    page,
  }) => {
    // Shared 404 catch-all (issue 1513/1572): unmocked endpoints 404 loudly
    // instead of being masked by a permissive 200-list body (the #1190 flake
    // class). Registered first — last-registered-wins lets the specific routes
    // below override it.
    await setupCatchAll(page);
    await setupAuthenticatedPage(page);

    await page.route('**/api/v1/projects/', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ count: 0, next: null, previous: null, results: [] }),
      }),
    );
    await page.route('**/api/v1/me/active-sprints/', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) }),
    );
    await page.route('**/api/v1/me/work/**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          results: [],
          next: null,
          previous: null,
          active_sprints: [],
          due_today_count: 0,
        }),
      }),
    );

    await page.goto('/me/work');

    // v2 warm empty state (ADR-0129): welcoming copy + the demo CTA + docs link.
    await expect(page.getByRole('heading', { name: /get you started/i })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Explore a demo project' })).toBeVisible();
    await expect(page.getByRole('link', { name: /Learn more/i })).toBeVisible();
  });

  test('empty state — no projects — leads with a create CTA that opens the new-project modal (#2034)', async ({
    page,
  }) => {
    await setupCatchAll(page);
    await setupAuthenticatedPage(page);
    await page.route('**/api/v1/projects/', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ count: 0, next: null, previous: null, results: [] }),
      }),
    );
    await page.route('**/api/v1/me/active-sprints/', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) }),
    );
    await page.route('**/api/v1/me/work/**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          results: [],
          next: null,
          previous: null,
          active_sprints: [],
          due_today_count: 0,
        }),
      }),
    );

    await page.goto('/me/work');

    await expect(page.getByRole('heading', { name: /get you started/i })).toBeVisible();
    await expect(page.getByRole('link', { name: /Browse programs/i })).toBeVisible();

    // The primary CTA opens the Start sheet in place (#2034, #2728).
    await page.getByRole('button', { name: 'Create your first project' }).click();
    const dialog = page.getByRole('dialog', { name: /New project/i });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('textbox', { name: /^name/i })).toBeVisible();
    // The three peer ways in, same row — Blank selected by default from this CTA.
    await expect(dialog.getByRole('radio', { name: /^blank/i })).toHaveAttribute(
      'aria-checked',
      'true',
    );
  });

  test('empty state — loading the demo lands the contributor on a board (#1054)', async ({
    page,
  }) => {
    // 401-guard net first (last-registered-wins) so the board destination's
    // unmocked reads don't 401 into the session-expired modal.
    // Shared 404 catch-all (issue 1513): unmocked endpoints 404 loudly instead
    // of being masked by a permissive 200-list body (the #1190 flake class).
    await setupCatchAll(page);
    await setupAuthenticatedPage(page);
    await page.route('**/api/v1/projects/', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ count: 0, next: null, previous: null, results: [] }),
      }),
    );
    await page.route('**/api/v1/me/active-sprints/', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) }),
    );
    await page.route('**/api/v1/me/work/**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          results: [],
          next: null,
          previous: null,
          active_sprints: [],
          due_today_count: 0,
        }),
      }),
    );

    // The contributor flow assigns the caller the first open sprint and routes
    // them to that project's Board (not the PM-facing Program Overview).
    const LANDING_PROJECT_ID = 'e2e-landing-00000000-0000-0000-0000-000000001054';
    await page.route('**/api/v1/programs/load-sample/', (route) =>
      route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({
          program: { id: 'e2e-prog-1054', name: 'Atlas Platform Launch' },
          landing_project_id: LANDING_PROJECT_ID,
          sample_key: 'atlas-platform-launch',
        }),
      }),
    );

    await page.goto('/me/work');
    await page.getByRole('button', { name: 'Explore a demo project' }).click();

    // Lands on the board holding the freshly-assigned open sprint — the URL is
    // set by the SPA navigation regardless of how the board page then renders.
    await expect(page).toHaveURL(new RegExp(`/projects/${LANDING_PROJECT_ID}/board`));
  });

  test('empty state — projects exist but no assignments — shows the unassigned flavor', async ({
    page,
  }) => {
    // Shared 404 catch-all (issue 1513/1572): unmocked endpoints 404 loudly
    // instead of being masked by a permissive 200-list body (the #1190 flake
    // class). Registered first — last-registered-wins lets the specific routes
    // below override it.
    await setupCatchAll(page);
    await setupAuthenticatedPage(page);

    await page.route('**/api/v1/projects/', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ count: 1, next: null, previous: null, results: [PROJECT_DETAIL] }),
      }),
    );
    await page.route('**/api/v1/me/active-sprints/', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) }),
    );
    await page.route('**/api/v1/me/work/**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          results: [],
          next: null,
          previous: null,
          active_sprints: [],
          due_today_count: 0,
        }),
      }),
    );

    await page.goto('/me/work');

    // v2 flavor B (has projects, no assignments): refreshed copy, NO demo CTA.
    await expect(page.getByRole('heading', { name: /all caught up/i })).toBeVisible();
    await expect(page.getByRole('button', { name: /Explore a demo project/i })).toHaveCount(0);
  });

  test('v2 home renders the greeting, focus cards, date chip, and two-column layout (#1228)', async ({
    page,
  }) => {
    // 401-guard safety net (CLAUDE.md): registered FIRST so the specific mocks
    // below win (last-registered-wins). The focus cards + side column read only
    // the /me/work/ payload, so no extra object endpoints to mock.
    // Shared 404 catch-all (issue 1513): unmocked endpoints 404 loudly instead
    // of being masked by a permissive 200-list body (the #1190 flake class).
    await setupCatchAll(page);
    await setupWithTasks(page);
    await page.goto('/me/work');

    // Greeting <h1> + sub line (the critical task drives "on the critical path").
    await expect(
      page.getByRole('heading', { level: 1, name: /Good (morning|afternoon|evening), Priya\./ }),
    ).toBeVisible();
    await expect(page.getByText(/1 task needs you today/)).toBeVisible();
    await expect(page.getByText(/1 on the critical path/)).toBeVisible();

    // The mono date chip is present (today, localized).
    await expect(page.getByLabel(/^Today is /)).toBeVisible();

    // Focus row — "Needs attention" lead card + the sprint method card + the
    // load card. Labels are uppercased via CSS; assert on accessible text.
    // "Needs attention" / "Your load" each appear once (the card labels);
    // "Sprint 12" appears in several places so assert at least one is visible.
    await expect(page.getByText('Needs attention')).toBeVisible();
    await expect(page.getByText('Your load')).toBeVisible();
    await expect(page.getByText('Sprint 12').first()).toBeVisible();

    // Right column method-adaptive stack: an Active sprints panel and an
    // On-the-critical-path panel (the critical task is surfaced there too).
    await expect(page.getByRole('heading', { name: 'Active sprints' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'On the critical path' })).toBeVisible();

    // The assigned-task list is preserved alongside the new chrome. Scope to
    // the list region — the critical task also surfaces in the side-column mini.
    await expect(
      page.getByRole('region', { name: 'Assigned to me' }).getByRole('link', {
        name: 'Build the login form',
      }),
    ).toBeVisible();
  });

  test('renders the real cross-program signals — schedule health, ship-date forecast, burn pace (#1236)', async ({
    page,
  }) => {
    // 401-guard + 404 catch-all first (last-registered-wins); specific mocks below win.
    await setupCatchAll(page);
    await setupAuthenticatedPage(page);
    await page.route('**/api/v1/projects/', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ count: 1, next: null, previous: null, results: [PROJECT_DETAIL] }),
      }),
    );
    await page.route('**/api/v1/me/active-sprints/', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) }),
    );
    // /me/work/ carries the additive `signals` block (#1236). Each signal is
    // real server-computed data; the burndown's sprint_id matches the active
    // sprint so the sprint focus card adopts the real series + pace.
    await page.route('**/api/v1/me/work/**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          results: [TASK],
          next: null,
          previous: null,
          active_sprints: [ACTIVE_SPRINT],
          due_today_count: 1,
          signals: {
            schedule_health: { band: 'at_risk', project_count: 2 },
            forecast: {
              p80_finish: '2026-08-14',
              project_id: PROJECT_ID,
              project_name: 'Design App',
              as_of: '2026-07-01T09:12:00Z',
              // The server's sentence (ADR-1314, #4778) — rendered verbatim.
              definitions: { p80_finish: FORECAST_DEFINITION },
            },
            sprint_burndown: {
              sprint_id: SPRINT_ID,
              sprint_name: 'Sprint 12',
              committed_points: 40,
              series: [
                { date: '2026-05-20', remaining_points: 40 },
                { date: '2026-05-21', remaining_points: 30 },
                { date: '2026-05-22', remaining_points: 22 },
              ],
              burn_status: 'behind',
              burn_status_reason: null,
              trend_points: -6,
              projected_finish_date: '2026-06-05',
              as_of: '2026-05-22T12:00:00Z',
              definitions: {
                series: 'Per day of the sprint, the story points not yet complete.',
                committed_points: 'The story points the sprint committed to.',
                burn_status: "The sprint's burn pace.",
                trend_points: "The ideal line's remaining points minus the latest snapshot's.",
                projected_finish_date: 'Today plus the remaining points over the burn rate.',
              },
            },
            // #1912: the caller's own load vs their own capacity on the lead
            // sprint — over-allocated here (46h booked against 40h capacity).
            utilization: {
              sprint_id: SPRINT_ID,
              sprint_name: 'Sprint 12',
              committed_hours: 46,
              available_hours: 40,
              ratio: 1.15,
              is_over: true,
              label: 'over_capacity',
            },
          },
        }),
      }),
    );

    await page.goto('/me/work');

    // Schedule-health detail line on the needs-attention card (real SPI-proxy).
    await expect(page.getByText('Schedule at risk · 2 projects')).toBeVisible();

    // Real burn pace on the sprint focus card.
    await expect(page.getByText('6 pts behind')).toBeVisible();

    // The fourth "load vs target" focus card (#1912) — the caller's own
    // utilization as a percentage, flagged over-capacity (critical tone, but the
    // "over capacity" text carries the meaning so it is never color-only).
    await expect(page.getByText('Load vs target')).toBeVisible();
    await expect(page.getByText('115%')).toBeVisible();
    await expect(page.getByText('over capacity')).toBeVisible();
    await expect(page.getByText('46h of 40h · Sprint 12')).toBeVisible();

    // The right-column ship-date forecast panel (real Monte-Carlo P80).
    await expect(page.getByRole('heading', { name: 'Ship-date forecast' })).toBeVisible();
    await expect(page.getByText('Aug 14, 2026')).toBeVisible();
    await expect(page.getByText(/Design App · 80% confidence · as of/)).toBeVisible();
    // The definition is the server's sentence, shown on hover/focus (#4778).
    await page.getByRole('button', { name: '80% confidence' }).focus();
    await expect(page.getByText(FORECAST_DEFINITION)).toBeVisible();
  });

  test('a blocked task shows the Blocked badge, type chip, age, and reason (#476/#855/#1135)', async ({
    page,
  }) => {
    // Shared 404 catch-all (issue 1513/1572): unmocked endpoints 404 loudly
    // instead of being masked by a permissive 200-list body (the #1190 flake
    // class). Registered first — last-registered-wins lets the specific routes
    // below override it.
    await setupCatchAll(page);
    await setupAuthenticatedPage(page);
    await page.route('**/api/v1/projects/', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ count: 1, next: null, previous: null, results: [PROJECT_DETAIL] }),
      }),
    );
    await page.route('**/api/v1/me/active-sprints/', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) }),
    );
    await page.route('**/api/v1/me/work/**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          results: [
            {
              ...TASK,
              group: 'today',
              is_blocked: true,
              blocked_reason: 'Waiting on the API key',
              blocker_type: 'vendor',
              blocked_age_seconds: 93600, // 1d 2h
            },
          ],
          next: null,
          previous: null,
          active_sprints: [ACTIVE_SPRINT],
          due_today_count: 1,
        }),
      }),
    );

    await page.goto('/me/work');

    // Blocked badge + type chip + age + reason render in the row; under "Today".
    await expect(page.getByRole('heading', { name: /Today, 1 task/i })).toBeVisible();
    await expect(page.getByText('Blocked', { exact: true })).toBeVisible();
    await expect(page.getByText('External vendor')).toBeVisible();
    await expect(page.getByText('1d 2h blocked')).toBeVisible();
    await expect(page.getByText('Waiting on the API key')).toBeVisible();
  });

  test('surfaces read-only external (Jira) items in the feed with a source freshness line (#1422)', async ({
    page,
  }) => {
    await setupCatchAll(page);
    await setupAuthenticatedPage(page);
    await page.route('**/api/v1/projects/', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ count: 1, next: null, previous: null, results: [PROJECT_DETAIL] }),
      }),
    );
    await page.route('**/api/v1/me/active-sprints/', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) }),
    );

    const EXTERNAL_ITEM = {
      id: 'ewi-1',
      source_type: 'jira',
      key: 'RIV-482',
      title: 'API gateway returns 502 under load',
      external_status: 'In Review',
      status_category: 'in_progress',
      due_date: null, // no due date → lands in Upcoming, deterministic across run dates
      url: 'https://truescope.atlassian.net/browse/RIV-482',
      synced_at: '2026-07-06T09:31:00Z',
    };
    const JIRA_SOURCE = {
      source_type: 'jira',
      label: 'Jira',
      site_url: 'truescope.atlassian.net',
      status: 'connected',
      last_synced_at: '2026-07-06T09:31:00Z',
    };

    await page.route('**/api/v1/me/work/**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          results: [TASK],
          next: null,
          previous: null,
          active_sprints: [ACTIVE_SPRINT],
          due_today_count: 0,
          external_items: [EXTERNAL_ITEM],
          external_sources: [JIRA_SOURCE],
        }),
      }),
    );

    await page.goto('/me/work');

    const assigned = page.getByRole('region', { name: 'Assigned to me' });
    // Undated external item is grouped under Upcoming.
    await expect(page.getByRole('heading', { name: /Upcoming, 1 task/i })).toBeVisible();

    const externalRow = assigned.locator('li', { hasText: 'RIV-482' });
    await expect(externalRow).toBeVisible();

    // Deep link opens the provider in a new tab, safely.
    const link = externalRow.getByRole('link', { name: /API gateway returns 502/ });
    await expect(link).toHaveAttribute('href', 'https://truescope.atlassian.net/browse/RIV-482');
    await expect(link).toHaveAttribute('target', '_blank');
    await expect(link).toHaveAttribute('rel', 'noopener noreferrer');

    // Read-only: raw provider status + explicit chip, and NO native task actions.
    await expect(externalRow.getByText('In Review')).toBeVisible();
    await expect(externalRow.getByText('Read-only')).toBeVisible();
    await expect(externalRow.getByRole('button')).toHaveCount(0);

    // Per-source freshness line.
    await expect(assigned.getByText(/synced/)).toBeVisible();
  });
});

test.describe('My Work header chips fit a phone (#5572)', () => {
  // All four header items at once: project filter (two projects), blocked chip,
  // logged time and today's date.
  async function setupPopulatedHeader(page: Page) {
    await setupCatchAll(page);
    await setupWithTasks(page);
    await page.route('**/api/v1/me/work/**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          results: [
            TASK,
            {
              ...TASK,
              id: 'task-mywork-second',
              short_id: 'OPS-02b',
              name: 'Rotate the signing keys',
              project_id: 'e2e-mywork-second-project',
              project_name: 'Platform Operations and Reliability',
              is_blocked: true,
              blocked_reason: 'Waiting on the vendor',
              blocker_type: 'dependency',
              blocked_age_seconds: 7200,
            },
          ],
          next: null,
          previous: null,
          active_sprints: [ACTIVE_SPRINT],
          due_today_count: 1,
        }),
      }),
    );
    await page.route('**/api/v1/me/time-entries/**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          results: [],
          totals: { today_minutes: 135, week_minutes: 1245, by_cell: {}, by_day: {} },
          submission: { week_start: '2026-05-25', submitted: false, submitted_at: null },
        }),
      }),
    );
  }

  for (const shell of ['v1', 'v2'] as const) {
    for (const width of [320, 390, 600]) {
      test(`shell ${shell} at ${width}px: nothing is clipped`, async ({ page }) => {
        await page.setViewportSize({ width, height: 800 });
        await setupPopulatedHeader(page);
        if (shell === 'v1') await pinShellV1(page);
        else {
          await page.addInitScript(() => {
            localStorage.setItem('trueppm.featureFlags', JSON.stringify({ shell_v2: true }));
          });
        }
        await page.goto('/me/work');
        await expect(page.getByTestId('shell2')).toHaveCount(shell === 'v2' ? 1 : 0);

        const chips = [
          page.getByRole('combobox', { name: 'Filter by project' }),
          page.getByRole('button', { name: /Filter to 1 blocked task/ }),
          page.getByRole('img', { name: /logged today/ }),
          page.getByRole('img', { name: /^Today is/ }),
        ];
        for (const chip of chips) {
          await expect(chip).toBeVisible();
          await expect
            .poll(async () => {
              const box = await chip.boundingBox();
              return box !== null && box.x >= 0 && box.x + box.width <= width;
            })
            .toBe(true);
        }
        const overflow = await chips[3].evaluate((el) => {
          const main = el.closest('main')!;
          return main.scrollWidth - main.clientWidth;
        });
        expect(overflow).toBeLessThanOrEqual(0);
        // The filter keeps its 44px tap height on a phone.
        expect((await chips[0].boundingBox())!.height).toBeGreaterThanOrEqual(44);
      });
    }
  }
});
