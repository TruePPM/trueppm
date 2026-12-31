import { test, expect } from './fixtures/coverage';
import { pinShellV1 } from './fixtures/shell-pin';
import { setupCatchAll } from './fixtures/api-mocks';

/**
 * #4506 — Program Overview with no KPIs enabled states the facts the server computes
 * whatever the KPI config (lowest-health project and next milestone, #4855), then a
 * neutral message and one configure link, and carries no Enterprise upsell. Every
 * endpoint the page reads is mocked with its real shape.
 */

const PROGRAM_ID = 'e2e-program-00000000-0000-0000-0000-000000004506';

const FIXTURE_PROGRAM = {
  id: PROGRAM_ID,
  server_version: 1,
  name: 'Atlas Launch',
  description: '',
  code: 'ATL',
  methodology: 'HYBRID',
  health: 'AUTO',
  visibility: 'WORKSPACE',
  created_by: 'user-alice',
  created_at: '2026-05-18T00:00:00Z',
  updated_at: '2026-05-18T00:00:00Z',
  my_role: 400,
  my_role_label: 'Program Admin',
  project_count: 3,
  member_count: 3,
};

const FACTS = {
  critical_project: {
    id: 'e2e-project-00000000-0000-0000-0000-000000000002',
    name: 'Atlas Ground Segment',
    health: 'critical',
  },
  next_milestone: {
    id: 'e2e-task-0000000-0000-0000-0000-000000000009',
    name: 'Design freeze',
    date: '2027-01-15',
    project_id: 'e2e-project-00000000-0000-0000-0000-000000000001',
    project_name: 'Atlas Flight Software',
  },
};

async function setup(
  page: import('@playwright/test').Page,
  kpis: Record<string, unknown>,
  facts: Record<string, unknown> = FACTS,
) {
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
  await setupCatchAll(page);
  await page.route('**/api/v1/auth/me/', (r) =>
    r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: pj({
        id: 'user-alice',
        username: 'alice',
        display_name: 'Alice',
        initials: 'AL',
        email: 'alice@example.com',
      }),
    }),
  );
  await page.route('**/api/v1/edition/', (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: pj({ edition: 'community' }) }),
  );
  await page.route(`**/api/v1/programs/${PROGRAM_ID}/`, (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: pj(FIXTURE_PROGRAM) }),
  );
  await page.route(`**/api/v1/programs/${PROGRAM_ID}/projects/`, (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: pj([]) }),
  );
  await page.route(`**/api/v1/programs/${PROGRAM_ID}/rollup/`, (r) =>
    r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: pj({
        aggregation_policy: 'worst',
        policy_available: true,
        project_count: 3,
        program_health: 'at_risk',
        kpis,
        ...facts,
      }),
    }),
  );
  await page.goto(`/programs/${PROGRAM_ID}`);
}

test.describe('Program Overview rollup empty state (#4506)', () => {
  test('no KPIs enabled: one configure link, no Enterprise pitch', async ({ page }) => {
    // Only the previous layout has the Configure rollup link and the no-KPIs message (#5638).
    await pinShellV1(page);
    await setup(page, {});
    await expect(
      page.getByRole('status').getByText('No KPIs are enabled for this rollup.'),
    ).toBeVisible();
    await expect(page.getByRole('link', { name: 'Configure rollup' })).toHaveCount(1);
    await expect(page.getByText(/Enterprise/)).toHaveCount(0);
  });

  test('no KPIs enabled: states the lowest-health project and next milestone (#4855)', async ({
    page,
  }) => {
    await setup(page, {});
    const facts = page.getByTestId('program-overview2-pointers');
    await expect(facts).toContainText('Lowest health');
    await expect(facts.getByRole('link', { name: 'Atlas Ground Segment' })).toHaveAttribute(
      'href',
      '/projects/e2e-project-00000000-0000-0000-0000-000000000002/overview',
    );
    await expect(facts.getByText('Design freeze')).toBeVisible();
    await expect(facts.getByRole('link', { name: 'Atlas Flight Software' })).toBeVisible();
    // Shell v2 has no Configure rollup link yet (#5638); the pinned test above holds it.
  });

  test('no KPIs enabled, nothing to name: says so instead of inventing a fact (#4855)', async ({
    page,
  }) => {
    await setup(page, {}, { critical_project: null, next_milestone: null });
    const facts = page.getByTestId('program-overview2-pointers');
    await expect(facts.getByText('No health band yet on your projects')).toBeVisible();
    await expect(facts.getByText('None due on your projects')).toBeVisible();
  });

  test('KPIs enabled: renders the KPI strip and no Enterprise pitch', async ({ page }) => {
    // Only the previous layout has the Configure rollup link (#5638).
    await pinShellV1(page);
    await setup(page, { critical_tasks: { available: true, value: 4 } });
    await expect(page.getByRole('region', { name: 'Program KPIs' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Configure rollup' })).toBeVisible();
    await expect(page.getByText(/Enterprise/)).toHaveCount(0);
  });

  test('P80 completion renders as a date that says what it excludes (#4779)', async ({ page }) => {
    // The v1 KPI card. v2 states the program P80 and what it leaves out in its lead card:
    // program-overview-v2.spec.ts ("partial rollup names the project the program P80 excludes").
    await pinShellV1(page);
    await setup(page, {
      p80_completion: {
        available: true,
        unit: 'date',
        value: '2027-05-01',
        as_of: '2026-11-04T09:12:00Z',
        driver_project_id: 'e2e-project-1',
        projects_without_forecast: 1,
      },
      schedule_health: { available: true, value: 'unknown', reason: 'no_planned_work' },
    });
    const kpis = page.getByRole('region', { name: 'Program KPIs' });
    await expect(
      kpis.getByText(
        'excludes 1 project without a forecast · latest project P80, not a joint forecast',
      ),
    ).toBeVisible();
    await expect(kpis.getByText('2027-05-01')).toHaveCount(0);
    await expect(kpis.getByText('No work planned yet')).toBeVisible();
  });
});
