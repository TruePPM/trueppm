/**
 * In-product feedback / report-a-bug control (#2392).
 *
 * The privacy promise is only real if it holds against the running app, so this
 * spec watches the network while the control is opened rather than trusting the
 * unit-level mocks.
 */
import { readFile } from 'node:fs/promises';
import { test, expect, type Page } from './fixtures/coverage';
import { paletteSearch, setupAuth, setupApiMocks, setupCatchAll } from './fixtures';
import { searchButton } from './fixtures/shell2';

const PROJECT_ID = 'e2e-feedback-0000-0000-0000-000000002392';

/**
 * Whether `url`'s host is the issue tracker, by exact or subdomain match.
 *
 * Deliberately not `url.includes('gitlab.com')`: a substring test is also
 * satisfied by a path segment (`https://evil.test/gitlab.com/beacon`) and by a
 * lookalike host (`gitlab.com.evil.test`), so it does not actually express "the
 * request went to the tracker". Same reasoning — and same shape — as
 * `detectProviderForMock` in `task-external-links.spec.ts`. An unparseable URL
 * is not the tracker, so it falls through to `false`.
 */
function isTrackerHost(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).host.toLowerCase();
  } catch {
    return false;
  }
  return host === 'gitlab.com' || host.endsWith('.gitlab.com');
}

/** Minimal task fixture (#3388) — just enough for the Schedule grid to paint a row. */
const TASKS = [
  {
    id: 'ft1',
    wbs_path: '1',
    name: 'Kickoff',
    early_start: '2026-04-01',
    early_finish: '2026-04-03',
    duration: 3,
    percent_complete: 0,
    is_critical: false,
    is_milestone: false,
  },
  {
    id: 'ft2',
    wbs_path: '2',
    name: 'Design review',
    early_start: '2026-04-04',
    early_finish: '2026-04-08',
    duration: 5,
    percent_complete: 0,
    is_critical: false,
    is_milestone: false,
  },
];

async function setup(
  page: Page,
  opts: { enabled?: boolean; url?: string; tasks?: unknown[] } = {},
) {
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, {
    projects: [
      {
        id: PROJECT_ID,
        name: 'Feedback Project',
        description: '',
        start_date: '2026-04-01',
        calendar: 'default',
        program: null,
        program_detail: null,
        health: 'ON_TRACK',
        methodology: 'HYBRID',
        effective_methodology: 'HYBRID',
      },
    ],
    projectId: PROJECT_ID,
    tasks: opts.tasks ?? [],
  });
  await page.route('**/api/v1/workspace/', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        name: 'E2E',
        subdomain: 'e2e',
        timezone: '',
        fiscal_year_start_month: 1,
        fiscal_year_start_day: 1,
        fiscal_year_start_display: 'January 1',
        work_week: [true, true, true, true, true, false, false],
        default_project_view: 'SCHEDULE',
        allow_guests: false,
        public_sharing: false,
        public_sharing_override_policy: 'suggest',
        iteration_label: 'Sprint',
        iteration_label_override_policy: 'suggest',
        mc_history_enabled: true,
        mc_history_retention_cap: 50,
        mc_history_attribution_audience: 'scheduler_plus',
        mc_history_override_policy: 'suggest',
        task_duration_change_percent_policy: 'confirm',
        task_duration_change_percent_override_policy: 'suggest',
        estimation_scale: 'fibonacci',
        methodology: 'HYBRID',
        methodology_override_policy: 'suggest',
        attachments_enabled: true,
        allowed_attachment_types: [],
        attachments_override_policy: 'suggest',
        calendar: null,
        calendar_override_policy: 'suggest',
        feedback_enabled: opts.enabled ?? true,
        feedback_url: opts.url ?? '',
        logo_url: null,
      }),
    }),
  );
  await page.route('**/api/v1/edition/', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        edition: 'community',
        version: '0.4.0-beta.1',
        build_sha: 'deadbeefcafe1234',
      }),
    }),
  );
}

function openUserMenu(page: Page) {
  return page.getByRole('button', { name: /Account/ }).click();
}

