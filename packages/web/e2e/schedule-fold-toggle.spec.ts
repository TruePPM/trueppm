/**
 * The Schedule outline's fold toggle (#5656): box size, hit area, drawn triangle
 * and name alignment. A browser is needed for all of them: jsdom lays nothing out.
 *
 * The rows' insert `+` sits on the row boundary and is drawn above the toggle, so
 * the two must not share any pixel, or the `+` takes the tap (#5660).
 */
import { test, expect, type Locator, type Page } from './fixtures/coverage';
import { setupAuth, setupApiMocks, setupCatchAll } from './fixtures';
import { setupScheduleColumns } from './fixtures/shell2';

const PROJECT_ID = 'e2e-foldtoggle-0000-0000-0000-000000005656';

const PROJECTS = [
  {
    id: PROJECT_ID,
    name: 'Fold Toggle Project',
    description: '',
    start_date: '2026-04-01',
    calendar: 'default',
  },
];

function taskRow(over: Record<string, unknown>) {
  return {
    early_start: '2026-04-06',
    early_finish: '2026-04-17',
    planned_start: '2026-04-06',
    duration: 10,
    percent_complete: 0,
    is_critical: false,
    is_milestone: false,
    is_summary: false,
    parent_id: null,
    status: 'NOT_STARTED',
    total_float: null,
    predecessor_count: 0,
    is_blocked: false,
    linked_risks_count: 0,
    linked_risks_max_severity: null,
    ...over,
  };
}

const LONG_NAME =
  'Commissioning and operational readiness verification for every mechanical and electrical subsystem';

/**
 * `Closeout` is a level-1 phase directly under a level-3 row, where the row
 * above's insert `+` and the phase's toggle contend for the same pixels.
 */
const TASKS = [
  taskRow({ id: 'mob', wbs_path: '1', name: 'Mobilization', is_summary: true }),
  taskRow({ id: 'survey', wbs_path: '1.1', name: 'Survey', parent_id: 'mob' }),
  taskRow({ id: 'site', wbs_path: '1.2', name: 'Sitework', parent_id: 'mob', is_summary: true }),
  taskRow({ id: 'grade', wbs_path: '1.2.1', name: 'Grading', parent_id: 'site' }),
  taskRow({ id: 'close', wbs_path: '2', name: 'Closeout', is_summary: true }),
  taskRow({ id: 'punch', wbs_path: '2.1', name: 'Punchlist', parent_id: 'close' }),
  taskRow({ id: 'hand', wbs_path: '3', name: 'Handover' }),
  taskRow({ id: 'long', wbs_path: '4', name: LONG_NAME, is_summary: true }),
  taskRow({ id: 'long-kid', wbs_path: '4.1', name: 'Walkdown', parent_id: 'long' }),
];

/** Phases at levels 1 to 5, then a level-1 phase directly under the level-6 leaf. */
const DEEP_TASKS = [
  taskRow({ id: 'd1', wbs_path: '1', name: 'Depth one', is_summary: true }),
  taskRow({ id: 'd2', wbs_path: '1.1', name: 'Depth two', parent_id: 'd1', is_summary: true }),
  taskRow({ id: 'd3', wbs_path: '1.1.1', name: 'Depth three', parent_id: 'd2', is_summary: true }),
  taskRow({ id: 'd4', wbs_path: '1.1.1.1', name: 'Depth four', parent_id: 'd3', is_summary: true }),
  taskRow({
    id: 'd5',
    wbs_path: '1.1.1.1.1',
    name: 'Depth five',
    parent_id: 'd4',
    is_summary: true,
  }),
  taskRow({ id: 'd6', wbs_path: '1.1.1.1.1.1', name: 'Deep leaf', parent_id: 'd5' }),
  taskRow({ id: 'e1', wbs_path: '2', name: 'Next phase', is_summary: true }),
  taskRow({ id: 'e2', wbs_path: '2.1', name: 'Next leaf', parent_id: 'e1' }),
];
const DEEP_PHASES = [
  'Depth one',
  'Depth two',
  'Depth three',
  'Depth four',
  'Depth five',
  'Next phase',
];

async function open(page: Page, tasks = TASKS) {
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, { projects: PROJECTS, projectId: PROJECT_ID, tasks });
  await page.route('**/api/v1/projects/*/baselines/', (route) =>
    route.fulfill({ json: { count: 0, next: null, previous: null, results: [] } }),
  );
  await page.goto(`/projects/${PROJECT_ID}/schedule`);
  await expect(page.getByRole('treegrid', { name: 'Item list' })).toBeVisible({ timeout: 10_000 });
}

