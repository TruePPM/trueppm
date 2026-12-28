/**
 * Firefox and WebKit run of the golden-path specs (#3669): login, board and
 * Schedule view. A separate config, so `npx playwright test` and the `web:e2e`
 * shards stay Chromium only.
 *
 * Run by the scheduled / manual `web:e2e:crossbrowser` CI job. Locally:
 * `npm run build && npx playwright test --config=playwright.crossbrowser.config.ts`
 *
 * The published support page (administration/supported-versions) names these
 * three areas. Change it when this list changes.
 */
import { defineConfig, devices } from '@playwright/test';

import base from './playwright.config';

export default defineConfig({
  ...base,
  testMatch: ['auth.spec.ts', 'board.spec.ts', 'schedule.spec.ts'],
  projects: [
    { name: 'firefox', use: { ...devices['Desktop Firefox'] } },
    { name: 'webkit', use: { ...devices['Desktop Safari'] } },
  ],
});
