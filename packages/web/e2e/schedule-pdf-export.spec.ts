/**
 * E2E for the Schedule export in-app surfaces (issue 1438, ADR-0233; builds on the
 * issue-1437 Layout-A pipeline).
 *
 * Golden path (lg): a dedicated "Export" toolbar button opens the options dialog;
 * clicking "Export PDF" runs the client-side html-to-image + jsPDF pipeline over
 * the off-screen Layout-A print surface and produces a `<Project>_Schedule_<date>.pdf`
 * download, then the dialog shows the success state.
 * Responsive (#2703): the Export button is a *primary* toolbar control (rule 110)
 * — visible with a short "Export" label at every width the toolbar itself renders
 * (md and up), gaining the full "Export PDF" label at lg. It is never in the
 * Project-actions ⋯ menu (one home per control, matching Today / Display / Zoom).
 * Below md the whole desktop toolbar is suppressed (#1670) in favor of the mobile
 * Schedule surface, so the button disappears there as a consequence of that
 * existing rule, not a PDF-specific carve-out.
 * Empty state: with no activities the Export button is disabled.
 */
import { test, expect } from './fixtures/coverage';
import { setupAuth, setupApiMocks, setupCatchAll } from './fixtures';
import { setupScheduleDisplayOptions } from './fixtures/schedule-display-options';

const FIXTURE_PROJECT_ID = 'e2e-schedpdf-0000-0000-0000-000000001437';
const BASE_URL = `/projects/${FIXTURE_PROJECT_ID}/schedule`;

const FIXTURE_PROJECTS = [
  {
    id: FIXTURE_PROJECT_ID,
    name: 'Gantt Export Project',
    description: '',
    start_date: '2026-04-01',
    calendar: 'default',
  },
];

const FIXTURE_TASKS = [
  {
    id: 'task-a',
    wbs_path: '1',
    name: 'Design',
    early_start: '2026-04-05',
    early_finish: '2026-04-12',
    planned_start: '2026-04-05',
    duration: 6,
    percent_complete: 40,
    is_critical: true,
    is_milestone: false,
    is_summary: false,
    parent_id: null,
    status: 'IN_PROGRESS',
    total_float: 0,
    predecessor_count: 0,
    is_blocked: false,
    linked_risks_count: 0,
    linked_risks_max_severity: null,
  },
  {
    id: 'task-b',
    wbs_path: '2',
    name: 'Build',
    early_start: '2026-04-13',
    early_finish: '2026-04-24',
    planned_start: '2026-04-13',
    duration: 8,
    percent_complete: 0,
    is_critical: true,
    is_milestone: false,
    is_summary: false,
    parent_id: null,
    status: 'NOT_STARTED',
    total_float: 0,
    predecessor_count: 1,
    is_blocked: false,
    linked_risks_count: 0,
    linked_risks_max_severity: null,
  },
  {
    id: 'task-ms',
    wbs_path: '3',
    name: 'Launch',
    early_start: '2026-04-24',
    early_finish: '2026-04-24',
    planned_start: '2026-04-24',
    duration: 0,
    percent_complete: 0,
    is_critical: true,
    is_milestone: true,
    is_summary: false,
    parent_id: null,
    status: 'NOT_STARTED',
    total_float: 0,
    predecessor_count: 1,
    is_blocked: false,
    linked_risks_count: 0,
    linked_risks_max_severity: null,
  },
];

// task-b depends on task-a (FS, lag 0) — re-projected as the SVG connector path.
const FIXTURE_DEPENDENCY = {
  id: 'dep-1',
  predecessor: 'task-a',
  successor: 'task-b',
  dep_type: 'FS',
  lag: 0,
};

async function setup(
  page: import('@playwright/test').Page,
  tasks: typeof FIXTURE_TASKS = FIXTURE_TASKS,
): Promise<void> {
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, {
    projects: FIXTURE_PROJECTS,
    projectId: FIXTURE_PROJECT_ID,
    tasks,
    dependencies: [FIXTURE_DEPENDENCY],
  });
  // The schedule reads its grid from GET /tasks/ — override the default-empty
  // route with the fixture so Layout A renders the Gantt (or the empty state).
  await page.route('**/api/v1/tasks/**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ count: tasks.length, next: null, previous: null, results: tasks }),
    }),
  );
}

