/**
 * The band under the Schedule holds one dismissible hint at a time, and the
 * Board Filters popover stays inside the viewport (#5358).
 */
import { test, expect } from './fixtures/coverage';
import { pinShellV1 } from './fixtures/shell-pin';
import { setupAuth, setupApiMocks, setupCatchAll } from './fixtures';

const PROJECT_ID = 'e2e-hints-00000000-0000-0000-0000-000000005358';

test.describe('Schedule and Board chrome (#5358)', () => {
  test.beforeEach(async ({ page }) => {
    await setupAuth(page);
    await setupCatchAll(page);
    await setupApiMocks(page, {
      projects: [
        {
          id: PROJECT_ID,
          name: 'Chrome Project',
          description: '',
          start_date: '2026-04-01',
          calendar: 'default',
        },
      ],
      projectId: PROJECT_ID,
      tasks: [
        {
          id: 'h1',
          wbs_path: '1',
          name: 'Foundation',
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
          total_float: 0,
          predecessor_count: 0,
          is_blocked: false,
          linked_risks_count: 0,
          linked_risks_max_severity: null,
          is_untouched_seed: true,
        },
      ],
    });
  });

  test('one hint at a time: suggestions wait for the how-to bar to be dismissed', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1520, height: 900 });
    await page.goto(`/projects/${PROJECT_ID}/schedule`);
    const hide = page.getByRole('button', { name: /Hide the how-to bar/ });
    await expect(hide).toBeVisible();
    await expect(page.getByTestId('next-strip')).toHaveCount(0);
    await expect(page.getByTestId('schedule-legend')).toHaveCount(0);

    await hide.click();
    await expect(hide).toHaveCount(0);
    await expect(page.getByTestId('next-strip')).toBeVisible();
  });

  test('the Board Filters popover stays inside a 1512px viewport', async ({ page }) => {
    // The current (v1) shell is the one that carries this filter control.
    await pinShellV1(page);
    const width = 1512;
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`/projects/${PROJECT_ID}/board`);
    const trigger = page.getByTestId('board-filter-trigger');
    await expect(trigger).toBeVisible();
    const before = (await trigger.boundingBox())!;
    // Precondition: the trigger is on screen, but a 300px panel left-aligned to
    // it would overflow. Without this the checks below pass with no shift at all.
    expect(before.x + before.width).toBeLessThanOrEqual(width);
    expect(before.x + 300).toBeGreaterThan(width);

    await trigger.click();
    const panel = page.getByTestId('board-filter-panel');
    await expect(panel).toBeVisible();
    // Focusing into an overflowing panel scrolls the clipped view sideways, which
    // brings the panel "on screen" by dragging the board with it. So the trigger
    // must not have moved, or the bounds check proves nothing.
    await expect(panel.getByRole('checkbox').first()).toBeFocused();
    expect((await trigger.boundingBox())!.x).toBe(before.x);
    const box = await panel.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(width);
  });
});
