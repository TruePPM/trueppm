/**
 * The task drawer links a task between the Schedule and the Board on a hybrid
 * project: Show in Schedule lands on the row, scrolled to and pulsed; Show on
 * Board lands on the card, scrolled to, with its drawer open. Run on the v1
 * shell and on shell v2 (the two boards differ).
 */
import { test, expect, type Page } from './fixtures/coverage';
import { setupAuth, setupApiMocks, setupCatchAll } from './fixtures';

const PROJECT_ID = 'e2e-tvl-00000000-0000-0000-0000-000000005548';
const BASE = `/projects/${PROJECT_ID}`;
const SPRINT_ID = 'sprint-tvl-1';

const PROJECT = {
  id: PROJECT_ID,
  name: 'Link Test Project',
  description: '',
  start_date: '2026-06-01',
  calendar: 'default',
  agile_features: true,
  methodology: 'HYBRID',
  effective_methodology: 'HYBRID',
};

function task(id: string, name: string, wbs: string, over: Record<string, unknown> = {}) {
  return {
    id,
    wbs_path: wbs,
    name,
    parent_id: null,
    status: 'IN_PROGRESS',
    planned_start: '2026-06-02',
    early_start: '2026-06-02',
    early_finish: '2026-06-06',
    duration: 5,
    percent_complete: 0,
    is_critical: false,
    is_milestone: false,
    is_summary: false,
    total_float: null,
    predecessor_count: 0,
    is_blocked: false,
    linked_risks_count: 0,
    linked_risks_max_severity: null,
    sprint: null,
    ...over,
  };
}

// Enough rows that the target sits well below the first screen on both views.
const FILLER = Array.from({ length: 40 }, (_, i) =>
  task(`f-${i}`, `Filler ${i}`, `2.${i + 1}`, { parent_id: 'phase-1', sprint: SPRINT_ID }),
);
const TARGET = task('t-target', 'Target card', '2.41', { parent_id: 'phase-1', sprint: SPRINT_ID });
// No sprint: the Board link must still show it, whatever the default sprint scope is.
const UNSPRINTED = task('t-free', 'Unsprinted card', '2.42', { parent_id: 'phase-1' });
const PHASE = task('phase-1', 'Delivery', '2', { is_summary: true, duration: 50 });
const PHASE_1 = task('phase-0', 'Discovery', '1', { is_summary: true });
const UNDER_PHASE_1 = task('t-first', 'First card', '1.1', {
  parent_id: 'phase-0',
  sprint: SPRINT_ID,
});
// Shell v2 opens with only the current (here, first) phase expanded, so this one
// starts collapsed there. The v1 shell starts with everything expanded.
const PHASE_3 = task('phase-3', 'Hardening', '3', { is_summary: true });
const NESTED = task('t-nested', 'Nested card', '3.1', {
  parent_id: 'phase-3',
  sprint: SPRINT_ID,
});
const TASKS = [PHASE_1, UNDER_PHASE_1, PHASE, ...FILLER, TARGET, UNSPRINTED, PHASE_3, NESTED];

const SPRINT = {
  id: SPRINT_ID,
  server_version: 1,
  short_id: 'Link1',
  short_id_display: 'SP-Link1',
  qualified_id: 'SP-Link1',
  name: 'Link 1',
  goal: '',
  notes: '',
  start_date: '2026-06-01',
  finish_date: '2026-06-14',
  state: 'ACTIVE',
  target_milestone: null,
  capacity_points: null,
  wip_limit: null,
  exclude_from_velocity: false,
};

async function setup(page: Page, shellV2: boolean) {
  if (shellV2) {
    await page.addInitScript(() => {
      localStorage.setItem('trueppm.featureFlags', JSON.stringify({ shell_v2: true }));
    });
  }
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, {
    projects: [PROJECT],
    projectId: PROJECT_ID,
    tasks: TASKS,
    statusSummary: { task_count: TASKS.length },
  });
  await page.route(`**/api/v1/projects/${PROJECT_ID}/sprints/**`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ count: 1, next: null, previous: null, results: [SPRINT] }),
    }),
  );
}

