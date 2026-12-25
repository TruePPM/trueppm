/**
 * Schedule drag/keyboard preview overlay (#2819).
 *
 * `PreviewOverlay` had no render site at all until this change: the CPM
 * worker computed per-task preview results on every drag and keyboard nudge,
 * and nothing put them on screen. This spec is the guard against it silently
 * losing its mount again — a pure unit test cannot see that, because the
 * component renders perfectly well in isolation whether or not anyone mounts it.
 *
 * Covers the keyboard-reschedule path (WCAG 2.1.1), which reaches the overlay
 * without a canvas pointer drag:
 * - golden path: entering reschedule mode paints the overlay + the rule-51 key
 *   legend, and the rule-52 origin ghost bar anchors the pre-nudge position;
 * - error/exit state: Escape cancels and the overlay leaves.
 *
 * It also covers the #2827 gate, which is where the two input paths used to
 * disagree. The keyboard refusal is keyed on recorded actuals, not on
 * completion, so a task complete by `percent_complete` alone opens the overlay
 * exactly as the pointer path moves it, and only a task the server would
 * genuinely pin is refused — with an announcement, where it used to be silent.
 *
 * The in-drag pinned disclosure (the chrome painted *during* a pointer drag) is
 * still exercised in `src/features/schedule/PreviewOverlay.test.tsx`, because a
 * canvas-coordinate mouse drag is not a stable e2e gesture.
 */
import { test, expect } from './fixtures/coverage';
import { setupAuth, setupApiMocks, setupCatchAll } from './fixtures';

const FIXTURE_PROJECT_ID = 'e2e-prevw-00000000-0000-0000-0000-000000002819';
const BASE_URL = `/projects/${FIXTURE_PROJECT_ID}/schedule`;

const FIXTURE_PROJECTS = [
  {
    id: FIXTURE_PROJECT_ID,
    name: 'Preview Overlay Project',
    description: '',
    start_date: '2026-04-01',
    calendar: 'default',
  },
];

function task(id: string, name: string, start: string, finish: string, wbs: string) {
  return {
    id,
    wbs_path: wbs,
    name,
    early_start: start,
    early_finish: finish,
    planned_start: start,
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
  };
}

const FIXTURE_TASKS = [
  task('pv1', 'Foundation', '2026-04-06', '2026-04-10', '1'),
  task('pv2', 'Framing', '2026-04-13', '2026-04-17', '2'),
  // The #2827 pair. `isComplete` is derived from `percent_complete >= 100`
  // (useScheduleTasks), so these two differ ONLY in whether an actual is
  // recorded — which is precisely the server's `_pinned_placement` predicate.
  {
    ...task('pv3', 'Site survey', '2026-04-06', '2026-04-10', '3'),
    percent_complete: 100,
    status: 'COMPLETE',
  },
  {
    ...task('pv4', 'Permit filing', '2026-04-06', '2026-04-10', '4'),
    percent_complete: 100,
    status: 'COMPLETE',
    actual_start: '2026-04-06',
    actual_finish: '2026-04-10',
  },
];

test.describe('Schedule preview overlay (#2819)', () => {
  test.beforeEach(async ({ page }) => {
    await setupAuth(page);
    await setupCatchAll(page);
    await setupApiMocks(page, {
      projects: FIXTURE_PROJECTS,
      projectId: FIXTURE_PROJECT_ID,
      tasks: FIXTURE_TASKS,
    });
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(BASE_URL);
    // Gate on the canvas overlay having rendered its rows, not on the toolbar:
    // the overlay mounts inside CanvasScheduleTimeline and only exists once the
    // task read has resolved.
    await expect(page.getByRole('option', { name: /Foundation/ })).toBeVisible();
  });

  test('keyboard reschedule paints the preview overlay and its key legend', async ({ page }) => {
    // Focus, don't click: the ARIA overlay is pointer-events-none by design
    // (rule 27) and the interaction canvas sits under it taking the pointer, so
    // a click never lands on an option. `r` on a focused option is the real
    // keyboard path — it selects the task AND starts the reschedule.
    await page.getByRole('option', { name: /Foundation/ }).focus();
    await page.keyboard.press('r');

    const overlay = page.getByTestId('preview-overlay');
    await expect(overlay).toBeVisible();
    // Rule 51: the full key legend, not the pointer-drag "Esc to cancel".
    await expect(
      overlay.getByText('← → Shift+arrow · d date · Enter confirm · Esc cancel'),
    ).toBeVisible();
    // Issue #1493: the estimate disclosure labels the whole overlay as a
    // client-side prediction the server reconciles on commit.
    await expect(overlay.getByTestId('preview-disclosure')).toHaveText(
      'Preview — server confirms on drop',
    );
  });

  test('renders the rule-52 origin ghost bar below the timeline header', async ({ page }) => {
    // Focus, don't click: the ARIA overlay is pointer-events-none by design
    // (rule 27) and the interaction canvas sits under it taking the pointer, so
    // a click never lands on an option. `r` on a focused option is the real
    // keyboard path — it selects the task AND starts the reschedule.
    await page.getByRole('option', { name: /Foundation/ }).focus();
    await page.keyboard.press('r');

    const overlay = page.getByTestId('preview-overlay');
    await expect(overlay).toBeVisible();

    // The origin bar is the dashed ghost anchoring the pre-nudge position. Its
    // box must sit below the 28px timeline header — the alignment bug that kept
    // this component unmountable against the canvas host.
    const ghost = overlay.locator('div[style*="dashed"]').first();
    await expect(ghost).toBeVisible();
    const box = await ghost.boundingBox();
    const overlayBox = await overlay.boundingBox();
    expect(box).not.toBeNull();
    expect(overlayBox).not.toBeNull();
    expect(box!.y).toBeGreaterThanOrEqual(overlayBox!.y + 28);
  });

  test('Escape cancels the reschedule and removes the overlay', async ({ page }) => {
    // Focus, don't click: the ARIA overlay is pointer-events-none by design
    // (rule 27) and the interaction canvas sits under it taking the pointer, so
    // a click never lands on an option. `r` on a focused option is the real
    // keyboard path — it selects the task AND starts the reschedule.
    await page.getByRole('option', { name: /Foundation/ }).focus();
    await page.keyboard.press('r');
    await expect(page.getByTestId('preview-overlay')).toBeVisible();
    // #2211: the overlay is aria-hidden, so the assertive region is the only
    // channel a screen-reader user has. Assert each step of the gesture.
    const live = page.locator('[aria-live="assertive"]');
    await expect(live).toHaveText(/Keyboard reschedule: Foundation\. Arrow keys to nudge/);

    await page.keyboard.press('ArrowRight');
    await expect(live).toHaveText('1 working day later');
    await page.keyboard.press('ArrowLeft');
    await expect(live).toHaveText('Back to original start date');

    await page.keyboard.press('Escape');
    await expect(page.getByTestId('preview-overlay')).toHaveCount(0);
    await expect(live).toHaveText('Reschedule cancelled.');
  });

  test('a complete task with NO actuals is keyboard-reschedulable (#2827)', async ({ page }) => {
    // The parity case. Without an actual, the server pins this task at its
    // `planned_start` (or the project start, #4343), so a reschedule — which
    // writes `planned_start` — moves it and the pointer path already does; the
    // keyboard must reach it too — that asymmetry was the WCAG 2.1.1 gap.
    await page.getByRole('option', { name: /Site survey/ }).focus();
    await page.keyboard.press('r');

    await expect(page.getByTestId('preview-overlay')).toBeVisible();
  });

  test('a complete task pinned by actuals is refused, and says why (#2827)', async ({ page }) => {
    await page.getByRole('option', { name: /Permit filing/ }).focus();
    await page.keyboard.press('r');

    // No reschedule mode: recorded actuals set this task's dates, so a nudge
    // would preview a placement the server re-pins on commit.
    await expect(page.getByTestId('preview-overlay')).toHaveCount(0);
    // …and the refusal is announced. Before #2827 the keypress was dropped in
    // silence, which is the half of the gap a narrower gate alone would leave.
    await expect(page.locator('[aria-live="assertive"]')).toHaveText(
      /Permit filing:.*Recorded actuals set this task's dates/,
    );
  });
});

