import { expect, type Locator, type Page } from '@playwright/test';

/**
 * The counter and the two layout checks behind `flow-walk.spec.ts`. Budgets are
 * the table in `packages/web/CLAUDE.md`, "Flow budgets".
 */

/** Counts the clicks and presses a task costs. Typing text is not counted. */
export class Walk {
  count = 0;
  constructor(
    private readonly page: Page,
    private readonly task: string,
  ) {}

  async click(target: Locator): Promise<void> {
    this.count += 1;
    await target.click();
  }

  async press(key: string): Promise<void> {
    this.count += 1;
    await this.page.keyboard.press(key);
  }

  /** Fails with the task name and the count when the task cost more than `budget`. */
  expectWithin(budget: number): void {
    expect(
      this.count,
      `"${this.task}" took ${this.count} interactions; the budget is ${budget}`,
    ).toBeLessThanOrEqual(budget);
  }
}

/**
 * Every visible dialog, menu and listbox lies inside the viewport. `expected` is
 * the least number that must be open, so a check over nothing cannot pass.
 */
export async function expectOverlaysInViewport(page: Page, expected = 1): Promise<void> {
  const overlays = page
    .locator('[role="dialog"], [role="menu"], [role="listbox"]')
    .filter({ visible: true });
  await expect.poll(() => overlays.count()).toBeGreaterThanOrEqual(expected);
  // Polled: a panel that animates or repositions on open settles first.
  await expect
    .poll(
      () =>
        overlays.evaluateAll((nodes) =>
          nodes.flatMap((node) => {
            const r = node.getBoundingClientRect();
            const inside =
              r.left >= -1 &&
              r.top >= -1 &&
              r.right <= window.innerWidth + 1 &&
              r.bottom <= window.innerHeight + 1;
            const name = node.getAttribute('aria-label') ?? node.getAttribute('role');
            return inside
              ? []
              : [
                  `${name}: ${Math.round(r.left)},${Math.round(r.top)} to ${Math.round(r.right)},${Math.round(r.bottom)}`,
                ];
          }),
        ),
      { message: 'an open overlay reaches outside the viewport' },
    )
    .toEqual([]);
}

/** The fewest characters of a task name a row may show. */
export const MIN_VISIBLE_CHARS = 20;

/**
 * About how many characters of an element's text are on screen: all of them
 * when nothing is clipped, otherwise the clipped share of the length. Measures
 * the name element itself, so badges beside it cannot hide a squeeze.
 */
export async function visibleChars(name: Locator): Promise<number> {
  return name.evaluate((node) => {
    const length = (node.textContent ?? '').trim().length;
    if (node.scrollWidth <= node.clientWidth) return node.clientWidth > 0 ? length : 0;
    return Math.floor((length * node.clientWidth) / node.scrollWidth);
  });
}

/** Each named row shows the whole name, or at least `MIN_VISIBLE_CHARS` of it. */
export async function expectNamesReadable(grid: Locator, names: readonly string[]): Promise<void> {
  for (const name of names) {
    const label = grid.getByText(name, { exact: true }).first();
    await expect(label).toBeVisible();
    expect(await visibleChars(label), `"${name}" is cut too short`).toBeGreaterThanOrEqual(
      Math.min(MIN_VISIBLE_CHARS, name.length),
    );
  }
}
