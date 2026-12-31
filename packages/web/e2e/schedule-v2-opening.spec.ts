/**
 * Shell v2 Schedule opening state (#5106), behind `shell_v2`: the 40% grid (#4503), today's
 * phase open and the others folded, children capped at ten with "N more", the per-row
 * "no committed start" chips rolled up into one footer count with a filter.
 */
import { test, expect, type Page } from './fixtures/coverage';
import { setupAuth, setupApiMocks, setupCatchAll } from './fixtures';
import { setupTaskStore } from './fixtures/task-store';

const PROJECT_ID = 'e2e-v2-00000000-0000-0000-0000-000000005106';
const BASE_URL = `/projects/${PROJECT_ID}/schedule`;

const iso = (offsetDays: number) =>
  new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);

const base = {
  duration: 5,
  percent_complete: 0,
  is_critical: false,
  is_milestone: false,
  total_float: 5,
  predecessor_count: 0,
  is_blocked: false,
  linked_risks_count: 0,
  linked_risks_max_severity: null,
};

// Measured width of the row-task-name element for the level-3 row. See the test.
const MIN_NAME_WIDTH = 120;

const PROJECTS = [
  {
    id: PROJECT_ID,
    name: 'Opening Project',
    description: '',
    start_date: iso(-60),
    calendar: 'default',
  },
];

function rows(children = 13, deep = false) {
  const out: Record<string, unknown>[] = [
    {
      ...base,
      id: 'past',
      wbs_path: '1',
      name: 'Past phase',
      is_summary: true,
      parent_id: null,
      status: 'COMPLETE',
      early_start: iso(-60),
      early_finish: iso(-30),
      planned_start: iso(-60),
    },
    {
      ...base,
      id: 'past1',
      wbs_path: '1.1',
      name: 'Past child',
      is_summary: false,
      parent_id: 'past',
      status: 'COMPLETE',
      early_start: iso(-60),
      early_finish: iso(-30),
      planned_start: iso(-60),
    },
    {
      ...base,
      id: 'now',
      wbs_path: '2',
      name: 'Current phase',
      is_summary: true,
      parent_id: null,
      status: 'IN_PROGRESS',
      early_start: iso(-10),
      early_finish: iso(60),
      planned_start: iso(-10),
    },
    // A defective row inside a FOLDED phase: the footer counts it, so the filter must list it.
    {
      ...base,
      id: 'past2',
      wbs_path: '1.2',
      name: 'Past defect',
      is_summary: false,
      parent_id: 'past',
      status: 'IN_PROGRESS',
      early_start: iso(-40),
      early_finish: iso(-35),
      planned_start: null,
    },
  ];
  for (let i = 1; i <= children; i += 1) {
    out.push({
      ...base,
      // One blocked row, which is the only per-row warning v2 keeps.
      is_blocked: i === 3,
      id: `k${i}`,
      wbs_path: `2.${i}`,
      name: `Work item ${i}`,
      is_summary: false,
      parent_id: 'now',
      // Two in-progress rows with no committed start: the defect the footer counts.
      status: i <= 2 ? 'IN_PROGRESS' : 'NOT_STARTED',
      early_start: iso(-5 + i),
      early_finish: iso(-2 + i),
      planned_start: i <= 2 ? null : iso(-5 + i),
    });
  }
  if (deep) {
    // A level-3 leaf (phase > sub-phase > task) carrying a delivery-mode chip and two
    // assignees: the row that left ~86px for its name at 448px wide (#5368).
    out.push(
      {
        ...base,
        id: 'sub',
        wbs_path: '2.90',
        name: 'Sub phase',
        is_summary: true,
        parent_id: 'now',
        status: 'IN_PROGRESS',
        early_start: iso(-5),
        early_finish: iso(20),
        planned_start: iso(-5),
      },
      {
        ...base,
        id: 'deep1',
        wbs_path: '2.90.1',
        name: 'Deeply nested work item',
        is_summary: false,
        parent_id: 'sub',
        delivery_mode: 'scrum',
        status: 'NOT_STARTED',
        early_start: iso(1),
        early_finish: iso(5),
        planned_start: iso(1),
        assignments: [
          { resource_id: 'res-1', resource_name: 'Ana Rivera', units: '1.00' },
          { resource_id: 'res-2', resource_name: 'Ben Okafor', units: '1.00' },
        ],
      },
    );
  }
  return out;
}

