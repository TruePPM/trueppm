import { test, expect } from './fixtures/coverage';
import { setupCatchAll } from './fixtures/api-mocks';

/**
 * Project Settings → Notifications E2E (#522).
 *
 * Verifies the page is wired to the real
 * /projects/<id>/notification-preferences/ endpoint and the hardcoded
 * matrix is gone:
 *  - GET returns the seeded matrix; toggles reflect it.
 *  - Clicking a cell PATCHes a partial matrix payload.
 *  - Quiet hours toggle PATCHes quiet_hours_enabled.
 *  - The stub banner is no longer rendered.
 */

const ME_ID = 'user-alice';
const PROJECT_ID = 'e2e-notifications-00000000-0000-0000-0000-000000000522';

const FIXTURE_ME = {
  can_access_admin_settings: true,
  id: ME_ID,
  username: 'alice',
  display_name: 'Alice',
  initials: 'AL',
  email: 'alice@example.com',
};

const FIXTURE_PROJECT = {
  id: PROJECT_ID,
  server_version: 1,
  name: 'Atlas Migration',
  description: 'Original description.',
  start_date: '2026-01-01',
  calendar: 'default',
  estimation_mode: 'open',
  agile_features: false,
  methodology: 'HYBRID',
};

const MEMBER_MEMBERSHIP = {
  id: 'mem-self',
  server_version: 1,
  project: PROJECT_ID,
  user: ME_ID,
  user_detail: { id: ME_ID, username: 'alice', email: 'alice@example.com' },
  role: 100,
  role_label: 'Project Member',
};

const FIXTURE_PREFERENCES = {
  matrix: {
    task_assigned: { in_app: true, email: true, slack: true, mobile_push: true },
    task_overdue: { in_app: true, email: true, slack: true, mobile_push: true },
    // A dispatched row, seeded as #3378 defaults it: the two undeliverable
    // columns are OFF even here.
    comment_mention: { in_app: true, email: true, slack: false, mobile_push: false },
    status_change: { in_app: true, email: false, slack: false, mobile_push: false },
    budget_alert: { in_app: true, email: true, slack: true, mobile_push: true },
    risk_created: { in_app: true, email: true, slack: true, mobile_push: true },
    milestone_reached: { in_app: true, email: true, slack: true, mobile_push: false },
    sprint_start: { in_app: true, email: true, slack: true, mobile_push: false },
    sprint_end: { in_app: true, email: true, slack: true, mobile_push: false },
  },
  // #2904 — the server reports which rows a dispatcher is wired for. Today it
  // reports every row as wired; four are mocked false so the marker for a row
  // added ahead of its dispatcher stays covered.
  event_delivery: {
    task_assigned: true,
    task_overdue: false,
    comment_mention: true,
    status_change: false,
    budget_alert: false,
    risk_created: true,
    milestone_reached: false,
    sprint_start: true,
    sprint_end: true,
  },
  // #3378 — the per-column twin. Two of the four columns have no delivery path at
  // all, and the page reads THIS rather than a hardcoded list. Served on the PATCH
  // echo too (see the route below): the app writes the PATCH response straight into
  // the query cache, so a PATCH body without it un-marks every column mid-session.
  channel_delivery: {
    in_app: true,
    email: true,
    slack: false,
    mobile_push: false,
  },
  paused: false,
  quiet_hours_enabled: true,
  quiet_hours_from: '20:00:00',
  quiet_hours_until: '07:00:00',
  // #3377 — the server resolves the zone the bare wall-clock window is read in
  // and reports which tier of the project → workspace → server → UTC chain won.
  // Both are `required` in the published schema, so a fixture without them is
  // not a shape the API can return.
  quiet_hours_timezone: 'Asia/Tokyo',
  quiet_hours_timezone_source: 'project',
  updated_at: '2026-05-22T00:00:00Z',
};

type Page = import('@playwright/test').Page;

interface Captures {
  patches: Record<string, unknown>[];
  current?: Record<string, unknown>;
}

