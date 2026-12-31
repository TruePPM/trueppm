import { test, expect, type Page } from './fixtures/coverage';
import { expectNoA11yViolations, setupAuth, setupApiMocks, setupCatchAll } from './fixtures';
import { setupTaskStore, type TaskRow } from './fixtures/task-store';
import { E2E_ME_RESOURCE } from './fixtures/task-match';

/**
 * Shell v2 Board page, behind `?ff=shell_v2`. One toolbar row, phase lanes, equal
 * columns above the fold. Card moves go through the same
 * PATCH the v1 board sends, so the write is asserted on the wire; the list mock
 * is `setupTaskStore` so the post-move DOM is the refetch's, not the optimistic patch's.
 */

const PID = 'e2e-board2-00000000-0000-0000-0000-000000004797';
const BASE = `/projects/${PID}`;
const PROJECTS = [
  {
    id: PID,
    name: 'Board v2 Project',
    description: '',
    start_date: '2026-04-01',
    calendar: 'default',
  },
];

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

const PHASE = {
  ...shape,
  id: 'phase-1',
  wbs_path: '1',
  name: 'Discovery',
  early_finish: '2026-04-30',
  duration: 25,
  is_summary: true,
  parent_id: null,
  status: 'IN_PROGRESS',
};
const card = (n: number, name: string, status: string, extra: Record<string, unknown> = {}) => ({
  ...shape,
  id: `c${n}`,
  wbs_path: `1.${n}`,
  name,
  parent_id: 'phase-1',
  status,
  ...extra,
});
const TASKS = [
  PHASE,
  card(1, 'Write brief', 'NOT_STARTED', { is_critical: true }),
  card(2, 'Interview users', 'IN_PROGRESS'),
  card(3, 'Draft report', 'REVIEW', { total_float: 2 }),
  card(4, 'Kickoff', 'COMPLETE'),
];

/** A card carrying most of what a Comfortable card can show. */
const RICH = card(9, 'Saved cards', 'IN_PROGRESS', {
  qualified_id: 'POL-T-9',
  short_id_display: 'T-9',
  planned_start: '2026-04-05',
  story_points: 5,
  priority_rank: 2,
  percent_complete: 40,
  total_float: 12,
  predecessor_count: 2,
  linked_risks_count: 1,
  linked_risks_max_severity: 20,
  baseline_finish: '2026-04-07',
  baseline_finish_variance_days: 3,
  sprint_pending: true,
  labels: [
    {
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      name: 'Legal review',
      color: 'blue',
      position: 0,
    },
  ],
  assignments: [
    { resource_id: 'r1', resource_name: 'Ana Ruiz', units: '1.00' },
    { resource_id: 'r2', resource_name: 'Bo Li', units: '1.00' },
  ],
});

const SPRINT_ID = '55555555-5555-4555-8555-555555555501';
const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
/** A running sprint, with the live totals the sprint line reads. */
const SPRINT = {
  id: SPRINT_ID,
  server_version: 1,
  short_id: '0000000E',
  short_id_display: 'SP-14',
  qualified_id: 'SP-14',
  project: PID,
  name: 'Sprint 14',
  goal: 'Ship saved cards behind a flag.',
  notes: '',
  start_date: inDays(-8),
  finish_date: inDays(6),
  state: 'ACTIVE',
  target_milestone: null,
  target_milestone_detail: null,
  milestone_bound_by: null,
  milestone_bound_by_name: null,
  milestone_bound_at: null,
  binding_committed_snapshot: null,
  capacity_points: null,
  wip_limit: null,
  goal_outcome: null,
  exclude_from_velocity: false,
  committed_points: 30,
  committed_task_count: 4,
  completed_points: null,
  completed_task_count: null,
  completion_ratio_points: null,
  completion_ratio_tasks: null,
  pending_count: 1,
  oldest_pending_request_at: null,
  pending_slip_count: 0,
  wip_count: 2,
  current_points: 30,
  done_points: 18,
  current_task_count: 4,
  done_task_count: 1,
  activated_at: null,
  closed_at: null,
  created_by: null,
  created_at: '2026-04-01T09:00:00Z',
  updated_at: '2026-04-01T09:00:00Z',
};
const scopeEvent = (id: string, extra: Record<string, unknown>) => ({
  id,
  task_id: '66666666-6666-4666-8666-666666666601',
  task_qualified_id: 'POL-T-235',
  item_name: 'Synthetic checks',
  story_points: 1,
  points: 1,
  added_by_name: 'Jordan K.',
  added_at: '2026-12-04T10:00:00Z',
  goal_impact: false,
  status: 'pending',
  kind: 'injection',
  proposed_start: null,
  proposed_finish: null,
  sprint_finish_date: null,
  current_start: null,
  current_finish: null,
  batch_id: null,
  reason: '',
  decided_by_name: null,
  decided_at: null,
  decided_via: null,
  decision_reason: '',
  ...extra,
});

