/**
 * Page scroll gate (#5545, web rule 496).
 *
 * The project shell's body used to clip (`overflow-hidden`), so any page without
 * a scroller of its own lost everything below the fold. This walks the routes of
 * both shells at a short desktop and a phone viewport and fails when a container
 * clips content with no way to scroll to it. The six pages that were broken are
 * fed enough data to outgrow the viewport and must prove they did.
 */
import { test, expect, type Page } from './fixtures/coverage';
import { setupApiMocks, setupAuth, setupCatchAll } from './fixtures';
import { DEFAULT_USER } from './fixtures/api-mocks';
import { findClippedContent, formatFindings } from './fixtures/clipped-content';
import { pinShellV1 } from './fixtures/shell-pin';
import { pinFixtureClock } from './fixtures/fixture-clock';

const PID = 'e2e-scroll-00000000-0000-0000-0000-000000005545';
const GID = 'e2e-scroll-program-0000-0000-000000005545';
const BASE = `/projects/${PID}`;

const PROJECT = {
  id: PID,
  name: 'Page Scroll Fixture',
  description: '',
  start_date: '2026-01-01',
  calendar: 'default',
};

const task = (n: number, extra: Record<string, unknown>) => ({
  id: `s${n}`,
  wbs_path: `${n}`,
  name: `Task ${n}`,
  early_start: '2026-04-05',
  early_finish: '2026-04-10',
  planned_start: '2026-04-05',
  duration: 5,
  percent_complete: 0,
  is_critical: n % 3 === 0,
  is_milestone: false,
  is_summary: false,
  parent_id: null,
  status: 'NOT_STARTED',
  total_float: null,
  predecessor_count: 0,
  is_blocked: false,
  linked_risks_count: 0,
  linked_risks_max_severity: null,
  server_version: 1,
  ...extra,
});

const TASKS = [
  task(1, { id: 'phase', wbs_path: '1', name: 'Discovery', is_summary: true }),
  ...Array.from({ length: 30 }, (_, i) =>
    task(i + 2, { wbs_path: `1.${i + 1}`, parent_id: 'phase' }),
  ),
];

const ROSTER = Array.from({ length: 30 }, (_, i) => ({
  id: `pr-${i}`,
  project: PID,
  resource: `res-${i}`,
  resource_detail: {
    id: `res-${i}`,
    name: `Person ${i + 1}`,
    email: `p${i}@example.com`,
    job_role: 'Engineer',
    max_units: '1.00',
    calendar: null,
    skills: [],
  },
  role_title: 'Engineer',
  units_override: null,
  effective_max_units: '1.00',
  notes: '',
}));

const STORIES = Array.from({ length: 30 }, (_, i) => ({
  id: `st${i}`,
  short_id: `ST-${i}`,
  name: `Story ${i + 1}`,
  type: 'story',
  wbs_path: null,
  early_start: null,
  early_finish: null,
  planned_start: null,
  duration: 1,
  percent_complete: 0,
  is_critical: false,
  status: 'BACKLOG',
  is_milestone: false,
  is_summary: false,
  parent_id: null,
  server_version: 1,
  dor: 'idea',
  prioritization_score: null,
}));

const MC_RESULT = {
  project_id: PID,
  runs: 500,
  p50: '2026-11-15',
  p80: '2026-12-10',
  p95: '2026-12-28',
  histogram_buckets: [
    { date: '2026-11-02', count: 90 },
    { date: '2026-11-09', count: 120 },
  ],
  confidence_curve: [
    { date: '2026-11-02', pct: 10 },
    { date: '2026-11-15', pct: 50 },
    { date: '2026-12-10', pct: 80 },
    { date: '2026-12-28', pct: 95 },
  ],
  forecast_staleness: 'current',
  plan_version: 1,
  plan_version_current: 1,
  last_run_at: '2026-05-12T10:00:00Z',
  cpm_finish: '2026-11-30',
  delta_vs_cpm: { p50: -15, p80: 10, p95: 28 },
};

