/**
 * Project settings, Effective configuration (#3717): which scope decided each inherited
 * setting, in both shells. Read-only, so the only writes to look for are none.
 */
import { test, expect, type Page } from './fixtures/coverage';
import { setupCatchAll } from './fixtures/api-mocks';
import { expectNoA11yViolations } from './fixtures/a11y';

const PROJECT_ID = '00000000-0000-4000-8000-000000003717';
const SETTINGS_URL = `**/api/v1/projects/${PROJECT_ID}/settings/**`;

const json = (body: unknown, status = 200) => ({
  status,
  contentType: 'application/json',
  body: JSON.stringify(body),
});

const setting = (over: Record<string, unknown> = {}) => ({
  value: true,
  inherited_value: true,
  source: 'workspace',
  overridable: true,
  locked_by: null,
  has_consumer: true,
  ...over,
});

const RESOLVED = {
  project: PROJECT_ID,
  program: null,
  settings: {
    methodology: setting({ value: 'HYBRID', inherited_value: 'HYBRID', source: 'project' }),
    near_critical_threshold_days: setting({ value: 5, inherited_value: 10, source: 'project' }),
    'surface_visibility.reporting': setting({ source: 'default' }),
    'surface_visibility.time_tracking': setting({ source: 'default', has_consumer: false }),
    public_sharing: setting({ value: false, inherited_value: false, source: 'program' }),
    mcp_enabled: setting({
      value: false,
      inherited_value: false,
      source: 'workspace',
      overridable: false,
      locked_by: 'parent_denial',
    }),
    'instance.mcp_enabled': setting({
      source: 'instance',
      overridable: false,
      locked_by: 'instance',
    }),
  },
  sections: {},
  not_composed: [],
};

async function setup(page: Page, { role = 400 } = {}) {
  await page.addInitScript(() => {
    localStorage.setItem(
      'trueppm-auth',
      JSON.stringify({
        state: { accessToken: 'e2e-token', refreshToken: 'e2e-refresh', isAuthenticated: true },
        version: 0,
      }),
    );
  });
  await setupCatchAll(page);
  await page.route('**/api/v1/auth/me/', (r) =>
    r.fulfill(
      json({
        id: 'u1',
        username: 'alice',
        display_name: 'Alice',
        initials: 'AL',
        email: 'alice@example.com',
        can_access_admin_settings: role >= 300,
      }),
    ),
  );
  await page.route('**/api/v1/edition/', (r) => r.fulfill(json({ edition: 'community' })));
  await page.route('**/api/v1/projects/', (r) =>
    r.fulfill(json({ count: 0, next: null, previous: null, results: [] })),
  );
  await page.route(`**/api/v1/projects/${PROJECT_ID}/members/**`, (r) =>
    r.fulfill(json([{ id: 'mem-1', role }])),
  );
  await page.route('**/api/v1/projects/*/presence/', (r) => r.fulfill(json([])));
  await page.route(`**/api/v1/projects/${PROJECT_ID}/`, (r) =>
    r.fulfill(
      json({
        id: PROJECT_ID,
        server_version: 1,
        name: 'Atlas Migration',
        description: '',
        start_date: '2026-01-01',
        calendar: null,
        estimation_mode: 'open',
        agile_features: true,
        iteration_label: 'Sprint',
        methodology: 'HYBRID',
        effective_methodology: 'HYBRID',
        inherited_methodology: 'HYBRID',
        my_role: role,
      }),
    ),
  );
  await page.route(`**/api/v1/projects/${PROJECT_ID}/methodology-provenance/`, (r) =>
    r.fulfill(json({ created_at: '2026-01-02T09:00:00Z', set_at: null, set_by: null })),
  );
}

const table = (page: Page) =>
  page.getByRole('table', { name: 'Inherited settings and what decided them' });
const row = (page: Page, name: RegExp) => table(page).getByRole('row', { name });

for (const [shell, query] of [
  ['the current shell', ''],
  ['shell v2', '?ff=shell_v2'],
] as const) {
  test(`an admin sees who decided each setting and can open it, in ${shell}`, async ({ page }) => {
    await setup(page);
    await page.route(SETTINGS_URL, (r) => r.fulfill(json(RESOLVED)));
    await page.goto(`/projects/${PROJECT_ID}/settings${query}#effective-configuration`);

    await expect(row(page, /^Public sharing/)).toContainText('Program');
    await expect(row(page, /^Reports view/)).toContainText('Methodology default');
    await expect(row(page, /^Methodology/)).toContainText(
      'No choice recorded since the project was created',
    );
    await expect(row(page, /^Agent read access/)).toContainText('No. The workspace blocked it');
    // The stored-but-unread toggle must not look like its wired siblings (#3400).
    await expect(row(page, /^Time tracking view/)).toContainText('Not enforced');
    await expect(row(page, /^Reports view/)).not.toContainText('Not enforced');
    await expectNoA11yViolations(page, {
      include: '[data-settings-section="effective-configuration"]',
    });

    // Twice: a hash-only link would scroll the first time and then never again (rule 402).
    const target = page.locator('[data-settings-field="Near-critical threshold"]');
    for (let i = 0; i < 2; i += 1) {
      await table(page).scrollIntoViewIfNeeded();
      await expect(target).not.toBeInViewport();
      await page.getByRole('link', { name: 'Open the Near-critical threshold setting' }).click();
      await expect(target).toBeInViewport();
    }
  });
}

test('a viewer reads the same table, with no links', async ({ page }) => {
  await setup(page, { role: 0 });
  await page.route(SETTINGS_URL, (r) => r.fulfill(json(RESOLVED)));
  await page.goto(`/projects/${PROJECT_ID}/settings#effective-configuration`);
  await expect(row(page, /^Public sharing/)).toContainText('Program');
  await expect(table(page).getByRole('link')).toHaveCount(0);
});

test('a failed read says so and recovers on Retry', async ({ page }) => {
  await setup(page);
  let healthy = false;
  await page.route(SETTINGS_URL, (r) =>
    r.fulfill(healthy ? json(RESOLVED) : json({ detail: 'boom' }, 500)),
  );
  await page.goto(`/projects/${PROJECT_ID}/settings#effective-configuration`);

  const section = page.getByRole('region', { name: 'Effective configuration', exact: true });
  await expect(section.getByText("Couldn't load the effective configuration.")).toBeVisible({
    timeout: 20_000,
  });
  await expect(table(page)).toHaveCount(0);

  healthy = true;
  await section.getByRole('button', { name: /retry/i }).click();
  await expect(row(page, /^Public sharing/)).toContainText('Program');
});
