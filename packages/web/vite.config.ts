import { execSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { defineConfig } from 'vite';
import type { PluginOption } from 'vite';
import react from '@vitejs/plugin-react';
import istanbul from 'vite-plugin-istanbul';
import { VitePWA } from 'vite-plugin-pwa';
import { resolve } from 'node:path';

const buildSha = (() => {
  try {
    return execSync('git rev-parse --short HEAD').toString().trim();
  } catch {
    return 'dev';
  }
})();

const appVersion = (() => {
  try {
    const pkg = JSON.parse(readFileSync(resolve(__dirname, 'package.json'), 'utf-8')) as {
      version: string;
    };
    return pkg.version;
  } catch {
    return '0.0.0';
  }
})();

// API_URL (no VITE_ prefix) is the server-side proxy target used only by
// the Vite dev server — it is never exposed to the browser bundle.
// Set to http://api:8000 in Docker Compose so the proxy reaches the api
// container by name.  Unset on the host falls back to http://localhost:8000.
// API_URL (no VITE_ prefix) is server-side only — used by the Vite dev proxy,
// never exposed to the browser bundle.  Set to http://api:8000 in Docker Compose
// so the proxy reaches the api container by name; unset on the host falls back
// to http://localhost:8000.
const apiUrl = process.env['API_URL'] ?? 'http://localhost:8000';
const wsUrl = apiUrl.replace(/^http/, 'ws');

// DEV_SERVER_ALLOWED_HOSTS (no VITE_ prefix — server-side only, same reasoning
// as API_URL above) extends Vite's Host-header allowlist for the dev server.
// Unset, `allowedHosts` is omitted entirely and Vite's own default applies
// (localhost/127.0.0.1/the configured --host). Comma-separated so a compose
// override can add exactly one extra name without disabling the check
// (`allowedHosts: true`, which accepts every Host header).
const devServerAllowedHosts = process.env['DEV_SERVER_ALLOWED_HOSTS']?.split(',').filter(Boolean);

// E2E coverage build (issue #2117). Gated on VITE_COVERAGE so the production
// build is never instrumented. The instrumented modules populate
// `window.__coverage__`; the Playwright coverage fixture (e2e/fixtures/coverage.ts)
// reads it per test and the merge script emits an LCOV that SonarCloud imports
// alongside the vitest report — so UI files exercised only by E2E stop reading as
// 0% covered. Instrument the same product surface vitest measures (exclude tests,
// generated types, test doubles) so the two reports union cleanly rather than
// double-counting or measuring throwaway files.
const coverage = process.env['VITE_COVERAGE'] === 'true';
const coveragePlugins: PluginOption[] = coverage
  ? [
      istanbul({
        include: ['src/**/*.ts', 'src/**/*.tsx'],
        exclude: [
          'node_modules',
          'src/test/**',
          'src/**/*.test.ts',
          'src/**/*.test.tsx',
          'src/**/*.d.ts',
          // Hand-maintained, despite the generate:types script (#2609). Excluded
          // because it is a pure type-declaration file with no runtime code, not
          // because a generator owns it.
          'src/api/types.ts',
          'src/features/schedule/engine/GanttEngineStub.ts', // test double
        ],
        extension: ['.ts', '.tsx'],
        requireEnv: false,
        forceBuildInstrument: true, // instrument during `vite build`, not just dev
      }),
    ]
  : [];

// Writes dist/asset-files.json: every file the build put under assets/, read
// back from disk after the bundle is written (ADR-1249, #4341). Vite's
// asset-manifest.json is not a complete list: it omits the CPM worker chunk
// that `new Worker(new URL(...))` emits. The next release's image copies this
// release's assets by THIS list, and the prior-release check verifies by it, so
// a file missing from it would be dropped one upgrade later.
function assetFilesList(): PluginOption {
  let outDir = 'dist';
  return {
    name: 'trueppm:asset-files',
    apply: 'build',
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
    },
    closeBundle() {
      const files = (
        readdirSync(resolve(outDir, 'assets'), {
          recursive: true,
          withFileTypes: true,
        }) as import('node:fs').Dirent[]
      )
        .filter((d) => d.isFile())
        .map(
          (d) =>
            `assets/${resolve(d.parentPath, d.name).slice(resolve(outDir, 'assets').length + 1)}`,
        )
        // Code-unit order, not localeCompare: the build host's ICU locale must
        // not change the emitted file.
        .sort((a, b) => Number(a > b) - Number(a < b));
      writeFileSync(resolve(outDir, 'asset-files.json'), `${JSON.stringify({ files }, null, 1)}\n`);
    },
  };
}

