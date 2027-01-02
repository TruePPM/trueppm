import { test, expect, type Page } from './fixtures/coverage';
import { expectNoA11yViolations, setupCatchAll } from './fixtures';

/**
 * Shell v2 People destination and Resource Manager home (#4761, #4770, #4777).
 *
 * Rail People lands on the capacity heat map, roster second. The RM home renders
 * the same `LoadHeatMap` from the same `GET /me/people-load/` payload. Every
 * figure is the server's; the page bins it for color and draws ▲ on over cells.
 */

const pj = (v: unknown) => JSON.stringify(v);

const DEFINITION =
  'Load = days counted ÷ capacity, time off removed: a person’s days counted in a week.';

const LOAD = {
  as_of: '2026-03-02T09:00:00Z',
  window: { start: '2026-03-02', end: '2026-03-15' },
  weeks: ['2026-03-02', '2026-03-09'],
  scope: {
    project_count: 2,
    withheld_project_count: 0,
    capacity_withheld_project_count: 0,
    program_id: null,
  },
  people: [
    {
      resource_id: '00000000-0000-0000-0000-0000000000a1',
      name: 'Alice Lee',
      initials: 'AL',
      job_role: 'Engineer',
      overallocated: true,
      peak_load_pct: 120,
      project_count: 2,
      cells: [
        { week_start: '2026-03-02', load_pct: 120, overallocated: true, reason: null },
        { week_start: '2026-03-09', load_pct: 45, overallocated: false, reason: null },
      ],
    },
    {
      resource_id: '00000000-0000-0000-0000-0000000000b2',
      name: 'Bo Park',
      initials: 'BP',
      job_role: '',
      overallocated: false,
      peak_load_pct: 30,
      project_count: 1,
      cells: [
        { week_start: '2026-03-02', load_pct: null, overallocated: false, reason: 'no_capacity' },
        { week_start: '2026-03-09', load_pct: 30, overallocated: false, reason: null },
      ],
    },
  ],
  over_allocated_count: 1,
  reason: null,
  definitions: { load_pct: DEFINITION, over_allocated_count: 'People over 100%.' },
};

const EMPTY = { ...LOAD, people: [], over_allocated_count: 0, reason: 'no_projects' };

// An Owner whose every project withholds the ADR-0104 `capacity` signal: the real
// server shape (reason `all_withheld`, count in scope), not the no-role `no_projects`.
const ALL_WITHHELD = {
  ...EMPTY,
  scope: {
    project_count: 0,
    withheld_project_count: 3,
    capacity_withheld_project_count: 2,
    program_id: null,
  },
  reason: 'all_withheld',
};

const APO_ID = '00000000-0000-0000-0000-0000000000c1';
const BARE_TASK_ID = '00000000-0000-0000-0000-0000000000d1';

/** The week behind Alice's 120% cell, as `GET /me/people-load/{resource_id}/` serves it. */
const ALICE_WEEK = {
  as_of: '2026-03-02T09:00:00Z',
  window: { start: '2026-03-02', end: '2026-03-08' },
  resource_id: '00000000-0000-0000-0000-0000000000a1',
  name: 'Alice Lee',
  initials: 'AL',
  cell: {
    week_start: '2026-03-02',
    load_pct: 120,
    overallocated: true,
    includes_estimate: true,
    reason: null,
  },
  booked_days: 6,
  capacity_days: 5,
  task_count: 2,
  projects: [
    {
      id: APO_ID,
      name: 'Apollo',
      code: 'APO',
      booked_days: 5,
      task_count: 1,
      tasks: [
        {
          id: BARE_TASK_ID,
          name: 'Integrate telemetry',
          status: 'IN_PROGRESS',
          start: '2026-02-23',
          finish: '2026-03-06',
          units: 1,
          working_days: 5,
          booked_days: 5,
          is_estimate: true,
        },
      ],
    },
    {
      id: '00000000-0000-0000-0000-0000000000c2',
      name: 'Borealis',
      code: 'BOR',
      booked_days: 1,
      task_count: 1,
      tasks: [
        {
          id: '00000000-0000-0000-0000-0000000000d2',
          name: 'Review drawings',
          status: 'NOT_STARTED',
          start: '2026-03-02',
          finish: '2026-03-03',
          units: 0.5,
          working_days: 2,
          booked_days: 1,
          is_estimate: false,
        },
      ],
    },
  ],
  scope: LOAD.scope,
  definitions: { load_pct: DEFINITION },
};

