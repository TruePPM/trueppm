import { test, expect, type Page } from './fixtures/coverage';
import { expectNoA11yViolations, setupAuth, setupApiMocks, setupCatchAll } from './fixtures';
import { setupTaskStore } from './fixtures/task-store';

/**
 * Named lanes on the shell v2 Board (#4758): the v1 board's rules (`board-status-lanes.spec.ts`)
 * on the v2 grid. A move is asserted on the wire, because the claim is that `status` keeps
 * its canonical value while `board_lane` changes beside it.
 */

const PID = 'e2e-board2-lanes-0000-0000-0000-000000004758';
const shape = {
  early_start: '2026-04-05',
  early_finish: '2026-04-10',
  duration: 5,
  percent_complete: 0,
  is_critical: false,
  is_milestone: false,
  is_summary: false,
  total_float: null,
  predecessor_count: 0,
  is_blocked: false,
  linked_risks_count: 0,
  linked_risks_max_severity: null,
};
const card = (n: number, name: string, status: string, board_lane = '') => ({
  ...shape,
  id: `c${n}`,
  wbs_path: `1.${n}`,
  name,
  parent_id: 'phase-1',
  status,
  board_lane,
});
const TASKS = [
  { ...shape, id: 'phase-1', wbs_path: '1', name: 'Mobile', is_summary: true, parent_id: null },
  card(1, 'Write brief', 'NOT_STARTED'),
  card(2, 'Share sheet', 'IN_PROGRESS'),
  card(3, 'Fix upload spinner', 'IN_PROGRESS', 'support'),
  card(4, 'Fix push token', 'IN_PROGRESS', 'support'),
  card(5, 'Fix dark mode', 'IN_PROGRESS', 'support'),
  card(6, 'Sign-in', 'COMPLETE'),
].map((t) => ({ status: 'IN_PROGRESS', ...t }));

type Lane = { key: string; label: string; wip_limit: number | null };
const column = (
  status: string,
  label: string,
  lanes: Lane[] = [],
  wip_limit: number | null = null,
) => ({
  status,
  label,
  visible: true,
  wip_limit,
  color: '#64748B',
  lanes,
});
const lane = (key: string, label: string, wip_limit: number | null = null): Lane => ({
  key,
  label,
  wip_limit,
});
const SUPPORT = [lane('build', 'Build'), lane('support', 'Support', 2)];
const config = (inProgress: Lane[], review: Lane[] = []) => ({
  columns: [
    column('BACKLOG', 'Backlog'),
    column('NOT_STARTED', 'To Do'),
    column('IN_PROGRESS', 'In Progress', inProgress, 4),
    column('REVIEW', 'Review', review),
    column('COMPLETE', 'Done'),
  ],
});

async function open(page: Page, boardConfig = config(SUPPORT), theme?: 'dark') {
  await page.addInitScript((t) => {
    localStorage.setItem('trueppm.featureFlags', JSON.stringify({ shell_v2: true }));
    if (t) localStorage.setItem('trueppm.theme', t);
  }, theme);
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, {
    projects: [
      { id: PID, name: 'Aurora', description: '', start_date: '2026-04-01', calendar: 'default' },
    ],
    projectId: PID,
    tasks: TASKS,
    boardConfig,
    statusSummary: { task_count: TASKS.length },
  });
  await page.route('**/api/v1/programs/', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ count: 0, next: null, previous: null, results: [] }),
    }),
  );
  const store = await setupTaskStore(page, { tasks: TASKS });
  await page.goto(`/projects/${PID}/board`);
  await expect(page.getByTestId('board2')).toBeVisible({ timeout: 15_000 });
  return store;
}
const cell = (page: Page, key: string) => page.getByTestId(`board2-cell-${key}`);

