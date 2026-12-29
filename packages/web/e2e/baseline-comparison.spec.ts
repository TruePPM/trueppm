/**
 * Comparing two baselines (#5609, ADR-1756 U1).
 */
import { test, expect, type Page } from './fixtures/coverage';
import { setupAuth, setupApiMocks, setupCatchAll } from './fixtures';

const PROJECT_ID = 'e2e-baseline-compare-0000-0000-000000005609';

const baseline = (id: string, name: string, isActive: boolean) => ({
  id,
  project: PROJECT_ID,
  name,
  created_by: null,
  created_at: '2026-04-01T10:00:00Z',
  is_active: isActive,
  has_cpm_dates: true,
  task_count: 1,
});

const side = (id: string, name: string, isActive: boolean) => ({
  id,
  name,
  created_at: '2026-04-01T10:00:00Z',
  is_active: isActive,
  has_cpm_dates: true,
  calendar_matches_capture: true,
});

const COMPARISON = {
  count: 1,
  next: null,
  previous: null,
  results: [
    {
      task_id: 't1',
      task_qualified_id: 'PLAT-T-10',
      task_name: 'Pour foundation',
      is_milestone: false,
      is_summary: false,
      presence: 'both',
      from_start: '2026-03-09',
      from_finish: '2026-03-20',
      to_start: '2026-03-16',
      to_finish: '2026-03-30',
      start_delta_working_days: 5,
      finish_delta_working_days: 6,
    },
  ],
  from_baseline: side('b1', 'Baseline 1', false),
  to_baseline: side('b2', 'Baseline 2', true),
  calendar: { calendars: [], working_days: 31 },
  min_days: 1,
  only_in_from: 1,
  only_in_to: 3,
  summary: {
    tasks_compared: 86,
    tasks_moved: 14,
    tasks_finishing_later: 14,
    tasks_finishing_earlier: 0,
    finish_slip_working_days_total: 41,
    top_slip: null,
    project_finish: { from_finish: '2026-09-04', to_finish: '2026-09-18', delta_working_days: 10 },
  },
  definitions: {},
  as_of: '2026-06-09T00:00:00Z',
};

async function setup(page: Page, opts: { fail?: boolean } = {}) {
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, {
    projects: [
      {
        id: PROJECT_ID,
        name: 'Compare Project',
        description: '',
        start_date: '2026-04-01',
        calendar: 'default',
      },
    ],
    projectId: PROJECT_ID,
    tasks: [],
  });
  const list = [baseline('b1', 'Baseline 1', false), baseline('b2', 'Baseline 2', true)];
  await page.route('**/api/v1/projects/*/baselines/', (route) =>
    route.fulfill({ json: { count: 2, next: null, previous: null, results: list } }),
  );
  await page.route('**/api/v1/projects/*/baselines/*/compare/**', (route) =>
    opts.fail
      ? route.fulfill({ status: 500, json: { detail: 'boom' } })
      : route.fulfill({ json: COMPARISON }),
  );
  await page.goto(`/projects/${PROJECT_ID}/baselines/compare`);
}

test.describe('Baseline comparison (#5609)', () => {
  test('compares the two newest and links the older one to the Gantt', async ({ page }) => {
    await setup(page);
    await expect(page.getByRole('heading', { level: 1, name: 'Compare baselines' })).toBeVisible();
    await expect(page.getByText('14 of 86')).toBeVisible();
    await expect(page.getByRole('cell', { name: '+6d later' })).toBeVisible();
    await expect(page.getByLabel('From', { exact: true })).toHaveValue('b1');
    await expect(page.getByLabel('To', { exact: true })).toHaveValue('b2');
    await expect(page).toHaveURL(/from=b1&to=b2/);
    await expect(page.getByRole('link', { name: 'Show Baseline 1 on the Gantt' })).toHaveAttribute(
      'href',
      `/projects/${PROJECT_ID}/schedule?baseline=b1`,
    );
  });

  test('a phone shows a list with no horizontal scroll and no Gantt link', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await setup(page);
    await expect(page.getByRole('list', { name: 'Tasks compared' })).toContainText('+6d later');
    await expect(page.getByRole('link', { name: /on the Gantt/ })).toHaveCount(0);
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
  });

  test('a failed comparison offers Retry', async ({ page }) => {
    await setup(page, { fail: true });
    await expect(page.getByText("Couldn't load the comparison.")).toBeVisible();
    const failure = page.getByRole('status').filter({ hasText: "Couldn't load the comparison." });
    await expect(failure.getByRole('button', { name: /Retry/ })).toBeVisible();
  });
});
