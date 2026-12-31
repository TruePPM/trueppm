/**
 * Shell v2 role homes, content and states (#4768, #4769, #4771, #5107).
 *
 * Contributor: assigned work, grouped, with no project-management vocabulary; an
 * error is not an empty home. PM: forecast hero (server P80, as-of, curve), the
 * biggest-slip and blocked cards, decisions waiting, the project table; empty with no
 * programs. Executive: one program, a switcher, no cross-program view. Forecast view:
 * reachable from the project's context header, draws the finish-date histogram. Preferences:
 * the Resource Manager home toggle PATCHes `home_override`.
 */
import { test, expect, type Page } from './fixtures/coverage';
import { setupCatchAll } from './fixtures';

const PG = 'e2e-homes-00000000-0000-0000-0000-000000004769';
const PJ = 'e2e-homes-00000000-0000-0000-0000-000000004768';
const pj = (v: unknown) => JSON.stringify(v);
const json = (body: unknown, status = 200) => ({
  status,
  contentType: 'application/json',
  body: pj(body),
});

type Home = 'contributor' | 'pm' | 'exec';

interface Opts {
  home: Home;
  programs?: 'some' | 'none' | 'error';
  work?: 'some' | 'error';
  /** Serve the sprint portfolio below; `error` fails the health read behind it. */
  sprints?: 'some' | 'error';
}

const LONG_GOAL =
  'Let a returning customer pay with a saved card, see the receipt in their account and get a refund without calling support, on every market we sell in today';
const sprint = (patch: object) => ({
  id: 'e2e-homes-00000000-0000-0000-0000-00000000005a',
  name: 'Sprint 7',
  goal: LONG_GOAL,
  finish_date: '2026-06-18',
  days_left: 3,
  ended_not_closed: false,
  added_after_start: 2,
  pending_additions: 1,
  ...patch,
});
/** Agile running, agile overdue under its own label, hybrid idle, waterfall. */
const SPRINT_PROJECTS = [
  { id: 'sp-agile', name: 'Checkout', code: 'CHK', methodology: 'AGILE', state: [sprint({})] },
  {
    id: 'sp-late',
    name: 'Ledger',
    code: 'LED',
    methodology: 'AGILE',
    label: 'Cycle',
    state: [
      sprint({
        name: 'Cycle 3',
        goal: '',
        days_left: null,
        ended_not_closed: true,
        added_after_start: 0,
        pending_additions: 0,
      }),
    ],
  },
  { id: 'sp-idle', name: 'Mobile app', code: 'MOB', methodology: 'HYBRID', state: [] },
  { id: 'sp-wf', name: 'Site works', code: 'SITE', methodology: 'WATERFALL', state: null },
];

const USER = (home: Home, homeProgram: boolean) => ({
  id: '7',
  username: 'casey',
  display_name: 'Casey',
  initials: 'C',
  email: 'casey@example.com',
  max_project_role: home === 'exec' ? 1 : 100,
  workspace_role: null,
  can_access_admin_settings: false,
  default_landing: 'auto',
  landing: {
    intent: 'my_work',
    path: '/me/work',
    resolved_by: 'role_policy',
    home,
    home_program: homeProgram ? { id: PG, code: 'ATL', name: 'Atlas Program' } : null,
  },
});

const MC = {
  project_id: PJ,
  runs: 500,
  p50: '2026-11-15',
  p80: '2026-12-10',
  p95: '2026-12-28',
  histogram_buckets: [
    { date: '2026-11-02', count: 90 },
    { date: '2026-11-09', count: 120 },
    { date: '2026-12-07', count: 60 },
  ],
  confidence_curve: [
    { date: '2026-11-02', pct: 10 },
    { date: '2026-11-15', pct: 50 },
    { date: '2026-12-10', pct: 80 },
    { date: '2026-12-28', pct: 95 },
  ],
  forecast_staleness: 'current',
  plan_version: 1,
  plan_version_current: 1,
  last_run_at: '2026-11-20T10:00:00Z',
  cpm_finish: '2026-11-30',
  delta_vs_cpm: { p50: -15, p80: 10, p95: 28 },
  commitment_date: '2026-12-08',
  p80_delta_vs_commitment_days: 2,
};

