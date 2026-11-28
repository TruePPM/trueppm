import { mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { expect, test, type Page } from '@playwright/test';

/**
 * Schedule scale benchmark (#3832): what the BROWSER pays to open a project of
 * N tasks. Every other published figure is server-side.
 *
 * Environment:
 *   BENCH_PROJECT_NAME  exact name of the seeded project (required)
 *   BENCH_PAYLOAD       `current` (default) | `slim`
 *   BENCH_SLIM_PARAM    required for `slim`: a `key=value` query pair appended to
 *                       every GET /tasks/ request. There is no slim projection in
 *                       the tree yet (#3382), so nothing here invents one: the run
 *                       refuses `slim` until the server defines the parameter.
 *   BENCH_EMAIL / BENCH_PASSWORD   login (defaults to the CI integration user)
 *   BENCH_OUT           result directory (default test-results/bench)
 *
 * Signals, all taken from outside the app so no production code changes:
 *   first bar   first rAF tick on which the bars canvas has a non-transparent pixel
 *   interactive first moment after first bar with a 1 s window free of long tasks
 *   heap        CDP JSHeapUsedSize after a forced GC
 *   hit-test    pointermove dispatch -> next animation frame, while wheel-scrolling
 */

const EMAIL =
  process.env['BENCH_EMAIL'] ?? process.env['INTEGRATION_USER_EMAIL'] ?? 'ci@trueppm.test';
const PASSWORD =
  process.env['BENCH_PASSWORD'] ?? process.env['INTEGRATION_USER_PASSWORD'] ?? 'ci-integration-pw';
const PROJECT_NAME = process.env['BENCH_PROJECT_NAME'] ?? '';
const PAYLOAD = process.env['BENCH_PAYLOAD'] ?? 'current';
const SLIM_PARAM = process.env['BENCH_SLIM_PARAM'] ?? '';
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

function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? null;
}

async function login(page: Page): Promise<string> {
  await page.goto('/login');
  await page.getByLabel('Email').fill(EMAIL);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  const tokenResponse = page.waitForResponse(
    (res) => res.url().includes('/api/v1/auth/token/') && res.request().method() === 'POST',
  );
  await page.getByRole('button', { name: 'Sign in' }).click();
  const res = await tokenResponse;
  await expect(page).not.toHaveURL(/\/login/, { timeout: 30_000 });
  return ((await res.json()) as { access?: string }).access ?? '';
}

test.describe('Schedule scale benchmark', () => {
  test.skip(PROJECT_NAME === '', 'BENCH_PROJECT_NAME is not set');

  test(`open the Schedule (${PROJECT_NAME}, ${PAYLOAD} payload)`, async ({ browser }) => {
    if (PAYLOAD !== 'current' && PAYLOAD !== 'slim') {
      throw new Error(`BENCH_PAYLOAD must be current or slim, got ${PAYLOAD}`);
    }
    if (PAYLOAD === 'slim' && !SLIM_PARAM.includes('=')) {
      throw new Error(
        'BENCH_PAYLOAD=slim needs BENCH_SLIM_PARAM=key=value. The slim projection (#3382) ' +
          'has not shipped; this harness will not fake one.',
      );
    }

    const ctx = await browser.newContext();
    const page = await ctx.newPage();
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
    const projectId = found?.id ?? '';

    // Fresh page in the same (already authenticated) context, so the login
    // page's own work and the lookup above are not in the numbers.
    await page.close();
    const run = await ctx.newPage();

    let taskBytes = 0;
    let taskRequests = 0;
    run.on('response', (res) => {
      if (res.request().method() !== 'GET' || !/\/api\/v1\/tasks\/\?/.test(res.url())) return;
      taskRequests += 1;
      void res.body().then((b) => {
        taskBytes += b.length;
      });
    });
    if (PAYLOAD === 'slim') {
      await run.route(/\/api\/v1\/tasks\/\?/, async (route) => {
        const url = new URL(route.request().url());
        const [k, v] = SLIM_PARAM.split('=');
        url.searchParams.set(k ?? '', v ?? '');
        await route.continue({ url: url.toString() });
      });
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
    await run.waitForFunction(() => window.__bench.firstBarMs !== null, undefined, {
      timeout: 10 * 60_000,
      polling: 250,
    });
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
    const moves = (await run.evaluate(() => window.__bench.moves.slice())).sort((a, b) => a - b);

    const result = {
      issue: 3832,
      recordedAt: new Date().toISOString(),
      machine: {
        os: `${os.type()} ${os.release()} (${os.platform()} ${os.arch()})`,
        cpu: os.cpus()[0]?.model ?? 'unknown',
        cores: os.cpus().length,
        memGiB: Math.round(os.totalmem() / 2 ** 30),
        browser: `${browser.browserType().name()} ${browser.version()}`,
        baseURL: process.env['BENCH_BASE_URL'] ?? 'http://127.0.0.1:4173',
      },
      project: PROJECT_NAME,
      taskCount: found?.count ?? null,
      payload: PAYLOAD,
      slimParam: PAYLOAD === 'slim' ? SLIM_PARAM : null,
      taskRequests,
      taskPayloadBytes: taskBytes,
      firstBarMs: Math.round(firstBarMs ?? -1),
      interactiveMs: Math.round(interactiveMs),
      wallToFirstBarMs,
      jsHeapUsedMiB: heapUsed === null ? null : +(heapUsed / 2 ** 20).toFixed(1),
      jsHeapTotalMiB: heapTotal === null ? null : +(heapTotal / 2 ** 20).toFixed(1),
      longTasksDuringLoad: {
        count: loadLongTasks.length,
        totalMs: Math.round(loadLongTasks.reduce((s, t) => s + t.duration, 0)),
        maxMs: Math.round(loadLongTasks.reduce((m, t) => Math.max(m, t.duration), 0)),
      },
      pointerMoveToFrameMs: {
        samples: moves.length,
        p50: percentile(moves, 50),
        p95: percentile(moves, 95),
        max: moves.at(-1) ?? null,
      },
    };

    mkdirSync(OUT_DIR, { recursive: true });
    const file = path.join(
      OUT_DIR,
      `schedule-${PROJECT_NAME.replace(/\W+/g, '-')}-${PAYLOAD}.json`,
    );
    writeFileSync(file, JSON.stringify(result, null, 2));
    console.log(JSON.stringify(result, null, 2));
    await ctx.close();
    expect(result.firstBarMs).toBeGreaterThan(0);
  });
});
