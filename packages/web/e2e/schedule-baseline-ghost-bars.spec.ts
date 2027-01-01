/**
 * Baseline ghost bars on the canvas Gantt (#3821, ADR-0376 follow-up).
 *
 * The bars themselves are canvas pixels, so the observable contract here is the
 * control surface and the legend: with a baseline to draw the toolbar offers a
 * "Baseline" toggle (pressed by default) and the legend names the mark; with no
 * baseline neither exists (no inert control, no legend row for an undrawn mark).
 * Geometry is covered in GanttRenderer.baseline.test.ts.
 */
import { test, expect, type Page } from './fixtures/coverage';
import { setupAuth, setupApiMocks, setupCatchAll } from './fixtures';
import { openScheduleMore, runScheduleAction } from './fixtures/shell2';
import { pinShellV1 } from './fixtures/shell-pin';

const PROJECT_ID = 'e2e-baseline-ghost-0000-0000-0000-000000003821';
const BASE_URL = `/projects/${PROJECT_ID}/schedule`;

const SUMMARY_MILESTONE_TASKS = [
  {
    id: 'bg-sum',
    wbs_path: '2',
    name: 'Phase One',
    early_start: '2026-04-06',
    early_finish: '2026-04-15',
    planned_start: '2026-04-06',
    duration: 8,
    percent_complete: 0,
    is_critical: false,
    is_milestone: false,
    is_summary: true,
    parent_id: null,
    status: 'NOT_STARTED',
    total_float: 0,
    predecessor_count: 0,
    is_blocked: false,
    linked_risks_count: 0,
    linked_risks_max_severity: null,
  },
  {
    id: 'bg-ms',
    wbs_path: '3',
    name: 'Handover',
    early_start: '2026-04-20',
    early_finish: '2026-04-20',
    planned_start: '2026-04-20',
    duration: 0,
    percent_complete: 0,
    is_critical: false,
    is_milestone: true,
    is_summary: false,
    parent_id: null,
    status: 'NOT_STARTED',
    total_float: 0,
    predecessor_count: 0,
    is_blocked: false,
    linked_risks_count: 0,
    linked_risks_max_severity: null,
  },
];

const TASKS = [
  {
    id: 'bg1',
    wbs_path: '1',
    name: 'Foundation',
    early_start: '2026-04-05',
    early_finish: '2026-04-09',
    planned_start: '2026-04-05',
    duration: 5,
    percent_complete: 0,
    is_critical: false,
    is_milestone: false,
    is_summary: false,
    parent_id: null,
    status: 'NOT_STARTED',
    total_float: 0,
    predecessor_count: 0,
    is_blocked: false,
    linked_risks_count: 0,
    linked_risks_max_severity: null,
  },
];

const BASELINE = {
  id: 'b1',
  project: PROJECT_ID,
  name: 'Baseline 1',
  created_by: null,
  created_at: '2026-04-01T10:00:00Z',
  is_active: true,
  has_cpm_dates: true,
  task_count: 1,
};

const OLD_BASELINE = { ...BASELINE, id: 'b0', name: 'Kickoff plan', is_active: false };

