import { taskMatchBody } from './task-match';
import { setupUnscheduled } from './unscheduled';
import { TASK_CLASSIFICATION_PATH, classificationAnswer } from './classification';
import type { Page } from '@playwright/test';

import { installSchemaGuard } from './schema-guard';

/**
 * Shared Playwright API mocks — kills preview-proxy `ECONNREFUSED` log noise
 * and removes ~50 lines of boilerplate per spec. See ./README.md for the
 * pattern.
 *
 * Call order in a spec's beforeEach (or shared setup helper):
 *   await setupAuth(page);
 *   await setupCatchAll(page);          // catch-all 404 — register FIRST
 *   await setupApiMocks(page, {...});   // common auxiliaries — overrides catchall
 *   // (test-specific page.route(...) calls come later in the test body)
 *
 * Playwright matches routes in REVERSE registration order — last-registered
 * wins. Tests calling page.route(...) inside the test body will override
 * setupApiMocks defaults for those URLs.
 */

// -----------------------------------------------------------------------------
// Fixture types — minimal shapes; tests pass exactly what they need.
// -----------------------------------------------------------------------------

export interface ProjectFixture {
  id: string;
  name: string;
  description?: string;
  start_date?: string;
  // Nullable: a project that inherits its calendar serializes `calendar: null`.
  calendar?: string | null;
  agile_features?: boolean;
  [key: string]: unknown;
}

export interface BoardColumnConfig {
  status: string;
  label: string;
  visible: boolean;
  wip_limit: number | null;
  color: string;
  /** Named lanes inside this column (#2967). Absent = one implicit lane. */
  lanes?: { key: string; label: string; wip_limit: number | null }[];
}

export interface UserFixture {
  id: string;
  username: string;
  display_name: string;
  initials: string;
  email: string;
  [key: string]: unknown;
}

export interface OverviewFixture {
  schedule_health: 'unknown' | 'on_track' | 'at_risk' | 'critical';
  spi: number | null;
  tasks_late_count: number;
  critical_task_count: number;
  total_tasks: number;
  complete_tasks: number;
  next_milestone: unknown;
  team_utilization_pct: number | null;
  owner_name: string | null;
  start_date: string;
}

export interface StatusSummaryFixture {
  task_count: number;
  /**
   * The server's health band (#3501). It folds in the manual `Project.health`
   * override, so it is NOT derivable from the two counts below — a spec that
   * wants the shell chip to read a word must set this, not the counts.
   */
  health_band: 'on_track' | 'at_risk' | 'critical' | 'not_computable';
  /**
   * Which of the server's two branches produced `health_band` (#3525):
   * `'reported'` = the PM set `Project.health` by hand, `'derived'` = it fell
   * through to the counts. The shell chip's popover renders a provenance row
   * naming the report — and a route to it — only under `'reported'`.
   *
   * A spec CANNOT get this by setting the band against the counts: the source is
   * which branch ran, not whether the outcome differs. A reported band that
   * happens to agree with the counts is still `'reported'`.
   */
  health_band_source: 'reported' | 'derived';
  /** What the band stands on (ADR-1464); the popover's evidence block needs both. */
  band_basis?: 'p80_vs_commitment' | 'float_counts';
  engine_band?: 'on_track' | 'at_risk' | 'critical' | 'not_computable';
  health_reason?: 'no_commitment' | 'no_forecast' | null;
  health_reported_at?: string | null;
  health_report_note?: string;
  derivation?: Record<string, unknown>;
  monte_carlo_p80: string | null;
  at_risk_count: number;
  critical_count: number;
  at_risk_tasks: unknown[];
  critical_tasks: unknown[];
  last_saved: string | null;
  recalculated_at: string | null;
  /** Live tasks flagged blocked (ADR-1314). Absent from payloads that predate it. */
  blocked_count?: number;
}

/**
 * Server-side `Role(n).label` copy, mirrored so a spec that overrides `selfRole`
 * still gets the role line the rail identity block renders (#1919). The server
 * owns this copy — never reformat the ordinal client-side.
 */
const SELF_ROLE_LABEL: Record<number, string> = {
  1: 'Viewer',
  100: 'Member',
  200: 'Scheduler',
  300: 'Project Manager',
  400: 'Owner',
};

