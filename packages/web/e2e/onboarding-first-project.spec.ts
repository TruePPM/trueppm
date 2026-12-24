import { test, expect } from './fixtures/coverage';
import { DEFAULT_USER, setupApiMocks, setupCatchAll } from './fixtures/api-mocks';
import { setupAuth } from './fixtures/auth';

/**
 * First-run stage 2, "First project": pick a template, see its schedule before anything
 * exists, create, and land in the project. The mocks are stateful where the page reads
 * back what it wrote (the onboarding stage and the template application).
 */

type Page = import('@playwright/test').Page;

const PID = '11111111-2222-4333-8444-555555555555';
const TPL = '22222222-3333-4444-8555-666666666666';
const APP = '33333333-4444-4555-8666-777777777777';
const ISO = '2026-12-24T00:00:00Z';

const pj = (data: unknown, status = 200) => ({
  status,
  contentType: 'application/json',
  body: JSON.stringify(data),
});

const WORKSPACE = {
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

/** What a bundled starter returns: a finish date, and a reason instead of a P80. */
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

interface Captures {
  previews: Array<Record<string, unknown>>;
  creates: Array<Record<string, unknown>>;
  deletes: number;
}

async function setup(page: Page, opts: { applyFails?: boolean } = {}): Promise<Captures> {
  const server = { stage: 'first_project', state: 'pending' };
  const captures: Captures = { previews: [], creates: [], deletes: 0 };
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, { projectId: PID });
  await page.route('**/api/v1/auth/me/', (route) =>
    route.fulfill(
      pj({
        ...DEFAULT_USER,
        workspace_role: 400,
        onboarding_required: server.state === 'pending',
      }),
    ),
  );
  await page.route('**/api/v1/workspace/', (route) => route.fulfill(pj(WORKSPACE)));
  await page.route('**/api/v1/workspace/onboarding/', async (route) => {
    if (route.request().method() === 'PATCH') Object.assign(server, route.request().postDataJSON());
    await route.fulfill(pj({ ...server, completed_at: server.state === 'completed' ? ISO : null }));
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
    route.fulfill(pj({ count: 1, next: null, previous: null, results: [TEMPLATE] })),
  );
  await page.route(`**/api/v1/project-templates/${TPL}/preview/`, async (route) => {
    const body = route.request().postDataJSON() as { start: string };
    captures.previews.push(body);
    await route.fulfill(pj(previewFor(body.start)));
  });
  await page.route(`**/api/v1/project-templates/${TPL}/apply/`, (route) =>
    route.fulfill(pj({ queued: true, application: APP }, 202)),
  );
  await page.route(`**/api/v1/template-applications/${APP}/`, (route) =>
    route.fulfill(
      pj({
        id: APP,
        template: TPL,
        template_name: TEMPLATE.name,
        template_version: 1,
        project: PID,
        status: opts.applyFails ? 'failed' : 'success',
        is_undoable: !opts.applyFails,
        undo_blocked_reason: opts.applyFails ? 'not_completed' : '',
        result_summary: opts.applyFails ? {} : { tasks_created: 3 },
        error_detail: opts.applyFails ? 'boom' : '',
        created_at: ISO,
        completed_at: ISO,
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

/** Choose the template way and the one template, up to the preview step. */
async function openPreview(page: Page) {
  await page.goto('/onboarding');
  await expect(page.getByRole('radio', { name: /Start from a template/ })).toBeChecked();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('radio', { name: /Facility fit-out/ }).check();
  await page.getByRole('button', { name: 'Preview schedule' }).click();
  await expect(page.getByRole('heading', { name: 'Set a start date', level: 1 })).toBeVisible();
}

test.describe('first-run: first project from a template', () => {
  test('previews the schedule, creates the project, and opens it at the end', async ({ page }) => {
    const captures = await setup(page);
    await openPreview(page);

    const pane = page.getByRole('region', { name: 'Live preview' });
    await expect(pane.getByText('Jan 29, 2027', { exact: true })).toBeVisible();
    await expect(pane.getByText('No P80 yet.')).toBeVisible();
    await expect(pane.getByRole('row', { name: /Critical: Survey the site/ })).toBeVisible();
    expect(captures.creates).toEqual([]);

    // The dates follow the start date, from the server.
    await page.getByLabel('Start date', { exact: true }).fill('2027-03-01');
    await expect(pane.getByText('Mar 26, 2027', { exact: true })).toBeVisible();
    expect(captures.previews.at(-1)).toEqual({ start: '2027-03-01' });

    await page.getByLabel('Project name').fill('Clinic fit-out');
    await expect(pane.getByText('Clinic fit-out')).toBeVisible();
    const create = page.getByRole('button', { name: 'Create project' });
    expect((await create.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);
    await create.click();

    await expect(page.getByRole('heading', { name: 'Invite your team', level: 1 })).toBeVisible();
    expect(captures.creates).toEqual([
      { name: 'Clinic fit-out', start_date: '2027-03-01', methodology: 'WATERFALL' },
    ]);
    expect(captures.deletes).toBe(0);
    await expect(page.getByText('Your workspace is live')).toBeVisible();

    await page.getByRole('button', { name: 'Open my workspace' }).click();
    await expect(page).toHaveURL(new RegExp(`/projects/${PID}/schedule`));
  });

  test('a failed apply leaves no project behind and keeps the answers', async ({ page }) => {
    const captures = await setup(page, { applyFails: true });
    await openPreview(page);
    await page.getByLabel('Project name').fill('Clinic fit-out');
    await page.getByRole('button', { name: 'Create project' }).click();

    await expect(page.getByRole('alert')).toContainText('Nothing was created.');
    expect(captures.deletes).toBe(1);
    await expect(page.getByLabel('Project name')).toHaveValue('Clinic fit-out');
    await expect(page.getByRole('heading', { name: 'Set a start date', level: 1 })).toBeVisible();
  });

  test('no workspace templates yet offers the TruePPM ones', async ({ page }) => {
    await setup(page);
    await page.goto('/onboarding');
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByRole('radio', { name: 'Workspace', exact: true }).check({ force: true });
    await expect(page.getByText('No workspace templates yet')).toBeVisible();
    await page.getByRole('button', { name: 'Show TruePPM templates' }).click();
    await expect(page.getByRole('radio', { name: /Facility fit-out/ })).toBeVisible();
  });
});