async function setup(page: Page, o: Opts) {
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
    r.fulfill(json(USER(o.home, o.home === 'exec' && o.programs !== 'none'))),
  );
  await page.route('**/api/v1/edition/', (r) => r.fulfill(json({ edition: 'community' })));
  await page.route('**/api/v1/programs/', (r) => {
    if (o.programs === 'error') return r.fulfill(json({ detail: 'boom' }, 500));
    const results =
      o.programs === 'none'
        ? []
        : [
            { id: PG, name: 'Atlas Program', code: 'ATL', my_role: 1 },
            { id: 'second-program', name: 'Beacon Program', code: 'BCN', my_role: 1 },
          ];
    return r.fulfill(json({ count: results.length, next: null, previous: null, results }));
  });
  await page.route(`**/api/v1/programs/${PG}/rollup/`, (r) =>
    r.fulfill(
      json({
        aggregation_policy: 'worst',
        policy_available: true,
        project_count: 1,
        program_health: 'on_track',
        kpis: {
          p80_completion: {
            available: true,
            value: '2026-12-10',
            unit: 'date',
            as_of: '2026-11-20T10:00:00Z',
            driver_project_id: PJ,
            projects_without_forecast: 0,
            projects_with_stale_forecast: 1,
            projects_with_stale_forecast_ids: [PJ],
          },
        },
        projects: [{ id: PJ, name: 'Atlas Migration' }],
        definitions: { p80_completion: 'The date 4 in 5 runs finish by, from the server.' },
      }),
    ),
  );
  await page.route(`**/api/v1/programs/${PG}/projects/`, (r) =>
    r.fulfill(
      json([
        {
          id: PJ,
          name: 'Atlas Migration',
          start_date: '2026-04-01',
          at_risk_count: 3,
          overdue_count: 1,
        },
      ]),
    ),
  );
  await page.route('**/api/v1/projects/health-summary/**', (r) =>
    r.fulfill(
      json([
        {
          id: PJ,
          name: 'Atlas Migration',
          health_band: 'at_risk',
          health_band_source: 'derived',
          at_risk_count: 3,
          critical_count: 0,
        },
      ]),
    ),
  );
  if (o.sprints) {
    await page.route(`**/api/v1/programs/${PG}/projects/`, (r) =>
      r.fulfill(
        json(
          SPRINT_PROJECTS.map((p) => ({
            id: p.id,
            name: p.name,
            code: p.code,
            start_date: '2026-04-01',
            effective_methodology: p.methodology,
            at_risk_count: 0,
            overdue_count: 0,
            my_role: 300,
          })),
        ),
      ),
    );
    await page.route('**/api/v1/projects/health-summary/**', (r) => {
      if (o.sprints === 'error') return r.fulfill(json({ detail: 'boom' }, 500));
      // The server sends sprint_state only when it is asked for, so the mock does too.
      const asked = new URL(r.request().url()).searchParams.get('include_sprint_state') === 'true';
      return r.fulfill(
        json(
          SPRINT_PROJECTS.map((p) => ({
            id: p.id,
            name: p.name,
            health_band: 'on_track',
            health_band_source: 'derived',
            at_risk_count: 0,
            critical_count: 0,
            ...(asked && {
              sprint_state: p.state && {
                iteration_label: p.label ?? 'Sprint',
                active_sprints: p.state,
              },
            }),
          })),
        ),
      );
    });
  }
  await page.route(`**/api/v1/projects/${PJ}/monte-carlo/latest/`, (r) => r.fulfill(json(MC)));
  await page.route(`**/api/v1/projects/${PJ}/blocked/`, (r) =>
    r.fulfill(
      json({
        project_id: PJ,
        count: 2,
        truncated: false,
        blocked: [
          {
            task_id: 't1',
            task_short_id: 'T-1',
            title: 'Waiting on vendor sandbox',
            assignee: null,
            blocker_type: null,
            blocked_since: null,
            blocked_age_seconds: null,
            blocked_by: null,
            blocking_task: null,
          },
        ],
      }),
    ),
  );
  await page.route(`**/api/v1/programs/${PG}/decisions/**`, (r) =>
    r.fulfill(
      json({
        count: 1,
        next: null,
        previous: null,
        results: [
          {
            id: 'd1',
            server_version: 1,
            program: PG,
            title: 'Approve vendor sandbox extension',
            owner: null,
            owner_detail: null,
            due_date: '2026-12-01',
            status: 'awaiting',
            decided_at: null,
            linked_task: null,
            linked_risk: null,
            link: null,
            impact_note: '',
            created_by: null,
            created_at: '2026-11-01T00:00:00Z',
            updated_at: '2026-11-01T00:00:00Z',
          },
        ],
      }),
    ),
  );
  await page.route('**/api/v1/me/work/**', (r) =>
    o.work === 'error'
      ? r.fulfill(json({ detail: 'boom' }, 500))
      : r.fulfill(
          json({
            count: 0,
            next: null,
            previous: null,
            results: [],
            due_today_count: 0,
            active_sprints: [],
            retro_action_items: [],
            external_items: [],
            external_sources: [],
          }),
        ),
  );
}

