import type { Page } from './coverage';
import { DEFAULT_USER, setupApiMocks, setupCatchAll } from './api-mocks';
import { setupAuth } from './auth';

/**
 * The server side of first-run setup, for specs that walk its stages. Stateful wherever the
 * page reads back what it wrote: the setup stage, the workspace, and what a start created.
 */

export const PID = '11111111-2222-4333-8444-555555555555';
const TPL = '22222222-3333-4444-8555-666666666666';
const PROGRAM_ID = '55555555-6666-4777-8888-999999999999';
const APP = '33333333-4444-4555-8666-777777777777';
const ISO = '2026-12-24T00:00:00Z';

const pj = (data: unknown, status = 200) => ({
  status,
  contentType: 'application/json',
  body: JSON.stringify(data),
});

const SAMPLE_TASK_DEFAULTS = {
  early_start: '2027-01-04',
  early_finish: '2027-01-08',
  planned_start: '2027-01-04',
  duration: 5,
  percent_complete: 0,
  is_critical: false,
  is_milestone: false,
  is_summary: false,
  total_float: 12,
  predecessor_count: 0,
  is_blocked: false,
  linked_risks_count: 0,
  linked_risks_max_severity: null,
};

export const WORKSPACE = {
  name: 'TrueScope Aerospace',
  subdomain: 'truescope',
  timezone: 'America/Los_Angeles',
  fiscal_year_start_month: 1,
  fiscal_year_start_day: 1,
  fiscal_year_start_display: 'January 1',
  work_week: [true, true, true, true, true, false, false],
  default_project_view: 'Board',
  near_critical_threshold_days: 10,
  methodology: 'WATERFALL',
  methodology_override_policy: 'suggest',
  calendar: null,
  calendar_override_policy: 'suggest',
};

const TEMPLATE = {
  id: TPL,
  name: 'Facility fit-out',
  description: 'Permits to handover.',
  source_kind: 'community',
  provenance: 'Community',
  origin: 'trueppm',
  carries: ['structure', 'dependencies', 'durations'],
  methodology: 'WATERFALL',
  task_count: 3,
  counts: {
    task_count: 3,
    phase_count: 1,
    gate_count: 0,
    milestone_count: 1,
    dependency_count: 1,
    three_point_count: 0,
    methodology: 'WATERFALL',
    carries: ['structure', 'dependencies', 'durations'],
  },
  version: 1,
  program: null,
  published_at: ISO,
};

/** The bundled agile starter: durations with a range, and rows that are all plain tasks. */
const AGILE_TEMPLATE = {
  ...TEMPLATE,
  name: 'Scrum product team',
  description: 'Discovery to a first release.',
  methodology: 'AGILE',
  counts: { ...TEMPLATE.counts, three_point_count: 2, methodology: 'AGILE' },
};

const AGILE_TASKS = [
  { id: 'a1', wbs_path: '1', name: 'Discovery', is_summary: true },
  { id: 'a2', wbs_path: '1.1', name: 'Agree the product goal' },
  { id: 'a3', wbs_path: '1.2', name: 'Write the first stories' },
].map((t) => ({
  ...SAMPLE_TASK_DEFAULTS,
  type: 'task',
  status: 'NOT_STARTED',
  parent_id: t.id === 'a1' ? null : 'a1',
  ...t,
}));

const row = (id: number, patch: Record<string, unknown>) => ({
  id: `44444444-5555-4666-8777-88888888888${id}`,
  name: 'Row',
  kind: 'task',
  wbs_path: `1.${id}`,
  depth: 1,
  duration: 5,
  optimistic_duration: null,
  most_likely_duration: null,
  pessimistic_duration: null,
  early_start: '2027-01-04',
  early_finish: '2027-01-08',
  milestone_at_day_end: false,
  total_float: 0,
  is_critical: true,
  ...patch,
});

