/**
 * Which Playwright configs cut their web server off from a real backend (#5625).
 *
 * `vite preview` inherits `server.proxy`, so a mocked run whose config loses the
 * `API_URL` override silently sends unmocked requests to `localhost:8000`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlaywrightTestConfig } from '@playwright/test';

/** Spelled out, not imported: a change to the shared constant must show up here. */
const UNANSWERED = 'http://127.0.0.1:9';

function webServerOf(config: PlaywrightTestConfig) {
  const server = config.webServer;
  if (!server || Array.isArray(server)) throw new Error('expected exactly one webServer');
  return server;
}

describe('Playwright web server proxy target', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('API_URL', 'http://localhost:8000');
    vi.stubEnv('BENCH_DRY_RUN', '');
  });
  afterEach(() => vi.unstubAllEnvs());

  it('points the mocked suite at an address nothing answers on', async () => {
    const { default: config } = await import('../../playwright.config');
    expect(webServerOf(config).env?.['API_URL']).toBe(UNANSWERED);
  });

  it('keeps the override in the cross-browser config', async () => {
    const { default: config } = await import('../../playwright.crossbrowser.config');
    expect(webServerOf(config).env?.['API_URL']).toBe(UNANSWERED);
  });

  it('overrides the bench dry run', async () => {
    vi.stubEnv('BENCH_DRY_RUN', '1');
    const { default: config } = await import('../../playwright.bench.config');
    expect(webServerOf(config).env?.['API_URL']).toBe(UNANSWERED);
  });

  it('leaves the integration config to inherit API_URL', async () => {
    const { default: config } = await import('../../playwright.integration.config');
    expect(webServerOf(config).env?.['API_URL']).toBeUndefined();
  });

  it('starts no server for a real bench run', async () => {
    const { default: config } = await import('../../playwright.bench.config');
    expect(config.webServer).toBeUndefined();
  });
});
