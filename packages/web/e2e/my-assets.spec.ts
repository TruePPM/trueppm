/**
 * My Assets personal surface E2E (#1980, ADR-0428).
 *
 * Golden path: navigate to /me/assets → the personal cross-project feed lists a
 * file row and a link row, each with its owning-project breadcrumb → the request
 * carries `mine=true` → a kind chip re-queries with `mine=true` preserved. Plus
 * the personal empty state. The workspace `GET /assets/` read is mocked; the
 * shell + auth come from the shared fixtures, and the catch-all 401-guard keeps
 * no unmocked request from tripping the session-expired modal.
 *
 * The second block reaches the page from the app (command palette and the My Work
 * header link) with shell v2 on and off (#5568).
 */
import { test, expect, type Page } from './fixtures/coverage';
import { openCommandPalette, setupAuth, setupApiMocks, setupCatchAll } from './fixtures';

const FEED = {
  results: [
    {
      kind: 'link',
      id: 'l1',
      title: 'PR 7',
      url: 'https://github.com/acme/api/pull/7',
      download_url: null,
      provider: 'github',
      status: 'open',
      preview_type: null,
      labels: ['spec'],
      task: { id: 't1', name: 'Login redesign' },
      project: { id: 'proj-pay', name: 'Payments' },
      program: { id: 'prog-plat', name: 'Platform' },
      added_by: null,
      added_at: '2026-03-01T12:05:00Z',
    },
    {
      kind: 'file',
      id: 'f1',
      title: 'requirements.pdf',
      url: null,
      download_url: '/api/v1/projects/proj-alpha/tasks/t2/attachments/f1/signed-url/',
      provider: null,
      status: null,
      preview_type: null,
      labels: [],
      task: { id: 't2', name: 'Foundation' },
      project: { id: 'proj-alpha', name: 'Alpha' },
      program: { id: 'prog-ga', name: 'GA Launch' },
      added_by: { id: 'u1', display_name: 'Alice' },
      added_at: '2026-03-01T12:00:00Z',
    },
  ],
  next_cursor: null,
};

const EMPTY_FEED = { results: [], next_cursor: null };

async function setup(page: Page, body: unknown = FEED): Promise<string[]> {
  await setupAuth(page);
  await setupApiMocks(page);
  await setupCatchAll(page);
  const assetUrls: string[] = [];
  // Registered last → wins over the catch-all for the workspace assets read.
  await page.route('**/api/v1/assets/**', (route) => {
    assetUrls.push(route.request().url());
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(body),
    });
  });
  return assetUrls;
}

test.describe('My Assets — personal surface (#1980, ADR-0428)', () => {
  test('lists my assets across projects, each with its project breadcrumb, and requests mine=true', async ({
    page,
  }) => {
    const assetUrls = await setup(page);
    await page.goto('/me/assets');

    // "Page rendered" signal — the heading only appears after the feed read resolves.
    await expect(page.getByRole('heading', { name: 'My Assets' })).toBeVisible({ timeout: 10_000 });
    await expect(page.getByText('Files and links on tasks assigned to you.')).toBeVisible();

    // Link row: external anchor + label pill.
    const link = page.getByRole('link', { name: /PR 7/ });
    await expect(link).toBeVisible();
    await expect(link).toHaveAttribute('href', 'https://github.com/acme/api/pull/7');

    // Cross-project context: each row carries its own project name.
    await expect(page.getByText('Payments', { exact: true })).toBeVisible();
    await expect(page.getByText('Alpha', { exact: true })).toBeVisible();
    await expect(page.getByText('requirements.pdf')).toBeVisible();

    // The workspace endpoint is always scoped to the caller — mine=true is baked in.
    await expect
      .poll(() => assetUrls.some((u) => /mine=true/.test(decodeURIComponent(u))))
      .toBe(true);
  });

  test('a kind chip re-queries with mine=true preserved', async ({ page }) => {
    const assetUrls = await setup(page);
    await page.goto('/me/assets');
    await expect(page.getByRole('heading', { name: 'My Assets' })).toBeVisible({ timeout: 10_000 });
    await expect(page.getByText('requirements.pdf')).toBeVisible();

    await page.getByRole('radio', { name: 'Files' }).click();
    await expect
      .poll(() =>
        assetUrls.some((u) => {
          const d = decodeURIComponent(u);
          return /kind=file/.test(d) && /mine=true/.test(d);
        }),
      )
      .toBe(true);
  });

  test('shows the personal empty state when I have no assets', async ({ page }) => {
    await setup(page, EMPTY_FEED);
    await page.goto('/me/assets');
    await expect(page.getByRole('heading', { name: 'My Assets' })).toBeVisible({ timeout: 10_000 });
    await expect(page.getByRole('heading', { name: 'No assets on your tasks yet' })).toBeVisible();
  });
});