// Object endpoints, so their real shapes: the list-shaped catch-all renders an
// error card, and an error card walks clean.
const WORKSPACE = {
  name: 'Page Scroll Workspace',
  subdomain: 'scroll',
  timezone: '',
  fiscal_year_start_month: 1,
  fiscal_year_start_day: 1,
  fiscal_year_start_display: 'January 1',
  work_week: [true, true, true, true, true, false, false],
  default_project_view: 'SCHEDULE',
  allow_guests: false,
  public_sharing: false,
  public_sharing_override_policy: 'suggest',
  iteration_label: 'Sprint',
  iteration_label_override_policy: 'suggest',
  mc_history_enabled: true,
  mc_history_retention_cap: 50,
  mc_history_attribution_audience: 'scheduler_plus',
  mc_history_override_policy: 'suggest',
  task_duration_change_percent_policy: 'confirm',
  task_duration_change_percent_override_policy: 'suggest',
  estimation_scale: 'fibonacci',
  methodology: 'HYBRID',
  methodology_override_policy: 'suggest',
  attachments_enabled: true,
  allowed_attachment_types: [],
  attachments_override_policy: 'suggest',
  calendar: null,
  calendar_override_policy: 'suggest',
  logo_url: null,
  sprint_picker_ready_only_default: true,
};

const PROGRAM = {
  id: GID,
  server_version: 1,
  name: 'Page Scroll Program',
  description: '',
  code: 'SCR',
  methodology: 'HYBRID',
  health: 'AUTO',
  visibility: 'WORKSPACE',
  created_by: 'user-alice',
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
  my_role: 400,
  my_role_label: 'Program Admin',
  project_count: 0,
  member_count: 1,
};

const ROLLUP = {
  aggregation_policy: 'worst',
  policy_available: true,
  policy_unavailable_reason: null,
  project_count: 0,
  program_health: 'unknown',
  program_health_reason: 'no_projects',
  kpis: {},
  as_of: '2026-05-12T10:00:00Z',
  definitions: {},
  projects: [],
  forecast: {
    available: true,
    unit: 'date',
    value: null,
    as_of: null,
    driver_project_id: null,
    projects_without_forecast: 0,
    projects_without_forecast_ids: [],
    reason: 'no_projects',
  },
  summary: {
    projects_in_scope_count: 0,
    projects_on_track: 0,
    open_risk_count: 0,
    cross_project_link_count: 0,
  },
};

const WEEKS = ['2026-W17', '2026-W18', '2026-W19', '2026-W20'];
const HEATMAP = {
  weeks: WEEKS,
  resources: ROSTER.map(({ resource_detail: person }) => ({
    id: person.id,
    name: person.name,
    initials: 'PN',
    job_role: person.job_role,
    color: '#3E8C6D',
    calendar_differs_from_project: false,
    util: [80, 95, 120, 70],
  })),
};
const HEATMAP_SUMMARY = {
  avg_utilization_pct: 92,
  over_allocated_count: 30,
  over_allocated_weeks: 'W19',
  under_utilized_count: 0,
  under_utilized_names: [],
  headcount: 30,
  contractor_count: 0,
};

