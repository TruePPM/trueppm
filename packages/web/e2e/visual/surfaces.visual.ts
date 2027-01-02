/**
 * Screenshot baselines for a curated set of surfaces in light and dark (#2240).
 * Runs only through playwright.visual.config.ts. Every read is mocked (and
 * checked against openapi.json by the schema guard), and the clock is pinned, so
 * a changed pixel means changed rendering.
 */
import type { Page } from '@playwright/test';

import { test, expect } from '../fixtures/coverage';
import { setupApiMocks, setupAuth, setupCatchAll } from '../fixtures';
import { pinFixtureClock } from '../fixtures/fixture-clock';
import { pinShellV2 } from '../fixtures/shell-pin';

const PROJECT_ID = 'e2e-visual-0000-0000-0000-000000002240';

const PROJECT = {
  id: PROJECT_ID,
  name: 'Atlas data warehouse migration and reporting cutover',
  description: 'Move the warehouse to the new platform.',
  start_date: '2026-10-05',
  calendar: 'default',
  methodology: 'HYBRID',
  estimation_mode: 'open',
  server_date: '2026-10-15',
};

function task(id: string, wbs: string, name: string, extra: Record<string, unknown>) {
  return {
    id,
    wbs_path: wbs,
    name,
    duration: 10,
    percent_complete: 0,
    is_critical: false,
    is_milestone: false,
    is_summary: false,
    parent_id: 't1',
    status: 'NOT_STARTED',
    total_float: null,
    predecessor_count: 0,
    is_blocked: false,
    linked_risks_count: 0,
    linked_risks_max_severity: null,
    ...extra,
  };
}

const span = (start: string, finish: string) => ({
  early_start: start,
  early_finish: finish,
  planned_start: start,
});

const TASKS = [
  task('t1', '1', 'Platform upgrade', {
    ...span('2026-10-05', '2026-11-13'),
    duration: 30,
    percent_complete: 40,
    is_summary: true,
    parent_id: null,
    status: 'IN_PROGRESS',
  }),
  task('t2', '1.1', 'Discovery and design', {
    ...span('2026-10-05', '2026-10-16'),
    percent_complete: 100,
    status: 'COMPLETE',
  }),
  task('t3', '1.2', 'Backend implementation with a deliberately long task name', {
    ...span('2026-10-19', '2026-10-30'),
    percent_complete: 60,
    is_critical: true,
    status: 'IN_PROGRESS',
  }),
  task('t4', '1.3', 'Frontend implementation', {
    ...span('2026-10-19', '2026-11-06'),
    duration: 15,
    percent_complete: 30,
    status: 'IN_PROGRESS',
  }),
  task('t5', '1.4', 'Cutover rehearsal', { ...span('2026-11-02', '2026-11-13') }),
];

const BURN = {
  chart_type: 'burndown',
  metric: 'tasks',
  since: '2026-10-05',
  until: '2026-10-15',
  series: [
    { date: '2026-10-05', actual: 40, ideal: 40, scope: 40 },
    { date: '2026-10-09', actual: 31, ideal: 27, scope: 42 },
    { date: '2026-10-15', actual: 18, ideal: 12, scope: 42 },
  ],
  clamped: false,
  as_of: '2026-10-15T12:00:00Z',
  definitions: { burn_series: 'Per day, the remaining quantity, replayed from task history.' },
};

const SPRINT = {
  id: 'sp-visual-1',
  server_version: 1,
  name: 'Iteration 9',
  goal: '',
  start_date: '2026-10-05',
  finish_date: '2026-10-16',
  state: 'ACTIVE',
};

const json = (body: unknown, status = 200) => ({
  status,
  contentType: 'application/json',
  body: JSON.stringify(body),
});

const page_ = (results: unknown[]) => ({
  count: results.length,
  next: null,
  previous: null,
  results,
});

const WORKSPACE = {
  name: 'Visual Workspace',
  subdomain: 'visual',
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
  methodology: 'HYBRID',
  methodology_override_policy: 'suggest',
  calendar: null,
  calendar_override_policy: 'suggest',
  logo_url: null,
};

type Theme = 'light' | 'dark';

