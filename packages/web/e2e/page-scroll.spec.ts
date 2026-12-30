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
import { DEFAULT_USER, EMPTY_CHANGESET } from './fixtures/api-mocks';
import { findClippedContent, formatFindings } from './fixtures/clipped-content';
import { pinShellV1 } from './fixtures/shell-pin';
import { pinFixtureClock } from './fixtures/fixture-clock';
import { setupUnscheduled, unscheduledAnswer } from './fixtures/unscheduled';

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

/** The same tasks as `GET /schedule-tasks/` returns them: the bar-drawing subset of a row. */
const SCHEDULE_ROWS = TASKS.map((row) => ({
  id: row.id,
  short_id: '00000001',
  short_id_display: 'T-1',
  name: row.name,
  wbs_path: row.wbs_path,
  status: row.status,
  status_source: 'committed',
  board_lane: '',
  structure_role: 'work',
  own_status: null,
  own_estimate: null,
  auto_container: false,
  is_milestone: row.is_milestone,
  milestone_at_day_end: false,
  is_subtask: false,
  is_summary: row.is_summary,
  is_phase: false,
  parent_id: row.parent_id,
  duration: row.duration,
  duration_is_placeholder: false,
  remaining_duration: row.duration,
  percent_complete: row.percent_complete,
  planned_start: row.planned_start,
  deadline: null,
  early_start: row.early_start,
  early_finish: row.early_finish,
  scheduled_start: row.early_start,
  effective_start_floor: null,
  late_finish: row.early_finish,
  total_float: row.total_float,
  free_float: null,
  is_critical: row.is_critical,
  actual_start: null,
  actual_finish: null,
  optimistic_duration: null,
  most_likely_duration: null,
  pessimistic_duration: null,
  estimate_status: null,
  sprint: null,
  story_points: null,
  remaining_points: null,
  type: 'task',
  governance_class: 'gated',
  delivery_mode: 'waterfall',
  executor_kind: 'human',
  agent_state: '',
  recurrence_template_id: null,
  server_version: row.server_version,
  assignments: [],
  labels: [],
}));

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

/** The four full-page reads, each with more rows than a viewport holds. */
const PROGRAM_SCHEDULE = {
  program_id: GID,
  start_date: '2026-03-02',
  finish_date: '2026-05-01',
  projects: [{ id: PID, name: 'Page Scroll Fixture', accessible: true, duration: 10 }],
  tasks: Array.from({ length: 40 }, (_, i) => ({
    id: `pt-${i}`,
    name: `Program task ${i + 1}`,
    hex_id: `PT-${i}`,
    project_id: PID,
    is_milestone: false,
    is_external: false,
    wbs_path: `1.${i + 1}`,
    early_start: '2026-03-02',
    early_finish: '2026-03-13',
    late_start: '2026-03-02',
    late_finish: '2026-03-13',
    total_float_days: 0,
    is_critical: true,
    duration: 10,
  })),
  links: [],
  critical_path: [],
  cross_project_edge_count: 0,
};

const BACKLOG_ITEMS = Array.from({ length: 40 }, (_, i) => ({
  id: `item-${i}`,
  server_version: 1,
  program: GID,
  title: `Intake ${i + 1}`,
  description: '',
  item_type: 'story',
  status: 'proposed',
  tags: [],
  priority_rank: i + 1,
  story_points: null,
  pulled_task: null,
  pulled_task_project_id: null,
  pulled_task_project_name: null,
  pulled_at: null,
  pulled_by: null,
  created_by: null,
  created_at: '2026-05-10T00:00:00Z',
  updated_at: '2026-05-10T00:00:00Z',
}));

const AGENTS = Array.from({ length: 40 }, (_, i) => ({
  id: `agent-${i}`,
  name: `Agent ${i + 1}`,
  token_prefix: 'ab12cd34',
  principal: { id: 1, name: 'Alice' },
  created_at: '2026-04-01T00:00:00Z',
  last_used_at: null,
  expires_at: null,
  revoked_at: null,
  paused: null,
  scope: { schedule: 'read' },
  effective_scope: { schedule: 'read' },
  last_action: null,
  refusals_7d: 0,
  programs: [],
  can_manage: true,
}));

