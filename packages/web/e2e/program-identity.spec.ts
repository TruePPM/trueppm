import { test, expect, type Page } from './fixtures/coverage';
import { setupCatchAll } from './fixtures';

/**
 * Program visual identity & wayfinding (#963).
 *
 * The per-program accent color renders as a rounded identity SQUARE on the
 * cross-program wayfinding lists (in shell v2, the Work page). The square is decorative (aria-hidden) — the
 * program NAME is always the accessible signal — and an accent-set program
 * fills the square with its color.
 */

function seedAuth(page: Page) {
  return page.addInitScript(() => {
    localStorage.setItem(
      'trueppm-auth',
      JSON.stringify({ state: { accessToken: 'e2e-token', isAuthenticated: true }, version: 0 }),
    );
  });
}

// Cloud Migration has an accent (#7C3AED → rgb(124, 58, 237)); Mobile Platform
// leaves it unset (neutral square).
const ACCENT = 'rgb(124, 58, 237)';
const PROGRAMS = [
  { id: 'pg-a', name: 'Cloud Migration', code: 'CLD', color: '#7C3AED' },
  { id: 'pg-b', name: 'Mobile Platform', code: '', color: null },
];

const PROJECTS = [
  {
    id: '1',
    name: 'Phoenix Rollout',
    program: 'pg-a',
    description: '',
    start_date: '2026-01-01',
    calendar: 'default',
  },
  {
    id: '2',
    name: 'Quartz Rollout',
    program: 'pg-b',
    description: '',
    start_date: '2026-01-01',
    calendar: 'default',
  },
];

function paginated<T>(results: T[]) {
  return JSON.stringify({ count: results.length, next: null, previous: null, results });
}

test.beforeEach(async ({ page }) => {
  await seedAuth(page);
  // Catch-all FIRST so an unmocked endpoint returns a typed 404 instead of
  // falling through and 401ing, which trips the token-refresh session
  // teardown and races the page render (#2366). Routes below win.
  await setupCatchAll(page);

  // Keep the session live so the SessionExpiredBanner overlay never intercepts
  // clicks (in-memory access token since #897).
  await page.route('**/api/v1/auth/me/', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        id: 'e2e-user',
        email: 'e2e@trueppm.local',
        username: 'e2e',
      }),
    }),
  );
  await page.route('**/api/v1/auth/token/refresh/', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ access: 'e2e-token-refreshed' }),
    }),
  );
  await page.route('**/api/v1/projects/**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: paginated(PROJECTS) }),
  );
  // The projects glob above also matches health-summary, which is a bare array,
  // not a page. Registered after it so this route wins.
  await page.route('**/api/v1/projects/health-summary/', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }),
  );
  await page.route('**/api/v1/programs/**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: paginated(PROGRAMS) }),
  );
  // Registered after the programs glob so it wins: this read has its own shape.
  await page.route('**/api/v1/programs/health-summary/', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: paginated([]) }),
  );
  await page.route('**/api/v1/me/work/**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        results: [],
        next: null,
        previous: null,
        due_today_count: 0,
        active_sprints: [],
        retro_action_items: [],
      }),
    }),
  );
});

test('the Work page program row shows the accent identity square; the name is the accessible signal', async ({
  page,
}) => {
  await page.goto('/work');
  // The program NAME is the row's accessible name; the square beside it is decorative.
  const row = page.getByRole('treeitem', { name: /Cloud Migration/ });
  await expect(row).toBeVisible();
  // Rule 158: a cross-program list marks each program with its accent square.
  const square = row.locator('span[aria-hidden="true"]').first();
  await expect(square).toHaveCSS('background-color', ACCENT);
});

test('an unset-color program row draws a label-free tile — the name beside it is the signal (#3475)', async ({
  page,
}) => {
  await page.goto('/work');
  // Mobile Platform has no accent: its tile is the faint neutral square with no initials
  // (rule 50 forbids sub-floor type), and the NAME beside it tells the programs apart.
  const row = page.getByRole('treeitem', { name: /Mobile Platform/ });
  await expect(row).toBeVisible();
  const square = row.locator('span[aria-hidden="true"]').first();
  await expect(square).toBeVisible();
  await expect(square).toHaveText('');
  // …and nothing on the row renders below the 12px floor.
  const px = await square.evaluate((el) => Number.parseFloat(getComputedStyle(el).fontSize));
  expect(px).toBeGreaterThanOrEqual(12);
});