async function setup(page: Page, captures: Captures) {
  captures.current = { ...FIXTURE_PREFERENCES };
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

  // Catch-all so unrelated surfaces (presence, attention, …) don't 404.
  // Shared 404 catch-all (issue 1513): unmocked endpoints 404 loudly instead of
  // being masked by a permissive 200-list body (the #1190 flake class).
  await setupCatchAll(page);

  await page.route('**/api/v1/auth/me/', (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: pj(FIXTURE_ME) }),
  );
  await page.route('**/api/v1/edition/', (r) =>
    r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: pj({ edition: 'community' }),
    }),
  );
  await page.route('**/api/v1/projects/', (r) =>
    r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: pj({ results: [FIXTURE_PROJECT], count: 1, next: null, previous: null }),
    }),
  );
  await page.route(`**/api/v1/projects/${PROJECT_ID}/`, (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: pj(FIXTURE_PROJECT) }),
  );

  await page.route(`**/api/v1/projects/${PROJECT_ID}/members/**`, (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: pj([MEMBER_MEMBERSHIP]) }),
  );

  await page.route(`**/api/v1/projects/${PROJECT_ID}/notification-preferences/`, async (route) => {
    if (route.request().method() === 'PATCH') {
      const body = (await route.request().postDataJSON()) as Record<string, unknown>;
      captures.patches.push(body);
      // Merge so subsequent GETs (e.g. after reload) see the latest state
      // — required for the pause-persist test (#589).
      // The server re-injects both delivery maps on the echo (views.py), so spread
      // the write UNDER them — a PATCH body can never overwrite a server fact.
      // Read from `captures.current`, not the fixture constant, so a test that
      // seeds a different server is echoed as that server.
      const before = captures.current ?? FIXTURE_PREFERENCES;
      captures.current = {
        ...before,
        ...body,
        event_delivery: before.event_delivery,
        channel_delivery: before.channel_delivery,
      };
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: pj(captures.current),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: pj(captures.current ?? FIXTURE_PREFERENCES),
    });
  });
}

/**
 * Open the page and wait for the matrix to load. The consolidated settings page
 * mounts every section at once, so on a contended runner (the soak's 8 workers)
 * the first read can outlast the default assertion timeout.
 */
async function openNotifications(page: Page) {
  await page.goto(`/projects/${PROJECT_ID}/settings/notifications`);
  await expect(page.getByRole('switch', { name: 'Quiet hours' })).toBeVisible({ timeout: 15_000 });
}

