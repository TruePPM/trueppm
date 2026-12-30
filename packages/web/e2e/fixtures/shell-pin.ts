import type { Page } from '@playwright/test';

/** Merge `shell_v2` into the stored flag overrides before the app's first script runs. */
async function seedShellFlag(page: Page, v2: boolean): Promise<void> {
  await page.addInitScript((on) => {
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
    window.localStorage.setItem(key, JSON.stringify({ ...flags, shell_v2: on }));
  }, v2);
}

/**
 * Pin the page to the v1 shell by seeding `shell_v2: false` as a localStorage
 * override, which outranks the shell v2 default (ADR-1774).
 *
 * For specs that assert the v1 shell on purpose: a visitor's explicit v1 choice
 * and the v1-only Board filter popover.
 */
export async function pinShellV1(page: Page): Promise<void> {
  await seedShellFlag(page, false);
}

/**
 * Pin the page to shell v2, so a spec keeps testing it whatever the default is.
 */
export async function pinShellV2(page: Page): Promise<void> {
  await seedShellFlag(page, true);
}
