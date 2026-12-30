/**
 * E2E for the shell v2 Project Overview (#4798) behind `?ff=shell_v2`: one lead
 * figure, supporting tiles, the inline cost-variance line, and the empty and error
 * states of the forecast. Both endpoints are mocked in their real shapes.
 *
 * Screenshot baselines (#5148) are Linux/Chromium; they are skipped on other
 * platforms because font rasterization differs by OS. Regenerate inside the CI
 * Playwright image (`PLAYWRIGHT_BASE_TAG` in `.gitlab-ci.yml`) with
 * `--update-snapshots`, never on the host OS.
 */
import { test, expect, type Page } from './fixtures/coverage';
import { setupAuth, setupApiMocks, setupCatchAll } from './fixtures';
import { expectNoA11yViolationsBothThemes } from './fixtures/a11y';
import { DEFAULT_USER } from './fixtures/api-mocks';

const PID = 'e2e-overview-v2-00000000-0000-0000-0000-000000000098';

const OVERVIEW = {
  schedule_health: 'on_track',
  spi: 0.97,
  tasks_late_count: 1,
  critical_task_count: 3,
  total_tasks: 20,
  complete_tasks: 8,
  next_milestone: {
    id: 'm1',
    name: 'Beta release',
    date: '2026-12-01',
    percent_complete: 40,
    baseline_date: '2026-11-27',
    total_float: 0,
  },
  team_utilization_pct: 70,
  team_utilization_reason: null,
  owner_name: 'Pat',
  start_date: '2026-01-01',
  open_risk_count: 5,
  high_risk_count: 2,
  over_allocated_count: 2,
  over_allocated_reason: null,
  over_allocated_window: { start: '2026-11-16', end: '2027-01-10' },
  changes_since: '2026-11-16T00:00:00Z',
  as_of: '2026-11-20T09:12:00Z',
  definitions: {
    schedule_health: 'Server schedule sentence.',
    open_risk_count: 'Server open risks sentence.',
    team_utilization_pct: 'Server utilization sentence.',
    over_allocated_count: 'Server over-allocation sentence.',
    changes_since: 'Server changes sentence.',
  },
};

const CHANGELOG = {
  results: [
    {
      id: 'c1',
      object_type: 'task',
      object_kind: 'milestone',
      object_kind_label: 'Milestone',
      object_id: 'm1',
      object_label: 'Beta release',
      change_type: 'updated',
      history_date: '2026-11-18T10:00:00Z',
      user: null,
      changes: [],
    },
  ],
  next_cursor: null,
};

const node = (
  task_id: string,
  name: string,
  direction: 'self' | 'upstream' | 'downstream',
  hops: number,
  is_project_finish = false,
) => ({
  task_id,
  name,
  status: 'not_started',
  direction,
  hops,
  early_start: '2026-11-20',
  early_finish: '2026-11-30',
  total_float: { value: 0, unit: 'working_days' },
  band: 'critical',
  is_critical: true,
  is_project_finish,
  sprint: null,
});

const CHAIN = {
  schema_version: 1,
  project_id: PID,
  task_id: 't9',
  computable: true,
  reason: null,
  project_finish: '2026-12-07',
  depth: 25,
  node_cap: 200,
  truncated: false,
  truncated_reason: null,
  total_links: 2,
  omitted_non_driving_count: 0,
  near_critical_threshold: { value: 5, unit: 'working_days' },
  calendar_id: null,
  nodes: [
    node('fin', 'Handover', 'downstream', 1, true),
    node('t9', 'Pour foundation', 'self', 0),
    node('up', 'Permits', 'upstream', 1),
  ],
  edges: [],
  _provenance: {
    schema_version: 1,
    engine_version: '1.0.0',
    api_version: '1',
    input_hash: 'abc',
    computed_at: '2026-11-20T09:12:00Z',
  },
};

const BASELINE_ID = 'e2e-baseline-00000000-0000-0000-0000-000000005103';