export interface ApiMockOptions {
  /** Project list returned by GET /projects/. Defaults to a single generic project. */
  projects?: ProjectFixture[];
  /** Project ID for project-scoped mocks. Defaults to projects[0].id. */
  projectId?: string;
  /** Project tasks returned by GET /tasks/. Defaults to []. */
  tasks?: unknown[];
  /** Dependencies returned by GET /dependencies/. Defaults to []. */
  dependencies?: unknown[];
  /** Project members returned by GET /projects/{id}/members/. Defaults to a single Admin row. */
  members?: unknown[];
  /**
   * The caller's OWN role, as served to `?self=true` — i.e. the one input every
   * client-side role gate reads (`useCurrentUserRole`). Defaults to 300 (Admin).
   *
   * This is deliberately separate from `members` above. The `?self=true` branch
   * used to return a hardcoded Admin row and ignore `members` entirely, so every
   * role-gated control in the app rendered at Admin in every spec and a
   * "a Viewer cannot do X" assertion was not expressible end-to-end (found
   * while writing the #3143 spec). Defaulting to 300 keeps all existing specs
   * on exactly the behaviour they were written against; only a spec that opts
   * in by passing `selfRole` sees anything different.
   */
  selfRole?: number;
  /** Risks returned by GET /projects/{id}/risks/. Defaults to []. */
  risks?: Record<string, unknown>[];
  /** Board column config returned by GET /projects/{id}/board-config/. Defaults to the canonical 5-column set. */
  boardConfig?: { columns: BoardColumnConfig[] };
  /** Saved board views. Defaults to []. */
  boardViews?: unknown[];
  /** /me payload. Defaults to a generic e2e-user row. */
  user?: UserFixture;
  /** /projects/{id}/overview/ payload. Defaults to an empty unknown-health overview. */
  overview?: Partial<OverviewFixture>;
  /** /projects/{id}/status-summary/ payload. */
  statusSummary?: Partial<StatusSummaryFixture>;
  /** Edition flag returned by /edition/. Defaults to 'community'. */
  edition?: 'community' | 'enterprise';
  /**
   * Read-only demo mode on `/edition/` (ADR-1197, #3926). Defaults to `false`, so
   * every existing spec keeps the normal-install behaviour it was written against.
   */
  demoReadOnly?: boolean;
  /** Published demo credential on `/edition/`. Defaults to `null` (no credential). */
  demoLoginHint?: { username: string; password: string } | null;
  /**
   * Reset cadence cron expression on `/edition/` (#4152). Defaults to `null` — the
   * demo explainer's reset line renders nothing when a spec does not opt in.
   */
  demoResetSchedule?: string | null;
}

// -----------------------------------------------------------------------------
// Defaults
// -----------------------------------------------------------------------------

const DEFAULT_PROJECT: ProjectFixture = {
  id: 'e2e-project-00000000-0000-0000-0000-000000000001',
  name: 'E2E Test Project',
  description: '',
  start_date: '2026-01-01',
  calendar: 'default',
  // Resolved attachment policy (ADR-0153, #976) — the task drawer reads these to
  // gate the "+ Attach file" control and mirror the allowed-type set. Default to
  // uploads-enabled with the system seed allow-list so existing upload specs pass;
  // specs exercising the disabled state override `projects`.
  effective_attachments_enabled: true,
  effective_allowed_attachment_types: [
    'application/pdf',
    'image/jpeg',
    'image/png',
    'image/webp',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'text/csv',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  ],
  // Duration-change percent policy (ADR-0151, issue 1254) — the schedule reads the
  // resolved value to decide whether to prompt on a duration edit. Default to the
  // no-op 'keep' so existing schedule specs behave as before.
  task_duration_change_percent_policy: null,
  effective_task_duration_change_percent_policy: 'keep',
  inherited_task_duration_change_percent_policy: 'keep',
};

export const DEFAULT_USER: UserFixture = {
  id: 'e2e-user',
  username: 'e2euser',
  display_name: 'E2E User',
  initials: 'EU',
  email: 'e2e@example.com',
  // Role-based landing (ADR-0129). Default to a concrete preference so the
  // first-login prompt stays hidden in unrelated specs; RootRedirect resolves
  // `/` to My Work via landing.path. Specs that exercise landing override `user`.
  default_landing: 'my_work',
  landing: { intent: 'my_work', path: '/me/work', resolved_by: 'preference' },
  // Per-user nav visibility (ADR-0139) — empty so specs see the full methodology
  // nav by default; the customize-views spec overrides `user` to hide views.
  hidden_views: [],
  // Role-context lens (issue 1263, ADR-0162) — neutral default so the project
  // index redirects to Today and the rail keeps canonical band order; the
  // role-context spec overrides `user` to exercise the PM / Scrum Master lenses.
  role_context: 'unified',
  // Admin+ in at least one project (ADR-0122). Declared on `MeSerializer`, so a
  // payload omitting it was never representable — and since #3350
  // `RequireAdminSettings` no longer admits on a verdict-less /auth/me, so a
  // fixture without it renders `QueryErrorState` instead of the page on any route
  // that guard wraps (`/programs/:id/settings`, `/settings/observability`,
  // `/settings/health/*`). No spec on this default reaches one today; it is set
  // here so the next one that does gets its page rather than a mysterious error
  // state. A spec exercising the refusal sets `can_access_admin_settings: false`
  // on its own `user` fixture, which wins.
  can_access_admin_settings: true,
};