for (const shellV2 of [false, true]) {
  test.describe(`task view links, ${shellV2 ? 'shell v2' : 'v1 shell'}`, () => {
    test.use({ viewport: { width: 1440, height: 900 } });
    test.beforeEach(({ page }) => setup(page, shellV2));

    test('Show in Schedule lands on the row, scrolled to and pulsed', async ({ page }) => {
      // Open: on shell v2 the hash survives but the pulse never fires (the row sits past
      // the 10-child cap and the deep-link consumer does not reach it).
      await page.goto(`${BASE}/board?task=${TARGET.id}&sprint=${SPRINT_ID}`);
      const link = page.getByRole('link', { name: 'Show in Schedule' });
      await expect(link).toBeVisible({ timeout: 15_000 });
      await expect(page.getByRole('link', { name: 'Show on Board' })).toHaveCount(0);
      await link.click();

      await expect(page.getByTestId('milestone-pulse-latch')).toHaveAttribute(
        'data-pulsed-task-id',
        TARGET.id,
        { timeout: 15_000 },
      );
      await expect(page.locator(`[data-row-id="${TARGET.id}"]`).first()).toBeInViewport();
      // After the pulse, so it also proves the page did not rewrite the link away.
      await expect(page).toHaveURL(new RegExp(`/schedule#task-${TARGET.id}$`));
    });

    test('Show on Board lands on the card, scrolled to, with its drawer open', async ({ page }) => {
      await page.goto(`${BASE}/schedule?task=${TARGET.id}`);
      const link = page.getByRole('link', { name: 'Show on Board' });
      await expect(link).toBeVisible({ timeout: 15_000 });
      await expect(page.getByRole('link', { name: 'Show in Schedule' })).toHaveCount(0);
      await link.click();

      await expect(page).toHaveURL(new RegExp(`/board\\?.*task=${TARGET.id}`));
      const card = page.locator(
        `[data-board-card="${TARGET.id}"], [data-board2-card="${TARGET.id}"]`,
      );
      await expect(card.first()).toBeInViewport({ timeout: 15_000 });
      // The drawer is open on the same task, and the link back is the one on offer.
      await expect(page.getByRole('link', { name: 'Show in Schedule' })).toBeVisible();
    });

    test('a task in no sprint still shows its card, with the scope named', async ({ page }) => {
      await page.goto(`${BASE}/schedule?task=${UNSPRINTED.id}`);
      await page.getByRole('link', { name: 'Show on Board' }).click();
      await expect(page).toHaveURL(/\/board\?.*sprint=none/);
      const card = (id: string) =>
        page.locator(`[data-board-card="${id}"], [data-board2-card="${id}"]`).first();
      await expect(card(UNSPRINTED.id)).toBeVisible({ timeout: 15_000 });
      // The v1 board reads "none" as All tasks. Shell v2 reads it as a filter and shows
      // it as a chip the user can remove, which brings the sprint's cards back.
      if (shellV2) {
        await expect(card(TARGET.id)).toHaveCount(0);
        await page.getByRole('button', { name: 'Remove Sprint: none filter' }).click();
        await expect(card(TARGET.id)).toBeAttached();
        await expect(card(UNSPRINTED.id)).toBeVisible();
      } else {
        await expect(card(TARGET.id)).toBeAttached();
      }
    });

    test('Show in Schedule opens a collapsed summary to reach the row', async ({ page }) => {
      await page.goto(`${BASE}/schedule`);
      const phase = page.locator(`[data-row-id="${PHASE_3.id}"]`).first();
      const nested = page.locator(`[data-row-id="${NESTED.id}"]`);
      if (!shellV2) {
        // Below 42 expanded rows, so not mounted until the phase above is folded.
        await page.getByRole('button', { name: /^Collapse Delivery/ }).click();
        await phase.getByRole('button', { name: /^Collapse Hardening/ }).click();
      }
      await expect(phase.getByRole('button', { name: /^Expand Hardening/ })).toBeVisible({
        timeout: 15_000,
      });
      await expect(nested).toHaveCount(0);

      // In-app from here: a click on the card, not a URL, opens the drawer.
      await page
        .getByRole('link', { name: shellV2 ? 'Deliver' : 'Board', exact: true })
        .first()
        .click();
      await page
        .locator(`[data-board-card="${NESTED.id}"], [data-board2-card="${NESTED.id}"]`)
        .first()
        .click();
      // The v1 card opens a popover first; its "Open detail" opens the drawer.
      if (!shellV2) await page.getByRole('button', { name: 'Open detail' }).click();
      await page.getByRole('link', { name: 'Show in Schedule' }).click();
      await expect(page.getByTestId('milestone-pulse-latch')).toHaveAttribute(
        'data-pulsed-task-id',
        NESTED.id,
        { timeout: 15_000 },
      );
      await expect(nested.first()).toBeInViewport();
    });
  });
}