for (const theme of [undefined, 'dark'] as const) {
  test(`a lane has its own track, count and limit (${theme ?? 'light'})`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await open(page, undefined, theme);
    await expect(cell(page, 'IN_PROGRESS#build').getByText('Share sheet')).toBeVisible();
    await expect(cell(page, 'IN_PROGRESS#support').getByText('Fix dark mode')).toBeVisible();
    const head = page.getByTestId('board2-lanehead-IN_PROGRESS#support');
    await expect(head).toHaveAttribute('data-wip', 'over');
    await expect(head).toContainText('▲ WIP 3/2');
    // The lane's heading sits over the lane's cards, inside its column's heading.
    const box = async (id: string) => (await page.getByTestId(id).boundingBox())!;
    const [h, c, col] = [
      await box('board2-lanehead-IN_PROGRESS#support'),
      await box('board2-cell-IN_PROGRESS#support'),
      await box('board2-colhead-IN_PROGRESS'),
    ];
    expect(Math.abs(h.x - c.x)).toBeLessThanOrEqual(1);
    expect(Math.abs(h.width - c.width)).toBeLessThanOrEqual(1);
    expect(Math.abs(h.x + h.width - (col.x + col.width))).toBeLessThanOrEqual(1);
    // One tap pad never lies over the limit in the tier above or below it.
    for (const id of ['board2-colhead-IN_PROGRESS', 'board2-lanehead-IN_PROGRESS#support']) {
      const tip = page.getByTestId(id).getByRole('button', { name: /WIP/ });
      const own = await tip.evaluate((el) => {
        const r = el.getBoundingClientRect();
        return [r.top + 1, r.bottom - 1].every((y) => {
          const hit = document.elementFromPoint(r.left + r.width / 2, y);
          return hit !== null && el.contains(hit);
        });
      });
      expect(own).toBe(true);
    }
    await expectNoA11yViolations(page, testInfo);
  });
}

test('a drag and a keyboard move between lanes write board_lane and keep the status', async ({
  page,
}) => {
  const store = await open(page);
  await page
    .getByRole('button', { name: /^Share sheet/ })
    .dragTo(cell(page, 'IN_PROGRESS#support'));
  await expect.poll(() => store.patches.length).toBe(1);
  expect(store.patches[0]).toMatchObject({ status: 'IN_PROGRESS', board_lane: 'support' });
  const moved = cell(page, 'IN_PROGRESS#support').getByRole('button', { name: /^Share sheet/ });
  await expect(moved).toBeVisible();

  await moved.focus();
  await page.keyboard.press('Space');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Space');
  await expect.poll(() => store.patches.length).toBe(2);
  // Out of the column the lane is cleared, so the card cannot come back into it later.
  expect(store.patches[1]).toMatchObject({ status: 'REVIEW', board_lane: '' });
  await expect(cell(page, 'REVIEW').getByText('Share sheet')).toBeVisible();
});

test('many lanes scroll sideways at the column floor instead of shrinking, compact too', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  const four = (p: string) => [1, 2, 3, 4].map((n) => lane(`${p}${n}`, `${p.toUpperCase()} ${n}`));
  await open(page, config([...SUPPORT, lane('a', 'A'), lane('b', 'B')], four('qa')));
  await page.getByRole('button', { name: 'Density' }).click();
  await page.getByRole('menuitemradio', { name: 'Compact' }).click();
  const heads = page.locator('[data-testid^="board2-lanehead-"]');
  await expect(heads).toHaveCount(8);
  for (const h of await heads.all()) {
    expect((await h.boundingBox())!.width).toBeGreaterThanOrEqual(152);
  }
  // Even at the floor, the limit is readable: nothing spills out of the lane's heading.
  const support = page.getByTestId('board2-lanehead-IN_PROGRESS#support');
  await expect(support.getByText('▲ WIP 3/2')).toBeVisible();
  const name = support.getByText('Support', { exact: false }).first();
  expect(await name.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
  expect(await support.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
  const last = cell(page, 'REVIEW#qa4');
  await last.scrollIntoViewIfNeeded();
  await expect(last).toBeInViewport();
});

test.describe('phone', () => {
  test.use({ viewport: { width: 390, height: 844 } });
  test('Move to… offers the lanes, and the column lists their counts and limits', async ({
    page,
  }, testInfo) => {
    const store = await open(page);
    await page.getByRole('tab', { name: /In Progress/ }).click();
    await expect(page.getByRole('list', { name: 'Lanes in this column' })).toContainText(
      '▲ WIP 3/2',
    );
    await expectNoA11yViolations(page, testInfo);
    await page.getByRole('button', { name: 'Move Fix push token to…' }).click();
    await page
      .getByRole('list', { name: 'Move Fix push token to' })
      .getByRole('button', { name: 'In Progress · Build' })
      .click();
    await expect.poll(() => store.patches.length).toBe(1);
    expect(store.patches[0]).toMatchObject({ status: 'IN_PROGRESS', board_lane: 'build' });
    await expect(
      page.getByRole('status').filter({ hasText: 'Moved Fix push token to In Progress · Build' }),
    ).toBeVisible();
  });
});