const HEALTH = {
  generated_at: '2026-05-25T12:00:00Z',
  components: [
    {
      key: 'outbox_dispatcher',
      label: 'Outbox dispatcher',
      status: 'ok',
      state_label: 'Healthy',
      meta: '0 dead, 0 stuck >10m',
    },
    {
      key: 'celery_beat',
      label: 'Celery Beat',
      status: 'ok',
      state_label: 'Live',
      meta: 'beat 8s ago',
    },
    {
      key: 'dead_letter',
      label: 'Dead-letter alerting',
      status: 'warn',
      state_label: '2 parked',
      meta: 'oldest 2h20m',
    },
    {
      key: 'notification_dispatcher',
      label: 'Notification dispatcher',
      status: 'ok',
      state_label: 'Draining',
      meta: '0 failed, 4 delivered in the last hour',
    },
    {
      key: 'retention_purge',
      label: 'Retention purge',
      status: 'unknown',
      state_label: 'No telemetry',
      meta: 'purge-run history not recorded',
    },
  ],
  beat: {
    last_heartbeat: '2026-05-25T11:59:52Z',
    seconds_since: 8,
    stale: false,
    stale_threshold_seconds: 120,
  },
  scheduled_tasks: [
    { name: 'beat-heartbeat', task: 'beat.heartbeat', cadence: 'every 30s', category: 'heartbeat' },
    {
      name: 'webhook-deliveries-purge-nightly',
      task: 'webhooks.purge_old_deliveries',
      cadence: 'daily 03:30 UTC',
      category: 'purge',
    },
  ],
  dead_letter: {
    parked: 2,
    oldest_age_seconds: 8400,
    top_cause: 'ConnectionError',
    by_status: { dead: 2, pending_retry: 0, dismissed: 0, retried: 5 },
  },
  retention: [
    {
      key: 'TRUEPPM_WEBHOOK_RETENTION_DAYS',
      label: 'Webhook deliveries',
      unit: 'days',
      value: 7,
      disabled: false,
    },
    {
      key: 'HISTORY_RETENTION_DAYS',
      label: 'Event history',
      unit: 'days',
      value: 90,
      disabled: false,
    },
  ],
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
  security: {
    rate_limiting_enabled: true,
    client_address: {
      num_proxies: 1,
      resolved: '198.51.100.23',
      remote_addr: '10.42.1.7',
      forwarded_for: ['198.51.100.23'],
      forwarded_for_entries: 1,
      status: 'ok',
      detail: 'Nothing wrong is provable from this request.',
    },
  },
};

const CONTENTION = {
  program_id: GID,
  window_start: '2026-04-06',
  window_end: '2026-05-03',
  resource_count: 0,
  truncated: false,
  resources: [],
};

const GIT_AUTOMATION = {
  enabled: false,
  secret_set: false,
  webhook_url: 'https://example.com/hook',
  configured_by: null,
  secret_set_at: null,
  updated_at: '2026-05-12T10:00:00Z',
};

/** Rows with no committed start, which dock the Schedule's Unscheduled tray. */
const UNSCHEDULED = Array.from({ length: 12 }, (_, i) =>
  task(i + 40, {
    wbs_path: `${i + 2}`,
    name: `Loose ${i + 1}`,
    planned_start: null,
    early_start: null,
    early_finish: null,
  }),
);

const json = (body: unknown) => ({
  status: 200,
  contentType: 'application/json',
  body: JSON.stringify(body),
});
const list = (results: unknown[]) =>
  json({ count: results.length, next: null, previous: null, results });

const NOW = '2026-05-12T10:00:00Z';
const PAGE = { count: 0, next: null, previous: null, results: [] };
const CURSOR = { results: [], next_cursor: null };

/**
 * Empty but well-formed bodies for the reads the walked pages make, keyed by the
 * path under `/api/v1/`. Without them the catch-all's 404 renders "Couldn't load".
 */