const NO_FIGURE = { available: false, reason: 'missing_rates' };
const NO_RUN = { ...NO_FIGURE, as_of: null, n_simulations: null, stale: false };

/** 9 of 12 people have no rate, so the server computes no figure. */
const COST = {
  project_id: PID,
  currency: 'USD',
  as_of: '2026-11-20T09:12:00Z',
  budget: '394000.00',
  actual: '20100.00',
  actual_cost: '27400.00',
  expenses_to_date: '7300.00',
  cost_computable: false,
  missing_rate_count: 9,
  cost_people_count: 12,
  logged_hours: '1240.00',
  priced_hours: '310.00',
  unpriced_hours: '930.00',
  cost_variance: NO_FIGURE,
  p50_cost: NO_RUN,
  p80_cost: NO_RUN,
  p80_cost_vs_budget: NO_FIGURE,
  by_role: [
    {
      job_role: 'Engineer',
      people_count: 12,
      hours: '1240.00',
      unpriced_hours: '930.00',
      cost: '20100.00',
    },
  ],
  definitions: { cost_variance: 'Server cost variance sentence.' },
};

const RUN = { available: true, as_of: '2026-11-20T09:12:00Z', n_simulations: 5000, stale: true };

/** Everyone rated. The amounts do not add up on purpose: a client sum would show. */
const PRICED = {
  ...COST,
  cost_computable: true,
  missing_rate_count: 0,
  priced_hours: '1240.00',
  unpriced_hours: '0.00',
  actual: '96100.50',
  actual_cost: '121000.75',
  cost_variance: { available: true, value: '-1500.00' },
  p50_cost: { ...RUN, value: '388000.00' },
  p80_cost: { ...RUN, value: '412000.00' },
  p80_cost_vs_budget: { available: true, value: '18250.00' },
  by_role: [
    {
      job_role: 'Engineer',
      people_count: 7,
      hours: '900.50',
      unpriced_hours: '0.00',
      cost: '81000.00',
    },
    { job_role: '', people_count: 5, hours: '339.50', unpriced_hours: '0.00', cost: '15100.50' },
  ],
  definitions: {
    cost_variance: 'Server cost variance sentence.',
    p80_cost: 'Server P80 cost sentence.',
  },
};

const VARIANCE = {
  count: 0,
  next: null,
  previous: null,
  results: [],
  baseline_id: BASELINE_ID,
  baseline_name: 'Approved plan',
  has_cpm_dates: true,
  min_days: 1,
  added: 0,
  removed: 0,
  as_of: '2026-11-20T09:12:00Z',
  summary: {
    tasks_moved: 4,
    tasks_finishing_later: 3,
    tasks_finishing_earlier: 1,
    finish_slip_working_days_total: 9,
    top_slip: null,
    project_finish: {
      baseline_finish: '2026-11-23',
      current_finish: '2026-11-30',
      delta_working_days: 5,
    },
  },
};

const MC = {
  project_id: PID,
  n_simulations: 5000,
  runs: 5000,
  p50: '2026-12-01',
  p80: '2026-12-07',
  p95: '2026-12-15',
  histogram_buckets: [],
  last_run_at: '2026-11-20T09:12:00Z',
  cpm_finish: '2026-11-28',
  commitment_date: '2026-12-05',
  p80_delta_vs_commitment_days: 2,
  confidence_curve: [
    { date: '2026-11-28', pct: 10 },
    { date: '2026-12-01', pct: 50 },
    { date: '2026-12-07', pct: 80 },
    { date: '2026-12-15', pct: 95 },
  ],
  definitions: { p80: 'Server P80 sentence.' },
};

type Forecast = 'ready' | 'none' | 'error' | 'stale';

