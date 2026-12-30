/**
 * Read hides the create controls, and Read → Author on a baselined plan asks once
 * per baseline (#3748).
 *
 * Shell v2 has no mode chip: the mode is a row of the toolbar's More menu, so the
 * toggle and the check go through `fixtures/schedule-mode.ts`, which returns with
 * the confirm still open. The tests that state the mode (and the baseline it
 * protects) at rest expect the toolbar to say it, which shell v2 does not do yet.
 */
import type { Page } from '@playwright/test';
import { test, expect } from './fixtures/coverage';
import { setupAuth, setupApiMocks, setupCatchAll } from './fixtures';
import { expectScheduleMode, toggleAuthorMode } from './fixtures/schedule-mode';
import { scheduleToolbar } from './fixtures/shell2';

const PROJECT_ID = 'e2e-baseauth-0000-0000-0000-000000003748';
const BASE_URL = `/projects/${PROJECT_ID}/schedule`;

const PROJECT = [
  {
    id: PROJECT_ID,
    name: 'Baselined Plan',
    description: '',
    start_date: '2026-04-01',
    calendar: 'default',
    can_author: true,
  },
];

const TASKS = [
  {
    id: 'ba1',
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
    total_float: null,
    predecessor_count: 0,
    is_blocked: false,
    linked_risks_count: 0,
    linked_risks_max_severity: null,
  },
];

const BASELINE_V1 = {
  id: 'bl-0000-0000-0000-000000000001',
  project: PROJECT_ID,
  name: 'Baseline v1',
  created_by: null,
  created_at: '2026-04-01T09:00:00Z',
  is_active: true,
  has_cpm_dates: true,
  task_count: 1,
};

const BASELINES_URL = new RegExp(`/api/v1/projects/${PROJECT_ID}/baselines/(\\?.*)?$`);

async function gotoSchedule(
  page: Page,
  baselines: { status: 200; results: unknown[] } | { status: 500 },
): Promise<void> {
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, { projects: PROJECT, projectId: PROJECT_ID, tasks: TASKS });
  // Registered last so it wins over the catch-all.
  await page.route(BASELINES_URL, async (route) => {
    if (baselines.status === 500) {
      await route.fulfill({ status: 500, contentType: 'application/json', body: '{}' });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        count: baselines.results.length,
        next: null,
        previous: null,
        results: baselines.results,
      }),
    });
  });
  await page.goto(BASE_URL);
  await expect(page.getByText('Foundation').first()).toBeVisible();
}

/** The toolbar's baseline toggle, which appears once the baselines read has answered. */
const baselineToggle = (page: Page) => page.getByTestId('schedule-v2-baseline');
const confirm = (page: Page) => page.getByTestId('baselined-author-confirm');