const DEFAULT_BOARD_CONFIG = {
  columns: [
    { status: 'BACKLOG', label: 'Backlog', visible: true, wip_limit: null, color: '#94A3B8' },
    { status: 'NOT_STARTED', label: 'To Do', visible: true, wip_limit: null, color: '#64748B' },
    { status: 'IN_PROGRESS', label: 'In Progress', visible: true, wip_limit: 5, color: '#3B82F6' },
    { status: 'REVIEW', label: 'Review', visible: true, wip_limit: 3, color: '#A855F7' },
    { status: 'COMPLETE', label: 'Done', visible: true, wip_limit: null, color: '#22C55E' },
  ],
};

const DEFAULT_OVERVIEW: OverviewFixture = {
  schedule_health: 'unknown',
  spi: null,
  tasks_late_count: 0,
  critical_task_count: 0,
  total_tasks: 0,
  complete_tasks: 0,
  next_milestone: null,
  team_utilization_pct: null,
  owner_name: null,
  start_date: '2026-01-01',
};

const DEFAULT_STATUS_SUMMARY: StatusSummaryFixture = {
  task_count: 0,
  health_band: 'on_track',
  // 'derived' by default: 'reported' would put a provenance row in the popover of
  // every spec that mounts the shell, so a spec asserting the row's ABSENCE would
  // pass for the wrong reason and one asserting its presence would never have to
  // ask for it.
  health_band_source: 'derived',
  monte_carlo_p80: null,
  at_risk_count: 0,
  critical_count: 0,
  at_risk_tasks: [],
  critical_tasks: [],
  last_saved: null,
  recalculated_at: null,
};

// -----------------------------------------------------------------------------
// Helpers
// -----------------------------------------------------------------------------

function jsonResponse(body: unknown, status = 200) {
  return {
    status,
    contentType: 'application/json',
    body: JSON.stringify(body),
  };
}

function paginated(results: unknown[]) {
  return { count: results.length, next: null, previous: null, results };
}

// -----------------------------------------------------------------------------
// Public API
// -----------------------------------------------------------------------------

/** `GET /projects/{id}/changeset/` with nothing open and no active baseline. */
export const EMPTY_CHANGESET = {
  project_id: '00000000-0000-4000-8000-000000000001',
  open_count: 0,
  unreasoned_count: 0,
  reasoned_count: 0,
  active_baseline: null,
  active_baseline_name: null,
  active_baseline_working_days: null,
  active_baseline_hours_per_day: null,
  finish_baseline: null,
  finish_current: null,
  net_delta_days: null,
  last_kept_at: null,
  entries_since_kept: 0,
  entries: [],
  _provenance: { engine_version: 'e2e', input_hash: 'e2e', computed_at: '2026-11-24T15:22:00Z' },
};

/**
 * Register a final fallthrough route that returns 404 for any /api/v1/* request
 * not matched by a more-specific handler. Without this, unmocked endpoints fall
 * through to the `vite preview` proxy, which the mocked configs point at an
 * address nothing answers on (`UNANSWERED_API_URL`), and produce ECONNREFUSED
 * log noise.
 *
 * Register BEFORE setupApiMocks so more-specific routes win.
 */
