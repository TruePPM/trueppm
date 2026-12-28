import { test, expect, type Page } from './fixtures/coverage';
import { expectNoA11yViolations, setupCatchAll } from './fixtures';
import { ATLAS, WHAT_IF, WHAT_IF_EMPTY, WHAT_IF_LATE } from '../src/features/people/whatIfFixture';

/**
 * "What if we hire one more" (#4807): one stateless question, answered by
 * `GET /me/capacity-what-if/`. The inputs live in the address and nowhere else.
 */

const pj = (v: unknown) => JSON.stringify(v);

/** Mocks the page's reads; returns the query of every model request, in order. */
async function setup(
  page: Page,
  answer: (query: URLSearchParams) => { status?: number; body: unknown } = () => ({
    body: WHAT_IF,
  }),
): Promise<URLSearchParams[]> {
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
    r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: pj({
        as_of: WHAT_IF.as_of,
        window: WHAT_IF.window,
        weeks: WHAT_IF.weeks,
        scope: WHAT_IF.scope,
        people: WHAT_IF.before,
        over_allocated_count: 2,
        reason: null,
        definitions: { load_pct: 'Load.', over_allocated_count: 'People over 100%.' },
      }),
    }),
  );
  const asked: URLSearchParams[] = [];
  await page.route('**/api/v1/me/capacity-what-if/**', async (r) => {
    const query = new URL(r.request().url()).searchParams;
    asked.push(query);
    const { status = 200, body } = answer(query);
    await r.fulfill({ status, contentType: 'application/json', body: pj(body) });
  });
  return asked;
}

test.describe('what if we hire one more, desktop', () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test('from Capacity: before and after, a changed input, a copied link, Reset', async ({
    page,
    context,
  }, testInfo) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    const asked = await setup(page, (q) => ({
      body: (q.get('start') ?? '') > '2026-06' ? WHAT_IF_LATE : WHAT_IF,
    }));
    await page.goto('/people');
    await page.getByRole('link', { name: 'What if we hire one more?' }).click();
    await expect(page).toHaveURL(/\/people\/what-if$/);
    await expect(
      page.getByRole('heading', { level: 1, name: 'What if we hire one more?' }),
    ).toBeVisible();

    const before = page.getByRole('grid', { name: 'Load before the hire' });
    const after = page.getByRole('grid', { name: 'Load after the hire' });
    await expect(before).toBeVisible();
    await expect(after.getByRole('row', { name: /modeled seat/ })).toBeVisible();
    const effect = page.getByRole('region', { name: 'Effect of the hire' });
    await expect(effect).toContainText('14 to 9');
    await expect(effect).toContainText('140% to 120%');
    await expect(effect).toContainText('6 fall before the start date');

    // One week axis: the last week sits at the same x in both grids, whatever the cells hold.
    const x = async (grid: typeof before) =>
      (await grid.getByRole('columnheader').nth(13).boundingBox())?.x;
    expect(await x(before)).toBeCloseTo((await x(after)) ?? 0, 0);

    // ▲ above 100%, and the arrow keys move between cells from one tab stop.
    const ana = after.getByRole('row', { name: /Ana/ }).getByRole('gridcell');
    await expect(ana.nth(4)).toContainText('▲');
    await expect(ana.nth(5)).not.toContainText('▲');
    await ana.nth(4).click();
    await page.keyboard.press('ArrowRight');
    await expect(ana.nth(5)).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(
      after.getByRole('row', { name: /Ben/ }).getByRole('gridcell').nth(5),
    ).toBeFocused();

    await expectNoA11yViolations(page, testInfo);

    // An input goes to the address and the server, and the answer changes.
    await page.getByRole('checkbox', { name: 'Borealis' }).uncheck();
    await expect(page).toHaveURL(new RegExp(`projects=${ATLAS}`));
    await page.getByLabel('Start date').fill('2026-07-20');
    await expect(effect).toContainText('The 14 that remain fall before the start date.');
    await expect(page.getByTestId('not-computable')).toContainText('Peak after the start date');
    expect(Object.fromEntries(asked.at(-1) ?? [])).toEqual({
      start: '2026-07-20',
      projects: ATLAS,
    });

    // The link carries the inputs; opening it asks the same question.
    await page.getByRole('button', { name: 'Copy link' }).click();
    await expect(
      page.getByText('Link copied. It holds these inputs, not the result.'),
    ).toBeVisible();
    const link = new URL(await page.evaluate(() => navigator.clipboard.readText()));
    expect(Object.fromEntries(link.searchParams)).toEqual({
      role: 'Backend engineer',
      start: '2026-07-20',
      ramp_weeks: '4',
      ramp_from: '25',
      capacity: '100',
      projects: ATLAS,
    });

    await page.getByRole('button', { name: 'Reset' }).click();
    await expect(page).toHaveURL(/\/people\/what-if$/);
    await expect(effect).toContainText('14 to 9');

    await page.goto(link.pathname + link.search);
    await expect(page.getByLabel('Start date')).toHaveValue('2026-07-20');
    await expect(page.getByRole('checkbox', { name: 'Borealis' })).not.toBeChecked();
    await expect(page.getByRole('button', { name: /save/i })).toHaveCount(0);
  });

  test('is accessible in dark mode', async ({ page }, testInfo) => {
    await page.emulateMedia({ colorScheme: 'dark' });
    await setup(page);
    await page.goto('/people/what-if');
    await expect(page.getByRole('grid', { name: 'Load after the hire' })).toBeVisible();
    await expectNoA11yViolations(page, testInfo);
  });

  test('with no project in scope it says why instead of drawing an empty grid', async ({
    page,
  }) => {
    await setup(page, () => ({ body: WHAT_IF_EMPTY }));
    await page.goto('/people/what-if');
    await expect(page.getByRole('heading', { name: 'No load to model' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Back to Capacity' })).toBeVisible();
    await expect(page.getByRole('grid')).toHaveCount(0);
  });

  test('a failed read offers Retry and recovers', async ({ page }) => {
    let down = true;
    await setup(page, () => (down ? { status: 503, body: { detail: 'x' } } : { body: WHAT_IF }));
    await page.goto('/people/what-if');
    await expect(page.getByText('Couldn’t load the capacity model.')).toBeVisible({
      timeout: 20_000,
    });
    down = false;
    await page.getByRole('button', { name: /retry|try again/i }).click();
    await expect(page.getByRole('grid', { name: 'Load after the hire' })).toBeVisible();
  });
});

test.describe('what if we hire one more, phone', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('one grid at a time over six weeks, with no sideways page scroll', async ({
    page,
  }, testInfo) => {
    await setup(page);
    await page.goto('/people/what-if');
    const after = page.getByRole('grid', { name: 'Load after the hire' });
    await expect(after).toBeVisible();
    await expect(after.getByRole('columnheader')).toHaveCount(7);
    await expect(page.getByRole('grid')).toHaveCount(1);
    await page.getByText('Before', { exact: true }).click();
    await expect(page.getByRole('grid', { name: 'Load before the hire' })).toBeVisible();
    await page.getByRole('button', { name: 'Later weeks' }).click();
    await expect(page.getByRole('columnheader', { name: /25 May|May 25/ })).toBeVisible();
    for (const name of ['Earlier weeks', 'Reset', 'Copy link']) {
      const box = await page.getByRole('button', { name }).boundingBox();
      expect(box?.height ?? 0, name).toBeGreaterThanOrEqual(44);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      390,
    );
    await expectNoA11yViolations(page, testInfo);
  });
});
