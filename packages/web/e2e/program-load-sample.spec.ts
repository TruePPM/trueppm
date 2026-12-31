import { test, expect, type Page } from './fixtures/coverage';
import { openWork } from './fixtures/shell2';
import { setupCatchAll } from './fixtures/api-mocks';

/**
 * "Load demo data" E2E (#375).
 *
 * From the empty Programs index, one click loads the bundled sample program and
 * drops the user onto it.
 */

const ME_ID = 'user-alice';
const PROGRAM_ID = 'e2e-sample-00000000-0000-0000-0000-000000000375';

const FIXTURE_ME = {
  id: ME_ID,
  username: 'alice',
  display_name: 'Alice',
  initials: 'AL',
  email: 'alice@example.com',
  max_project_role: 400,
  workspace_role: null,
  can_access_admin_settings: false,
};

const FIXTURE_PROGRAM = {
  id: PROGRAM_ID,
  server_version: 1,
  name: 'Atlas Platform Launch',
  description: '',
  code: 'atlas-platform-launch',
  methodology: 'HYBRID',
  health: 'AUTO',
  visibility: 'WORKSPACE',
  color: '#2E5AAC',
  lead: null,
  created_by: ME_ID,
  created_at: '2026-06-06T00:00:00Z',
  updated_at: '2026-06-06T00:00:00Z',
  my_role: 400,
  my_role_label: 'Program Admin',
  project_count: 3,
  member_count: 15,
  is_sample: true,
  is_closed: false,
  // Seven weeks of drift — the state the 2026-09-06 UX audit observed (#3481).
  // The banner therefore renders its stale copy and offers the shift.
  sample_anchor_date: '2026-07-30',
  sample_days_stale: 47,
};

// load-sample now returns a {program, landing_project_id, sample_key} envelope
// (#1054). From the Programs index the PM stays on the program overview, so
// landing_project_id is null here; sample_key drives the "Start exploring"
// callout on the landing page.
const FIXTURE_LOAD_RESULT = {
  program: FIXTURE_PROGRAM,
  landing_project_id: null,
  sample_key: 'atlas-platform-launch',
};

const pj = (o: unknown) => JSON.stringify(o);

async function setup(page: Page, overrides: Record<string, unknown> = {}) {
  await page.addInitScript(() => {
    localStorage.setItem(
      'trueppm-auth',
      JSON.stringify({
        state: { accessToken: 'e2e-token', refreshToken: 'e2e-refresh', isAuthenticated: true },
        version: 0,
      }),
    );
  });
  // Catch-all fallback so no shell endpoint (notifications, active sprints,
  // presence, …) falls through to the preview proxy, where it fails; the 404
  // also never raises the session-expired modal that blocks every click.
  // Registered first, so Playwright (last-registered-wins) lets the specific routes below win.
  // Shared 404 catch-all (issue 1513): unmocked endpoints 404 loudly instead of
  // being masked by a permissive 200-list body (the #1190 flake class).
  await setupCatchAll(page);
  await page.route('**/api/v1/auth/me/', (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: pj(FIXTURE_ME) }),
  );
  await page.route('**/api/v1/edition/', (r) =>
    r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: pj({ edition: 'community' }),
    }),
  );
  await page.route('**/api/v1/programs/', (r) =>
    r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: pj({ results: [], count: 0, next: null, previous: null }),
    }),
  );
  await page.route('**/api/v1/projects/**', (r) =>
    r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: pj({ results: [], count: 0, next: null, previous: null }),
    }),
  );
  await page.route('**/api/v1/programs/samples/', (r) =>
    r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: pj([
        {
          key: 'atlas-platform-launch',
          title: 'Atlas Platform Launch',
          description: 'Hybrid-large.',
        },
        { key: 'aurora-mobile-app', title: 'Aurora Mobile App', description: 'Agile-only.' },
      ]),
    }),
  );
  // STATEFUL: the shift flips the program's drift to 0, and the banner refetches
  // on the mutation's invalidate. A stateless mock would keep replying "47 days
  // stale" and the post-shift assertions would race the refetch — passing or
  // failing depending on which resolved first.
  let shifted = false;
  await page.route(`**/api/v1/programs/${PROGRAM_ID}/**`, (r) =>
    r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: pj(
        shifted
          ? { ...FIXTURE_PROGRAM, sample_days_stale: 0, sample_anchor_date: '2026-09-17' }
          : { ...FIXTURE_PROGRAM, ...overrides },
      ),
    }),
  );
  // Registered after the program wildcard so it wins for the members list.
  await page.route(`**/api/v1/programs/${PROGRAM_ID}/members/`, (r) =>
    r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: pj([
        {
          id: 'm-1',
          server_version: 1,
          program: PROGRAM_ID,
          user: 7,
          user_detail: { id: 7, username: 'olivia.owner', email: 'olivia@example.com' },
          role: 400,
          role_label: 'Owner',
          joined_at: '2026-01-01T00:00:00Z',
          role_changed_at: null,
          reinstated_at: null,
        },
      ]),
    }),
  );
  // Registered after the catch-all so it wins for this specific path.
  await page.route(`**/api/v1/programs/${PROGRAM_ID}/shift-sample-dates/`, (r) => {
    shifted = true;
    return r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: pj({
        shifted: true,
        days: 49,
        anchor_date: '2026-09-17',
        rows_shifted: 1284,
        projects: 3,
      }),
    });
  });
  // The program overview also fetches the rollup; the catch-all above would
  // otherwise return the program shape, and `Object.entries(rollup.kpis)`
  // throws on the missing `kpis`, crashing the page before the banner renders.
  // Registered last so it wins over the catch-all for this specific path.
  await page.route(`**/api/v1/programs/${PROGRAM_ID}/rollup/`, (r) =>
    r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: pj({
        aggregation_policy: 'average',
        policy_available: true,
        project_count: 3,
        program_health: 'on_track',
        kpis: {},
      }),
    }),
  );
}