const FAILED_TASKS = Array.from({ length: 40 }, (_, i) => ({
  id: `ft-${i}`,
  task_name: 'webhooks.deliver',
  task_id: `celery-${i}`,
  project_id: PID,
  args: [],
  kwargs: {},
  exception_type: 'ConnectionError',
  exception_message: `Connection refused ${i + 1}`,
  traceback: '',
  failure_count: 1,
  first_failed_at: '2026-05-12T09:00:00Z',
  last_failed_at: '2026-05-12T09:00:00Z',
  status: 'dead',
  resolution_note: '',
  resolved_by_display: null,
  resolved_at: null,
}));

const json = (body: unknown) => ({
  status: 200,
  contentType: 'application/json',
  body: JSON.stringify(body),
});
const list = (results: unknown[]) =>
  json({ count: results.length, next: null, previous: null, results });

const PAGE = { count: 0, next: null, previous: null, results: [] };
const CURSOR = { results: [], next_cursor: null };

const NOW = '2026-05-12T10:00:00Z';
const UNAVAILABLE = { available: false, reason: 'no_budget' };
const NO_SIMULATION = {
  available: false,
  reason: 'no_simulation',
  as_of: null,
  n_simulations: null,
  actual_to_date: null,
  stale: false,
};
const PROJECT_COST = {
  project_id: PID,
  currency: 'USD',
  as_of: NOW,
  budget: null,
  actual: '0.00',
  percent_complete: null,
  earned_value: null,
  cost_variance: UNAVAILABLE,
  budget_utilization: UNAVAILABLE,
  cpi: UNAVAILABLE,
  eac: UNAVAILABLE,
  etc: UNAVAILABLE,
  vac: UNAVAILABLE,
  tcpi: UNAVAILABLE,
  provenance: { computed_by: 'api', contract_version: '1', as_of: NOW, inputs: {}, figures: {} },
  p50_cost: NO_SIMULATION,
  p80_cost: NO_SIMULATION,
  p80_cost_vs_budget: UNAVAILABLE,
  cost_computable: false,
  missing_rate_count: 0,
  cost_people_count: 0,
  missing_rate_resources: [],
  logged_hours: '0.00',
  priced_hours: '0.00',
  unpriced_hours: '0.00',
  lines: [],
  by_role: [],
  expenses_to_date: '0.00',
  expenses_at_completion: '0.00',
  actual_cost: '0.00',
  definitions: {},
};

const CHANNELS = { email: false, in_app: true, mobile_push: false, slack: false };
const NOTIFICATION_PREFERENCES = {
  matrix: Object.fromEntries(
    [
      'budget_alert',
      'comment_mention',
      'milestone_reached',
      'risk_created',
      'sprint_end',
      'sprint_start',
      'status_change',
      'task_assigned',
      'task_overdue',
    ].map((event) => [event, CHANNELS]),
  ),
  schema_version: 1,
  paused: false,
  quiet_hours_enabled: false,
  quiet_hours_from: '22:00:00',
  quiet_hours_until: '07:00:00',
  quiet_hours_timezone: 'UTC',
  quiet_hours_timezone_source: 'server',
  updated_at: NOW,
  event_delivery: {},
  channel_delivery: {},
};

/** Every tab visible: an empty set would be a resolved set that hides them all. */
const VIEW_SET = {
  views: [
    'overview',
    'today',
    'schedule',
    'grid',
    'calendar',
    'product-backlog',
    'sprints',
    'board',
    'forecast',
    'resources',
    'risk',
    'reports',
    'activity',
    'assets',
    'settings',
  ].map((key) => ({
    key,
    visible: true,
    source: 'default',
    binding: 'advisory',
    lens: null,
    at: null,
  })),
  lens: 'pm',
  seeded_lens: null,
  seed_line: null,
  lens_offer: null,
  landing: null,
  last_layouts: {},
};

/**
 * Empty but well-formed bodies for the reads the walked pages make, keyed by the
 * path under `/api/v1/`. Without them the catch-all's 404 renders "Couldn't load".
 */
