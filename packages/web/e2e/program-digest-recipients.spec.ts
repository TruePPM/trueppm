import { test, expect } from './fixtures/coverage';
import { setupCatchAll } from './fixtures/api-mocks';

/**
 * Program Settings -> Cadence -> Weekly email, and the signed-out page its link opens
 * (ADR-1738). The list mock is stateful because the page refetches after each write.
 */

const PROGRAM_ID = '00000000-0000-4000-8000-000000002705';
const PROGRAM = {
  id: PROGRAM_ID,
  server_version: 1,
  name: 'Apollo',
  description: '',
  code: '',
  methodology: 'HYBRID',
  health: 'AUTO',
  visibility: 'WORKSPACE',
  lead: null,
  lead_detail: null,
  created_at: '2026-05-22T00:00:00Z',
  updated_at: '2026-05-22T00:00:00Z',
  my_role: 300,
  project_count: 0,
  member_count: 2,
};
const member = (id: string, user: number, username: string) => ({
  id,
  server_version: 1,
  program: PROGRAM_ID,
  user,
  user_detail: { id: user, username, email: null },
  role: 0,
  role_label: 'Viewer',
  joined_at: '2026-05-22T00:00:00Z',
  role_changed_at: null,
  reinstated_at: null,
});
const MEMBERS = [
  member('00000000-0000-4000-8000-0000000000a2', 2, 'sam'),
  member('00000000-0000-4000-8000-0000000000a3', 3, 'mia'),
];

type Page = import('@playwright/test').Page;

async function setup(page: Page) {
  await page.addInitScript(() => {
    localStorage.setItem(
      'trueppm-auth',
      JSON.stringify({
        state: { accessToken: 'e2e-token', refreshToken: 'e2e-refresh', isAuthenticated: true },
        version: 0,
      }),
    );
  });
  await setupCatchAll(page);
  const json = (url: string, body: unknown) =>
    page.route(url, (r) =>
      r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) }),
    );
  const paged = (results: unknown[]) => ({
    results,
    count: results.length,
    next: null,
    previous: null,
  });
  await json('**/api/v1/auth/me/', {
    id: '1',
    username: 'alice',
    display_name: 'Alice',
    initials: 'AL',
    email: 'alice@example.com',
    can_access_admin_settings: true,
  });
  await json('**/api/v1/edition/', { edition: 'community' });
  await json('**/api/v1/projects/', paged([]));
  await json('**/api/v1/programs/', paged([PROGRAM]));
  await json(`**/api/v1/programs/${PROGRAM_ID}/`, PROGRAM);
  await json(`**/api/v1/programs/${PROGRAM_ID}/projects/`, []);
  await json(`**/api/v1/programs/${PROGRAM_ID}/members/`, MEMBERS);
  await json(`**/api/v1/programs/${PROGRAM_ID}/ceremonies/`, paged([]));

  const recipients: unknown[] = [];
  await page.route(`**/api/v1/programs/${PROGRAM_ID}/digest-recipients/`, async (route) => {
    if (route.request().method() !== 'POST') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ email_ready: true, recipients }),
      });
      return;
    }
    const { user } = route.request().postDataJSON() as { user: number };
    if (user === 3) {
      await route.fulfill({
        status: 409,
        contentType: 'application/json',
        body: JSON.stringify({
          code: 'recipient_opted_out',
          detail: 'This person opted out of this program\u2019s email.',
        }),
      });
      return;
    }
    const row = {
      id: '00000000-0000-4000-8000-0000000000b1',
      user,
      name: 'Sam Sponsor',
      added_by_name: 'Alice',
      created_at: '2026-12-01T00:00:00Z',
      opted_out_at: null,
    };
    recipients.push(row);
    await route.fulfill({
      status: 201,
      contentType: 'application/json',
      body: JSON.stringify(row),
    });
  });
}

test.describe('Program weekly email recipients', () => {
  test('a program manager adds a member', async ({ page }) => {
    await setup(page);
    await page.goto(`/programs/${PROGRAM_ID}/settings/cadence`);
    const section = page.getByTestId('digest-recipients');
    await expect(section.getByText('Nobody has been added.')).toBeVisible();
    await section.getByLabel('Program member').selectOption({ label: 'sam' });
    await section.getByRole('button', { name: 'Add recipient' }).click();
    await expect(section.getByRole('list')).toContainText('Sam Sponsor');
    await expect(section.getByRole('button', { name: 'Remove Sam Sponsor' })).toBeVisible();
  });

  test('someone who opted out is refused with the server\u2019s reason', async ({ page }) => {
    await setup(page);
    await page.goto(`/programs/${PROGRAM_ID}/settings/cadence`);
    const section = page.getByTestId('digest-recipients');
    await section.getByLabel('Program member').selectOption({ label: 'mia' });
    await section.getByRole('button', { name: 'Add recipient' }).click();
    await expect(section.getByRole('alert')).toContainText('opted out');
    await expect(section.getByText('Nobody has been added.')).toBeVisible();
  });
});

test.describe('Weekly email unsubscribe page', () => {
  test('opening it sends nothing; the button stops the email, signed out', async ({ page }) => {
    await setupCatchAll(page);
    const sent: unknown[] = [];
    await page.route('**/api/v1/digest-unsubscribe/', async (route) => {
      sent.push(route.request().postDataJSON());
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ detail: 'This email is stopped.' }),
      });
    });
    await page.goto('/digest-unsubscribe#token=abc');
    const stop = page.getByRole('button', { name: 'Stop the email' });
    await expect(stop).toBeVisible();
    expect(sent).toEqual([]);
    await stop.click();
    await expect(page.getByRole('heading', { name: 'The email is stopped' })).toBeVisible();
    expect(sent).toEqual([{ token: 'abc' }]);
  });
});
