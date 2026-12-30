/**
 * E2E for the shell v2 Program Overview (#4799) behind `?ff=shell_v2`: the program
 * P80 lead, one row per project on a shared axis sorted by slip with the PM's latest
 * status update, the empty program, and the partial rollup that names the project
 * the program P80 leaves out. `/programs/:id/rollup/` is mocked with its full object
 * shape (never the catch-all list mock; see #1190).
 */
import { test, expect, type Page } from './fixtures/coverage';
import { pinShellV1 } from './fixtures/shell-pin';
import { setupCatchAll } from './fixtures/api-mocks';
import { expectNoA11yViolationsBothThemes } from './fixtures/a11y';
import { pinShellV1 } from './fixtures/shell-pin';

const PROGRAM_ID = 'e2e-program-v2-0000-0000-0000-000000004799';
const A = '00000000-0000-0000-0000-0000000000a1';
const B = '00000000-0000-0000-0000-0000000000b2';
const C = '00000000-0000-0000-0000-0000000000c3';

const PROGRAM = {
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

const row = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id,
  name,
  accessible: true,
  schedule_health: 'on_track',
  p50: null,
  p80: null,
  forecast_as_of: null,
  commitment_date: null,
  p80_delta_vs_commitment_days: null,
  p80_delta_vs_commitment_reason: 'no_forecast',
  at_risk_count: 0,
  lead_name: 'Pat Manager',
  latest_update: null,
  ...extra,
});

const ROWS = [
  row(A, 'Data Migration', {
    p50: '2027-02-01',
    p80: '2027-02-20',
    forecast_as_of: '2026-11-20T09:12:00Z',
    commitment_date: '2027-02-10',
    p80_delta_vs_commitment_days: 8,
    at_risk_count: 3,
    p80_delta_vs_commitment_reason: null,
    latest_update: {
      id: '00000000-0000-0000-0000-000000000101',
      seq: 4,
      rag: 'amber',
      computed_health: 'critical',
      first_line: 'Vendor slipped two weeks',
      author_name: 'Pat Manager',
      posted_at: '2026-11-20T09:12:00Z',
    },
  }),
  row(B, 'Portal', {
    p50: '2027-01-10',
    p80: '2027-01-20',
    forecast_as_of: '2026-11-20T09:12:00Z',
    commitment_date: '2027-01-25',
    p80_delta_vs_commitment_days: -3,
    p80_delta_vs_commitment_reason: null,
  }),
  row(C, 'Identity Consolidation', { at_risk_count: null }),
];

function rollup(projects: unknown[], withoutIds: string[], budget?: unknown, cost?: unknown) {
  const forecast = {
    available: true,
    unit: 'date',
    value: projects.length ? '2027-02-20' : null,
    as_of: projects.length ? '2026-11-20T09:12:00Z' : null,
    driver_project_id: projects.length ? A : null,
    projects_without_forecast: withoutIds.length,
    projects_without_forecast_ids: withoutIds,
    ...(projects.length ? {} : { reason: 'no_projects' }),
  };
  return {
    aggregation_policy: 'worst',
    policy_available: true,
    policy_unavailable_reason: null,
    project_count: projects.length,
    program_health: projects.length ? 'at_risk' : 'unknown',
    program_health_reason: projects.length ? null : 'no_projects',
    kpis: {
      p80_completion: forecast,
      ...(budget ? { budget_utilization: budget } : {}),
      ...(cost ? { cost_variance: cost } : {}),
    },
    as_of: '2026-11-20T09:12:00Z',
    definitions: {
      program_health: 'Server program health sentence.',
      p80_completion: 'Server program P80 sentence.',
      cost_variance: 'Server cost variance sentence.',
      budget_utilization: 'Server budget utilization sentence.',
    },
    projects,
    forecast,
    summary: {
      projects_in_scope_count: 3,
      projects_on_track: 1,
      open_risk_count: 4,
      cross_project_link_count: 2,
      slipping_cross_project_link_count: 1,
    },
  };
}

const LOAD = (over: number, reason: string | null, withheld = 1) => ({
  as_of: '2026-11-20T09:12:00Z',
  window: { start: '2026-11-16', end: '2027-01-10' },
  weeks: ['2026-11-16'],
  scope: {
    project_count: 2,
    withheld_project_count: withheld,
    capacity_withheld_project_count: 0,
    program_id: PROGRAM_ID,
  },
  people: [],
  over_allocated_count: over,
  reason,
  definitions: { load_pct: 'Load sentence.', over_allocated_count: 'Over-allocated sentence.' },
});

