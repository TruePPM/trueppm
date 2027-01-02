import { test, expect, type Page } from './fixtures/coverage';
import { paletteSearch, setupAuth, setupApiMocks, setupCatchAll } from './fixtures';
import { searchButton } from './fixtures/shell2';

/**
 * Settings findability (ADR-0606).
 *
 * FEATURE A (#2320) — the desktop settings rail filter: type to narrow the
 * section list, empty state, clear, and Enter-to-jump.
 * FEATURE B (#2319) — the ⌘K "Settings" query-only group indexing individual
 * settings sections (tested via the ungated Personal sections, which need no
 * workspace-admin role).
 *
 * All API calls are route-mocked; no server required.
 */

// ── Feature A: rail filter ────────────────────────────────────────────────────

const PROJECT_ID = 'e2e-find-00000000-0000-0000-0000-000000002320';

const FIXTURE_PROJECT = {
  id: PROJECT_ID,
  server_version: 1,
  name: 'Atlas Migration',
  description: 'Original description.',
  start_date: '2026-01-01',
  calendar: 'default',
  estimation_mode: 'open',
  agile_features: false,
  methodology: 'HYBRID',
};

const FIXTURE_ME = {
  can_access_admin_settings: true,
  id: 'u-alice',
  username: 'alice',
  display_name: 'Alice',
  initials: 'AL',
  email: 'alice@example.com',
};

async function setupProjectSettings(page: Page) {
  await page.addInitScript(() => {
    localStorage.setItem(
      'trueppm-auth',
      JSON.stringify({
        state: { accessToken: 'e2e-token', refreshToken: 'e2e-refresh', isAuthenticated: true },
        version: 0,
      }),
    );
  });
  const pj = (data: unknown) => JSON.stringify(data);

  await setupCatchAll(page);
  await page.route('**/api/v1/projects/', (r) =>
    r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: pj({ count: 1, next: null, previous: null, results: [FIXTURE_PROJECT] }),
    }),
  );
  await page.route(`**/api/v1/projects/${PROJECT_ID}/`, (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: pj(FIXTURE_PROJECT) }),
  );
  await page.route('**/api/v1/auth/me/', (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: pj(FIXTURE_ME) }),
  );
  await page.route('**/api/v1/projects/*/presence/', (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: pj([]) }),
  );
  await page.route('**/api/v1/projects/*/status-summary/', (r) =>
    r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: pj({
        task_count: 0,
        health_band: 'on_track',
        monte_carlo_p80: null,
        at_risk_count: 0,
        critical_count: 0,
      }),
    }),
  );
  await page.route('**/api/v1/projects/*/attention/', (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: pj({ items: [] }) }),
  );
  await page.route('**/api/v1/projects/*/my-tasks/', (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: pj({ tasks: [] }) }),
  );
  await page.route(`**/api/v1/projects/${PROJECT_ID}/members/**`, (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: pj([]) }),
  );
  // Resolve self to Admin (role 400) so the shell renders fully (mirrors
  // settings-shell-ux.spec). Registered after the roster route → wins LIFO for self.
  await page.route(
    (url) =>
      url.pathname.endsWith(`/projects/${PROJECT_ID}/members/`) &&
      url.searchParams.get('self') === 'true',
    (r) =>
      r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: pj([{ id: 'self', role: 400 }]),
      }),
  );
  await page.route('**/api/v1/me/notifications/**', (r) =>
    r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: pj({ count: 0, next: null, previous: null, results: [] }),
    }),
  );
  await page.route('**/api/v1/me/notification-preferences/**', (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: pj([]) }),
  );
}

