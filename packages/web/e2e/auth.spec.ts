import { test, expect } from './fixtures/coverage';
import { setupApiMocks, setupCatchAll } from './fixtures';

/**
 * Authentication E2E flows — login form happy path and error handling.
 *
 * These tests cover the critical "unauthenticated user can log in" flow
 * that smoke.spec.ts and schedule.spec.ts bypass by seeding localStorage.
 *
 * The auth token endpoint is intercepted with Playwright route mocking so
 * the test runs against the production build without a live Django backend.
 */

const AUTH_TOKEN_URL = '**/api/v1/auth/token/';

test.describe('Login flow', () => {
  test.beforeEach(async ({ page }) => {
    // Start from an unauthenticated state — no localStorage seed.
    await page.goto('/');
  });

  test('unauthenticated visit redirects to /login', async ({ page }) => {
    // RequireAuth should redirect any unauthenticated request to /login.
    await expect(page).toHaveURL(/\/login/, { timeout: 5_000 });
  });

  test('login page renders email and password fields', async ({ page }) => {
    await page.goto('/login');
    await expect(page.getByLabel('Email')).toBeVisible();
    await expect(page.getByLabel('Password', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible();
  });

  test('sign-in button is disabled with empty fields', async ({ page }) => {
    await page.goto('/login');
    await expect(page.getByRole('button', { name: 'Sign in' })).toBeDisabled();
  });

  test('successful login redirects to the app shell', async ({ page }) => {
    // Catch-all FIRST so an unmocked endpoint returns a typed 404 instead of
    // falling through and 401ing, which trips the token-refresh session
    // teardown and races the page render (#2366). Routes below win.
    await setupCatchAll(page);

    await page.route(AUTH_TOKEN_URL, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ access: 'mock-access-token' }),
      }),
    );
    // Stub the projects list so the app shell can render after redirect.
    await page.route('**/api/v1/projects/**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ count: 0, next: null, previous: null, results: [] }),
      }),
    );
    await page.route('**/api/v1/projects/*/presence/', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) }),
    );
    await page.route('**/api/v1/projects/*/status-summary/', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          task_count: 0,
          health_band: 'on_track',
          monte_carlo_p80: null,
          at_risk_count: 0,
          critical_count: 0,
          at_risk_tasks: [],
          critical_tasks: [],
          last_saved: null,
          recalculated_at: null,
        }),
      }),
    );

    await page.goto('/login');
    await page.getByLabel('Email').fill('sarah@example.com');
    await page.getByLabel('Password', { exact: true }).fill('correct-password');
    await page.getByRole('button', { name: 'Sign in' }).click();

    // Should land on the app shell (not /login).
    await expect(page).not.toHaveURL(/\/login/, { timeout: 5_000 });
    await expect(page.getByRole('navigation', { name: 'Workspace navigation' })).toBeVisible();
  });

  test('signing in from a shared board link lands on the board (#2061)', async ({ page }) => {
    const projectId = 'e2e-auth-00000000-0000-0000-0000-000000002061';
    const boardPath = `/projects/${projectId}/board`;
    await setupCatchAll(page);
    await setupApiMocks(page, {
      projectId,
      projects: [
        {
          id: projectId,
          name: 'Shared Board Project',
          description: '',
          start_date: '2026-04-01',
          calendar: 'default',
        },
      ],
      tasks: [],
    });
    await page.route(AUTH_TOKEN_URL, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ access: 'mock-access-token' }),
      }),
    );

    await page.goto(`/login?next=${encodeURIComponent(boardPath)}`);
    await page.getByLabel('Email').fill('sarah@example.com');
    await page.getByLabel('Password', { exact: true }).fill('correct-password');
    await page.getByRole('button', { name: 'Sign in' }).click();

    await expect(page).toHaveURL(new RegExp(`${boardPath}$`));
    await expect(page.getByRole('navigation', { name: 'Workspace navigation' })).toBeVisible();
    await expect(page.getByRole('button', { name: /^Group/ }).first()).toBeVisible();
  });

  test('invalid credentials shows error message', async ({ page }) => {
    await page.route(AUTH_TOKEN_URL, (route) =>
      route.fulfill({
        status: 401,
        contentType: 'application/json',
        body: JSON.stringify({ detail: 'No active account found with the given credentials' }),
      }),
    );

    await page.goto('/login');
    await page.getByLabel('Email').fill('sarah@example.com');
    await page.getByLabel('Password', { exact: true }).fill('wrong-password');
    await page.getByRole('button', { name: 'Sign in' }).click();

    await expect(page.getByRole('alert')).toContainText('Invalid email or password');
    // The refusal must also name the username path (#3468) — the server checks the
    // username first and the email second, and an invited user chose a username at
    // accept time, so copy naming only "email" points them at the wrong identifier.
    await expect(page.getByRole('alert')).toContainText('You can also sign in with your username');
    // Must stay on /login after failure.
    await expect(page).toHaveURL(/\/login/);
  });

  test('the identifier the user typed is posted verbatim — email or username (#3468)', async ({
    page,
  }) => {
    // The client does NOT resolve anything: it posts whatever was typed as
    // `username`, and the server matches the username first and falls back to
    // `email__iexact`. Pinning the wire body is what proves that division stayed
    // on the server — a client that "helpfully" reshaped the identifier would be a
    // second resolution nothing on the server side can see or gate.
    const posted: unknown[] = [];
    await page.route(AUTH_TOKEN_URL, async (route) => {
      posted.push(route.request().postDataJSON());
      await route.fulfill({
        status: 401,
        contentType: 'application/json',
        body: JSON.stringify({ detail: 'No active account found with the given credentials' }),
      });
    });

    for (const identifier of ['sarah.khoury@example.com', 'skhoury']) {
      await page.goto('/login');
      await page.getByLabel('Email').fill(identifier);
      await page.getByLabel('Password', { exact: true }).fill('any-password');
      await page.getByRole('button', { name: 'Sign in' }).click();
      await expect(page.getByRole('alert')).toBeVisible();
    }

    expect(posted.map((body) => (body as { username: string }).username)).toEqual([
      'sarah.khoury@example.com',
      'skhoury',
    ]);
  });

  test('network error shows generic error message', async ({ page }) => {
    await page.route(AUTH_TOKEN_URL, (route) => route.abort('failed'));

    await page.goto('/login');
    await page.getByLabel('Email').fill('sarah@example.com');
    await page.getByLabel('Password', { exact: true }).fill('any-password');
    await page.getByRole('button', { name: 'Sign in' }).click();

    await expect(page.getByRole('alert')).toContainText('unexpected error');
  });
});