test.describe('Load demo data', () => {
  test('picks a sample and lands on the loaded program', async ({ page }) => {
    await setup(page);
    await page.route('**/api/v1/programs/load-sample/', (r) =>
      r.fulfill({ status: 201, contentType: 'application/json', body: pj(FIXTURE_LOAD_RESULT) }),
    );
    await page.goto('/programs');

    // The empty state shows the loader both in the header and the hero; the
    // header button comes first in DOM order. With more than one bundled sample,
    // the button opens a picker.
    await page.getByRole('button', { name: /Load demo data/i }).first().click();
    await page.getByRole('menuitem', { name: /Atlas Platform Launch/i }).click();

    await expect(page).toHaveURL(new RegExp(`/programs/${PROGRAM_ID}/overview`));

    // The post-load "Start exploring" guidance renders on the landing page,
    // keyed to the loaded sample (#1054).
    await expect(
      page.getByRole('region', { name: 'Start exploring this demo' }),
    ).toContainText('Start exploring — Atlas Platform Launch');
  });

  test('a 429 from load-sample names the Retry-After wait and holds the trigger (#2432)', async ({
    page,
  }) => {
    await setup(page);
    await page.route('**/api/v1/programs/load-sample/', (r) =>
      r.fulfill({
        status: 429,
        contentType: 'application/json',
        headers: { 'Retry-After': '27' },
        body: pj({ detail: 'Request was throttled. Expected available in 27 seconds.' }),
      }),
    );
    await page.goto('/programs');

    const trigger = page.getByRole('button', { name: /Load demo data/i }).first();
    await trigger.click();
    await page.getByRole('menuitem', { name: /Atlas Platform Launch/i }).click();

    await expect(page.getByRole('alert').filter({ hasText: 'Try again in 27 seconds' })).toBeVisible();
    await expect(page.getByText('Could not load the demo')).toHaveCount(0);
    await expect(trigger).toBeDisabled();
  });

  test('the sample projects appear on the Work page without a manual refresh', async ({ page }) => {
    await setup(page);

    // Stateful projects endpoint: empty until the sample is loaded, then it
    // returns the sample's projects. This models the real backend, where
    // load-sample creates a program *and* its projects in one transaction.
    // The project is registered with `program: null`, so it is a top-level row on Work.
    let sampleLoaded = false;
    const SAMPLE_PROJECT = {
      id: 'e2e-sample-proj-00000000-0000-0000-0000-000000000001',
      name: 'Atlas Core Platform',
      description: '',
      start_date: '2026-06-06',
      calendar: 'cal-1',
      methodology: 'HYBRID',
      program: null,
    };
    await page.route('**/api/v1/projects/**', (r) =>
      r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: pj({
          results: sampleLoaded ? [SAMPLE_PROJECT] : [],
          count: sampleLoaded ? 1 : 0,
          next: null,
          previous: null,
        }),
      }),
    );
    // The glob above also matches the Work page's health read, which is a bare array.
    await page.route('**/api/v1/projects/health-summary/', (r) =>
      r.fulfill({ status: 200, contentType: 'application/json', body: '[]' }),
    );
    await page.route('**/api/v1/programs/load-sample/', async (r) => {
      sampleLoaded = true;
      await r.fulfill({ status: 201, contentType: 'application/json', body: pj(FIXTURE_LOAD_RESULT) });
    });

    // The empty project list is cached before the sample exists.
    const emptyList = page.waitForResponse((res) => res.url().includes('/api/v1/projects/'));
    await page.goto('/programs');
    await emptyList;

    const refetch = page.waitForResponse(
      (res) =>
        res.url().includes('/api/v1/projects/') &&
        res.request().method() === 'GET' &&
        sampleLoaded,
    );
    await page.getByRole('button', { name: /Load demo data/i }).first().click();
    await page.getByRole('menuitem', { name: /Atlas Platform Launch/i }).click();
    await expect(page).toHaveURL(new RegExp(`/programs/${PROGRAM_ID}/overview`));

    // The route boundary rewrites the UUID to the program's key; that replace would cancel a
    // rail click made before it.
    await expect(page).toHaveURL(/\/programs\/atlas-platform-launch\/overview/);
    // No page.reload() here is the whole point of the test: Work is reached in the app.
    await openWork(page);
    await refetch;
    await expect(page.getByRole('treeitem', { name: /Atlas Core Platform/ })).toBeVisible();
  });

  test('remove-sample confirm warns that user changes are also deleted (#1053)', async ({
    page,
  }) => {
    await setup(page);
    await page.goto(`/programs/${PROGRAM_ID}/overview`);

    // The sample banner is owner-visible (my_role 400); revealing its confirm
    // step must spell out that the teardown also removes the evaluator's edits.
    await page.getByRole('button', { name: /Remove sample data/i }).click();
    // Scoped to the teardown confirm: the shift confirm (closed here) carries the
    // same "including any changes you made" clause deliberately, so an unscoped
    // getByText would become a strict-mode collision the moment both are open.
    const confirm = page.getByText(/removes the entire demo program/i);
    await expect(confirm).toContainText(/including any changes you made/i);
    await expect(page.getByText(/your own projects are not affected/i)).toBeVisible();
  });

  test('a stale demo stops promising the history renders, and offers the shift (#3481)', async ({
    page,
  }) => {
    await setup(page);
    await page.goto(`/programs/${PROGRAM_ID}/overview`);

    // The defect: at seven weeks "renders out of the box" is simply false, so the
    // sentence must be REPLACED rather than left standing beside a warning.
    await expect(page.getByText(/47 days ago/i)).toBeVisible();
    await expect(page.getByText(/render out of the box/i)).toHaveCount(0);

    await page.getByRole('button', { name: /Shift dates to today/i }).click();
    await expect(page.getByText(/moves every date in the demo forward 47 days/i)).toBeVisible();
    await expect(page.getByText(/nothing is deleted/i)).toBeVisible();

    await page.getByRole('button', { name: /^Shift dates$/ }).click();

    // The derivation, in the banner: how far, how much, and what happens next.
    await expect(page.getByText(/Dates updated\./i)).toBeVisible();
    await expect(page.getByText(/1,284 records across 3 projects/i)).toBeVisible();
    // The stateful mock now reports zero drift, so the promise sentence returns
    // and the control retires itself.
    await expect(page.getByText(/includes 60 days of history/i)).toBeVisible();
    await expect(page.getByRole('button', { name: /Shift dates to today/i })).toHaveCount(0);
  });

  test('a legacy sample (no anchor) warns a non-owner and names the owner (#3875)', async ({
    page,
  }) => {
    await setup(page, { my_role: 200, my_role_label: 'Member', sample_days_stale: null });
    await page.goto(`/programs/${PROGRAM_ID}/overview`);

    await expect(page.getByText(/dates may be out of date/i)).toBeVisible();
    await expect(page.getByText(/render out of the box/i)).toHaveCount(0);
    await expect(page.getByText(/ask a program owner/i)).toBeVisible();
    await expect(page.getByText('olivia.owner')).toBeVisible();
    await expect(page.getByRole('button', { name: /Shift dates to today/i })).toHaveCount(0);
  });
});