test.describe('Schedule Read mode and baselined Author (#3748)', () => {
  test('Read hides the create controls, and the way back is immediate', async ({ page }) => {
    await gotoSchedule(page, { status: 200, results: [] });

    const addTask = page.getByRole('button', { name: /^Add task/ });
    await expect(addTask).toBeVisible();

    await toggleAuthorMode(page);
    await expectScheduleMode(page, 'read');
    await expect(addTask).toHaveCount(0);

    // No baseline, so the way back is immediate.
    await toggleAuthorMode(page);
    await expect(confirm(page)).toHaveCount(0);
    await expectScheduleMode(page, 'author');
    await expect(addTask).toBeVisible();
  });

  test('entering Author on a baselined plan asks once per baseline', async ({ page }) => {
    await gotoSchedule(page, { status: 200, results: [BASELINE_V1] });
    await expect(baselineToggle(page)).toBeVisible();

    // Author → Read never asks.
    await toggleAuthorMode(page);
    await expectScheduleMode(page, 'read');

    // Read → Author asks, and backing out stays in Read.
    await toggleAuthorMode(page);
    const dialog = page.getByRole('dialog', { name: 'This plan has a baseline' });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('Baseline v1');
    await dialog.getByRole('button', { name: 'Stay in Read' }).click();
    await expect(dialog).toHaveCount(0);
    await expectScheduleMode(page, 'read');

    // Continuing enters Author.
    await toggleAuthorMode(page);
    await dialog.getByRole('button', { name: 'Switch to Author' }).click();
    await expectScheduleMode(page, 'author');

    // Same baseline: the next round trip does not ask again.
    await toggleAuthorMode(page);
    await expectScheduleMode(page, 'read');
    await toggleAuthorMode(page);
    await expect(confirm(page)).toHaveCount(0);
    await expectScheduleMode(page, 'author');
  });

  test('a failed baselines read still asks rather than assuming none', async ({ page }) => {
    await gotoSchedule(page, { status: 500 });

    await toggleAuthorMode(page);
    await expectScheduleMode(page, 'read');
    await toggleAuthorMode(page);
    await expect(page.getByRole('dialog', { name: 'This plan may have a baseline' })).toBeVisible();
  });

  test('Read names the active baseline at rest, plainly, with the hint kept (#3757)', async ({
    page,
  }) => {
    await gotoSchedule(page, { status: 200, results: [BASELINE_V1] });
    await expect(baselineToggle(page)).toBeVisible();
    await toggleAuthorMode(page);
    await expectScheduleMode(page, 'read');

    await expect(scheduleToolbar(page)).toContainText('Read only');
    await expect(scheduleToolbar(page)).toContainText('Baseline v1');
    await expect(scheduleToolbar(page)).not.toContainText('vs Baseline v1');
  });

  test('Read claims no baseline when there is none or the read failed (#3757)', async ({
    page,
  }) => {
    await gotoSchedule(page, { status: 200, results: [] });
    await toggleAuthorMode(page);
    await expectScheduleMode(page, 'read');

    await expect(scheduleToolbar(page)).not.toContainText('Baseline');
    await expect(scheduleToolbar(page)).toContainText('Read only');
  });

  test('Read claims no baseline while the baselines read has failed (#3757)', async ({ page }) => {
    await gotoSchedule(page, { status: 500 });
    await toggleAuthorMode(page);
    await expectScheduleMode(page, 'read');

    await expect(scheduleToolbar(page)).not.toContainText('Baseline');
    await expect(scheduleToolbar(page)).toContainText('Read only');
  });
});

test.describe('Baselined Author acknowledgment on the server (#3756)', () => {
  const ACK_URL = new RegExp(
    `/api/v1/projects/${PROJECT_ID}/baselines/${BASELINE_V1.id}/acknowledgment/$`,
  );
  const ACKED = { acknowledged: true, acknowledged_at: '2026-04-02T09:00:00Z' };

  test('an acknowledgment from another device is not asked for again', async ({ page }) => {
    await gotoSchedule(page, { status: 200, results: [BASELINE_V1] });
    await page.route(ACK_URL, (route) => route.fulfill({ json: ACKED }));
    await page.reload();
    await expect(baselineToggle(page)).toBeVisible();

    await toggleAuthorMode(page);
    await toggleAuthorMode(page);
    await expect(confirm(page)).toHaveCount(0);
    await expectScheduleMode(page, 'author');
  });

  test('a failed acknowledgment read asks, and confirming still enters Author', async ({
    page,
  }) => {
    await gotoSchedule(page, { status: 200, results: [BASELINE_V1] });
    await page.route(ACK_URL, (route) => route.fulfill({ status: 500, json: {} }));
    await page.reload();
    await expect(baselineToggle(page)).toBeVisible();

    await toggleAuthorMode(page);
    await toggleAuthorMode(page);
    const posted = page.waitForRequest(
      (request) => request.method() === 'POST' && ACK_URL.test(request.url()),
    );
    await page.getByRole('button', { name: 'Switch to Author', exact: true }).click();
    await posted;
    await expectScheduleMode(page, 'author');
  });
});