const EMPTY_READS: Record<string, unknown> = {
  'agent-actions/': PAGE,
  'assets/': CURSOR,
  'health/retention/': {
    policies: [],
    schedule: {
      frequency: 'daily',
      time_of_day_utc: '03:30',
      day_of_week: null,
      on_failure: 'retry',
    },
    runs: [],
  },
  'me/assets/': CURSOR,
  'me/commitment-requests/': {
    pending_count: 0,
    slip_count: 0,
    injection_count: 0,
    oldest_requested_at: null,
    oldest_age_seconds: null,
    requests: [],
    truncated: false,
    as_of: NOW,
  },
  'me/credentials/': [],
  'me/notification-preferences/': PAGE,
  'me/people-load/': {
    as_of: NOW,
    window: { start: '2026-05-11', end: '2026-07-05' },
    weeks: ['2026-05-11'],
    scope: {
      project_count: 1,
      withheld_project_count: 0,
      capacity_withheld_project_count: 0,
      program_id: null,
    },
    people: [],
    over_allocated_count: 0,
    reason: null,
    definitions: { load_pct: 'Load.', over_allocated_count: 'Over.' },
  },
  'me/time-entries/': {
    results: [],
    totals: { by_day: {}, by_cell: {}, today_minutes: 0, week_minutes: 0 },
    submission: {
      week_start: '2026-05-11',
      submitted: false,
      submitted_at: null,
      status: 'open',
      reviewer: null,
      reviewed_at: null,
      return_reason: '',
    },
  },
  'me/work/': { ...PAGE, due_today_count: 0 },
  'programs/samples/': [],
  'projects/trash/': [],
  'resources/': PAGE,
  [`programs/${GID}/assets/`]: CURSOR,
  [`programs/${GID}/ceremonies/`]: PAGE,
  [`programs/${GID}/decisions/`]: PAGE,
  [`programs/${GID}/members/`]: [],
  [`programs/${GID}/risk-policy/`]: { slip_propagation: 'none', escalation_days: 7 },
  [`programs/${GID}/rollup-config/`]: {
    enabled_kpis: [],
    aggregation_policy: 'worst',
    unavailable_kpis: {},
  },
  [`projects/${PID}/assets/`]: CURSOR,
  [`projects/${PID}/changelog/`]: CURSOR,
  [`projects/${PID}/calendars/`]: {
    base: {
      id: 'default',
      server_version: 1,
      name: 'Standard',
      working_days: 31,
      hours_per_day: 8,
      timezone: 'UTC',
      exceptions: [],
    },
    overlays: [],
    applied: [],
  },
  [`projects/${PID}/calendars/preview/`]: { start: '2026-05-01', end: '2026-05-31', days: [] },
  [`projects/${PID}/labels/`]: PAGE,
  [`projects/${PID}/share-links/`]: [],
  [`projects/${PID}/template-divergence/`]: {
    project: PID,
    adopted: false,
    application: null,
    application_count: 0,
    template: null,
    template_name: '',
    template_version: 0,
    template_available: false,
    applied_at: null,
    applied_by_name: '',
    seeded_row_count: 0,
    unchanged: 0,
    adapted: 0,
    removed: 0,
    added: 0,
  },
  'workspace/email-settings/': {
    transport_mode: 'environment',
    host: '',
    port: 587,
    security: 'starttls',
    username: '',
    password_is_set: false,
    from_name: '',
    from_email: '',
    reply_to: '',
    dkim_selector: '',
    max_recipients: 50,
    throttle_per_min: 60,
    updated_at: NOW,
    can_edit: true,
    configured_via: 'environment',
    host_configured: false,
  },
  'workspace/groups/': PAGE,
  'workspace/invites/': PAGE,
  'workspace/members/': { next: null, previous: null, results: [] },
  'workspace/sso/providers/': [],
  'workspace/sso/redirect-uri/': { redirect_uri: 'https://example.com/sso/callback' },
};