function row(page: Page, id: string) {
  return page.locator(`[role="row"][data-row-id="${id}"]`);
}

const PHASES = ['Mobilization', 'Sitework', 'Closeout'];

function foldToggle(page: Page, name: string) {
  return page.getByRole('button', { name: new RegExp(`^(Collapse|Expand) ${name},`) });
}

/**
 * Every insert `+` that does not receive a hit at its own center, or 5px below
 * it (the half that straddles the next row), with what takes it instead.
 */
async function coveredInserts(page: Page) {
  return page.getByRole('button', { name: /^Insert an item below/ }).evaluateAll((buttons) =>
    buttons.flatMap((el) => {
      const r = el.getBoundingClientRect();
      const x = r.left + r.width / 2;
      return [r.top + r.height / 2, r.top + r.height / 2 + 5]
        .map((y) => document.elementFromPoint(x, y))
        .filter((h) => !h || !el.contains(h))
        .map((h) => {
          const by = h?.closest('button')?.getAttribute('aria-label') ?? h?.tagName;
          return `${el.getAttribute('aria-label')} <- ${by}`;
        });
    }),
  );
}

/**
 * Every 2px sample of the control's own hit box that something else answers. The box
 * is the element's, or `tap` px square around its center for a `::before` pad. Rounded
 * corners do not hit-test, so samples outside the border radius are skipped.
 */
async function stolen(target: Locator, tap?: number): Promise<string[]> {
  return target.evaluate((el, pad) => {
    const r = el.getBoundingClientRect();
    const w = pad ?? r.width;
    const h = pad ?? r.height;
    const left = r.left + (r.width - w) / 2;
    const top = r.top + (r.height - h) / 2;
    const radius = pad ? 0 : Math.min(Number.parseFloat(getComputedStyle(el).borderRadius), w / 2);
    const inCorner = (x: number, y: number) => {
      const dx = Math.max(left + radius - x, x - (left + w - radius), 0);
      const dy = Math.max(top + radius - y, y - (top + h - radius), 0);
      return Math.hypot(dx, dy) > radius - 1 && dx > 0 && dy > 0;
    };
    const others = new Set<string>();
    for (let x = left + 2; x <= left + w - 2; x += 2) {
      for (let y = top + 2; y <= top + h - 2; y += 2) {
        if (inCorner(x, y)) continue;
        const hit = document.elementFromPoint(x, y);
        if (hit && el.contains(hit)) continue;
        others.add(hit?.closest('button')?.getAttribute('aria-label') ?? hit?.tagName ?? 'none');
      }
    }
    return [...others];
  }, tap);
}

async function nameX(page: Page, id: string, name: string) {
  const box = await row(page, id).getByText(name, { exact: true }).boundingBox();
  if (!box) throw new Error(`no box for ${name}`);
  return box.x;
}

