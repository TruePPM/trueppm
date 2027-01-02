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
  task_kinds: [] as object[],
  skills: [],
  is_deleted: false,
};

/** What the server works out for a kind that finishes 5 a day and takes 30 minutes each. */
const REVIEWING = {
  name: 'Review pull requests',
  throughput: '5.00',
  review_minutes_per_unit: '30.00',
  review: {
    ...BOT.review,
    throughput: '5.00',
    review_minutes_per_unit: '30.00',
    review_rate: '4.00',
    effective_rate: '4.00',
  },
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
    if (new URL(request.url()).pathname.endsWith('/resources/preview/')) {
      const body = request.postDataJSON() as Record<string, unknown>;
      if (body.throughput === '13') {
        await route.abort();
        return;
      }
      if (body.throughput === undefined) {
        const review = {
          ...BOT.review,
          status: 'not_computable',
          reason: 'no_throughput',
          throughput: null,
          review_rate: null,
          effective_rate: null,
        };
        await route.fulfill({ json: { resource_kind: 'ai_agent', review, task_kinds: [] } });
        return;
      }
      // As the server answers: one kind of task listed twice refuses the whole body.
      const sent = (body.task_kinds ?? []) as { name: string }[];
      if (new Set(sent.map((row) => row.name.toLowerCase())).size < sent.length) {
        await route.fulfill({
          status: 400,
          json: {
            task_kinds: { '1': { name: ['This kind of task is listed twice.'] } },
            code: 'task_kind_duplicate',
          },
        });
        return;
      }
      const { name, review } = REVIEWING;
      const task_kinds = body.task_kinds ? [{ name, review }] : [];
      await route.fulfill({
        json: { resource_kind: 'ai_agent', review: BOT.review, task_kinds },
      });
      return;
    }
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
      // The preview is the server's: a missing input, then no answer, then the rate.
      await expect(page.getByText(/can’t be computed: no throughput is set/)).toBeVisible();
      const throughput = page.getByRole('spinbutton', { name: /Throughput/ });
      await throughput.fill('13');
      await expect(page.getByText(/Couldn’t work out the review limit/)).toBeVisible();
      await expect(page.getByText(/effective rate/)).toHaveCount(0);
      const retry = page.getByRole('button', { name: 'Try again' });
      expect((await retry.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await throughput.fill('12');
      await expect(page.getByText(/limits the effective rate to 8.00 units a day/)).toBeVisible();
      expect(posted).toHaveLength(0);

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
      await page.getByRole('combobox', { name: 'Calendar' }).selectOption('Always on');
      await page.getByRole('button', { name: 'Create resource' }).click();

      await expect(page.getByText(/Review-bound: review limits the effective rate/)).toBeVisible();
      await expect(page.getByTestId('not-costed')).toBeVisible();
      expect(posted[1]).toMatchObject({ resource_kind: 'ai_agent', concurrency: 3 });
      expect(posted[1]).not.toHaveProperty('max_units');
      expect(posted[1]).toMatchObject({ calendar_preset: 'always_on' });
      expect(posted[1]).not.toHaveProperty('calendar');
    });
  });
}