async function open(page: Page, body: unknown, load: unknown = LOAD(2, null), shellV2 = true) {
  await page.addInitScript(() => {
    localStorage.setItem(
      'trueppm-auth',
      JSON.stringify({
        state: { accessToken: 'e2e-token', refreshToken: 'e2e-refresh', isAuthenticated: true },
        version: 0,
      }),
    );
  });
  const json = (data: unknown) => ({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify(data),
  });
  await setupCatchAll(page);
  await page.route('**/api/v1/auth/me/', (r) =>
    r.fulfill(
      json({
        id: 'user-alice',
        username: 'alice',
        display_name: 'Alice',
        initials: 'AL',
        email: 'alice@example.com',
      }),
    ),
  );
  await page.route('**/api/v1/edition/', (r) => r.fulfill(json({ edition: 'community' })));
  await page.route(`**/api/v1/programs/${PROGRAM_ID}/`, (r) => r.fulfill(json(PROGRAM)));
  await page.route(`**/api/v1/programs/${PROGRAM_ID}/projects/`, (r) => r.fulfill(json([])));
  await page.route('**/api/v1/me/people-load/**', (r) =>
    load === 'fail' ? r.fulfill({ status: 500, body: '{}' }) : r.fulfill(json(load)),
  );
  await page.route(`**/api/v1/programs/${PROGRAM_ID}/rollup/`, (r) => r.fulfill(json(body)));
  await page.goto(`/programs/${PROGRAM_ID}${shellV2 ? '?ff=shell_v2' : ''}`);
  if (shellV2) {
    await expect(page.getByTestId('program-overview2')).toBeVisible({ timeout: 10_000 });
  }
}

