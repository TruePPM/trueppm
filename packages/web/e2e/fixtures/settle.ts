import type { Page } from '@playwright/test';

/**
 * Read an absence only after the page has had its chance to produce the thing.
 *
 * Waits two frames (so a pending React commit and its effects have run), then makes
 * one routed round trip. Playwright delivers intercepted requests in the order the
 * page issued them, so a request the page sent before this one has reached its route
 * handler by the time this resolves. It does not run out any timer: where the thing
 * being denied is behind a `setTimeout`, advance `page.clock` first.
 */
export async function flushPage(page: Page): Promise<void> {
  await page.route('**/__e2e_flush', (route) => route.fulfill({ body: '' }));
  await page.evaluate(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await fetch('/__e2e_flush');
  });
}
