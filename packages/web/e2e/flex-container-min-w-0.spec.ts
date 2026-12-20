/**
 * Measured proof of the `flex-1` CONTAINER overflow shape and its `min-w-0` fix (#3508, rule 393).
 *
 * jsdom does no layout, so the vitest rule test only proves the lint selector's reach.
 * This spec measures the CSS behavior the rule rests on, in Chromium: a `flex-1`
 * container whose truncating text is a descendant keeps `min-width:auto` live and
 * overflows its row; `min-w-0` clamps it. The classes below are the exact
 * declarations Tailwind emits for `flex-1`, `truncate` and `min-w-0`, so this pins
 * the platform premise rather than any one component (the 18 surfaces are held by
 * the lint gate, `src/test/flexTruncateMinWidthRule.test.ts`).
 */
import { test, expect } from '@playwright/test';

const ROW_W = 300;

const html = (containerClass: string) => `
<style>
  .row { display:flex; width:${ROW_W}px; }
  .flex-1 { flex: 1 1 0%; }
  .min-w-0 { min-width: 0; }
  .truncate { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .label { display:block; font: 14px monospace; }
</style>
<div class="row" id="row">
  <div id="box" class="${containerClass}">
    <span class="label truncate">${'A very long saved view name '.repeat(8)}</span>
  </div>
</div>`;

async function measure(page: import('@playwright/test').Page, containerClass: string) {
  await page.setContent(html(containerClass));
  return page.evaluate(() => {
    const row = document.getElementById('row') as HTMLElement;
    const box = document.getElementById('box') as HTMLElement;
    return { boxW: box.getBoundingClientRect().width, overflow: row.scrollWidth - row.clientWidth };
  });
}

test.describe('flex-1 container with a truncating descendant (#3508)', () => {
  test('overflows its row without min-w-0', async ({ page }) => {
    const m = await measure(page, 'flex-1');
    expect(m.boxW).toBeGreaterThan(ROW_W);
    expect(m.overflow).toBeGreaterThan(0);
  });

  test('stays inside its row with min-w-0', async ({ page }) => {
    const m = await measure(page, 'flex-1 min-w-0');
    expect(m.boxW).toBeLessThanOrEqual(ROW_W);
    expect(m.overflow).toBe(0);
  });
});
