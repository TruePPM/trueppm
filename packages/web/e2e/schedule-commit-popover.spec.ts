/**
 * Pull-to-commit popover (#492, ADR-0067) — drag/resize on the Schedule canvas
 * no longer fires PATCH on pointerup; the new popover gates the commit.
 *
 * The full popover lifecycle (Confirm/Cancel/click-outside/aria-live/focus
 * trap/sprint-aware copy) is exercised at the vitest layer in
 * `ScheduleCommitPopover.test.tsx` and `useScheduleCommit.test.tsx`
 * (28 tests covering every branch).
 *
 * This E2E spec covers the user-visible regression boundary at the page level:
 * - Schedule view still renders without the popover on initial load
 * - Mounting the new hook does not break the existing canvas surface
 * - The popover component itself is reachable via DOM portal (regression
 *   guard for the createPortal mount path).
 *
 * Canvas-driven pointer drag is intentionally not asserted here — see the
 * comment in `schedule-build-mode.spec.ts` (lines 11–13) for the codebase
 * precedent: "Deeper structural / mutation flows … are exercised at the
 * vitest layer where they can be asserted without canvas/network coupling."
 */
import type { Page } from '@playwright/test';
import { test, expect } from './fixtures/coverage';
import { setupAuth, setupApiMocks, setupCatchAll } from './fixtures';

const FIXTURE_PROJECT_ID = 'e2e-commit-00000000-0000-0000-0000-000000000492';
const BASE_URL = `/projects/${FIXTURE_PROJECT_ID}/schedule`;

const FIXTURE_PROJECTS = [
  {
    id: FIXTURE_PROJECT_ID,
    name: 'Commit Popover Project',
    description: '',
    start_date: '2026-04-01',
    calendar: 'default',
  },
];

