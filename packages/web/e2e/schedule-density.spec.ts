/**
 * Shell v2 density rules (ADR-1485): a crowded or zoomed-out chart draws fewer links
 * and labels, and the legend says so. Which marks the canvas paints is asserted in the
 * engine's vitest suite; this covers what the reader is told and the way out.
 */
import { test, expect, type Page } from './fixtures/coverage';
import { setupAuth, setupApiMocks, setupCatchAll } from './fixtures';

const PROJECT_ID = 'e2e-v2-00000000-0000-0000-0000-000000005134';

const row = (i: number, critical = false) => ({
  id: `t${i}`,
  wbs_path: String(i),
  name: `Task ${i}`,
  early_start: '2026-04-05',
  early_finish: '2026-04-16',
  planned_start: '2026-04-05',
  duration: 10,
  percent_complete: 0,
  is_critical: critical,
  is_milestone: false,
  is_summary: false,
  parent_id: null,
  status: 'NOT_STARTED',
  total_float: critical ? 0 : 30,
  predecessor_count: 0,
  is_blocked: false,
  linked_risks_count: 0,
  linked_risks_max_severity: null,
});

/** One link between two critical tasks, then a chain of four that are not critical. */
const DEPENDENCIES = [1, 2, 3, 4, 5].map((i) => ({
  id: `d${i}`,
  predecessor: `t${i}`,
  successor: `t${i + 1}`,
  dep_type: 'FS',
  lag: 0,
}));

const entry = (page: Page) =>
  page.getByTestId('schedule-legend-v2').locator('[data-legend="density"]');

const outlineRow = (page: Page, name: string) =>
  page
    .getByTestId('row-task-name')
    .filter({ hasText: new RegExp(`^${name}$`) })
    .first();

/** Twenty phases of 60; only Phase 15, far from the top, holds critical work. */
const LARGE_PLAN = Array.from({ length: 20 }, (_, p) => [
  { ...row(p + 1), id: `p${p + 1}`, name: `Phase ${p + 1}`, is_summary: true },
  ...Array.from({ length: 60 }, (_, c) => ({
    ...row(c + 1, p === 14 && c === 0),
    id: `p${p + 1}-t${c + 1}`,
    wbs_path: `${p + 1}.${c + 1}`,
    name: `Work ${p + 1}.${c + 1}`,
    parent_id: `p${p + 1}`,
  })),
]).flat();

async function open(page: Page, rows: number, zoom: 'Day' | 'Week') {
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, {
    projects: [
      {
        id: PROJECT_ID,
        name: 'Atlas Platform Launch',
        description: '',
        start_date: '2026-04-01',
        calendar: 'default',
      },
    ],
    projectId: PROJECT_ID,
    tasks: Array.from({ length: rows }, (_, i) => row(i + 1, i < 2)),
    dependencies: DEPENDENCIES,
  });
  await page.goto(`/projects/${PROJECT_ID}/schedule`);
  await expect(outlineRow(page, 'Task 1')).toBeVisible();
  // Day is the closest zoom, so zooming in until the button stops reaches it.
  const zoomIn = page.getByRole('button', { name: 'Zoom in' });
  for (let i = 0; i < 12 && (await zoomIn.isEnabled()); i++) await zoomIn.click();
  if (zoom === 'Week') {
    const zoomOut = page.getByRole('button', { name: 'Zoom out' });
    for (let i = 0; i < 2; i++) await zoomOut.click();
  }
}

/** A row by id: a phase's name cell also holds its rollup. */
const listed = (page: Page, id: string) => page.locator(`[data-row-id="${id}"]`);

