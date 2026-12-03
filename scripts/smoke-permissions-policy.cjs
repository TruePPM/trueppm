#!/usr/bin/env node
/*
 * Browser smoke test for the deny-by-default Permissions-Policy header (#3851, #5170).
 *
 * Drives a real Chromium through the SPA on a RUNNING stack and fails on any
 * console message about Permissions-Policy / Feature-Policy, on a header that is
 * missing or differs from the shipped value, and on a policy that denies a
 * feature the app uses (clipboard copy of share links, fullscreen) or allows one
 * it is meant to deny. It does not start a stack.
 *
 * The header is set by the web tier's nginx (Compose templates, the Helm web
 * ConfigMap, the baked web image). Point TRUEPPM_SMOKE_BASE_URL at that nginx for
 * a real result. Against the Vite dev server, which sends no such header, set
 * TRUEPPM_SMOKE_INJECT_POLICY=1 to add the shipped value to every document
 * response: that tests the browser's enforcement of the policy over the SPA's
 * code, not any nginx rendering, and the summary says so.
 *
 * Environment:
 *   TRUEPPM_SMOKE_BASE_URL      default http://localhost:5173
 *   TRUEPPM_SMOKE_USER          sign-in username; omit to skip the signed-in flows
 *   TRUEPPM_SMOKE_PASSWORD
 *   TRUEPPM_SMOKE_PROJECT_ID    project for schedule/board; default: first listed
 *   TRUEPPM_SMOKE_SHARE_PATHS   comma-separated public share paths, e.g.
 *                               /share/schedule/<token>; default: one with a
 *                               dummy token (renders the share page's error state)
 *   TRUEPPM_SMOKE_INJECT_POLICY 1 = add the header (dev server only)
 *
 * Run from the repo root:  node scripts/smoke-permissions-policy.cjs
 * Exit 0 = every step that ran passed; the summary lists steps that were skipped.
 */
'use strict';

const path = require('node:path');
const { createRequire } = require('node:module');

// Playwright is a dependency of packages/web, not of the repo root.
const webRequire = createRequire(path.join(__dirname, '..', 'packages', 'web', 'package.json'));
const { chromium } = webRequire('playwright');

// Maintained by hand: keep in step with web.securityHeaders.permissionsPolicy
// and the nginx templates. scripts/check-nginx-security-headers.sh asserts the
// templates deny each feature, but it does not read this constant.
const SHIPPED_POLICY = 'camera=(), microphone=(), geolocation=(), payment=(), usb=()';
const DENIED = ['camera', 'microphone', 'geolocation', 'payment', 'usb'];
const USED = ['clipboard-write', 'fullscreen'];
const POLICY_MESSAGE = /permissions[- ]policy|feature[- ]policy/i;

const base = (process.env.TRUEPPM_SMOKE_BASE_URL || 'http://localhost:5173').replace(/\/$/, '');
const inject = process.env.TRUEPPM_SMOKE_INJECT_POLICY === '1';
const user = process.env.TRUEPPM_SMOKE_USER || '';
const password = process.env.TRUEPPM_SMOKE_PASSWORD || '';
const sharePaths = (process.env.TRUEPPM_SMOKE_SHARE_PATHS || '/share/schedule/smoke-dummy-token')
  .split(',')
  .map((p) => p.trim())
  .filter(Boolean);

const results = [];
const record = (step, status, detail = '') => {
  results.push({ step, status, detail });
  console.log(`${status.padEnd(4)} ${step}${detail ? ` - ${detail}` : ''}`);
};

async function checkDocument(page, step, response) {
  const header = response ? response.headers()['permissions-policy'] : undefined;
  if (!inject && header !== SHIPPED_POLICY) {
    record(step, 'FAIL', `Permissions-Policy header is ${JSON.stringify(header)}, expected the shipped value`);
    return;
  }
  const verdict = await page.evaluate(
    ({ denied, used }) => {
      const fp = document.featurePolicy;
      if (!fp) return { error: 'document.featurePolicy is unavailable in this browser' };
      return {
        allowedButDenied: denied.filter((f) => fp.allowsFeature(f)),
        deniedButUsed: used.filter((f) => !fp.allowsFeature(f)),
      };
    },
    { denied: DENIED, used: USED },
  );
  if (verdict.error) record(step, 'FAIL', verdict.error);
  else if (verdict.allowedButDenied.length) record(step, 'FAIL', `allowed: ${verdict.allowedButDenied.join(', ')}`);
  else if (verdict.deniedButUsed.length) record(step, 'FAIL', `denies a feature the app uses: ${verdict.deniedButUsed.join(', ')}`);
  else record(step, 'PASS');
}

