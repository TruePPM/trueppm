import { test, expect, type Page } from './fixtures/coverage';
import { pinShellV1, pinShellV2 } from './fixtures/shell-pin';
import { setupApiMocks, setupAuth, setupCatchAll } from './fixtures';
import { expectNoA11yViolations } from './fixtures/a11y';
import { DEFAULT_USER } from './fixtures/api-mocks';
import { pinShellV1 } from './fixtures/shell-pin';

/**
 * The one-time "what moved" notice of shell v2 (#5617).
 *
 * `/auth/me/` and the profile PATCH share one account object, which stands in for the
 * server: the notice must follow the account, so a second browser with empty storage
 * reads the same answer.
 */

interface Account {
  /** `undefined` leaves the field out, as an older mock does. */
  pending: boolean | undefined;
  admin?: boolean;
  refuseSave?: boolean;
}

const WORKSPACE_ADMIN = 300;
const PROJECT_ID = 'e2e00000-0000-0000-0000-000000005617';

async function setup(page: Page, account: Account, { v2 = true } = {}) {
  const json = (body: unknown, status = 200) => ({
    status,
    contentType: 'application/json',
    body: JSON.stringify(body),
  });
  await setupAuth(page);
  await (v2 ? pinShellV2(page) : pinShellV1(page));
  await setupCatchAll(page);
  await setupApiMocks(page, { projects: [], projectId: PROJECT_ID, tasks: [] });
  await page.route('**/api/v1/me/work/**', (route) =>
    route.fulfill(
      json({ results: [], next: null, previous: null, active_sprints: [], due_today_count: 0 }),
    ),
  );
  await page.route('**/api/v1/auth/me/', (route) =>
    route.fulfill(
      json({
        ...DEFAULT_USER,
        workspace_role: account.admin ? WORKSPACE_ADMIN : DEFAULT_USER.workspace_role,
        ...(account.pending !== undefined && { shell_change_notice_pending: account.pending }),
      }),
    ),
  );
  await page.route('**/api/v1/auth/me/profile/', async (route) => {
    if (account.refuseSave) {
      await route.fulfill(json({ detail: 'Server error.' }, 500));
      return;
    }
    const body = route.request().postDataJSON() as { shell_change_notice_pending?: boolean };
    if (body.shell_change_notice_pending === false) account.pending = false;
    await route.fulfill(
      json({
        default_landing: 'my_work',
        hidden_views: [],
        shell_change_notice_pending: account.pending,
      }),
    );
  });
  await page.route('**/api/v1/auth/me/getting-started/', (route) =>
    route.fulfill(
      json({
        project_count: 1,
        teammate_invited: false,
        schedule_project_id: PROJECT_ID,
        schedule_has_items: false,
        schedule_has_dependencies: false,
        commitment_set: false,
      }),
    ),
  );
}

const notice = (page: Page) => page.getByRole('region', { name: 'The layout has changed' });
const dismiss = (page: Page) => page.getByRole('button', { name: 'Dismiss layout notice' });
/** The page has rendered, so an absent notice is absent rather than late. */
const rendered = (page: Page) =>
  expect(page.getByRole('heading', { name: /E2E User/ })).toBeVisible();

test.describe('What-moved notice', () => {
  test('a returning user sees it once, on every browser', async ({ page, browser }) => {
    const account: Account = { pending: true };
    await setup(page, account);
    await page.goto('/home');

    await expect(notice(page)).toBeVisible();
    await expect(notice(page).getByRole('link', { name: /everything that moved/ })).toHaveAttribute(
      'href',
      /\/features\/interface\/#what-moved-and-what-was-removed$/,
    );
    await expect(dismiss(page)).not.toBeFocused();

    await dismiss(page).click();
    await expect(notice(page)).toHaveCount(0);
    await expect(page.getByRole('main')).toBeFocused();
    await expect.poll(() => account.pending).toBe(false);

    await page.reload();
    await rendered(page);
    await expect(notice(page)).toHaveCount(0);

    const other = await browser.newContext();
    const second = await other.newPage();
    await setup(second, account);
    await second.goto('/home');
    await rendered(second);
    await expect(notice(second)).toHaveCount(0);
    await other.close();
  });

  test('shows on a page other than Home, and stays until dismissed', async ({ page }) => {
    await setup(page, { pending: true });
    await page.goto('/me/work');
    await rendered(page);
    await expect(notice(page)).toBeVisible();
    await page.reload();
    await expect(notice(page)).toBeVisible();
  });

  for (const [who, pending] of [
    ['a new account', false],
    ['a payload without the field', undefined],
  ] as const) {
    test(`${who} never sees it`, async ({ page }) => {
      await setup(page, { pending });
      await page.goto('/home');
      await rendered(page);
      await expect(notice(page)).toHaveCount(0);
    });
  }

  test('the previous shell does not show it', async ({ page }) => {
    await setup(page, { pending: true }, { v2: false });
    await page.goto('/me/work');
    await rendered(page);
    await expect(notice(page)).toHaveCount(0);
  });

  test('a refused save closes it for the visit, says so, and it is back next time', async ({
    page,
  }) => {
    await setup(page, { pending: true, refuseSave: true });
    await page.goto('/home');
    await dismiss(page).click();
    await expect(page.getByText(/Couldn't save that you closed the layout notice/)).toBeVisible();
    await expect(notice(page)).toHaveCount(0);
    await page.reload();
    await expect(notice(page)).toBeVisible();
  });

  test('an admin sees the checklist after the notice, never both', async ({ page }) => {
    await setup(page, { pending: true, admin: true });
    await page.goto('/home');
    await expect(notice(page)).toBeVisible();
    await rendered(page);
    const checklist = page.getByRole('region', { name: /^Getting started/ });
    await expect(checklist).toHaveCount(0);
    await dismiss(page).click();
    await expect(checklist).toBeVisible();
  });

  for (const theme of ['light', 'dark'] as const) {
    for (const width of [1280, 390] as const) {
      test(`${theme}, ${width}px: no accessibility violations and 44px targets`, async ({
        page,
      }, testInfo) => {
        await page.setViewportSize({ width, height: 844 });
        await page.addInitScript((t) => localStorage.setItem('trueppm.theme', t), theme);
        await page.emulateMedia({ colorScheme: theme });
        await setup(page, { pending: true });
        await page.goto('/home');
        await rendered(page);
        for (const target of [dismiss(page), notice(page).getByRole('link')]) {
          expect((await target.boundingBox())?.height).toBeGreaterThanOrEqual(44);
        }
        await expectNoA11yViolations(page, testInfo);
      });
    }
  }
});
