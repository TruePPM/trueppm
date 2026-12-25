/**
 * Keyboard-only journeys (#2211): flows driven with no pointer, asserting where
 * focus is at each step (WCAG 2.1.1, 2.4.3).
 *
 * The other keyboard journeys that issue asked for live beside their feature:
 * dialog focus trap and restore in `focus-trap.spec.ts`, and the schedule
 * reschedule gesture in `schedule-preview-overlay.spec.ts` (nudge, cancel,
 * announcements) and `schedule-keyboard-reschedule-commit.spec.ts` (confirm).
 */
import { test, expect } from './fixtures/coverage';
import { setupAuth, setupApiMocks, setupCatchAll, setupTaskStore } from './fixtures';

const PROJECT_ID = 'e2e-kbdj-0000-0000-0000-000000002211';

const PROJECT = {
  id: PROJECT_ID,
  name: 'Keyboard Journey Project',
  description: '',
  start_date: '2026-04-01',
  calendar: 'default',
};

function row(id: string, wbs: string, name: string, extra: Record<string, unknown>) {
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
    total_float: null,
    predecessor_count: 0,
    is_blocked: false,
    linked_risks_count: 0,
    linked_risks_max_severity: null,
    server_version: 1,
    ...extra,
  };
}

const TASKS = [
  row('ph1', '1', 'Foundation', { is_summary: true, status: 'IN_PROGRESS' }),
  row('c1', '1.1', 'Frame wall', { parent_id: 'ph1' }),
];

test.beforeEach(async ({ page }) => {
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, { projects: [PROJECT], projectId: PROJECT_ID, tasks: TASKS });
  await page.setViewportSize({ width: 1280, height: 800 });
});

test('shell Tab order starts at the skip link, which jumps to the content', async ({ page }) => {
  await page.goto(`/projects/${PROJECT_ID}/overview`);
  const nav = page.getByRole('complementary', { name: 'Primary navigation' });
  await expect(nav).toBeVisible();

  const skipLink = page.getByRole('link', { name: 'Skip to main content' });
  await page.keyboard.press('Tab');
  await expect(skipLink).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Collapse navigation' })).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(skipLink).toBeFocused();

  await page.keyboard.press('Enter');
  await expect(page.locator('#main-content')).toBeFocused();
});

test('board card moves to another column with the keyboard alone', async ({ page }) => {
  const store = await setupTaskStore(page, { tasks: TASKS });
  await page.goto(`/projects/${PROJECT_ID}/board`);
  const title = page.getByRole('button', { name: /^Frame wall, .*complete/ });
  await expect(title).toBeVisible();

  const trigger = page.getByRole('button', { name: 'Actions for Frame wall' });
  await title.focus();
  await page.keyboard.press('Tab');
  await expect(trigger).toBeFocused();

  const menu = page.getByRole('menu', { name: 'Actions for Frame wall' });
  const moveTo = menu.getByRole('menuitem', { name: 'Move to…' });

  // Escape closes the menu and hands focus back to the trigger.
  await page.keyboard.press('Enter');
  await expect(moveTo).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(trigger).toBeFocused();

  await page.keyboard.press('Enter');
  await expect(moveTo).toBeFocused();
  await page.keyboard.press('Enter');
  await page.keyboard.press('ArrowDown');
  await expect(menu.getByRole('menuitem', { name: 'In Progress' })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(menu.getByRole('menuitem', { name: 'Review' })).toBeFocused();
  await page.keyboard.press('Enter');

  await expect.poll(() => store.patches.length).toBe(1);
  expect(store.patches[0]).toMatchObject({ status: 'REVIEW' });
  await expect(menu).toHaveCount(0);
});