async function open(
  page: Page,
  children = 13,
  opts: { deep?: boolean; demoReadOnly?: boolean; before?: (page: Page) => Promise<unknown> } = {},
) {
  await page.addInitScript(() => {
    localStorage.setItem('trueppm.featureFlags', JSON.stringify({ shell_v2: true }));
  });
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, {
    projects: PROJECTS,
    projectId: PROJECT_ID,
    tasks: rows(children, opts.deep),
    demoReadOnly: opts.demoReadOnly ?? false,
  });
  await setupTaskStore(page, { tasks: rows(children, opts.deep) });
  if (opts.before) await opts.before(page);
  await page.goto(BASE_URL);
}

/** GET /projects/{id}/schedule/feasibility/ in its real shape (#5106). */
function feasibility(loop: boolean) {
  return {
    project_id: PROJECT_ID,
    computable: !loop,
    code: loop ? 'cyclic_dependency' : null,
    cycle: loop
      ? [
          { id: '00000000-0000-4000-8000-0000000000a1', name: 'Work item 4' },
          { id: '00000000-0000-4000-8000-0000000000a2', name: 'Work item 5' },
          { id: '00000000-0000-4000-8000-0000000000a3', name: 'Work item 6' },
        ]
      : [],
    definition: loop
      ? 'These tasks wait on each other in a loop, so none of them can start first and no dates can be computed. Remove or reverse one link in the loop.'
      : null,
    as_of: '2026-11-26T10:00:00Z',
  };
}