/** Serves the opened week; `fail` answers 500 until it is set to false. */
async function mockWeek(
  page: Page,
  state: { fail: boolean } = { fail: false },
  week: unknown = ALICE_WEEK,
) {
  const urls: string[] = [];
  await page.route('**/api/v1/me/people-load/*-*/**', async (r) => {
    urls.push(r.request().url());
    await r.fulfill({
      status: state.fail ? 500 : 200,
      contentType: 'application/json',
      body: pj(state.fail ? { detail: 'boom' } : week),
    });
  });
  return urls;
}

async function setup(
  page: Page,
  opts: { home?: 'rm' | 'contributor'; load?: unknown; status?: number },
) {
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
          home: opts.home ?? 'contributor',
          home_program: null,
        },
      }),
    }),
  );
  await page.route('**/api/v1/edition/', (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: pj({ edition: 'community' }) }),
  );
  await page.route('**/api/v1/me/people-load/**', (r) =>
    r.fulfill({
      status: opts.status ?? 200,
      contentType: 'application/json',
      body: pj(opts.status && opts.status >= 400 ? { detail: 'boom' } : (opts.load ?? LOAD)),
    }),
  );
}

test.describe('shell v2 People destination', () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test('rail People lands on the capacity heat map, roster reachable as Directory', async ({
    page,
  }, testInfo) => {
    await setup(page, {});
    await page.goto('/home');
    const destinations = page.getByRole('navigation', { name: 'Destinations' });
    await destinations.getByRole('link', { name: /People/ }).click();

    await expect(page).toHaveURL(/\/people$/);
    const grid = page.getByRole('grid', { name: 'Load by resource and week' });
    await expect(grid).toBeVisible();
    await expect(grid.getByRole('columnheader', { name: 'Resource', exact: true })).toBeVisible();
    await expect(destinations.getByRole('link', { name: /People/ })).toHaveAttribute(
      'aria-current',
      /true|page/,
    );
    await expect(page.getByRole('tab', { name: 'Capacity' })).toHaveAttribute(
      'aria-selected',
      'true',
    );

    // The server's over-capacity count, with the glyph.
    await expect(page.getByTestId('overalloc-banner')).toHaveText(/1 resource over capacity/);
    // ▲ on the over cell as well as color; a week off is a dash, not 0%.
    const over = grid.getByRole('gridcell', { name: /Alice Lee, .*120% load, over-allocated/ });
    await expect(over).toContainText('▲');
    await expect(grid.getByRole('gridcell', { name: /Bo Park, .*no capacity/ })).toHaveText('–');
    // The definition line is the server's sentence.
    await expect(page.getByText(DEFINITION)).toBeVisible();

    // Keyboard: the grid has one tab stop and arrows move within it.
    await over.focus();
    await page.keyboard.press('ArrowRight');
    await expect(grid.getByRole('gridcell', { name: /Alice Lee, .*45% load$/ })).toBeFocused();

    await expectNoA11yViolations(page, testInfo);

    await page.getByRole('tab', { name: 'Directory' }).click();
    await expect(page).toHaveURL(/\/people\?view=directory$/);
    await expect(page.getByRole('tabpanel')).toBeVisible();
  });

  test('a name in the heat map opens that person in the Directory', async ({ page }) => {
    await setup(page, {});
    const alice = {
      id: '00000000-0000-0000-0000-0000000000a1',
      server_version: 1,
      name: 'Alice Lee',
      job_role: 'Engineer',
      calendar: null,
      max_units: '1.00',
      skills: [],
      is_me: false,
      is_deleted: false,
    };
    await page.route('**/api/v1/resources/?*', (r) =>
      r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: pj({ count: 1, next: null, previous: null, results: [alice] }),
      }),
    );
    await page.goto('/people');
    await page.getByRole('grid').getByRole('link', { name: 'Alice Lee' }).click();
    await expect(page).toHaveURL(/\/people\?view=directory&person=/);
    await expect(page.getByRole('tab', { name: 'Directory' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(page.getByRole('textbox', { name: 'Name' })).toHaveValue('Alice Lee');
  });

  test('People and Directory show no code skeleton once background loading settles', async ({
    page,
  }) => {
    await setup(page, {});
    await page.route('**/api/v1/resources/**', (r) =>
      r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: pj({ count: 0, next: null, previous: null, results: [] }),
      }),
    );
    // Start on a page with no Suspense boundary of its own: the People route then
    // mounts a new one, which shows its fallback if the chunk suspends at all.
    // (Between two boundary-wrapped pages the router's transition keeps the old
    // page up instead, and the route-level assertion would prove nothing.)
    await page.goto('/no-such-page');
    await expect(page.locator('html[data-route-preload="idle"]')).toBeAttached({
      timeout: 30_000,
    });

    // Record from before the clicks: a skeleton that came and went would pass
    // any assertion made afterwards. These two labels are the route-level and
    // Directory-tab Suspense fallbacks.
    await page.evaluate(() => {
      const seen: string[] = [];
      (window as unknown as { codeSkeletons: string[] }).codeSkeletons = seen;
      const selector = '[role="status"][aria-label="Loading…"], [aria-label="Loading people…"]';
      new MutationObserver((records) => {
        for (const node of records.flatMap((r) => [...r.addedNodes])) {
          if (!(node instanceof Element)) continue;
          const hit = node.matches(selector) ? node : node.querySelector(selector);
          if (hit) seen.push(hit.getAttribute('aria-label') ?? '');
        }
      }).observe(document.body, { childList: true, subtree: true });
    });

    const destinations = page.getByRole('navigation', { name: 'Destinations' });
    await destinations.getByRole('link', { name: /People/ }).click();
    await expect(page.getByRole('grid', { name: 'Load by resource and week' })).toBeVisible();
    await page.getByRole('tab', { name: 'Directory' }).click();
    await expect(page).toHaveURL(/\/people\?view=directory$/);
    await expect(page.getByRole('searchbox', { name: 'Search the Directory' })).toBeVisible();

    expect(
      await page.evaluate(() => (window as unknown as { codeSkeletons: string[] }).codeSkeletons),
    ).toEqual([]);
  });

  test('"Make this my home" writes home_override = rm and then reads as a status', async ({
    page,
  }) => {
    await setup(page, {});
    const patches: unknown[] = [];
    let home = 'contributor';
    await page.route('**/api/v1/auth/me/profile/', async (r) => {
      patches.push(r.request().postDataJSON());
      home = 'rm';
      await r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: pj({ home_override: 'rm' }),
      });
    });
    // The re-read after the write must echo it, or the status line can never appear.
    await page.route('**/api/v1/auth/me/', async (r) => {
      await r.fulfill({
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
            home,
            home_program: null,
          },
        }),
      });
    });
    await page.goto('/people');
    const btn = page.getByRole('button', { name: 'Make this my home' });
    expect((await btn.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);
    await btn.click();
    await expect.poll(() => patches.length).toBe(1);
    expect(patches[0]).toEqual({ home_override: 'rm' });
    await expect(page.getByText('Capacity is your home screen.')).toBeVisible();
    await expect(btn).toHaveCount(0);
  });

  test('"Make this my home" says so when the save fails', async ({ page }) => {
    await setup(page, {});
    await page.route('**/api/v1/auth/me/profile/', (r) =>
      r.fulfill({ status: 500, contentType: 'application/json', body: pj({ detail: 'boom' }) }),
    );
    await page.goto('/people');
    await page.getByRole('button', { name: 'Make this my home' }).click();
    await expect(
      page.getByRole('alert').filter({ hasText: 'save your home screen' }),
    ).toBeVisible();
    await expect(page.getByRole('button', { name: 'Make this my home' })).toBeVisible();
  });

  test('empty range says so, with no upsell', async ({ page }) => {
    await setup(page, { load: EMPTY });
    await page.goto('/people');
    await expect(page.getByText('No load in this range')).toBeVisible();
    await expect(page.getByText(/enterprise|upgrade/i)).toHaveCount(0);
    await expect(page.getByTestId('overalloc-banner')).toHaveCount(0);
  });

  test('every project withheld names the count and the team signal, not a missing role', async ({
    page,
  }) => {
    await setup(page, { load: ALL_WITHHELD });
    await page.goto('/people');
    // The empty state mirrors its title + description into a sr-only live region
    // (empty-state-announcer) once it mounts, so a bare getByText matches twice
    // whenever the announcer has landed — assert the visible heading and body only.
    await expect(
      page.getByRole('heading', { name: 'Load is withheld for your projects' }),
    ).toBeVisible();
    await expect(
      page
        .getByText(/2 projects withheld/)
        .and(page.locator(':not([data-testid="empty-state-announcer"])')),
    ).toBeVisible();
    await expect(page.getByText(/share its capacity signal with your role band/)).toBeVisible();
    await expect(page.getByText(/Ask a project owner/)).toHaveCount(0);
    await expect(page.getByText(/enterprise|upgrade/i)).toHaveCount(0);
  });
});

