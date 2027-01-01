/**
 * E2E for the Product Backlog grooming view (#494/#921/#922, ADR-0105 + ADR-0110).
 *
 * dnd-kit drag is notoriously brittle in Playwright (pointer events vs. sortable
 * canvas), so — like board-backlog-band.spec.ts — this spec asserts the structural
 * surface and the keyboard-driven flows the drag depends on:
 *   - epics + nested stories render, with the score column for the active model (#922)
 *   - the quick-add input commits a title-only story on Enter (#921)
 *   - the empty state renders with the quick-add affordance still available
 *   - the unified reparent surface (#1345): every epic group + the "No epic" bucket
 *     register as drop targets, and the live-region announcer is mounted
 *
 * The reorder + reparent write paths are covered by the api/hook vitest (one keyboard
 * drag reorder on a truncated backlog runs end to end here, #2344); the drag
 * disambiguation + optimistic move are exercised by the backlogDrag unit logic. The
 * keyboard-accessible reparent alternative is the drawer's "Parent epic" select (#1043).
 */
import { expect, test } from './fixtures/coverage';
import { expectNoA11yViolations } from './fixtures/a11y';
import { setupApiMocks, setupAuth, setupCatchAll } from './fixtures';

const FIXTURE_PROJECT_ID = 'e2e-groom-00000000-0000-0000-0000-000000000494';
const BASE_URL = `/projects/${FIXTURE_PROJECT_ID}`;

const FIXTURE_PROJECTS = [
  {
    id: FIXTURE_PROJECT_ID,
    name: 'Grooming Test Project',
    description: '',
    start_date: '2026-04-01',
    calendar: 'default',
  },
];

function apiStory(over: Record<string, unknown>): Record<string, unknown> {
  return {
    id: 'T',
    wbs_path: null,
    name: 'Story',
    early_start: null,
    early_finish: null,
    planned_start: null,
    duration: 1,
    percent_complete: 0,
    is_critical: false,
    status: 'BACKLOG',
    is_milestone: false,
    is_summary: false,
    parent_id: null,
    server_version: 1,
    ...over,
  };
}

function groomingPayload(empty = false): {
  epics: Array<Record<string, unknown>>;
  ungrouped: Array<Record<string, unknown>>;
  health: Record<string, number | null>;
  scoring: { model: string };
} {
  if (empty) {
    return {
      epics: [],
      ungrouped: [],
      health: {
        dor_pct: 0,
        ready_count: 0,
        ready_points: 0,
        capacity_points: null,
        unestimated: 0,
        ac_met: 0,
        ac_total: 0,
        story_count: 0,
      },
      scoring: { model: 'none' },
    };
  }
  return {
    epics: [
      {
        epic: apiStory({ id: 'EP1', name: 'Telemetry', short_id: 'EP-1', type: 'epic' }),
        stories: [
          apiStory({
            id: 'S1',
            name: 'Failover handling',
            short_id: 'ST-1',
            type: 'story',
            parent_epic: 'EP1',
            dor: 'ready',
            story_points: 5,
            criteria_met_count: 4,
            criteria_total: 6,
            prioritization_score: 3.5,
            // Committed to a sprint → "Pulled" chip; assigned → initials avatar.
            sprint: 'SP1',
            assignments: [{ resource_id: 'R1', resource_name: 'Lena Bauer', units: '1.00' }],
          }),
          apiStory({
            id: 'S2',
            name: 'Signal smoothing',
            short_id: 'ST-2',
            type: 'story',
            parent_epic: 'EP1',
            dor: 'refine',
            story_points: 3,
            prioritization_score: 1.2,
          }),
        ],
        rollup: { story_count: 2, points_total: 8, points_done: 0 },
      },
    ],
    ungrouped: [
      apiStory({
        id: 'S3',
        name: 'Loose investigation',
        short_id: 'ST-3',
        type: 'story',
        dor: 'idea',
        prioritization_score: null,
      }),
    ],
    health: {
      dor_pct: 33,
      ready_count: 1,
      ready_points: 5,
      capacity_points: 20,
      unestimated: 1,
      ac_met: 4,
      ac_total: 6,
      story_count: 3,
    },
    scoring: { model: 'wsjf' },
  };
}

