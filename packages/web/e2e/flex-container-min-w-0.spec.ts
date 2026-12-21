/**
 * Measured proof of which `flex-1` container shapes overflow a row (#3508, rule 393).
 *
 * jsdom does no layout, so the vitest rule test only proves the lint selector's reach.
 * This spec measures the CSS behavior in Chromium, on fixtures that mirror the classes
 * Tailwind emits (it mounts no app component):
 *
 *  - a `flex-1` container with a truncating child overflows; `min-w-0` clamps it
 *    (the shape of `BoardViewDropdown`'s saved-view button);
 *  - a `flex-1 overflow-y-auto` scroll region does not overflow without `min-w-0`
 *    (15 of the 18 sites #3508 listed);
 *  - a `relative flex-1` input wrapper whose truncating text sits in an out-of-flow
 *    dropdown does not overflow either (the two invite forms);
 *  - a truncating GRANDCHILD does overflow, and the lint rule cannot see it.
 */
import { test, expect } from '@playwright/test';

const ROW_W = 300;

const LONG = 'A very long saved view name '.repeat(8);
const TRUNCATING = `<span class="label truncate">${LONG}</span>`;

const html = (containerClass: string, inner = TRUNCATING, sibling = '') => `
<style>
  .row { display:flex; width:${ROW_W}px; }
  .flex-1 { flex: 1 1 0%; }
  .min-w-0 { min-width: 0; }
  .overflow-y-auto { overflow-y:auto; }
  .relative { position:relative; }
  .absolute { position:absolute; }
  .w-full { width:100%; box-sizing:border-box; }
  .shrink-0 { flex-shrink:0; }
  .truncate { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .label { display:block; font: 14px monospace; }
</style>
<div class="row" id="row">
  <div id="box" class="${containerClass}">
    ${inner}
  </div>${sibling}
</div>`;

async function measure(
  page: import('@playwright/test').Page,
  containerClass: string,
  inner?: string,
  sibling?: string,
) {
  await page.setContent(html(containerClass, inner, sibling));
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

  test('a scroll region stays inside its row without min-w-0', async ({ page }) => {
    const m = await measure(page, 'flex-1 overflow-y-auto');
    expect(m.boxW).toBeLessThanOrEqual(ROW_W);
    expect(m.overflow).toBe(0);
  });

  test('an input wrapper with an out-of-flow dropdown stays inside its row', async ({ page }) => {
    const inner = `<input class="w-full"><div class="absolute w-full">${TRUNCATING}</div>`;
    const button = '<button class="shrink-0">Add member</button>';
    const m = await measure(page, 'relative flex-1', inner, button);
    expect(m.boxW).toBeLessThanOrEqual(ROW_W);
    expect(m.overflow).toBe(0);
  });

  test('a truncating grandchild still overflows without min-w-0', async ({ page }) => {
    const m = await measure(page, 'flex-1', `<div>${TRUNCATING}</div>`);
    expect(m.overflow).toBeGreaterThan(0);
    expect((await measure(page, 'flex-1 min-w-0', `<div>${TRUNCATING}</div>`)).overflow).toBe(0);
  });
});
