import { test, expect } from './fixtures/coverage';
import { setupCatchAll } from './fixtures/api-mocks';

/**
 * Project Settings → Diagnostics → "Export schedule for a bug report" (#5197).
 *
 * Scheduler and above see the section and the download fires through the
 * authenticated blob path; a busy engine (503) and a throttle (429) surface a
 * message that names the wait; Member and Viewer never see the section.
 */

const PROJECT_ID = 'e2e-bugreport-00000000-0000-0000-0000-000000005197';
const EXPORT_URL = `**/api/v1/projects/${PROJECT_ID}/schedule/bug-report-export/`;

type Page = import('@playwright/test').Page;

const FIXTURE_ME = {
  can_access_admin_settings: false,
  id: 'user-sam',
  username: 'sam',
  display_name: 'Sam',
  initials: 'SA',
  email: 'sam@example.com',
};

async function setup(page: Page, myRole: number | null, meExtra: Record<string, unknown> = {}) {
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
  const project = {
    id: PROJECT_ID,
    server_version: 1,
    name: 'Atlas Migration',
    code: 'atlas',
    start_date: '2026-01-01',
    calendar: 'default',
    methodology: 'HYBRID',
    my_role: myRole,
  };
  await setupCatchAll(page);
  await page.route('**/api/v1/auth/me/', (r) =>
    r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: pj({ ...FIXTURE_ME, ...meExtra }),
    }),
  );
  await page.route('**/api/v1/edition/', (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: pj({ edition: 'community' }) }),
  );
  await page.route('**/api/v1/projects/', (r) =>
    r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: pj({ results: [project], count: 1, next: null, previous: null }),
    }),
  );
  await page.route(`**/api/v1/projects/${PROJECT_ID}/`, (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: pj(project) }),
  );
}

test.describe('Project Diagnostics: schedule export for a bug report', () => {
  test('Scheduler downloads the file under the server-named filename', async ({ page }) => {
    await setup(page, 200);
    await page.route(EXPORT_URL, (r) =>
      r.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: {
          'Content-Disposition': 'attachment; filename="trueppm-schedule-e2e-bugr.json"',
          'Access-Control-Expose-Headers': 'Content-Disposition',
        },
        body: JSON.stringify({
          format_version: 1,
          engine_version: '0.5.0',
          engine_input: {},
          verdict: {},
        }),
      }),
    );
    await page.goto(`/projects/${PROJECT_ID}/settings#diagnostics`);

    const button = page.getByRole('button', { name: 'Download schedule file' });
    await expect(button).toBeVisible();
    const [download] = await Promise.all([page.waitForEvent('download'), button.click()]);
    expect(download.suggestedFilename()).toBe('trueppm-schedule-e2e-bugr.json');
    await expect(page.getByRole('status').filter({ hasText: 'Downloaded' })).toBeVisible();
  });

  test('busy engine shows the wait and the button stays usable', async ({ page }) => {
    await setup(page, 200);
    await page.route(EXPORT_URL, (r) =>
      r.fulfill({ status: 503, headers: { 'Retry-After': '7' }, body: '' }),
    );
    await page.goto(`/projects/${PROJECT_ID}/settings#diagnostics`);
    await page.getByRole('button', { name: 'Download schedule file' }).click();

    await expect(page.getByRole('alert').filter({ hasText: 'engine is busy' })).toContainText(
      'Try again in 7 seconds',
    );
    await expect(page.getByRole('button', { name: 'Download schedule file' })).toBeEnabled();
  });

  test('throttled export shows the wait from Retry-After', async ({ page }) => {
    await setup(page, 300);
    await page.route(EXPORT_URL, (r) =>
      r.fulfill({
        status: 429,
        contentType: 'application/json',
        headers: { 'Retry-After': '42' },
        body: JSON.stringify({
          detail: 'Request was throttled. Expected available in 42 seconds.',
        }),
      }),
    );
    await page.goto(`/projects/${PROJECT_ID}/settings#diagnostics`);
    await page.getByRole('button', { name: 'Download schedule file' }).click();

    await expect(page.getByRole('alert').filter({ hasText: 'too many times' })).toContainText(
      'in 42 seconds',
    );
  });

  for (const [label, role] of [
    ['Member', 100],
    ['Viewer', 1],
  ] as const) {
    test(`${label} does not see the section or the button`, async ({ page }) => {
      await setup(page, role);
      await page.goto(`/projects/${PROJECT_ID}/settings`);
      await expect(page.getByText('Your project').first()).toBeVisible();
      await expect(page.getByRole('button', { name: 'Download schedule file' })).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Diagnostics' })).toHaveCount(0);
    });
  }

  test('a workspace admin who is not a project member sees no Diagnostics (server 403s non-members)', async ({
    page,
  }) => {
    await setup(page, null, { workspace_role: 300, can_access_admin_settings: true });
    await page.goto(`/projects/${PROJECT_ID}/settings`);
    await expect(page.getByRole('button', { name: 'General' })).toBeVisible();
    const rail = page.getByRole('navigation', { name: 'Settings sections' });
    await rail.getByRole('button', { name: 'Advanced' }).click();
    await expect(rail.getByRole('button', { name: 'Baselines' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Diagnostics' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Download schedule file' })).toHaveCount(0);
  });
});