/**
 * Serve the grooming read as two rank pages (#2344): page one (offset 0) is capped at
 * 3 stories with `truncated: true`; `?offset=3` returns the story ranked past the cap.
 * Registered last so it wins over the setup's single-page route, and matched by URL
 * predicate because the glob form does not match a query string.
 */
async function routePagedBacklog(page: import('@playwright/test').Page) {
  const offsets: number[] = [];
  await page.route(/\/api\/v1\/projects\/[^/]+\/product-backlog\/(\?.*)?$/, (route) => {
    const offset = Number(new URL(route.request().url()).searchParams.get('offset') ?? '0');
    offsets.push(offset);
    const base = groomingPayload();
    const health = { ...base.health, story_count: 4 };
    const body =
      offset === 0
        ? { ...base, health, truncated: true, limit: 3, offset: 0 }
        : {
            ...base,
            health,
            epics: base.epics.map((g) => ({ ...g, stories: [] })),
            ungrouped: [
              apiStory({
                id: 'S501',
                name: 'Ranked past the cap',
                short_id: 'ST-501',
                type: 'story',
                dor: 'idea',
              }),
            ],
            truncated: false,
            limit: 3,
            offset,
          };
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(body),
    });
  });
  return offsets;
}

async function setup(
  page: import('@playwright/test').Page,
  { empty = false }: { empty?: boolean } = {},
) {
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, { projects: FIXTURE_PROJECTS, projectId: FIXTURE_PROJECT_ID });

  // Track quick-add create calls so the test can assert the POST body.
  const created: Array<Record<string, unknown>> = [];

  // Registered after setupApiMocks so these win (Playwright matches last-registered first).
  await page.route('**/api/v1/projects/*/product-backlog/', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(groomingPayload(empty)),
    }),
  );
  await page.route('**/api/v1/tasks/', (route) => {
    if (route.request().method() === 'POST') {
      created.push(route.request().postDataJSON());
      return route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify(apiStory({ id: 'NEW', name: 'created' })),
      });
    }
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ count: 0, next: null, previous: null, results: [] }),
    });
  });

  return { created };
}