for (const width of [1280, 390]) {
  test(`gives one kind of task its own throughput at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await setup(page);
    const saves: { task_kinds?: unknown }[] = [];
    await page.route('**/api/v1/resources/', async (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      saves.push(route.request().postDataJSON() as { task_kinds?: unknown });
      if (saves.length === 1) {
        return route.fulfill({
          status: 400,
          json: {
            task_kinds: { '1': { name: ['This kind of task is listed twice.'] } },
            code: 'task_kind_duplicate',
          },
        });
      }
      return route.fulfill({ status: 201, json: { ...BOT, task_kinds: [REVIEWING] } });
    });
    await page.goto('/resources');
    await page.getByRole('button', { name: '+ Add resource', exact: true }).click();
    await page.getByRole('radio', { name: 'AI agent' }).check();
    await page.getByRole('textbox', { name: 'Name', exact: true }).fill('Planner bot');
    await page.getByRole('spinbutton', { name: /Throughput/ }).fill('12');

    const add = page.getByRole('button', { name: '+ Add a kind of task' });
    expect((await add.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await add.click();
    const first = page.getByRole('group', { name: 'Kind of task 1' });
    await expect(first.getByRole('textbox')).toBeFocused();
    await first.getByRole('textbox').fill(REVIEWING.name);
    await first.getByRole('spinbutton', { name: 'Units per working day' }).fill('5');
    await first.getByRole('spinbutton', { name: 'Minutes of review a unit' }).fill('30');
    // The rate is the server's answer, and the single figure's own rate stays beside it.
    await expect(page.getByText(/limits the effective rate to 4.00 units a day/)).toBeVisible();
    await expect(page.getByText(/limits the effective rate to 8.00 units a day/)).toBeVisible();

    await add.click();
    const second = page.getByRole('group', { name: 'Kind of task 2' });
    await second.getByRole('textbox').fill('review pull REQUESTS');
    await second.getByRole('spinbutton', { name: 'Units per working day' }).fill('3');
    await page.getByRole('button', { name: 'Create resource' }).click();
    await expect(second.getByRole('textbox')).toHaveAccessibleDescription(/listed twice/);
    const scan = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'])
      .analyze();
    expect(scan.violations).toEqual([]);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);

    await second.getByRole('button', { name: 'Remove review pull REQUESTS' }).click();
    await expect(add).toBeFocused();
    await page.getByRole('button', { name: 'Create resource' }).click();
    const verdict = page.getByRole('listitem').filter({ hasText: REVIEWING.name });
    await expect(verdict).toContainText('limits the effective rate to 4.00 units a day');
    // The preview already shows that sentence, so wait for the save itself.
    await expect.poll(() => saves.length).toBe(2);
    expect(saves[1].task_kinds).toEqual([
      { name: REVIEWING.name, throughput: '5', review_minutes_per_unit: '30' },
    ]);
  });
}

const PROJECT_ID = 'e2e-proj-00000000-0000-0000-0000-000000000001';

test('the Team tab edits an agent as a whole number of tasks at once', async ({ page }) => {
  await setup(page);
  const project = {
    id: PROJECT_ID,
    name: 'Omega Launch',
    description: '',
    start_date: '2026-01-01',
    calendar: 'default',
  };
  const row = {
    id: 'pr-1',
    project: PROJECT_ID,
    resource: BOT_ID,
    resource_detail: BOT,
    role_title: '',
    units_override: null,
    effective_max_units: '3.00',
    notes: '',
  };
  const list = (results: unknown[]) => ({
    count: results.length,
    next: null,
    previous: null,
    results,
  });
  await page.route('**/api/v1/projects/', (route) => route.fulfill({ json: list([project]) }));
  await page.route(`**/api/v1/projects/${PROJECT_ID}/`, (route) =>
    route.fulfill({
      json: {
        ...project,
        program: null,
        program_detail: null,
        health: 'AUTO',
        methodology: 'HYBRID',
        effective_methodology: 'HYBRID',
      },
    }),
  );
  await page.route('**/api/v1/projects/*/members/**', (route) =>
    route.fulfill({ json: [{ id: 'mem-1', role: 200 }] }),
  );
  const patched: unknown[] = [];
  const reason =
    'A non-human resource holds a whole number of tasks at once on a project, 0 or more.';
  await page.route('**/api/v1/project-resources/**', async (route) => {
    if (route.request().method() === 'PATCH') {
      patched.push(route.request().postDataJSON());
      if (patched.length === 2) {
        await route.fulfill({
          status: 400,
          json: { units_override: [reason], code: 'concurrency_not_whole' },
        });
        return;
      }
      await route.fulfill({ json: { ...row, units_override: '2.00' } });
      return;
    }
    await route.fulfill({ json: list([row]) });
  });

  await page.goto(`/projects/${PROJECT_ID}/resources/roster`);
  await expect(page.getByText('3 tasks at once')).toBeVisible();
  await page.getByRole('button', { name: /Planner bot/ }).click();
  const input = page.getByRole('spinbutton', { name: 'Tasks at once' });
  await expect(input).toHaveValue('3');
  await expect(page.getByRole('tab', { name: '% FTE' })).toHaveCount(0);

  await input.fill('2');
  await input.press('Enter');
  await expect.poll(() => patched).toEqual([{ units_override: 2 }]);

  // A refused save says why, not "try again".
  await input.fill('5');
  await input.press('Enter');
  await expect(page.getByText(reason)).toBeVisible();
});
