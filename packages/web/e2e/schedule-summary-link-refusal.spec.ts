/**
 * An indent the server refuses because the row above would become a summary while it
 * still drives a Start-to-Start link (#4830, #4841).
 *
 * The invariant: the user is told WHY, in the server's own words naming the blocking
 * link, and the outline is unchanged. Before #4841 the indent endpoint's 400 was dropped
 * on the floor — no toast, and the session trail still said "Indented…".
 *
 * The 400 body is the real `{code, detail, blocking_dependencies}` shape from
 * `SummaryStartLinkBlock.body()` (docs/api/openapi.json, `summary_start_link`).
 */
import type { Page } from '@playwright/test';
import { test, expect } from './fixtures/coverage';
import { setupAuth, setupApiMocks, setupCatchAll } from './fixtures';

const PROJECT_ID = 'e2e-sumlink-00000000-0000-0000-0000-000000004841';
const BASE_URL = `/projects/${PROJECT_ID}/schedule`;

const PROJECTS = [
  {
    id: PROJECT_ID,
    name: 'Summary Link Project',
    description: '',
    start_date: '2026-04-01',
    calendar: 'default',
  },
];

function taskRow(id: string, wbs_path: string, name: string) {
  return {
    id,
    wbs_path,
    name,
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
  };
}

const TASKS = [
  taskRow('smob', '1', 'Mobilization'),
  taskRow('ssurvey', '2', 'Survey'),
  taskRow('stail', '3', 'Closeout'),
];

const DETAIL =
  '“Mobilization” cannot become a summary task: it drives “Closeout” (SS) with a ' +
  'Start-to-Start or Start-to-Finish link, and a summary cannot drive a successor from ' +
  'its start. Change those links to Finish-to-Start (or, for a Start-to-Start link, ' +
  'Finish-to-Finish), or delete them, first.';

async function indentSurvey(page: Page) {
  const row = page.getByRole('row').filter({ hasText: 'Survey' }).first();
  await expect(row).toBeVisible();
  await row.hover();
  await row.getByRole('button', { name: /^Indent Survey/ }).click();
}

test.describe('Schedule outline — summary_start_link refusal (#4841)', () => {
  test.beforeEach(async ({ page }) => {
    await setupAuth(page);
    await setupCatchAll(page);
    await setupApiMocks(page, { projects: PROJECTS, projectId: PROJECT_ID, tasks: TASKS });
  });

  test('a refused indent shows the server reason and changes nothing', async ({ page }) => {
    let indents = 0;
    await page.route('**/api/v1/projects/*/tasks/*/indent/', async (route) => {
      indents += 1;
      await route.fulfill({
        status: 400,
        json: {
          code: 'summary_start_link',
          detail: DETAIL,
          blocking_dependencies: [{ id: 'dep-1', dep_type: 'SS', successor_id: 'stail' }],
        },
      });
    });
    await page.goto(BASE_URL);
    await expect(page.getByRole('row').filter({ hasText: 'Survey' }).first()).toBeVisible();

    await indentSurvey(page);

    await expect.poll(() => indents).toBe(1);
    await expect(page.getByText(/cannot become a summary task/)).toBeVisible();
    await expect(page.getByText(/it drives “Closeout” \(SS\)/)).toBeVisible();
    // Unchanged: Survey is still a top-level row.
    await expect(page.getByRole('row').filter({ hasText: 'Survey' }).first()).toHaveAttribute(
      'aria-level',
      '1',
    );
  });

  test('an indent refused for any other reason stays silent as before', async ({ page }) => {
    await page.route('**/api/v1/projects/*/tasks/*/indent/', async (route) => {
      await route.fulfill({ status: 400, json: { detail: 'Nope.' } });
    });
    await page.goto(BASE_URL);
    await indentSurvey(page);
    await expect(page.getByText(/cannot become a summary task/)).toHaveCount(0);
  });
});