test.describe('Product backlog grooming (#494/#921/#922)', () => {
  test('load-more past the story cap reaches a story ranked beyond page one (#2344)', async ({
    page,
  }) => {
    await setup(page);
    const offsets = await routePagedBacklog(page);
    await page.goto(`${BASE_URL}/product-backlog`);
    const notice = page.getByRole('complementary', { name: 'Backlog truncated' });
    await expect(notice).toContainText('Showing the top 3 of 4 stories by rank', {
      timeout: 10_000,
    });
    await expect(page.getByRole('button', { name: 'Open story Ranked past the cap' })).toHaveCount(
      0,
    );
    await notice.getByRole('button', { name: 'Load next 1' }).click();
    await expect(
      page.getByRole('button', { name: 'Open story Ranked past the cap' }),
    ).toBeVisible();
    // The whole backlog is loaded now, so the notice (and its control) goes away.
    await expect(notice).toHaveCount(0);
    expect(offsets).toContain(3);
  });

  test('a drag on a truncated backlog loads the rest first and saves the complete order (#2344)', async ({
    page,
  }) => {
    await setup(page);
    const offsets = await routePagedBacklog(page);
    const reorders: Array<{ stories: Array<{ id: string }> }> = [];
    await page.route('**/api/v1/projects/*/product-backlog/reorder/', async (route) => {
      reorders.push(route.request().postDataJSON() as { stories: Array<{ id: string }> });
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ updated: 2 }),
      });
    });
    await page.goto(`${BASE_URL}/product-backlog`);
    await expect(page.getByRole('complementary', { name: 'Backlog truncated' })).toBeVisible({
      timeout: 10_000,
    });

    // Keyboard drag (dnd-kit KeyboardSensor): lift Failover handling, move it below Signal
    // smoothing, drop. Only page one is loaded when the drag starts.
    const handle = page.getByRole('button', { name: 'Reorder Failover handling' });
    await handle.focus();
    await page.keyboard.press('Space');
    // Lifting the row starts loading the pages past the cap while it is in flight.
    await expect.poll(() => offsets).toContain(3);
    await expect(
      page.getByRole('button', { name: 'Open story Ranked past the cap' }),
    ).toBeVisible();
    await page.keyboard.press('ArrowDown');
    await expect(
      page.getByText(/Draggable item S1 was moved over droppable area S2/),
    ).toBeAttached();
    await page.keyboard.press('Space');

    await expect.poll(() => reorders.length).toBe(1);
    // Every story is in the payload, including the one ranked past the cap.
    expect(reorders[0].stories.map((e) => e.id)).toEqual(['S2', 'S1', 'S3', 'S501']);
    await expect(page.getByText('Backlog changed — reloaded. Try your move again.')).toHaveCount(0);
  });

  test('shows no truncation notice for an uncapped backlog (#2344)', async ({ page }) => {
    await setup(page);
    await page.goto(`${BASE_URL}/product-backlog`);
    await expect(page.getByRole('heading', { name: 'Product backlog' })).toBeVisible({
      timeout: 10_000,
    });
    await expect(page.getByTestId('backlog-truncated-notice')).toHaveCount(0);
  });

  // #2411: the release forecast (the `get_release_forecast` MCP answer) on the
  // Product Owner's own surface. setupApiMocks serves the warming-up shape by default;
  // the golden path overrides it with a ready Monte Carlo answer.
  test('shows the backlog release forecast range on the grooming view (#2411)', async ({
    page,
  }) => {
    await setup(page);
    await page.route(`**/api/v1/projects/${FIXTURE_PROJECT_ID}/sprint-forecast/`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          status: 'ready',
          remaining_points: 42,
          remaining_count: null,
          sample_count: 4,
          p50_sprints: 3,
          p80_sprints: 4,
          p50_date: '2026-12-01',
          p80_date: '2026-12-15',
          p95_date: '2026-12-29',
          basis: 'monte_carlo',
          forecast_basis: 'velocity',
          velocity_suppressed: false,
          horizon_saturated: false,
        }),
      }),
    );
    await page.goto(`${BASE_URL}/product-backlog`);
    await expect(page.getByRole('heading', { name: 'Product backlog' })).toBeVisible({
      timeout: 10_000,
    });
    const forecast = page.getByRole('region', { name: 'Backlog forecast' });
    await expect(forecast.getByTestId('forecast-ready')).toContainText('42');
    await expect(forecast.getByTestId('forecast-ready')).toContainText('P80');
  });

  test('shows the warming-up state, not a date, before two sprints close (#2411)', async ({
    page,
  }) => {
    await setup(page);
    await page.goto(`${BASE_URL}/product-backlog`);
    const forecast = page.getByRole('region', { name: 'Backlog forecast' });
    await expect(forecast.getByTestId('forecast-warming-up')).toBeVisible({ timeout: 10_000 });
    await expect(forecast.getByTestId('forecast-ready')).toHaveCount(0);
  });

  test('shows the backlog forecast beneath the health strip on a phone, within the viewport (#2411)', async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await setup(page);
    await page.route(`**/api/v1/projects/${FIXTURE_PROJECT_ID}/sprint-forecast/`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          status: 'ready',
          remaining_points: 42,
          remaining_count: null,
          sample_count: 4,
          p50_sprints: 3,
          p80_sprints: 4,
          p50_date: '2026-12-01',
          p80_date: '2026-12-15',
          p95_date: '2026-12-29',
          basis: 'monte_carlo',
          forecast_basis: 'velocity',
          velocity_suppressed: false,
          horizon_saturated: false,
        }),
      }),
    );
    await page.goto(`${BASE_URL}/product-backlog`);
    await expect(page.getByRole('heading', { name: 'Product backlog' })).toBeVisible({
      timeout: 10_000,
    });
    const forecast = page.getByRole('region', { name: 'Backlog forecast' });
    await expect(forecast.getByTestId('forecast-ready')).toContainText('42');
    await expect(forecast.getByTestId('forecast-ready')).toContainText('P80');
    const box = await forecast.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(390);
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
    // The story cards nest a DoR toggle button inside a role=button card (a
    // pre-existing nested-interactive finding in MobileGroomingCard, outside this
    // change), so that one rule is disabled here; the forecast strip is still scanned.
    // SUPPRESSED-UNTIL(#5152)
    await expectNoA11yViolations(page, testInfo, { disableRules: ['nested-interactive'] });
  });

  test('omits the forecast strip on an empty backlog (#2411)', async ({ page }) => {
    await setup(page, { empty: true });
    await page.goto(`${BASE_URL}/product-backlog`);
    await expect(page.getByRole('heading', { name: 'No stories yet' })).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId('backlog-forecast-strip')).toHaveCount(0);
  });

  test('renders epics, stories, and the active-model score column', async ({ page }) => {
    await setup(page);
    await page.goto(`${BASE_URL}/product-backlog`);

    await expect(page.getByRole('heading', { name: 'Product backlog' })).toBeVisible({
      timeout: 10_000,
    });
    // Epic group + its stories. Story rows are scoped to the "Open story …" row
    // button rather than a bare getByText: #2734's NotInSprintStrip (ADR-0800)
    // lists the same unscheduled titles again in its own summary row, so a plain
    // text match resolves to two elements (strict-mode violation) once that strip
    // has anything to show.
    await expect(page.getByText('Telemetry')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Open story Failover handling' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Open story Signal smoothing' })).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Open story Loose investigation' }),
    ).toBeVisible();

    // #922 score column: the model name appears (header badge + column header) and rows
    // show the computed score. "WSJF" renders in both the badge and the column header, so
    // assert it appears at least once rather than tripping strict mode.
    await expect(page.getByText('WSJF').first()).toBeVisible();
    await expect(page.getByText('3.5', { exact: true })).toBeVisible();
    await expect(page.getByText('1.2', { exact: true })).toBeVisible();

    // Auto-rank is enabled when a model is set.
    await expect(page.getByRole('button', { name: 'Auto-rank' })).toBeEnabled();
  });

  test('quick-add commits a title-only story on Enter and clears the input', async ({ page }) => {
    const { created } = await setup(page);
    await page.goto(`${BASE_URL}/product-backlog`);

    const input = page.getByRole('textbox', { name: 'Add a story' });
    await expect(input).toBeVisible({ timeout: 10_000 });
    await input.fill('Investigate flaky uplink');
    await input.press('Enter');

    await expect(input).toHaveValue('');
    await expect.poll(() => created.length).toBeGreaterThan(0);
    expect(created[0]).toMatchObject({
      name: 'Investigate flaky uplink',
      status: 'BACKLOG',
      type: 'story',
      project: FIXTURE_PROJECT_ID,
    });
  });

  test('a new bug opens on its story points (#2917)', async ({ page }) => {
    await setup(page);
    const created: Array<Record<string, unknown>> = [];
    // Stateful pair: the refetch after create must return the new row for its drawer.
    await page.route('**/api/v1/projects/*/product-backlog/', async (route) => {
      const payload = groomingPayload();
      if (created.length > 0) {
        payload.ungrouped.push(apiStory({ id: 'NEW', name: 'Login loops', type: 'bug' }));
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(payload),
      });
    });
    await page.route('**/api/v1/tasks/', async (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      created.push(route.request().postDataJSON() as Record<string, unknown>);
      await route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify(apiStory({ id: 'NEW', name: 'Login loops', type: 'bug' })),
      });
    });
    await page.goto(`${BASE_URL}/product-backlog`);

    await page
      .getByRole('radiogroup', { name: 'Work item type' })
      .getByText('Bug', { exact: true })
      .click();
    const input = page.getByRole('textbox', { name: 'Add a bug' });
    await input.fill('Login loops');
    await input.press('Enter');

    const drawer = page.getByRole('dialog', { name: 'Login loops' });
    await expect(drawer.getByRole('combobox', { name: 'Story points' })).toBeFocused();
    expect(created[0]).toMatchObject({ name: 'Login loops', type: 'bug', status: 'BACKLOG' });
  });

  test('pasting a list adds one item per line and shows a receipt (#2917)', async ({ page }) => {
    await setup(page);
    let body: { origin?: string; operations: Array<{ data: Record<string, unknown> }> } | undefined;
    await page.route('**/api/v1/projects/*/tasks/bulk/', async (route) => {
      body = route.request().postDataJSON() as NonNullable<typeof body>;
      await route.fulfill({
        status: 207,
        contentType: 'application/json',
        body: JSON.stringify({
          applied: body.operations.map((_, index) => ({
            index,
            id: `00000000-0000-4000-8000-00000000000${index}`,
            op: 'create',
            outcome: 'created',
          })),
          rejected: [],
          skipped: [],
          dependencies: { applied: [], rejected: [] },
          operation_id: null,
          can_undo: false,
        }),
      });
    });
    await page.goto(`${BASE_URL}/product-backlog`);

    const input = page.getByRole('textbox', { name: 'Add a story' });
    await expect(input).toBeVisible({ timeout: 10_000 });
    await input.evaluate((el) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData('text/plain', 'Export report\nImport report\n');
      el.dispatchEvent(
        new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }),
      );
    });

    await expect(page.getByTestId('paste-receipt-strip')).toContainText('2 rows pasted.');
    expect(body?.origin).toBe('paste');
    expect(body?.operations.map((o) => o.data.name)).toEqual(['Export report', 'Import report']);
  });

  test('shows sprint-commitment chips + legend, and the dynamic subtitle counts (1223)', async ({
    page,
  }) => {
    await setup(page);
    await page.goto(`${BASE_URL}/product-backlog`);

    await expect(page.getByRole('heading', { name: 'Product backlog' })).toBeVisible({
      timeout: 10_000,
    });
    // Dynamic subtitle reflects the composition: S1 committed, S2 + S3 candidates.
    await expect(page.getByText(/1 pulled into sprint · 2 proposed/)).toBeVisible();
    // Legend explains the two chips.
    await expect(page.getByText('= committed to a sprint')).toBeVisible();
    await expect(page.getByText('= candidate')).toBeVisible();
    // The committed story carries the "Pulled" chip; candidates carry "Proposed".
    await expect(page.getByText('Pulled').first()).toBeVisible();
    await expect(page.getByText('Proposed').first()).toBeVisible();
    // The assigned story renders its owner avatar (decorative circle; name on the wrapper).
    await expect(page.getByLabel('Assigned to Lena Bauer')).toBeVisible();
  });

  test('the By epic / Ranked toggle switches to a flat list with epic breadcrumbs (1223)', async ({
    page,
  }) => {
    await setup(page);
    await page.goto(`${BASE_URL}/product-backlog`);

    // Default view is "By epic": the group header carries the uppercase "Epic" label.
    await expect(page.getByText('Epic', { exact: true })).toBeVisible({ timeout: 10_000 });

    // The radio is sr-only inside its label (web-rule 175 pattern); a user clicks the
    // visible label text, which natively toggles the wrapped input.
    await page.getByText('Ranked', { exact: true }).click();

    // Ranked view is a flat list — the epic group header is gone, the stories remain, and
    // each row carries its parent-epic name as a breadcrumb.
    await expect(page.getByText('Epic', { exact: true })).toHaveCount(0);
    await expect(page.getByText('Failover handling')).toBeVisible();
    await expect(page.getByText('Telemetry').first()).toBeVisible();
  });

  test('the header CTAs focus the quick-add and route to sprint planning (1223)', async ({
    page,
  }) => {
    await setup(page);
    await page.goto(`${BASE_URL}/product-backlog`);

    const input = page.getByRole('textbox', { name: 'Add a story' });
    await expect(input).toBeVisible({ timeout: 10_000 });

    await page.getByRole('button', { name: '+ Add story' }).click();
    await expect(input).toBeFocused();

    await page.getByRole('button', { name: /Plan sprint/i }).click();
    await page.waitForURL(/\/sprints$/);
  });

  test('renders the unified reparent surface: epic + No-epic drop targets and the announcer (#1345)', async ({
    page,
  }) => {
    await setup(page);
    await page.goto(`${BASE_URL}/product-backlog`);

    await expect(page.getByRole('heading', { name: 'Product backlog' })).toBeVisible({
      timeout: 10_000,
    });

    // ADR-0183 D1: each epic group + the ungrouped bucket register as reparent drop targets
    // (one DndContext spans the whole view), so a story can be dragged across regions.
    await expect(page.locator('[data-droppable="epic:EP1"]')).toBeVisible();
    await expect(page.locator('[data-droppable="epic:__ungrouped__"]')).toBeVisible();

    // The ungrouped bucket now carries a visible "No epic" label — the drop-to-ungroup target.
    await expect(page.getByText('No epic', { exact: true })).toBeVisible();

    // ADR-0183 D5: the polite live region is mounted for the drop announcements (sr-only,
    // so assert it is attached rather than visible). Scope to the backlog announcer by
    // test id — the app shell now also mounts a global sync-status live region.
    await expect(page.getByTestId('backlog-drop-announcer')).toBeAttached();
  });

  test('renders the empty state with the quick-add affordance', async ({ page }) => {
    await setup(page, { empty: true });
    await page.goto(`${BASE_URL}/product-backlog`);

    await expect(page.getByRole('heading', { name: /No stories yet/i })).toBeVisible({
      timeout: 10_000,
    });
    await expect(page.getByRole('textbox', { name: 'Add a story' })).toBeVisible();
    // No model → no score column header, and auto-rank disabled.
    await expect(page.getByRole('button', { name: 'Auto-rank' })).toBeDisabled();
  });

  test('the planning rail + per-row commit toggle commits a story to the planned sprint (1291)', async ({
    page,
  }) => {
    await setup(page);
    const json = (body: unknown) => ({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(body),
    });
    // Grant the Product-Owner facet so the commit toggle is enabled (canManageBacklog).
    await page.route(`**/api/v1/projects/${FIXTURE_PROJECT_ID}/`, async (route) => {
      if (route.request().method() !== 'GET') return route.fallback();
      return route.fulfill(
        json({
          ...FIXTURE_PROJECTS[0],
          my_facets: { is_product_owner: true, is_scrum_master: false },
        }),
      );
    });
    const planned = {
      id: 'sp-plan',
      short_id: 'P1',
      short_id_display: 'SP-P1',
      qualified_id: 'SP-P1',
      name: 'Sprint P1',
      goal: '',
      state: 'PLANNED',
      start_date: '2026-06-29',
      finish_date: '2026-07-13',
      capacity_points: 24,
      committed_points: null,
      committed_task_count: null,
      wip_limit: null,
      target_milestone: null,
      target_milestone_detail: null,
      server_version: 1,
    };
    // Registered after setup() so they win (Playwright matches last-registered first).
    await page.route(`**/api/v1/projects/${FIXTURE_PROJECT_ID}/sprints/**`, (route) =>
      route.fulfill(json({ count: 1, next: null, previous: null, results: [planned] })),
    );
    await page.route(/\/api\/v1\/sprints\/.*\/capacity\//, (route) =>
      route.fulfill(
        json({
          members: [],
          totals: {
            committed_hours: 0,
            available_hours: 24,
            ratio: 0,
            buffer_hours: 24,
            label: 'on_track',
            pto_days: 0,
          },
          working_days: 10,
          hours_per_day: 8,
        }),
      ),
    );
    // S2 "Signal smoothing" is proposed (no sprint) → shows "+ Add"; S1 is pulled
    // into a different sprint (SP1) so it stays a read-only chip.
    let committedSprint: string | null | undefined;
    await page.route(/\/api\/v1\/tasks\/S2\//, (route) => {
      if (route.request().method() === 'PATCH') {
        committedSprint = (route.request().postDataJSON() as { sprint?: string | null }).sprint;
      }
      return route.fulfill(json(apiStory({ id: 'S2', name: 'Signal smoothing' })));
    });

    await page.goto(`${BASE_URL}/product-backlog`);
    await expect(page.getByRole('heading', { name: 'Product backlog' })).toBeVisible({
      timeout: 10_000,
    });

    // The planning rail renders (desktop viewport ≥ lg).
    await expect(
      page.getByRole('complementary', { name: /sprint planning summary/i }),
    ).toBeVisible();
    await expect(page.getByText('SP-P1').first()).toBeVisible();

    // The per-row Sprint cell is now a commit toggle; clicking it commits the story.
    const addBtn = page.getByRole('button', { name: /Add Signal smoothing to SP-P1/i });
    await expect(addBtn).toBeVisible();
    // S2 is still being refined, so the commit asks first (#2699). Canceling writes nothing.
    await addBtn.press('Enter');
    const check = page.getByRole('alertdialog', { name: /marked Ready/ });
    await check.getByRole('button', { name: 'Cancel' }).click();
    await expect(check).toBeHidden();
    await addBtn.click();
    await check.getByRole('button', { name: 'Add anyway' }).press('Enter');
    await expect.poll(() => committedSprint).toBe('sp-plan');
  });

  test('a failed commit toasts with Retry and the retry commits the story (1300)', async ({
    page,
  }) => {
    await setup(page);
    const json = (body: unknown) => ({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(body),
    });
    // Grant the Product-Owner facet so the commit toggle is enabled (canManageBacklog).
    await page.route(`**/api/v1/projects/${FIXTURE_PROJECT_ID}/`, async (route) => {
      if (route.request().method() !== 'GET') return route.fallback();
      return route.fulfill(
        json({
          ...FIXTURE_PROJECTS[0],
          my_facets: { is_product_owner: true, is_scrum_master: false },
        }),
      );
    });
    const planned = {
      id: 'sp-plan',
      short_id: 'P1',
      short_id_display: 'SP-P1',
      qualified_id: 'SP-P1',
      name: 'Sprint P1',
      goal: '',
      state: 'PLANNED',
      start_date: '2026-06-29',
      finish_date: '2026-07-13',
      capacity_points: 24,
      committed_points: null,
      committed_task_count: null,
      wip_limit: null,
      target_milestone: null,
      target_milestone_detail: null,
      server_version: 1,
    };
    // Registered after setup() so they win (Playwright matches last-registered first).
    await page.route(`**/api/v1/projects/${FIXTURE_PROJECT_ID}/sprints/**`, (route) =>
      route.fulfill(json({ count: 1, next: null, previous: null, results: [planned] })),
    );
    await page.route(/\/api\/v1\/sprints\/.*\/capacity\//, (route) =>
      route.fulfill(
        json({
          members: [],
          totals: {
            committed_hours: 0,
            available_hours: 24,
            ratio: 0,
            buffer_hours: 24,
            label: 'on_track',
            pto_days: 0,
          },
          working_days: 10,
          hours_per_day: 8,
        }),
      ),
    );
    // S2 "Signal smoothing" is proposed (no sprint) → shows "+ Add"; S1 is pulled
    // into a different sprint (SP1) so it stays a read-only chip.
    let committedSprint: string | null | undefined;
    let failNext = true;
    await page.route(/\/api\/v1\/tasks\/S2\//, (route) => {
      if (route.request().method() === 'PATCH' && failNext) {
        failNext = false;
        return route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ detail: 'boom' }),
        });
      }
      if (route.request().method() === 'PATCH') {
        committedSprint = (route.request().postDataJSON() as { sprint?: string | null }).sprint;
      }
      return route.fulfill(json(apiStory({ id: 'S2', name: 'Signal smoothing' })));
    });

    await page.goto(`${BASE_URL}/product-backlog`);
    await expect(page.getByRole('heading', { name: 'Product backlog' })).toBeVisible({
      timeout: 10_000,
    });

    // The planning rail renders (desktop viewport ≥ lg).
    await expect(
      page.getByRole('complementary', { name: /sprint planning summary/i }),
    ).toBeVisible();
    await expect(page.getByText('SP-P1').first()).toBeVisible();

    // The per-row Sprint cell is now a commit toggle; clicking it commits the story.
    const addBtn = page.getByRole('button', { name: /Add Signal smoothing to SP-P1/i });
    await expect(addBtn).toBeVisible();
    await addBtn.click();
    await page.getByRole('button', { name: 'Add anyway' }).click();
    // The failure is announced with a Retry action, not swallowed by the rollback.
    await expect(page.getByText("Couldn't add the story.")).toBeVisible();
    expect(committedSprint).toBeUndefined();
    await page.getByTestId('toast-pill').getByRole('button', { name: 'Retry' }).click();
    await expect.poll(() => committedSprint).toBe('sp-plan');
  });
});