test.describe('Report a bug (#2392)', () => {
  test('is reachable from the user menu and shows what would be sent', async ({ page }) => {
    await setup(page);
    await page.goto('/me/work');

    await openUserMenu(page);
    await page.getByRole('button', { name: 'Report a bug' }).click();

    const dialog = page.getByRole('dialog', { name: 'Report a bug or send feedback' });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('Nothing is sent from here');

    const body = dialog.getByLabel('Report contents');
    await expect(body).toContainText('0.4.0-beta.1');
    await expect(body).toContainText('community');
  });

  test('opening it makes NO request to the tracker or anywhere else', async ({ page }) => {
    await setup(page);
    await page.goto('/me/work');

    // Watch from the click onward: the promise is that a self-hosted instance
    // never phones home *because the control was used*.
    //
    // Scoped deliberately to (a) the tracker host and (b) any non-GET request:
    // those are the two shapes this feature could plausibly take if it were a
    // beacon. A blanket "no external request" assertion instead catches the
    // app's web-font fetch — a real air-gap concern, but a pre-existing and
    // app-wide one, tracked separately in #2419. Asserting it here would make
    // this spec fail for a reason that has nothing to do with feedback.
    const tracker: string[] = [];
    const writes: string[] = [];
    page.on('request', (req) => {
      const url = req.url();
      if (isTrackerHost(url)) tracker.push(url);
      if (req.method() !== 'GET') writes.push(`${req.method()} ${url}`);
    });

    await openUserMenu(page);
    await page.getByRole('button', { name: 'Report a bug' }).click();
    await expect(page.getByRole('dialog', { name: 'Report a bug or send feedback' })).toBeVisible();

    expect(tracker).toEqual([]);
    expect(writes).toEqual([]);
  });

  test('strips the project id and query string from the reported screen', async ({ page }) => {
    await setup(page);
    await page.goto(`/projects/${PROJECT_ID}/board?q=payroll`);

    await openUserMenu(page);
    await page.getByRole('button', { name: 'Report a bug' }).click();

    const body = page.getByRole('dialog').getByLabel('Report contents');
    await expect(body).toContainText('/projects/:id/board');
    await expect(body).not.toContainText(PROJECT_ID);
    await expect(body).not.toContainText('payroll');
  });

  test('is reachable from the command palette', async ({ page }) => {
    await setup(page);
    await page.goto('/me/work');

    await expect(searchButton(page)).toBeVisible();
    await page.keyboard.press('Control+k');
    const palette = page.getByRole('dialog', { name: 'Command palette' });
    await expect(palette).toBeVisible();

    await paletteSearch(page).fill('report a bug');
    await palette
      .getByRole('option', { name: /Report a bug/ })
      .first()
      .click();

    await expect(page.getByRole('dialog', { name: 'Report a bug or send feedback' })).toBeVisible();
  });

  test('is hidden entirely when the operator disables it', async ({ page }) => {
    await setup(page, { enabled: false });
    await page.goto('/me/work');

    await openUserMenu(page);
    // Hidden, not disabled: a locked-down install should not advertise a route
    // it has closed.
    await expect(page.getByRole('button', { name: 'Report a bug' })).toHaveCount(0);
  });

  test('points at the operator tracker when one is configured', async ({ page }) => {
    await setup(page, { url: 'https://helpdesk.internal/new' });
    await page.goto('/me/work');

    await openUserMenu(page);
    await page.getByRole('button', { name: 'Report a bug' }).click();

    await expect(
      page.getByRole('dialog').getByRole('link', { name: 'Continue to tracker' }),
    ).toHaveAttribute('href', /helpdesk\.internal/);
  });
});

test.describe('Report a bug — project size (#3388)', () => {
  test('includes the task count once the Schedule has loaded the project', async ({ page }) => {
    await setup(page, { tasks: TASKS });
    await page.goto(`/projects/${PROJECT_ID}/schedule`);
    // Wait for the fetched task list to actually paint — the signal that
    // `['tasks', PROJECT_ID]` is warm in the query cache, which is the only
    // thing the dialog reads from (no request of its own).
    await expect(page.getByText('Design review')).toBeVisible();

    await openUserMenu(page);
    await page.getByRole('button', { name: 'Report a bug' }).click();

    const body = page.getByRole('dialog').getByLabel('Report contents');
    await expect(body).toContainText('Project size: 2 tasks');
  });

  test('omits the project size on a page that never loaded a task list', async ({ page }) => {
    await setup(page);
    await page.goto('/me/work');

    await openUserMenu(page);
    await page.getByRole('button', { name: 'Report a bug' }).click();

    const body = page.getByRole('dialog').getByLabel('Report contents');
    await expect(body).not.toContainText('Project size');
  });
});

// #2398: building the file reads this instance's own API once. Everything after that has
// to work with the network gone, which is a stronger claim than counting requests.
for (const shellV2 of [false, true]) {
  test(`diagnostics: reviewed in full, saved offline, never sent (${shellV2 ? 'new' : 'current'} shell)`, async ({
    page,
    context,
  }) => {
    const bundle = { schema_version: 1, counts: { projects: 3, tasks: 1200 }, error_signatures: [] };
    await setup(page);
    await page.addInitScript((on) => {
      localStorage.setItem('trueppm.featureFlags', JSON.stringify({ shell_v2: on }));
    }, shellV2);
    await page.route('**/api/v1/auth/me/', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          id: '1',
          username: 'op',
          display_name: 'Operator',
          initials: 'OP',
          email: 'op@example.com',
          can_access_admin_settings: true,
          is_workspace_operator: true,
          landing: { intent: 'my_work', path: '/me/work', resolved_by: 'preference' },
        }),
      }),
    );
    let reads = 0;
    await page.route('**/api/v1/health/diagnostics/', (route) => {
      reads += 1;
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(bundle),
      });
    });
    await page.goto('/me/work');
    await openUserMenu(page);
    await page.getByRole('button', { name: 'Report a bug' }).click();
    const dialog = page.getByRole('dialog', { name: 'Report a bug or send feedback' });
    await expect(dialog.getByRole('button', { name: 'Include diagnostics' })).toBeVisible();
    expect(reads).toBe(0);

    await dialog.getByRole('button', { name: 'Include diagnostics' }).click();
    const shown = dialog.getByLabel('Diagnostics file contents');
    await expect(shown).toHaveValue(JSON.stringify(bundle, null, 2));

    const elsewhere: string[] = [];
    page.on('request', (req) => {
      const url = new URL(req.url());
      const isApp = url.origin === new URL(page.url()).origin || url.protocol === 'blob:';
      if (!isApp || url.pathname.includes('diagnostics')) elsewhere.push(req.url());
    });
    await context.setOffline(true);
    const download = page.waitForEvent('download');
    await dialog.getByRole('button', { name: 'Save file' }).click();
    const file = await download;
    expect(file.suggestedFilename()).toMatch(/^trueppm-diagnostics-.*\.json$/);
    expect(await readFile(await file.path(), 'utf8')).toBe(await shown.inputValue());
    await expect(dialog.getByRole('status')).toContainText('Attach it to your report yourself');
    expect(elsewhere).toEqual([]);
    expect(reads).toBe(1);
  });
}