export async function setupCatchAll(page: Page): Promise<void> {
  // Bind every mock this page will register to docs/api/openapi.json (#3440).
  // This is the FIRST thing setupCatchAll does, and it is here rather than in
  // setupApiMocks for one reason: `lint:e2e-catchall` already requires every
  // API-mocking spec to call setupCatchAll, so installing the guard here makes
  // the schema binding as universal as the catch-all itself — including the
  // ~290 specs whose payloads are inlined in the spec body and never pass
  // through a fixture. See fixtures/schema-guard.ts for why it patches
  // page.route instead of exposing an opt-in helper.
  installSchemaGuard(page);
  await page.route('**/api/v1/**', async (route) => {
    const req = route.request();
    console.warn(`[e2e mock] unmocked ${req.method()} ${req.url()} → 404`);
    await route.fulfill(
      jsonResponse(
        { detail: 'unmocked in test — add to setupApiMocks options or add a per-spec page.route' },
        404,
      ),
    );
  });
  // The sign-in page polls the public liveness probe and says so when nothing answers.
  // Default it to answering, so a spec that lands on /login shows the ordinary form.
  await page.route('**/api/v1/health/', (route) =>
    route.fulfill(jsonResponse({ status: 'ok' }, 200)),
  );
  // ADR-0401/#1941: the My Work "my projects" health summary (a bare array) is
  // fetched on every /me/work render. Default it to empty here — registered AFTER
  // the catch-all so it wins — so specs that render My Work don't 404 into a flaky
  // health-summary error card. Specs testing the summary override this route. The
  // trailing `**` matters: the delivery home asks with `?include_sprint_state=true`.
  await page.route('**/api/v1/projects/health-summary/**', (route) =>
    route.fulfill(jsonResponse([], 200)),
  );
  // The Work page reads each program's own band (ADR-1464). An empty page, so a spec that
  // opens it without caring about health shows no badge and no error.
  await page.route('**/api/v1/programs/health-summary/', (route) =>
    route.fulfill(jsonResponse({ count: 0, next: null, previous: null, results: [] }, 200)),
  );
  // The rail's Pinned band reads this on every render (#2390). Default it to an
  // empty list rather than letting the catch-all 404 it: a 404 puts the band in
  // its "Couldn't load pins" error state in every spec that renders the rail off
  // a project, which is both noise and a false failure signal. Specs that need
  // seeded pins call `setupPinned` AFTER this so their route wins.
  await page.route('**/api/v1/me/pinned/', (route) => route.fulfill(jsonResponse([], 200)));
  // The cross-project slip badge reads this on the sprint header, board and program
  // schedule (#1118). Default to no conflicts, or the catch-all 404 draws its error state.
  await page.route('**/api/v1/slip-conflicts/**', (route) =>
    route.fulfill(jsonResponse({ count: 0, next: null, previous: null, results: [] }, 200)),
  );
  // The methodology provenance line under each settings control (#3297), and the drafts
  // read behind the split-program review (#1276). Both are objects, so the list-shaped
  // catch-all would render them as failed or malformed reads.
  for (const scope of ['projects/*', 'programs/*', 'workspace']) {
    await page.route(`**/api/v1/${scope}/methodology-provenance/`, (route) =>
      route.fulfill(jsonResponse({ set_at: null, set_by: null }, 200)),
    );
  }
  await page.route('**/api/v1/programs/*/split-drafts/', (route) =>
    route.fulfill(jsonResponse({ projects: [], hidden_count: 0 }, 200)),
  );
  // Every open task drawer and task page reads this (#3300). `setupTaskStore` answers it
  // from the store's own rows.
  await page.route(TASK_CLASSIFICATION_PATH, (route) =>
    route.fulfill(jsonResponse(classificationAnswer([], '', new URLSearchParams()), 200)),
  );
  // Every Schedule render reads this (#2986). Default: nothing unscheduled, so no strip.
  // A spec about the strip calls `setupUnscheduled` after this.
  await setupUnscheduled(page);
  // Settings mounts every section, Baselines included, so each settings spec reads these two
  // (#4813). Defaults: a plan with no baseline and no open change, and an empty trail.
  await page.route('**/api/v1/projects/*/changeset/', (route) =>
    route.fulfill(jsonResponse(EMPTY_CHANGESET, 200)),
  );
  await page.route('**/api/v1/projects/*/baseline-decisions/', (route) =>
    route.fulfill(jsonResponse([], 200)),
  );
  // The project header reads which forecast leads (ADR-1485 D4) on every page of shell v2.
  // Default to the schedule's, which needs no further read.
  await page.route('**/api/v1/projects/*/forecast/', (route) =>
    route.fulfill(
      jsonResponse({
        velocity: {
          sprints: [],
          rolling_avg_points: null,
          rolling_stdev_points: null,
          forecast_range_low: null,
          forecast_range_high: null,
          rolling_avg_tasks: null,
          rolling_stdev_tasks: null,
          team_velocity_per_day: null,
          excluded_count: 0,
        },
        remaining_committed_points: 0,
        sprints_to_complete_low: null,
        sprints_to_complete_high: null,
        milestones: [],
        milestone_confidence: [],
        headline_forecast_kind: 'cpm_monte_carlo',
        headline_forecast_reason: 'no_sprints',
      }),
    ),
  );
  await setupIdentityResolver(page);
}

/**
 * Fields only `ProjectDetailSerializer` sends — `GET /projects/{id}/`. The list
 * action uses the lighter `ProjectSerializer`, so a fixture object shared by both
 * routes has to shed these on the list side.
 */
const PROJECT_DETAIL_ONLY_KEYS = new Set([
  'program_detail',
  'is_sample',
  'recalculated_at',
  'scheduling_calendar',
  'my_facets',
  'retired_key_count',
  'unresolved_assignee_count',
  'start_floor',
]);

/** Project a detail-shaped project fixture down to its `GET /projects/` row. */
export function toListProject<T extends object>(project: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(project).filter(([key]) => !PROJECT_DETAIL_ONLY_KEYS.has(key)),
  ) as Partial<T>;
}

/**
 * Default `GET /resolve/` (ADR-1237 §5): echo the ref back as the object's id.
 *
 * The app now treats a non-UUID route segment as a KEY and resolves it before
 * rendering, and most fixtures use readable non-UUID ids (`proj-1`,
 * `e2e-project-…`) that were never meant as keys. Echoing the ref makes each such
 * id resolve to itself — a keyless object addressed by its id — so those specs
 * keep exercising the page they were written for instead of the not-found state.
 *
 * It does NOT stand in for key behavior: a fixture whose project/program carries a
 * `code` still has its URL rewritten to that key by the app (from the cached
 * detail, no request), and `e2e/project-keys.spec.ts` registers real resolver
 * answers — including the 404 — AFTER this, so they win.
 */
