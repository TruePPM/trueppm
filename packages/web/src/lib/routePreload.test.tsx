import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { lazyWithPreload, type PreloadGroup } from './preloadableLazy';
import {
  IDLE_FALLBACK_MS,
  PRELOAD_STATE_ATTR,
  preloadAllowed,
  resetRoutePreloadForTests,
  STARTUP_DELAY_MS,
  useRoutePreload,
} from './routePreload';

const order: string[] = [];
function declare(name: string, preload: PreloadGroup, when?: () => boolean) {
  const load = vi.fn(() => {
    order.push(name);
    return Promise.resolve({ default: () => null });
  });
  lazyWithPreload(load, { preload, when });
  return load;
}

// Declared once: the registry lives as long as the module, like the router's.
const shellA = declare('shellA', 'shell');
const shellB = declare('shellB', 'shell');
const flaggedOff = declare('flaggedOff', 'shell', () => false);
const tab = declare('tab', 'project');
shellB.mockImplementationOnce(() => {
  order.push('shellB failed');
  return Promise.reject(new Error('chunk'));
});

function setConnection(value: unknown) {
  Object.defineProperty(navigator, 'connection', { configurable: true, value });
}

describe('route preload (#5543)', () => {
  let idle: Array<() => void>;

  beforeEach(() => {
    vi.useFakeTimers();
    idle = [];
    vi.stubGlobal('requestIdleCallback', (run: () => void) => idle.push(run));
  });

  afterEach(() => {
    resetRoutePreloadForTests();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    setConnection(undefined);
    vi.useRealTimers();
  });

  const runIdle = async () => {
    idle.shift()?.();
    await vi.advanceTimersByTimeAsync(0);
  };

  it.each([
    ['data saver', () => setConnection({ saveData: true })],
    ['2G', () => setConnection({ effectiveType: '2g' })],
    ['slow 2G', () => setConnection({ effectiveType: 'slow-2g' })],
    ['offline', () => vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)],
  ])('loads nothing on %s', async (_, arrange) => {
    arrange();
    expect(preloadAllowed()).toBe(false);
    renderHook(() => useRoutePreload('shell'));
    await vi.advanceTimersByTimeAsync(STARTUP_DELAY_MS * 2);
    expect(idle).toHaveLength(0);
    expect(shellA).not.toHaveBeenCalled();
  });

  it('waits for startup, then loads one chunk per idle period, project tabs first', async () => {
    renderHook(() => useRoutePreload('shell'));
    renderHook(() => useRoutePreload('project'));
    await vi.advanceTimersByTimeAsync(STARTUP_DELAY_MS - 1);
    expect(idle).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(order).toEqual([]);

    await runIdle();
    expect(order).toEqual(['tab']);
    await runIdle();
    await runIdle();
    expect(order).toEqual(['tab', 'shellA', 'shellB failed']);
    expect(idle).toHaveLength(0);
    expect(document.documentElement.getAttribute(PRELOAD_STATE_ATTR)).toBe('idle');
    expect(flaggedOff).not.toHaveBeenCalled();
    expect(tab).toHaveBeenCalledTimes(1);

    // Back online, only what failed is tried again.
    window.dispatchEvent(new Event('online'));
    await runIdle();
    expect(order.at(-1)).toBe('shellB');
    expect(order).toHaveLength(4);
  });

  it('falls back to a timer without requestIdleCallback', async () => {
    vi.stubGlobal('requestIdleCallback', undefined);
    const late = declare('late', 'program');
    renderHook(() => useRoutePreload('program'));
    await vi.advanceTimersByTimeAsync(STARTUP_DELAY_MS + IDLE_FALLBACK_MS - 1);
    expect(late).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(late).toHaveBeenCalledTimes(1);
  });

  it('asks for nothing while disabled, and stops asking once disabled again', async () => {
    const sub = declare('settingsSub', 'workspace-settings');
    const { rerender } = renderHook(
      ({ enabled }) => useRoutePreload('workspace-settings', enabled),
      { initialProps: { enabled: false } },
    );
    await vi.advanceTimersByTimeAsync(STARTUP_DELAY_MS * 2);
    expect(idle).toHaveLength(0);

    rerender({ enabled: true });
    await vi.advanceTimersByTimeAsync(STARTUP_DELAY_MS);
    rerender({ enabled: false });
    await runIdle();
    expect(sub).not.toHaveBeenCalled();

    rerender({ enabled: true });
    await runIdle();
    expect(sub).toHaveBeenCalledTimes(1);
  });
});