async function setup(page: Page, shell: 'v1' | 'v2') {
  await pinFixtureClock(page);
  if (shell === 'v1') await pinShellV1(page);
  else {
    await page.addInitScript(() => {
      localStorage.setItem('trueppm.featureFlags', JSON.stringify({ shell_v2: true }));
    });
  }
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, {
    projects: [PROJECT],
    projectId: PID,
    tasks: TASKS,
    statusSummary: { task_count: TASKS.length },
  });
  await page.route('**/api/v1/programs/', (route) => route.fulfill(list([])));
  await page.route('**/api/v1/project-resources/**', (route) => route.fulfill(list(ROSTER)));
  await page.route(`**/api/v1/projects/${PID}/product-backlog/`, (route) =>
    route.fulfill(
      json({
        epics: [],
        ungrouped: STORIES,
        health: {
          dor_pct: 0,
          ready_count: 0,
          ready_points: 0,
          capacity_points: null,
          unestimated: 30,
          ac_met: 0,
          ac_total: 0,
          story_count: 30,
        },
        scoring: { model: 'none' },
      }),
    ),
  );
  await page.route(`**/api/v1/projects/${PID}/resources/heatmap/**`, (route) =>
    route.fulfill(json(HEATMAP)),
  );
  await page.route(`**/api/v1/projects/${PID}/resources/summary/**`, (route) =>
    route.fulfill(json(HEATMAP_SUMMARY)),
  );
  await page.route('**/api/v1/workspace/', (route) => route.fulfill(json(WORKSPACE)));
  await page.route(`**/api/v1/programs/${GID}/`, (route) => route.fulfill(json(PROGRAM)));
  await page.route(`**/api/v1/programs/${GID}/projects/`, (route) => route.fulfill(json([])));
  await page.route(`**/api/v1/programs/${GID}/rollup/`, (route) => route.fulfill(json(ROLLUP)));
  // A workspace admin, or `/settings` renders its role error instead of the page.
  await page.route('**/api/v1/auth/me/', (route) =>
    route.fulfill(json({ ...DEFAULT_USER, workspace_role: 300 })),
  );
  await page.route('**/api/v1/health/system/', (route) => route.fulfill(json(HEALTH)));
  await page.route(`**/api/v1/programs/${GID}/resource-contention/**`, (route) =>
    route.fulfill(json(CONTENTION)),
  );
  await page.route(`**/api/v1/integrations/projects/${PID}/git-automation/`, (route) =>
    route.fulfill(json(GIT_AUTOMATION)),
  );
  for (const path of [
    `**/api/v1/projects/${PID}/webhooks/`,
    `**/api/v1/projects/${PID}/api-tokens/`,
    `**/api/v1/programs/${GID}/webhooks/`,
    `**/api/v1/programs/${GID}/api-tokens/`,
    '**/api/v1/me/api-tokens/',
  ]) {
    await page.route(path, (route) => route.fulfill(list([])));
  }
  await page.route(
    (url) => url.pathname.replace('/api/v1/', '') in EMPTY_READS,
    (route) => {
      if (route.request().method() !== 'GET') return route.fallback();
      const path = new URL(route.request().url()).pathname.replace('/api/v1/', '');
      return route.fulfill(json(EMPTY_READS[path]));
    },
  );
  await page.route(`**/api/v1/projects/${PID}/monte-carlo/latest/`, (route) =>
    route.fulfill(json(MC_RESULT)),
  );
}

async function expectNothingClipped(page: Page, where: string) {
  // No exception list: a deliberate clip carries `data-clip-ok` on its element.
  const findings = await findClippedContent(page);
  expect(findings, `${where}\n${formatFindings(findings)}`).toEqual([]);
}

/** An error page clips nothing, so it must not count as a walked route. */
async function expectNoErrorPage(page: Page, where: string) {
  await expect(
    page.getByText(/Page not found|Couldn.t/i).filter({ visible: true }),
    where,
  ).toHaveCount(0);
}

/** Pixels the furthest-scrolling region inside `main` can move. */
function scrollRoom(page: Page): Promise<number> {
  return page.evaluate(() =>
    Math.max(
      0,
      ...Array.from(document.querySelectorAll('#main-content, #main-content *'))
        .filter((el) => /auto|scroll/.test(getComputedStyle(el).overflowY))
        .map((el) => el.scrollHeight - el.clientHeight),
    ),
  );
}

/** The pages that were cut off, each with something only real data renders. */
const BROKEN: { path: string; content: (page: Page) => ReturnType<Page['getByText']> }[] = [
  { path: `${BASE}/overview`, content: (p) => p.getByRole('main').getByRole('heading').first() },
  { path: `${BASE}/board`, content: (p) => p.getByText('Task 31', { exact: true }) },
  { path: `${BASE}/forecast`, content: (p) => p.getByRole('main').getByText('P95').first() },
  {
    path: `${BASE}/product-backlog`,
    content: (p) => p.getByText('Story 30', { exact: true }).first(),
  },
  { path: `${BASE}/resources/roster`, content: (p) => p.getByText('Person 30', { exact: true }) },
  { path: `${BASE}/reports`, content: (p) => p.getByRole('main').getByRole('heading').first() },
];

