/**
 * Screenshot-comparison run over a curated set of surfaces, light and dark (#2240).
 *
 * A separate config because baselines are only valid in the CI Playwright image on
 * linux/amd64: the main run matches `*.spec.ts` only, so it never picks up
 * `e2e/visual/*.visual.ts`. Run by the `web:e2e:visual` CI job.
 *
 * Runbook (including how to regenerate baselines): the Visual regression section of
 * packages/website/src/content/docs/contributing/testing.md.
 */
import { defineConfig, devices } from '@playwright/test';

import base from './playwright.config';

// Chromium's GPU and zygote processes crash under QEMU, which is how an arm64
// host runs the amd64 image. CI is native amd64 and never sets this.
const emulated = !!process.env.TRUEPPM_VISUAL_EMULATED;

export default defineConfig({
  ...base,
  ...(emulated ? { timeout: 120_000 } : {}),
  testDir: './e2e/visual',
  testMatch: '**/*.visual.ts',
  // No retry: a comparison that only passes on the second attempt is an unstable
  // baseline, which is what the promotion criteria have to see.
  retries: 0,
  reporter: [['line'], ['html', { open: 'never', outputFolder: 'playwright-report-visual' }]],
  expect: {
    ...(emulated ? { timeout: 30_000 } : {}),
    toHaveScreenshot: {
      animations: 'disabled',
      caret: 'hide',
      // Per-pixel color tolerance. The 0.2 default, and 0.1, both pass a neutral
      // surface darkened by about 4% lightness; 0.02 reads it as changed. The
      // baselines come from one pinned image, so there is little noise to absorb.
      threshold: 0.02,
      // 0.1% of a 1280x800 frame is about 1,000 pixels: room for antialiasing
      // noise, far less than a moved block or a recolored control.
      maxDiffPixelRatio: 0.001,
    },
  },
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1280, height: 800 },
        ...(emulated
          ? { launchOptions: { args: ['--in-process-gpu', '--disable-gpu', '--no-zygote'] } }
          : {}),
      },
    },
  ],
});