async function open(
  page: Page,
  forecast: Forecast,
  {
    baseline = true,
    cost = COST,
    role = 300,
    blocked = 0,
    draft = false,
  }: {
    baseline?: boolean;
    cost?: object;
    role?: number;
    blocked?: number;
    draft?: boolean;
  } = {},
) {
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, {
    tasks: [{ id: 't9', project: PID, name: 'Pour foundation' }],
    // A workspace admin: only someone who can set rates gets the "Set rates in People" link.
    user: { ...DEFAULT_USER, workspace_role: 300 },
  });
  const json = (body: unknown, status = 200) => ({
    status,
    contentType: 'application/json',
    body: JSON.stringify(body),
  });
  await page.route('**/api/v1/programs/', (r) =>
    r.fulfill(json({ count: 0, next: null, previous: null, results: [] })),
  );
  let lifecycle = draft ? 'draft' : 'active';
  await page.route(`**/api/v1/projects/${PID}/commit/`, async (r) => {
    lifecycle = 'active';
    await r.fulfill(
      json({
        baseline_id: BASELINE_ID,
        baseline_name: 'Baseline v1',
        task_count: 20,
        assigned_resource_count: 3,
      }),
    );
  });
  await page.route(`**/api/v1/projects/${PID}/attention/`, (r) =>
    r.fulfill(
      json({
        items: [
          {
            severity: 'critical',
            type: 'critical_task_late',
            task_id: 't9',
            task_name: 'Pour foundation',
            assignee_name: null,
            date: '2026-06-20',
            detail: '3 days late',
            link_target: null,
          },
        ],
      }),
    ),
  );
  await page.route(`**/api/v1/projects/${PID}/imports/**`, (r) =>
    r.fulfill(json({ count: 0, next: null, previous: null, results: [] })),
  );
  // The shell's project detail read: without it the shell swaps the page for "project unavailable".
  await page.route(`**/api/v1/projects/${PID}/`, (r) =>
    r.fulfill(
      json({
        lifecycle,
        id: PID,
        name: 'Overview V2 Project',
        description: '',
        start_date: '2026-01-01',
        calendar: 'default',
        health: 'AUTO',
      }),
    ),
  );
  await page.route(`**/api/v1/projects/${PID}/members/**`, (r) =>
    r.fulfill(json([{ id: 'self', role }])),
  );
  await page.route(`**/api/v1/projects/${PID}/overview/`, (r) => r.fulfill(json(OVERVIEW)));
  await page.route(`**/api/v1/projects/${PID}/expenses/`, (r) =>
    r.fulfill(json({ count: 0, next: null, previous: null, results: [] })),
  );
  await page.route(`**/api/v1/projects/${PID}/cost/`, (r) => r.fulfill(json(cost)));
  await page.route(`**/api/v1/projects/${PID}/baselines/`, (r) =>
    r.fulfill(
      json({
        count: baseline ? 1 : 0,
        next: null,
        previous: null,
        results: baseline
          ? [
              {
                id: BASELINE_ID,
                project: PID,
                name: 'Approved plan',
                created_by: 1,
                created_at: '2026-03-01T00:00:00Z',
                is_active: true,
                has_cpm_dates: true,
                task_count: 20,
              },
            ]
          : [],
      }),
    ),
  );
  await page.route(`**/api/v1/projects/${PID}/baselines/${BASELINE_ID}/variance/**`, (r) =>
    r.fulfill(json(VARIANCE)),
  );
  await page.route(`**/api/v1/projects/${PID}/monte-carlo/latest/`, (r) =>
    forecast === 'ready'
      ? r.fulfill(json(MC))
      : forecast === 'stale'
        ? r.fulfill(
            json({
              ...MC,
              forecast_staleness: 'project_changed',
              sensitivity: [{ task_id: 't9', index: 0.9 }],
            }),
          )
        : forecast === 'none'
          ? r.fulfill(json({ detail: 'No simulation result available.' }, 404))
          : r.fulfill(json({ detail: 'boom' }, 500)),
  );
  await page.route(`**/api/v1/projects/${PID}/monte-carlo/history/`, (r) =>
    r.fulfill(
      json({
        cap: 20,
        results: [
          {
            id: 'r2',
            taken_at: '2026-11-20T09:12:00Z',
            p50: '2026-12-01',
            p80: '2026-12-07',
            p95: '2026-12-15',
            cpm_finish: '2026-11-28',
            n_simulations: 5000,
            task_count: 20,
            delta: null,
            triggered_by_name: null,
          },
          {
            id: 'r1',
            taken_at: '2026-11-13T09:12:00Z',
            p50: '2026-11-28',
            p80: '2026-12-03',
            p95: '2026-12-10',
            cpm_finish: '2026-11-25',
            n_simulations: 5000,
            task_count: 20,
            delta: null,
            triggered_by_name: null,
          },
        ],
      }),
    ),
  );
  await page.route(`**/api/v1/projects/${PID}/status-updates/**`, (r) =>
    r.fulfill(json({ count: 0, next: null, previous: null, results: [] })),
  );
  await page.route(`**/api/v1/projects/${PID}/status-summary/`, (r) =>
    r.fulfill(
      json({
        task_count: 20,
        health_band: 'on_track',
        health_band_source: 'derived',
        monte_carlo_p80: '2026-12-07',
        at_risk_count: 0,
        critical_count: 0,
        at_risk_tasks: [],
        critical_tasks: [],
        blocked_count: blocked,
        last_saved: null,
        recalculated_at: null,
        as_of: '2026-11-20T09:12:00Z',
        definitions: {},
      }),
    ),
  );
  await page.route(`**/api/v1/projects/${PID}/blocked/`, (r) =>
    r.fulfill(
      json({
        project_id: PID,
        count: blocked,
        truncated: false,
        blocked: Array.from({ length: blocked }, () => ({
          task_id: 't9',
          task_short_id: 'T-9',
          task_qualified_id: 'PLAT-T-9',
          title: 'Pour foundation',
          assignee: null,
          blocker_type: null,
          blocked_since: '2026-11-18T09:12:00Z',
          blocked_age_seconds: 172_800,
          blocked_by: null,
          blocking_task: null,
        })),
      }),
    ),
  );
  // Shell reads and the visit beacon around the page: real shapes, not the catch-all 404.
  await page.route(`**/api/v1/projects/${PID}/views/`, (r) =>
    r.fulfill(
      json({
        views: [],
        lens: 'pm',
        seeded_lens: null,
        seed_line: null,
        lens_offer: null,
        landing: null,
        last_layouts: {},
      }),
    ),
  );
  await page.route(`**/api/v1/projects/${PID}/visit/`, (r) => r.fulfill(json({ recorded: true })));
  await page.route('**/api/v1/workspace/', (r) =>
    r.fulfill(json({ name: 'E2E', subdomain: 'e2e', public_sharing: false })),
  );
  await page.route(`**/api/v1/projects/${PID}/changelog/**`, (r) => r.fulfill(json(CHANGELOG)));
  await page.route(`**/api/v1/projects/${PID}/schedule/driving-chain/**`, (r) =>
    r.fulfill(json(CHAIN)),
  );
  await page.goto(`/projects/${PID}/overview?ff=shell_v2`);
  await expect(page.getByTestId('overview2')).toBeVisible({ timeout: 10_000 });
}