const OTHER = [
  `${BASE}/today`,
  `${BASE}/schedule`,
  `${BASE}/grid`,
  `${BASE}/tasks/s2`,
  `${BASE}/sprints`,
  `${BASE}/calendar`,
  `${BASE}/resources/allocation`,
  `${BASE}/resources/heatmap`,
  `${BASE}/risk`,
  `${BASE}/activity`,
  `${BASE}/assets`,
  `${BASE}/settings`,
  `${BASE}/shell2-kit`,
  `/programs/${GID}/overview`,
  `/programs/${GID}/backlog`,
  `/programs/${GID}/projects`,
  `/programs/${GID}/decisions`,
  `/programs/${GID}/labels`,
  `/programs/${GID}/agents`,
  `/programs/${GID}/schedule`,
  `/programs/${GID}/resources`,
  `/programs/${GID}/members`,
  `/programs/${GID}/assets`,
  `/programs/${GID}/settings`,
  '/home',
  '/work',
  '/people',
  '/agents',
  '/resources',
  '/programs',
  '/me/work',
  '/me/assets',
  '/me/timesheet',
  '/me/notifications',
  '/me/settings/general',
  '/me/settings/notifications',
  '/me/settings/connected-accounts',
  '/me/settings/api-tokens',
  '/settings',
  '/settings/observability',
  '/settings/health',
  '/settings/health/dead-letters',
  '/settings/health/retention',
  '/settings/trash',
  '/settings/demo-data',
];

const VIEWPORTS = [
  { label: 'short desktop', size: { width: 1280, height: 480 } },
  { label: 'phone', size: { width: 375, height: 667 } },
];

for (const shell of ['v2', 'v1'] as const) {
  for (const { label, size } of VIEWPORTS) {
    test.describe(`page scroll, shell ${shell}, ${label} @clip`, () => {
      test.use({ viewport: size });
      test.beforeEach(async ({ page }) => {
        await setup(page, shell);
      });

      for (const { path, content } of BROKEN) {
        test(`scrolls to the end of ${path.replace(BASE, '')}`, async ({ page }) => {
          // Forecast is a shell v2 view; with the flag off it redirects to Overview.
          await page.goto(path);
          await expect(page.getByRole('main')).toBeVisible();
          if (!(shell === 'v1' && path.endsWith('/forecast'))) {
            await expect(content(page)).toBeAttached();
          }
          // The data must outgrow the viewport, or this proves nothing. Reports
          // is the one page whose mocked content fits a phone.
          if (!(label === 'phone' && path.endsWith('/reports'))) {
            await expect.poll(() => scrollRoom(page)).toBeGreaterThan(0);
          }
          await expectNoErrorPage(page, path);
          await expectNothingClipped(page, path);
        });
      }

      test('no other route clips content', async ({ page }) => {
        test.setTimeout(180_000);
        for (const path of OTHER) {
          await page.goto(path);
          await expect(page.getByRole('main').first()).toBeVisible();
          await page.waitForLoadState('networkidle');
          // The kit page shows an error state on purpose, as one of its specimens.
          if (!path.endsWith('/shell2-kit')) await expectNoErrorPage(page, path);
          await expectNothingClipped(page, path);
        }
      });
    });
  }
}

