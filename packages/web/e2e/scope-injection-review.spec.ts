/**
 * Sprint scope-injection approve-gate E2E (#881 / ADR-0102).
 *
 * Golden path: an injected task is flagged pending → the board banner shows the
 * pending line + a Review button for a team-owned actor (ADMIN) → opening the
 * review slide-over and accepting the item POSTs the accept endpoint.
 * Plus the empty-state of the review panel.
 *
 * Role is ADMIN (300) so the render-gate (useCanManageScope) lets the affordance
 * appear; the server is the real gate.
 */
import { test, expect } from './fixtures/coverage';
import { setupApiMocks, setupAuth, setupCatchAll } from './fixtures';
import { pinShellV1 } from './fixtures/shell-pin';

const PROJECT_ID = 'e2e-scope-0000-0000-0000-000000000881';
const BASE_URL = `/projects/${PROJECT_ID}/board`;

const PROJECT_FIXTURE = {
  id: PROJECT_ID,
  name: 'Scope Injection E2E',
  description: '',
  start_date: '2026-01-01',
  calendar: 'default',
  agile_features: true,
  methodology: 'AGILE' as const,
};

const PROJECT_DETAIL = {
  ...PROJECT_FIXTURE,
  server_version: 1,
  calendar: null,
  estimation_mode: 'open',
};

const ACTIVE_SPRINT = {
  id: 'sp-active',
  server_version: 1,
  short_id: 'BEEF',
  short_id_display: 'SP-BEEF',
  qualified_id: 'SP-BEEF',
  name: 'Iteration 14',
  goal: 'Ship the approve-gate',
  notes: '',
  start_date: '2026-04-01',
  finish_date: '2026-04-14',
  state: 'ACTIVE',
  target_milestone: null,
  target_milestone_detail: null,
  capacity_points: 40,
  committed_points: 30,
  committed_task_count: 6,
  pending_count: 1,
  completed_points: 10,
  completed_task_count: 2,
  completion_ratio_points: 0.33,
  completion_ratio_tasks: 0.33,
  activated_at: '2026-04-01T00:00:00Z',
  closed_at: null,
  created_at: '2026-04-01T00:00:00Z',
  updated_at: '2026-04-04T12:00:00Z',
};

const PHASE = {
  id: 'ph1',
  wbs_path: '1',
  name: 'Delivery',
  early_start: '2026-04-01',
  early_finish: '2026-04-14',
  planned_start: '2026-04-01',
  duration: 14,
  percent_complete: 0,
  is_critical: false,
  is_milestone: false,
  is_summary: true,
  parent_id: null,
  status: 'IN_PROGRESS',
  total_float: null,
};

const PENDING_TASK = {
  id: 'tk-pending',
  wbs_path: '1.1',
  name: 'Urgent hotfix',
  early_start: '2026-04-05',
  early_finish: '2026-04-07',
  planned_start: '2026-04-05',
  duration: 2,
  percent_complete: 0,
  is_critical: false,
  is_milestone: false,
  is_summary: false,
  parent_id: 'ph1',
  status: 'NOT_STARTED',
  total_float: null,
  sprint: ACTIVE_SPRINT.id,
  sprint_pending: true,
  sprint_scope_changes: [
    {
      id: 'sc-1',
      item_name: 'Urgent hotfix',
      added_by_name: 'PM',
      added_at: '2026-04-05T09:00:00Z',
      goal_impact: false,
      status: 'pending',
    },
  ],
};

async function setupRoutes(page: import('@playwright/test').Page) {
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, {
    projects: [PROJECT_FIXTURE],
    projectId: PROJECT_ID,
    tasks: [PHASE, PENDING_TASK],
    members: [{ id: 'mem-1', role: 300 }],
  });
  await page.route(`**/api/v1/projects/${PROJECT_ID}/`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(PROJECT_DETAIL),
    }),
  );
  await page.route(`**/api/v1/projects/${PROJECT_ID}/members/**`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify([{ id: 'mem-1', role: 300 }]),
    }),
  );
  await page.route(`**/api/v1/projects/${PROJECT_ID}/sprints/**`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ count: 1, next: null, previous: null, results: [ACTIVE_SPRINT] }),
    }),
  );
  await page.route(/\/api\/v1\/sprints\/.*\/burndown\//, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ sprint: ACTIVE_SPRINT, snapshots: [] }),
    }),
  );
  await page.route(`**/api/v1/projects/${PROJECT_ID}/velocity/`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        sprints: [],
        rolling_avg_points: null,
        rolling_stdev_points: null,
        forecast_range_low: null,
        forecast_range_high: null,
        rolling_avg_tasks: null,
        rolling_stdev_tasks: null,
        team_velocity_per_day: null,
      }),
    }),
  );
  await page.route('**/api/v1/me/active-sprints/', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }),
  );
}

