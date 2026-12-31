import { test, expect } from './fixtures/coverage';
import { setupApiMocks, setupAuth, setupCatchAll } from './fixtures';
import { viewTabs } from './fixtures/shell2';
import type { Locator } from '@playwright/test';

/**
 * Pointer-focus ring smoke (#2292) — regression guard for the rule-4/214
 * `focus:`-on-standalone-triggers pattern that #2166 (MR !1585) applies at scale.
 *
 * Firefox, desktop Safari, AND Chromium all decline to match `:focus-visible`
 * when a `<button>` is focused by a *mouse click*, so a standalone trigger styled
 * `focus-visible:ring-*` shows NO focus ring after a click — a WCAG 2.4.7 (Focus
 * Visible) failure. The fix is `focus:ring-*` on standalone triggers (form fields
 * keep `focus-visible:`). This is exactly the behavioral pair no vitest/jsdom test
 * can exercise, because it hinges on real-browser `:focus-visible` heuristics:
 *
 *   (+) a `focus:` trigger paints its ring on pointer focus;
 *   (-) a `focus-visible:` control does not — the precise gap the fix closes.
 *
 * Chromium is sufficient: it shares the pointer `:focus-visible` suppression the
 * bug depends on, so a Chromium-only run still discriminates the two. The
 * negative case is self-validating — if a future Chromium ever started matching
 * `:focus-visible` on click, it fails loudly, signalling the guard's premise broke.
 *
 * Assertions compare box-shadow before vs. after focus (Tailwind `ring-*` renders
 * as a box-shadow), so a baseline shadow on the control cannot mask the result:
 * the test asserts the ring is *added* (or not) by pointer focus, not its absolute value.
 *
 * SCOPE — read this before treating a green run as coverage (#2858). These two cases
 * prove the *premise* of rule 4/214: that the browser really does withhold the ring
 * from a `focus-visible:` control on pointer focus, and really does paint it for a
 * `focus:` one. They do NOT sweep the tree, and cannot: a behavioral spec can only
 * reach controls on the routes it navigates, and these two are hardcoded. Treating
 * them as the regression guard is exactly how seven `focus-visible:` triggers landed
 * inside the trees #2042/#2166 had already converted while this spec stayed green.
 *
 * The sweep now lives in `packages/web/eslint.config.js` as
 * `NO_FOCUS_VISIBLE_ON_TRIGGER` — an AST selector over every `<button>` carrying
 * `aria-haspopup`/`aria-expanded`, with `features/schedule/` exempted per rule 137,
 * and both-direction fixtures in `src/test/standaloneTriggerFocusRule.test.ts`. The
 * two mechanisms are complements: the lint rule finds every offender but cannot
 * observe a browser; this spec observes the browser but finds nothing on its own.
 */

const PROJECT_ID = 'e2e-focusring-0000-0000-0000-000000002292';
const CAL_URL = `/projects/${PROJECT_ID}/calendar?calAnchor=2026-03-01`;

/** Read a control's computed box-shadow — where a Tailwind `ring-*` utility lands. */
function boxShadow(locator: Locator): Promise<string> {
  return locator.evaluate((el) => getComputedStyle(el).boxShadow);
}

test.describe('Pointer-focus ring (rule 4/214)', () => {
  test.beforeEach(async ({ page }) => {
    await setupAuth(page);
    await setupCatchAll(page);
    await setupApiMocks(page, {
      projectId: PROJECT_ID,
      projects: [{ id: PROJECT_ID, name: 'Focus Ring Project', start_date: '2026-03-01' }],
      tasks: [],
    });
    await page.goto(CAL_URL);
    // Gate on a page-rendered signal (not just a control's toBeVisible) before
    // interacting with chrome on a data-driven route.
    await expect(page.getByRole('radiogroup', { name: 'Calendar view mode' })).toBeVisible({
      timeout: 10_000,
    });
  });

  test('a focus: standalone trigger paints its ring on pointer (mouse) focus', async ({ page }) => {
    // The project header's More button is a `focus:` menu trigger, present on every
    // project page.
    const more = viewTabs(page).getByRole('button', { name: 'More', exact: true });
    await expect(more).toBeVisible();

    const before = await boxShadow(more);

    // Give the button *pointer* focus without opening its popover: mousedown
    // focuses the element; its onClick only fires on the (later) mouseup.
    const box = await more.boundingBox();
    expect(box, 'the More button should have a bounding box').not.toBeNull();
    await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
    await page.mouse.down();
    const after = await boxShadow(more);
    await page.mouse.up();

    // focus: paints the ring on pointer focus — the ring is added vs. the resting state.
    expect(after).not.toBe('none');
    expect(after).not.toBe(before);
  });

  test('a focus-visible: control does NOT ring on pointer (mouse) focus — the gap #2166 closes', async ({
    page,
  }) => {
    // The negative control is the calendar's "My tasks only" filter: a plain
    // `aria-pressed` toggle button that still uses focus-visible: (the calendar
    // tree is not part of the #2166 conversion). Clicking it keeps focus on it (no
    // popover, no navigation), so it is a clean negative control. It replaced the
    // Month|Week control, which became a role=radio group (#3180) and no longer
    // carries aria-pressed. If this button is ever converted to focus:, pick
    // another focus-visible: aria-pressed toggle rather than deleting the test.
    const week = page.getByRole('button', { name: 'My tasks only' });

    const before = await boxShadow(week);
    await week.click(); // real pointer click -> pointer focus
    await expect(week).toHaveAttribute('aria-pressed', 'true');
    const after = await boxShadow(week);

    // focus-visible: does not match on pointer focus in Chromium -> no ring added.
    // (This is the pre-fix behavior; converting such a control to focus: is what
    // makes the ring appear — asserted positively in the test above.)
    expect(after).toBe(before);
  });
});