test.describe('shell v2 role homes: content and states', () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test('PM home: forecast hero, slip and blocked cards, decisions, projects', async ({ page }) => {
    await setup(page, { home: 'pm' });
    await page.goto('/home');
    await expect(page.getByRole('heading', { name: 'Forecast · Atlas Program' })).toBeVisible();
    await expect(page.getByText('P80 is 2 working days past commitment.')).toBeVisible();
    // The program P80 rests on a stale forecast, and the hero names it (#2408).
    await expect(
      page.getByText(
        /1 forecast is out of date \(Atlas Migration\); the program P80 still counts it/,
      ),
    ).toBeVisible();
    await expect(page.getByText('2 blocked in Atlas Migration')).toBeVisible();
    await expect(page.getByText('Longest waiting: Waiting on vendor sandbox')).toBeVisible();
    await expect(page.getByText('Approve vendor sandbox extension')).toBeVisible();
    const table = page.getByRole('table', { name: 'Projects in this program' });
    await expect(table.getByRole('link', { name: 'Atlas Migration' })).toBeVisible();
    await expect(table.getByText('At risk').first()).toBeVisible();
    await expect(page.getByRole('img', { name: /Chance of finishing by date/ })).toBeVisible();
  });

  test('PM home: agile and hybrid rows state their sprint, a waterfall row does not', async ({
    page,
  }) => {
    await setup(page, { home: 'pm', sprints: 'some' });
    await page.goto('/home');
    const table = page.getByRole('table', { name: 'Projects in this program' });
    const running = table.getByRole('link', {
      name: 'Checkout, Sprint 7 · 3 days left · 2 items added after start · 1 item waiting to be accepted',
    });
    await expect(running).toBeVisible();
    await expect(running).toHaveAttribute('href', /\/projects\/sp-agile\/board\?sprint=/);
    await expect(
      table.getByRole('link', {
        name: 'Ledger, Cycle 3 · ended Jun 18, still open · nothing added after start',
      }),
    ).toBeVisible();
    await expect(table.getByText('No goal set')).toBeVisible();
    await expect(
      table.getByRole('link', { name: 'No sprint running in Mobile app' }),
    ).toHaveAttribute('href', '/projects/sp-idle/board');
    // Header, four projects, three sprint rows: nothing under the waterfall project.
    await expect(table.getByRole('row')).toHaveCount(8);
    await expect(table.getByRole('row').last()).toContainText('Site works');
    await expect(table.getByText(/velocity|points|%/i)).toHaveCount(0);
  });

  for (const scheme of ['light', 'dark'] as const) {
    test(`PM home sprint rows fit a 360px phone (${scheme})`, async ({ page }, info) => {
      await page.setViewportSize({ width: 360, height: 780 });
      await page.emulateMedia({ colorScheme: scheme });
      await setup(page, { home: 'pm', sprints: 'some' });
      await page.goto('/home');
      const table = page.getByRole('table', { name: 'Projects in this program' });
      const goal = table.getByText(LONG_GOAL);
      await expect(goal).toBeVisible();
      const oneLine = (await goal.boundingBox())?.height ?? 0;
      const more = table.getByRole('button', { name: 'Full goal for Checkout' });
      expect((await more.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);
      // Cut, not pushed off the side: the goal and its button end inside the screen.
      const right = async () => {
        const box = await more.boundingBox();
        return (box?.x ?? 999) + (box?.width ?? 0);
      };
      expect(await right()).toBeLessThanOrEqual(360);
      await more.focus();
      await page.keyboard.press('Enter');
      await expect(more).toHaveAttribute('aria-expanded', 'true');
      await expect(more).toBeFocused();
      expect((await goal.boundingBox())?.height ?? 0).toBeGreaterThan(oneLine * 2);
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      ).toBe(true);
      await table.scrollIntoViewIfNeeded();
      await info.attach(`sprint-rows-360-${scheme}`, {
        body: await page.screenshot({ path: info.outputPath(`rows-${scheme}.png`) }),
        contentType: 'image/png',
      });
    });
  }

  test('PM home: a failed health read says so and claims nothing about sprints', async ({
    page,
  }) => {
    await setup(page, { home: 'pm', sprints: 'error' });
    await page.goto('/home');
    await expect(page.getByText("Couldn't load project health and sprints.")).toBeVisible();
    const table = page.getByRole('table', { name: 'Projects in this program' });
    await expect(table.getByRole('link', { name: 'Mobile app' })).toBeVisible();
    await expect(table.getByText(/sprint|running/i)).toHaveCount(0);
  });

  test('PM home with no programs says so', async ({ page }) => {
    await setup(page, { home: 'pm', programs: 'none' });
    await page.goto('/home');
    await expect(page.getByRole('heading', { name: 'No programs yet' })).toBeVisible();
  });

  test('PM home shows an error, not an empty home, when programs fail to load', async ({
    page,
  }) => {
    await setup(page, { home: 'pm', programs: 'error' });
    await page.goto('/home');
    await expect(page.getByText("Couldn't load your programs.")).toBeVisible();
    await expect(page.getByRole('heading', { name: 'No programs yet' })).toHaveCount(0);
  });

  test('Executive home opens on the server program and switches the view only', async ({
    page,
  }) => {
    await setup(page, { home: 'exec' });
    await page.goto('/home');
    await expect(page.getByRole('heading', { name: 'Forecast · Atlas Program' })).toBeVisible();
    await expect(page.getByText(/all programs/i)).toHaveCount(0);
    await page
      .getByTestId('page-frame-toolbar')
      .getByLabel('Program')
      .selectOption('second-program');
    await expect(page.getByRole('heading', { name: 'Forecast · Beacon Program' })).toBeVisible();
  });

  const SHARE_LINK = {
    id: '00000000-0000-0000-0000-0000000000a1',
    content_kind: 'board',
    token_prefix: 'prefix-0001',
    label: 'Client review',
    show_assignees: false,
    show_milestone_dates: true,
    status_update: null,
    show_risks: false,
    show_decisions: false,
    show_phases: false,
    created_by: 7,
    created_by_name: 'Casey',
    created_at: '2026-11-01T10:00:00Z',
    expires_at: null,
    revoked_at: null,
    access_count: 4,
    last_accessed_at: '2026-11-20T10:00:00Z',
    is_active: true,
    is_expired: false,
  };

  test('Executive home share status lists the selected program’s live links and revokes one', async ({
    page,
  }) => {
    await setup(page, { home: 'exec' });
    let links: unknown[] = [SHARE_LINK];
    const revoked: string[] = [];
    await page.route(`**/api/v1/projects/${PJ}/share-links/`, (r) => r.fulfill(json(links)));
    await page.route(`**/api/v1/projects/${PJ}/share-links/*/revoke/`, (r) => {
      revoked.push(r.request().url());
      links = [];
      return r.fulfill(json({ ...SHARE_LINK, is_active: false }));
    });
    await page.goto('/home');
    const share = page.getByRole('region', { name: 'Share status' });
    await expect(share.getByText('Client review')).toBeVisible();
    await expect(share.getByText('Board · never expires · 4 views')).toBeVisible();
    const revoke = share.getByRole('button', { name: 'Revoke Client review on Atlas Migration' });
    expect((await revoke.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);
    await revoke.click();
    expect(revoked).toHaveLength(0);
    await share.getByRole('button', { name: 'Revoke link' }).click();
    await expect.poll(() => revoked.length).toBe(1);
    // The list refetch is what removes the row: it must echo the write.
    await expect(share.getByText('Not shared.')).toBeVisible();
    await expect(page.getByText(/enterprise|upgrade/i)).toHaveCount(0);
  });

  test('Executive home share status says so when links cannot be read', async ({ page }) => {
    await setup(page, { home: 'exec' });
    await page.route(`**/api/v1/projects/${PJ}/share-links/`, (r) =>
      r.fulfill(json({ detail: 'boom' }, 500)),
    );
    await page.goto('/home');
    await expect(
      page.getByRole('region', { name: 'Share status' }).getByText("Couldn't load share links."),
    ).toBeVisible();
  });

  test('Executive home with no program opens on the empty state', async ({ page }) => {
    await setup(page, { home: 'exec', programs: 'none' });
    await page.goto('/home');
    await expect(page.getByRole('heading', { name: 'No programs to show' })).toBeVisible();
  });

  test('Contributor home: empty state when nothing is assigned', async ({ page }) => {
    await setup(page, { home: 'contributor' });
    await page.goto('/home');
    await expect(page.getByRole('region', { name: 'My Work', exact: true })).toBeVisible();
    await expect(page.getByText(/critical path|forecast|schedule health/i)).toHaveCount(0);
  });

  test('Contributor home: a failed read is an error with retry, not an empty home', async ({
    page,
  }) => {
    await setup(page, { home: 'contributor', work: 'error' });
    await page.goto('/home');
    await expect(page.getByText("Couldn't load your work.")).toBeVisible();
    await expect(page.getByRole('main').getByRole('button', { name: 'Retry' })).toBeVisible();
  });

  test('the forecast view is reachable from the context header and draws the histogram', async ({
    page,
  }) => {
    await setup(page, { home: 'pm' });
    await page.route(`**/api/v1/projects/${PJ}/`, (r) =>
      r.fulfill(
        json({
          id: PJ,
          name: 'Atlas Migration',
          description: '',
          start_date: '2026-04-01',
          calendar: 'default',
        }),
      ),
    );
    await page.goto(`/projects/${PJ}/overview`);
    await page.getByRole('link', { name: 'Forecast', exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/projects/.*/forecast$`));
    await expect(page.getByRole('img', { name: /Finish dates/ })).toBeVisible();

    // #5654: clicking a column shows the finish date it stands for. The click is by
    // position near the top, so it lands on the column rather than the drawn bar.
    const bar = page.getByRole('group', { name: 'Finish dates: bars' }).getByRole('button').nth(1);
    await bar.click({ position: { x: 2, y: 2 } });
    await expect(bar).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('figure', { name: 'Finish dates' })).toContainText(
      (await bar.getAttribute('aria-label')) ?? 'missing label',
    );
  });

  test('Preferences: the Resource Manager home toggle PATCHes home_override', async ({ page }) => {
    await setup(page, { home: 'pm' });
    const bodies: unknown[] = [];
    await page.route('**/api/v1/auth/me/profile/', async (route) => {
      if (route.request().method() !== 'PATCH') return route.fallback();
      bodies.push(route.request().postDataJSON());
      return route.fulfill(json({ home_override: 'rm' }));
    });
    await page.goto('/me/settings/general');
    const box = page.getByRole('checkbox', { name: /Open on the Resource Manager home/ });
    await expect(box).not.toBeChecked();
    await box.click();
    await expect.poll(() => bodies.length).toBe(1);
    expect(bodies[0]).toEqual({ home_override: 'rm' });
  });
});