/** `GET/PATCH …/views/`, stateful so a reload shows what the PATCH saved. */
async function mockViews(page: Page, seen: string[] = []) {
  const state = { board_prefs: {} as Record<string, unknown>, sprint_cards_seen: [...seen] };
  await page.route(`**/api/v1/projects/${PID}/views/`, (route) => {
    if (route.request().method() === 'PATCH') {
      const body = route.request().postDataJSON() as {
        board_prefs?: Record<string, unknown>;
        sprint_card_seen?: string;
      };
      Object.assign(state.board_prefs, body.board_prefs);
      if (body.sprint_card_seen) state.sprint_cards_seen.push(body.sprint_card_seen);
    }
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        views: [],
        lens: 'unified',
        seeded_lens: null,
        seed_line: null,
        lens_offer: null,
        landing: null,
        last_layouts: {},
        ...state,
      }),
    });
  });
  return state;
}

/** The board scoped to a running sprint with one pending addition and one removal. */
async function openSprint(page: Page, seen: string[] = []) {
  const views = { state: null as Awaited<ReturnType<typeof mockViews>> | null };
  await open(
    page,
    TASKS.map((t) => ({ ...t, sprint: SPRINT_ID })),
    undefined,
    async () => {
      views.state = await mockViews(page, seen);
      await page.route(`**/api/v1/projects/${PID}/sprints/`, (route) =>
        route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ count: 1, next: null, previous: null, results: [SPRINT] }),
        }),
      );
      await page.route(`**/api/v1/sprints/${SPRINT_ID}/scope-changes/`, (route) =>
        route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            summary: {
              points_added: 1,
              points_removed: 3,
              added_mid_sprint_count: 1,
              pending_slip_count: 0,
              total: 2,
            },
            events: [
              scopeEvent('77777777-7777-4777-8777-777777777701', {}),
              scopeEvent('77777777-7777-4777-8777-777777777702', {
                kind: 'removal',
                status: 'recorded',
                item_name: 'Old report',
                story_points: null,
                points: 3,
              }),
            ],
          }),
        }),
      );
    },
  );
  return views.state!;
}

/** Whether anything holding the board can scroll sideways. */
const scrollsSideways = (page: Page) =>
  page.evaluate(() => {
    let n: Element | null = document.querySelector('[data-testid="board2"]');
    while (n) {
      if (n.scrollWidth > n.clientWidth + 1 && getComputedStyle(n).overflowX !== 'visible')
        return true;
      n = n.parentElement;
    }
    return document.documentElement.scrollWidth > window.innerWidth;
  });

async function open(
  page: Page,
  tasks: TaskRow[] = TASKS,
  theme?: 'dark',
  extraRoutes?: () => Promise<void>,
  selfRole?: number,
) {
  if (theme) await page.addInitScript((t) => localStorage.setItem('trueppm.theme', t), theme);
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, {
    projects: PROJECTS,
    projectId: PID,
    tasks,
    selfRole,
    statusSummary: { task_count: tasks.length },
  });
  await page.route('**/api/v1/programs/', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ count: 0, next: null, previous: null, results: [] }),
    }),
  );
  const store = await setupTaskStore(page, { tasks });
  await extraRoutes?.();
  await page.goto(`${BASE}/board?ff=shell_v2`);
  await expect(page.getByTestId('board2')).toBeVisible({ timeout: 15_000 });
  return store;
}

