/**
 * E2E for the unified Grid view (issue #334 / ADR-0053).
 *
 * Covers the user-visible acceptance criteria from #334:
 * - Single Grid entry; Table and WBS no longer appear as separate top-level views
 * - Mode toggle switches between Flat / Outline / Grouped without route change
 * - Last-used mode persists across reloads (localStorage per project)
 * - Group-by selector visible only in Grouped mode
 * - Data continuity — same task names visible across modes
 * - Legacy /wbs and /list URLs redirect to /grid
 *
 * The deep edit/keyboard-drag flows of Outline mode are covered by the vitest
 * unit suite (jsdom does not exercise @dnd-kit drag at e2e fidelity reliably).
 */
import { test, expect } from './fixtures/coverage';
import { setupCatchAll } from './fixtures';

const FIXTURE_PROJECT_ID = 'e2e-grid-00000000-0000-0000-0000-000000000334';
const BASE_URL = `/projects/${FIXTURE_PROJECT_ID}`;

const FIXTURE_PROJECTS = [
  {
    id: FIXTURE_PROJECT_ID,
    name: 'Grid View Project',
    description: '',
    start_date: '2026-04-01',
    calendar: 'default',
  },
];

const PHASE_TASK = {
  id: 'p1', wbs_path: '1', name: 'Discovery',
  early_start: '2026-04-05', early_finish: '2026-04-30',
  planned_start: '2026-04-05',
  duration: 20, percent_complete: 50, is_critical: false,
  is_milestone: false, is_summary: true, parent_id: null,
  status: 'IN_PROGRESS', total_float: null,
  predecessor_count: 0, is_blocked: false,
  linked_risks_count: 0, linked_risks_max_severity: null,
};

const LEAF_TASK = {
  id: 't1', wbs_path: '1.1', name: 'Stakeholder interviews',
  early_start: '2026-04-07', early_finish: '2026-04-14',
  planned_start: '2026-04-07',
  duration: 7, percent_complete: 30, is_critical: false,
  is_milestone: false, is_summary: false, parent_id: 'p1',
  status: 'IN_PROGRESS',
  total_float: 5,
  predecessor_count: 0, is_blocked: false,
  linked_risks_count: 0, linked_risks_max_severity: null,
  readiness: 'ready',
};

async function setup(page: import('@playwright/test').Page) {
  await page.addInitScript(() => {
    localStorage.setItem(
      'trueppm-auth',
      JSON.stringify({
        state: { accessToken: 'e2e-token', refreshToken: 'e2e-refresh', isAuthenticated: true },
        version: 0,
      }),
    );
  });

  const tasks = [PHASE_TASK, LEAF_TASK];

  // Catch-all FIRST so an unmocked endpoint returns a typed 404 instead of
  // falling through and 401ing, which trips the token-refresh session
  // teardown and races the page render (#2366). Routes below win.
  await setupCatchAll(page);

  await page.route('**/api/v1/projects/', (route) =>
    route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ count: 1, next: null, previous: null, results: FIXTURE_PROJECTS }),
    }),
  );
  // Project detail with HYBRID methodology — defaults Grid to Outline mode.
  await page.route(`**/api/v1/projects/${FIXTURE_PROJECT_ID}/`, (route) =>
    route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({
        id: FIXTURE_PROJECT_ID, name: 'Grid View Project',
        methodology: 'HYBRID', agile_features: false,
        start_date: '2026-04-01',
        // The Grid's write gate since #3034 (ADR-0773 §(d)): the server's
        // `can_author`, not the role ordinal. Without it "+ Task" is correctly
        // absent and this spec's layout assertions have nothing to measure.
        can_author: true,
      }),
    }),
  );
  await page.route('**/api/v1/projects/*/presence/', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) }),
  );
  await page.route('**/api/v1/projects/*/status-summary/', (route) =>
    route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({
        task_count: tasks.length, health_band: 'on_track', monte_carlo_p80: null,
        at_risk_count: 0, critical_count: 0, at_risk_tasks: [], critical_tasks: [],
        last_saved: null, recalculated_at: null,
      }),
    }),
  );
  await page.route(`**/api/v1/projects/${FIXTURE_PROJECT_ID}/sprints/`, (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ count: 0, next: null, previous: null, results: [] }) }),
  );
  await page.route('**/api/v1/tasks/**', (route) =>
    route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ count: tasks.length, next: null, previous: null, results: tasks }),
    }),
  );
  await page.route('**/api/v1/dependencies/**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ count: 0, next: null, previous: null, results: [] }) }),
  );
  // Current-user role (#2145): the Grid gates its create/select/delete controls
  // on Member+; without this the ?self=true query 404s and the pessimistic gate
  // hides "+ Task" and the select box. Return an Admin (300) self-membership.
  await page.route('**/api/v1/projects/*/members/**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: route.request().url().includes('self=true')
        ? JSON.stringify([{ id: 'mem-self', role: 300, role_label: 'Project Manager' }])
        : JSON.stringify({ count: 1, next: null, previous: null, results: [{ id: 'mem-self', role: 300, role_label: 'Project Manager' }] }),
    }),
  );
}