/** A template with single durations: a finish date, and a reason instead of a P80. */
function previewFor(start: string) {
  return {
    template: TPL,
    template_version: 1,
    start,
    status_date: '2026-12-24',
    calendar: { id: null, name: null, source: 'system_default' },
    cpm_finish: start === '2027-03-01' ? '2027-03-26' : '2027-01-29',
    cpm_finish_at_day_start: false,
    p50: null,
    p80: null,
    p95: null,
    p50_at_day_start: null,
    p80_at_day_start: null,
    p95_at_day_start: null,
    delta_vs_cpm: { p50: null, p80: null, p95: null },
    n_simulations: null,
    forecast_diagnostic: {
      deterministic: true,
      reason: 'no_estimates',
      tasks_total: 2,
      tasks_with_variance: 0,
      tasks_pending_approval: 0,
      agile_tasks_without_velocity: 0,
      tasks_estimates_below_plan: 0,
    },
    tasks: [
      row(0, {
        name: 'Permits',
        kind: 'phase',
        depth: 0,
        wbs_path: '1',
        duration: 20,
        early_finish: '2027-01-29',
        is_critical: false,
      }),
      row(1, { name: 'Survey the site' }),
      row(2, {
        name: 'Order fixtures',
        early_start: '2027-01-11',
        early_finish: '2027-01-15',
        is_critical: false,
        total_float: 10,
      }),
    ],
    warnings: [],
  };
}

const SAMPLE = {
  key: 'atlas-platform-launch',
  title: 'Atlas Platform Launch',
  description: 'A hybrid launch with work under way.',
  filename: 'atlas-platform-launch.json',
  available: true,
  size_bytes: 1024,
  sha256: 'e2e',
  schema_version: '1.0',
  project_count: 3,
  task_count: 88,
  resource_count: 6,
  download_url: '/api/v1/programs/samples/atlas-platform-launch/download/',
};

/** The rows of the project the bundled sample lands on. */
const SAMPLE_TASKS = [
  { id: 's1', wbs_path: '1', name: 'Launch', is_summary: true, status: 'IN_PROGRESS' },
  { id: 's2', wbs_path: '1.1', name: 'Write the runbook', status: 'NOT_STARTED' },
  {
    id: 's3',
    wbs_path: '1.2',
    name: 'Load test the API',
    status: 'IN_PROGRESS',
    is_critical: true,
  },
  { id: 's4', wbs_path: '1.3', name: 'Review the rollout plan', status: 'REVIEW' },
].map((t) => ({
  ...SAMPLE_TASK_DEFAULTS,
  parent_id: t.id === 's1' ? null : 's1',
  total_float: t.is_critical ? 0 : 12,
  ...t,
}));

export interface FirstRunCaptures {
  workspacePatches: Array<Record<string, unknown>>;
  onboardingPatches: Array<Record<string, unknown>>;
  sampleLoads: Array<Record<string, unknown>>;
  invites: Array<{ email: string; role: number }>;
  previews: Array<Record<string, unknown>>;
  creates: Array<Record<string, unknown>>;
  deletes: number;
}

