import { expect, type Locator, type Page } from '@playwright/test';
import { openScheduleMore } from './shell2';

/** Assert the shell v2 Schedule layout: a radio row of the More menu. Leaves the menu closed. */
export async function expectScheduleLayout(page: Page, layout: 'Grid' | 'Timeline'): Promise<void> {
  const menu = await openScheduleMore(page);
  await expect(menu.getByRole('menuitemradio', { name: layout, exact: true })).toHaveAttribute(
    'aria-checked',
    'true',
  );
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
}

/**
 * The project header's state chip for an uncommitted plan (#3129). Scoped to the
 * page's header area by its exact text, which nothing else on those screens prints.
 */
export function draftChip(page: Page): Locator {
  return page.getByText('Draft', { exact: true });
}