for (const { coarse, size, triangle } of [
  { coarse: false, size: 24, triangle: { w: 7, h: 10 } },
  { coarse: true, size: 44, triangle: { w: 8, h: 11.5 } },
]) {
  test.describe(`fold toggle on a ${coarse ? 'coarse' : 'fine'} pointer (#5656)`, () => {
    test.use(
      coarse
        ? { viewport: { width: 1100, height: 900 }, hasTouch: true, isMobile: true }
        : { viewport: { width: 1440, height: 900 } },
    );
    test.beforeEach(async ({ page }) => open(page));

    test(`has a ${size}x${size}px hit area that nothing covers`, async ({ page }) => {
      for (const name of PHASES) {
        const toggle = foldToggle(page, name);
        const box = await toggle.boundingBox();
        expect({ w: box?.width, h: box?.height }, `${name} toggle`).toEqual({ w: size, h: size });
        expect(await stolen(toggle), `${name} toggle`).toEqual([]);
      }
    });

    test('leaves every row insert + on top', async ({ page }) => {
      await expect(
        page.getByRole('columnheader', { name: 'Work breakdown structure' }),
      ).toHaveCount(1);
      await expect(page.getByRole('button', { name: /^Insert an item below Grading/ })).toHaveCount(
        1,
      );
      expect(await coveredInserts(page)).toEqual([]);
    });

    test('draws a visible triangle', async ({ page }) => {
      const toggle = page.getByRole('button', { name: /^Collapse Mobilization/ });
      await toggle.click();
      const path = page.getByRole('button', { name: /^Expand Mobilization/ }).locator('path');
      const box = await path.boundingBox();
      expect(box?.width ?? 0).toBeGreaterThanOrEqual(triangle.w - 0.5);
      expect(box?.height ?? 0).toBeGreaterThanOrEqual(triangle.h - 0.5);
    });

    test('lines up phase and leaf names at the same depth', async ({ page }) => {
      expect(await nameX(page, 'mob', 'Mobilization')).toBe(await nameX(page, 'hand', 'Handover'));
      expect(await nameX(page, 'site', 'Sitework')).toBe(await nameX(page, 'survey', 'Survey'));
    });

    test('truncates a long phase name and keeps its count inside the cell', async ({ page }) => {
      const name = row(page, 'long').getByTestId('row-task-name');
      const count = row(page, 'long').getByTestId('containment-count');
      // The redesigned page opens this phase folded; open it for the `inside` wording.
      await foldToggle(page, LONG_NAME).click();
      await expect(count).toHaveText('1 inside');
      const overflow = await name.evaluate((el) => el.scrollWidth - el.clientWidth);
      expect(overflow).toBeGreaterThan(0);
      const past = await count.evaluate((el) => {
        const cell = el.closest('[role="gridcell"]');
        if (!cell) throw new Error('the count is outside a gridcell');
        return el.getBoundingClientRect().right - cell.getBoundingClientRect().right;
      });
      expect(past).toBeLessThanOrEqual(0);
    });

    test('click folds and unfolds the phase', async ({ page }) => {
      await page.getByRole('button', { name: /^Collapse Mobilization/ }).click();
      await expect(row(page, 'survey')).toHaveCount(0);
      await page.getByRole('button', { name: /^Expand Mobilization/ }).click();
      await expect(row(page, 'survey')).toHaveCount(1);
    });
  });

  test.describe(`fold toggle with WBS hidden, ${coarse ? 'coarse' : 'fine'} pointer (#5656)`, () => {
    test.use(
      coarse
        ? { viewport: { width: 1100, height: 900 }, hasTouch: true, isMobile: true }
        : { viewport: { width: 1440, height: 900 } },
    );
    test.beforeEach(async ({ page }) => {
      await setupScheduleColumns(page, { wbs: false });
      await open(page);
    });

    test('folds from its center and leaves the insert + clear', async ({ page }) => {
      await expect(
        page.getByRole('columnheader', { name: 'Work breakdown structure' }),
      ).toHaveCount(0);
      expect(await coveredInserts(page)).toEqual([]);
      // Bottom-up, so folding one phase does not remove the next one's row.
      for (const name of [...PHASES].reverse()) {
        const toggle = foldToggle(page, name);
        const before = await toggle.getAttribute('aria-expanded');
        if (coarse) await toggle.tap();
        else await toggle.click();
        await expect(toggle).toHaveAttribute('aria-expanded', before === 'true' ? 'false' : 'true');
      }
    });
  });

  for (const wbs of [true, false]) {
    test.describe(`fold toggle and insert + at depths 1 to 5, WBS ${wbs ? 'shown' : 'hidden'}, ${coarse ? 'coarse' : 'fine'} pointer (#5660)`, () => {
      test.use(
        coarse
          ? { viewport: { width: 1100, height: 900 }, hasTouch: true, isMobile: true }
          : { viewport: { width: 1440, height: 900 } },
      );

      test('share no pixel, and both keep their full size', async ({ page }) => {
        await setupScheduleColumns(page, { wbs });
        await open(page, DEEP_TASKS);
        await expect(
          page.getByRole('columnheader', { name: 'Work breakdown structure' }),
        ).toHaveCount(wbs ? 1 : 0);
        // The page may open phases folded; unfold top-down so every depth is on screen.
        for (const name of DEEP_PHASES) {
          const toggle = foldToggle(page, name);
          if ((await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click();
          await expect(toggle).toHaveAttribute('aria-expanded', 'true');
        }
        // Focus or hover on a row dims the others, and a dimmed row stacks on its own,
        // so its `+` drops behind the next row. Measure the page at rest.
        await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
        await page.mouse.move(0, 0);
        for (const id of ['d1', 'd6', 'e2']) await expect(row(page, id)).toHaveCSS('opacity', '1');
        for (const name of DEEP_PHASES) {
          const toggle = foldToggle(page, name);
          const box = await toggle.boundingBox();
          expect({ w: box?.width, h: box?.height }, name).toEqual({ w: size, h: size });
          expect(await stolen(toggle), `${name} toggle`).toEqual([]);
        }
        for (const name of [...DEEP_PHASES, 'Deep leaf']) {
          const insert = page.getByRole('button', {
            name: new RegExp(`^Insert an item below ${name}`),
          });
          expect(await stolen(insert, coarse ? 44 : undefined), `${name} +`).toEqual([]);
        }
      });
    });
  }
}