test.describe('shell v2 project overview', () => {
  test('golden path: one lead figure, tiles, inline cost line', async ({ page }) => {
    await open(page, 'ready');
    await expect(page.getByTestId('overview2-lead-figure').locator('.sr-only')).toHaveText(
      /^Forecast finish P80, .*2026.*, as of /,
    );
    await expect(page.getByTestId('overview2-commitment-chip')).toContainText(
      '+2d past commitment',
    );
    await expect(page.getByTestId('overview2-lead-footer')).toContainText('5,000 runs');
    await expect(page.getByTestId('overview2-tile')).toHaveCount(4);
    // The overdue count, linked to the Grid rows it counted (#5512).
    const counts = page.getByRole('list', { name: 'Needs attention' });
    await expect(counts.getByText('1 overdue task')).toBeVisible();
    await expect(counts.getByRole('link', { name: 'View overdue task' })).toHaveAttribute(
      'href',
      `/projects/${PID}/grid?due=overdue&leaf=1`,
    );
    await expect(page.getByTestId('not-computable')).toContainText(
      'no cost rates are set for 9 of 12 people',
    );
    await expect(page.getByRole('link', { name: 'Set rates in People' })).toHaveAttribute(
      'href',
      '/people?view=rates',
    );
    await expect(page.getByRole('link', { name: 'Why this date?' })).toBeVisible();
    const drift = page.getByRole('region', { name: 'Baseline drift' });
    await expect(drift).toContainText('4 tasks moved');
    await expect(drift).toContainText('5 working days later than the baseline');
  });

  test('the blocked count opens the tasks it counted (#4758)', async ({ page }) => {
    await open(page, 'ready', { blocked: 1 });
    const counts = page.getByRole('list', { name: 'Needs attention' });
    await expect(counts.getByText('1 blocked task')).toBeVisible();
    const list = page.getByRole('region', { name: 'Blocked' });
    await expect(list).toHaveCount(0);
    await counts.getByRole('button', { name: 'View blocked task' }).click();
    await expect(list.getByRole('link', { name: /Pour foundation/ })).toHaveAttribute(
      'href',
      `/projects/${PID}/tasks/t9`,
    );
  });

  test('P80 cost sits beside the P80 date, with cost to date below (#4810)', async ({
    page,
  }, testInfo) => {
    await open(page, 'ready', { cost: PRICED });
    const cost = page.getByTestId('overview2-cost-figure');
    await expect(cost).toContainText('$412,000');
    await expect(page.getByTestId('overview2-budget-chip')).toContainText('+$18,250 past budget');
    await expect(page.getByTestId('overview2-cost-stale')).toContainText('Out of date');
    const [costBox, dateBox] = [
      await cost.boundingBox(),
      await page.getByTestId('overview2-lead-figure').boundingBox(),
    ];
    expect(costBox?.height).toBe(dateBox?.height);
    expect(Math.abs((costBox?.y ?? 0) - (dateBox?.y ?? 99))).toBeLessThanOrEqual(1);
    expect(costBox?.x ?? 0).toBeGreaterThan((dateBox?.x ?? 0) + (dateBox?.width ?? 0));
    const table = page.getByRole('table', { name: 'Labor cost to date by role' });
    await expect(table.getByRole('row').nth(1)).toContainText('$81,000.00');
    await expect(page.getByTestId('overview2-cost-totals')).toContainText('$121,000.75');
    await expect(page.getByTestId('overview2-priced-hours')).toContainText(
      '1,240 of 1,240 logged hours have a rate.',
    );
    await expect(page.getByTestId('not-computable')).toHaveCount(0);
    await expectNoA11yViolationsBothThemes(page, testInfo);
  });

  test('below project Admin no cost is asked for and none is shown (#4810)', async ({ page }) => {
    const asked: string[] = [];
    page.on('request', (r) => {
      if (r.url().includes('/cost/')) asked.push(r.url());
    });
    await open(page, 'ready', { cost: PRICED, role: 200 });
    await expect(page.getByTestId('overview2-tiles')).toBeVisible();
    await expect(page.getByTestId('overview2-changes')).toContainText('Beta release');
    await expect(page.getByTestId('overview2')).not.toContainText('$');
    await expect(page.getByTestId('overview2-cost-to-date')).toHaveCount(0);
    expect(asked).toEqual([]);
  });

  test('no active baseline: the drift panel points to the Schedule (#2704)', async ({ page }) => {
    await open(page, 'ready', { baseline: false });
    const drift = page.getByRole('region', { name: 'Baseline drift' });
    await expect(drift).toContainText('No active baseline');
  });

  test('empty state when there is no forecast', async ({ page }) => {
    await open(page, 'none');
    const empty = page.getByTestId('overview2-empty');
    await expect(empty).toContainText('No forecast yet');
    // The Schedule has no Run button here; the Forecast page does (#4758).
    await expect(empty.getByRole('link', { name: 'Forecast page' })).toHaveAttribute(
      'href',
      `/projects/${PID}/forecast`,
    );
    await expect(page.getByTestId('overview2-tiles')).toBeVisible();
  });

  test('a draft states itself and is committed from the Overview (#4758)', async ({ page }) => {
    await open(page, 'ready', { draft: true });
    await expect(page.getByTestId('overview2-draft')).toContainText('A draft is held out of');
    await expect(
      page.getByRole('list', { name: 'Items needing attention' }).getByRole('link', {
        name: 'Pour foundation: 3 days late. View task.',
      }),
    ).toBeVisible();
    await page.getByRole('button', { name: 'Commit plan' }).click();
    const dialog = page.getByRole('dialog', { name: 'Commit this plan?' });
    await dialog.getByRole('button', { name: 'Commit plan' }).click();
    await expect(page.getByTestId('overview2-draft')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Update status' })).toBeFocused();
  });

  test('error state keeps the tiles', async ({ page }) => {
    await open(page, 'error');
    await expect(page.getByText(/Forecast didn’t finish/)).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('overview2-tiles')).toBeVisible();
  });

  test('staleness caveat is spoken with the lead figure; driver and moved-from show (#5104)', async ({
    page,
  }, testInfo) => {
    await open(page, 'stale');
    await expect(page.getByTestId('overview2-lead-figure').locator('.sr-only')).toHaveText(
      /Edited since this run$/,
    );
    await expect(page.getByTestId('overview2-staleness')).toContainText('◆ Edited since this run');
    await expect(page.getByTestId('overview2-driver')).toContainText(
      'Biggest driver: Pour foundation',
    );
    await expect(page.getByTestId('overview2-moved')).toContainText('moved from');
    await expectNoA11yViolationsBothThemes(page, testInfo);
  });
  test('over-allocated tile, changes since Monday and the driver chain (#5103)', async ({
    page,
  }, testInfo) => {
    await open(page, 'stale');
    await expect(page.getByTestId('overview2-tiles')).toContainText('Over-allocated');
    await expect(page.getByTestId('overview2-tiles')).toContainText('resources through');
    const changes = page.getByTestId('overview2-changes');
    await expect(changes).toContainText('Beta release');
    await expect(changes).toContainText('changed');
    const toggle = page.getByTestId('overview2-chain-toggle');
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const chain = page.getByTestId('overview2-driver-chain');
    await expect(chain.getByRole('listitem').first()).toContainText('Permits');
    await expect(chain).toContainText('project finish');
    await expectNoA11yViolationsBothThemes(page, testInfo);
  });

  test.describe('phone layout (#5104)', () => {
    test.use({ viewport: { width: 390, height: 844 } });

    test('lead card, tiles and cost line fit one column with 44px targets; axe clean in both themes', async ({
      page,
    }, testInfo) => {
      await open(page, 'stale');
      await expect(page.getByTestId('overview2-lead')).toHaveAttribute('data-layout', 'phone');
      const svg = page.getByTestId('overview2-lead').locator('svg[viewBox]');
      await expect(svg).toBeVisible();
      // The S-curve is drawn at the phone size, not the 640-wide desktop viewBox scaled down.
      await expect(svg).toHaveAttribute('viewBox', /^0 0 340 220$/);
      await expect(page.getByTestId('overview2-tile')).toHaveCount(4);
      await expect(page.getByTestId('not-computable')).toContainText('9 of 12 people');
      const line = await page.getByTestId('not-computable').boundingBox();
      const date = await page.getByTestId('overview2-lead-figure').boundingBox();
      const peers = await page.getByTestId('overview2-peers').boundingBox();
      expect(line?.y ?? 0).toBeGreaterThan(date?.y ?? 0);
      expect(line?.y ?? 0).toBeLessThan(peers?.y ?? 0);
      const why = await page.getByRole('link', { name: /Why this date\?/ }).boundingBox();
      expect(why?.height ?? 0).toBeGreaterThanOrEqual(44);
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow).toBeLessThanOrEqual(0);
      await expectNoA11yViolationsBothThemes(page, testInfo);
      // Each peer date holds one line, down to a 360px phone, without sideways scroll.
      for (const width of [390, 360]) {
        await page.setViewportSize({ width, height: 844 });
        const lines = await page
          .getByTestId('overview2-peer-date')
          .evaluateAll((els) =>
            els.map((el) => el.clientHeight / Number.parseFloat(getComputedStyle(el).lineHeight)),
          );
        expect(lines, `peer date lines at ${width}px`).toEqual([1, 1, 1]);
        expect(
          await page.evaluate(
            () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
          ),
        ).toBeLessThanOrEqual(0);
      }
    });

    test('P80 cost stacks under the date and fits a 360px phone (#4810)', async ({
      page,
    }, testInfo) => {
      await page.setViewportSize({ width: 360, height: 844 });
      await open(page, 'ready', { cost: PRICED });
      const cost = await page.getByTestId('overview2-cost-figure').boundingBox();
      const peers = await page.getByTestId('overview2-peers').boundingBox();
      expect(cost?.y ?? 0).toBeGreaterThan(peers?.y ?? 0);
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
        ),
      ).toBeLessThanOrEqual(0);
      await expectNoA11yViolationsBothThemes(page, testInfo);
    });
  });
});

