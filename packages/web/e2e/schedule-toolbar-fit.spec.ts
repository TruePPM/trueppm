/**
 * The Schedule toolbar fits, at every width (#3076).
 *
 * The defect this replaces was not "cramped": the bar's natural width is
 * ~1,862px, available width is `window − rail − padding` (752px at 1024,
 * 1,648px at 1920), and the parent is `overflow-hidden` — so controls past the
 * right edge were painted nowhere and reachable by **nothing**. Not a pointer,
 * not a scroll (there is none), not a Tab.
 *
 * A browser is the only instrument that can check this. `offsetWidth` is 0 for
 * everything in jsdom, so `toolbarLadder.test.ts` pins the *decision logic* and
 * this pins the *measurement* — rule 300's "when a gate is structurally blind
 * to a property, the unit test asserts the mechanism and a browser asserts the
 * value".
 *
 * Note what `toBeVisible()` cannot do here: a clipped control inside an
 * `overflow-hidden` parent still has a box and still passes it (the #2974
 * lesson). The load-bearing assertion is therefore geometric — every control's
 * right edge inside the bar's right edge — plus `scrollWidth <= clientWidth`.
 *
 * No `setupTaskStore`: nothing here writes, so the stateless list mock cannot
 * erase anything (#2752).
 */
import { test, expect, type Page } from './fixtures/coverage';
import { setupAuth, setupApiMocks, setupCatchAll } from './fixtures';
import {
  MAX_LADDER_STEP,
  pinsFromDisplayOptions,
} from '../src/features/schedule/toolbar/toolbarLadder';
import { DEFAULT_DISPLAY_OPTIONS } from '../src/hooks/useScheduleDisplayOptions';
import { pinShellV1 } from './fixtures/shell-pin';

// The v1 Schedule toolbar. v2: schedule-v2-toolbar.spec.ts.
test.beforeEach(async ({ page }) => {
  await pinShellV1(page);
});

const PROJECT_ID = 'e2e-tb-00000000-0000-0000-0000-000000003076';
const BASE_URL = `/projects/${PROJECT_ID}/schedule`;

const PROJECTS = [
  {
    id: PROJECT_ID,
    name: 'Atlas Platform Launch',
    description: '',
    start_date: '2026-04-01',
    calendar: 'default',
  },
];

const baseRow = {
  early_start: '2026-04-05',
  early_finish: '2026-04-16',
  planned_start: '2026-04-05',
  duration: 10,
  percent_complete: 0,
  is_critical: false,
  is_milestone: false,
  status: 'NOT_STARTED',
  total_float: null,
  predecessor_count: 0,
  is_blocked: false,
  linked_risks_count: 0,
  linked_risks_max_severity: null,
};

const TASKS = [
  { ...baseRow, id: 'ph', wbs_path: '1', name: 'Assess', is_summary: true, parent_id: null },
  {
    ...baseRow,
    id: 'c1',
    wbs_path: '1.1',
    name: 'Inventory legacy schemas',
    is_summary: false,
    parent_id: 'ph',
  },
  {
    ...baseRow,
    id: 'c2',
    wbs_path: '1.2',
    name: 'Profile data quality',
    is_summary: false,
    parent_id: 'ph',
    is_critical: true,
  },
  {
    ...baseRow,
    id: 'r2',
    wbs_path: '2',
    name: 'Migration tooling',
    is_summary: false,
    parent_id: null,
  },
];

/**
 * How many pins a planner who has never opened the Display menu is asking for.
 *
 * Derived, not a literal: this is a product default that moves — #3115 took it
 * from 4 to 3 by shipping `+ Milestone` unpinned — and a hard-coded denominator
 * turns every such move into a spec failure that says nothing about the ladder.
 * What is asserted is the sentence's *shape*: the "N of M" partial-honour branch
 * rather than "All M ... fit". That distinction is the feature.
 */
const DEFAULT_PIN_COUNT = Object.values(pinsFromDisplayOptions(DEFAULT_DISPLAY_OPTIONS)).filter(
  Boolean,
).length;

