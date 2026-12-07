import { mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { expect, test, type Page } from '@playwright/test';

import { setupApiMocks, setupCatchAll } from '../fixtures/api-mocks';
import { setupAuth } from '../fixtures/auth';
import { requireEnv } from '../fixtures/require-env';
import {
  SLIM_CEILING,
  classifyBootstrap,
  machineStamp,
  renderMarkdownTable,
  summarizeLongTasks,
  summarizeMoves,
  validateResult,
  type BenchPayload,
  type BenchResult,
} from './bench-lib';

/**
 * Schedule scale benchmark (#3832): what the BROWSER pays to open a project of
 * N tasks. Every other published figure is server-side.
 *
 * Environment:
 *   BENCH_PROJECT_NAME  exact name of the seeded project (required)
 *   BENCH_PAYLOAD       `slim` (default) | `full`
 *                       slim: the app as shipped (#3382): ONE GET /schedule-tasks/
 *                       paints the first bars, then the full rows are re-read.
 *                       full: GET /schedule-tasks/ is answered 404, which is what a
 *                       server that predates #3382 does, so the Schedule takes the
 *                       full keyset walk only. `current` is accepted as `full`.
 *                       The slim route refuses a project over 20,000 tasks (400
 *                       `schedule_too_large`), and the app then falls back to the
 *                       full walk: a `slim` run at 50k or 100k therefore measures the
 *                       full walk, and `bootstrap.outcome` says so.
 *   BENCH_DRY_RUN       `1`: no stack. Mocks the API with BENCH_DRY_TASKS (default
 *                       500) generated tasks to prove the harness runs end to end.
 *                       Its results are labeled dryRun and are NOT measurements.
 *   BENCH_EMAIL / BENCH_PASSWORD   login. BENCH_EMAIL defaults to the CI integration user;
 *                       the password has no default (BENCH_PASSWORD or INTEGRATION_USER_PASSWORD, required)
 *   BENCH_OUT           result directory (default test-results/bench)
 *
 * A wait that never reaches first bar writes `failure-<payload>.log` (console,
 * page errors, failed and 4xx/5xx requests) and `.png` into BENCH_OUT (#5263).
 *
 * Signals, all taken from outside the app so no production code changes:
 *   first bar   first rAF tick on which the bars canvas has a non-transparent pixel
 *   interactive first moment after first bar with a 1 s window free of long tasks
 *   heap        CDP JSHeapUsedSize after a forced GC
 *   hit-test    pointermove dispatch -> next animation frame, while wheel-scrolling
 */

const EMAIL =
  process.env['BENCH_EMAIL'] ?? process.env['INTEGRATION_USER_EMAIL'] ?? 'ci@trueppm.test';
const RAW_PAYLOAD = process.env['BENCH_PAYLOAD'] ?? 'slim';
const PAYLOAD: BenchPayload = RAW_PAYLOAD === 'slim' ? 'slim' : 'full';
const DRY_RUN = process.env['BENCH_DRY_RUN'] === '1';
const PROJECT_NAME = DRY_RUN ? 'Bench dry run' : (process.env['BENCH_PROJECT_NAME'] ?? '');
const DRY_TASKS = Number(process.env['BENCH_DRY_TASKS'] ?? 500);
const DRY_PROJECT_ID = 'bench-dry-00000000-0000-0000-0000-000000000001';
const OUT_DIR = process.env['BENCH_OUT'] ?? 'test-results/bench';
const MOVES = 300;

interface BenchProbe {
  firstBarMs: number | null;
  longTasks: Array<{ start: number; duration: number }>;
  moves: number[];
}

declare global {
  interface Window {
    __bench: BenchProbe;
    __benchStartHitProbe: () => void;
  }
}

async function login(page: Page): Promise<string> {
  // Read here, not at module load: BENCH_DRY_RUN=1 never logs in and needs no password.
  const password = requireEnv('BENCH_PASSWORD', 'INTEGRATION_USER_PASSWORD');
  await page.goto('/login');
  await page.getByLabel('Email').fill(EMAIL);
  await page.getByLabel('Password', { exact: true }).fill(password);
  const tokenResponse = page.waitForResponse(
    (res) => res.url().includes('/api/v1/auth/token/') && res.request().method() === 'POST',
  );
  await page.getByRole('button', { name: 'Sign in' }).click();
  const res = await tokenResponse;
  await expect(page).not.toHaveURL(/\/login/, { timeout: 30_000 });
  return ((await res.json()) as { access?: string }).access ?? '';
}

/** A full-shape-enough task row for the mocked dry run (a flat project, no links). */
function dryTask(i: number) {
  // Dates near today: the Gantt opens on the current window, and a bar outside it
  // would never paint, so the first-bar probe would wait forever.
  const iso = (offsetDays: number): string =>
    new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);
  const startOffset = i % 20;
  return {
    id: `bench-dry-task-${i}`,
    wbs_path: String(i + 1),
    name: `Dry run task ${i + 1}`,
    early_start: iso(startOffset),
    early_finish: iso(startOffset + 3),
    planned_start: iso(startOffset),
    duration: 4,
    percent_complete: 0,
    is_critical: i % 7 === 0,
    is_milestone: false,
    is_summary: false,
    parent_id: null,
    status: 'NOT_STARTED',
    total_float: null,
    predecessor_count: 0,
    is_blocked: false,
    linked_risks_count: 0,
    linked_risks_max_severity: null,
  };
}

