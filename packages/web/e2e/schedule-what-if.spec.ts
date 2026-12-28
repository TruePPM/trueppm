import { test, expect } from './fixtures/coverage';
import { setupAuth, setupApiMocks, setupCatchAll, setupTaskStore } from './fixtures';

type Page = import('@playwright/test').Page;

/**
 * "Downstream" — the duration what-if in the Schedule task drawer (#3899).
 *
 * The mocks are the real `MonteCarloWhatIfResponse` and `ScheduleMonteCarloDerivation`
 * shapes; the schema guard (installed by `setupCatchAll`) validates them on every fulfill.
 */

const PROJECT_ID = 'e2e-whatif-0000-0000-0000-000000003899';
const SCHEDULE_URL = `/projects/${PROJECT_ID}/schedule`;

function taskRow(id: string, wbs: string, name: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    wbs_path: wbs,
    name,
    early_start: '2026-04-06',
    early_finish: '2026-04-10',
    planned_start: '2026-04-06',
    duration: 5,
    percent_complete: 0,
    is_critical: false,
    is_milestone: false,
    is_summary: false,
    parent_id: null,
    status: 'NOT_STARTED',
    assignments: [],
    total_float: 40,
    predecessor_count: 0,
    is_blocked: false,
    linked_risks_count: 0,
    linked_risks_max_severity: null,
    ...extra,
  };
}

const TASKS = [
  taskRow('frame', '1', 'Frame walls'),
  taskRow('gate', '2', 'Handover', { is_milestone: true, duration: 0 }),
];

function leg(p50: string, p80: string, p95: string, cpm: string) {
  return {
    p50,
    p80,
    p95,
    p50_at_day_start: false,
    p80_at_day_start: false,
    p95_at_day_start: false,
    cpm_finish: cpm,
    cpm_finish_at_day_start: false,
    critical_path: ['frame'],
    critical_path_qualified_ids: ['WHAT-T-1'],
  };
}

const ANSWER = {
  task_id: 'frame',
  qualified_id: 'WHAT-T-1',
  applied: { base_duration_days: 5, duration_delta_days: 5, new_duration_days: 10 },
  current: leg('2026-06-04', '2026-06-11', '2026-06-18', '2026-06-02'),
  whatif: leg('2026-06-11', '2026-06-18', '2026-06-26', '2026-06-09'),
  critical_path_changed: true,
  delta_vs_current: { p50: 7, p80: 7, p95: 8, cpm_finish: 7 },
  n_simulations: 1000,
  runs: 1000,
  seed: 993993,
  cpm_status_date: '2026-04-01',
  mc_status_date: '2026-04-01',
  external_inputs: null,
};

const DERIVATION = {
  quantity: 'p80',
  pass: 'monte_carlo',
  value: '2026-06-11',
  value_at_day_start: false,
  cpm_finish: '2026-06-02',
  cpm_finish_at_day_start: false,
  delta_vs_cpm_days: 9,
  drivers: [{ task_id: 'frame', index: 0.72, qualified_id: 'WHAT-T-1' }],
  external_inputs: null,
  n_simulations: 1000,
  runs: 1000,
  last_run_at: '2026-04-01T10:00:00Z',
  forecast_staleness: 'current',
  plan_version: 1,
  plan_version_current: 1,
};

async function setup(page: Page) {
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, {
    projects: [
      {
        id: PROJECT_ID,
        name: 'What If Project',
        description: '',
        start_date: '2026-04-01',
        calendar: 'default',
      },
    ],
    projectId: PROJECT_ID,
  });
  await setupTaskStore(page, { tasks: TASKS });
}

function section(page: Page) {
  return page.getByTestId('what-if-section');
}