test.describe('a booking with no task behind it', () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test('is load on the grid, is marked, and opens in the week panel', async ({
    page,
  }, testInfo) => {
    const booked = {
      week_start: '2026-03-09',
      load_pct: 90,
      overallocated: false,
      includes_estimate: false,
      includes_booking: true,
      booking_only: true,
      busiest_day_over: true,
      reason: null,
    };
    const [alice, bo] = LOAD.people;
    await setup(page, {
      load: { ...LOAD, people: [alice, { ...bo, cells: [bo.cells[0], booked] }] },
    });
    await mockWeek(page, undefined, {
      ...ALICE_WEEK,
      resource_id: bo.resource_id,
      name: bo.name,
      initials: bo.initials,
      window: { start: '2026-03-09', end: '2026-03-15' },
      cell: booked,
      booked_days: 4.5,
      task_count: 0,
      projects: [
        {
          id: APO_ID,
          name: 'Apollo',
          code: 'APO',
          booked_days: 4.5,
          task_count: 0,
          tasks: [],
          booking: { share_pct: 90, start: '2026-03-09', end: '2026-04-03', added_days: 4.5 },
        },
      ],
    });
    await page.goto('/people');

    const cell = page.getByRole('gridcell', {
      name: /^Bo Park, .*: 90% load, over capacity on its busiest day, all from a booking$/,
    });
    await expect(cell).toContainText('△');
    await expect(page.getByText(/^A dotted line marks a week where a booking/)).toBeVisible();
    await expect(page.getByText(/^△ marks a week that is not over 100%/)).toBeVisible();

    await cell.click();
    const panel = page.getByRole('dialog', { name: /Bo Park.*Week of Mar 9/ });
    const apollo = panel.getByRole('region', { name: 'Apollo' });
    await expect(apollo).toContainText('Booked at 90%');
    await expect(apollo).toContainText('4.5 days, with no task behind it yet');
    await expect(panel).toContainText('Over capacity on its busiest day');
    await expectNoA11yViolations(page, testInfo);
  });
});