test.describe('shell v2 program overview', () => {
  test('golden path: P80 lead, rows on one axis sorted by slip, PM narrative', async ({
    page,
  }, testInfo) => {
    await open(page, rollup(ROWS, []));
    await expect(page.getByTestId('program-overview2-p80')).toContainText('2027');
    await expect(page.getByTestId('program-overview2-lead')).toContainText('Set by Data Migration');
    const rows = page.getByTestId('program-row');
    await expect(rows).toHaveCount(3);
    await expect(rows.nth(0)).toContainText('Data Migration');
    await expect(rows.nth(0)).toContainText('At risk');
    await expect(rows.nth(0)).toContainText('Vendor slipped two weeks');
    await expect(rows.nth(0)).toContainText('+8d past commitment');
    await expect(rows.nth(0).getByTestId('program-row-at-risk')).toHaveText('3 at risk');
    // Zero hides the chip (same rule as the program Projects list); null is "not
    // available", never a stated zero.
    await expect(rows.nth(1).getByTestId('program-row-at-risk')).toHaveCount(0);
    await expect(rows.nth(1)).not.toContainText('at risk');
    await expect(rows.nth(2).getByTestId('program-row-at-risk')).toHaveCount(0);
    await expect(
      rows.nth(2).getByRole('img', { name: 'At-risk count not available' }),
    ).toBeVisible();
    await expect(rows.nth(1)).toContainText('3d ahead of commitment');
    await expect(rows.nth(2)).toContainText('No status update posted yet.');
    await expect(page.getByTestId('program-row-band')).toHaveCount(2);
    await expect(page.getByTestId('program-overview2-partial')).toHaveCount(0);
    await expect(page.getByTestId('program-overview2-stale-forecasts')).toHaveCount(0);
    await expect(page.getByText(/Enterprise/)).toHaveCount(0);
    await expectNoA11yViolationsBothThemes(page, testInfo);
  });

  test('restricted cost says why and who can grant access', async ({ page }) => {
    // The server's restricted entry carries only `available` and `reason`.
    const restricted = { available: false, reason: 'cost_restricted' };
    await open(page, rollup(ROWS, [], restricted, restricted));
    const note = page.getByTestId('program-cost-access');
    await expect(note).toContainText('ask the Project Admin of each project');
    await expect(page.getByTestId('program-overview2-cost')).toHaveCount(0);
  });

  test('cost variance and budget utilization, priced at current rates (#5595)', async ({
    page,
  }, testInfo) => {
    await open(
      page,
      rollup(
        ROWS,
        [],
        { available: true, value: 0.42, unit: 'ratio' },
        { available: true, value: '-1200.00', unit: 'USD' },
      ),
    );
    const cost = page.getByTestId('program-overview2-cost');
    await expect(cost).toContainText('-$1,200');
    await expect(cost).toContainText('over budget');
    await expect(cost).toContainText('42%');
    await expect(cost).toContainText('Priced at current rates, including past hours.');
    await expect(cost).toContainText('as of');
    await cost.getByRole('button', { name: 'Cost variance' }).focus();
    await expect(page.getByText('Server cost variance sentence.').first()).toBeVisible();
    await expectNoA11yViolationsBothThemes(page, testInfo);
  });

  test('supporting tiles are the server counts; over-allocated is the scoped people-load figure', async ({
    page,
  }) => {
    const noBudget = {
      available: false,
      reason: 'no_budget',
      projects_without_budget: 1,
      projects_without_budget_ids: [C],
    };
    await open(page, rollup(ROWS, [], noBudget, noBudget));
    const tiles = page.getByTestId('program-overview2-tile');
    await expect(tiles).toHaveCount(4);
    await expect(tiles.nth(0)).toContainText('1 of 3');
    await expect(tiles.nth(1)).toContainText('2');
    await expect(tiles.nth(2)).toContainText('4');
    await expect(tiles.nth(3)).toContainText('Over-allocated');
    await expect(tiles.filter({ hasText: 'waits on a slipping task' })).toHaveCount(1);
    await expect(tiles.nth(3)).toContainText('1 project withheld');
    const lines = page.getByTestId('not-computable');
    await expect(lines).toHaveCount(2);
    await expect(lines.nth(0)).toContainText(
      'Cost variance can’t be computed: Identity Consolidation has no budget baseline.',
    );
    await expect(lines.nth(1)).toContainText(
      'Budget utilization can’t be computed: Identity Consolidation has no budget baseline.',
    );
  });

  test('no project in scope: not-computable line, never 0 of 0', async ({ page }, testInfo) => {
    const body = rollup(
      ROWS.map((r) => ({ ...r, accessible: false })),
      [],
    );
    body.summary.projects_in_scope_count = 0;
    body.summary.projects_on_track = 0;
    await open(page, body);
    await expect(page.getByTestId('not-computable').first()).toContainText(
      'not a member of any project in this program',
    );
    await expect(
      page.getByTestId('program-overview2-tile').filter({ hasText: 'Open risks' }),
    ).toHaveCount(0);
    await expect(page.getByText('0 of 0')).toHaveCount(0);
    await expectNoA11yViolationsBothThemes(page, testInfo);
  });

  test('partial scope: the count tiles say how many projects they leave out', async ({ page }) => {
    const body = rollup(
      ROWS.map((r, i) => ({ ...r, accessible: i === 0 })),
      [],
    );
    body.summary.projects_in_scope_count = 1;
    await open(page, body);
    await expect(page.getByTestId('program-overview2-tile').nth(2)).toContainText(
      '2 projects not counted',
    );
  });

  test('no budget line when the budget KPI is not configured', async ({ page }) => {
    await open(page, rollup(ROWS, []));
    await expect(page.getByTestId('program-overview2-tile')).toHaveCount(4);
    await expect(page.getByTestId('not-computable')).toHaveCount(0);
    await expect(page.getByTestId('program-overview2-cost')).toHaveCount(0);
  });

  test('over-allocated says why not when the caller schedules no project, or the read fails', async ({
    page,
  }) => {
    await open(page, rollup(ROWS, []), LOAD(0, 'no_projects', 0));
    await expect(page.getByTestId('program-overview2-tile')).toHaveCount(3);
    await expect(page.getByTestId('not-computable')).toContainText(
      'Over-allocated can’t be computed: you do not hold a Scheduler role',
    );
  });

  test('a failed people-load read leaves a not-computable line, never a zero', async ({ page }) => {
    await open(page, rollup(ROWS, []), 'fail');
    await expect(page.getByTestId('not-computable')).toContainText('the load figure did not load');
    await expect(page.getByTestId('program-overview2-tile')).toHaveCount(3);
  });

  test('states the schedule and risk KPIs, lowest health and next milestone', async ({
    page,
  }) => {
    const body = rollup(ROWS, []);
    Object.assign(body.kpis, {
      at_risk_tasks: { available: true, value: 7 },
      schedule_variance: { available: true, value: 4 },
      milestone_health: { available: true, value: 'unknown', reason: 'no_milestones' },
    });
    Object.assign(body, {
      critical_project: { id: ROWS[0].id, name: 'Data Migration', health: 'at_risk' },
      next_milestone: {
        name: 'Cutover rehearsal',
        date: '2027-02-12',
        project_id: ROWS[0].id,
        project_name: 'Data Migration',
      },
    });
    await open(page, body);
    const kpis = page.getByTestId('program-overview2-kpis');
    await expect(kpis).toContainText('7');
    await expect(kpis).toContainText('+4d');
    // No milestones is a stated gap, never a zero tile.
    await expect(kpis.getByTestId('not-computable')).toContainText(
      'Milestone health can’t be computed: no milestones yet.',
    );
    const pointers = page.getByTestId('program-overview2-pointers');
    await expect(pointers).toContainText('Data Migration');
    await expect(pointers).toContainText('Cutover rehearsal');
  });

  test('empty program: one add action, no upsell', async ({ page }) => {
    await open(page, rollup([], []));
    await expect(page.getByTestId('program-overview2-empty')).toContainText(
      'No projects in this program',
    );
    await expect(page.getByRole('link', { name: 'Add a project' })).toBeVisible();
    await expect(page.getByText(/Enterprise/)).toHaveCount(0);
  });

  test('partial rollup names the project the program P80 excludes', async ({ page }) => {
    await open(page, rollup(ROWS, [C]));
    await expect(page.getByTestId('program-overview2-partial')).toHaveText(
      /1 of 3 projects didn’t report \(Identity Consolidation\); the program P80 excludes it until it reports\./,
    );
  });

  test('names the out-of-date forecast the program P80 still counts (#2408)', async ({
    page,
  }, testInfo) => {
    const body = rollup(ROWS, []);
    Object.assign(body.forecast, {
      projects_with_stale_forecast: 1,
      projects_with_stale_forecast_ids: [A],
    });
    await open(page, body);
    await expect(page.getByTestId('program-overview2-p80')).toContainText('2027');
    await expect(page.getByTestId('program-overview2-stale-forecasts')).toHaveText(
      /1 forecast is out of date \(Data Migration\); the program P80 still counts it until it is rerun\./,
    );
    await expectNoA11yViolationsBothThemes(page, testInfo);
  });

  test('shows the program P50 and P95 beside the P80, naming a gap (#2408)', async ({
    page,
  }, testInfo) => {
    const body = rollup(ROWS, [C]);
    const pct = (value: string | null, driver: string | null, without: string[]) => ({
      value,
      driver_project_id: driver,
      projects_without: without.length,
      projects_without_ids: without,
    });
    Object.assign(body.forecast, {
      percentiles: {
        p50: pct('2027-01-30', A, [C]),
        p80: pct('2027-02-20', A, [C]),
        p95: pct('2027-04-02', A, [B, C]),
      },
    });
    Object.assign(body.definitions, {
      p50_completion: 'Server program P50 sentence.',
      p95_completion: 'Server program P95 sentence.',
    });
    await open(page, body);
    const range = page.getByTestId('program-overview2-range');
    await expect(range).toContainText('P50');
    await expect(range).toContainText('P95');
    await expect(page.getByTestId('program-overview2-range-gap')).toHaveText(
      /The P95 leaves out Portal: its forecast has no P95\./,
    );
    await expectNoA11yViolationsBothThemes(page, testInfo);
  });
});