const toolbar = (page: Page) => page.getByRole('toolbar', { name: 'Schedule toolbar' });
const outline = (page: Page) => page.getByRole('treegrid', { name: 'Item list' });

async function goto(page: Page) {
  await setupAuth(page);
  await setupCatchAll(page);
  await setupApiMocks(page, { projects: PROJECTS, projectId: PROJECT_ID, tasks: TASKS });
  await page.goto(BASE_URL);
  await expect(outline(page)).toBeVisible({ timeout: 10_000 });
}

/**
 * Does the bar's content fit its box, and is every child inside it?
 *
 * Both halves are needed. `scrollWidth <= clientWidth` is the bar's own view of
 * itself; the per-child right-edge check is what catches a child that overflows
 * while the container reports a stale or rounded width.
 */
async function fitReport(page: Page) {
  return toolbar(page).evaluate((bar) => {
    const barRight = bar.getBoundingClientRect().right;
    const overflowing: string[] = [];
    for (const child of Array.from(bar.children)) {
      const r = child.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) continue;
      // 1px of tolerance for sub-pixel layout rounding.
      if (r.right > barRight + 1) {
        overflowing.push(
          (child.textContent ?? '').trim().slice(0, 40) ||
            child.getAttribute('aria-label') ||
            child.tagName,
        );
      }
    }
    return {
      scrollWidth: bar.scrollWidth,
      clientWidth: bar.clientWidth,
      overflowing,
      step: Number(bar.getAttribute('data-fit-step')),
    };
  });
}

/**
 * Overflow count that is only 0 once the toolbar has actually rendered and fitted.
 *
 * `expect.poll(...).toBe(0)` matches the FIRST sample, so a bare `overflowing.length`
 * passes on a toolbar that has not mounted (no children → nothing overflows) or whose
 * fit loop has not published `data-fit-step`. Returning -1 until both signals exist
 * makes "0" mean "rendered, and nothing clips".
 */
async function overflowCount(page: Page): Promise<number> {
  const bar = toolbar(page);
  if ((await bar.count()) === 0) return -1;
  const rendered = await bar.evaluate((el) => {
    const step = el.getAttribute('data-fit-step');
    // `Number(null)` is 0, so a missing attribute must be rejected before coercion.
    return el.children.length > 0 && step !== null && Number.isFinite(Number(step));
  });
  if (!rendered) return -1;
  return (await fitReport(page)).overflowing.length;
}

const WIDTHS = [1920, 1440, 1280, 1024] as const;

// #3757: Read names the active baseline on the chip (up to 10rem wide), so the
// fit ladder must be re-measured with the widest legitimate chip (rules 343/366).
test.describe('Schedule toolbar — Read chip with a long baseline name (#3757)', () => {
  const LONG_NAME = 'Board-approved re-baseline after the Q3 scope change v12';
  for (const width of WIDTHS) {
    test(`fits at ${width}px with the baseline named on the Read chip`, async ({ page }) => {
      await setupAuth(page);
      await setupCatchAll(page);
      // Committed, so the widest inventory: `Amend` wording and the plan-state readout (#3260).
      const committed = [{ ...PROJECTS[0], lifecycle: 'active' }];
      await setupApiMocks(page, { projects: committed, projectId: PROJECT_ID, tasks: TASKS });
      await page.route(new RegExp(`/api/v1/projects/${PROJECT_ID}/baselines/(\\?.*)?$`), (route) =>
        route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            count: 1,
            next: null,
            previous: null,
            results: [
              {
                id: 'bl-0000-0000-0000-000000000001',
                project: PROJECT_ID,
                name: LONG_NAME,
                created_by: null,
                created_at: '2026-04-01T09:00:00Z',
                is_active: true,
                has_cpm_dates: true,
                task_count: 4,
              },
            ],
          }),
        }),
      );
      await page.setViewportSize({ width, height: 900 });
      await page.goto(BASE_URL);
      await expect(outline(page)).toBeVisible({ timeout: 10_000 });
      const chip = page.getByTestId('schedule-mode-chip');
      await expect(chip).toContainText('vs Board-approved');
      await chip.click();
      await page.getByRole('menuitemcheckbox', { name: /Amend mode/ }).click();
      await page.keyboard.press('Escape');
      await expect(chip).toContainText('Read only');
      await expect(page.getByTestId('schedule-mode-chip-baseline')).toBeVisible();
      // In the bar while it fits; in Actions, never clipped, when it does not.
      if (width >= 1440) await expect(page.getByTestId('schedule-plan-state')).toBeVisible();
      await expect.poll(() => overflowCount(page), { timeout: 5_000 }).toBe(0);
      const report = await fitReport(page);
      expect(report.scrollWidth).toBeLessThanOrEqual(report.clientWidth);
    });
  }
});