async function visit(page, step, url) {
  const response = await page.goto(url, { waitUntil: 'networkidle' });
  await checkDocument(page, step, response);
}

async function main() {
  const browser = await chromium.launch();
  const context = await browser.newContext();
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base });
  const consoleHits = [];
  context.on('console', (msg) => {
    if (POLICY_MESSAGE.test(msg.text())) consoleHits.push(`[${msg.type()}] ${msg.text()}`);
  });
  context.on('weberror', (err) => {
    if (POLICY_MESSAGE.test(String(err.error()))) consoleHits.push(`[pageerror] ${err.error()}`);
  });
  if (inject) {
    await context.route('**/*', async (route) => {
      if (route.request().resourceType() !== 'document') return route.continue();
      const response = await route.fetch();
      await route.fulfill({ response, headers: { ...response.headers(), 'permissions-policy': SHIPPED_POLICY } });
    });
  }
  const page = await context.newPage();

  await visit(page, 'sign-in page', `${base}/login`);

  if (user && password) {
    await page.getByLabel('Email').fill(user);
    await page.getByLabel('Password', { exact: true }).fill(password);
    await page.getByRole('button', { name: /sign in/i }).click();
    await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 15000 });
    record('sign in', 'PASS');
    let projectId = process.env.TRUEPPM_SMOKE_PROJECT_ID || '';
    if (!projectId) {
      await page.goto(`${base}/projects`, { waitUntil: 'networkidle' });
      const href = await page.locator('a[href^="/projects/"]').first().getAttribute('href').catch(() => null);
      projectId = href ? href.split('/')[2] : '';
    }
    if (projectId) {
      await visit(page, 'schedule', `${base}/projects/${projectId}/schedule`);
      await visit(page, 'board', `${base}/projects/${projectId}/board`);
    } else {
      record('schedule / board', 'SKIP', 'no project found; set TRUEPPM_SMOKE_PROJECT_ID');
    }
  } else {
    record('sign in, schedule, board', 'SKIP', 'TRUEPPM_SMOKE_USER / TRUEPPM_SMOKE_PASSWORD not set');
  }

  // The share dialogs copy with navigator.clipboard.writeText; fullscreen is not
  // used today but is listed in the #3851 test plan. Both must survive the policy.
  const clip = await page.evaluate(async () => {
    try {
      await navigator.clipboard.writeText('trueppm-smoke');
      return (await navigator.clipboard.readText()) === 'trueppm-smoke' ? 'ok' : 'read back differs';
    } catch (e) {
      return String(e);
    }
  });
  record('clipboard copy', clip === 'ok' ? 'PASS' : 'FAIL', clip === 'ok' ? '' : clip);
  const fs = await page.evaluate(async () => {
    if (!document.fullscreenEnabled) return 'document.fullscreenEnabled is false';
    return 'ok';
  });
  record('fullscreen allowed', fs === 'ok' ? 'PASS' : 'FAIL', fs === 'ok' ? '' : fs);

  for (const p of sharePaths) await visit(page, `public share page ${p}`, `${base}${p}`);

  record('attachment upload / download', 'SKIP', 'not driven; uses fetch and Blob download, which no listed feature gates');

  if (consoleHits.length) record('console', 'FAIL', consoleHits.join(' | '));
  else record('console', 'PASS', 'no Permissions-Policy / Feature-Policy messages');

  await browser.close();
  console.log(
    `\nTarget: ${base}${inject ? ' (header INJECTED by this script: browser enforcement only, not an nginx rendering)' : ''}`,
  );
  process.exitCode = results.some((r) => r.status === 'FAIL') ? 1 : 0;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