test.describe('program-wide open risks KPI (#4246)', () => {
  const withOpenRisks = (value: number, unowned: number, overdue: number) => {
    const body = rollup(ROWS, []);
    return {
      ...body,
      kpis: {
        ...body.kpis,
        open_risks: { available: true, value, unowned_count: unowned, overdue_count: overdue },
      },
    };
  };
  const tile = (page: Page) =>
    page.getByTestId('program-overview2-tile').filter({ hasText: 'Open risks' });

  test('shell v2: one tile with the whole-program aggregate, not the members-only count', async ({
    page,
  }) => {
    await open(page, withOpenRisks(12, 3, 2));
    await expect(tile(page)).toHaveCount(1);
    await expect(tile(page)).toContainText('12');
    await expect(tile(page)).toContainText('3 unowned · 2 overdue; all projects');
  });

  test('shell v2: empty registers read as zero', async ({ page }) => {
    await open(page, withOpenRisks(0, 0, 0));
    await expect(tile(page)).toContainText('no open or mitigating risks; all projects');
  });

  test('v1 overview renders the same aggregate as a KPI card', async ({ page }) => {
    // The v2 tile is covered by the two tests above.
    await pinShellV1(page);
    await open(page, withOpenRisks(12, 3, 2), LOAD(2, null), false);
    const cards = page.getByRole('region', { name: 'Program KPIs' });
    await expect(cards).toContainText('Open risks');
    await expect(cards).toContainText('3 unowned · 2 overdue');
  });
});