export async function setupIdentityResolver(page: Page): Promise<void> {
  await page.route(/\/api\/v1\/resolve\/(\?|$)/, (route) => {
    const url = new URL(route.request().url());
    const kind = url.searchParams.get('kind') === 'program' ? 'program' : 'project';
    const ref = url.searchParams.get('ref') ?? '';
    return route.fulfill(
      jsonResponse(
        {
          type: kind,
          id: ref,
          project_id: kind === 'project' ? ref : null,
          program_id: kind === 'program' ? ref : null,
          key: null,
          canonical_ref: ref,
        },
        200,
      ),
    );
  });
}

/** One entry of `GET /me/pinned/` — the merged project+program wire shape. */
export interface PinnedFixture {
  kind: 'project' | 'program';
  id: string;
  name: string;
  code?: string | null;
  program_id?: string | null;
  program_name?: string | null;
  pinned_at?: string;
}

/**
 * Seed the caller's pinned items (#2390).
 *
 * Pins moved from localStorage to the server, so a spec that needs the rail's
 * Pinned band populated mocks this endpoint instead of calling
 * `page.addInitScript` to write `trueppm.rail.pinned`.
 */
export async function setupPinned(page: Page, items: PinnedFixture[]): Promise<void> {
  await page.route('**/api/v1/me/pinned/', (route) =>
    route.fulfill(
      jsonResponse(
        items.map((i) => ({
          code: null,
          program_id: null,
          program_name: null,
          pinned_at: '2026-01-01T00:00:00Z',
          ...i,
        })),
        200,
      ),
    ),
  );
}

/**
 * Register the common auxiliary endpoint mocks. Sensible defaults; pass
 * `opts` to override the test-specific ones (projects, tasks, board config,
 * etc.). Tests can also call additional `page.route(...)` AFTER this to win
 * for specific URLs (last-registered wins).
 */
