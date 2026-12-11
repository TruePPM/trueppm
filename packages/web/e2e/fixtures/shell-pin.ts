import type { Page } from '@playwright/test';

/**
 * Pin the page to the v1 shell by seeding `shell_v2: false` as a localStorage
 * override, which outranks the read-only demo's shell v2 default (#5325).
 *
 * TODO(#5326): exists only for demo specs that cover behaviors shell v2 does
 * not have yet. Remove each caller as #5326 ports its behavior, then delete
 * this helper.
 */
export async function pinShellV1(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const key = 'trueppm.featureFlags';
    let flags: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(window.localStorage.getItem(key) ?? '{}');
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        flags = parsed as Record<string, unknown>;
      }
    } catch {
      // A corrupt entry is replaced below.
    }
    window.localStorage.setItem(key, JSON.stringify({ ...flags, shell_v2: false }));
  });
}