test.describe('Duration what-if in the Schedule drawer', () => {
  test('golden path: pending, answer in words, dates, drivers, and no write', async ({ page }) => {
    await setup(page);
    const writes: string[] = [];
    page.on('request', (r) => {
      if (/\/tasks\/|\/monte-carlo\//.test(r.url()) && r.method() !== 'GET') writes.push(r.url());
    });
    let release: () => void = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    const asked: string[] = [];
    await page.route(/\/monte-carlo\/whatif\//, async (route) => {
      asked.push(new URL(route.request().url()).search);
      await held;
      await route.fulfill({ status: 200, json: ANSWER });
    });
    await page.route(/\/schedule\/derivation\//, async (route) => {
      await route.fulfill({ status: 200, json: DERIVATION });
    });

    await page.goto(`${SCHEDULE_URL}?task=frame`);
    const s = section(page);
    await expect(s.getByRole('heading', { name: 'Downstream' })).toBeVisible();
    await expect(s).toContainText('Nothing is saved.');
    await s.getByRole('button', { name: 'What if the duration changes?' }).click();
    expect(asked).toEqual([]);

    await s.getByRole('button', { name: 'See the effect' }).click();
    await expect(s.getByRole('button', { name: 'Working…' })).toBeFocused();
    await expect(s).toContainText('This can take several seconds.');
    release();

    await expect(s).toContainText(
      'If Frame walls takes 10 working days instead of 5, the finish you can be 80% sure of (P80) moves 7 calendar days later, to Jun 18, 2026. The critical path changes: a different set of tasks now drives the finish.',
    );
    await expect(
      s.getByRole('row', { name: /^P80.*Jun 11, 2026.*Jun 18, 2026.*7 cal d later/ }),
    ).toBeVisible();
    await expect(s.getByRole('row', { name: /^Calculated finish.*Jun 9, 2026/ })).toBeVisible();
    await expect(s).toContainText('Nothing was saved.');
    expect(asked).toEqual(['?task_id=frame&duration_delta=5']);

    await s.getByRole('button', { name: 'What drives the P80 date?' }).click();
    await expect(s).toContainText('From the saved forecast of');
    await expect(s.getByRole('img', { name: /Frame walls: 72% sensitivity/ })).toBeVisible();
    expect(writes).toEqual([]);
  });

  test('a rate limit counts down and keeps the entry', async ({ page }) => {
    await setup(page);
    let calls = 0;
    await page.route(/\/monte-carlo\/whatif\//, async (route) => {
      calls += 1;
      await route.fulfill({
        status: 429,
        headers: { 'Retry-After': '30', 'Access-Control-Expose-Headers': 'Retry-After' },
        json: { detail: 'Request was throttled.' },
      });
    });
    await page.goto(`${SCHEDULE_URL}?task=frame`);
    const s = section(page);
    await s.getByRole('button', { name: 'What if the duration changes?' }).click();
    await s.getByLabel('working days').fill('8');
    await s.getByLabel('working days').press('Enter');
    await expect(s).toContainText('too many requests came in at once');
    await expect(s.getByRole('button', { name: /^Try again in \d+ s$/ })).toBeVisible();
    await expect(s.getByLabel('working days')).toHaveValue('8');
    expect(calls).toBe(1);
  });

  test('a milestone, which has no duration to change, offers no what-if', async ({ page }) => {
    await setup(page);
    await page.goto(`${SCHEDULE_URL}?task=gate`);
    await expect(page.getByRole('tab', { name: 'Details' })).toBeVisible();
    await expect(section(page)).toHaveCount(0);
  });

  test('phone sheet: the controls and the four finishes fit without sideways scroll', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await setup(page);
    await page.route(/\/monte-carlo\/whatif\//, async (route) => {
      await route.fulfill({ status: 200, json: ANSWER });
    });
    await page.goto(`${SCHEDULE_URL}?task=frame`);
    const s = section(page);
    await s.getByRole('button', { name: 'What if the duration changes?' }).click();
    await s.getByRole('button', { name: 'See the effect' }).click();
    await expect(s.getByRole('table')).toBeVisible();
    expect(await s.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
  });
});
