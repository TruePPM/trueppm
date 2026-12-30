import { test, expect, type Page } from './fixtures/coverage';
import { setupCatchAll } from './fixtures';
import { pinShellV1 } from './fixtures/shell-pin';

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

function sidebar(page: Page) {
  return page.locator('aside[aria-label="Primary navigation"]');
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

test('the previous layout program row shows the accent identity square; the name is the accessible signal', async ({
  page,
}) => {
  // Only the previous layout has a program accent square in the project list (#5638).
  await pinShellV1(page);
  await page.goto('/me/work');
  const sb = sidebar(page);
  // The Programs tree relocated into the Tier-3 Browse switcher (#1642) — open it.
  await sb.getByRole('button', { name: 'Browse projects and programs' }).click();
  // The program NAME is the row's open-button accessible name — the square is decorative.
  const nameBtn = sb.getByRole('button', { name: 'Cloud Migration', exact: true });
  await expect(nameBtn).toBeVisible();
  // The identity square (rule 158) is the direct-child aria-hidden span of the row,
  // filled with the program accent. (The v2 rail is a cross-program list, so each
  // program row carries the square; the scope picker it replaced is gone.)
  const row = nameBtn.locator('xpath=..');
  const square = row.locator('span[aria-hidden="true"]').first();
  await expect(square).toHaveCSS('background-color', ACCENT);
});

test('an unset-color program row draws a label-free tile — the name beside it is the signal (#3475)', async ({
  page,
}) => {
  // Only the previous layout has a program accent square in the project list (#5638).
  await pinShellV1(page);
  await page.goto('/me/work');
  const sb = sidebar(page);
  // The Programs tree relocated into the Tier-3 Browse switcher (#1642) — open it.
  await sb.getByRole('button', { name: 'Browse projects and programs' }).click();
  // Mobile Platform has no accent — its tile is the faint neutral square. It used to
  // carry "MP" at text-[7px] (issue 1051); two glyphs that small are guessed at, not
  // read, and rule 50 prohibits sub-floor type in every tree. What actually tells the
  // uncolored programs apart in this list is the NAME, which is right beside the tile
  // and is the row button's accessible name — so the tile is now a bare dot.
  const nameBtn = sb.getByRole('button', { name: 'Mobile Platform', exact: true });
  await expect(nameBtn).toBeVisible();
  const row = nameBtn.locator('xpath=..');
  const square = row.locator('span[aria-hidden="true"]').first();
  await expect(square).toBeVisible();
  await expect(square).toHaveText('');
  // …and nothing on the row renders below the 12px floor.
  const px = await square.evaluate((el) => Number.parseFloat(getComputedStyle(el).fontSize));
  expect(px).toBeGreaterThanOrEqual(12);
});