/**
 * Reaching My Assets without typing its URL (#5568). Shell v2 has no rail row for
 * the page, so the command palette and the My Work header link are the routes.
 */
async function setupOnMyWork(page: Page, { shellV2 }: { shellV2: boolean }): Promise<void> {
  if (shellV2) {
    await page.addInitScript(() => {
      localStorage.setItem('trueppm.featureFlags', JSON.stringify({ shell_v2: true }));
    });
  }
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page);
  await page.route('**/api/v1/assets/**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(FEED) }),
  );
  // An empty task list: the header link must be there anyway.
  await page.route('**/api/v1/me/work/**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        results: [],
        next: null,
        previous: null,
        active_sprints: [],
        due_today_count: 0,
      }),
    }),
  );
  const reads: Record<string, unknown> = {
    'me/commitment-requests/': {
      pending_count: 0,
      slip_count: 0,
      injection_count: 0,
      oldest_requested_at: null,
      oldest_age_seconds: null,
      requests: [],
      truncated: false,
      as_of: '2026-03-01T12:00:00Z',
    },
    'me/time-entries/**': {
      results: [],
      totals: { by_day: {}, by_cell: {}, today_minutes: 0, week_minutes: 0 },
      submission: {
        week_start: '2026-02-23',
        submitted: false,
        submitted_at: null,
        status: 'draft',
        reviewer: null,
        reviewed_at: null,
        return_reason: '',
      },
    },
    'me/timer/': { active: false },
    'me/notifications/**': { count: 0, next: null, previous: null, results: [] },
    'resources/**': { count: 0, next: null, previous: null, results: [] },
    'programs/': { count: 0, next: null, previous: null, results: [] },
    'edition/': { edition: 'community' },
    'workspace/': {
      subdomain: 'e2e',
      fiscal_year_start_display: 'January',
      capabilities: [],
      logo_url: null,
    },
  };
  for (const [path, body] of Object.entries(reads)) {
    await page.route(`**/api/v1/${path}`, (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) }),
    );
  }
  await page.goto('/me/work');
  await expect(page.getByRole('heading', { level: 1, name: /Good / })).toBeVisible({
    timeout: 10_000,
  });
}

async function expectOnMyAssets(page: Page): Promise<void> {
  await expect(page).toHaveURL(/\/me\/assets$/);
  await expect(page.getByRole('heading', { name: 'My Assets' })).toBeVisible({ timeout: 10_000 });
}

test.describe('My Assets — reached from the app (#5568)', () => {
  for (const shellV2 of [true, false]) {
    const shell = shellV2 ? 'v2' : 'v1';
    test(`command palette, searching "attachments" (shell ${shell})`, async ({ page }) => {
      await setupOnMyWork(page, { shellV2 });
      await expect(page.getByTestId('shell2')).toHaveCount(shellV2 ? 1 : 0);
      const { dialog, search } = await openCommandPalette(page);
      await search.fill('attachments');
      await dialog.getByRole('option', { name: 'My Assets View', exact: true }).click();
      await expectOnMyAssets(page);
    });
  }

  test('My Work header link on desktop, without making the header taller', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await setupOnMyWork(page, { shellV2: true });
    const link = page.getByRole('main').getByRole('link', { name: 'My Assets' });
    await expect(link).toBeVisible();

    const header = page.locator('header', { has: page.getByRole('heading', { level: 1, name: /Good / }) });
    const withLink = (await header.boundingBox())!.height;
    // A CSS locator: once hidden, the link leaves the accessibility tree.
    const node = header.locator('a[href="/me/assets"]');
    await node.evaluate((el: HTMLElement) => (el.style.display = 'none'));
    const withoutLink = (await header.boundingBox())!.height;
    await node.evaluate((el: HTMLElement) => (el.style.display = ''));
    expect(withLink).toBe(withoutLink);

    await link.click();
    await expectOnMyAssets(page);
  });

  test('My Work header link on a phone has a 44px target', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await setupOnMyWork(page, { shellV2: true });
    const link = page.getByRole('main').getByRole('link', { name: 'My Assets' });
    await expect(link).toBeInViewport();
    const box = (await link.boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(box.width).toBeGreaterThanOrEqual(44);
    await link.click();
    await expectOnMyAssets(page);
  });
});