async function openLargePlan(page: Page) {
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, {
    projects: [
      {
        id: PROJECT_ID,
        name: 'Atlas Platform Launch',
        description: '',
        start_date: '2026-04-01',
        calendar: 'default',
      },
    ],
    projectId: PROJECT_ID,
    tasks: LARGE_PLAN,
    dependencies: [],
  });
  // The shared mock answers every page with the whole list, which would load this plan
  // once per page. Page it the way the server does.
  await page.route(/\/api\/v1\/tasks\/\?/, (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const params = new URL(route.request().url()).searchParams;
    const size = Number(params.get('page_size') ?? 50);
    const at = (Number(params.get('page') ?? 1) - 1) * size;
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        count: LARGE_PLAN.length,
        next: null,
        previous: null,
        results: LARGE_PLAN.slice(at, at + size),
      }),
    });
  });
  await page.goto(`/projects/${PROJECT_ID}/schedule`);
  await expect(listed(page, 'p1')).toBeVisible();
}

const chooseShowAll = async (page: Page) => {
  await page.getByRole('button', { name: /^More schedule actions/ }).click();
  await page.getByRole('menuitemcheckbox', { name: 'All links and labels' }).click();
  await page.keyboard.press('Escape');
};

test.describe('Schedule density rules (#5134)', () => {
  test.use({ viewport: { width: 1600, height: 900 } });

  test('the legend counts the links left out, and the menu draws them for good', async ({
    page,
  }) => {
    await open(page, 8, 'Week');
    await expect(entry(page)).toHaveText('4 links not drawn');

    await entry(page).getByRole('button').focus();
    await expect(page.getByRole('tooltip')).toContainText('All links and labels');

    await chooseShowAll(page);
    await expect(entry(page)).toHaveCount(0);
    await page.reload();
    await expect(outlineRow(page, 'Task 1')).toBeVisible();
    await expect(page.getByTestId('schedule-legend-v2')).toBeVisible();
    await expect(entry(page)).toHaveCount(0);
  });

  test('selecting a task brings its links back: the count drops by the chain', async ({ page }) => {
    await open(page, 8, 'Week');
    await expect(entry(page)).toHaveText('4 links not drawn');
    // t4's chain is t2 > t3 > t4 > t5; only t5 > t6 stays out.
    const bar = page.getByRole('option', { name: /Task 4/ });
    await bar.focus();
    await bar.press('Space');
    await expect(bar).toHaveAttribute('aria-selected', 'true');
    await expect(entry(page)).toHaveText('1 link not drawn');
  });

  test('selecting a row in the outline counts too, and only the start is announced', async ({
    page,
  }) => {
    await open(page, 8, 'Week');
    const status = page.getByTestId('schedule-density-status');
    const words = 'The chart now draws only critical links and the links of the selected task.';
    await expect(status).toHaveText(words);
    await outlineRow(page, 'Task 4').click();
    await expect(entry(page)).toHaveText('1 link not drawn');
    await expect(status).toHaveText(words);
  });

  test('the legend still says it when it has moved into the timeline header', async ({ page }) => {
    await open(page, 8, 'Week');
    await page.setViewportSize({ width: 860, height: 900 });
    await expect(page.getByTestId('schedule-legend-v2')).toHaveAttribute(
      'data-placement',
      'timeline-header',
    );
    await expect(entry(page)).toHaveText('4 links not drawn');
  });

  test('a small chart at Day zoom draws everything and the legend says nothing', async ({
    page,
  }) => {
    await open(page, 8, 'Day');
    await expect(page.getByTestId('schedule-legend-v2')).toBeVisible();
    await expect(entry(page)).toHaveCount(0);
  });

  test('above 400 rows the legend also says the bar labels are off', async ({ page }) => {
    await open(page, 401, 'Day');
    await expect(entry(page)).toHaveText('4 links not drawn · Bar labels off');
  });

  test('a plan of more than 1,000 tasks opens folded around its critical path', async ({
    page,
  }) => {
    await openLargePlan(page);
    await expect(listed(page, 'p15-t1')).toBeVisible();
    // Phase 1 contains today's dates as much as any other; on a small plan it would open.
    await expect(listed(page, 'p1')).toBeVisible();
    await expect(listed(page, 'p1-t1')).toHaveCount(0);
  });

  test('a link longer than two screens is a stub at each end that goes to the other', async ({
    page,
  }) => {
    await setupAuth(page);
    await setupCatchAll(page);
    await setupApiMocks(page, {
      projects: [
        {
          id: PROJECT_ID,
          name: 'Atlas Platform Launch',
          description: '',
          start_date: '2026-04-01',
          calendar: 'default',
        },
      ],
      projectId: PROJECT_ID,
      tasks: [
        row(1, true),
        {
          ...row(2, true),
          early_start: '2027-03-01',
          early_finish: '2027-03-10',
          planned_start: '2027-03-01',
        },
      ],
      dependencies: DEPENDENCIES.slice(0, 1),
    });
    await page.goto(`/projects/${PROJECT_ID}/schedule`);
    await expect(outlineRow(page, 'Task 1')).toBeVisible();
    const zoomIn = page.getByRole('button', { name: 'Zoom in' });
    for (let i = 0; i < 12 && (await zoomIn.isEnabled()); i++) await zoomIn.click();

    const there = page.getByRole('button', { name: '2 Task 2, Mar 1: follows Task 1. Go there' });
    const back = page.getByRole('button', {
      name: '1 Task 1, Apr 16: leads to Task 2. Go there',
    });
    await there.focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('[data-row-id="t2"]')).toBeFocused();
    await expect(back).toBeInViewport();
    await back.click();
    await expect(page.locator('[data-row-id="t1"]')).toBeFocused();
    await expect(there).toBeInViewport();
  });

  test('scrolled into a long plan, the breadcrumb names the phase and the map jumps', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1600, height: 560 });
    await openLargePlan(page);
    const strip = page.getByTestId('schedule-breadcrumb');
    await expect(strip).toContainText('0 rows above');
    const map = page.getByTestId('schedule-row-minimap');
    const box = await map.boundingBox();
    if (!box) throw new Error('the row map has no box');
    await map.click({ position: { x: 8, y: box.height * 0.7 } });
    await expect(strip.getByRole('button')).toHaveText(['15 Phase 15']);
    await strip.getByRole('button').click();
    await expect(page.locator('[data-row-id="p15"]')).toBeFocused();
  });
});