/** `GET /sprints/{id}/scope-changes/`, which the shell v2 sprint line's chips are counted from. */
async function mockScopeChanges(page: import('@playwright/test').Page, events: unknown[]) {
  await page.route('**/api/v1/sprints/sp-active/scope-changes/', (route) =>
    route.fulfill({
      json: {
        summary: {
          points_added: 0,
          points_removed: 0,
          added_mid_sprint_count: events.length,
          pending_slip_count: 0,
          total: events.length,
        },
        events,
      },
    }),
  );
}

const PENDING_EVENT = {
  id: 'sc-1',
  kind: 'injection',
  item_name: 'Urgent hotfix',
  story_points: 3,
  added_by_name: 'PM',
  added_at: '2026-04-05T09:00:00Z',
  goal_impact: false,
  status: 'pending',
};

test.describe('Sprint scope-injection approve-gate (#881 / ADR-0102)', () => {
  test('golden path: pending chip → sprint card → accept POSTs the accept endpoint', async ({
    page,
  }) => {
    await setupRoutes(page);

    let acceptHit = false;
    await page.route('**/api/v1/scope-changes/sc-1/accept/', (route) => {
      acceptHit = true;
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          id: 'sc-1',
          task: 'tk-pending',
          sprint: 'sp-active',
          item_name: 'Urgent hotfix',
          status: 'accepted',
          goal_impact: false,
          added_at: '2026-04-05T09:00:00Z',
          pending_count: 0,
        }),
      });
    });

    await mockScopeChanges(page, [PENDING_EVENT]);
    await page.goto(BASE_URL);

    // The sprint line's chip says what is waiting and opens the sprint card on it.
    await page.getByRole('button', { name: /\+1\s*pending/ }).click();
    const card = page.getByRole('dialog', { name: 'Iteration 14 details' });
    await expect(card).toBeVisible();
    await card.getByRole('button', { name: 'Accept Urgent hotfix' }).click();

    await expect.poll(() => acceptHit).toBe(true);
  });

  test('non-facet Member taps the pending chip → self-explanatory disclosure, no accept/reject (#1472)', async ({
    page,
  }) => {
    await setupRoutes(page);
    // Re-cast the viewer as a plain Member (100): the banner Review affordance
    // is gated off for her (useCanManageScope), so the pending chip is her only
    // reachable touchpoint — exactly the "signal I can't act on" this fixes.
    await page.route(`**/api/v1/projects/${PROJECT_ID}/members/**`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([{ id: 'mem-1', role: 100 }]),
      }),
    );

    await mockScopeChanges(page, [PENDING_EVENT]);
    await page.goto(BASE_URL);

    // A Member starts on "Mine"; the injected task is unassigned, so clear it to reveal it.
    // At this width the chip itself is folded into "+1 more", so clear through the toolbar.
    await page.getByRole('button', { name: 'Clear all' }).click();
    await expect(page.getByText('Urgent hotfix').first()).toBeVisible();

    // No decide control for a Member on the sprint card.
    await page.getByRole('button', { name: /\+1\s*pending/ }).click();
    const sprintCard = page.getByRole('dialog', { name: 'Iteration 14 details' });
    await expect(
      sprintCard.getByRole('listitem').filter({ hasText: 'Urgent hotfix' }),
    ).toBeVisible();
    await expect(sprintCard.getByRole('button', { name: /^(Accept|Reject) / })).toHaveCount(0);
    await page.keyboard.press('Escape');

    // The pending chip is now an interactive disclosure trigger.
    const chip = page.getByRole('button', { name: /Pending acceptance\. What does this mean\?/ });
    await expect(chip.first()).toBeVisible();
    await expect(chip.first()).toHaveAttribute('aria-expanded', 'false');

    // Tapping it opens a plain-language explanation — not a dead control.
    await chip.first().click();
    const note = page.getByRole('note', { name: /Pending acceptance — explanation/ });
    await expect(note).toBeVisible();
    await expect(note).toContainText(
      /won't count toward the committed plan until someone on the team/i,
    );
    // No accept/reject capability is granted to the Member — only "Got it".
    await expect(note.getByRole('button')).toHaveText('Got it');

    // "Got it" closes it and returns focus to the chip.
    await note.getByRole('button', { name: 'Got it' }).click();
    await expect(page.getByRole('note')).toHaveCount(0);
    await expect(chip.first()).toBeFocused();
  });

  // Measures the REAL hit band of the pending chip trigger (its ::before pad) by probing
  // elementFromPoint along each axis, so a wrong inset fails here and not just in a class
  // string assertion (#3509). The `bordered` prop exists because the 1px border shifts the
  // pad's containing block; this proves the 44px floor actually holds at both densities.
  for (const [label, density] of [
    ['full density', 'comfortable'],
    ['compact density (icon-only chip)', 'compact'],
  ] as const) {
    test(`pending chip hit band is >= 44px square — ${label} (#3509)`, async ({ page }) => {
      // v1 only: the tappable card chip. Shell v2's card says "Pending acceptance" as plain
      // text; its tap target is the sprint line's chip, measured below.
      await pinShellV1(page);
      await page.addInitScript((d) => localStorage.setItem('trueppm.board.density', d), density);
      await setupRoutes(page);
      await page.route(`**/api/v1/projects/${PROJECT_ID}/members/**`, (route) =>
        route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify([{ id: 'mem-1', role: 100 }]),
        }),
      );
      await page.goto(BASE_URL);
      const myTasks = page.getByRole('button', { name: 'My tasks' });
      if ((await myTasks.getAttribute('aria-pressed')) === 'true') await myTasks.click();
      const chip = page
        .getByRole('button', { name: /Pending acceptance\. What does this mean\?/ })
        .first();
      await chip.scrollIntoViewIfNeeded();
      await expect(chip).toBeVisible();

      const band = await chip.evaluate((el) => {
        const r = el.getBoundingClientRect();
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        const hits = (x: number, y: number) => document.elementFromPoint(x, y) === el;
        // 1px scan: exact only because the trigger boxes and pads are whole-pixel; a fractional
        // box would quantize by +-1 against the 44px floor (bisection would be needed then).
        let up = 0;
        let down = 0;
        let left = 0;
        let right = 0;
        while (hits(cx, cy - up - 1)) up++;
        while (hits(cx, cy + down + 1)) down++;
        while (hits(cx - left - 1, cy)) left++;
        while (hits(cx + right + 1, cy)) right++;
        return { w: left + right + 1, h: up + down + 1, boxW: r.width, boxH: r.height };
      });
      console.log(`[3509] ${label}: hit band ${band.w}x${band.h} (box ${band.boxW}x${band.boxH})`);
      expect(band.w).toBeGreaterThanOrEqual(44);
      expect(band.h).toBeGreaterThanOrEqual(44);
    });
  }

  test('the sprint card lists a recorded removal and a reverted removal (#5282)', async ({
    page,
  }) => {
    await setupRoutes(page);
    await page.route('**/api/v1/sprints/sp-active/scope-changes/', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          summary: {
            points_added: 3,
            points_removed: 5,
            added_mid_sprint_count: 1,
            pending_slip_count: 0,
            total: 3,
          },
          events: [
            {
              id: 'sc-1',
              kind: 'injection',
              item_name: 'Urgent hotfix',
              story_points: 3,
              added_by_name: 'PM',
              added_at: '2026-04-05T09:00:00Z',
              goal_impact: false,
              status: 'pending',
            },
            {
              id: 'sc-2',
              kind: 'removal',
              item_name: 'Retired report',
              story_points: null,
              points: 5,
              added_by_name: 'PM',
              added_at: '2026-04-06T09:00:00Z',
              goal_impact: false,
              status: 'recorded',
            },
            {
              id: 'sc-3',
              kind: 'removal',
              item_name: 'Deleted by mistake',
              story_points: null,
              points: 2,
              added_by_name: 'PM',
              added_at: '2026-04-06T10:00:00Z',
              goal_impact: false,
              status: 'reverted',
            },
          ],
        }),
      }),
    );

    await page.goto(BASE_URL);
    await page.getByRole('button', { name: /1\s*removed/ }).click();

    const card = page.getByRole('dialog', { name: 'Iteration 14 details' });
    await expect(card).toBeVisible();
    const removed = card.getByRole('listitem').filter({ hasText: 'Retired report' });
    await expect(removed).toContainText('Removed');
    await expect(removed).toContainText('5 pts');
    const reverted = card.getByRole('listitem').filter({ hasText: 'Deleted by mistake' });
    await expect(reverted).toContainText('Reverted');
    // A reverted row carries no points: it counts toward neither side.
    await expect(reverted).not.toContainText('pts');
  });

  test('the sprint card tells an admin override from a team decision', async ({ page }) => {
    await setupRoutes(page);
    const decided = (id: string, item_name: string, over: Record<string, unknown>) => ({
      id,
      kind: 'injection',
      item_name,
      story_points: 3,
      added_by_name: 'PM',
      added_at: '2026-04-05T09:00:00Z',
      goal_impact: false,
      status: 'accepted',
      decided_at: '2026-04-06T09:00:00Z',
      ...over,
    });
    await page.route('**/api/v1/sprints/sp-active/scope-changes/', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          summary: {
            points_added: 9,
            points_removed: 0,
            added_mid_sprint_count: 3,
            pending_slip_count: 0,
            total: 3,
          },
          events: [
            decided('sc-1', 'Hotfix', {
              decided_by_name: 'Dana Lee',
              decided_via: 'admin_override',
            }),
            decided('sc-2', 'Import retry', { decided_by_name: 'Sam Ortiz', decided_via: 'team' }),
            // Decided before the capacity was recorded.
            decided('sc-3', 'Old addition', { decided_by_name: 'Ada Kim', decided_via: null }),
          ],
        }),
      }),
    );

    await page.goto(BASE_URL);
    await page.getByRole('button', { name: /\+3\s*added/ }).click();

    const drawer = page.getByRole('dialog', { name: 'Iteration 14 details' });
    const row = (name: string) => drawer.getByRole('listitem').filter({ hasText: name });
    await expect(row('Hotfix')).toContainText('Decided by Dana Lee as an admin override');
    await expect(row('Import retry')).toContainText('Decided by Sam Ortiz for the team');
    await expect(row('Old addition')).toContainText(
      'Decided by Ada Kim (team or admin not recorded)',
    );
    await expect(row('Old addition')).not.toContainText(/override|for the team/);
  });

  test('empty state: panel with no pending items shows the all-clear message', async ({ page }) => {
    await setupRoutes(page);
    // Re-route the sprint + tasks so nothing is pending.
    await page.route(`**/api/v1/projects/${PROJECT_ID}/sprints/**`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          count: 1,
          next: null,
          previous: null,
          results: [{ ...ACTIVE_SPRINT, pending_count: 0 }],
        }),
      }),
    );

    await mockScopeChanges(page, []);
    await page.goto(BASE_URL);
    // With nothing pending the sprint line carries no scope chip.
    const line = page.getByTestId('board2-sprint-line');
    await expect(line.getByRole('button', { name: 'Iteration 14', exact: true })).toBeVisible();
    await expect(line.getByRole('button', { name: /pending|added|removed/ })).toHaveCount(0);
  });

  // --- touch-target geometry (#1801 backfill) ---

  test('the scope-injection banner dismiss control stays >=44x44px at a 375px viewport', async ({
    page,
  }) => {
    // Rule 228 / WCAG 2.5.5 (#1801): the dismiss × keeps a 44px touch target
    // on phones, compacting to 24px only at `md:` (>=768px). Prior coverage
    // (BoardScopeInjectionBanner.test.tsx) only asserted the className string
    // ('min-h-[44px]' etc.) — this is the real rendered bounding-box geometry
    // at a real phone viewport the issue's own AC named.
    // v1 only: shell v2 has no scope banner to dismiss (its chips are measured below).
    await pinShellV1(page);
    await page.setViewportSize({ width: 375, height: 812 });
    await setupRoutes(page);
    await page.goto(BASE_URL);

    const dismiss = page.getByRole('button', { name: 'Dismiss scope-injection notice' });
    await expect(dismiss).toBeVisible({ timeout: 10_000 });
    const box = await dismiss.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.width).toBeGreaterThanOrEqual(44);
    expect(box!.height).toBeGreaterThanOrEqual(44);
  });

  test('shell v2: the pending chip is at least 44px tall on a phone', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await setupRoutes(page);
    await mockScopeChanges(page, [PENDING_EVENT]);
    await page.goto(BASE_URL);

    const chip = page.getByRole('button', { name: /\+1\s*pending/ });
    await expect(chip).toBeVisible({ timeout: 10_000 });
    const box = (await chip.boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(box.width).toBeGreaterThanOrEqual(24);
  });
});