test.describe('Schedule toolbar — nothing clips at any width (#3076)', () => {
  test.beforeEach(({ page }) => goto(page));

  for (const width of WIDTHS) {
    test(`fits at ${width}px, with every control inside the bar`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      // The fit loop runs in a layout effect off a ResizeObserver; wait for it
      // to settle rather than sampling mid-descent.
      await expect.poll(() => overflowCount(page), { timeout: 5_000 }).toBe(0);

      const report = await fitReport(page);
      expect(report.overflowing).toEqual([]);
      expect(report.scrollWidth).toBeLessThanOrEqual(report.clientWidth + 1);
      expect(report.step).toBeGreaterThanOrEqual(0);
      expect(report.step).toBeLessThanOrEqual(MAX_LADDER_STEP);
    });
  }

  test('concedes MORE as the window narrows, and gives it back as it widens', async ({ page }) => {
    await page.setViewportSize({ width: 1920, height: 900 });
    await expect.poll(() => overflowCount(page)).toBe(0);
    const wide = (await fitReport(page)).step;

    await page.setViewportSize({ width: 1024, height: 900 });
    await expect.poll(() => overflowCount(page)).toBe(0);
    const narrow = (await fitReport(page)).step;
    expect(narrow).toBeGreaterThan(wide);

    // …and back. The hysteresis means this is a real re-widen, not a bounce.
    await page.setViewportSize({ width: 1920, height: 900 });
    await expect.poll(async () => (await fitReport(page)).step, { timeout: 5_000 }).toBe(wide);
  });

  test('resizing 1400 -> 800 moves a lower-priority control into overflow, and widening returns it (#4111)', async ({
    page,
  }) => {
    // "Export schedule as PDF" is crowded out of the bar before anything a
    // planner edits with, so it is the control that visibly changes home.
    const exportInBar = toolbar(page).getByRole('button', { name: /Export schedule as PDF/ });
    const actionsMenu = page.getByRole('menu', { name: 'Project actions' });
    const exportInMenu = actionsMenu.getByRole('menuitem', { name: /Export schedule as PDF/ });
    const openActions = () => page.getByRole('button', { name: 'Project actions' }).click();

    await page.setViewportSize({ width: 1400, height: 900 });
    await expect.poll(() => overflowCount(page)).toBe(0);
    const wide = (await fitReport(page)).step;
    await expect(exportInBar).toHaveCount(1);

    await page.setViewportSize({ width: 800, height: 900 });
    // Wait for the ladder to concede first: a poll on overflow==0 alone can sample 0 before the re-fit.
    await expect
      .poll(async () => (await fitReport(page)).step, { timeout: 5_000 })
      .toBeGreaterThan(wide);
    await expect.poll(() => overflowCount(page)).toBe(0);
    expect((await fitReport(page)).step).toBeGreaterThan(wide);
    await expect(exportInBar).toHaveCount(0);
    await openActions();
    await expect(exportInMenu).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(actionsMenu).toHaveCount(0);

    await page.setViewportSize({ width: 1400, height: 900 });
    await expect(exportInBar).toHaveCount(1, { timeout: 5_000 });
    await expect.poll(async () => (await fitReport(page)).step, { timeout: 5_000 }).toBe(wide);
    await openActions();
    await expect(exportInMenu).toHaveCount(0);
  });

  test('no toolbar label wraps inside the 40px bar', async ({ page }) => {
    // The visible artifact #3076 was filed for: the session trail was the one
    // child without `shrink-0`, so it absorbed the whole overflow alone and its
    // label wrapped. A wrapped label is taller than its own line-height.
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 900 });
      await expect.poll(() => overflowCount(page)).toBe(0);
      const tallest = await toolbar(page).evaluate((bar) => {
        let max = 0;
        for (const child of Array.from(bar.querySelectorAll('button, [role="status"], span'))) {
          const r = child.getBoundingClientRect();
          if (r.height > max) max = r.height;
        }
        return max;
      });
      expect(tallest, `a control is taller than the bar at ${width}px`).toBeLessThanOrEqual(40);
    }
  });

  test('an UNPINNED control reads "pin in Display", not "no room at this width"', async ({
    page,
  }) => {
    // The structure trio ships unpinned (#2955), so it is in the menu because
    // the user's defaults put it there — not because the bar ran out of room.
    // A heading that said otherwise would send someone resizing the window to
    // get back something only the Display menu can return.
    await page.setViewportSize({ width: 1920, height: 900 });
    await expect.poll(() => overflowCount(page)).toBe(0);

    await page.getByRole('button', { name: 'Project actions' }).click();
    const menu = page.getByRole('menu', { name: 'Project actions' });
    await expect(menu.getByRole('menuitem', { name: 'Add phase' })).toBeVisible();
    await expect(menu.getByText('Not in the toolbar')).toBeVisible();
    // Nothing was crowded out at 1920 with this fixture, so that heading is absent.
    await expect(menu.getByText('no room at this width')).toHaveCount(0);
  });

  test('unpinning a control moves it into ··· and the Display row says where it went', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1920, height: 900 });
    await expect.poll(() => overflowCount(page)).toBe(0);
    await expect(page.getByRole('button', { name: 'Today', exact: true })).toBeVisible();

    // Drive it through the real pin, not through a width guess: the ladder's
    // step at a given viewport depends on the rail, the project's own strings
    // and the user's pins, so a spec that asserts "Today demotes at 1024"
    // is asserting an accident of this fixture.
    await page.getByRole('button', { name: /^Display/ }).click();
    const display = page.getByRole('menu', { name: 'Display options' });
    await display.getByRole('menuitemcheckbox', { name: /^Today, in the bar/ }).click();

    // The row restates the new location — the whole point of the column.
    await expect(
      display.getByRole('menuitemcheckbox', { name: /^Today, in Actions/ }),
    ).toBeVisible();
    await page.keyboard.press('Escape');

    await expect(page.getByRole('button', { name: 'Today', exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: 'Project actions' }).click();
    const menu = page.getByRole('menu', { name: 'Project actions' });
    await expect(menu.getByRole('menuitem', { name: /Scroll to today/ })).toBeVisible();
    await expect(menu.getByText('Not in the toolbar')).toBeVisible();
  });

  test('a control is never in the bar AND in the menu at the same time', async ({ page }) => {
    // One identity at a time. Duplicate accessible names are the failure mode
    // of every responsive toolbar that hides with CSS instead of unmounting.
    await page.setViewportSize({ width: 1920, height: 900 });
    await expect.poll(() => overflowCount(page)).toBe(0);
    await expect(page.getByRole('button', { name: 'Today', exact: true })).toBeVisible();

    await page.getByRole('button', { name: 'Project actions' }).click();
    const menu = page.getByRole('menu', { name: 'Project actions' });
    await expect(menu).toBeVisible();
    await expect(menu.getByRole('menuitem', { name: /Scroll to today/ })).toHaveCount(0);
  });

  test('a mode is never behind a click — it collapses to a chip that shows its value', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1024, height: 900 });
    await expect.poll(() => overflowCount(page)).toBe(0);

    // The chip states the mode in the bar, at the narrowest composition.
    const chip = page.getByRole('button', { name: /^Mode: Author/ });
    await expect(chip).toBeVisible();
    await expect(chip).toContainText('Author');

    // And it is NOT in the project-actions menu — a mode you must open a menu
    // to read is a mode you forget you are in.
    await page.getByRole('button', { name: 'Project actions' }).click();
    const menu = page.getByRole('menu', { name: 'Project actions' });
    await expect(menu.getByRole('menuitemcheckbox', { name: /Author mode/ })).toHaveCount(0);
  });

  test('the locked rows describe the shape the bar actually has (#3263, rule 369)', async ({
    page,
  }) => {
    // These two rows are the product's only answer to "where did my button go"
    // (rule 343(f)), and until #3263 nothing asserted them — so when that change
    // stopped the mode collapsing, the row saying it collapses stayed true-looking
    // through a full green suite. Rule 368(b) is this assertion.
    await page.setViewportSize({ width: 1024, height: 900 });
    await expect.poll(() => overflowCount(page)).toBe(0);

    await page.getByRole('button', { name: /^Display/ }).click();
    const menu = page.getByRole('menu', { name: 'Display options' });

    // The mode is tier-A: always in the bar, and NOT among the things that
    // collapse when narrow. This viewport is the narrow one, so a chip that had
    // collapsed would be visible here.
    await expect(menu.getByText(/Item, Grid \/ Timeline, Display, Actions, mode/)).toBeVisible();
    await expect(menu.getByText('Zoom, engine status', { exact: true })).toBeVisible();
    await expect(menu.getByText(/Zoom, mode, engine status/)).toHaveCount(0);
    await expect(menu.getByText(/collapse to a chip when narrow/)).toHaveCount(0);

    // …and the chip is in the bar at this width, stating its value — the fact
    // the row above claims.
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('schedule-mode-chip')).toBeVisible();
  });

  test('the insert sentence stays in the accessibility tree after its ink is rationed', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1024, height: 900 });
    await expect.poll(() => overflowCount(page)).toBe(0);
    // Focus a row so there is a target to describe — via a CONTENT cell. The
    // row's first gridcell is the row-controls lane (#3026), and its centre only
    // focused the row while it held two buttons with a 2px gap between them;
    // with the ◆ as a third control (#3257) the centre is the ⇥ indent button.
    await page.locator('[data-row-id="c1"]').getByRole('gridcell', { name: /^WBS/ }).click();

    const statement = page.getByTestId('schedule-insert-target');
    await expect(statement).toHaveCount(1);
    // Present and readable to AT even where it is not drawn — `display:none`
    // would have taken the + Item button's own description with it.
    await expect(statement).toHaveAttribute('data-density');
    const describedBy = await page
      .getByRole('button', { name: /Add|item/i })
      .first()
      .getAttribute('aria-describedby');
    if (describedBy) {
      expect(await page.locator(`#${describedBy}`).count()).toBe(1);
    }
  });

  test('Display ▾ says where each pinned control currently is', async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 900 });
    await expect.poll(() => overflowCount(page)).toBe(0);

    await page.getByRole('button', { name: /^Display/ }).click();
    const menu = page.getByRole('menu', { name: 'Display options' });
    // `exact` matters: the locked tier-A row's sub-label reads "Always in the
    // toolbar." and collides with the section heading under a substring match.
    await expect(menu.getByText('In the toolbar', { exact: true })).toBeVisible();
    // The right-hand column is the whole feature: the only place in the product
    // that can answer "where did my button go".
    await expect(menu.getByRole('menuitemcheckbox', { name: /^Today,/ })).toBeVisible();
    // Scoped to the paragraph: the section's own note ("pinned controls stay as
    // long as they fit") is the other thing on this surface saying "pinned
    // control", and an unscoped match resolves to both.
    await expect(menu.getByRole('paragraph').filter({ hasText: /pinned control/ })).toBeVisible();
    // At 1024 the ladder cannot honour every pin, and the footer says which —
    // in words, with the two ways to fix it. A pin it overruled is stated,
    // never silently dropped and never allowed to clip the bar.
    await expect(
      menu.getByRole('paragraph').filter({
        hasText: new RegExp(`\\d+ of ${DEFAULT_PIN_COUNT} pinned controls fit at this width`),
      }),
    ).toBeVisible();
  });
});