test.describe('Schedule legend on a touch screen (#5134)', () => {
  test.use({ viewport: { width: 1600, height: 900 }, hasTouch: true, isMobile: true });

  test('the entry that explains the missing links is 44px tall', async ({ page }) => {
    await open(page, 8, 'Week');
    const box = await entry(page).getByRole('button').boundingBox();
    expect(box?.height).toBeGreaterThanOrEqual(44);
  });

  test('each of several link stubs at one bar is a 44px target', async ({ page }) => {
    const far = {
      early_start: '2027-03-01',
      early_finish: '2027-03-10',
      planned_start: '2027-03-01',
    };
    await setupAuth(page);
    await setupCatchAll(page);
    await setupApiMocks(page, {
      projects: [
        {
          id: PROJECT_ID,
          name: 'Atlas Platform Launch',
          description: '',
          start_date: '2026-04-01',
          calendar: 'default',
        },
      ],
      projectId: PROJECT_ID,
      tasks: [row(1, true), { ...row(2, true), ...far }, { ...row(3, true), ...far }],
      dependencies: [2, 3].map((n) => ({ ...DEPENDENCIES[0], id: `d${n}`, successor: `t${n}` })),
    });
    await page.goto(`/projects/${PROJECT_ID}/schedule`);
    await expect(outlineRow(page, 'Task 1')).toBeVisible();
    const zoomIn = page.getByRole('button', { name: 'Zoom in' });
    for (let i = 0; i < 12 && (await zoomIn.isEnabled()); i++) await zoomIn.click();

    const stubs = page.getByRole('button', { name: /follows Task 1\. Go there$/ });
    await expect(stubs).toHaveCount(2);
    for (const stub of await stubs.all()) {
      const box = (await stub.boundingBox())!;
      expect(box.width).toBeGreaterThanOrEqual(44);
      expect(box.height).toBeGreaterThanOrEqual(44);
    }
  });
});