export async function setupApiMocks(page: Page, opts: ApiMockOptions = {}): Promise<void> {
  // `can_author` (ADR-0773 §(d), #3034) is the Designer's authoring gate: the
  // Schedule and the Grid render their authoring apparatus only when the server
  // says yes. It is defaulted on here rather than added to DEFAULT_PROJECT
  // because most specs pass their OWN `projects` array, which replaces the
  // default wholesale — without this every one of them would silently drop to
  // read-only and fail on a missing control, for a reason nothing in the spec
  // names. A spec exercising the refusal sets `can_author: false` on its
  // fixture and that wins, because the spread is second.
  // `can_undo_batch_operations` (web rule 373(d), #3357) is defaulted here for the
  // same reason and with the opposite polarity of consequence: it drives a
  // *disclosure*, so a spec that silently dropped to `undefined` would render no
  // note and its absence assertions would pass vacuously. Defaulting it to `true`
  // keeps every existing spec on the caller it was written against (an Admin, who
  // sees no note) and makes the refusal something a spec has to ask for by putting
  // `can_undo_batch_operations: false` on its own fixture — the spread is second,
  // so that wins.
  // `can_subscribe_live` (#4375) gates whether ProjectShell dials the project
  // WebSocket at all. Defaulted on so every existing spec keeps the Member+ caller
  // it was written against (socket dialed, as before); a Viewer spec sets
  // `can_subscribe_live: false` on its own fixture.
  const projects = (opts.projects ?? [DEFAULT_PROJECT]).map((p) => ({
    can_author: true,
    can_undo_batch_operations: true,
    can_subscribe_live: true,
    default_delivery_mode: 'waterfall',
    default_governance_class: 'flow',
    ...p,
  }));
  const projectId = opts.projectId ?? projects[0].id;
  const user = opts.user ?? DEFAULT_USER;
  const overview: OverviewFixture = { ...DEFAULT_OVERVIEW, ...opts.overview };
  const statusSummary: StatusSummaryFixture = { ...DEFAULT_STATUS_SUMMARY, ...opts.statusSummary };
  const boardConfig = opts.boardConfig ?? DEFAULT_BOARD_CONFIG;

  // ----- Global (non-project-scoped) -----
  await page.route('**/api/v1/edition/', (route) =>
    route.fulfill(
      jsonResponse({
        edition: opts.edition ?? 'community',
        demo_read_only: opts.demoReadOnly ?? false,
        demo_login_hint: opts.demoLoginHint ?? null,
        demo_reset_schedule: opts.demoResetSchedule ?? null,
      }),
    ),
  );
  await page.route('**/api/v1/auth/me/', (route) => route.fulfill(jsonResponse(user)));
  await page.route('**/api/v1/calendars/', (route) => route.fulfill(jsonResponse(paginated([]))));
  // No baselines by default (#3748). The Schedule's Read → Author gate asks
  // whenever this read is unsettled, and the catch-all's 404 is unsettled — so
  // without a default every spec that toggles into Author meets a confirm it
  // never asked for. A spec that needs a baseline registers its own route after
  // this call, which takes precedence.
  await page.route('**/api/v1/projects/*/baselines/', (route) =>
    route.fulfill(jsonResponse(paginated([]))),
  );
  // WebSocket connection ticket (ADR-0141, #818). The project socket mints a
  // single-use ticket via this POST before opening; without the mock it
  // 404s through setupCatchAll and the socket never opens (connection pill never
  // goes Live). The value is irrelevant — page.routeWebSocket matches on path.
  await page.route('**/api/v1/ws/ticket/', (route) =>
    route.fulfill(jsonResponse({ ticket: 'e2e-ticket', expires_in: 30 })),
  );
  // NotificationBell (TopBar, mounted on every project route) polls this every
  // 30s. Default to empty so every spec touching a routed page doesn't fall
  // through setupCatchAll → 404 → TanStack retry, which under high Playwright
  // worker counts pushes spec timeouts past the 10s threshold. Per-spec
  // page.route(...) overrides still win (last-registered).
  await page.route('**/api/v1/me/notifications/**', (route) =>
    route.fulfill(jsonResponse(paginated([]))),
  );
  // Cross-team "current sprint" lens (#1594) — the health popover sprint row and
  // the ⌘K sprint action (relocated in #1680) read this on every routed page, so
  // default to an empty list. Specs exercising the jump override with page.route(...).
  await page.route('**/api/v1/me/active-sprints/', (route) => route.fulfill(jsonResponse([])));

  // Recently-visited projects (#1557) — the ⌘K "Recent" group reads this whenever
  // the palette is opened cold. Returns a PLAIN ARRAY (not a paginated envelope);
  // default to empty. Specs exercising Recent override with page.route(...).
  await page.route('**/api/v1/me/recent-projects/**', (route) => route.fulfill(jsonResponse([])));

  // Global Epic/Story omni-search (#2103) — the ⌘K palette's epic/story tier reads
  // this on a typed query. Returns the standard PAGINATED envelope; default to an
  // empty page. Specs exercising the tier override with page.route(...). Declared
  // explicitly (not left to the catch-all) so a data-driven palette query resolves
  // to the real {count,results} shape the hook expects.
  await page.route('**/api/v1/me/search/**', (route) => route.fulfill(jsonResponse(paginated([]))));

  // ----- Project list -----
  await page.route('**/api/v1/projects/', (route) =>
    route.fulfill(jsonResponse(paginated(projects.map(toListProject)))),
  );

  // ----- Project-scoped (any project id, glob) -----
  // Registered with a wildcard so multiple project IDs in one test still match.
  await page.route('**/api/v1/projects/*/presence/', (route) => route.fulfill(jsonResponse([])));
  // The board reads phases for its rail colors (#5210); no saved phases by default.
  await page.route('**/api/v1/projects/*/phases/', (route) => route.fulfill(jsonResponse([])));
  await page.route('**/api/v1/projects/*/attention/', (route) =>
    route.fulfill(jsonResponse({ items: [] })),
  );
  await page.route('**/api/v1/projects/*/my-tasks/', (route) =>
    route.fulfill(jsonResponse({ tasks: [] })),
  );
  await page.route('**/api/v1/projects/*/resource-allocation/**', (route) =>
    route.fulfill(
      jsonResponse({
        project_id: projectId,
        window_start: '2026-01-01',
        window_end: '2026-03-01',
        resources: [],
        resource_count: 0,
        truncated: false,
      }),
    ),
  );
  await page.route('**/api/v1/monte-carlo/**', (route) =>
    route.fulfill(jsonResponse({ runs: 0, p50: null, p80: null, p95: null, buckets: [] })),
  );
  // Wave-7 unified Monte Carlo data path — a separate per-project endpoint.
  // Schema-valid "no committed tasks to anchor on" run (#3680): p50/p80/p95 and
  // cpm_finish are genuinely nullable on a persisted/cached MonteCarloRun for
  // that reason, but `last_run_at` is not — the server only ever returns 200 for
  // a run that actually happened (no run at all is a 404, see
  // useMonteCarloResult), so a null there would violate the declared schema. Key
  // names match the real payload (`histogram_buckets`/`confidence_curve`/
  // `sensitivity`, not the old placeholder `buckets`).
  await page.route('**/api/v1/projects/*/monte-carlo/latest/', (route) =>
    route.fulfill(
      jsonResponse({
        project_id: projectId,
        runs: 0,
        p50: null,
        p80: null,
        p95: null,
        cpm_finish: null,
        delta_vs_cpm: { p50: null, p80: null, p95: null },
        confidence_curve: [],
        histogram_buckets: [],
        sensitivity: [],
        forecast_diagnostic: null,
        last_run_at: '2026-01-01T00:00:00Z',
        status_date: null,
        // The server always states the premium state explicitly rather than omitting
        // the key (#2531). `not_run` matches this fixture's `runs: 0`, and stating it
        // keeps the shell's added-time row on the same code path it takes in
        // production instead of the absent-key fallback.
        risk_premium_state: 'not_run',
        // Likewise for forecast freshness (#3140): the server states it on every
        // branch and never omits the key. `current` is the value that withholds the
        // forecast bar's Rerun button, so stating it keeps every spec that merely
        // *passes through* the Schedule view on the same rendering path production
        // takes. Omitting it would map to `unknown` — correctly, since a client that
        // cannot tell must not claim the forecast is fine — and quietly add a Rerun
        // button to ~90 specs that never mention forecasting.
        forecast_staleness: 'current',
        plan_version: 1,
        plan_version_current: 1,
        risk_premium_days: null,
        risk_premium_ratio: null,
        risk_premium_band: null,
        risk_premium_as_of: null,
        risk_premium_reason: null,
        risk_premium_cpm_finish: null,
        risk_premium_p80: null,
      }),
    ),
  );

  // ----- Project-scoped (specific project id) -----
  // GET /projects/{id}/ — project detail. Returned from the projects list above
  // for the matching id; many components fetch this directly too.
  await page.route(`**/api/v1/projects/${projectId}/`, (route) => {
    if (route.request().method() === 'GET') {
      const project = projects.find((p) => p.id === projectId) ?? projects[0];
      return route.fulfill(jsonResponse(project));
    }
    return route.continue();
  });
  await page.route(`**/api/v1/projects/${projectId}/overview/`, (route) =>
    route.fulfill(jsonResponse(overview)),
  );
  // Backlog forecast (#487) — default to warming-up so board/overview specs that
  // don't set their own forecast don't fall through to a 404→retry. Per-spec
  // page.route(...) overrides still win.
  await page.route(`**/api/v1/projects/${projectId}/sprint-forecast/`, (route) =>
    route.fulfill(
      jsonResponse({
        status: 'warming_up',
        remaining_points: 0,
        remaining_count: null,
        sample_count: 0,
        p50_sprints: null,
        p80_sprints: null,
        p50_date: null,
        p80_date: null,
        p95_date: null,
        basis: 'monte_carlo',
        forecast_basis: 'velocity',
        velocity_suppressed: false,
        horizon_saturated: null,
      }),
    ),
  );
  // Flow analytics (ADR-0130 D1) — default to suppressed so the board's
  // collapsed-by-default panel never trips the 401-guard catch-all if expanded.
  await page.route(`**/api/v1/projects/${projectId}/flow-metrics/**`, (route) =>
    route.fulfill(
      jsonResponse({
        window_days: 90,
        since: '2026-05-01',
        until: '2026-07-30',
        cycle_time: { p50: null, p80: null, p95: null },
        lead_time: { p50: null, p80: null, p95: null },
        cfd: [],
        throughput: [],
        data_integrity: {
          bulk_moved_count: 0,
          backdated_count: 0,
          missing_transition_count: 0,
        },
        flow_metrics_suppressed: false,
      }),
    ),
  );
  await page.route(`**/api/v1/projects/${projectId}/status-summary/`, (route) =>
    route.fulfill(jsonResponse(statusSummary)),
  );
  await page.route(`**/api/v1/projects/${projectId}/members/**`, (route) => {
    if (route.request().method() === 'GET') {
      const url = new URL(route.request().url());
      // ?self=true returns just the caller's membership row — still a list (the
      // backend filters the queryset but serializes many=True). useCurrentUserRole()
      // reads res.data[0]; a bare object left role null and hid every role-gated
      // write control (#1046). role_label mirrors the server's Role(300).label
      // ("Project Manager") — the rail identity block's role line reads it off
      // this same row (#1919).
      if (url.searchParams.get('self') === 'true') {
        const selfRole = opts.selfRole ?? 300;
        return route.fulfill(
          jsonResponse([
            {
              id: 'mem-self',
              role: selfRole,
              role_label: SELF_ROLE_LABEL[selfRole] ?? 'Project Manager',
              user: user.id,
            },
          ]),
        );
      }
      return route.fulfill(jsonResponse(opts.members ?? [{ id: 'mem-admin', role: 300 }]));
    }
    return route.continue();
  });
  await page.route(`**/api/v1/projects/${projectId}/risks/**`, (route) => {
    // Inject the server-owned display ids (#929) so fixtures that predate them
    // still render a valid R-NNN id / matrix badge instead of blank/"?".
    // Explicit fixture values win; the index-based fallback mirrors the API's
    // contiguous decimal sequence.
    const risks = (opts.risks ?? []).map((r, i) => {
      const display = `R-${String(i + 1).padStart(3, '0')}`;
      return { short_id_display: display, qualified_id: display, ...r };
    });
    return route.fulfill(jsonResponse(paginated(risks)));
  });
  await page.route(`**/api/v1/projects/${projectId}/board-config/`, (route) => {
    if (route.request().method() === 'PUT') {
      const body = route.request().postDataJSON() as { columns: unknown[] };
      return route.fulfill(jsonResponse({ columns: body.columns }));
    }
    return route.fulfill(jsonResponse(boardConfig));
  });
  await page.route(`**/api/v1/projects/${projectId}/board-views/`, (route) => {
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON() as { name: string; config: unknown };
      return route.fulfill(
        jsonResponse(
          {
            id: 'sv-e2e-1',
            name: body.name,
            config: body.config,
            created_by: 1,
            server_version: 1,
            created_at: '2026-01-01T00:00:00Z',
            updated_at: '2026-01-01T00:00:00Z',
          },
          201,
        ),
      );
    }
    return route.fulfill(jsonResponse(opts.boardViews ?? []));
  });

  // ----- Tasks + dependencies (default-only — most tests override) -----
  await page.route('**/api/v1/tasks/**', (route) => {
    if (route.request().method() === 'GET') {
      const rows = (opts.tasks ?? []) as Record<string, unknown>[];
      return route.fulfill(
        jsonResponse(taskMatchBody(route.request().url(), rows) ?? paginated(rows)),
      );
    }
    return route.continue();
  });
  // Registered AFTER the generic tasks/** route above so it wins (last route
  // registered is matched first): /tasks/search/ is a slim, non-paginated array
  // (BoardCardSearchResult[] per the schema), not the paginated {count,results}
  // shape the generic tasks/** route serves. A spec that needs real search
  // matches (e.g. board-find-and-fit.spec.ts) still overrides this by
  // registering its own route after setupApiMocks runs.
  await page.route('**/api/v1/tasks/search/**', (route) => {
    if (route.request().method() === 'GET') {
      return route.fulfill(jsonResponse([]));
    }
    return route.continue();
  });
  await page.route('**/api/v1/dependencies/**', (route) =>
    route.fulfill(jsonResponse(paginated(opts.dependencies ?? []))),
  );

  // ----- Auxiliaries surfaced by TaskFormModal (#305) and related -----
  await page.route(`**/api/v1/projects/${projectId}/sprints/**`, (route) =>
    route.fulfill(jsonResponse(paginated([]))),
  );
  // Live retro board + team-health pulse (ADR-0117). The retro panel fires these
  // on mount for any ACTIVE/COMPLETED sprint, so every sprints-view spec needs a
  // safe default: empty board, no own response, GATED trend (renders the
  // private-pulse wall — no data leaks). Specs that exercise the board override
  // these with their own page.route(...) after setup.
  await page.route(/\/api\/v1\/sprints\/.*\/retro-board\//, (route) =>
    route.fulfill(
      jsonResponse({
        columns: [
          { key: 'went_well', label: 'What went well' },
          { key: 'to_improve', label: 'What to improve' },
          { key: 'ideas', label: 'Ideas & discussion' },
        ],
        items: [],
      }),
    ),
  );
  await page.route(/\/api\/v1\/sprints\/.*\/pulse-trend\//, (route) =>
    route.fulfill(jsonResponse({ gated: true })),
  );
  await page.route(/\/api\/v1\/sprints\/.*\/pulse\//, (route) =>
    route.fulfill({ status: 204, body: '' }),
  );
  // Daily standup delta (ADR-0119) — the active-sprint view fires this on mount;
  // default to an empty delta so every sprints-view spec gets a clean "nothing
  // changed" panel rather than a 404-retry storm.
  await page.route(/\/api\/v1\/sprints\/.*\/daily-delta\//, (route) =>
    route.fulfill(
      jsonResponse({
        sprint_id: 'sp',
        since: '',
        until: '',
        task_changes: [],
        scope_added: [],
        new_blockers: [],
        burndown_delta: null,
        per_actor: [],
      }),
    ),
  );
  // Per-task history endpoint — paginated, opens via the modal "Last edited by" footer.
  await page.route(`**/api/v1/projects/${projectId}/tasks/*/history/**`, (route) =>
    route.fulfill(jsonResponse({ count: 0, next: null, previous: null, results: [] })),
  );
  // Task notes (#740, ADR-0143). The Notes section is the FIRST section on the
  // Activity tab (priority 480, ahead of Comments at 500), so it auto-expands and
  // fires this GET whenever a spec opens that tab. Default to empty so unrelated
  // Activity-tab specs don't fall through setupCatchAll → 404 → "Couldn't load
  // notes" alert + TanStack retry storm (the #1190 flake class). Per-spec
  // page.route(...) overrides still win (last-registered).
  await page.route('**/api/v1/projects/*/tasks/*/notes/**', (route) => {
    if (route.request().method() === 'GET') {
      return route.fulfill(jsonResponse(paginated([])));
    }
    return route.continue();
  });
  // Project resource pool — populates the assignees editor.
  await page.route('**/api/v1/project-resources/**', (route) =>
    route.fulfill(jsonResponse(paginated([]))),
  );
  // Task-resource assignments — read + write surface used by TaskFormModal.
  await page.route('**/api/v1/task-resources/**', (route) => {
    if (route.request().method() === 'GET') {
      return route.fulfill(jsonResponse(paginated([])));
    }
    return route.continue();
  });
}