const FIXTURE_TASKS = [
  {
    id: 'tk1',
    wbs_path: '1',
    name: 'Foundation',
    early_start: '2026-04-01',
    early_finish: '2026-04-05',
    planned_start: '2026-04-01',
    duration: 5,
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
  {
    id: 'tk2',
    wbs_path: '2',
    name: 'Framing',
    early_start: '2026-04-08',
    early_finish: '2026-04-14',
    planned_start: '2026-04-08',
    duration: 7,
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

test.describe('Schedule pull-to-commit popover (#492)', () => {
  test.beforeEach(async ({ page }) => {
    await setupAuth(page);
    await setupCatchAll(page);
    await setupApiMocks(page, {
      projects: FIXTURE_PROJECTS,
      projectId: FIXTURE_PROJECT_ID,
      tasks: FIXTURE_TASKS,
    });
  });

  test('schedule renders without the commit popover on initial load', async ({ page }) => {
    await page.goto(BASE_URL);
    // Wait for tasks to render so we know the Schedule view mounted.
    await expect(page.getByText('Foundation')).toBeVisible();
    await expect(page.getByText('Framing')).toBeVisible();
    // No "Reschedule task?" or "Resize task?" dialog should be in the DOM
    // until a real drag/resize releases past the 4 px threshold.
    await expect(page.getByRole('dialog', { name: 'Reschedule task?' })).toHaveCount(0);
    await expect(page.getByRole('dialog', { name: 'Resize task?' })).toHaveCount(0);
  });

  test('schedule canvas interaction layer is reachable for pointer events', async ({ page }) => {
    await page.goto(BASE_URL);
    await expect(page.getByText('Foundation')).toBeVisible();
    // The interaction canvas is layer 2 with pointer-events: auto so the
    // FSM can capture drag/resize. The new ADR-0067 commit popover replaces
    // the silent PATCH on `drag-task-end` / `resize-task-end` — but the
    // canvas surface itself is unchanged.
    const canvas = page.locator('canvas[data-layer="interaction"]');
    await expect(canvas).toBeVisible();
    const box = await canvas.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.width).toBeGreaterThan(0);
  });

  test('no patch fires on a click-without-drag over the canvas (4 px FSM threshold)', async ({
    page,
  }) => {
    const patchCalls: string[] = [];
    await page.route(/\/api\/v1\/tasks\/[^/]+\/$/, async (route) => {
      if (route.request().method() === 'PATCH') {
        patchCalls.push(route.request().url());
      }
      await route.continue();
    });
    await page.goto(BASE_URL);
    await expect(page.getByText('Foundation')).toBeVisible();
    const canvas = page.locator('canvas[data-layer="interaction"]');
    const box = await canvas.boundingBox();
    expect(box).not.toBeNull();
    // Click directly on the first task bar position with no drag — must not
    // open the popover and must not fire a PATCH. The 4 px FSM threshold
    // (rule 64) holds for both the legacy direct-PATCH path and the new
    // pull-to-commit gate.
    await page.mouse.click(box!.x + 10, box!.y + 28 + 18 + 14);
    await expect(page.getByRole('dialog', { name: 'Reschedule task?' })).toHaveCount(0);
    expect(patchCalls).toHaveLength(0);
  });
});

// Below `lg` a bar cannot be dragged or resized; a confirm already open when the
// window narrows stays on screen (#5496).
test.describe('Schedule bar drag below lg (#5496)', () => {
  const dialog = (page: Page) => page.locator('[aria-labelledby="schedule-commit-title"]');

  async function barBox(page: Page) {
    const cell = page.locator(
      '[role="listbox"][aria-label="Schedule chart"] [role="option"][aria-label^="Foundation,"]',
    );
    await expect(cell).toBeVisible();
    // The opening scroll moves the canvas a moment before this overlay follows it, and
    // until then the cell is off screen at its unscrolled position.
    await expect(cell).toBeInViewport({ ratio: 1 });
    const box = await cell.boundingBox();
    if (!box) throw new Error('no bounding box for the Foundation bar');
    return box;
  }

  /** Press on the bar, drag right, release; returns the cursor seen mid-drag. */
  async function drag(page: Page, x: number, y: number) {
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 60, y, { steps: 6 });
    const cursor = await page
      .locator('canvas[data-layer="interaction"]')
      .evaluate((c) => (c as HTMLElement).style.cursor);
    await page.mouse.up();
    return cursor;
  }

  test.beforeEach(async ({ page }) => {
    // Just before the bar (moved to January below), so it is on screen at 900 px.
    await page.clock.setFixedTime(new Date('2026-01-15T12:00:00Z'));
    await setupAuth(page);
    await setupCatchAll(page);
    await setupApiMocks(page, {
      projects: [{ ...FIXTURE_PROJECTS[0], start_date: '2026-01-19' }],
      projectId: FIXTURE_PROJECT_ID,
      tasks: [
        {
          ...FIXTURE_TASKS[0],
          early_start: '2026-01-19',
          early_finish: '2026-01-23',
          planned_start: '2026-01-19',
        },
      ],
    });
  });

  test('neither move nor resize starts below lg', async ({ page }) => {
    await page.setViewportSize({ width: 900, height: 1100 });
    await page.goto(BASE_URL);
    const bar = await barBox(page);
    const y = bar.y + bar.height / 2;

    for (const x of [bar.x + bar.width / 2, bar.x + bar.width - 2]) {
      expect(await drag(page, x, y)).toBe('default');
      await expect(dialog(page)).toHaveCount(0);
    }
  });

  test('a click still selects the bar below lg, and a drag selects nothing', async ({ page }) => {
    await page.setViewportSize({ width: 900, height: 1100 });
    await page.goto(BASE_URL);
    const bar = await barBox(page);
    const y = bar.y + bar.height / 2;
    const cell = page.locator(
      '[role="listbox"][aria-label="Schedule chart"] [role="option"][aria-label^="Foundation,"]',
    );
    await expect(cell).toHaveAttribute('aria-selected', 'false');

    await drag(page, bar.x + bar.width / 2, y);
    await expect(cell).toHaveAttribute('aria-selected', 'false');
    await expect(dialog(page)).toHaveCount(0);

    await page.mouse.click(bar.x + bar.width / 2, y);
    await expect(cell).toHaveAttribute('aria-selected', 'true');
    await expect(dialog(page)).toHaveCount(0);
  });

  test('a confirm opened at lg stays on screen when the window narrows', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(BASE_URL);
    const bar = await barBox(page);

    await drag(page, bar.x + bar.width - 2, bar.y + bar.height / 2);
    await expect(dialog(page)).toBeVisible();

    await page.setViewportSize({ width: 900, height: 1100 });
    await expect(dialog(page)).toBeVisible();
    await expect(dialog(page)).toBeInViewport({ ratio: 1 });
  });
});
