import { test, expect, type Page } from './fixtures/coverage';
import { expectNoA11yViolations, setupCatchAll } from './fixtures';
import { pinFixtureClock } from './fixtures/fixture-clock';

/**
 * People › Rates and People › Grants (#4810, #4849).
 *
 * The rate endpoint is mocked as one stateful store, because the page's own success
 * handler refetches the list: a stateless list would put the old rate back. The re-cost
 * amounts are fixed here on purpose, and are not hours x rate, so a page that did the
 * arithmetic itself would print a different number.
 */

const pj = (v: unknown) => JSON.stringify(v);
const DIEGO = '00000000-0000-0000-0000-0000000000a1';
const JON = '00000000-0000-0000-0000-0000000000b2';
const GRANT_ID = '00000000-0000-0000-0000-0000000000c3';
const PAGE = { next: null, previous: null };

type Viewer = 'admin' | 'grantee' | 'member';

interface Options {
  viewer: Viewer;
  /** Refuse the save (not the preview) with this answer. */
  refuseSave?: { status: number; body: unknown };
}

async function setup(page: Page, { viewer, refuseSave }: Options) {
  const rates: Record<string, string | null> = { [DIEGO]: null, [JON]: '104.00' };
  const saves: unknown[] = [];
  let grants: unknown[] = [];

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
  await pinFixtureClock(page);
  await setupCatchAll(page);
  await page.route('**/api/v1/auth/me/', (r) =>
    r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: pj({
        id: '7',
        username: 'rhea',
        display_name: 'Rhea',
        initials: 'R',
        email: 'rhea@example.com',
        max_project_role: 100,
        workspace_role: viewer === 'admin' ? 300 : 100,
        can_access_admin_settings: viewer === 'admin',
        default_landing: 'auto',
        landing: {
          intent: 'my_work',
          path: '/me/work',
          resolved_by: 'role_policy',
          home: 'contributor',
          home_program: null,
        },
        rate_editor_grant:
          viewer === 'grantee'
            ? { scope_all: true, granted_by_name: 'Dana M.', granted_at: '2026-11-03T10:00:00Z' }
            : null,
      }),
    }),
  );
  await page.route('**/api/v1/edition/', (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: pj({ edition: 'community' }) }),
  );
  await page.route('**/api/v1/resources/?*', (r) => {
    const row = (id: string, name: string, role: string) => ({
      id,
      server_version: 1,
      name,
      job_role: role,
      calendar: null,
      max_units: '1.00',
      skills: [],
      is_me: false,
      is_deleted: false,
      ...(viewer === 'member' ? {} : { cost_rate: rates[id] }),
    });
    const results = [row(DIEGO, 'Diego', 'Backend'), row(JON, 'Jon', 'QA')];
    return r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: pj({ count: results.length, ...PAGE, results }),
    });
  });
  await page.route('**/api/v1/resources/rate-coverage/', (r) =>
    r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: pj({
        currency: 'USD',
        as_of: '2026-12-01T09:00:00Z',
        resource_count: 2,
        missing_rate_count: Object.values(rates).filter((v) => v === null).length,
        logged_hours: '480.00',
        priced_hours: rates[DIEGO] === null ? '168.00' : '480.00',
        unpriced_hours: rates[DIEGO] === null ? '312.00' : '0.00',
        definitions: { priced_hours: 'Hours logged by people whose resource has a rate.' },
      }),
    }),
  );
  await page.route('**/api/v1/resources/*/rate/', (r) => {
    const id = new URL(r.request().url()).pathname.split('/').at(-3) as string;
    const body = r.request().postDataJSON() as { cost_rate: string | null; dry_run: boolean };
    if (!body.dry_run && refuseSave) {
      return r.fulfill({
        status: refuseSave.status,
        contentType: 'application/json',
        body: pj(refuseSave.body),
      });
    }
    const before = rates[id];
    const after = body.cost_rate === null ? null : Number(body.cost_rate).toFixed(2);
    if (!body.dry_run) {
      saves.push(body);
      rates[id] = after;
    }
    return r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: pj({
        resource_id: id,
        currency: 'USD',
        cost_rate_before: before,
        cost_rate_after: after,
        dry_run: body.dry_run,
        as_of: '2026-12-01T09:00:00Z',
        total_hours: '312.00',
        total_delta: '36800.12',
        missing_rate_count_after: 0,
      }),
    });
  });
  await page.route('**/api/v1/workspace/members/**', (r) =>
    r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: pj({
        ...PAGE,
        results: [
          {
            id: '8',
            name: 'Rhea Stone',
            initials: 'RS',
            color: '#336699',
            email: 'rhea@example.com',
            role: 'Member',
            role_value: 100,
            groups: [],
            project_count: 1,
            last_active: null,
            status: 'active',
            sso: false,
            two_fa: false,
          },
        ],
      }),
    }),
  );
  await page.route('**/api/v1/grants/rate-editor/**', (r) => {
    const method = r.request().method();
    const grant = {
      id: GRANT_ID,
      user: 8,
      username: 'rhea',
      user_name: 'Rhea Stone',
      scope_all: true,
      granted_by: 1,
      granted_by_name: 'Dana M.',
      granted_at: '2026-11-03T10:00:00Z',
    };
    if (method === 'POST') {
      grants = [grant];
      return r.fulfill({ status: 201, contentType: 'application/json', body: pj(grant) });
    }
    if (method === 'DELETE') {
      grants = [];
      return r.fulfill({ status: 204 });
    }
    return r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: pj({ count: grants.length, ...PAGE, results: grants }),
    });
  });
  await page.route('**/api/v1/resources/*/assignments/**', (r) =>
    r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: pj({ count: 0, ...PAGE, results: [] }),
    }),
  );
  return { saves };
}

