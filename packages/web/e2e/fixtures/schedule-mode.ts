import { expect, type Locator, type Page } from '@playwright/test';

/**
 * Drive the Schedule's merged mode control (#3263).
 *
 * `BuildModePill` and `AuthorModePill` were two toolbar controls answering one
 * question — "what can I do to this plan right now" — and they merged into
 * `ScheduleModeChip` at every width. The chip **states** the mode on its
 * trigger and **changes** it from its popover, so a spec that used to click one
 * pill now performs two acts.
 *
 * Wrapped here rather than repeated: the composition is the thing #3263 chose,
 * and a dozen specs each re-encoding it is a dozen places to edit when the next
 * issue moves the `Author` → `Amend` relabel onto this control.
 */
export function modeChip(page: Page): Locator {
  return page.getByTestId('schedule-mode-chip');
}

/** Flip Read ⇄ Author through the chip's popover. */
export async function toggleAuthorMode(page: Page): Promise<void> {
  await modeChip(page).click();
  await page.getByRole('menuitemcheckbox', { name: /Author mode/ }).click();
  // The popover keeps checkbox items open on purpose (multi-toggle), so it has
  // to be dismissed or it covers whatever the spec asserts on next.
  //
  // On a plan with an active baseline, Read → Author opens a confirm instead
  // (#3748), and this Escape CANCELS it — the spec stays in Read. Drive that
  // path without this helper (see `schedule-author-mode-baseline.spec.ts`).
  await page.keyboard.press('Escape');
}

/** Open the keyboard cheatsheet — the retired `BuildModePill`'s only act. */
export async function openScheduleCheatsheet(page: Page): Promise<void> {
  await modeChip(page).click();
  await page.getByRole('menuitem', { name: /Keyboard shortcuts/ }).click();
  await expect(page.getByRole('dialog', { name: 'Schedule shortcuts' })).toBeVisible();
}

/**
 * The shell v2 Schedule has no mode chip: the mode is the "Switch to Author mode" /
 * "Switch to Read mode" row of the toolbar's More menu, named for the mode you would
 * switch TO. These helpers read and flip it there.
 */
export async function expectV2Mode(page: Page, mode: 'read' | 'author'): Promise<void> {
  await page.getByTestId('schedule-v2-overflow').click();
  const row = page.getByRole('menuitem', {
    name: mode === 'read' ? 'Switch to Author mode' : 'Switch to Read mode',
  });
  await expect(row).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(row).toHaveCount(0);
}

/** Flip Read ⇄ Author through the v2 More menu. */
export async function toggleAuthorModeV2(page: Page): Promise<void> {
  await page.getByTestId('schedule-v2-overflow').click();
  await page.getByRole('menuitem', { name: /Switch to (Author|Read) mode/ }).click();
  // Closes the menu if the row left it open.
  await page.keyboard.press('Escape');
}