test.describe('Schedule export surfaces (issue 1438)', () => {
  test('Export opens the options dialog and produces a PDF download (lg)', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await setup(page);
    await page.goto(BASE_URL);

    const toolbar = page.getByRole('toolbar', { name: 'Schedule toolbar' });
    await expect(toolbar).toBeVisible({ timeout: 10_000 });

    // #2703: Export is a dedicated, primary toolbar button — not buried in the
    // Actions (⋯) overflow menu.
    await toolbar.getByRole('button', { name: 'Export schedule as PDF' }).click();

    const dialog = page.getByRole('dialog', { name: 'Export schedule' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('radio', { name: 'B — Report' })).toBeEnabled();
    // Paper picker is a segmented radiogroup.
    await expect(dialog.getByRole('radio', { name: 'Letter' })).toBeChecked();

    const downloadPromise = page.waitForEvent('download', { timeout: 20_000 });
    await dialog.getByRole('button', { name: 'Download PDF' }).click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toMatch(
      /^Gantt_Export_Project_Schedule_\d{4}-\d{2}-\d{2}\.pdf$/,
    );

    // The generation state machine reaches success.
    await expect(dialog.getByRole('heading', { name: /PDF ready/ })).toBeVisible({
      timeout: 20_000,
    });
  });

  test('Layout B downloads a three-page report (#1439)', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await setup(page);
    // The cover prints the server's counts, so the read it takes them from is mocked.
    await page.route(`**/api/v1/projects/${FIXTURE_PROJECT_ID}/overview/`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          spi: null,
          high_risk_count: 0,
          critical_task_count: 2,
          total_tasks: 3,
          complete_tasks: 0,
        }),
      }),
    );
    await page.goto(BASE_URL);

    const toolbar = page.getByRole('toolbar', { name: 'Schedule toolbar' });
    await expect(toolbar).toBeVisible({ timeout: 10_000 });
    await toolbar.getByRole('button', { name: 'Export schedule as PDF' }).click();

    const dialog = page.getByRole('dialog', { name: 'Export schedule' });
    await dialog.getByRole('radio', { name: 'B — Report' }).click();
    const downloadPromise = page.waitForEvent('download', { timeout: 30_000 });
    await dialog.getByRole('button', { name: 'Download PDF' }).click();
    await downloadPromise;

    await expect(dialog.getByRole('heading', { name: /PDF ready/ })).toBeVisible({
      timeout: 20_000,
    });
    await expect(dialog.getByText(/3 pages/)).toBeVisible();
  });

  test('Layout B draws a one-line date axis and no unsearchable or clipped text (#1439)', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    // 20 critical activities: the register count that used to end on an empty table.
    const many = Array.from({ length: 20 }, (_, i) => ({
      ...FIXTURE_TASKS[0],
      id: `task-${i + 1}`,
      wbs_path: `${i + 1}`,
      name: `Critical activity ${i + 1}`,
      early_finish: '2026-07-20',
    }));
    // jsdom has no layout, so measure the real print surface while it is mounted.
    await page.addInitScript(() => {
      new MutationObserver(() => {
        const root = document.querySelector('[data-print-report-pages]');
        if (!root) return;
        const box = (el: Element) => el.getBoundingClientRect();
        const runs = [...root.querySelectorAll('[data-print-text]')];
        const state = window as unknown as { __print?: unknown };
        state.__print = {
          monthHeights: [...root.querySelectorAll('[data-print-month]')].map((m) => box(m).height),
          unmeasured: runs.filter((r) => r.textContent?.trim() && !(box(r).width > 0)).length,
          // A section taller than the room between header and footer is cut off.
          overflowing: [...root.querySelectorAll('[data-print-section]')].filter(
            (s) => box(s).bottom > box(s.parentElement as Element).bottom + 1,
          ).length,
          emptyRegisters: [...root.querySelectorAll('[data-print-section="register"]')].filter(
            (s) => !s.querySelector('[data-print-register-row]'),
          ).length,
          riskNote: root.textContent?.includes('Risk links could not be read') ?? false,
        };
      }).observe(document, { childList: true, subtree: true });
    });
    await setup(page, many);
    await page.route(`**/api/v1/projects/${FIXTURE_PROJECT_ID}/risks/**`, (route) =>
      route.fulfill({ status: 500, contentType: 'application/json', body: '{}' }),
    );
    await page.goto(BASE_URL);

    const toolbar = page.getByRole('toolbar', { name: 'Schedule toolbar' });
    await toolbar.getByRole('button', { name: 'Export schedule as PDF' }).click();
    const dialog = page.getByRole('dialog', { name: 'Export schedule' });
    await dialog.getByRole('radio', { name: 'B — Report' }).click();
    const downloadPromise = page.waitForEvent('download', { timeout: 30_000 });
    await dialog.getByRole('button', { name: 'Download PDF' }).click();
    const download = await downloadPromise;
    if (process.env.KEEP_PDF) await download.saveAs(process.env.KEEP_PDF);

    const print = await page.evaluate(
      () =>
        (
          window as unknown as {
            __print: {
              monthHeights: number[];
              unmeasured: number;
              overflowing: number;
              emptyRegisters: number;
              riskNote: boolean;
            };
          }
        ).__print,
    );
    expect(print.monthHeights.length).toBeGreaterThan(0);
    // text-xs is a 16px line; a wrapped label is two.
    expect(Math.max(...print.monthHeights)).toBeLessThan(24);
    expect(print).toMatchObject({
      unmeasured: 0,
      overflowing: 0,
      emptyRegisters: 0,
      riskNote: true,
    });
  });

  test('a failed render shows an error code and Try again recovers (#79)', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    // Fail the first rasterization only.
    await page.addInitScript(() => {
      const original = Reflect.get(HTMLCanvasElement.prototype, 'toDataURL') as (
        this: HTMLCanvasElement,
        ...args: [string?, number?]
      ) => string;
      let failed = false;
      HTMLCanvasElement.prototype.toDataURL = function (...args) {
        if (!failed) {
          failed = true;
          throw new Error('forced raster failure');
        }
        return original.apply(this, args);
      };
    });
    await setup(page);
    await page.goto(BASE_URL);

    const toolbar = page.getByRole('toolbar', { name: 'Schedule toolbar' });
    await toolbar.getByRole('button', { name: 'Export schedule as PDF' }).click();
    const dialog = page.getByRole('dialog', { name: 'Export schedule' });
    await dialog.getByRole('button', { name: 'Download PDF' }).click();

    await expect(dialog.getByText('RASTER_TIMEOUT')).toBeVisible({ timeout: 20_000 });
    const downloadPromise = page.waitForEvent('download', { timeout: 20_000 });
    await dialog.getByRole('button', { name: 'Try again' }).click();
    // Try again returns to the options.
    await dialog.getByRole('button', { name: 'Download PDF' }).click();
    await downloadPromise;
  });

  test('Print destination sends to the print dialog without downloading a file (#1970)', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    // The print path dispatches through a hidden iframe + contentWindow.print(). The
    // OS dialog is undrivable and headless print is a no-op; stub print defensively so
    // a headed local run never blocks, and assert the state machine, not the OS dialog.
    await page.addInitScript(() => {
      window.print = () => {};
    });
    await setup(page);
    await page.goto(BASE_URL);

    const toolbar = page.getByRole('toolbar', { name: 'Schedule toolbar' });
    await expect(toolbar).toBeVisible({ timeout: 10_000 });
    await toolbar.getByRole('button', { name: 'Export schedule as PDF' }).click();

    const dialog = page.getByRole('dialog', { name: 'Export schedule' });
    await expect(dialog).toBeVisible();

    // Choose Print → the primary relabels to "Print…" (ellipsis = opens the OS dialog).
    await dialog.getByRole('radio', { name: 'Print' }).click();
    const printButton = dialog.getByRole('button', { name: 'Print…' });
    await expect(printButton).toBeVisible();
    // The download path's primary is gone — this is the print branch.
    await expect(dialog.getByRole('button', { name: 'Download PDF' })).toHaveCount(0);
    await printButton.click();

    // Success = the print dialog was DISPATCHED (never claims "Printed"), and the
    // print SUCCESS copy is distinct from the download branch's "PDF ready" heading.
    await expect(dialog.getByRole('heading', { name: /Print dialog opened/ })).toBeVisible({
      timeout: 20_000,
    });
    await expect(dialog.getByText('Sent to your printer')).toBeVisible();
    // The blob-backed fallback is present and relabeled for print.
    await expect(dialog.getByRole('button', { name: 'Open printable PDF' })).toBeVisible();
  });

  test('at md the bar cannot hold Export, so it moves to ··· with its name and chord (#3076)', async ({
    page,
  }) => {
    // #2703 promoted Export out of `···` into the bar and this test asserted it
    // was visible "at every width the toolbar renders". #3076 measured the bar:
    // its natural width is ~1,862px, so that claim only ever held because the
    // toolbar was CLIPPING other controls to make room. At 900px something has
    // to go, and Export — a weekly, session-ending act — is the first command
    // the ladder demotes.
    //
    // What #2703 actually established survives, and is what this now asserts:
    // Export is a *pinned primary* control (it outranks the structure trio and
    // is a visible button wherever it fits — see the lg test below), and when
    // it cannot fit it keeps its exact name and chord one hop away rather than
    // disappearing.
    await page.setViewportSize({ width: 900, height: 800 });
    await setup(page);
    // The crowding is stated here rather than inherited. This test was written
    // when `+ Milestone` shipped pinned; #3115 ships it unpinned, which hands
    // 900px back exactly the room Export needs — so at defaults the premise "the
    // bar cannot hold Export" stopped holding, and the test began failing on a
    // change that never touched Export. Pinning Milestone is a real planner's
    // state and reproduces the contended bar this asserts against.
    await setupScheduleDisplayOptions(page, FIXTURE_PROJECT_ID, { pinMilestone: true });
    await page.goto(BASE_URL);

    const toolbar = page.getByRole('toolbar', { name: 'Schedule toolbar' });
    await expect(toolbar).toBeVisible({ timeout: 10_000 });
    await expect(toolbar.getByRole('button', { name: 'Export schedule as PDF' })).toHaveCount(0);

    await toolbar.getByRole('button', { name: 'Project actions' }).click();
    const menu = page.getByRole('menu', { name: 'Project actions' });
    const row = menu.getByRole('menuitem', { name: /Export schedule as PDF/ });
    await expect(row).toBeVisible();
    // One identity at a time, and the row teaches the way to stop needing it.
    await expect(row).toHaveAttribute('aria-keyshortcuts', 'Shift+Meta+E');
    // …under the heading that says WHY it moved, not one that implies the user
    // chose to put it there.
    await expect(menu.getByText('no room at this width')).toBeVisible();

    await row.click();
    await expect(page.getByRole('dialog', { name: 'Export schedule' })).toBeVisible();
  });

  test('Export shows the full "Export PDF" label at the lg breakpoint (#2703)', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await setup(page);
    await page.goto(BASE_URL);

    const toolbar = page.getByRole('toolbar', { name: 'Schedule toolbar' });
    await expect(toolbar).toBeVisible({ timeout: 10_000 });
    await expect(toolbar.getByRole('button', { name: 'Export schedule as PDF' })).toHaveText(
      'Export PDF',
      { useInnerText: true },
    );
  });

  test('Export is hidden at the mobile breakpoint (below md)', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 800 });
    await setup(page);
    await page.goto(BASE_URL);

    // Below md the desktop Gantt toolbar is suppressed entirely — the dedicated
    // mobile Schedule surface owns the region (#1671, ADR-0348). This is a
    // consequence of the whole toolbar disappearing on phones, not a PDF-specific
    // carve-out (#2703) — gate on that surface having mounted (a WBS row button),
    // then assert neither the Schedule toolbar nor any export affordance exists.
    await expect(page.getByRole('button', { name: /^Design,/ })).toBeVisible({
      timeout: 10_000,
    });
    await expect(page.getByRole('toolbar', { name: 'Schedule toolbar' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Project actions' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Export schedule as PDF' })).toHaveCount(0);
  });

  test('Export button is disabled when the schedule is empty (lg)', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await setup(page, []);
    await page.goto(BASE_URL);

    const toolbar = page.getByRole('toolbar', { name: 'Schedule toolbar' });
    await expect(toolbar).toBeVisible({ timeout: 10_000 });

    await expect(toolbar.getByRole('button', { name: 'Export schedule as PDF' })).toBeDisabled();
  });

  test('A wide (multi-year) schedule bands across sheets and still exports cleanly (lg)', async ({
    page,
  }) => {
    // An ~18-month timeline exceeds one page at a legible density, so the export
    // runs its week-snapped horizontal banding path (repeated label column +
    // "Sheet n of N") end to end. The artifact-hardening acceptance is that this
    // does not throw or hang — it produces a valid multi-sheet download (issue 1440).
    const WIDE_TASKS = [
      {
        ...FIXTURE_TASKS[0],
        early_start: '2026-01-05',
        early_finish: '2026-03-01',
        planned_start: '2026-01-05',
      },
      {
        ...FIXTURE_TASKS[1],
        id: 'task-wide-b',
        wbs_path: '2',
        early_start: '2026-08-01',
        early_finish: '2026-12-01',
        planned_start: '2026-08-01',
        predecessor_count: 0,
      },
      {
        ...FIXTURE_TASKS[2],
        id: 'task-wide-ms',
        wbs_path: '3',
        early_start: '2027-06-15',
        early_finish: '2027-06-15',
        planned_start: '2027-06-15',
        predecessor_count: 0,
      },
    ];
    await page.setViewportSize({ width: 1280, height: 800 });
    await setup(page, WIDE_TASKS);
    await page.goto(BASE_URL);

    const toolbar = page.getByRole('toolbar', { name: 'Schedule toolbar' });
    await expect(toolbar).toBeVisible({ timeout: 10_000 });
    await toolbar.getByRole('button', { name: 'Export schedule as PDF' }).click();

    const dialog = page.getByRole('dialog', { name: 'Export schedule' });
    await expect(dialog).toBeVisible();

    const downloadPromise = page.waitForEvent('download', { timeout: 30_000 });
    await dialog.getByRole('button', { name: 'Download PDF' }).click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toMatch(
      /^Gantt_Export_Project_Schedule_\d{4}-\d{2}-\d{2}\.pdf$/,
    );
    await expect(dialog.getByRole('heading', { name: /PDF ready/ })).toBeVisible({
      timeout: 30_000,
    });
  });

  /** Route the steering preset's saved-data reads; `active` seeds one baseline. */
  async function mockSteeringReads(
    page: import('@playwright/test').Page,
    active: boolean,
  ): Promise<string[]> {
    const variancePaths: string[] = [];
    const json = (body: unknown) => ({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(body),
    });
    const baseline = {
      id: 'base-1',
      project: FIXTURE_PROJECT_ID,
      name: 'Contract',
      created_by: null,
      created_at: '2026-04-01T00:00:00Z',
      is_active: true,
      has_cpm_dates: true,
      task_count: 3,
    };
    const results = active ? [baseline] : [];
    await page.route('**/api/v1/projects/*/baselines/', (route) =>
      route.fulfill(json({ count: results.length, next: null, previous: null, results })),
    );
    await page.route('**/api/v1/projects/*/baselines/base-1/', (route) =>
      route.fulfill(json({ ...baseline, tasks: [] })),
    );
    await page.route('**/api/v1/projects/*/baselines/base-1/variance/', (route) => {
      variancePaths.push(route.request().url());
      return route.fulfill(
        json({
          count: 1,
          next: null,
          previous: null,
          baseline_id: 'base-1',
          baseline_name: 'Contract',
          has_cpm_dates: true,
          min_days: 1,
          added: 0,
          removed: 0,
          as_of: '2026-04-20T00:00:00Z',
          causes_unavailable: false,
          results: [
            {
              task_id: 'task-b',
              task_qualified_id: 'GEP-T-2',
              task_name: 'Build',
              is_milestone: false,
              baseline_start: '2026-04-13',
              baseline_finish: '2026-04-16',
              current_start: '2026-04-13',
              current_finish: '2026-04-24',
              start_delta_working_days: 0,
              finish_delta_working_days: 6,
              cause: "Driven by 'Design' (finish-to-start link): 2026-04-13.",
              derivation_ref: null,
            },
          ],
          summary: {
            tasks_moved: 1,
            tasks_finishing_later: 1,
            tasks_finishing_earlier: 0,
            finish_slip_working_days_total: 6,
            top_slip: null,
            project_finish: {
              baseline_finish: '2026-04-16',
              current_finish: '2026-04-24',
              delta_working_days: 6,
            },
          },
        }),
      );
    });
    await page.route('**/api/v1/projects/*/forecast/', (route) =>
      route.fulfill(
        json({
          velocity: { sprints: [] },
          remaining_committed_points: null,
          sprints_to_complete_low: null,
          sprints_to_complete_high: null,
          milestones: [],
          milestone_confidence: [],
          headline_forecast_kind: 'cpm_monte_carlo',
          headline_forecast_reason: 'no_sprints',
        }),
      ),
    );
    return variancePaths;
  }

  for (const active of [true, false]) {
    const title = active
      ? 'Steering snapshot reads the baseline variance and downloads (#2417)'
      : 'Steering snapshot without a baseline skips the drift read and downloads (#2417)';
    test(title, async ({ page }) => {
      await page.setViewportSize({ width: 1280, height: 800 });
      await setup(page);
      const variancePaths = await mockSteeringReads(page, active);
      await page.goto(BASE_URL);

      const toolbar = page.getByRole('toolbar', { name: 'Schedule toolbar' });
      await expect(toolbar).toBeVisible({ timeout: 10_000 });
      await toolbar.getByRole('button', { name: 'Export schedule as PDF' }).click();

      const dialog = page.getByRole('dialog', { name: 'Export schedule' });
      await dialog.getByRole('radio', { name: 'Steering snapshot' }).click();
      const downloadPromise = page.waitForEvent('download', { timeout: 20_000 });
      await dialog.getByRole('button', { name: 'Download PDF' }).click();
      await downloadPromise;
      await expect(dialog.getByRole('heading', { name: /PDF ready/ })).toBeVisible({
        timeout: 20_000,
      });
      expect(variancePaths.length).toBe(active ? 1 : 0);
    });
  }
});