test.describe('People rates, desktop', () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test('an admin adds a missing rate after seeing what it changes', async ({ page }, testInfo) => {
    const { saves } = await setup(page, { viewer: 'admin' });
    await page.goto('/people');
    await expect(page.getByRole('tab')).toHaveText([
      'Capacity',
      'Directory',
      'Rates',
      'Timesheets',
      'Grants',
    ]);
    await page.getByRole('tab', { name: 'Rates' }).click();
    await expect(page.getByTestId('rate-coverage')).toContainText('168 of 480 logged hours');
    await page.getByRole('button', { name: 'Missing rate · 1' }).click();
    await expect(page.getByRole('button', { name: /Edit rate for Jon/ })).toHaveCount(0);

    await page.getByRole('button', { name: 'Add rate for Diego' }).click();
    const save = page.getByRole('button', { name: 'Save rate' });
    await expect(save).toBeDisabled();
    await page.getByRole('textbox', { name: 'Hourly rate (USD)' }).fill('118');
    await expect(page.getByTestId('rate-consequence')).toHaveText(
      'Saving costs all 312 of Diego’s logged hours at $118.00/h, past and future. ' +
        'Adds $36,800.12 to cost to date. Everyone in the Directory will have a rate.',
    );
    await expectNoA11yViolations(page, testInfo);
    expect(saves).toHaveLength(0);
    await save.click();

    await expect(page.getByText('Saved. Diego costs $118.00/h.')).toBeVisible();
    await expect(page.getByText('Nobody is missing a rate.')).toBeVisible();
    await page.getByRole('button', { name: 'Missing rate · 0' }).click();
    await expect(
      page.getByRole('button', { name: 'Edit rate for Diego, $118.00/h' }),
    ).toBeVisible();
    await expect(page.getByTestId('rate-coverage')).toContainText('480 of 480 logged hours');
  });

  test('a name opens the Directory record, and Edit in Rates comes back to it', async ({
    page,
  }) => {
    await setup(page, { viewer: 'admin' });
    await page.goto('/people?view=rates');
    await page.getByRole('link', { name: 'Jon', exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`view=directory&person=${JON}`));
    await expect(page.getByRole('textbox', { name: 'Name' })).toHaveValue('Jon');
    await expect(page.getByText('$104.00/h')).toBeVisible();

    await page.getByRole('link', { name: 'Edit in Rates' }).click();
    await expect(page).toHaveURL(new RegExp(`view=rates&person=${JON}`));
    await expect(page.getByRole('button', { name: 'Edit rate for Jon, $104.00/h' })).toBeFocused();
  });

  test('Rates is searched by name and filtered by job role', async ({ page }) => {
    await setup(page, { viewer: 'admin' });
    await page.goto('/people?view=rates');
    await page.getByRole('searchbox', { name: 'Search by name' }).fill('die');
    await expect(page.getByRole('link', { name: 'Jon', exact: true })).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Diego' })).toBeVisible();

    await page.getByRole('searchbox', { name: 'Search by name' }).fill('');
    await page.getByRole('combobox', { name: 'Job role' }).selectOption({ label: 'QA' });
    await expect(page.getByRole('link', { name: 'Diego' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Missing rate · 1' }).click();
    await expect(page.getByText('No people match these filters.')).toBeVisible();
  });

  test('an admin grants and revokes Rate editor', async ({ page }, testInfo) => {
    await setup(page, { viewer: 'admin' });
    await page.goto('/people?view=grants');
    await expect(page.getByText(/No Rate editors/)).toBeVisible();
    await page.getByRole('button', { name: /Choose a person/ }).click();
    await page.getByRole('option', { name: /Rhea Stone/ }).click();
    await page.getByRole('button', { name: 'Grant Rate editor' }).click();
    await expect(page.getByRole('rowheader', { name: 'Rhea Stone' })).toBeVisible();
    await expectNoA11yViolations(page, testInfo);

    await page.getByRole('button', { name: 'Revoke Rate editor from Rhea Stone' }).click();
    const dialog = page.getByRole('dialog', { name: 'Revoke Rate editor?' });
    await dialog.getByRole('button', { name: 'Revoke', exact: true }).click();
    await expect(page.getByText(/No Rate editors/)).toBeVisible();
  });

  test('a member gets no Rates tab, and a link to it asks for no rates', async ({ page }) => {
    const asked: string[] = [];
    page.on('request', (r) => {
      if (/\/resources\/|\/grants\//.test(r.url())) asked.push(r.url());
    });
    await setup(page, { viewer: 'member' });
    await page.goto('/people?view=rates');
    await expect(
      page.getByText(/Only workspace admins and Rate editors can see rates/),
    ).toBeVisible();
    await expect(page.getByRole('tab')).toHaveText(['Capacity', 'Directory', 'Timesheets']);
    expect(asked).toEqual([]);
  });
});

test.describe('People rates, phone', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('a Rate editor edits one rate in a sheet', async ({ page }, testInfo) => {
    const { saves } = await setup(page, { viewer: 'grantee' });
    await page.goto('/people?view=rates');
    await expect(page.getByTestId('rate-editor-banner')).toContainText(
      /You’re a Rate editor .* by Dana M\. on Nov 3, 2026/,
    );
    const row = page.getByRole('button', { name: 'Edit rate for Jon, $104.00/h' });
    expect((await row.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);
    await row.click();
    const sheet = page.getByRole('dialog', { name: 'Jon' });
    await sheet.getByRole('textbox').fill('110');
    await expect(sheet.getByTestId('rate-consequence')).toContainText('at $110.00/h');
    await expectNoA11yViolations(page, testInfo);
    await sheet.getByRole('button', { name: 'Save rate' }).click();
    await expect(sheet).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Edit rate for Jon, $110.00/h' })).toBeFocused();
    expect(saves).toEqual([{ cost_rate: '110', dry_run: false }]);
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
  });

  test('a refused save keeps the sheet open with the server’s reason', async ({ page }) => {
    // The grant can be revoked while the sheet is open.
    const detail = 'You need workspace Admin access or the Rate editor grant to set rates.';
    const { saves } = await setup(page, {
      viewer: 'grantee',
      refuseSave: { status: 403, body: { detail } },
    });
    await page.goto('/people?view=rates');
    await page.getByRole('button', { name: 'Add rate for Diego' }).click();
    const sheet = page.getByRole('dialog', { name: 'Diego' });
    await sheet.getByRole('textbox').fill('118');
    await sheet.getByRole('button', { name: 'Save rate' }).click();
    await expect(sheet.getByRole('alert')).toContainText(`Rate not saved. ${detail}`);
    await expect(sheet.getByRole('textbox')).toHaveValue('118');
    expect(saves).toEqual([]);
  });

  test('granting is left to the desktop, with a link to copy', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await setup(page, { viewer: 'admin' });
    await page.goto('/people?view=grants');
    const note = page.getByRole('region', { name: 'Granting Rate editor' });
    await expect(note).toContainText('Granting Rate editor is on desktop People › Grants.');
    await expect(page.getByRole('button', { name: 'Grant Rate editor' })).toHaveCount(0);
    await note.getByRole('button', { name: 'Copy link' }).click();
    await expect(note.getByText('Link copied.')).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toMatch(
      /\/people\?view=grants$/,
    );
  });
});