test.describe('Schedule scale benchmark', () => {
  test.skip(PROJECT_NAME === '', 'BENCH_PROJECT_NAME is not set');

  test(`open the Schedule (${PROJECT_NAME}, ${PAYLOAD} payload)`, async ({ browser }) => {
    if (!['slim', 'full', 'current'].includes(RAW_PAYLOAD)) {
      throw new Error(`BENCH_PAYLOAD must be slim or full, got ${RAW_PAYLOAD}`);
    }

    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    let projectId: string;
    let taskCount: number | null;
    if (DRY_RUN) {
      projectId = DRY_PROJECT_ID;
      taskCount = DRY_TASKS;
      await setupAuth(page);
      await setupCatchAll(page);
      await setupApiMocks(page, {
        projects: [
          {
            id: DRY_PROJECT_ID,
            name: PROJECT_NAME,
            description: '',
            start_date: new Date().toISOString().slice(0, 10),
            calendar: 'default',
          },
        ],
        projectId: DRY_PROJECT_ID,
        tasks: [],
      });
      // The default mock serves the whole array for every page, so a walk over
      // `count` rows would see each task several times. Slice by page instead.
      const rows = Array.from({ length: DRY_TASKS }, (_, i) => dryTask(i));
      await page.route('**/api/v1/tasks/**', async (route) => {
        const url = new URL(route.request().url());
        if (route.request().method() !== 'GET' || !url.pathname.endsWith('/tasks/')) {
          await route.fallback();
          return;
        }
        const size = Number(url.searchParams.get('page_size') ?? rows.length) || rows.length;
        const pageNo = Number(url.searchParams.get('page') ?? 1) || 1;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            count: rows.length,
            next: null,
            previous: null,
            results: rows.slice((pageNo - 1) * size, pageNo * size),
          }),
        });
      });
    } else {
      const token = await login(page);
      const found = await page.evaluate(
        async ([tk, name]) => {
          const res = await fetch(
            `/api/v1/projects/?page_size=100&search=${encodeURIComponent(name)}`,
            { headers: { Authorization: `Bearer ${tk}` } },
          );
          const data = (await res.json()) as { results: Array<{ id: string; name: string }> };
          const hit = data.results.find((p) => p.name === name);
          if (!hit) return null;
          const t = await fetch(`/api/v1/tasks/?project=${hit.id}&page_size=1`, {
            headers: { Authorization: `Bearer ${tk}` },
          });
          const body = (await t.json()) as { count?: number };
          return { id: hit.id, count: body.count ?? null };
        },
        [token, PROJECT_NAME] as [string, string],
      );
      expect(found, `project "${PROJECT_NAME}" not visible to ${EMAIL}`).not.toBeNull();
      projectId = found?.id ?? '';
      taskCount = found?.count ?? null;
    }

    // Fresh page in the same (already authenticated) context, so the login
    // page's own work and the lookup above are not in the numbers.
    // The dry run keeps its page: the auth seed and API mocks are page-scoped.
    let run = page;
    if (!DRY_RUN) {
      await page.close();
      run = await ctx.newPage();
    }

    // What the measured page said and was refused, kept for a failed wait (#5263).
    const diagnostics: string[] = [];
    const note = (line: string): void => {
      if (diagnostics.length < 500) diagnostics.push(line);
    };
    run.on('console', (m) => note(`console.${m.type()}: ${m.text()}`));
    run.on('pageerror', (e) => note(`pageerror: ${e.stack ?? e.message}`));
    run.on('requestfailed', (r) =>
      note(`requestfailed: ${r.method()} ${r.url()} ${r.failure()?.errorText ?? ''}`),
    );
    run.on('response', (r) => {
      if (r.status() >= 400) note(`http ${r.status()}: ${r.request().method()} ${r.url()}`);
    });

    // Bootstrap and full-walk traffic are counted apart: the slim route's bytes
    // and the full walk's bytes are the two halves of the #3119 decision.
    const traffic = {
      bootstrap: { requests: 0, bytes: 0, status: null as number | null },
      full: { requests: 0, bytes: 0 },
    };
    const pending: Array<Promise<void>> = [];
    run.on('response', (res) => {
      if (res.request().method() !== 'GET') return;
      const url = res.url();
      const isBootstrap = /\/api\/v1\/schedule-tasks\/\?/.test(url);
      const isFull = /\/api\/v1\/tasks\/\?/.test(url);
      if (!isBootstrap && !isFull) return;
      if (isBootstrap) {
        traffic.bootstrap.requests += 1;
        traffic.bootstrap.status = res.status();
      } else {
        traffic.full.requests += 1;
      }
      pending.push(
        res
          .body()
          .then((b) => {
            traffic[isBootstrap ? 'bootstrap' : 'full'].bytes += b.length;
          })
          .catch(() => undefined),
      );
    });
    if (PAYLOAD === 'full') {
      await run.route('**/api/v1/schedule-tasks/**', (route) =>
        route.fulfill({ status: 404, contentType: 'application/json', body: '{}' }),
      );
    }

    await run.addInitScript(() => {
      const probe: BenchProbe = { firstBarMs: null, longTasks: [], moves: [] };
      window.__bench = probe;
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          probe.longTasks.push({ start: e.startTime, duration: e.duration });
        }
      }).observe({ type: 'longtask', buffered: true });

      // Downscale the bars canvas into a 32x16 scratch canvas and read that: a
      // full-size getImageData forces a GPU readback of the whole bitmap and, run
      // every frame, starves the page the benchmark is measuring. Averaging keeps
      // any painted pixel above zero alpha.
      const scratch = document.createElement('canvas');
      scratch.width = 32;
      scratch.height = 16;
      const sg = scratch.getContext('2d', { willReadFrequently: true });
      // Bilinear downscaling by 10x or more samples sparse texels and can skip thin
      // bars entirely; high quality averages (mipmapped), so a few bars still register.
      if (sg) sg.imageSmoothingQuality = 'high';
      const hasPixel = (c: HTMLCanvasElement): boolean => {
        if (!sg || c.width === 0 || c.height === 0) return false;
        sg.clearRect(0, 0, 32, 16);
        sg.drawImage(c, 0, 0, 32, 16);
        const data = sg.getImageData(0, 0, 32, 16).data;
        for (let i = 3; i < data.length; i += 4) if ((data[i] ?? 0) > 0) return true;
        return false;
      };
      const poll = (): void => {
        if (probe.firstBarMs !== null) return;
        // Layer order is bg / bars / interaction (CanvasScheduleTimeline).
        const bars = document.querySelectorAll('canvas')[1];
        if (bars && hasPixel(bars)) probe.firstBarMs = performance.now();
        else setTimeout(poll, 100);
      };
      setTimeout(poll, 100);

      window.__benchStartHitProbe = () => {
        window.addEventListener(
          'pointermove',
          () => {
            const t0 = performance.now();
            requestAnimationFrame(() => probe.moves.push(performance.now() - t0));
          },
          { capture: true },
        );
      };
    });

    const cdp = await ctx.newCDPSession(run);
    await cdp.send('Performance.enable');

    const navStart = Date.now();
    await run.goto(`/projects/${projectId}/schedule`, { waitUntil: 'commit' });
    // The measured page restores its session from the refresh cookie. A refused
    // refresh means no bar can ever appear (the app keeps its shell up, with no
    // redirect to /login), so fail on it at once instead of waiting out the timeout.
    const refused = run
      .waitForEvent('response', {
        predicate: (r) =>
          r.url().includes('/api/v1/auth/token/refresh/') && [401, 403].includes(r.status()),
        timeout: 0,
      })
      .then((r) => {
        throw new Error(
          `the measured page's session refresh was refused (${r.status()}). Behind the vite ` +
            'preview proxy the API needs CSRF_TRUSTED_ORIGINS to name BENCH_BASE_URL.',
        );
      });
    // Losing the race leaves it to reject when the context closes; that is not an error.
    refused.catch(() => undefined);
    try {
      await Promise.race([
        run.waitForFunction(() => window.__bench.firstBarMs !== null, undefined, {
          timeout: 10 * 60_000,
          polling: 250,
        }),
        refused,
      ]);
    } catch (error) {
      mkdirSync(OUT_DIR, { recursive: true });
      const base = path.join(OUT_DIR, `failure-${PAYLOAD}`);
      writeFileSync(`${base}.log`, [`url: ${run.url()}`, ...diagnostics, ''].join('\n'));
      // Best effort: a page with a wedged main thread cannot be captured.
      await run
        .screenshot({ path: `${base}.png`, timeout: 30_000 })
        .catch((e: unknown) => console.log(`screenshot failed: ${String(e)}`));
      console.log(diagnostics.slice(-30).join('\n'));
      throw error;
    }
    const wallToFirstBarMs = Date.now() - navStart;

    // Interactive: a full second with no long task after the first bar.
    const interactiveMs = await run.evaluate(async () => {
      const first = window.__bench.firstBarMs ?? 0;
      for (;;) {
        const lastEnd = window.__bench.longTasks.reduce(
          (m, t) => Math.max(m, t.start + t.duration),
          first,
        );
        if (performance.now() - lastEnd >= 1000) return lastEnd;
        await new Promise((r) => setTimeout(r, 200));
      }
    });
    const firstBarMs = await run.evaluate(() => window.__bench.firstBarMs);

    await cdp.send('HeapProfiler.enable');
    await cdp.send('HeapProfiler.collectGarbage');
    const metrics = (await cdp.send('Performance.getMetrics')).metrics;
    const heapUsed = metrics.find((m) => m.name === 'JSHeapUsedSize')?.value ?? null;
    const heapTotal = metrics.find((m) => m.name === 'JSHeapTotalSize')?.value ?? null;

    const loadLongTasks = await run.evaluate(() => window.__bench.longTasks.slice());

    // Hit-test latency: pointer sweeps while the chart is wheel-scrolled.
    await run.evaluate(() => {
      window.__benchStartHitProbe();
      window.__bench.moves.length = 0;
    });
    const box = await run.locator('canvas').nth(2).boundingBox();
    if (!box) throw new Error('interaction canvas not found');
    for (let i = 0; i < MOVES; i += 1) {
      await run.mouse.move(
        box.x + 60 + ((i * 37) % Math.max(1, box.width - 120)),
        box.y + 50 + ((i * 23) % Math.max(1, box.height - 100)),
      );
      if (i % 5 === 0) await run.mouse.wheel(0, 120);
    }
    await run.waitForTimeout(500);
    const moves = await run.evaluate(() => window.__bench.moves.slice());

    await Promise.all(pending);
    const result: BenchResult = {
      issue: 3832,
      recordedAt: new Date().toISOString(),
      dryRun: DRY_RUN,
      machine: machineStamp(
        {
          type: os.type(),
          release: os.release(),
          platform: os.platform(),
          arch: os.arch(),
          cpuModel: os.cpus()[0]?.model,
          cores: os.cpus().length,
          totalMemBytes: os.totalmem(),
        },
        `${browser.browserType().name()} ${browser.version()}`,
        process.env['BENCH_BASE_URL'] ?? 'http://127.0.0.1:4173',
      ),
      project: PROJECT_NAME,
      taskCount,
      payload: PAYLOAD,
      slimCeiling: SLIM_CEILING,
      bootstrap: {
        outcome: classifyBootstrap(traffic.bootstrap.status, PAYLOAD === 'full'),
        requests: traffic.bootstrap.requests,
        bytes: traffic.bootstrap.bytes,
      },
      fullWalk: { requests: traffic.full.requests, bytes: traffic.full.bytes },
      firstBarMs: Math.round(firstBarMs ?? -1),
      interactiveMs: Math.round(interactiveMs),
      wallToFirstBarMs,
      jsHeapUsedMiB: heapUsed === null ? null : +(heapUsed / 2 ** 20).toFixed(1),
      jsHeapTotalMiB: heapTotal === null ? null : +(heapTotal / 2 ** 20).toFixed(1),
      longTasksDuringLoad: summarizeLongTasks(loadLongTasks),
      pointerMoveToFrameMs: summarizeMoves(moves),
    };

    mkdirSync(OUT_DIR, { recursive: true });
    const file = path.join(
      OUT_DIR,
      `schedule-${PROJECT_NAME.replace(/\W+/g, '-')}-${PAYLOAD}${DRY_RUN ? '-dryrun' : ''}.json`,
    );
    writeFileSync(file, JSON.stringify(result, null, 2));
    writeFileSync(file.replace(/\.json$/, '.md'), `${renderMarkdownTable([result])}\n`);
    console.log(JSON.stringify(result, null, 2));
    await ctx.close();
    expect(validateResult(result), 'result is missing publishable fields').toEqual([]);
  });
});