// The clock, zone and locale are pinned so "as of" and date text never drift.
test.describe('shell v2 project overview screenshots (#5148)', () => {
  test.skip(process.platform !== 'linux', 'baselines are Linux/Chromium (CI image)');
  test.use({ timezoneId: 'UTC', locale: 'en-US' });

  async function openForShot(page: Page, theme: 'light' | 'dark') {
    await page.clock.setFixedTime(new Date('2026-11-20T12:00:00Z'));
    await page.addInitScript((t) => localStorage.setItem('trueppm.theme', t), theme);
    await page.emulateMedia({ colorScheme: theme });
    await open(page, 'stale');
    // Every read that paints into the shot has landed, including the idle-deferred history.
    await expect(page.getByTestId('overview2-lead-figure')).toBeVisible();
    await expect(page.getByTestId('overview2-driver')).toContainText('Pour foundation');
    await expect(page.getByTestId('overview2-moved')).toBeVisible();
    await expect(page.getByTestId('overview2-tile')).toHaveCount(4);
    await expect(page.getByTestId('overview2-milestone-facts')).toContainText('Float');
    await expect(page.getByTestId('status-updates-empty')).toBeVisible();
    await expect(page.getByTestId('not-computable')).toContainText('9 of 12 people');
    await expect(page.getByTestId('baseline-drift-summary')).toContainText('4 tasks moved');
    await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /dark/ : /^(?!.*dark)/);
    await page.evaluate(() => document.fonts.ready);
  }

  for (const theme of ['light', 'dark'] as const) {
    test.describe(`${theme} theme`, () => {
      test.describe('desktop', () => {
        // Tall enough that the page content never needs to scroll inside the shell.
        test.use({ viewport: { width: 1440, height: 1800 } });
        test('overview content', async ({ page }) => {
          await openForShot(page, theme);
          await expect(page.getByTestId('overview2')).toHaveScreenshot(
            `overview2-1440-${theme}.png`,
            { animations: 'disabled' },
          );
        });
      });

      test.describe('phone', () => {
        // Phone width; extra height keeps the fixed bottom bar off the card.
        test.use({ viewport: { width: 390, height: 1100 } });
        test('lead card', async ({ page }) => {
          await openForShot(page, theme);
          const lead = page.getByTestId('overview2-lead');
          await expect(lead).toHaveAttribute('data-layout', 'phone');
          await expect(lead).toHaveScreenshot(`overview2-lead-390-${theme}.png`, {
            animations: 'disabled',
          });
        });
      });
    });
  }
});