const EMPTY_READS: Record<string, unknown> = {
  'admin/failed-tasks/': {
    count: FAILED_TASKS.length,
    next: null,
    previous: null,
    results: FAILED_TASKS,
  },
  // The Effective configuration section of project settings (#2660).
  [`projects/${PID}/settings/`]: {
    project: PID,
    program: null,
    settings: {
      methodology: {
        value: 'HYBRID',
        inherited_value: 'HYBRID',
        source: 'project',
        overridable: true,
        locked_by: null,
        has_consumer: true,
      },
    },
    sections: {},
    not_composed: [],
  },
  'agent-actions/': PAGE,
  'agents/': {
    agents: AGENTS,
    truncated: false,
    areas: [{ key: 'schedule', label: 'Schedule', covers: 'Tasks and dates.' }],
    grantable_levels: ['none', 'read', 'propose'],
    can_verify_log: false,
  },
  'agents/agent-0/': { ...AGENTS[0], recent_actions: [] },
  'auth/me/getting-started/': {
    project_count: 1,
    teammate_invited: true,
    schedule_project_id: null,
    schedule_has_items: true,
    schedule_has_dependencies: true,
    commitment_set: true,
  },
  'me/connections/jira/': {
    name: 'jira',
    exists: false,
    base_url: '',
    deployment: 'cloud',
    account_email: '',
    status: 'disconnected',
    last_synced_at: null,
    jql: '',
    project_keys: [],
    poll_enabled: false,
    last_sync: null,
    config: { deployment: 'cloud', account_email: '', jql: '', project_keys: [] },
  },
  'me/timer/': { active: false },
  'project-templates/': PAGE,
  'project-templates/publish-preview/': {
    task_count: 30,
    phase_count: 1,
    gate_count: 0,
    milestone_count: 0,
    dependency_count: 0,
    three_point_count: 0,
    methodology: 'HYBRID',
    carries: [],
    name_taken: false,
    next_version: null,
    existing_template: null,
  },
  'workspace/onboarding/': { state: 'completed', stage: 'invite', completed_at: NOW },
  [`programs/${GID}/backlog-items/`]: {
    count: BACKLOG_ITEMS.length,
    next: null,
    previous: null,
    results: BACKLOG_ITEMS,
  },
  [`programs/${GID}/external-stakeholders/`]: [],
  [`programs/${GID}/label-catalog/`]: { results: [], withheld_project_count: 0 },
  [`programs/${GID}/mention-groups/`]: [],
  [`programs/${GID}/mention-reach/`]: {
    group_key: 'program',
    viewer_member_count: 1,
    external_stakeholder_count: 0,
  },
  [`programs/${GID}/schedule/`]: PROGRAM_SCHEDULE,
  [`projects/${PID}/blocked/`]: { project_id: PID, count: 0, blocked: [], truncated: false },
  [`projects/${PID}/burn/`]: {
    chart_type: 'burnup',
    metric: 'tasks',
    since: '2026-04-01',
    until: '2026-05-12',
    clamped: false,
    series: [],
    as_of: NOW,
    definitions: { burn_series: 'Burn.' },
  },
  [`projects/${PID}/cost/`]: PROJECT_COST,
  [`projects/${PID}/expenses/`]: PAGE,
  [`projects/${PID}/fields/`]: [],
  [`projects/${PID}/guardrail-policy/`]: {
    levels: {},
    policy_source: 'default',
    source_label: 'Default',
    acknowledged_by_team: false,
    effective_levels: {},
    server_version: 1,
  },
  [`projects/${PID}/imports/`]: PAGE,
  [`projects/${PID}/mention-groups/`]: [],
  [`projects/${PID}/monte-carlo/history/`]: { results: [], cap: 50, enabled: true },
  [`projects/${PID}/notification-preferences/`]: NOTIFICATION_PREFERENCES,
  [`projects/${PID}/roster-load/`]: {
    start: '2026-05-11',
    end: '2026-07-05',
    weeks: 8,
    people: [],
    as_of: NOW,
    definitions: {},
  },
  [`projects/${PID}/schedule/feasibility/`]: {
    project_id: PID,
    computable: true,
    code: null,
    cycle: [],
    definition: null,
    as_of: NOW,
  },
  [`projects/${PID}/sprint-health/`]: { signals: [] },
  [`projects/${PID}/status-updates/`]: PAGE,
  [`projects/${PID}/velocity/`]: {
    sprints: [],
    rolling_avg_points: null,
    rolling_stdev_points: null,
    forecast_range_low: null,
    forecast_range_high: null,
    rolling_avg_tasks: null,
    rolling_stdev_tasks: null,
    team_velocity_per_day: null,
    excluded_count: 0,
    velocity_suppressed: false,
    _provenance: {
      schema_version: 1,
      engine_version: '0.5.0',
      api_version: '0.5.0',
      input_hash: 'e2e',
      computed_at: NOW,
    },
  },
  [`projects/${PID}/views/`]: VIEW_SET,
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
  [`programs/${GID}/digest-recipients/`]: { email_ready: true, recipients: [] },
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
  [`projects/${PID}/changeset/`]: EMPTY_CHANGESET,
  [`projects/${PID}/baseline-decisions/`]: [],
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
  // The Schedule and the Grid read this only while the full task read is still in flight,
  // so without it the walk fails on whichever run is slow enough to ask.
  await page.route('**/api/v1/schedule-tasks/**', (route) => route.fulfill(list(SCHEDULE_ROWS)));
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
  await page.route(`**/api/v1/projects/${PID}/visit/`, (route) =>
    route.fulfill(json({ recorded: true })),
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

/**
 * A failed read renders an error card, and an error card walks clean. Statuses
 * are collected rather than error copy matched: every page words it differently,
 * and the card only appears once React Query has finished retrying.
 */
function trackFailedReads(page: Page): { take: () => string[] } {
  const failed = new Set<string>();
  page.on('response', (response) => {
    const { pathname, search } = new URL(response.url());
    if (pathname.startsWith('/api/v1/') && response.status() >= 400) {
      failed.add(`${response.status()} ${response.request().method()} ${pathname}${search}`);
    }
  });
  return {
    take: () => {
      const taken = [...failed].sort();
      failed.clear();
      return taken;
    },
  };
}

/** An unknown route fails no read, so it needs its own check. */
async function expectNoNotFoundPage(page: Page, where: string) {
  await expect(page.getByText('Page not found').filter({ visible: true }), where).toHaveCount(0);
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

/** Routes whose whole page is one read: they must render it and scroll it. */
const FULL_PAGE = [
  `/programs/${GID}/schedule`,
  `/programs/${GID}/backlog`,
  '/agents',
  '/settings/health/dead-letters',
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
          const reads = trackFailedReads(page);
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
          await page.waitForLoadState('networkidle');
          expect(reads.take(), `failed reads on ${path}`).toEqual([]);
          await expectNoNotFoundPage(page, path);
          await expectNothingClipped(page, path);
        });
      }

      // One test per route: a single walk over every route shares one timeout, and
      // outgrows it on a loaded CI runner without any page being slow.
      for (const path of OTHER) {
        test(`clips nothing on ${path.replace(BASE, '<project>').replace(GID, '<program>')}`, async ({
          page,
        }) => {
          const reads = trackFailedReads(page);
          await page.goto(path);
          await expect(page.getByRole('main').first()).toBeVisible();
          await page.waitForLoadState('networkidle');
          expect(reads.take(), `failed reads on ${path}`).toEqual([]);
          await expectNoNotFoundPage(page, path);
          if (FULL_PAGE.includes(path)) {
            await expect.poll(() => scrollRoom(page), { message: path }).toBeGreaterThan(0);
          }
          await expectNothingClipped(page, path);
        });
      }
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

  for (const view of ['schedule', 'grid', 'today', 'calendar', 'risk', 'settings']) {
    test(`a page that owns its scroller gives the shell nothing to scroll: ${view}`, async ({
      page,
    }) => {
      await page.goto(`${BASE}/${view}`);
      await expect(page.getByRole('main')).toBeVisible();
      await page.waitForLoadState('networkidle');
      const body = page.getByTestId('shell-scroll-body');
      await expect
        .poll(() => body.evaluate((el) => el.scrollHeight - el.clientHeight), { message: view })
        .toBeLessThanOrEqual(1);
    });
  }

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

    test('an open Unscheduled tray leaves the Schedule rows on screen', async ({ page }) => {
      await page.setViewportSize({ width: 1280, height: 480 });
      const tasks = [...TASKS, ...UNSCHEDULED];
      await setupApiMocks(page, {
        projects: [PROJECT],
        projectId: PID,
        tasks,
        statusSummary: { task_count: tasks.length },
      });
      await setupUnscheduled(page, () =>
        unscheduledAnswer({ unlinked_ids: UNSCHEDULED.map((t) => String(t.id)) }),
      );
      await page.goto(`${BASE}/schedule`);
      await page.getByRole('button', { name: /^Link or date/ }).click();
      await expect(page.getByRole('region', { name: /^Not linked/ })).toBeVisible();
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
      // The URL moves before the page does, and the old page is scrollable too.
      await expect(page.getByRole('heading', { level: 1, name: 'Preferences' })).toBeVisible();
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
