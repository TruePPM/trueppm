import AxeBuilder from '@axe-core/playwright';
import { test, expect, type Page } from './fixtures/coverage';
import { setupCatchAll } from './fixtures/api-mocks';

/**
 * Add an AI agent from the Directory: kind switches the fields, the server's
 * validation errors sit on their fields, and the verdict shown after saving is
 * the server's. Desktop and one phone viewport.
 */

const BOT_ID = '11111111-1111-4111-8111-111111111111';

const BOT = {
  id: BOT_ID,
  server_version: 1,
  name: 'Planner bot',
  email: '',
  job_role: '',
  calendar: null,
  max_units: '3.00',
  resource_kind: 'ai_agent',
  throughput: '12.00',
  concurrency: 3,
  review_hours_per_day: '2.00',
  review_minutes_per_unit: '15.00',
  reviewer: null,
  reviewer_name: null,
  agent: null,
  agent_name: null,
  usage_ceiling: null,
  usage_ceiling_unit: null,
  review: {
    status: 'review_bound',
    reason: null,
    throughput: '12.00',
    review_hours_per_day: '2.00',
    review_minutes_per_unit: '15.00',
    review_rate: '8.00',
    effective_rate: '8.00',
  },
  skills: [],
  is_deleted: false,
};

async function setup(page: Page) {
  await page.addInitScript(() => {
    localStorage.setItem(
      'trueppm-auth',
      JSON.stringify({
        state: { accessToken: 'fake-jwt', refreshToken: 'fake-refresh', isAuthenticated: true },
        version: 0,
      }),
    );
  });
  await setupCatchAll(page);
  await page.route('**/api/v1/auth/me/', (route) =>
    route.fulfill({
      json: {
        id: 'u1',
        username: 'admin',
        display_name: 'Admin',
        initials: 'AD',
        email: 'admin@example.com',
        can_access_admin_settings: true,
        workspace_role: 300,
      },
    }),
  );
  await page.route('**/api/v1/calendars/**', (route) =>
    route.fulfill({ json: { count: 0, next: null, previous: null, results: [] } }),
  );
  await page.route('**/api/v1/agents/', (route) =>
    route.fulfill({
      json: {
        agents: [],
        truncated: false,
        areas: [],
        grantable_levels: [],
        can_verify_log: false,
      },
    }),
  );

  const posted: Record<string, unknown>[] = [];
  let created = false;
  await page.route('**/api/v1/resources/**', async (route) => {
    const request = route.request();
    if (request.method() === 'POST') {
      posted.push(request.postDataJSON() as Record<string, unknown>);
      if (posted.length === 1) {
        await route.fulfill({
          status: 400,
          json: {
            concurrency: ['Concurrency must be between 1 and 99.'],
            code: 'concurrency_required',
          },
        });
        return;
      }
      created = true;
      await route.fulfill({ status: 201, json: BOT });
      return;
    }
    const path = new URL(request.url()).pathname;
    if (path.endsWith(`/resources/${BOT_ID}/`)) {
      await route.fulfill({ json: BOT });
      return;
    }
    if (!path.endsWith('/resources/')) {
      await route.fallback();
      return;
    }
    const results = created ? [BOT] : [];
    await route.fulfill({ json: { count: results.length, next: null, previous: null, results } });
  });
  return posted;
}

for (const viewport of [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844 },
]) {
  test.describe(`non-human resource (${viewport.name})`, () => {
    test.use({ viewport: { width: viewport.width, height: viewport.height } });

    test('adds an AI agent, showing field errors and then the server verdict', async ({ page }) => {
      const posted = await setup(page);
      await page.goto('/resources');
      await page.getByRole('button', { name: '+ Add resource', exact: true }).click();

      await page.getByRole('radio', { name: 'AI agent' }).check();
      await expect(page.getByRole('textbox', { name: 'Email' })).toHaveCount(0);
      await page.getByRole('textbox', { name: 'Name' }).fill('Planner bot');
      await page.getByRole('spinbutton', { name: /Throughput/ }).fill('12');
      await expect(page.getByText('The review limit is worked out when you save.')).toBeVisible();

      // WCAG rules only: the v1 Directory page has no level-one heading of its own.
      const scan = await new AxeBuilder({ page })
        .withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'])
        .analyze();
      expect(scan.violations).toEqual([]);

      await page.getByRole('button', { name: 'Create resource' }).click();
      await expect(
        page.getByRole('alert').filter({ hasText: 'Concurrency must be between 1 and 99.' }).last(),
      ).toBeVisible();

      await page.getByRole('spinbutton', { name: /Concurrency/ }).fill('3');
      await page.getByRole('button', { name: 'Create resource' }).click();

      await expect(page.getByText(/Review-bound: review limits the effective rate/)).toBeVisible();
      await expect(page.getByTestId('not-costed')).toBeVisible();
      expect(posted[1]).toMatchObject({ resource_kind: 'ai_agent', concurrency: 3 });
      expect(posted[1]).not.toHaveProperty('max_units');
    });
  });
}