test.describe('opening a person-week', () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  const aliceCell = (page: Page) =>
    page.getByRole('gridcell', { name: /Alice Lee, .*120% load, over-allocated/ });
  const drawer = (page: Page) => page.getByRole('dialog', { name: /Alice Lee.*Week of Mar 2/ });

  test('a click lists the projects and tasks behind the cell', async ({ page }, testInfo) => {
    await setup(page, {});
    const urls = await mockWeek(page);
    await page.goto('/people');
    await expect(aliceCell(page)).toBeVisible();
    expect(urls).toEqual([]);

    await aliceCell(page).click();
    await expect(drawer(page)).toContainText('6 days of load, 5 days available');
    await expect(drawer(page).getByTestId('overalloc-chip')).toHaveText(/▲\s*120%/);
    const apollo = drawer(page).getByRole('region', { name: 'Apollo' });
    await expect(apollo).toContainText('counted as full time');
    await expect(apollo.getByRole('link', { name: 'Integrate telemetry' })).toHaveAttribute(
      'href',
      `/projects/APO/schedule?task=${BARE_TASK_ID}`,
    );
    await expect(drawer(page).getByRole('region', { name: 'Borealis' })).toContainText(
      '1 day: 0.5 units on 2 working days',
    );
    expect(new URL(urls[0]).searchParams.get('week_start')).toBe('2026-03-02');
    await expectNoA11yViolations(page, testInfo);

    await drawer(page).getByRole('button', { name: 'Close' }).click();
    await expect(drawer(page)).toHaveCount(0);
    await expect(aliceCell(page)).toBeFocused();
  });

  for (const key of ['Enter', 'Space']) {
    test(`${key} opens it and Escape returns to the same cell`, async ({ page }) => {
      await setup(page, {});
      await mockWeek(page);
      await page.goto('/people');
      await aliceCell(page).focus();
      await page.keyboard.press(key);
      await expect(drawer(page).getByRole('link', { name: 'Review drawings' })).toBeVisible();
      await expect(drawer(page).getByRole('button', { name: 'Close' })).toBeFocused();

      await page.keyboard.press('Escape');
      await expect(aliceCell(page)).toBeFocused();
      await page.keyboard.press('ArrowRight');
      await expect(page.getByRole('gridcell', { name: /Alice Lee, .*45% load$/ })).toBeFocused();
    });
  }

  test('a failed read can be retried in the drawer', async ({ page }) => {
    const state = { fail: true };
    await setup(page, {});
    await mockWeek(page, state);
    await page.goto('/people');
    await aliceCell(page).click();
    await expect(drawer(page).getByText("Couldn't load this week's tasks.")).toBeVisible({
      timeout: 20_000,
    });
    state.fail = false;
    await drawer(page).getByRole('button', { name: /retry/i }).click();
    await expect(drawer(page).getByRole('link', { name: 'Review drawings' })).toBeVisible();
    await expect(drawer(page).getByRole('button', { name: 'Close' })).toBeFocused();
  });

  test('it opens from the resource manager home', async ({ page }) => {
    await setup(page, { home: 'rm' });
    await mockWeek(page);
    await page.goto('/home');
    await aliceCell(page).click();
    await expect(drawer(page).getByRole('link', { name: 'Integrate telemetry' })).toBeVisible();
  });
});

