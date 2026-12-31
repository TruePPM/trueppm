import { expect, type Locator, type Page } from '@playwright/test';
import { openScheduleMore, runScheduleAction } from './shell2';

/**
 * The Schedule's Read / Author mode and its shortcut sheet, under shell v2.
 *
 * Shell v2 draws no mode chip. The mode is one row of the toolbar's More menu, named for
 * the mode you would switch TO, so reading the mode and changing it are both a trip through
 * that menu. Wrapped here so a spec states the mode it needs, not the menu that holds it.
 */

/** Assert which mode the Schedule is in. Leaves the menu closed. */
export async function expectScheduleMode(page: Page, mode: 'read' | 'author'): Promise<void> {
  const menu = await openScheduleMore(page);
  await expect(
    menu.getByRole('menuitem', {
      name: mode === 'read' ? 'Switch to Author mode' : 'Switch to Read mode',
    }),
  ).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
}

/**
 * Flip Read ⇄ Author. On a plan with an active baseline, Read → Author opens a confirm
 * (#3748) and the mode does not change until it is answered: this returns with that dialog
 * open, for the spec to answer.
 */
export async function toggleAuthorMode(page: Page): Promise<void> {
  await runScheduleAction(page, /^Switch to (Author|Read) mode$/);
}

/**
 * Open the Schedule's keyboard shortcut sheet with `?`, its one route in shell v2 that does
 * not depend on the How-to bar being up.
 */
export async function openScheduleCheatsheet(page: Page): Promise<void> {
  // The key is dropped until the outline is up, and a second press would close the sheet.
  await expect(page.getByRole('treegrid', { name: 'Item list' })).toBeVisible();
  await page.keyboard.press('?');
  await expect(page.getByRole('dialog', { name: 'Schedule shortcuts' })).toBeVisible();
}

/** The previous layout's mode chip. Shell v2 has none, so use it only in a spec that pins v1. */
export function modeChip(page: Page): Locator {
  return page.getByTestId('schedule-mode-chip');
}
