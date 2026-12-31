/**
 * The Schedule outline's fold toggle (#5656): hit area, drawn triangle and name
 * alignment. A browser is needed for all three: jsdom lays nothing out, and the
 * neighboring rows' insert `+` can paint over the toggle.
 */
import { test, expect, type Page } from './fixtures/coverage';
import { setupAuth, setupApiMocks, setupCatchAll } from './fixtures';
import { measure } from './fixtures/tap-pad';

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

/**
 * `Closeout` is a level-1 phase directly under a level-3 row, the case where the
 * row above's insert `+` reaches furthest into its toggle.
 */
const TASKS = [
  taskRow({ id: 'mob', wbs_path: '1', name: 'Mobilization', is_summary: true }),
  taskRow({ id: 'survey', wbs_path: '1.1', name: 'Survey', parent_id: 'mob' }),
  taskRow({ id: 'site', wbs_path: '1.2', name: 'Sitework', parent_id: 'mob', is_summary: true }),
  taskRow({ id: 'grade', wbs_path: '1.2.1', name: 'Grading', parent_id: 'site' }),
  taskRow({ id: 'close', wbs_path: '2', name: 'Closeout', is_summary: true }),
  taskRow({ id: 'punch', wbs_path: '2.1', name: 'Punchlist', parent_id: 'close' }),
  taskRow({ id: 'hand', wbs_path: '3', name: 'Handover' }),
];

async function open(page: Page) {
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, { projects: PROJECTS, projectId: PROJECT_ID, tasks: TASKS });
  await page.route('**/api/v1/projects/*/baselines/', (route) =>
    route.fulfill({ json: { count: 0, next: null, previous: null, results: [] } }),
  );
  await page.goto(`/projects/${PROJECT_ID}/schedule`);
  await expect(page.getByRole('treegrid', { name: 'Item list' })).toBeVisible({ timeout: 10_000 });
}

function row(page: Page, id: string) {
  return page.locator(`[role="row"][data-row-id="${id}"]`);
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

    test(`is hittable across ${size}x${size}px, beside every neighbor`, async ({ page }) => {
      for (const name of ['Mobilization', 'Sitework', 'Closeout']) {
        const toggle = page.getByRole('button', {
          name: new RegExp(`^(Collapse|Expand) ${name},`),
        });
        const hit = await measure(toggle);
        // The button's own box is what is hittable: `measure` also walks outward,
        // so assert the box and then that nothing covers its corners.
        expect(hit.box.w).toBeGreaterThanOrEqual(size);
        expect(hit.box.h).toBeGreaterThanOrEqual(size);
        const covered = await toggle.evaluate((el) => {
          const r = el.getBoundingClientRect();
          const points = [
            [r.left + 2, r.top + 3],
            [r.right - 3, r.top + 3],
            [r.left + 2, r.bottom - 3],
            [r.right - 3, r.bottom - 3],
            [r.left + 2, r.top + r.height / 2],
          ];
          return points
            .map(([x, y]) => document.elementFromPoint(x, y))
            .filter((h) => !h || !el.contains(h))
            .map((h) => h?.outerHTML.slice(0, 120));
        });
        expect(covered, `${name} toggle`).toEqual([]);
      }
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

    test('click folds and unfolds the phase', async ({ page }) => {
      await page.getByRole('button', { name: /^Collapse Mobilization/ }).click();
      await expect(row(page, 'survey')).toHaveCount(0);
      await page.getByRole('button', { name: /^Expand Mobilization/ }).click();
      await expect(row(page, 'survey')).toHaveCount(1);
    });
  });
}