test.describe('Grid view mode switching (#334)', () => {
  test('Outline mode is the default for HYBRID methodology', async ({ page }) => {
    await setup(page);
    await page.goto(`${BASE_URL}/grid`);
    await expect(page.getByRole('treegrid', { name: 'Outline task tree' }))
      .toBeVisible({ timeout: 10_000 });
  });

  test('mode toggle switches Outline → Flat → Grouped without changing the URL', async ({ page }) => {
    await setup(page);
    await page.goto(`${BASE_URL}/grid`);
    await expect(page.getByRole('treegrid', { name: 'Outline task tree' })).toBeVisible({ timeout: 10_000 });

    await page.getByRole('button', { name: 'Flat list' }).click();
    await expect(page.getByRole('grid', { name: 'Item list' })).toBeVisible();
    await expect(page).toHaveURL(/\/grid$/);

    await page.getByRole('button', { name: 'Grouped' }).click();
    await expect(page.getByLabel('Group by dimension')).toBeVisible();
    await expect(page).toHaveURL(/\/grid$/);
  });

  test('selected mode persists across reloads (per-project localStorage)', async ({ page }) => {
    await setup(page);
    await page.goto(`${BASE_URL}/grid`);
    await page.getByRole('button', { name: 'Flat list' }).click();
    await expect(page.getByRole('grid', { name: 'Item list' })).toBeVisible();

    await page.reload();
    // Flat mode (role="grid") should be active again, NOT the methodology default Outline.
    await expect(page.getByRole('grid', { name: 'Item list' })).toBeVisible({ timeout: 10_000 });
    await expect(page.getByRole('button', { name: 'Flat list' })).toHaveAttribute('aria-pressed', 'true');
  });

  test('legacy /wbs URL redirects to /grid (Outline mode)', async ({ page }) => {
    await setup(page);
    await page.goto(`${BASE_URL}/wbs`);
    await expect(page).toHaveURL(/\/grid$/, { timeout: 10_000 });
    await expect(page.getByRole('treegrid', { name: 'Outline task tree' })).toBeVisible();
  });

  test('legacy /list URL redirects to /grid', async ({ page }) => {
    await setup(page);
    await page.goto(`${BASE_URL}/list`);
    await expect(page).toHaveURL(/\/grid$/, { timeout: 10_000 });
  });

});