/**
 * The preview steps through the project's holidays (#4170).
 *
 * `ProjectDetail.scheduling_calendar` carries the composed calendar the server
 * schedules with. Before #4170 the worker stepped a fixed Mon–Fri week, so a
 * nudge across a holiday previewed a date the commit then contradicted. The
 * milestone announcement is the observable: it is the worker's own answer,
 * posted to the schedule's polite live region.
 */
test.describe('Schedule preview uses the project calendar (#4170)', () => {
  const CAL_PROJECT_ID = 'e2e-prevcal-0000-0000-0000-000000004170';
  const calTasks = [
    { ...task('cal-a', 'Pour slab', '2026-04-06', '2026-04-10', '1') },
    {
      ...task('cal-m', 'Slab cured', '2026-04-10', '2026-04-10', '2'),
      duration: 0,
      is_milestone: true,
      predecessor_count: 1,
    },
  ];
  const calDeps = [
    {
      id: 'dep-cal',
      predecessor: 'cal-a',
      successor: 'cal-m',
      dep_type: 'FS',
      lag: 0,
    },
  ];

  async function open(page: import('@playwright/test').Page, schedulingCalendar: unknown) {
    await setupAuth(page);
    await setupCatchAll(page);
    await setupApiMocks(page, {
      projects: [
        {
          id: CAL_PROJECT_ID,
          name: 'Calendar Preview Project',
          description: '',
          start_date: '2026-04-01',
          status_date: '2026-04-01',
          calendar: 'default',
          ...(schedulingCalendar ? { scheduling_calendar: schedulingCalendar } : {}),
        },
      ],
      projectId: CAL_PROJECT_ID,
      tasks: calTasks,
      dependencies: calDeps,
    });
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`/projects/${CAL_PROJECT_ID}/schedule`);
    await expect(page.getByRole('option', { name: /Pour slab/ })).toBeVisible();
  }

  async function nudgeOneDay(page: import('@playwright/test').Page) {
    await page.getByRole('option', { name: /Pour slab/ }).focus();
    await page.keyboard.press('r');
    await expect(page.getByTestId('preview-overlay')).toBeVisible();
    await page.keyboard.press('ArrowRight');
  }

  test('a holiday inside the nudged span delays the previewed milestone', async ({ page }) => {
    // Wed Apr 8 is off: the 5-day slab now works Tue 7, Thu 9, Fri 10, Mon 13,
    // Tue 14, so the milestone moves Fri Apr 10 → Tue Apr 14.
    await open(page, {
      working_days: 31,
      exceptions: [{ start: '2026-04-08', end: '2026-04-08' }],
    });
    await nudgeOneDay(page);
    await expect(page.getByTestId('schedule-act-live')).toHaveText('Slab cured slips 4 days');
  });

  test('without a calendar the preview keeps the Mon–Fri week', async ({ page }) => {
    // Control for the case above: the same nudge finishes Mon Apr 13.
    await open(page, null);
    await nudgeOneDay(page);
    await expect(page.getByTestId('schedule-act-live')).toHaveText('Slab cured slips 3 days');
  });
});
