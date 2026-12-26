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

const json = (body: unknown) => ({
  status: 200,
  contentType: 'application/json',
  body: JSON.stringify(body),
});
const list = (results: unknown[]) =>
  json({ count: results.length, next: null, previous: null, results });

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
  await page.route(`**/api/v1/projects/${PID}/monte-carlo/latest/`, (route) =>
    route.fulfill(json(MC_RESULT)),
  );
}

async function expectNothingClipped(page: Page, where: string) {
  // No exception list: a deliberate clip carries `data-clip-ok` on its element.
  const findings = await findClippedContent(page);
  expect(findings, `${where}\n${formatFindings(findings)}`).toEqual([]);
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
  '/settings/system-health',
  '/settings/system-health/dead-letters',
  '/settings/system-health/retention',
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
          await expectNothingClipped(page, path);
        });
      }

      test('no other route clips content', async ({ page }) => {
        test.setTimeout(180_000);
        for (const path of OTHER) {
          await page.goto(path);
          await expect(page.getByRole('main').first()).toBeVisible();
          await page.waitForLoadState('networkidle');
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