test.describe('Grid view responsive layout (#1701)', () => {
  const PHONE = { width: 390, height: 844 };

  test('Outline grid reflows to a legible two-line card on a phone (no clipped columns)', async ({ page }) => {
    await page.setViewportSize(PHONE);
    await setup(page);
    await page.goto(`${BASE_URL}/grid`);

    const tree = page.getByRole('treegrid', { name: 'Outline task tree' });
    await expect(tree).toBeVisible({ timeout: 10_000 });

    // Both card lines render: name (line 1) and dates + duration (line 2).
    await expect(page.getByText('Stakeholder interviews')).toBeVisible();
    await expect(page.getByText('7d')).toBeVisible();
    // The date-range separator is mobile-only — its presence proves line 2 rendered.
    await expect(page.getByText('→').first()).toBeVisible();

    // The desktop column-header row (with the "Predecessors" label) is hidden < md.
    await expect(page.getByText('Predecessors')).not.toBeVisible();

    // The row content fits the viewport — no horizontal overflow of the scroll
    // container (the pre-fix bug was ~744px of fixed columns overflowing a phone).
    const overflow = await tree.evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(overflow).toBeLessThanOrEqual(1);
    const bodyOverflow = await page.evaluate(
      () => document.body.scrollWidth - document.documentElement.clientWidth,
    );
    expect(bodyOverflow).toBeLessThanOrEqual(1);
  });

  test('Flat grid also fits a phone without horizontal overflow', async ({ page }) => {
    await page.setViewportSize(PHONE);
    // Preseed Flat mode so the page renders Flat directly — avoids a second
    // navigation/click, which deterministically trips the documented auth flake
    // (session-expired modal) at this depth.
    await page.addInitScript((projectId) => {
      localStorage.setItem(`trueppm.grid.mode.${projectId}.v1`, 'flat');
    }, FIXTURE_PROJECT_ID);
    await setup(page);
    await page.goto(`${BASE_URL}/grid`);

    const grid = page.getByRole('grid', { name: 'Item list' });
    await expect(grid).toBeVisible({ timeout: 10_000 });
    await expect(page.getByText('Stakeholder interviews')).toBeVisible();

    const overflow = await grid.evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(overflow).toBeLessThanOrEqual(1);
  });

  for (const width of [320, 360, 390]) {
    test(`toolbar does not overlap the list at ${width}px (#1708, #1710)`, async ({ page }) => {
      // 320px is the narrowest supported width — the toolbar wraps to multiple
      // rows here. The pre-fix bug clamped the wrapping toolbar to a fixed `h-9`,
      // so the wrapped rows overflowed the box and rendered on top of the first
      // task row (the "+ Task"/"CSV" controls overlapping the list).
      await page.setViewportSize({ width, height: 800 });
      await setup(page);
      await page.goto(`${BASE_URL}/grid`);

      const tree = page.getByRole('treegrid', { name: 'Outline task tree' });
      await expect(tree).toBeVisible({ timeout: 10_000 });

      // The bottom-most toolbar control (the overflow trigger) must sit fully above
      // the first task row — no vertical overlap.
      const triggerBottom = await page
        .getByRole('button', { name: 'Grid secondary controls' })
        .evaluate((el) => el.getBoundingClientRect().bottom);
      const firstRowTop = await tree
        .getByRole('row')
        .first()
        .evaluate((el) => el.getBoundingClientRect().top);
      expect(firstRowTop).toBeGreaterThanOrEqual(triggerBottom - 1);

      // Search takes its own full-width row on mobile — the placeholder is legible,
      // not squeezed to an icon-only sliver sharing the mode-toggle row.
      await expect(page.getByPlaceholder('Search tasks…')).toBeVisible();

      // #1710: secondary controls live in the overflow menu below md.
      await expect(page.getByRole('button', { name: 'Export tasks as CSV' })).toHaveCount(0);
      await page.getByRole('button', { name: 'Grid secondary controls' }).click();
      await expect(page.getByRole('menuitem', { name: 'Export tasks as CSV' })).toBeVisible();
      await expect(page.getByRole('menuitem', { name: 'Expand all' })).toBeVisible();
    });
  }

  test('overflow menu selects every row in flat mode (#1710)', async ({ page }) => {
    await page.setViewportSize(PHONE);
    await page.addInitScript((projectId) => {
      localStorage.setItem(`trueppm.grid.mode.${projectId}.v1`, 'flat');
    }, FIXTURE_PROJECT_ID);
    await setup(page);
    await page.goto(`${BASE_URL}/grid`);
    await expect(page.getByRole('grid', { name: 'Item list' })).toBeVisible({ timeout: 10_000 });

    await page.getByRole('button', { name: 'Grid secondary controls' }).click();
    await page.getByRole('menuitemcheckbox', { name: 'Select all tasks' }).click();
    await expect(page.getByText('2 selected')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Delete', exact: true })).toBeVisible();
  });

  test('overflow menu adds a child of the selected outline row (#1710)', async ({ page }) => {
    await page.setViewportSize(PHONE);
    await setup(page);
    await page.goto(`${BASE_URL}/grid`);
    const tree = page.getByRole('treegrid', { name: 'Outline task tree' });
    await expect(tree).toBeVisible({ timeout: 10_000 });

    await tree.getByText('Stakeholder interviews').click();
    await page.getByRole('button', { name: 'Grid secondary controls' }).click();
    await page.getByRole('menuitem', { name: 'Add child task' }).click();
    await expect(page.getByRole('dialog')).toBeVisible();
  });
});

async function openGridFlat(page: import('@playwright/test').Page) {
  await setup(page);
  await page.goto(`${BASE_URL}/grid`);
  await page.getByRole('button', { name: 'Flat list' }).click();
  await expect(page.getByRole('grid', { name: 'Item list' })).toBeVisible({ timeout: 10_000 });
}

async function armTheStrip(page: import('@playwright/test').Page) {
  await openGridFlat(page);
  await page.getByLabel('Select all tasks').check();
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  const strip = page.getByRole('alertdialog');
  await expect(strip).toBeVisible();
  return { strip, bar: page.getByTestId('confirm-delete-shrink-bar') };
}

test.describe('bulk-delete confirm strip — pausable dwell (#3394)', () => {
  /**
   * The strip is `role="alertdialog"`, focuses Confirm on mount, and declines the
   * delete after 5s. #3394 made that dwell pause on hover and on focus the USER
   * moved into it, while deliberately leaving the mount autofocus outside the pause.
   *
   * **These assert the shrink-BAR, not just "still visible", and that is the whole
   * point.** A first draft asserted only that the strip survived 6s of hover, and it
   * passed against the pre-fix build — because the pre-fix effect listed the inline
   * `onCancel` in its dependency array, so background polling re-armed the timer and
   * the strip never expired for an unrelated reason. "Still there after the dwell" is
   * exactly the trivially-passing shape rule 378(d) warns about, and here it really
   * did pass on a broken build. The bar's computed `animation-play-state` cannot: the
   * element does not exist before this change, and only the pause writes `paused` to it.
   *
   * Browser-only by necessity — jsdom has no layout for `:hover` and no CSS animation
   * to read a play state from. The behavioral half lives in `ConfirmDeleteStrip.test.tsx`.
   */
  const playState = (bar: import('@playwright/test').Locator) =>
    bar.evaluate((el) => getComputedStyle(el).animationPlayState);

  // Releasing the pause remounts the bar (its `key` bumps, ConfirmDeleteStrip.tsx), so a
  // single read taken in that window lands on a detached node and gets '' back. Poll:
  // each attempt re-resolves the locator, and it still fails if the bar never runs.
  const expectRunning = (bar: import('@playwright/test').Locator) =>
    expect.poll(() => playState(bar), { message: 'the shrink bar should be running' }).toBe('running');

  test('auto-cancels after the dwell when left alone, despite focusing itself', async ({ page }) => {
    const { strip, bar } = await armTheStrip(page);
    // Confirm really does hold focus — so this also proves the mount autofocus is
    // outside the pause, not merely that some timer somewhere fired.
    await expect(page.getByRole('button', { name: 'Confirm delete', exact: true })).toBeFocused();
    // Park the pointer well away: `click()` leaves it over the Delete button, which
    // the strip then renders on top of, and hover alone would hold the pause.
    await page.mouse.move(0, 0);
    await expectRunning(bar);
    await expect(strip).toBeHidden({ timeout: 8_000 });
  });

  test('hovering suspends the countdown and stops the bar draining', async ({ page }) => {
    const { strip, bar } = await armTheStrip(page);
    await strip.hover();
    expect(await playState(bar)).toBe('paused');
    await page.waitForTimeout(6_000);
    await expect(strip).toBeVisible();
    expect(await playState(bar)).toBe('paused');

    await page.mouse.move(0, 0);
    await expectRunning(bar);
    await expect(strip).toBeHidden({ timeout: 8_000 });
  });

  test('focus the user moved into the strip suspends the countdown', async ({ page }) => {
    const { strip, bar } = await armTheStrip(page);
    // Pointer away first, or hover is what holds the pause and this asserts nothing.
    await page.mouse.move(0, 0);
    // Tab from the autofocused Confirm to Cancel — a focusin the component did not
    // make, which is the whole discriminator.
    await page.keyboard.press('Tab');
    await expect(page.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();
    expect(await playState(bar)).toBe('paused');
    await page.waitForTimeout(6_000);
    await expect(strip).toBeVisible();
    // …and the control is still there to be used, which is the point of the pause.
    await expect(page.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();
  });
});

// Data continuity across modes (acceptance criterion in #334) is covered by
// GridView.test.tsx — its mock-data path verifies the same task names render
// in Flat / Outline / Grouped without resorting to a deep multi-step e2e
// flow. Three sequential navigations at this depth deterministically land on
// the login page (documented auth flake; same as wave3-task-form-modal).

test.describe('bulk-delete confirm strip — target size (#3446)', () => {
  /**
   * Confirm and Cancel are 28px boxes in a fixed 36px toolbar row. Web rule 5 is a
   * 44×44 floor at every breakpoint with no desktop carve-out, and the row cannot
   * grow — a taller confirm row makes the whole toolbar jump 8px every time the
   * strip arms. So the 44px is a transparent `before:` pad (rule 253(c)), and these
   * assert **the hit area**, not the rendered box or the class list.
   *
   * The measurement is a 1px `elementFromPoint` scan through the column the button
   * sits in: the run of y-values that resolve to that button IS the hit area, pads
   * and stacking order included, and it is the only thing here that would have read
   * 28 before this change. `getComputedStyle(el, '::before')` cannot substitute — it
   * reports the declared inset and knows nothing about whether the ChipStrip below
   * paints over the overhang and takes the taps back.
   */
  async function hitBandHeight(
    page: import('@playwright/test').Page,
    button: import('@playwright/test').Locator,
    label: string,
  ) {
    const box = await button.boundingBox();
    expect(box).not.toBeNull();
    if (!box) throw new Error('no box');
    return page.evaluate(
      ({ x, cy, label: want }) => {
        const hits = (y: number) => {
          const el = document.elementFromPoint(x, y);
          const btn = el instanceof Element ? el.closest('button') : null;
          return !!btn && btn.textContent?.trim() === want;
        };
        if (!hits(cy)) return 0;
        // Bisect to the real edge rather than counting 1px samples. A whole-pixel
        // scan quantizes by ±1 depending on where the row lands on the subpixel
        // grid, which is a 43-or-44 coin flip against a floor of 44 — a latent
        // flake, not a measurement. Each edge converges from INSIDE the band, so
        // the result is a hair short of the truth and is rounded at the assertion.
        const edge = (dir: 1 | -1) => {
          let good = cy;
          let bad = cy + dir * 80;
          for (let i = 0; i < 30; i += 1) {
            const mid = (good + bad) / 2;
            if (hits(mid)) good = mid;
            else bad = mid;
          }
          return good;
        };
        return edge(1) - edge(-1);
      },
      { x: Math.round(box.x + box.width / 2), cy: box.y + box.height / 2, label },
    );
  }

  test('Confirm delete carries a 44px vertical hit area on a 28px box', async ({ page }) => {
    await armTheStrip(page);
    const confirm = page.getByRole('button', { name: 'Confirm delete', exact: true });
    const box = await confirm.boundingBox();
    expect(box).not.toBeNull();
    // Non-vacuity: if the visible box had simply grown to 44 the row would have
    // jumped, which the last test in this block forbids. The pad has to be what is
    // doing the work, so the painted control must still be short.
    expect(box!.height).toBeLessThan(44);
    expect(Math.round(await hitBandHeight(page, confirm, 'Confirm delete'))).toBeGreaterThanOrEqual(44);
  });

  test('Cancel carries the same 44px band, and is already wide enough', async ({ page }) => {
    await armTheStrip(page);
    const cancel = page.getByRole('button', { name: 'Cancel', exact: true });
    const box = await cancel.boundingBox();
    expect(box).not.toBeNull();
    // Cancel is the short label — if any control here were under 44 wide it is this
    // one, which is why the pad is vertical-only rather than a symmetric inset that
    // would overlap the 12px gap to Confirm.
    expect(box!.width).toBeGreaterThanOrEqual(44);
    expect(box!.height).toBeLessThan(44);
    expect(Math.round(await hitBandHeight(page, cancel, 'Cancel'))).toBeGreaterThanOrEqual(44);
  });

  test('the toolbar does not change height when the strip arms and disarms', async ({ page }) => {
    await openGridFlat(page);
    const list = page.getByRole('grid', { name: 'Item list' });
    const before = (await list.boundingBox())!;

    await page.getByLabel('Select all tasks').check();
    await page.getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(page.getByRole('alertdialog')).toBeVisible();
    const armed = (await list.boundingBox())!;
    // The list's top edge is the toolbar's bottom edge — if the confirm row were
    // taller than the idle row, everything below it would shift down by exactly the
    // difference, which is the jump this fix is not allowed to introduce.
    expect(Math.abs(armed.y - before.y)).toBeLessThanOrEqual(1);

    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(page.getByRole('alertdialog')).toBeHidden();
    const after = (await list.boundingBox())!;
    expect(Math.abs(after.y - before.y)).toBeLessThanOrEqual(1);
  });

  test('returning to idle hands focus to the bulk Delete button (#3445)', async ({ page }) => {
    // The browser half of rule 368(d). No `Tab` and no `.focus()` between the exit
    // and the assertion — a round-trip that focuses Delete itself would pass against
    // the defect. Cancel is the exit used here because it is the one a pointer user
    // takes; the dwell and Escape exits are pinned in `GridView.test.tsx`.
    await armTheStrip(page);
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(page.getByRole('alertdialog')).toBeHidden();
    await expect(page.getByRole('button', { name: 'Delete', exact: true })).toBeFocused();
  });
});