test.describe('Product backlog CSV export (#1102)', () => {
  const EXPORT_ROUTE = '**/api/v1/projects/*/product-backlog/export/';

  test('downloads the server CSV from the header button', async ({ page }) => {
    await setup(page);
    await page.route(EXPORT_ROUTE, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'text/csv; charset=utf-8',
        body: 'Rank,ID,Story,Score,Points,Definition of ready\r\n',
      }),
    );
    await page.goto(`${BASE_URL}/product-backlog`);

    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Export backlog CSV' }).click();

    expect((await download).suggestedFilename()).toMatch(/^backlog-.*\.csv$/);
  });

  test('says so when the export fails', async ({ page }) => {
    await setup(page);
    await page.route(EXPORT_ROUTE, (route) => route.fulfill({ status: 500, body: '' }));
    await page.goto(`${BASE_URL}/product-backlog`);

    await page.getByRole('button', { name: 'Export backlog CSV' }).click();

    await expect(page.getByText("Couldn't export the backlog — try again.")).toBeVisible();
  });

  test('is disabled on an empty backlog', async ({ page }) => {
    await setup(page, { empty: true });
    await page.goto(`${BASE_URL}/product-backlog`);

    await expect(page.getByRole('button', { name: 'Export backlog CSV' })).toBeDisabled();
  });
});
