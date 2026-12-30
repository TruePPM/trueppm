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
import { DEFAULT_USER } from './fixtures/api-mocks';
import { pinShellV1, pinShellV2 } from './fixtures/shell-pin';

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
const HEADER_DATA = {
  empty: { tasks: [], dueToday: 0, todayMinutes: 0, weekMinutes: 0 },
  // Everything the header can show: the project facet (two projects), the blocked
  // chip, the logged-time chip and a two-clause subline.
  populated: {
    tasks: [headerTask('a', 'Payments platform migration', false), headerTask('b', 'Alpha', true)],
    dueToday: 12,
    todayMinutes: 95,
    weekMinutes: 1475,
  },
};

function headerTask(id: string, projectName: string, isBlocked: boolean) {
  return {
    id: `task-${id}`,
    short_id: `PRJ-0${id}`,
    name: `Task ${id}`,
    project_id: `proj-${id}`,
    project_name: projectName,
    program_id: null,
    program_name: null,
    program_color: null,
    sprint_id: null,
    sprint_name: null,
    status: 'IN_PROGRESS',
    story_points: 3,
    remaining_points: 2,
    due: '2026-05-30',
    due_source: 'planned',
    is_critical: true,
    group: 'upcoming',
    is_blocked: isBlocked,
    blocked_reason: isBlocked ? 'Waiting on access' : '',
    blocker_type: '',
    blocked_age_seconds: null,
    server_version: 1,
    url: `/projects/proj-${id}/schedule?task=task-${id}`,
  };
}

const LONG_NAME = 'Alexandria Montgomery-Featherstonehaugh';

async function setupOnMyWork(
  page: Page,
  {
    shellV2,
    data = HEADER_DATA.empty,
    displayName,
  }: { shellV2: boolean; data?: (typeof HEADER_DATA)['populated' | 'empty']; displayName?: string },
): Promise<void> {
  // Both ways: unpinned is shell v2, so a "shell v1" case that says nothing would test v2.
  await (shellV2 ? pinShellV2(page) : pinShellV1(page));
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, {
    user: displayName ? { ...DEFAULT_USER, display_name: displayName } : undefined,
  });
  await page.route('**/api/v1/assets/**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(FEED) }),
  );
  await page.route('**/api/v1/me/work/**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        results: data.tasks,
        next: null,
        previous: null,
        active_sprints: [],
        due_today_count: data.dueToday,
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
      totals: {
        by_day: {},
        by_cell: {},
        today_minutes: data.todayMinutes,
        week_minutes: data.weekMinutes,
      },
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

/**
 * Header height with the link laid out and removed, and the height that really
 * receives a click, measured in one frame.
 */
async function measureHeader(page: Page, width: number) {
  await page.setViewportSize({ width, height: 900 });
  return page.evaluate(async () => {
    await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
    const link = document.querySelector<HTMLElement>('main header a[href="/me/assets"]')!;
    const header = link.closest('header')!;
    const text = (link.firstElementChild ?? link).getBoundingClientRect();
    // A layout box says nothing about what is painted over it, so hit-test: in
    // each column of the visible text, grow from the text's middle for as long as
    // the click still lands on the link, and keep the worst column.
    const owns = (x: number, y: number) => link.contains(document.elementFromPoint(x, y));
    const STEP = 0.25;
    const middle = text.y + text.height / 2;
    const columns = [text.right - 0.5];
    for (let x = text.left + 0.5; x < text.right - 0.5; x += 4) columns.push(x);
    const clickableHeight = Math.min(
      ...columns.map((x) => {
        if (!owns(x, middle)) return 0;
        let top = middle;
        let bottom = middle;
        while (owns(x, top - STEP)) top -= STEP;
        while (owns(x, bottom + STEP)) bottom += STEP;
        return bottom - top + STEP;
      }),
    );
    const textClickable = [text.top + 0.5, middle, text.bottom - 0.5].every((y) =>
      columns.every((x) => owns(x, y)),
    );
    const overflow = () => header.scrollWidth - header.clientWidth;
    const withLink = header.getBoundingClientRect().height;
    const overflowWithLink = overflow();
    link.style.display = 'none';
    const withoutLink = header.getBoundingClientRect().height;
    const overflowWithoutLink = overflow();
    link.style.display = '';
    return {
      extra: withLink - withoutLink,
      textClickable,
      clickableHeight,
      // A difference, not zero: a wide chip cluster can overflow on its own.
      extraOverflow: overflowWithLink - overflowWithoutLink,
    };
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

  const cases = [
    { label: 'empty list', data: HEADER_DATA.empty, displayName: undefined },
    { label: 'populated header', data: HEADER_DATA.populated, displayName: undefined },
    { label: 'populated header, long name', data: HEADER_DATA.populated, displayName: LONG_NAME },
  ];
  for (const shellV2 of [true, false]) {
    for (const { label, data, displayName } of cases) {
      const shell = shellV2 ? 'v2' : 'v1';
      test(`My Work header link adds no header height (shell ${shell}, ${label})`, async ({
        page,
      }) => {
        await page.setViewportSize({ width: 1440, height: 900 });
        await setupOnMyWork(page, { shellV2, data, displayName });
        const main = page.getByRole('main');
        const link = main.getByRole('link', { name: 'My Assets' });
        await expect(link).toBeVisible();
        if (data.tasks.length > 0) {
          await expect(main.getByLabel('Filter by project')).toBeVisible();
          await expect(
            main.getByRole('button', { name: 'Filter to 1 blocked task' }),
          ).toBeVisible();
          await expect(main.getByRole('img', { name: /this week$/ })).toBeVisible();
        }

        // Every 16px: where the header wraps depends on fonts, so a few fixed
        // widths can step right over the band that matters.
        const failures: string[] = [];
        for (let width = 768; width <= 1920; width += 16) {
          const m = await measureHeader(page, width);
          if (m.extra !== 0) failures.push(`${width}px: header ${m.extra}px taller`);
          if (m.extraOverflow !== 0) failures.push(`${width}px: overflows ${m.extraOverflow}px`);
          if (!m.textClickable) failures.push(`${width}px: link text covered`);
          // 24px (WCAG 2.5.8), not 44: at some desktop widths the project filter
          // covers the top of the box, an accepted exception (#5568).
          if (m.clickableHeight < 24) {
            failures.push(`${width}px: ${m.clickableHeight}px clickable height`);
          }
        }
        expect(failures).toEqual([]);

        await link.click();
        await expectOnMyAssets(page);
      });
    }
  }

  test('My Work header link on a phone has a 44px target', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await setupOnMyWork(page, { shellV2: true, data: HEADER_DATA.populated });
    const link = page.getByRole('main').getByRole('link', { name: 'My Assets' });
    await expect(link).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole('main').getByLabel('Filter by project')).toBeVisible();
    const box = (await link.boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(box.width).toBeGreaterThanOrEqual(44);
    // The whole target is the link's: nothing is painted over any of its edges.
    // Sampled 1px inside the box, clear of sub-pixel rounding.
    const owned = await link.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const xs = [r.left + 1, r.x + r.width / 2, r.right - 1];
      const ys = [r.top + 1, r.y + r.height / 2, r.bottom - 1];
      return ys.every((y) => xs.every((x) => el.contains(document.elementFromPoint(x, y))));
    });
    expect(owned).toBe(true);
    await link.click();
    await expectOnMyAssets(page);
  });
});
