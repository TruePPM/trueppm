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
 *   TRUEPPM_SMOKE_ATTACHMENTS   1 = upload a small PDF to that project's first
 *                               task, download it, then delete it (a write to the
 *                               install, so off unless asked for)
 *   TRUEPPM_SMOKE_SHARE_PATHS   comma-separated public share paths, e.g.
 *                               /share/schedule/<token>; default: one with a
 *                               dummy token (renders the share page's error state)
 *   TRUEPPM_SMOKE_INJECT_POLICY 1 = add the header (dev server only)
 *
 * Run from the repo root:  node scripts/smoke-permissions-policy.cjs
 * Exit 0 = every step that ran passed; the summary lists steps that were skipped.
 */
'use strict';

const fs = require('node:fs');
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
  const detailSuffix = detail ? ` - ${detail}` : '';
  console.log(`${status.padEnd(4)} ${step}${detailSuffix}`);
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

async function visit(page, step, url, { signedIn = false, landmark = null } = {}) {
  const response = await page.goto(url, { waitUntil: 'networkidle' });
  // A full load restores the session from the refresh cookie. If that fails the
  // SPA shows the sign-in page or a signed-out dialog, and a header check alone
  // would pass on a page that never rendered.
  if (signedIn) {
    const signedOut = await page.getByRole('dialog', { name: /signed out/i }).count();
    if (new URL(page.url()).pathname.startsWith('/login') || signedOut) {
      record(step, 'FAIL', `the session did not survive the page load (at ${new URL(page.url()).pathname})`);
      return;
    }
    // Staying signed in is not enough: an error boundary or the "project isn't
    // available" state also leaves the session intact. Wait for a landmark only
    // the real page renders (the page's own toolbar) before trusting the check.
    if (landmark) {
      try {
        await page.getByRole('toolbar', { name: landmark }).first().waitFor({ timeout: 15000 });
      } catch {
        const gone = await page.getByRole('heading', { name: /project isn.t available/i }).count();
        record(
          step,
          'FAIL',
          gone
            ? 'the page rendered "This project isn\'t available" instead of the page'
            : `the toolbar named ${landmark} never appeared; the page did not render`,
        );
        return;
      }
    }
  }
  await checkDocument(page, step, response);
}

// Upload a file to the project's first task from inside the page (multipart
// fetch, as useCreateAttachment does), then download it the way
// AttachmentSection does: fetch a signed URL and open it in a new window. The
// requests run in the document under test, so a policy that blocked them would
// fail here. The attachment is deleted afterwards. On the filesystem storage
// backend the signed-url endpoint answers 501 by design (signed URLs need an
// S3/GCS backend), so the download half is recorded as skipped there.
async function attachmentRoundTrip(page, context, projectId, access) {
  const payload = `trueppm-smoke-${Date.now()}`;
  const uploaded = await page.evaluate(
    async ({ projectId, access, payload }) => {
      const auth = { Authorization: `Bearer ${access}` };
      const listed = await fetch(`/api/v1/tasks/?project=${projectId}`, {
        headers: auth,
      });
      if (!listed.ok) return { error: `task list returned ${listed.status}` };
      const body = await listed.json();
      const task = (Array.isArray(body) ? body : body.results || [])[0];
      if (!task) return { noTasks: true };
      const form = new FormData();
      // A PDF: the default attachment allowlist refuses text/plain. The server
      // sniffs the magic bytes, so the body must start like a real PDF.
      const pdf = `%PDF-1.4\n% ${payload}\n%%EOF\n`;
      form.append('file', new Blob([pdf], { type: 'application/pdf' }), 'smoke.pdf');
      const base = `/api/v1/projects/${projectId}/tasks/${task.id}/attachments/`;
      const created = await fetch(base, {
        method: 'POST',
        headers: auth,
        body: form,
      });
      if (!created.ok)
        return {
          error: `upload returned ${created.status}: ${(await created.text()).slice(0, 200)}`,
        };
      const attachment = await created.json();
      const signed = await fetch(`${base}${attachment.id}/signed-url/`, {
        headers: auth,
      });
      return {
        remove: `${base}${attachment.id}/`,
        signedStatus: signed.status,
        url: signed.ok ? (await signed.json()).url : '',
      };
    },
    { projectId, access, payload },
  );
  if (uploaded.noTasks) {
    record('attachment upload / download', 'SKIP', 'the project has no tasks to attach to; add one or set TRUEPPM_SMOKE_PROJECT_ID');
    return;
  }
  if (uploaded.error) {
    record('attachment upload', 'FAIL', uploaded.error);
    return;
  }
  record('attachment upload', 'PASS');
  try {
    await downloadHalf(page, context, uploaded, payload);
  } catch (err) {
    record('attachment download', 'FAIL', `threw: ${String(err).slice(0, 200)}`);
  }
  // Say so when the cleanup fails: the run wrote to the install, and a stray
  // smoke.pdf on a real task must not go unreported. Runs even if the download
  // half threw.
  let removed;
  try {
    removed = await page.evaluate(
      async ({ remove, access }) =>
        (await fetch(remove, { method: 'DELETE', headers: { Authorization: `Bearer ${access}` } })).status,
      { remove: uploaded.remove, access },
    );
  } catch (err) {
    record('attachment cleanup', 'FAIL', `DELETE ${uploaded.remove} threw (${String(err).slice(0, 120)}); remove it by hand`);
    return;
  }
  if (removed >= 300) record('attachment cleanup', 'FAIL', `DELETE ${uploaded.remove} returned ${removed}; remove it by hand`);
}

async function downloadHalf(page, context, uploaded, payload) {
  if (uploaded.url) {
    // A storage response the browser saves instead of rendering starts the
    // download as the window opens, so listen before opening it: a listener
    // added afterwards can miss the event and then wait on a window that never
    // loads.
    let onDownload;
    const downloaded = new Promise((resolve) => {
      onDownload = resolve;
    });
    const listen = (p) => p.on('download', onDownload);
    page.on('download', onDownload);
    context.on('page', listen);
    let popup;
    let timer;
    let download;
    try {
      [popup] = await Promise.all([
        context.waitForEvent('page'),
        page.evaluate((url) => {
          window.open(url, '_blank');
        }, uploaded.url),
      ]);
      const saved = await Promise.race([
        downloaded,
        new Promise((resolve) => {
          timer = setTimeout(resolve, 15000, null);
        }),
      ]);
      if (saved) {
        download = fs.readFileSync(await saved.path(), 'utf8');
      } else {
        await popup.waitForLoadState();
        download = (await popup.textContent('body')) ?? '';
      }
    } finally {
      clearTimeout(timer);
      context.off('page', listen);
      page.off('download', onDownload);
      await popup?.close().catch(() => {});
    }
    if (download.includes(payload)) record('attachment download', 'PASS');
    else
      record(
        'attachment download',
        'FAIL',
        `the file did not carry the uploaded bytes: ${JSON.stringify(download.slice(0, 120))}`,
      );
  } else if (uploaded.signedStatus === 501) {
    record(
      'attachment download',
      'SKIP',
      'signed-url answered 501: this storage backend cannot sign URLs (S3/GCS can)',
    );
  } else {
    record('attachment download', 'FAIL', `signed-url returned ${uploaded.signedStatus}`);
  }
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
    // The SPA keeps its access token in memory. Read it off the sign-in form's own
    // token response rather than signing in a second time: the token endpoint is
    // throttled, and a repeated run would trip it.
    const tokenResponse = page.waitForResponse(
      (r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/v1/auth/token/',
    );
    await page.getByRole('button', { name: /sign in/i }).click();
    const signIn = await tokenResponse;
    await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 15000 });
    record('sign in', 'PASS');
    const access = signIn.ok() ? (await signIn.json()).access || '' : '';
    let projectId = process.env.TRUEPPM_SMOKE_PROJECT_ID || '';
    if (!projectId && access) {
      const listed = await page.request.get(`${base}/api/v1/projects/`, {
        headers: { Authorization: `Bearer ${access}` },
      });
      const body = listed.ok() ? await listed.json() : [];
      const rows = Array.isArray(body) ? body : body.results || [];
      projectId = rows.length ? rows[0].id : '';
    }
    if (projectId) {
      await visit(page, 'schedule', `${base}/projects/${projectId}/schedule`, {
        signedIn: true,
        landmark: 'Schedule toolbar',
      });
      await visit(page, 'board', `${base}/projects/${projectId}/board`, {
        signedIn: true,
        // The redesigned board (default) and the classic board name it differently.
        landmark: /^Board (controls|toolbar)$/,
      });
      if (process.env.TRUEPPM_SMOKE_ATTACHMENTS !== '1') {
        record('attachment upload / download', 'SKIP', 'writes to the install; set TRUEPPM_SMOKE_ATTACHMENTS=1');
      } else if (access) await attachmentRoundTrip(page, context, projectId, access);
      else
        record(
          'attachment upload / download',
          'FAIL',
          `the sign-in token response carried no access token (${signIn.status()})`,
        );
    } else {
      const why = access ? 'no project listed for this user' : `sign-in returned no access token (${signIn.status()})`;
      record('schedule / board / attachments', 'SKIP', `${why}; set TRUEPPM_SMOKE_PROJECT_ID`);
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