async function setup(
  page: Page,
  baselines: Array<typeof BASELINE>,
  opts: {
    /** No task has moved. */
    onPlan?: boolean;
    varianceFails?: boolean;
    extraTasks?: typeof SUMMARY_MILESTONE_TASKS;
    slipped?: boolean;
    query?: string;
  } = {},
) {
  await setupAuth(page);
  // The previous layout's legend is closed by default (#5358); the header check below
  // also runs on it.
  await page.addInitScript(() => {
    localStorage.setItem('trueppm.schedule.legend.collapsed.v1', 'false');
  });
  await setupCatchAll(page);
  await setupApiMocks(page, {
    projects: [
      {
        id: PROJECT_ID,
        name: 'Baseline Ghost Project',
        description: '',
        start_date: '2026-04-01',
        calendar: 'default',
      },
    ],
    projectId: PROJECT_ID,
    tasks: [...TASKS, ...(opts.extraTasks ?? [])],
  });
  await page.route('**/api/v1/projects/*/baselines/', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        count: baselines.length,
        next: null,
        previous: null,
        results: baselines,
      }),
    }),
  );
  await page.route('**/api/v1/projects/*/baselines/b1/', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ...BASELINE,
        tasks: [
          {
            task_id: 'bg1',
            task_name: 'Foundation',
            start: '2026-04-03',
            finish: '2026-04-07',
            duration: 5,
            actual_start: null,
            actual_finish: null,
          },
          ...(opts.extraTasks
            ? [
                // Baselined at 2026-04-10 / 2026-04-14: both now sit later (+5d, +6d)
                // unless `slipped` is false, when they are on plan.
                {
                  task_id: 'bg-sum',
                  task_name: 'Phase One',
                  start: '2026-04-06',
                  finish: opts.slipped === false ? '2026-04-15' : '2026-04-10',
                  duration: 5,
                },
                {
                  task_id: 'bg-ms',
                  task_name: 'Handover',
                  start: opts.slipped === false ? '2026-04-20' : '2026-04-14',
                  finish: opts.slipped === false ? '2026-04-20' : '2026-04-14',
                  duration: 0,
                },
              ]
            : []),
        ],
      }),
    }),
  );
  // What moved is the server's answer (ADR-1485), filtered by `min_days`.
  await page.route('**/api/v1/projects/*/baselines/*/variance/**', (route) => {
    const minDays = Number(new URL(route.request().url()).searchParams.get('min_days') ?? 1);
    const moved = [
      { task_id: 'bg1', task_name: 'Foundation', days: 2 },
      ...(opts.extraTasks && opts.slipped !== false
        ? [
            { task_id: 'bg-sum', task_name: 'Phase One', days: 3 },
            { task_id: 'bg-ms', task_name: 'Handover', days: 4 },
          ]
        : []),
    ].filter((r) => r.days >= minDays && opts.onPlan !== true);
    return opts.varianceFails
      ? route.fulfill({
          status: 429,
          contentType: 'application/json',
          body: JSON.stringify({ detail: 'Request was throttled.' }),
        })
      : route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            count: moved.length,
            next: null,
            previous: null,
            min_days: minDays,
            results: moved.map(({ days, ...r }) => ({
              ...r,
              start_delta_working_days: days,
              finish_delta_working_days: days,
            })),
          }),
        });
  });
  await page.route('**/api/v1/projects/*/baselines/b0/', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ...OLD_BASELINE,
        tasks: [
          {
            task_id: 'bg1',
            task_name: 'Foundation',
            start: '2026-04-01',
            finish: '2026-04-03',
            duration: 3,
          },
        ],
      }),
    }),
  );
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${BASE_URL}${opts.query ?? ''}`);
}

/** A shell v2 legend entry, by the mark it names. */
const legendEntry = (page: Page, key: 'baseline' | 'baseline-none' | 'baseline-slip') =>
  page.getByTestId('schedule-legend-v2').locator(`[data-legend="${key}"]`);

/** The toolbar's Baseline toggle, which draws and hides the ghost bars. */
const baselineToggle = (page: Page) => page.getByTestId('schedule-v2-baseline');

test.describe('Baseline ghost bars (#3821)', () => {
  test('active baseline: the Baseline button toggles the ghost bars and the legend names them', async ({
    page,
  }) => {
    await setup(page, [BASELINE]);
    await expect(legendEntry(page, 'baseline')).toHaveText('Moved from baseline');

    const toggle = baselineToggle(page);
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');

    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-pressed', 'false');
    // Hidden bars => the legend stops naming them.
    await expect(legendEntry(page, 'baseline')).toHaveCount(0);
  });

  test('Show on Gantt draws the chosen baseline, even with the bars saved off (#5609)', async ({
    page,
  }) => {
    await page.addInitScript(() => {
      localStorage.setItem(
        'trueppm.schedule.chartDisplay.v1',
        JSON.stringify({ baselineBarsVisible: false }),
      );
    });
    await setup(page, [OLD_BASELINE, BASELINE]);
    const legend = page.getByTestId('schedule-legend-v2');
    await expect(legend).toBeVisible();
    await expect(legendEntry(page, 'baseline')).toHaveCount(0);

    await runScheduleAction(page, 'Baselines…');
    await page.getByRole('button', { name: 'Show on Gantt: Kickoff plan' }).click();

    await expect(page).toHaveURL(/[?&]baseline=b0/);
    await expect(legend.getByText('Kickoff plan (not active)')).toBeVisible();
    await expect(page.getByTestId('drawn-baseline-chip')).toBeVisible();
  });

  test('no baselines: no toggle and no legend row', async ({ page }) => {
    await setup(page, []);
    await expect(page.getByTestId('schedule-legend-v2')).toBeVisible();
    await expect(legendEntry(page, 'baseline')).toHaveCount(0);
    await expect(baselineToggle(page)).toHaveCount(0);
    // Nor does the More menu take it over, where a narrow bar would move it.
    const menu = await openScheduleMore(page);
    await expect(menu.getByRole('menuitemcheckbox', { name: 'Dependency links' })).toBeVisible();
    await expect(menu.getByRole('menuitemcheckbox', { name: 'Baseline', exact: true })).toHaveCount(
      0,
    );
  });

  test('slipped summary and milestone: the legend names the slip mark only while drawn (#5065)', async ({
    page,
  }) => {
    await setup(page, [BASELINE], { extraTasks: SUMMARY_MILESTONE_TASKS });
    await expect(legendEntry(page, 'baseline-slip')).toHaveText('Baseline slip');

    await baselineToggle(page).click();
    await expect(legendEntry(page, 'baseline-slip')).toHaveCount(0);
  });

  test('on plan: no mark is drawn and the legend says nothing moved (#5065, #5134)', async ({
    page,
  }) => {
    await setup(page, [BASELINE], { extraTasks: SUMMARY_MILESTONE_TASKS, onPlan: true });
    await expect(legendEntry(page, 'baseline-none')).toHaveText(
      'Nothing listed moved from baseline',
    );
    await expect(legendEntry(page, 'baseline')).toHaveCount(0);
    await expect(legendEntry(page, 'baseline-slip')).toHaveCount(0);
  });

  test('the threshold filters the marks, and All baseline bars outlines every task (#5134)', async ({
    page,
  }) => {
    await setup(page, [BASELINE], { extraTasks: SUMMARY_MILESTONE_TASKS });
    await expect(legendEntry(page, 'baseline')).toHaveText('Moved from baseline');

    await openScheduleMore(page);
    await page.getByRole('menuitemradio', { name: 'Mark moves of 5+ working days' }).click();
    await page.keyboard.press('Escape');
    await expect(legendEntry(page, 'baseline-none')).toHaveText(
      'Nothing listed moved 5+ days from baseline',
    );

    await openScheduleMore(page);
    await page.getByRole('menuitemcheckbox', { name: 'All baseline bars' }).click();
    await page.keyboard.press('Escape');
    await expect(legendEntry(page, 'baseline')).toHaveText('Baseline');

    await page.reload();
    await expect(legendEntry(page, 'baseline')).toHaveText('Baseline');
  });

  test('when the server cannot say what moved, the legend says so (#5134)', async ({ page }) => {
    await setup(page, [BASELINE], { varianceFails: true });
    await expect(legendEntry(page, 'baseline')).toHaveText('Baseline: could not check what moved');
  });

  test('the chart prints how far each task moved, in the server’s working days (#5134)', async ({
    page,
  }) => {
    // The labels are canvas text, so record what the chart writes.
    await page.addInitScript(() => {
      const w = window as unknown as { canvasText: string[] };
      w.canvasText = [];
      type DrawText = (text: string, x: number, y: number, maxWidth?: number) => void;
      const proto = CanvasRenderingContext2D.prototype as unknown as { fillText: DrawText };
      proto.fillText = new Proxy(proto.fillText, {
        apply(fill, ctx, args: Parameters<DrawText>) {
          w.canvasText.push(args[0]);
          return Reflect.apply(fill, ctx, args);
        },
      });
    });
    const slipLabels = () =>
      page.evaluate(() =>
        [...new Set((window as unknown as { canvasText: string[] }).canvasText)]
          .filter((t) => /^[+−]\d+d/.test(t))
          .sort(),
      );
    await setup(page, [BASELINE], { extraTasks: SUMMARY_MILESTONE_TASKS });
    // The phase moved 5 calendar days. The milestone's mark is its two diamonds, no label.
    await expect.poll(slipLabels).toEqual(['+2d', '+3d']);

    await openScheduleMore(page);
    await page.evaluate(() => {
      (window as unknown as { canvasText: string[] }).canvasText = [];
    });
    await page.getByRole('menuitemradio', { name: 'Mark moves of 3+ working days' }).click();
    await expect.poll(slipLabels).toEqual(['+3d']);
  });

  test('a refresh that fails keeps the marks and says they are out of date (#5134)', async ({
    page,
  }) => {
    await setup(page, [BASELINE]);
    await expect(legendEntry(page, 'baseline')).toHaveText('Moved from baseline');
    await openScheduleMore(page);
    await page.getByRole('menuitemradio', { name: 'Mark moves of 3+ working days' }).click();
    await page.keyboard.press('Escape');
    await expect(legendEntry(page, 'baseline-none')).toBeVisible();

    let refused = 0;
    await page.route('**/api/v1/projects/*/baselines/*/variance/**', (route) => {
      refused += 1;
      return route.fulfill({
        status: 429,
        contentType: 'application/json',
        body: JSON.stringify({ detail: 'Request was throttled.' }),
      });
    });
    // Past the minute the answer counts as fresh, choosing the first threshold re-reads it.
    await page.clock.install();
    await page.clock.fastForward(61_000);
    await openScheduleMore(page);
    await page.getByRole('menuitemradio', { name: 'Mark moves of 1+ working day' }).click();
    await page.keyboard.press('Escape');
    await expect(legendEntry(page, 'baseline')).toHaveText('Moved from baseline (out of date)');
    expect(refused).toBe(1);
  });

  for (const shell of ['v1', 'v2'] as const) {
    test(`a non-active baseline is named clear of the header, shell ${shell} (#5609)`, async ({
      page,
    }) => {
      if (shell === 'v1') await pinShellV1(page);
      const query = shell === 'v2' ? '?ff=shell_v2&baseline=b0' : '?baseline=b0';
      await setup(page, [OLD_BASELINE, BASELINE], { query });
      const chip = page.getByTestId('drawn-baseline-chip');
      await expect(chip).toContainText('Showing Kickoff plan · health uses Baseline 1');
      const legend =
        shell === 'v2'
          ? page.getByTestId('schedule-legend-v2')
          : page.getByTestId('schedule-legend-body');
      await expect(legend.getByText('Kickoff plan (not active)')).toBeVisible();

      // Bottom right of the canvas: clear of the date tiers, the header legend and
      // the forecast control, down to the narrowest desktop-split width.
      for (const width of [1280, 800]) {
        await page.setViewportSize({ width, height: 800 });
        await expect
          .poll(async () => {
            const box = (await chip.boundingBox())!;
            const canvas = (await page.getByTestId('schedule-canvas-scroll').boundingBox())!;
            return {
              readable: box.width > 150,
              // Well below the header band, inside the canvas.
              low: box.y > canvas.y + canvas.height / 2,
              inside: box.y + box.height <= canvas.y + canvas.height,
            };
          })
          .toEqual({ readable: true, low: true, inside: true });
        const a = (await chip.boundingBox())!;
        const others = [
          page.locator('[data-testid="schedule-legend-v2"][data-placement="timeline-header"]'),
          page.getByTestId('marker-lane'),
          page.getByTestId('schedule-legend-body'),
          page.getByRole('region', { name: 'Schedule forecast' }),
          page.getByTestId('schedule-grid-footer'),
        ];
        for (const other of others) {
          if ((await other.count()) === 0) continue;
          const o = await other.first().boundingBox();
          if (!o) continue;
          const apart =
            a.x + a.width <= o.x ||
            o.x + o.width <= a.x ||
            a.y + a.height <= o.y ||
            o.y + o.height <= a.y;
          expect(apart, `chip overlaps ${String(other)} at ${width}px`).toBe(true);
        }
        await page.screenshot({
          path: `test-results/drawn-chip-${shell}-${width}.png`,
        });
        for (const button of await chip.getByRole('button').all()) {
          expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(24);
        }
      }

      await chip.getByRole('button', { name: 'Show active baseline' }).click();
      await expect(chip).toHaveCount(0);
      expect(new URL(page.url()).searchParams.has('baseline')).toBe(false);
    });
  }

  test('an unknown ?baseline= falls back to the active one and says so (#5609)', async ({
    page,
  }) => {
    await setup(page, [BASELINE], { query: '?baseline=gone' });
    await expect(
      page.getByText('That baseline no longer exists. Showing the active baseline.'),
    ).toBeVisible();
    await expect(page.getByTestId('drawn-baseline-chip')).toHaveCount(0);
  });
});