test.describe('Settings rail filter (#2320)', () => {
  test('narrows to matching sections, shows the empty state, and clears', async ({ page }) => {
    await setupProjectSettings(page);
    await page.goto(`/projects/${PROJECT_ID}/settings/general`);

    const filter = page.getByRole('searchbox', { name: 'Filter settings sections' });
    await expect(filter).toBeVisible();
    // Gate on the rail being populated before filtering.
    await expect(page.getByRole('button', { name: 'General', exact: true })).toBeVisible();

    // Narrow: only Access survives; General and the Danger/Lifecycle group drop.
    await filter.fill('access');
    await expect(page.getByRole('button', { name: 'Access', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'General', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Lifecycle', exact: true })).toHaveCount(0);

    // Empty state.
    await filter.fill('zzzznomatch');
    await expect(page.getByText(/No settings match/)).toBeVisible();

    // Clear restores the full rail.
    await page.getByRole('button', { name: 'Clear filter' }).click();
    await expect(page.getByRole('button', { name: 'General', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Access', exact: true })).toBeVisible();
  });

  test('Enter jumps to the first match', async ({ page }) => {
    await setupProjectSettings(page);
    await page.goto(`/projects/${PROJECT_ID}/settings/general`);

    const filter = page.getByRole('searchbox', { name: 'Filter settings sections' });
    await expect(page.getByRole('button', { name: 'General', exact: true })).toBeVisible();
    await filter.fill('methodolog');
    await filter.press('Enter');
    // Scroll-spy hash reflects the jumped section; same page (no route change).
    // 'methodolog' now matches the consolidated row's keywords (#2969) — the
    // vocabulary of all three retired rows moved onto it, so the filter still
    // finds it and jumps somewhere real.
    await expect(page).toHaveURL(/#how-this-team-works/);
    // Filter cleared, rail restored.
    await expect(filter).toHaveValue('');
    await expect(page.getByRole('button', { name: 'General', exact: true })).toBeVisible();
  });
});

test.describe('Field-level search and deep link (#2324)', () => {
  test('the rail filter finds a control by its synonym and focuses it', async ({ page }) => {
    await setupProjectSettings(page);
    await page.goto(`/projects/${PROJECT_ID}/settings`);
    const filter = page.getByRole('searchbox', { name: 'Filter settings sections' });
    await expect(page.getByRole('button', { name: 'General', exact: true })).toBeVisible();

    await filter.fill('column limit');
    await page.getByRole('button', { name: 'Column WIP limits' }).click();

    const link = page.getByRole('link', { name: 'Columns & WIP limits' });
    await expect(link).toBeFocused();
    await expect(link).toBeInViewport();
    await expect(page).toHaveURL(/#how-this-team-works$/);
  });

  test('⌘K deep-links to a control and focuses it', async ({ page }) => {
    await setupProjectSettings(page);
    await page.goto(`/projects/${PROJECT_ID}/settings`);
    await expect(page.getByRole('button', { name: 'General', exact: true })).toBeVisible();

    await page.keyboard.press('Control+k');
    await paletteSearch(page).fill('time zone');
    await page
      .getByRole('dialog', { name: 'Command palette' })
      .getByRole('option', { name: /^Timezone Project/ })
      .click();

    const row = page.locator('[data-settings-section="general"] [data-settings-field="Timezone"]');
    await expect(row).toBeInViewport();
    await expect(row.locator(':focus')).toHaveCount(1);
    await expect(page).toHaveURL(/#general$/);
  });
});

async function openPaletteAndPick(page: Page, query: string, option: RegExp) {
  await page.keyboard.press('Control+k');
  await paletteSearch(page).fill(query);
  await page
    .getByRole('dialog', { name: 'Command palette' })
    .getByRole('option', { name: option })
    .click();
}

test.describe('Field deep links in the other scopes (#2324)', () => {
  async function setup(page: Page, role: number): Promise<void> {
    await setupAuth(page);
    await setupCatchAll(page);
    await setupApiMocks(page, {
      projects: [{ id: PROJECT_ID, name: 'Atlas Migration' }],
      projectId: PROJECT_ID,
    });
    await page.route(`**/api/v1/projects/${PROJECT_ID}/`, (r) =>
      r.fulfill({ json: { ...FIXTURE_PROJECT, my_role: role } }),
    );
    await page.route('**/api/v1/auth/me/', (r) =>
      r.fulfill({ json: { ...FIXTURE_ME, workspace_role: role } }),
    );
  }

  test('personal: ⌘K focuses a control on a personal page', async ({ page }) => {
    await setup(page, 300);
    await page.goto('/me/work');
    await expect(searchButton(page)).toBeVisible();
    await openPaletteAndPick(page, 'date format', /^Date format/);

    const field = page.locator('[data-settings-field="Date format"]');
    await expect(field).toBeInViewport();
    await expect(field.locator(':focus')).toHaveCount(1);
    await expect(page).toHaveURL(/\/me\/settings\/general$/);
  });

  test('workspace: ⌘K focuses a retention schedule control', async ({ page }) => {
    await setup(page, 300);
    await page.route('**/api/v1/health/retention/', (r) =>
      r.fulfill({
        json: {
          policies: [
            {
              key: 'TRUEPPM_HISTORY_RETENTION_DAYS',
              label: 'Event history',
              note: 'Change history',
              unit: 'days',
              value: 90,
              enabled: true,
              row_count: 0,
              bytes: 0,
            },
          ],
          schedule: {
            frequency: 'daily',
            day_of_week: null,
            time_of_day_utc: '02:00:00',
            on_failure: 'continue',
          },
          runs: [],
        },
      }),
    );
    await page.goto('/me/work');
    await expect(searchButton(page)).toBeVisible();
    await openPaletteAndPick(page, 'time of day', /^Time of day/);

    const field = page.locator('[data-settings-field="Time of day"]');
    await expect(field).toBeInViewport();
    await expect(field.locator('input')).toBeFocused();
    await expect(page).toHaveURL(/\/settings#retention$/);
  });

  test('program: the rail filter focuses a control', async ({ page }) => {
    await setup(page, 300);
    await page.route('**/api/v1/programs/prog-1/', (r) =>
      r.fulfill({
        json: { id: 'prog-1', name: 'Apollo', code: 'APL', my_role: 300, project_count: 0 },
      }),
    );
    await page.goto('/programs/prog-1/settings');
    const filter = page.getByRole('searchbox', { name: 'Filter settings sections' });
    await filter.fill('target date');
    await page.getByRole('button', { name: 'Target date' }).click();

    await expect(page.locator('[data-settings-field="Target date"] input')).toBeFocused();
    await expect(page).toHaveURL(/#general$/);
  });

  test('a role-gated control is not offered below its role', async ({ page }) => {
    // Workspace admin with no project membership: admin rail, but no Budget rows.
    await setup(page, 300);
    await page.route(`**/api/v1/projects/${PROJECT_ID}/`, (r) =>
      r.fulfill({ json: { ...FIXTURE_PROJECT, my_role: null } }),
    );
    await page.goto(`/projects/${PROJECT_ID}/settings`);
    const filter = page.getByRole('searchbox', { name: 'Filter settings sections' });
    await expect(page.getByRole('button', { name: 'General', exact: true })).toBeVisible();

    // The section still answers; the control inside it is withheld.
    await filter.fill('who sees cost');
    await expect(page.getByText(/No settings match/)).toBeVisible();
    await filter.fill('stale-task');
    await expect(
      page.getByRole('button', { name: 'Stale-task nudge after', exact: true }),
    ).toBeVisible();
  });
});

// ── Feature B: ⌘K settings-section indexing ──────────────────────────────────

test.describe('Command palette settings sections (#2319)', () => {
  async function setup(page: Page): Promise<void> {
    await setupAuth(page);
    await setupCatchAll(page);
    await setupApiMocks(page, {
      projects: [{ id: 'find-proj', name: 'Apollo' }],
      projectId: 'find-proj',
    });
    await page.goto('/me/work');
  }

  test('indexes a personal settings section under a query-only Settings group', async ({
    page,
  }) => {
    await setup(page);
    await expect(searchButton(page)).toBeVisible();
    await page.keyboard.press('Control+k');
    const dialog = page.getByRole('dialog', { name: 'Command palette' });
    await expect(dialog).toBeVisible();

    // Cold: the section is query-only, so it is absent until we type.
    await expect(dialog.getByRole('option', { name: /API tokens/ })).toHaveCount(0);

    // A keyword synonym ("pat") surfaces the personal "API tokens" section.
    await paletteSearch(page).fill('pat');
    const option = dialog.getByRole('option', { name: /API tokens/ });
    await expect(option).toBeVisible();

    // Selecting it deep-links to the personal settings route.
    await option.click();
    await expect(page).toHaveURL(/\/me\/settings\/api-tokens/);
  });
});