async function setup(page: Page, theme: Theme, opts: { tasks?: unknown[] } = {}) {
  await pinFixtureClock(page);
  await pinShellV2(page);
  await page.addInitScript((t) => localStorage.setItem('trueppm.theme', t), theme);
  await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, {
    projects: [PROJECT],
    projectId: PROJECT_ID,
    tasks: opts.tasks ?? TASKS,
  });
  // An open, idle socket: an unanswered one turns the status pill stale after a
  // few seconds, which would make the frame depend on how fast the page loaded.
  await page.routeWebSocket('**/ws/v1/projects/**', () => {});
  // Shell chrome reads setupApiMocks leaves out. A refusal here would paint an
  // error or a missing name into a baseline.
  await page.route('**/api/v1/workspace/', (r) => r.fulfill(json(WORKSPACE)));
  await page.route('**/api/v1/programs/', (r) => r.fulfill(json(page_([]))));
  await page.route('**/api/v1/me/timer/', (r) => r.fulfill(json({ active: false })));
  await page.route('**/api/v1/sprints/*/burndown/', (r) =>
    r.fulfill(json({ sprint: SPRINT, snapshots: [] })),
  );
  await page.route('**/api/v1/projects/*/visit/', (r) => r.fulfill(json({ recorded: true })));
}

/**
 * Reports stacks the sprint chart above the project chart. A tall frame holds
 * both; scrolling to the second one also moved the document under the shell.
 */
const REPORTS_FRAME = { width: 1280, height: 1320 };

/** Reads settled and fonts loaded, then one comparison; Playwright retries until two frames agree. */
async function snapshot(page: Page, name: string, theme: Theme) {
  // Settings mounts every section; a refused read below the fold retries with
  // backoff and can still move the page.
  await page.waitForLoadState('networkidle');
  await page.evaluate(() => document.fonts.ready);
  await page.mouse.move(0, 0);
  if (theme === 'dark') await expect(page.locator('html')).toHaveClass(/dark/);
  else await expect(page.locator('html')).not.toHaveClass(/dark/);
  await expect(page).toHaveScreenshot(`${name}-${theme}.png`);
}

test.describe('visual baselines', () => {
  test.skip(process.platform !== 'linux', 'baselines are linux/amd64 (CI Playwright image)');

  for (const theme of ['light', 'dark'] as const) {
    test(`schedule ${theme}`, async ({ page }) => {
      await setup(page, theme);
      await page.goto(`/projects/${PROJECT_ID}/schedule`);
      await expect(page.getByText('Cutover rehearsal').first()).toBeVisible();
      await expect(page.locator('canvas').first()).toBeVisible();
      await snapshot(page, 'schedule', theme);
    });

    test(`board ${theme}`, async ({ page }) => {
      await setup(page, theme);
      await page.goto(`/projects/${PROJECT_ID}/board`);
      await expect(page.getByText('Cutover rehearsal').first()).toBeVisible();
      await snapshot(page, 'board', theme);
    });

    test(`project settings ${theme}`, async ({ page }) => {
      await setup(page, theme);
      await page.goto(`/projects/${PROJECT_ID}/settings/general`);
      await expect(page.getByRole('heading', { name: 'General', exact: true })).toBeVisible();
      await snapshot(page, 'settings', theme);
    });

    test(`reports ${theme}`, async ({ page }) => {
      await page.setViewportSize(REPORTS_FRAME);
      await setup(page, theme);
      await page.route('**/api/v1/projects/*/sprints/**', (r) => r.fulfill(json(page_([SPRINT]))));
      await page.route('**/api/v1/projects/*/burn/**', (r) => r.fulfill(json(BURN)));
      await page.goto(`/projects/${PROJECT_ID}/reports`);
      await expect(
        page.getByRole('region', { name: 'Burn Chart' }).locator('.recharts-surface').first(),
      ).toBeVisible();
      await snapshot(page, 'reports', theme);
    });

    test(`empty risk register ${theme}`, async ({ page }) => {
      await setup(page, theme);
      await page.goto(`/projects/${PROJECT_ID}/risk`);
      await expect(page.getByText('No risks yet')).toBeVisible();
      await snapshot(page, 'empty-risks', theme);
    });

    test(`burn chart error ${theme}`, async ({ page }) => {
      await page.setViewportSize(REPORTS_FRAME);
      await setup(page, theme);
      await page.route('**/api/v1/projects/*/sprints/**', (r) => r.fulfill(json(page_([SPRINT]))));
      await page.route('**/api/v1/projects/*/burn/**', (r) =>
        r.fulfill(json({ detail: 'error' }, 500)),
      );
      await page.goto(`/projects/${PROJECT_ID}/reports`);
      await expect(
        page
          .getByRole('region', { name: 'Burn Chart' })
          .getByRole('button', { name: /retry|try again/i }),
      ).toBeVisible({ timeout: 20_000 });
      await snapshot(page, 'error-reports', theme);
    });
  }
});