export async function setupFirstRun(
  page: Page,
  opts: {
    stage?: 'workspace' | 'first_project' | 'invite';
    applyFails?: boolean;
    ranged?: boolean;
    agile?: boolean;
  } = {},
): Promise<FirstRunCaptures> {
  const server = { stage: opts.stage ?? 'first_project', state: 'pending' };
  const workspace: Record<string, unknown> = { ...WORKSPACE };
  const captures: FirstRunCaptures = {
    workspacePatches: [],
    onboardingPatches: [],
    sampleLoads: [],
    invites: [],
    previews: [],
    creates: [],
    deletes: 0,
  };
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, {
    projects: [
      {
        id: PID,
        name: 'Atlas Core Platform',
        description: '',
        start_date: '2027-01-04',
        calendar: 'default',
      },
    ],
    projectId: PID,
    tasks: opts.agile ? AGILE_TASKS : SAMPLE_TASKS,
  });
  await page.route('**/api/v1/auth/me/', (route) =>
    route.fulfill(
      pj({
        ...DEFAULT_USER,
        workspace_role: 400,
        onboarding_required: server.state === 'pending',
      }),
    ),
  );
  await page.route('**/api/v1/workspace/', async (route) => {
    if (route.request().method() === 'PATCH') {
      const patch = route.request().postDataJSON() as Record<string, unknown>;
      captures.workspacePatches.push(patch);
      Object.assign(workspace, patch);
    }
    await route.fulfill(pj(workspace));
  });
  await page.route('**/api/v1/workspace/onboarding/', async (route) => {
    if (route.request().method() === 'PATCH') {
      const patch = route.request().postDataJSON() as Record<string, unknown>;
      captures.onboardingPatches.push(patch);
      Object.assign(server, patch);
    }
    await route.fulfill(pj({ ...server, completed_at: server.state === 'completed' ? ISO : null }));
  });
  await page.route('**/api/v1/workspace/invites/bulk/', async (route) => {
    const { invites } = route.request().postDataJSON() as {
      invites: FirstRunCaptures['invites'];
    };
    captures.invites.push(...invites);
    await route.fulfill(
      pj({
        results: invites.map(({ email, role }) => ({
          email,
          outcome: 'invited',
          invite: {
            id: `inv-${email}`,
            email,
            role: role === 300 ? 'Admin' : 'Member',
            role_value: role,
            status: 'pending',
            invited_by: 'E2E User',
            created_at: ISO,
            expires_at: '2026-12-31T00:00:00Z',
            accepted_at: null,
            accepted_by: null,
          },
        })),
      }),
    );
  });
  await page.route('**/api/v1/programs/samples/', (route) => route.fulfill(pj([SAMPLE])));
  await page.route('**/api/v1/programs/load-sample/', async (route) => {
    captures.sampleLoads.push(route.request().postDataJSON() as Record<string, unknown>);
    await route.fulfill(
      pj(
        {
          program: { id: PROGRAM_ID, name: SAMPLE.title, is_sample: true },
          landing_project_id: PID,
          sample_key: SAMPLE.key,
        },
        201,
      ),
    );
  });
  await page.route('**/api/v1/workspace/invite-link/', (route) =>
    route.fulfill(
      pj({
        active: false,
        role: 'Member',
        created_at: null,
        expires_at: null,
        redemption_count: 0,
        max_redemptions: 0,
      }),
    ),
  );
  for (const list of ['calendars', 'programs']) {
    await page.route(`**/api/v1/${list}/`, (route) =>
      route.fulfill(pj({ count: 0, next: null, previous: null, results: [] })),
    );
  }
  await page.route('**/api/v1/project-templates/', (route) =>
    route.fulfill(
      pj({
        count: 1,
        next: null,
        previous: null,
        results: [opts.agile ? AGILE_TEMPLATE : TEMPLATE],
      }),
    ),
  );
  await page.route(`**/api/v1/project-templates/${TPL}/preview/`, async (route) => {
    const body = route.request().postDataJSON() as { start: string };
    captures.previews.push(body);
    const preview = previewFor(body.start);
    await route.fulfill(
      pj(
        // What a starter returns: the same dates, with a range behind them.
        opts.ranged
          ? {
              ...preview,
              p50: '2027-02-02',
              p80: '2027-02-09',
              p95: '2027-02-16',
              delta_vs_cpm: { p50: 4, p80: 11, p95: 18 },
              n_simulations: 1000,
              forecast_diagnostic: {
                ...preview.forecast_diagnostic,
                deterministic: false,
                reason: null,
                tasks_with_variance: 2,
              },
            }
          : preview,
      ),
    );
  });
  await page.route(`**/api/v1/project-templates/${TPL}/apply/`, (route) =>
    route.fulfill(pj({ queued: true, application: APP }, 202)),
  );
  await page.route(`**/api/v1/template-applications/${APP}/`, (route) =>
    route.fulfill(
      pj({
        id: APP,
        template: TPL,
        template_name: opts.agile ? AGILE_TEMPLATE.name : TEMPLATE.name,
        template_version: 1,
        project: PID,
        status: opts.applyFails ? 'failed' : 'success',
        is_undoable: !opts.applyFails,
        undo_blocked_reason: opts.applyFails ? 'not_completed' : '',
        result_summary: opts.applyFails
          ? {}
          : { tasks_created: 3, ...(opts.agile && { first_forecast: true }) },
        error_detail: opts.applyFails ? 'boom' : '',
        created_at: ISO,
        // Now, because the page stops waiting for a forecast some time after the apply.
        completed_at: new Date().toISOString(),
        undone_at: null,
      }),
    ),
  );
  await page.route('**/api/v1/projects/', async (route) => {
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      captures.creates.push(body);
      await route.fulfill(pj({ id: PID, name: body.name, server_version: 1 }, 201));
      return;
    }
    await route.fallback();
  });
  await page.route(`**/api/v1/projects/${PID}/`, async (route) => {
    if (route.request().method() === 'DELETE') {
      captures.deletes += 1;
      await route.fulfill({ status: 204, body: '' });
      return;
    }
    await route.fallback();
  });
  return captures;
}
