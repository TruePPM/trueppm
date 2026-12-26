import { test, expect, type Page } from './fixtures/coverage';
import { setupCatchAll } from './fixtures';
import { WORKSPACE } from './fixtures/onboarding';

/**
 * Intent prefetch (#5544): hovering a navigation control starts its destination's
 * first read, and the page then opens on that response instead of a skeleton.
 */

const pj = (v: unknown) => JSON.stringify(v);

const RESOURCE = {
  id: '00000000-0000-0000-0000-0000000000a1',
  server_version: 1,
  name: 'Alice Lee',
  email: 'alice@example.com',
  job_role: 'Engineer',
  calendar: null,
  max_units: '1.00',
  skills: [],
};

const PEOPLE_LOAD = {
  as_of: '2026-03-02T09:00:00Z',
  window: { start: '2026-03-02', end: '2026-03-08' },
  weeks: ['2026-03-02'],
  scope: {
    project_count: 1,
    withheld_project_count: 0,
    capacity_withheld_project_count: 0,
    program_id: null,
  },
  people: [],
  over_allocated_count: 0,
  reason: 'no_projects',
  definitions: { load_pct: 'Booked over capacity.', over_allocated_count: 'People over 100%.' },
};

const EMPTY_PAGE = { count: 0, next: null, previous: null, results: [] };

/** The reads the shell and the Directory tab make besides the two under test. */
const SHELL_READS: [string, unknown][] = [
  ['**/api/v1/workspace/', WORKSPACE],
  ['**/api/v1/me/notifications/**', EMPTY_PAGE],
  ['**/api/v1/programs/**', EMPTY_PAGE],
  ['**/api/v1/projects/', EMPTY_PAGE],
  ['**/api/v1/me/active-sprints/', []],
  ['**/api/v1/resource-skills/**', EMPTY_PAGE],
];

/** Set up `/people`, counting the roster reads. */
async function setup(page: Page) {
  await page.addInitScript(() => {
    localStorage.setItem(
      'trueppm-auth',
      JSON.stringify({
        state: { accessToken: 'e2e-token', refreshToken: 'e2e-refresh', isAuthenticated: true },
        version: 0,
      }),
    );
    localStorage.setItem('trueppm.featureFlags', JSON.stringify({ shell_v2: true }));
  });
  await setupCatchAll(page);
  for (const [url, body] of SHELL_READS) {
    await page.route(url, (r) =>
      r.fulfill({ status: 200, contentType: 'application/json', body: pj(body) }),
    );
  }
  await page.route('**/api/v1/auth/me/', (r) =>
    r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: pj({
        id: '7',
        username: 'dana',
        display_name: 'Dana',
        initials: 'D',
        email: 'dana@example.com',
        max_project_role: 200,
        workspace_role: null,
        can_access_admin_settings: false,
        default_landing: 'auto',
        landing: {
          intent: 'my_work',
          path: '/me/work',
          resolved_by: 'role_policy',
          home: 'contributor',
          home_program: null,
        },
      }),
    }),
  );
  await page.route('**/api/v1/edition/', (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: pj({ edition: 'community' }) }),
  );
  await page.route('**/api/v1/me/people-load/**', (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: pj(PEOPLE_LOAD) }),
  );
  const reads = { roster: 0 };
  await page.route('**/api/v1/resources/?**', async (r) => {
    reads.roster += 1;
    await r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: pj({ count: 1, next: null, previous: null, results: [RESOURCE] }),
    });
  });
  return reads;
}

test.describe('intent prefetch', () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test('hovering Directory reads the roster once, and the tab opens without a skeleton', async ({
    page,
  }) => {
    const reads = await setup(page);
    await page.goto('/people');
    const tab = page.getByRole('tab', { name: 'Directory' });
    await expect(page.getByRole('tab', { name: 'Capacity' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(reads.roster).toBe(0);

    const response = page.waitForResponse('**/api/v1/resources/?**');
    await tab.hover();
    await response;
    await expect(tab).toHaveAttribute('aria-selected', 'false');

    // Record any list skeleton that mounts from here on, however briefly.
    await page.evaluate(() => {
      const seen = window as unknown as { listSkeleton: boolean };
      seen.listSkeleton = false;
      new MutationObserver(() => {
        if (document.querySelector('[aria-label="Loading resources"]')) seen.listSkeleton = true;
      }).observe(document.body, { childList: true, subtree: true });
    });

    await tab.click();
    await expect(page.getByRole('tabpanel').getByText('Alice Lee').first()).toBeVisible();
    expect(
      await page.evaluate(() => (window as unknown as { listSkeleton: boolean }).listSkeleton),
    ).toBe(false);
    expect(reads.roster).toBe(1);
  });
});