test.describe('Project Settings → Notifications (#522)', () => {
  test('renders the API-backed matrix and PATCHes a single cell on toggle', async ({ page }) => {
    const captures: Captures = { patches: [] };
    await setup(page, captures);
    await openNotifications(page);

    // Scope to the Notifications section: the consolidated page (ADR-0146) mounts
    // every section at once, so other (unmocked) sections render their own stub
    // banners — the wired-ness check must be scoped to this section.
    const section = page.locator('[data-settings-section="notifications"]');
    await expect(
      section.getByRole('heading', { name: 'Notifications', exact: true }),
    ).toBeVisible();

    // Initial state: "Task moves to another column" via email is OFF.
    const statusEmail = section.getByRole('switch', {
      name: /task moves to another column via email/i,
    });
    await expect(statusEmail).toHaveAttribute('aria-checked', 'false');

    // Toggle a cell and confirm a partial PATCH was sent.
    const assignedEmail = section.getByRole('switch', {
      name: /task assigned to me via email/i,
    });
    await expect(assignedEmail).toHaveAttribute('aria-checked', 'true');
    await assignedEmail.click();

    await expect.poll(() => captures.patches.length).toBeGreaterThan(0);
    expect(captures.patches[0]).toEqual({ matrix: { task_assigned: { email: false } } });
  });

  test('labels rows with no dispatcher, and keeps them interactive (#2904)', async ({ page }) => {
    const captures: Captures = { patches: [] };
    await setup(page, captures);
    await openNotifications(page);

    // Scope to this section: the consolidated page (ADR-0146) mounts every section
    // at once, so an unscoped query would reach into the others.
    const section = page.locator('[data-settings-section="notifications"]');
    await expect(
      section.getByRole('heading', { name: 'Notifications', exact: true }),
    ).toBeVisible();

    // The mock reports four rows as not dispatched (the server reports none today).
    // Located by title rather than text because the explanatory banner repeats the
    // badge wording.
    await expect(section.getByTitle(/not dispatched yet/i)).toHaveCount(4);

    // The wired rows carry no label; the mention row stands for them here.
    await expect(
      section.getByRole('switch', { name: /mention \(@\) in a comment via email/i }),
    ).toBeVisible();

    // De-emphasis must never remove function: the preference is still saved and
    // applies once the dispatcher lands, so the toggle stays live.
    const milestone = section.getByRole('switch', {
      name: /milestone reached via email/i,
    });
    await milestone.click();
    await expect.poll(() => captures.patches.length).toBeGreaterThan(0);
    expect(captures.patches[0]).toEqual({ matrix: { milestone_reached: { email: false } } });
  });

  test('offers the risk and sprint rows as delivered, and saves a toggle (#3016)', async ({
    page,
  }) => {
    const captures: Captures = { patches: [] };
    await setup(page, captures);
    await openNotifications(page);

    const section = page.locator('[data-settings-section="notifications"]');
    for (const row of ['Risk created or escalated', 'Sprint started', 'Sprint closed']) {
      // An exact name: an undelivered cell's name ends in "not delivered yet".
      await expect(
        section.getByRole('switch', { name: `${row} via In-app`, exact: true }),
      ).toBeVisible();
    }
    await section
      .getByRole('switch', { name: 'Risk created or escalated via In-app', exact: true })
      .click();
    await expect.poll(() => captures.patches.length).toBeGreaterThan(0);
    expect(captures.patches[0]).toEqual({ matrix: { risk_created: { in_app: false } } });
  });

  test('labels the two columns with no delivery path (#3249)', async ({ page }) => {
    const captures: Captures = { patches: [] };
    await setup(page, captures);
    await openNotifications(page);

    const section = page.locator('[data-settings-section="notifications"]');
    await expect(
      section.getByRole('heading', { name: 'Notifications', exact: true }),
    ).toBeVisible();

    // Two of the four columns, on the shape the API returns today. Located by title,
    // like the row badges: the visible label is the same wording on both, and the
    // banner repeats it.
    //
    await expect(section.getByTitle(/does not deliver on this channel yet/i)).toHaveCount(2);
  });

  test('reads the column markers off the server, and keeps them across a write (#3378)', async ({
    page,
  }) => {
    const captures: Captures = { patches: [] };
    await setup(page, captures);
    // A hypothetical server that has shipped Slack delivery. The count is what makes
    // this test discriminating: with today's shape the page shows two markers either
    // way, so a client reading its own list of dead channels passes a count of 2 while
    // being exactly the drift this change exists to end. One marker can only come
    // from the server.
    captures.current = {
      ...FIXTURE_PREFERENCES,
      channel_delivery: { in_app: true, email: true, slack: true, mobile_push: false },
    };
    await openNotifications(page);

    const section = page.locator('[data-settings-section="notifications"]');
    await expect(
      section.getByRole('heading', { name: 'Notifications', exact: true }),
    ).toBeVisible();
    await expect(section.getByTitle(/does not deliver on this channel yet/i)).toHaveCount(1);

    // The marker must survive a write. The app writes the PATCH response straight
    // into the query cache, so a server that dropped the map from its echo would
    // silently drop every column marker the moment a member touched anything. That is why the echo injects the
    // map by hand rather than assembling it from the bound write serializer.
    const mentionEmail = section.getByRole('switch', {
      name: /mention \(@\) in a comment via email/i,
    });
    await mentionEmail.click();
    await expect.poll(() => captures.patches.length).toBe(1);
    await expect(section.getByTitle(/does not deliver on this channel yet/i)).toHaveCount(1);
  });

  test('pauses all notifications and persists the kill-switch across reload (#589)', async ({
    page,
  }) => {
    const captures: Captures = { patches: [] };
    await setup(page, captures);
    await openNotifications(page);

    const pause = page.getByRole('switch', { name: 'Pause all project notifications' });
    await expect(pause).toHaveAttribute('aria-checked', 'false');
    await pause.click();

    await expect.poll(() => captures.patches.length).toBe(1);
    expect(captures.patches[0]).toEqual({ paused: true });
    await expect(pause).toHaveAttribute('aria-checked', 'true');

    // Reload — the fixture echoes back the patched fields, so paused=true
    // round-trips through the GET on the next mount.
    await page.reload();
    await expect(
      page.getByRole('switch', { name: 'Pause all project notifications' }),
    ).toHaveAttribute('aria-checked', 'true');
  });

  test('toggles quiet hours and persists a new start time', async ({ page }) => {
    const captures: Captures = { patches: [] };
    await setup(page, captures);
    await openNotifications(page);

    const quiet = page.getByRole('switch', { name: 'Quiet hours' });
    await expect(quiet).toHaveAttribute('aria-checked', 'true');
    await quiet.click();
    await expect.poll(() => captures.patches.length).toBe(1);
    expect(captures.patches[0]).toEqual({ quiet_hours_enabled: false });

    // Scope to the Notifications section + match the select exactly: on the
    // consolidated page (ADR-0146) other sections' read-only indicators carry
    // aria-labels containing "…inherited from the program…", so an unscoped /
    // non-exact getByLabel('From') is ambiguous.
    const from = page
      .locator('[data-settings-section="notifications"]')
      .getByLabel('From', { exact: true });
    await from.selectOption('22:00');
    await expect.poll(() => captures.patches.length).toBe(2);
    expect(captures.patches[1]).toEqual({ quiet_hours_from: '22:00:00' });
  });

  test('says which timezone the quiet-hours window is read in (#3397)', async ({ page }) => {
    const captures: Captures = { patches: [] };
    await setup(page, captures);
    await openNotifications(page);

    const section = page.locator('[data-settings-section="notifications"]');
    // Gate on the quiet-hours control before asserting its caption, so a slow
    // preferences read cannot read as a missing zone.
    await expect(section.getByRole('switch', { name: 'Quiet hours' })).toBeVisible();

    const note = section.getByText("Times are in Asia/Tokyo — this project's timezone.");
    await expect(note).toBeVisible();

    // The zone must be STATED, not only carried in an attribute (web-rule
    // 328(b)) — and both selects point at the stated line, so the person
    // picking the time hears the zone too.
    const noteId = (await note.getAttribute('id')) ?? '';
    expect(noteId).not.toBe('');
    for (const label of ['From', 'Until']) {
      await expect(section.getByLabel(label, { exact: true })).toHaveAttribute(
        'aria-describedby',
        noteId,
      );
    }
  });

  test('states the zone on a degradation tier without alarming the member (#3397)', async ({
    page,
  }) => {
    const captures: Captures = { patches: [] };
    await setup(page, captures);
    // A brand-new install with no workspace row falls through to the server's
    // TIME_ZONE. The member cannot fix that, but they still need to know that
    // 20:00 means 20:00 UTC — so the zone is stated, in the same neutral voice.
    captures.current = {
      ...FIXTURE_PREFERENCES,
      quiet_hours_timezone: 'UTC',
      quiet_hours_timezone_source: 'server',
    };
    await openNotifications(page);

    const section = page.locator('[data-settings-section="notifications"]');
    await expect(section.getByRole('switch', { name: 'Quiet hours' })).toBeVisible();
    await expect(section.getByText(/Times are in UTC — the server default\./)).toBeVisible();
    // No warning chrome: a member can fix neither degradation tier, so an alarm
    // they cannot act on is noise. The zone is the fact; the tier is the
    // admin's diagnostic, and the deploy-time lever is never named here.
    await expect(section.getByRole('alert')).toHaveCount(0);
    await expect(section.getByText(/TIME_ZONE/)).toHaveCount(0);
  });
});
