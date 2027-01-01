/**
 * Browser-level proof of #3565: in a pane too narrow for both floors, the BAR
 * TRACK yields and the outline box keeps `MIN_OUTLINE_WIDTH + leftReserve`, so
 * the row's grip/nudge lanes are never paid out of the name column.
 *
 * Asserts MEASURED widths (`boundingBox()`), not visibility: `toBeVisible()`
 * accepts a 25px canvas (#3279).
 */
import { test, expect } from './fixtures/coverage';
import { pinFixtureClock } from './fixtures/fixture-clock';
import { setupAuth, setupApiMocks, setupCatchAll } from './fixtures';
import { MIN_BAR_TRACK, MIN_OUTLINE_WIDTH } from '../src/features/schedule/paneFloors';
import { resolveOutlineLeftReserve } from '../src/features/schedule/scheduleConstants';

const PROJECT_ID = 'e2e-fixture-00000000-0000-0000-0000-000000003565';

const TASKS = [
  {
    id: 't1',
    wbs_path: '1',
    name: 'Outline floor audit',
    early_start: '2026-10-05',
    early_finish: '2026-11-14',
    duration: 30,
    percent_complete: 0,
    is_critical: false,
    is_milestone: false,
    is_summary: false,
    parent_id: null,
    status: 'NOT_STARTED',
    total_float: null,
    predecessor_count: 0,
    is_blocked: false,
    linked_risks_count: 0,
    linked_risks_max_severity: null,
  },
];

test('at a pane too narrow for both floors the bar track yields and the outline keeps its floor (#3565)', async ({
  page,
}) => {
  // Wide enough for the desktop layout (>= md), narrow enough that the pane
  // cannot hold MIN_BAR_TRACK + MIN_OUTLINE_WIDTH + the lanes + the splitter.
  await page.setViewportSize({ width: 768, height: 800 });
  await pinFixtureClock(page);
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, {
    projects: [
      { id: PROJECT_ID, name: 'Outline floor', description: '', start_date: '2026-01-01', calendar: 'default' },
    ],
    projectId: PROJECT_ID,
    tasks: TASKS,
  });
  await page.goto(`/projects/${PROJECT_ID}/schedule`);

  const outline = page.getByTestId('task-list-panel');
  const canvas = page.getByTestId('schedule-canvas-scroll');
  await expect(canvas).toBeVisible({ timeout: 15_000 });
  await expect(outline).toBeVisible();

  // The viewport alone cannot starve the pane (>= md leaves ~700px, enough for
  // both floors), so narrow the split pane itself — the element the app's
  // ResizeObserver measures — and let the real layout resolve.
  const PANE = 520;
  await outline.evaluate((el, w) => {
    const pane = el.parentElement as HTMLElement;
    pane.style.flex = 'none';
    pane.style.width = `${w}px`;
  }, PANE);

  // Mouse pointer, authorable project: the desktop lane reserve.
  const leftReserve = resolveOutlineLeftReserve(false, true, 48);
  expect(leftReserve).toBeGreaterThan(0);

  // Poll the END STATE, not the initial wide layout: the first assertion that
  // held at the pre-resize layout would let the boxes be read before the
  // ResizeObserver re-resolved the split.
  await expect
    .poll(async () => Math.round((await canvas.boundingBox())?.width ?? Infinity), { timeout: 15_000 })
    .toBeLessThan(MIN_BAR_TRACK);
  await expect
    .poll(async () => Math.round((await outline.boundingBox())?.width ?? 0), { timeout: 15_000 })
    .toBe(MIN_OUTLINE_WIDTH + leftReserve);
  const outlineBox = await outline.boundingBox();
  const canvasBox = await canvas.boundingBox();
  expect(outlineBox).not.toBeNull();
  expect(canvasBox).not.toBeNull();
  // The floor binds: the track gave way, and the outline sits exactly on its floor.
  expect(canvasBox!.width).toBeLessThan(MIN_BAR_TRACK);
  expect(canvasBox!.width).toBeGreaterThan(0);
  expect(Math.round(outlineBox!.width)).toBe(MIN_OUTLINE_WIDTH + leftReserve);
});
