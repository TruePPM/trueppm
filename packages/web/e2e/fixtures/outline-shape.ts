import type { Page } from '@playwright/test';

/**
 * The Schedule outline's shape as the DOM reports it: row name → `"<wbs code>@<depth>"`.
 *
 * Two independent signals per row, because either alone can miss a real change.
 * `aria-level` is the nesting the tree exposes to assistive tech; the WBS code is what
 * the planner reads. A structural act both nests rows *and* renumbers the level, so a
 * restore that put the levels back but not the numbering would pass on one and fail on
 * the other. `?` means the row is on screen but the signal is missing.
 *
 * A row nested under a freshly-made phase can read `absent`: the Schedule folds a row
 * the moment it becomes a summary, so the child is genuinely not on screen.
 * A row the virtualized list has not rendered because it is scrolled out of view reads
 * `absent` too.
 *
 * All rows are read in one pass inside the page, never with a `count()` followed by a
 * `getAttribute()`. Locator reads wait for their element, so a row that folds away
 * between the two calls leaves the second one waiting for a row that never comes back.
 * Inside `expect.poll` that stops the polling itself: the poll runs out its timeout on
 * the first sample, however correct the page is by then.
 */
export async function outlineShape(
  page: Page,
  names: readonly string[],
): Promise<Record<string, string>> {
  const rows = await page.getByRole('row').evaluateAll((els) =>
    els.map((el) => ({ text: el.textContent ?? '', level: el.getAttribute('aria-level') })),
  );
  const shape: Record<string, string> = {};
  for (const name of names) {
    const row = rows.find((r) => r.text.includes(name));
    if (!row) {
      shape[name] = 'absent';
      continue;
    }
    const code = new RegExp(`([\\d.]+)${name}`).exec(row.text)?.[1] ?? '?';
    shape[name] = `${code}@${row.level ?? '?'}`;
  }
  return shape;
}