// Installable PWA shell (ADR-1523, #1425). One worker at /sw.js, scope `/`.
// - Precache the whole build (every route chunk, fonts, icons), so any route's
//   CODE loads offline; what is "not cached" offline is DATA (ADR-1523 §5).
// - NO runtime route for /api/: the worker never caches an API response or sees a
//   token. The My Work offline read is a page-owned, user-bound IndexedDB snapshot.
// - Navigations fall back to the precached index.html, except server-owned paths,
//   which must reach the network as if there were no worker (an OIDC callback or
//   /admin/ served the SPA shell would break silently).
// - skipWaiting + clientsClaim, and the page never reloads on update
//   (src/lib/pwa/registerServiceWorker.ts): an old tab keeps its JS, and its lazy
//   chunks fall through to the network, where ADR-1249's previous-asset window
//   serves them.
// - `injectRegister: false`: registration is our own guarded module. The worker is
//   not built for the dev server (it would cache-poison HMR).
const PWA_NAVIGATE_FALLBACK_DENYLIST = [
  /^\/api\//,
  /^\/ws\//,
  /^\/admin\//,
  /^\/static\//,
  /^\/media\//,
  /^\/asset-manifest\.json$/,
  /^\/asset-files\.json$/,
];

const pwa = VitePWA({
  strategies: 'generateSW',
  injectRegister: false,
  registerType: 'autoUpdate',
  filename: 'sw.js',
  manifestFilename: 'manifest.webmanifest',
  includeAssets: [
    'favicon.svg',
    'app-icon.svg',
    'apple-touch-icon.png',
    'theme-init.js',
    'boot-guard.js',
  ],
  manifest: {
    id: '/',
    name: 'TruePPM',
    short_name: 'TruePPM',
    description: 'Scheduling that tells the truth — project, program, and portfolio management.',
    start_url: '/',
    scope: '/',
    display: 'standalone',
    theme_color: '#1B2A4A',
    background_color: '#1B2A4A',
    lang: 'en',
    icons: [
      { src: '/pwa-192x192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/pwa-512x512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      {
        src: '/pwa-maskable-512x512.png',
        sizes: '512x512',
        type: 'image/png',
        purpose: 'maskable',
      },
    ],
  },
  workbox: {
    globPatterns: ['**/*.{js,css,html,woff2,svg,png,webmanifest}'],
    // Precache must be complete: a chunk silently skipped for size would be the one
    // route that blank-screens offline. 6 MiB covers the largest chunk with headroom;
    // a bigger one fails the build instead of shipping an incomplete shell.
    //
    // The istanbul-instrumented e2e build (VITE_COVERAGE, #2117) inflates the index
    // chunk past 6 MiB, so it gets a much larger ceiling (#5411). It is a throwaway
    // bundle that is never deployed, so completeness of its precache is not at stake;
    // the production limit above is unchanged.
    maximumFileSizeToCacheInBytes: (coverage ? 64 : 6) * 1024 * 1024,
    navigateFallback: '/index.html',
    navigateFallbackDenylist: PWA_NAVIGATE_FALLBACK_DENYLIST,
    cleanupOutdatedCaches: true,
    // Inline the Workbox runtime: a separate hashed workbox-*.js at the dist root is
    // outside ADR-1249's assets/ window, so an old sw.js importing it from a new pod
    // would get the SPA fallback (text/html) and fail to install.
    inlineWorkboxRuntime: true,
    skipWaiting: true,
    clientsClaim: true,
    // No `runtimeCaching`: deliberately. See the header comment and ADR-1523 §2.
  },
  devOptions: { enabled: false },
});

export default defineConfig({
  plugins: [react(), ...coveragePlugins, assetFilesList(), pwa],
  define: {
    __BUILD_SHA__: JSON.stringify(buildSha),
    __APP_VERSION__: JSON.stringify(appVersion),
  },
  build: {
    // A non-dot path, not Vite's default `.vite/manifest.json` (#4341
    // residual gap): the manifest is the reference source
    // scripts/check-served-assets.sh needs to verify a lazily-`import()`ed
    // route chunk actually shipped in the image, independent of what
    // index.html happens to reference. A dot-directory risks being excluded
    // by an operator's own ingress/ nginx config or by a drill that globs
    // `assets/`; serving it at the dist root under the existing
    // `location /` SPA block carries no such risk, and every chunk name in
    // it is already public (it is derivable from the JS bundle itself).
    manifest: 'asset-manifest.json',
  },
  resolve: {
    alias: {
      '@': resolve(__dirname, 'src'),
    },
  },
  server: {
    ...(devServerAllowedHosts && devServerAllowedHosts.length > 0
      ? { allowedHosts: devServerAllowedHosts }
      : {}),
    proxy: {
      '/api': {
        target: apiUrl,
        changeOrigin: true,
      },
      // Narrow to /ws/v1/ so only API WebSocket paths are forwarded.
      // Other /ws/* connections (browser extensions, HMR noise) are not proxied.
      '/ws/v1': {
        target: wsUrl,
        ws: true,
      },
    },
  },
});