test.describe('opening a person-week in dark theme on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, colorScheme: 'dark', hasTouch: true });

  test('it is a bottom sheet whose rows are 44px links', async ({ page }, testInfo) => {
    await setup(page, {});
    await mockWeek(page);
    await page.goto('/people');
    await page.getByRole('gridcell', { name: /Alice Lee, .*120% load/ }).tap();
    const sheet = page.getByRole('dialog', { name: /Alice Lee/ });
    const link = sheet.getByRole('link', { name: 'Integrate telemetry' });
    await expect(link).toBeVisible();
    const row = sheet.getByRole('listitem').filter({ hasText: 'Integrate telemetry' });
    const target = await row.boundingBox();
    expect(target?.height ?? 0).toBeGreaterThanOrEqual(44);
    const box = await sheet.boundingBox();
    expect(box?.width).toBe(390);
    expect(box?.y ?? 0).toBeGreaterThan(0);
    expect(Math.round((box?.y ?? 0) + (box?.height ?? 0))).toBe(844);
    await expectNoA11yViolations(page, testInfo);
    // The whole row is the link, not only its text.
    await page.route('**/api/v1/projects/**', (r) => r.abort());
    await row.tap({ position: { x: (target?.width ?? 0) - 6, y: (target?.height ?? 0) - 6 } });
    await expect(page).toHaveURL(new RegExp(`/schedule\\?task=${BARE_TASK_ID}`));
  });
});

test.describe('shell v2 People destination, dark theme', () => {
  test.use({ viewport: { width: 1280, height: 800 }, colorScheme: 'dark' });

  test('cells and legend stay readable (axe) in dark mode', async ({ page }, testInfo) => {
    await setup(page, {});
    await page.goto('/people');
    await expect(page.getByRole('grid', { name: 'Load by resource and week' })).toBeVisible();
    await expectNoA11yViolations(page, testInfo);
  });
});

test.describe('shell v2 People destination, phone', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('rows are 44px targets and the page does not scroll sideways', async ({ page }) => {
    await setup(page, {});
    await page.goto('/people');
    const cell = page.getByRole('gridcell').first();
    await expect(cell).toBeVisible();
    const box = await cell.boundingBox();
    expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
  });
});

test.describe('shell v2 Resource Manager home', () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test('home = rm renders team load from the same payload', async ({ page }) => {
    await setup(page, { home: 'rm' });
    await page.goto('/home');
    await expect(page.getByRole('heading', { level: 1, name: 'Team load' })).toBeVisible();
    await expect(page.getByText('2 resources · 2 projects')).toBeVisible();
    const grid = page.getByRole('grid', { name: 'Team load by resource and week' });
    await expect(grid.getByRole('gridcell', { name: /Alice Lee, .*120% load/ })).toContainText('▲');
    await page.getByRole('link', { name: 'Open People' }).click();
    await expect(page).toHaveURL(/\/people$/);
  });

  test('home = rm with every project withheld says so', async ({ page }) => {
    await setup(page, { home: 'rm', load: ALL_WITHHELD });
    await page.goto('/home');
    // The empty state mirrors its title + description into a sr-only live region
    // (empty-state-announcer) once it mounts, so a bare getByText matches twice
    // whenever the announcer has landed — assert the visible heading and body only.
    await expect(
      page.getByRole('heading', { name: 'Load is withheld for your projects' }),
    ).toBeVisible();
    await expect(
      page
        .getByText(/2 projects withheld/)
        .and(page.locator(':not([data-testid="empty-state-announcer"])')),
    ).toBeVisible();
  });

  test('a failed load read is retryable', async ({ page }) => {
    await setup(page, { home: 'rm', status: 500 });
    await page.goto('/home');
    const message = page.getByText("Couldn't load team load.");
    await expect(message).toBeVisible();
    // Scoped to the error region (#3516): the retry sits beside its own message.
    const region = page.locator('div', { has: message }).last();
    await expect(region.getByRole('button', { name: /retry/i })).toBeVisible();
  });
});