test.describe('page scroll behavior, shell v2', () => {
  test.use({ viewport: { width: 1280, height: 480 } });
  test.beforeEach(async ({ page }) => {
    await setup(page, 'v2');
  });

  test('the wheel reaches the last section of Overview and the next page starts at the top', async ({
    page,
  }) => {
    await page.goto(`${BASE}/overview`);
    const body = page.getByTestId('shell-scroll-body');
    const last = page.getByTestId('page-frame-body').locator('section').last();
    await expect(last).toBeAttached();
    await expect(last).not.toBeInViewport();
    await body.hover();
    await expect(async () => {
      await page.mouse.wheel(0, 4000);
      await expect(last).toBeInViewport({ timeout: 500 });
    }).toPass();

    await page.locator('a[href*="/board"]:visible').first().click();
    await expect(page.getByTestId('board2')).toBeVisible();
    await expect.poll(() => body.evaluate((el) => el.scrollTop)).toBe(0);
  });

  test('the Board column header sticks to the top of the scroll region', async ({ page }) => {
    await page.goto(`${BASE}/board`);
    const body = page.getByTestId('shell-scroll-body');
    const header = page.getByRole('group', { name: 'Columns' });
    await expect(page.getByText('Task 31', { exact: true })).toBeAttached();
    await body.evaluate((el) => (el.scrollTop = el.scrollHeight));
    await expect(header).toBeInViewport();
    const top = (await body.boundingBox())!.y;
    await expect.poll(async () => Math.abs((await header.boundingBox())!.y - top)).toBeLessThan(2);
  });

  test('a page that owns its scroller gives the shell nothing to scroll', async ({ page }) => {
    for (const view of ['schedule', 'grid', 'today', 'calendar', 'risk', 'settings']) {
      await page.goto(`${BASE}/${view}`);
      await expect(page.getByRole('main')).toBeVisible();
      await page.waitForLoadState('networkidle');
      const body = page.getByTestId('shell-scroll-body');
      await expect
        .poll(() => body.evaluate((el) => el.scrollHeight - el.clientHeight), { message: view })
        .toBeLessThanOrEqual(1);
    }
  });

  test('the keyboard can focus the scroll region and page through it', async ({ page }) => {
    await page.goto(`${BASE}/overview`);
    const body = page.getByTestId('shell-scroll-body');
    await expect(body).toHaveAttribute('tabindex', '0');
    await body.focus();
    await expect(body).toBeFocused();
    await page.keyboard.press('PageDown');
    await expect.poll(() => body.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  });
});

for (const shell of ['v2', 'v1'] as const) {
  test.describe(`page scroll state, shell ${shell}`, () => {
    test.beforeEach(async ({ page }) => {
      await setup(page, shell);
    });

    test('the phone heatmap reaches the last person', async ({ page }) => {
      await page.setViewportSize({ width: 375, height: 667 });
      await page.goto(`${BASE}/resources/heatmap`);
      const last = page.getByText('Person 30', { exact: true }).filter({ visible: true });
      await expect(last).toBeAttached();
      await expectNothingClipped(page, 'heatmap');
      await last.scrollIntoViewIfNeeded();
      await expect(last).toBeInViewport();
    });

    test('a docked Unscheduled tray leaves the Schedule rows on screen', async ({ page }) => {
      await page.setViewportSize({ width: 1280, height: 480 });
      const tasks = [...TASKS, ...UNSCHEDULED];
      await setupApiMocks(page, {
        projects: [PROJECT],
        projectId: PID,
        tasks,
        statusSummary: { task_count: tasks.length },
      });
      await page.goto(`${BASE}/schedule`);
      await expect(page.getByRole('region', { name: 'Unscheduled tasks' })).toBeVisible();
      await expect
        .poll(async () => (await page.getByTestId('schedule-canvas-scroll').boundingBox())?.height)
        .toBeGreaterThanOrEqual(128);
      const append = page.getByText('Add an item at the end');
      await append.scrollIntoViewIfNeeded();
      await expect(append).toBeInViewport();
      await expectNothingClipped(page, 'schedule with unscheduled tasks');
    });

    test('a scrolled page does not hand its offset to the next one', async ({ page }) => {
      await page.setViewportSize({ width: 1280, height: 480 });
      const main = page.locator('#main-content');
      const offset = () => main.evaluate((el) => el.scrollTop);
      // Client-side, so the shell and its `<main>` stay mounted.
      const navigate = (to: string) =>
        page.evaluate((url) => {
          window.history.pushState({}, '', url);
          window.dispatchEvent(new PopStateEvent('popstate'));
        }, to);

      // Load the destination once first. A cold route suspends to a short
      // fallback, which clamps the offset to 0 and hides the carry-over.
      await page.goto('/me/settings/connected-accounts');
      await page.waitForLoadState('networkidle');
      await navigate('/me/settings/general');
      await expect(page).toHaveURL(/general$/);
      await expect
        .poll(() => main.evaluate((el) => el.scrollHeight - el.clientHeight))
        .toBeGreaterThan(100);
      await main.evaluate((el) => (el.scrollTop = 100));

      await navigate('/me/settings/general#kept');
      await expect.poll(offset).toBe(100);

      await navigate('/me/settings/connected-accounts');
      await expect(page).toHaveURL(/connected-accounts$/);
      await expect.poll(offset).toBe(0);
    });
  });
}
