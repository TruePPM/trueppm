import { test, expect } from './fixtures/coverage';
import type { Page } from './fixtures/coverage';
import { setupCatchAll } from './fixtures';
import { PID, setupFirstRun } from './fixtures/onboarding';

/**
 * First-run stage 2, "First project": pick a template, see its schedule before anything
 * exists, create, and land in the project.
 */

/** The stored run the server makes for a new project once its dates are computed. */
const FIRST_FORECAST = {
  project_id: PID,
  runs: 1000,
  p50: '2027-02-02',
  p80: '2027-02-09',
  p95: '2027-02-16',
  cpm_finish: '2027-01-29',
  delta_vs_cpm: { p50: 4, p80: 11, p95: 18 },
  confidence_curve: [
    { date: '2027-01-29', pct: 20 },
    { date: '2027-02-16', pct: 95 },
  ],
  histogram_buckets: [],
  sensitivity: [],
  forecast_diagnostic: null,
  last_run_at: '2026-12-24T00:00:00Z',
  status_date: null,
  risk_premium_state: 'not_run',
  forecast_staleness: 'current',
  plan_version: 1,
  plan_version_current: 1,
  risk_premium_days: null,
  risk_premium_ratio: null,
  risk_premium_band: null,
  risk_premium_as_of: null,
  risk_premium_reason: null,
  risk_premium_cpm_finish: null,
  risk_premium_p80: null,
};

/** Choose the template way and the one template, up to the preview step. */
async function openPreview(page: Page, template = /Facility fit-out/) {
  await page.goto('/onboarding');
  await expect(page.getByRole('radio', { name: /Start from a template/ })).toBeChecked();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('radio', { name: template }).check();
  await page.getByRole('button', { name: 'Preview schedule' }).click();
  await expect(page.getByRole('heading', { name: 'Set a start date', level: 1 })).toBeVisible();
}

test.describe('first-run: first project from a template', () => {
  test('previews the schedule, creates the project, and opens it at the end', async ({ page }) => {
    const captures = await setupFirstRun(page);
    await openPreview(page);

    const pane = page.getByRole('region', { name: 'Live preview' });
    await expect(pane.getByText('Jan 29, 2027', { exact: true })).toBeVisible();
    await expect(pane.getByText('No P80 yet.')).toBeVisible();
    await expect(pane.getByRole('row', { name: /Critical: Survey the site/ })).toBeVisible();
    expect(captures.creates).toEqual([]);

    // The dates follow the start date, from the server.
    await page.getByLabel('Start date', { exact: true }).fill('2027-03-01');
    await expect(pane.getByText('Mar 26, 2027', { exact: true })).toBeVisible();
    expect(captures.previews.at(-1)).toEqual({ start: '2027-03-01' });

    await page.getByLabel('Project name').fill('Clinic fit-out');
    await expect(pane.getByText('Clinic fit-out')).toBeVisible();
    const create = page.getByRole('button', { name: 'Create project' });
    expect((await create.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);
    await create.click();

    await expect(page.getByRole('heading', { name: 'Invite your team', level: 1 })).toBeVisible();
    // The template supplies the methodology, so the create says nobody picked it (#3430).
    expect(captures.creates).toEqual([
      {
        name: 'Clinic fit-out',
        start_date: '2027-03-01',
        methodology: 'WATERFALL',
        methodology_is_default: true,
      },
    ]);
    expect(captures.deletes).toBe(0);
    await expect(page.getByText('Your workspace is live')).toBeVisible();

    await page.getByRole('button', { name: 'Open my workspace' }).click();
    await expect(page).toHaveURL(new RegExp(`/projects/${PID}/schedule`));
  });

  test('a template with a range leads the preview with its P80', async ({ page }) => {
    await setupFirstRun(page, { ranged: true });
    await openPreview(page);

    const pane = page.getByRole('region', { name: 'Live preview' });
    await expect(pane.getByText('Feb 9, 2027', { exact: true })).toBeVisible();
    await expect(pane.getByText('P50 finish')).toBeVisible();
    await expect(pane.getByText('Planned finish (CPM)')).toBeVisible();
    await expect(pane.getByText('No P80 yet.')).toHaveCount(0);
  });

  test('a failed apply leaves no project behind and keeps the answers', async ({ page }) => {
    const captures = await setupFirstRun(page, { applyFails: true });
    await openPreview(page);
    await page.getByLabel('Project name').fill('Clinic fit-out');
    await page.getByRole('button', { name: 'Create project' }).click();

    await expect(page.getByRole('alert')).toContainText('Nothing was created.');
    expect(captures.deletes).toBe(1);
    await expect(page.getByLabel('Project name')).toHaveValue('Clinic fit-out');
    await expect(page.getByRole('heading', { name: 'Set a start date', level: 1 })).toBeVisible();
  });

  // #5650. It used to open on a product backlog reading "No stories yet", with no P80.
  test('the agile starter opens on a board with its rows and its first forecast', async ({
    page,
  }) => {
    // First, so every route registered after it wins.
    await setupCatchAll(page);
    await setupFirstRun(page, { agile: true, ranged: true });
    let asked = 0;
    await page.route(`**/api/v1/projects/${PID}/monte-carlo/latest/`, (route) => {
      asked += 1;
      // The run follows the recalculation, so the first answers find nothing.
      return asked < 3
        ? route.fulfill({ status: 404, contentType: 'application/json', body: '{"detail":"x"}' })
        : route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify(FIRST_FORECAST),
          });
    });
    await openPreview(page, /Scrum product team/);
    await page.getByLabel('Project name').fill('Patient portal');
    await page.getByRole('button', { name: 'Create project' }).click();
    await page.getByRole('button', { name: 'Open my workspace' }).click();

    await expect(page).toHaveURL(new RegExp(`/projects/${PID}/board`));
    await expect(page.getByText('Agree the product goal').first()).toBeVisible();
    await expect(page.getByText('No stories yet')).toHaveCount(0);
    const line = page.getByTestId('seed-banner-forecast');
    await expect(line).toHaveText('Computing the first forecast…');
    await expect(line).toHaveText('First forecast: P80 finish Feb 9, 2027.', { timeout: 15_000 });
  });

  test('no workspace templates yet offers the TruePPM ones', async ({ page }) => {
    await setupFirstRun(page);
    await page.goto('/onboarding');
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByRole('radio', { name: 'Workspace', exact: true }).check({ force: true });
    await expect(page.getByText('No workspace templates yet')).toBeVisible();
    await page.getByRole('button', { name: 'Show TruePPM templates' }).click();
    await expect(page.getByRole('radio', { name: /Facility fit-out/ })).toBeVisible();
  });
});