test.describe('shell v2 board', () => {
  test.describe('desktop 1440', () => {
    test.use({ viewport: { width: 1440, height: 900 } });

    test('a Member starts on Mine, and clearing it survives a reload', async ({ page }) => {
      const mine = card(1, 'Write brief', 'NOT_STARTED', {
        assignments: [{ resource_id: E2E_ME_RESOURCE, resource_name: 'Me', units: '1.00' }],
      });
      await open(
        page,
        [PHASE, mine, card(2, 'Interview users', 'IN_PROGRESS')],
        undefined,
        undefined,
        100,
      );
      const chip = page.getByRole('button', { name: 'Remove Owner: Me filter' });
      await expect(chip).toBeVisible();
      await expect(page).toHaveURL(/[?&]owner=me/);
      await expect(page.getByText('Write brief')).toBeVisible();
      await expect(page.getByText('Interview users')).toHaveCount(0);

      await chip.click();
      await expect(page.getByText('Interview users')).toBeVisible();
      await page.goto(`${BASE}/board?ff=shell_v2`);
      await expect(page.getByText('Interview users')).toBeVisible();
      await expect(chip).toHaveCount(0);
    });

    test('a Member with no cards is told Mine is on and can clear it', async ({ page }) => {
      await open(page, TASKS, undefined, undefined, 100);
      await expect(page.getByText(/0 of 4 cards match Owner: Me/)).toBeVisible();
      await page.getByRole('button', { name: 'Clear 1 filter' }).click();
      await expect(page.getByText('Write brief')).toBeVisible();
    });

    test('four columns fit without horizontal scroll and the first card starts above the fold', async ({
      page,
    }) => {
      await open(page);
      for (const label of ['NOT_STARTED', 'IN_PROGRESS', 'REVIEW', 'COMPLETE']) {
        await expect(page.getByTestId('board2-colhead-' + label)).toBeVisible();
      }
      expect(await scrollsSideways(page)).toBe(false);
      const top = (await page.locator('[data-board2-card]').first().boundingBox())?.y ?? Infinity;
      expect(top).toBeLessThanOrEqual(315);
      await expect(
        page.getByTestId('board2-lane').getByRole('button', { name: /^Discovery/ }),
      ).toContainText('▲ 1 critical');
    });

    test('filters by a person in two presses, with a shareable URL and an empty state', async ({
      page,
    }) => {
      const ana = '11111111-1111-4111-8111-111111111111';
      await open(page, [
        PHASE,
        card(1, 'Write brief', 'NOT_STARTED', {
          assignments: [{ resource_id: ana, resource_name: 'Ana Ruiz', units: '1.00' }],
        }),
        card(2, 'Interview users', 'IN_PROGRESS'),
      ]);
      await page.getByRole('button', { name: 'Filter', exact: true }).click();
      const panel = page.getByRole('dialog', { name: /^Filters/ });
      await panel.getByRole('checkbox', { name: /^Ana Ruiz/ }).check();
      await expect(page.getByText('Write brief')).toBeVisible();
      await expect(page.getByText('Interview users')).toHaveCount(0);
      await expect(page).toHaveURL(new RegExp(`[?&]owner=${ana}`));

      // No card is both Ana's and critical.
      await panel.getByRole('checkbox', { name: 'Critical only' }).check();
      await expect(page.getByText(/0 of 2 cards match Owner: Ana Ruiz · Critical/)).toBeVisible();
      await page.keyboard.press('Escape');
      await page.getByRole('button', { name: 'Clear 2 filters' }).click();
      await expect(page.getByText('Interview users')).toBeVisible();
      await expect(page).not.toHaveURL(/[?&]owner=/);
    });

    test('an AI agent on a card is a tile that says its kind, a person keeps initials (#5621)', async ({
      page,
    }) => {
      await open(page, [
        PHASE,
        card(1, 'Write brief', 'NOT_STARTED', {
          assignments: [
            {
              resource_id: '22222222-2222-4222-8222-222222222222',
              resource_name: 'Planner bot',
              resource_kind: 'ai_agent',
              units: '1.00',
            },
          ],
        }),
        card(2, 'Interview users', 'NOT_STARTED', {
          assignments: [
            {
              resource_id: '11111111-1111-4111-8111-111111111111',
              resource_name: 'Ana Ruiz',
              resource_kind: 'person',
              units: '1.00',
            },
          ],
        }),
      ]);
      await expect(page.getByRole('img', { name: 'AI agent', exact: true })).toBeVisible();
      await expect(page.getByText('PB', { exact: true })).toHaveCount(0);
      await expect(page.getByText('AR', { exact: true })).toBeVisible();
    });

    test('a long blocked reason stays inside its card (#5364)', async ({ page }) => {
      await page.setViewportSize({ width: 1024, height: 768 });
      await open(page, [PHASE, card(1, 'Webinar prep', 'NOT_STARTED', { is_blocked: true })]);
      const c = page.locator('[data-board2-card="c1"]');
      const chip = c.getByTitle('Blocked: waiting on a predecessor');
      const cardBox = (await c.boundingBox())!;
      const chipBox = (await chip.boundingBox())!;
      expect(chipBox.x + chipBox.width).toBeLessThanOrEqual(cardBox.x + cardBox.width);
      await expect(c).toHaveAccessibleName(/Blocked: waiting on a predecessor/);
    });

    test('the near-critical chip stays inside its card at 1024', async ({ page }) => {
      await page.setViewportSize({ width: 1024, height: 768 });
      await open(page, [PHASE, card(1, 'Draft report', 'NOT_STARTED', { total_float: 2 })]);
      const c = page.locator('[data-board2-card="c1"]');
      const chip = c.getByTitle('Near-critical · 2d float');
      const cardBox = (await c.boundingBox())!;
      const chipBox = (await chip.boundingBox())!;
      expect(chipBox.x + chipBox.width).toBeLessThanOrEqual(cardBox.x + cardBox.width);
      await expect(c).toHaveAccessibleName(/Near-critical · 2d float/);
    });

    test('moves a card with the keyboard and the write survives the refetch', async ({ page }) => {
      const store = await open(page);
      const c = page.locator('[data-board2-card="c1"]');
      await c.focus();
      await page.keyboard.press('Space');
      await page.keyboard.press('ArrowRight');
      await page.keyboard.press('Space');
      await expect.poll(() => store.patches.length).toBeGreaterThan(0);
      expect(store.patches[0]).toMatchObject({ status: 'IN_PROGRESS' });
      await expect(
        page.getByRole('list', { name: 'In Progress in Discovery' }).getByText('Write brief'),
      ).toBeVisible();
    });

    test('click and Enter open task detail; Space still picks the card up', async ({ page }) => {
      await open(page);
      const c = page.locator('[data-board2-card="c1"]');
      await c.focus();
      await page.keyboard.press('Space');
      await page.keyboard.press('Escape');
      await expect(page).not.toHaveURL(/task=c1/);
      await page.keyboard.press('Enter');
      await expect(page).toHaveURL(/task=c1/);
      await expect(page.getByRole('dialog', { name: /Write brief/ })).toBeVisible();
    });

    test('Enter on a held card drops it and does not open task detail', async ({ page }) => {
      const store = await open(page);
      await page.locator('[data-board2-card="c1"]').focus();
      await page.keyboard.press('Space');
      await page.keyboard.press('ArrowRight');
      await page.keyboard.press('Enter');
      await expect.poll(() => store.patches.length).toBeGreaterThan(0);
      expect(store.patches[0]).toMatchObject({ status: 'IN_PROGRESS' });
      await expect(page).not.toHaveURL(/task=/);
      await expect(page.getByRole('dialog', { name: /Write brief/ })).toHaveCount(0);
    });

    test('the overflow menu opens and closes from the keyboard', async ({ page }) => {
      await open(page);
      const more = page.getByRole('button', { name: /More board options/ });
      await more.focus();
      await page.keyboard.press('Enter');
      await expect(page.getByRole('menu', { name: /More board options/ })).toBeVisible();
      await page.keyboard.press('ArrowDown');
      await expect(page.getByRole('menuitemcheckbox').first()).toBeFocused();
      await page.keyboard.press('ArrowDown');
      await expect(page.getByRole('menuitemcheckbox').nth(1)).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(page.getByRole('menu', { name: /More board options/ })).toHaveCount(0);
      await expect(more).toBeFocused();
    });

    test('a WIP limit is set from the ⋯ menu and shows on the column', async ({
      page,
    }, testInfo) => {
      await open(page);
      await page.getByRole('button', { name: /More board options/ }).click();
      await expect(page.getByRole('menuitemradio', { name: 'Priority' })).toBeVisible();
      await expectNoA11yViolations(page, testInfo);
      await page.getByRole('menuitem', { name: 'Columns & WIP limits…' }).click();
      const panel = page.getByRole('dialog', { name: 'Board columns' });
      await panel.locator('#col-IN_PROGRESS-wip').fill('7');
      const saved = page.waitForRequest(
        (r) => r.method() === 'PUT' && r.url().includes('/board-config/'),
      );
      await panel.getByRole('button', { name: 'Save' }).click();
      const body = (await saved).postDataJSON() as {
        columns: { status: string; wip_limit: number | null }[];
      };
      expect(body.columns.find((c) => c.status === 'IN_PROGRESS')?.wip_limit).toBe(7);
      await expect(panel).toHaveCount(0);
      await expect(page.getByTestId('board2-colhead-IN_PROGRESS')).toContainText('WIP 1/7');
      await expect(page.getByRole('button', { name: /More board options/ })).toBeFocused();
    });

    test('the + on a phase adds a card under that phase', async ({ page }) => {
      await open(page);
      const post = page.waitForRequest(
        (r) => r.method() === 'POST' && new URL(r.url()).pathname.endsWith('/tasks/'),
      );
      await page.getByRole('button', { name: 'Add a card to Discovery' }).click();
      const name = page.getByRole('textbox', { name: 'New card name' });
      await expect(name).toBeFocused();
      await expect(page.getByRole('combobox', { name: 'Phase' })).toHaveValue('phase-1');
      await name.fill('Recruit users');
      await name.press('Enter');
      expect((await post).postDataJSON()).toMatchObject({
        name: 'Recruit users',
        parent_id: 'phase-1',
        status: 'NOT_STARTED',
      });
      await expect(page.getByRole('button', { name: 'Add a card to Discovery' })).toBeFocused();
    });

    for (const theme of [undefined, 'dark'] as const) {
      test(`a card with every field stays inside its column at 1024 (${theme ?? 'light'})`, async ({
        page,
      }, testInfo) => {
        await page.setViewportSize({ width: 1024, height: 768 });
        await open(page, [PHASE, RICH], theme);
        const c = page.locator('[data-board2-card="c9"]');
        for (const text of ['POL-T-9', '5 pts', 'Priority #2', '40% done', '12 wd float']) {
          await expect(c.getByText(text, { exact: true })).toBeVisible();
        }
        await expect(c).toHaveAccessibleName(/^Saved cards Pending acceptance/);
        await expect(c).toHaveAccessibleDescription(/5 pts.*2 dependencies/);
        const over = await c.evaluate((el) => el.scrollWidth - el.clientWidth);
        expect(over).toBeLessThanOrEqual(0);
        expect(await scrollsSideways(page)).toBe(false);
        await testInfo.attach('card', { body: await c.screenshot(), contentType: 'image/png' });
        await expectNoA11yViolations(page, testInfo);
      });
    }

    test('Group and a folded lane survive a reload', async ({ page }) => {
      await open(
        page,
        [
          PHASE,
          card(1, 'Write brief', 'NOT_STARTED', {
            assignments: [{ resource_id: 'r1', resource_name: 'Ana Ruiz', units: '1.00' }],
          }),
          card(2, 'Interview users', 'IN_PROGRESS'),
        ],
        undefined,
        async () => void (await mockViews(page)),
      );
      await page.getByRole('button', { name: /^Group/ }).click();
      await page.getByRole('menuitemradio', { name: 'Person' }).click();
      await expect(page.getByRole('region', { name: 'Unassigned lane' })).toBeVisible();
      const lane = page.getByRole('region', { name: 'Ana Ruiz lane' }).getByRole('button').first();
      await lane.focus();
      const saved = page.waitForResponse(
        (r) => r.url().endsWith('/views/') && r.request().method() === 'PATCH',
      );
      await page.keyboard.press('Enter');
      await saved;
      await expect(lane).toHaveAttribute('aria-expanded', 'false');
      await page.reload();
      await expect(lane).toHaveAttribute('aria-expanded', 'false');
      await expect(page.getByText('Write brief')).toHaveCount(0);
      await lane.focus();
      await page.keyboard.press('Space');
      await expect(page.getByText('Write brief')).toBeVisible();
    });

    test('with a running sprint the toolbar is one row and the card overlays the board', async ({
      page,
    }) => {
      const views = await openSprint(page);
      const dialog = page.getByRole('dialog', { name: 'Sprint 14 details' });
      await expect(dialog).toBeVisible();
      await expect.poll(() => views.sprint_cards_seen).toEqual([SPRINT_ID]);
      const first = page.locator('[data-board2-card]').first();
      const top = (await first.boundingBox())!.y;
      expect(top).toBeLessThanOrEqual(315);
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Sprint 14', exact: true })).toBeFocused();
      expect((await first.boundingBox())!.y).toBe(top);
      expect((await page.getByRole('toolbar').boundingBox())!.height).toBeLessThanOrEqual(44);
      await expect(page.getByText('18 / 30 pts · 6 d left')).toBeVisible();

      await page.reload();
      await expect(page.getByTestId('board2')).toBeVisible();
      await expect(page.getByRole('button', { name: /pending/ })).toBeVisible();
      await expect(dialog).toHaveCount(0);
    });

    test('the scope chips open the card on its scope changes', async ({ page }, testInfo) => {
      await openSprint(page, [SPRINT_ID]);
      await expect(page.getByRole('button', { name: /removed/ })).toBeVisible();
      await page.getByRole('button', { name: /pending/ }).click();
      const dialog = page.getByRole('dialog', { name: 'Sprint 14 details' });
      await expect(dialog.getByRole('heading', { name: 'Scope changes' })).toBeFocused();
      await expect(dialog.getByText(/Removed · Old report · 3 pts · Jordan K\./)).toBeVisible();
      await expectNoA11yViolations(page, testInfo);
    });

    test('Export PDF downloads a file', async ({ page }) => {
      await open(page);
      await page.getByRole('button', { name: /More board options/ }).click();
      const download = page.waitForEvent('download');
      await page.getByRole('menuitem', { name: 'Export PDF' }).click();
      expect((await download).suggestedFilename()).toMatch(/\.pdf$/);
    });

    test('Print board dispatches the print dialog and confirms only that it opened', async ({
      page,
    }) => {
      await page.addInitScript(() => {
        window.print = () => {};
      });
      await open(page);
      await page.getByRole('button', { name: /More board options/ }).click();
      await page.getByRole('menuitem', { name: 'Print board' }).click();
      await expect(page.getByText('Print dialog opened')).toBeVisible({ timeout: 20_000 });
    });

    test('an empty backlog opens no pane; its toggle says so and names what fills it', async ({
      page,
    }) => {
      await open(page);
      await expect(page.getByTestId('board2-backlog')).toHaveCount(0);
      const toggle = page.getByRole('button', { name: 'Backlog, 0 items' });
      await expect(toggle).toContainText('0');
      await toggle.click();
      const notice = page.getByRole('dialog', { name: 'Backlog' });
      await expect(notice.getByText('Backlog is empty')).toBeVisible();
      await expect(notice.getByRole('button', { name: 'Add to backlog' })).toBeVisible();
      // The schedule's own CSV/Excel importer, not project settings.
      await expect(notice.getByRole('link', { name: 'Import tasks' })).toHaveAttribute(
        'href',
        `${BASE}/schedule?import=csv`,
      );
      await page.keyboard.press('Escape');
      await expect(notice).toHaveCount(0);
      await expect(toggle).toBeFocused();
    });

    test('"/" opens the filter on its search box, and typing narrows the cards', async ({
      page,
    }) => {
      await open(page);
      await page.keyboard.press('/');
      const box = page.getByRole('searchbox', { name: 'Search tasks' });
      await expect(box).toBeFocused();
      await box.fill('brief');
      await expect(page).toHaveURL(/[?&]q=brief/);
      await expect(page.locator('[data-board2-card="c2"]')).toHaveCount(0);
      await expect(page.locator('[data-board2-card="c1"]')).toBeVisible();
    });

    test('offline: the board says it is showing a saved copy', async ({ page }) => {
      await open(page);
      await page.context().setOffline(true);
      await expect(page.getByText(/Board is showing your .* copy/)).toBeVisible();
      await expect(page.getByText(/Moves you make now are queued/)).toBeVisible();
      await page.context().setOffline(false);
    });

    for (const theme of [undefined, 'dark'] as const) {
      test(`axe is clean (${theme ?? 'light'})`, async ({ page }, testInfo) => {
        await open(page, TASKS, theme);
        await expectNoA11yViolations(page, testInfo);
      });
    }
  });

  for (const width of [1440, 1280, 1024]) {
    test(`the toolbar fits one row at ${width}, at rest and with filters on`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      await openSprint(page, [SPRINT_ID]);
      const bar = page.getByRole('toolbar', { name: 'Board controls' });
      const fits = async () => {
        await expect(page.getByRole('button', { name: /removed/ })).toBeVisible();
        const over = await bar.evaluate((el) => el.scrollWidth - el.clientWidth);
        expect(over).toBeLessThanOrEqual(0);
        expect((await bar.boundingBox())!.height).toBeLessThanOrEqual(44);
        expect(await scrollsSideways(page)).toBe(false);
      };
      await fits();
      await page.getByRole('button', { name: 'Filter', exact: true }).click();
      await page.getByRole('checkbox', { name: 'Critical only' }).check();
      await page.keyboard.press('Escape');
      await expect(page.getByRole('button', { name: 'Filter, 1 active' })).toBeVisible();
      await expect(page.getByTestId('filter-result')).toBeVisible();
      await fits();
    });
  }

  test.describe('desktop 1280', () => {
    test.use({ viewport: { width: 1280, height: 800 } });
    test('every status fits at 152px or more, with room for six and for a folded Done', async ({
      page,
    }) => {
      await openSprint(page, [SPRINT_ID]);
      const heads = page.locator('[data-testid^="board2-colhead-"]');
      for (const h of await heads.all()) {
        expect((await h.boundingBox())!.width).toBeGreaterThanOrEqual(152);
      }
      expect(await scrollsSideways(page)).toBe(false);
      expect((await page.getByRole('toolbar').boundingBox())!.height).toBeLessThanOrEqual(44);
      // The product has five board statuses today, so lay out more on the real grid.
      const overflow = (template: string) =>
        page.getByRole('group', { name: 'Columns' }).evaluate((el, t) => {
          el.style.gridTemplateColumns = t;
          return el.scrollWidth - el.clientWidth;
        }, template);
      const floor = (n: number) => Array(n).fill('minmax(152px, 1fr)').join(' ');
      expect(await overflow(floor(6))).toBeLessThanOrEqual(0);
      expect(await overflow(`${floor(6)} 60px`)).toBeLessThanOrEqual(0);
    });
  });

  test.describe('desktop 1024', () => {
    test.use({ viewport: { width: 1024, height: 768 } });
    test('four columns still fit with no horizontal scroll', async ({ page }) => {
      await open(page);
      await expect(page.getByTestId('board2-colhead-COMPLETE')).toBeVisible();
      const over = await page.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth,
      );
      expect(over).toBe(false);
    });
  });

  test.describe('phone', () => {
    test.use({ viewport: { width: 390, height: 844 } });
    test('status pills are a 44px tablist showing one column at a time', async ({ page }) => {
      await open(page);
      const tabs = page.getByRole('tablist', { name: 'Status' }).getByRole('tab');
      await expect(tabs).toHaveCount(4);
      for (let i = 0; i < 4; i++) {
        expect((await tabs.nth(i).boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);
      }
      for (const control of [
        page.getByRole('combobox', { name: 'Lane' }),
        page.getByRole('button', { name: 'Filter', exact: true }),
      ]) {
        expect((await control.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);
      }
      await expect(page.getByText('Write brief')).toBeVisible();
      await tabs.nth(1).click();
      await expect(page.getByText('Interview users')).toBeVisible();
      await expect(page.getByText('Write brief')).toHaveCount(0);
    });
    test('the sprint, Filter and options share the first row; options hold the rest', async ({
      page,
    }, testInfo) => {
      await openSprint(page, [SPRINT_ID]);
      const y = async (name: string | RegExp) =>
        (await page.getByRole('button', { name, exact: true }).boundingBox())!.y;
      expect(await y('Filter')).toBe(await y('Sprint 14'));
      expect(await y('Board options')).toBe(await y('Sprint 14'));
      await page.getByRole('button', { name: 'Board options' }).click();
      const sheet = page.getByRole('dialog', { name: 'Board options' });
      for (const b of await sheet.getByRole('button').all()) {
        expect((await b.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      }
      await expect(sheet.getByRole('button', { name: 'Backlog · empty' })).toHaveAttribute(
        'aria-disabled',
        'true',
      );
      await expectNoA11yViolations(page, testInfo);
      await sheet.getByRole('button', { name: 'Collapse all phases' }).click();
      await expect(sheet).toHaveCount(0);
      await expect(page.getByText('Write brief')).toHaveCount(0);
      await page.getByRole('button', { name: /Discovery/ }).click();
      await expect(page.getByText('Write brief')).toBeVisible();
    });

    test('the first view of a sprint opens its card as a sheet', async ({ page }) => {
      await openSprint(page);
      const sheet = page.getByRole('dialog', { name: 'Sprint 14 details' });
      await expect(sheet).toBeVisible();
      await sheet.getByRole('button', { name: 'Close Sprint 14 details' }).click();
      await expect(sheet).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Sprint 14', exact: true })).toBeFocused();
    });

    test('Move to… moves a card by touch and the write is the same PATCH', async ({ page }) => {
      const store = await open(page);
      const move = page.getByRole('button', { name: 'Move Write brief to…' });
      expect((await move.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);
      await move.click();
      const list = page.getByRole('list', { name: 'Move Write brief to' });
      for (const b of await list.getByRole('button').all()) {
        expect((await b.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);
      }
      await list.getByRole('button', { name: 'In Progress' }).click();
      await expect.poll(() => store.patches.length).toBe(1);
      expect(store.patches[0]).toMatchObject({ status: 'IN_PROGRESS' });
      await expect(page.getByRole('status').filter({ hasText: 'Moved Write brief' })).toBeVisible();
    });

    test('a move made offline is queued, then syncs once on reconnect', async ({ page }) => {
      const store = await open(page);
      await expect(page.getByText('Write brief')).toBeVisible();
      await page.context().setOffline(true);
      await expect(page.getByText(/Moves you make now are queued/)).toBeVisible();
      await page.getByRole('button', { name: 'Move Write brief to…' }).click();
      await page
        .getByRole('list', { name: 'Move Write brief to' })
        .getByRole('button', { name: 'In Progress' })
        .click();
      // Queued: nothing reached the server while offline.
      expect(store.patches.length).toBe(0);
      await page.context().setOffline(false);
      await expect.poll(() => store.patches.length, { timeout: 10_000 }).toBe(1);
      expect(store.patches[0]).toMatchObject({ status: 'IN_PROGRESS' });
    });

    for (const theme of [undefined, 'dark'] as const) {
      test(`axe is clean on the phone layout (${theme ?? 'light'})`, async ({ page }, testInfo) => {
        await open(page, TASKS, theme);
        await expect(page.getByRole('tablist', { name: 'Status' })).toBeVisible();
        await expectNoA11yViolations(page, testInfo);
      });
    }
  });
});