test.describe('shell v2 Schedule opening state (#5106)', () => {
  test('a task link opens the folded phase its task sits in (#3896)', async ({ page }) => {
    await open(page);
    const row = page.getByRole('row', { name: /Past child/ });
    await expect(page.getByText('Work item 1', { exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(row).toHaveCount(0);
    await page.goto(`${BASE_URL}?task=past1`);
    await expect(row).toBeInViewport({ timeout: 15_000 });
    // Today's phase stays open beside it.
    await expect(page.getByText('Work item 1', { exact: true })).toBeVisible();
  });

  test('today phase open, past phase folded, children capped at 10 with N more', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await open(page);
    await expect(page.getByText('Work item 1', { exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText('Past child')).toHaveCount(0);
    await expect(page.getByText('Work item 10', { exact: true })).toBeVisible();
    await expect(page.getByText('Work item 11', { exact: true })).toHaveCount(0);
    const more = page.getByRole('button', { name: /Show 3 more under Current phase/ });
    await expect(more).toBeVisible();
    // By keyboard: the row acts on Enter too, and must not take this one (web rule 487).
    await more.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByText('Work item 13', { exact: true })).toBeVisible();
  });

  test('a level-3 name with a chip and two assignees stays readable at 1520px (#5368)', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1520, height: 900 });
    await open(page, 0, { deep: true });
    const name = page.getByTestId('row-task-name').filter({ hasText: 'Deeply nested work item' });
    await expect(name).toBeVisible({ timeout: 15_000 });
    // At this width 40% cannot hold Mode and Float beside a readable name (#4503).
    await expect(page.getByRole('columnheader', { name: 'Delivery mode' })).toHaveCount(0);
    const box = await name.boundingBox();
    // 120 is the readable floor: the name measured 36px with all six columns in a 40% grid.
    expect(box?.width ?? 0).toBeGreaterThanOrEqual(MIN_NAME_WIDTH);
  });

  const COLUMNS = {
    wbs: 'Work breakdown structure',
    item: 'Item',
    mode: 'Delivery mode',
    owner: 'Owner',
    finish: 'Finish date',
    float: 'Total float',
  };
  const { wbs, item, mode, owner, finish, float } = COLUMNS;

  /** The grid's share of the split pane (the divider's parent). */
  async function gridShare(page: Page) {
    const panel = await page.getByTestId('task-list-panel').boundingBox();
    const pane = await page
      .getByRole('separator', { name: 'Resize item list panel' })
      .evaluate((el) => el.parentElement!.getBoundingClientRect().width);
    return (panel?.width ?? 0) / pane;
  }

  for (const { width, columns } of [
    { width: 1024, columns: [wbs, item, owner] },
    { width: 1280, columns: [wbs, item, owner] },
    { width: 1440, columns: [wbs, item, finish, owner] },
    { width: 1920, columns: [wbs, item, mode, finish, owner, float] },
  ]) {
    test(`the grid opens at about 40% with the columns that fit, at ${width}px (#4503)`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 900 });
      await open(page, 0, { deep: true });
      await expect(page.getByTestId('schedule-grid-footer')).toBeVisible({ timeout: 15_000 });
      await expect(page.getByRole('columnheader')).toHaveCount(columns.length);
      for (const name of columns) {
        await expect(page.getByRole('columnheader', { name, exact: true })).toBeVisible();
      }
      // At 1024 a readable name needs a little more than 40%.
      await expect.poll(() => gridShare(page)).toBeGreaterThan(0.395);
      expect(await gridShare(page)).toBeLessThan(0.42);
      const name = page.getByTestId('row-task-name').filter({ hasText: 'Deeply nested work item' });
      expect((await name.boundingBox())?.width ?? 0).toBeGreaterThanOrEqual(MIN_NAME_WIDTH);
    });
  }

  for (const width of [1280, 1920]) {
    test(`the Timeline keeps its fixed list and Mode column at ${width}px (#4503)`, async ({
      page,
    }) => {
      await page.addInitScript(() => localStorage.setItem('schedule.viewMode', 'timeline'));
      await page.setViewportSize({ width, height: 900 });
      await open(page, 0, { deep: true });
      await expect(page.getByTestId('schedule-grid-footer')).toBeVisible({ timeout: 15_000 });
      await expect(page.getByRole('columnheader')).toHaveCount(3);
      for (const name of [wbs, item, mode]) {
        await expect(page.getByRole('columnheader', { name, exact: true })).toBeVisible();
      }
      // The width it had before the Grid took 40% of the pane.
      const panel = page.getByTestId('task-list-panel');
      await expect.poll(async () => Math.round((await panel.boundingBox())?.width ?? 0)).toBe(430);
    });
  }

  test('a dragged divider survives a reload and a window resize (#4503)', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await open(page);
    const panel = page.getByTestId('task-list-panel');
    await expect(page.getByTestId('schedule-grid-footer')).toBeVisible({ timeout: 15_000 });
    const width = async () => Math.round((await panel.boundingBox())?.width ?? 0);
    const opened = await width();
    // The default is derived, never stored: every saved layout, as one string.
    const stored = () =>
      page.evaluate((): string => {
        let out = '';
        for (let i = 0; i < localStorage.length; i += 1) {
          const key = localStorage.key(i) ?? '';
          if (key.startsWith('trueppm.schedule.layout.')) out += localStorage.getItem(key) ?? '';
        }
        return out;
      });
    expect(await stored()).not.toContain('taskWidth');
    const separator = page.getByRole('separator', { name: 'Resize item list panel' });
    await separator.focus();
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowRight');
    await expect.poll(width).toBe(opened + 32);
    expect(await stored()).toContain('taskWidth');
    await page.reload();
    await expect.poll(width, { timeout: 15_000 }).toBe(opened + 32);
    // The Task column is the reader's now; widening the window does not move it.
    await page.setViewportSize({ width: 1520, height: 900 });
    await expect.poll(width).toBe(opened + 32);
  });

  test('a hidden column can be shown again and stays through a resize (#4503)', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await open(page);
    const header = page.getByRole('columnheader', { name: mode, exact: true });
    await expect(page.getByTestId('schedule-grid-footer')).toBeVisible({ timeout: 15_000 });
    await expect(header).toHaveCount(0);
    await page.getByTestId('schedule-v2-overflow').click();
    await page.getByRole('menuitemcheckbox', { name: /mode/i }).click();
    await expect(header).toBeVisible();
    await page.setViewportSize({ width: 1280, height: 900 });
    await expect(header).toBeVisible();
    await page.reload();
    await expect(header).toBeVisible({ timeout: 15_000 });
  });

  test('dragging a column handle moves it and leaves Task alone (#4503)', async ({ page }) => {
    await page.setViewportSize({ width: 1920, height: 900 });
    await open(page);
    await expect(page.getByTestId('schedule-grid-footer')).toBeVisible({ timeout: 15_000 });
    const handle = page.getByRole('separator', { name: 'Resize Finish date column' });
    const task = page.getByRole('columnheader', { name: item, exact: true });
    const taskBefore = (await task.boundingBox())!.width;
    const before = (await handle.boundingBox())!;
    const x = before.x + before.width / 2;
    const y = before.y + before.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 60, y, { steps: 6 });
    await page.mouse.up();
    await expect.poll(async () => Math.round((await handle.boundingBox())!.x - before.x)).toBe(60);
    expect((await task.boundingBox())!.width).toBe(taskBefore);
  });

  test('opens with today in the left fifth of the chart', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await open(page);
    // Work item 5 starts today.
    const bar = page.locator('[role="option"][data-task-id="k5"]');
    await expect(bar).toBeAttached({ timeout: 15_000 });
    const scroll = page.getByTestId('schedule-canvas-scroll');
    // The engine frames the window after layout settles, so poll for the settled frame.
    await expect
      .poll(
        async () => {
          const b = await bar.boundingBox();
          const c = await scroll.boundingBox();
          if (!b || !c) return false;
          const x = (b.x - c.x) / c.width;
          return x > 0.1 && x <= 0.21;
        },
        { timeout: 10_000 },
      )
      .toBe(true);
  });

  test('the footer does not cover the append-task row at the end of the list', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 520 });
    await open(page);
    const append = page.getByTestId('schedule-append-task-footer');
    await expect(append).toBeAttached({ timeout: 15_000 });
    const clearance = async () => {
      // Scroll the outline to its very end, where the append row meets the footer.
      await page.getByTestId('task-list-panel').evaluate((panel) => {
        for (const el of panel.querySelectorAll<HTMLElement>('*')) {
          if (el.scrollHeight > el.clientHeight && getComputedStyle(el).overflowY === 'auto') {
            el.scrollTop = el.scrollHeight;
          }
        }
      });
      const a = await append.boundingBox();
      const f = await page.getByTestId('schedule-grid-footer').boundingBox();
      return a && f ? f.y + 1 - (a.y + a.height) : -999;
    };
    // The append row must end at or above the footer's top edge.
    await expect.poll(clearance, { timeout: 10_000 }).toBeGreaterThanOrEqual(0);
    // Playwright's actionability check fails this click if the footer sits on top.
    await append.getByRole('button').click({ timeout: 5_000 });
  });

  test('a task hidden by the 10-child cap is revealed when jumped to', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.addInitScript(() => {
      localStorage.setItem('trueppm.featureFlags', JSON.stringify({ shell_v2: true }));
    });
    await setupAuth(page);
    await setupCatchAll(page);
    await setupApiMocks(page, { projects: PROJECTS, projectId: PROJECT_ID, tasks: rows() });
    await setupTaskStore(page, { tasks: rows() });
    await page.goto(`${BASE_URL}?task=k12`);
    await expect(page.getByText('Work item 12', { exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText('Work item 11', { exact: true })).toHaveCount(0);
  });

  test('no-committed-start rolls up into one footer count with a filter; no per-row chip', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await open(page);
    const filter = page.getByTestId('schedule-no-start-filter');
    await expect(filter).toContainText('3 no committed start', { timeout: 15_000 });
    await expect(page.getByText('no committed start', { exact: false })).toHaveCount(1);
    await filter.click();
    await expect(page.getByText('Work item 2', { exact: true })).toBeVisible();
    // The defect inside the folded past phase is listed too, under its phase.
    await expect(page.getByText('Past defect', { exact: true })).toBeVisible();
    await expect(page.getByText('Past child', { exact: true })).toHaveCount(0);
    await expect(page.getByText('Work item 3', { exact: true })).toHaveCount(0);
    await filter.click();
    await expect(page.getByText('Work item 3', { exact: true })).toBeVisible();
  });

  test('a blocked row wears a Blocked pill, and only that row (#5106)', async ({ page }) => {
    await open(page);
    await expect(page.getByTestId('row-blocked-k3')).toHaveText('Blocked', { timeout: 10_000 });
    await expect(page.locator('[data-testid^="row-blocked-"]')).toHaveCount(1);
  });

  test('a 300-task project opens with at most 3 chrome rows above the grid (#5106)', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await open(page, 296);
    const grid = page.getByRole('treegrid', { name: 'Item list' });
    await expect(grid).toBeVisible({ timeout: 10_000 });
    const chrome = await page.getByTestId('schedule-toolbar-v2').evaluate(
      (bar, gridTop) => {
        const column = bar.parentElement!;
        return Array.from(column.children)
          .filter((el) => {
            const r = el.getBoundingClientRect();
            return r.height > 2 && r.width > 2 && r.bottom <= gridTop + 1;
          })
          .map(
            (el) =>
              `${el.tagName}.${el.getAttribute('data-testid') ?? ''}.${(el.textContent ?? '').slice(0, 40)}`,
          );
      },
      (await grid.boundingBox())!.y,
    );
    expect(chrome.length).toBeGreaterThanOrEqual(1);
    expect(chrome.length, chrome.join(' | ')).toBeLessThanOrEqual(3);
  });

  test('the read-only demo takes the same opening state (#5106)', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await open(page, 13, { demoReadOnly: true });
    await expect(page.getByText('Work item 1', { exact: true })).toBeVisible({ timeout: 15_000 });
    // v1's demo collapse folded only DONE phases; v2 folds every phase but today's,
    // and caps today's children at ten exactly as a normal install does.
    await expect(page.getByText('Past child')).toHaveCount(0);
    await expect(page.getByText('Work item 10', { exact: true })).toBeVisible();
    await expect(page.getByText('Work item 11', { exact: true })).toHaveCount(0);
    await expect(
      page.getByRole('button', { name: /Show 3 more under Current phase/ }),
    ).toBeVisible();
  });

  test('a dependency loop names its tasks: "Schedule couldn\'t be computed" (#5106)', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await open(page, 13, {
      before: (p) =>
        p.route(`**/api/v1/projects/${PROJECT_ID}/schedule/feasibility/`, (route) =>
          route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify(feasibility(true)),
          }),
        ),
    });
    const banner = page.getByTestId('schedule-feasibility-banner');
    await expect(banner).toBeVisible({ timeout: 15_000 });
    await expect(banner).toHaveAttribute('role', 'alert');
    await expect(banner).toContainText("Schedule couldn't be computed");
    await expect(page.getByTestId('schedule-feasibility-loop')).toHaveText(
      'Work item 4 → Work item 5 → Work item 6 → Work item 4',
    );
    await expect(banner).toContainText('Remove or reverse one link in the loop.');
    // The tasks stay on screen: the user needs them to break the loop.
    await expect(page.getByText('Work item 1', { exact: true })).toBeVisible();
  });

  test('a computable schedule shows no error state (#5106)', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    let served = false;
    await open(page, 13, {
      before: (p) =>
        p.route(`**/api/v1/projects/${PROJECT_ID}/schedule/feasibility/`, (route) => {
          served = true;
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify(feasibility(false)),
          });
        }),
    });
    await expect(page.getByText('Work item 1', { exact: true })).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => served).toBe(true);
    await expect(page.getByTestId('schedule-feasibility-banner')).toHaveCount(0);
  });

  test('Commit marker and P80 tick carry the server definitions and as_of (#5106)', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const P80_DEF =
      'The finish date 80% of the simulated schedules finish on or before. ' +
      'The risk register is not included.';
    const COMMIT_DEF =
      "The commitment is the active baseline's finish: the latest baselined finish date of any task.";
    await open(page, 13, {
      before: (p) =>
        p.route(`**/api/v1/projects/${PROJECT_ID}/monte-carlo/latest/`, (route) =>
          route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              project_id: PROJECT_ID,
              runs: 500,
              p50: iso(15),
              p80: iso(20),
              p95: iso(30),
              histogram_buckets: [],
              last_run_at: '2026-11-20T10:00:00Z',
              forecast_staleness: 'current',
              cpm_finish: iso(10),
              delta_vs_cpm: { p50: 5, p80: 10, p95: 20 },
              commitment_date: iso(45),
              commitment_source: 'baseline',
              p80_delta_vs_commitment_days: -25,
              p80_delta_vs_commitment_reason: null,
              definitions: { p80: P80_DEF, commitment_date: COMMIT_DEF },
            }),
          }),
        ),
    });
    const commit = page.getByTestId('marker-lane-target');
    await expect(commit).toHaveText(/^Commit(: .+)?$/, { timeout: 15_000 });
    await expect(page.getByTestId('marker-lane-p80')).toHaveText(/^P80(: .+)?$/);
    // Placement: P80 opens left of its tick and Commit right of its own.
    await expect(page.getByTestId('marker-lane-p80')).toHaveAttribute('data-side', 'left');
    await expect(commit).toHaveAttribute('data-side', 'right');
    // Definitions are the server's, verbatim, with the forecast's as_of.
    await expect(commit).toHaveAttribute('data-definition', new RegExp(COMMIT_DEF.slice(0, 40)));
    const list = page.getByTestId('marker-lane-definitions');
    await expect(list).toContainText(P80_DEF);
    await expect(list).toContainText(COMMIT_DEF);
    await expect(list).toContainText(/As of .*2026/);
  });
});
