/**
 * useScrollRegionNeedsTabStop: the region is a keyboard stop only while it overflows
 * AND holds nothing tabbable, so it never adds a redundant tab stop.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useScrollRegionNeedsTabStop } from './useScrollRegionNeedsTabStop';

let roCallback: (() => void) | null = null;

function makeRegion(html: string, geometry: { scrollHeight: number; clientHeight: number }) {
  const el = document.createElement('nav');
  el.innerHTML = html;
  document.body.appendChild(el);
  Object.defineProperty(el, 'scrollHeight', { configurable: true, value: geometry.scrollHeight });
  Object.defineProperty(el, 'clientHeight', { configurable: true, value: geometry.clientHeight });
  Object.defineProperty(el, 'scrollWidth', { configurable: true, value: 100 });
  Object.defineProperty(el, 'clientWidth', { configurable: true, value: 100 });
  return el;
}

beforeEach(() => {
  roCallback = null;
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(cb: () => void) {
        roCallback = cb;
      }
      observe() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

describe('useScrollRegionNeedsTabStop', () => {
  it('is false before the node mounts', () => {
    const { result } = renderHook(() => useScrollRegionNeedsTabStop(null));
    expect(result.current).toBe(false);
  });

  it('is true when the region overflows and holds only text', () => {
    const el = makeRegion('<p>Pin a project.</p>', { scrollHeight: 88, clientHeight: 62 });
    const { result } = renderHook(() => useScrollRegionNeedsTabStop(el));
    expect(result.current).toBe(true);
  });

  it('is false when the region overflows but a link inside is already a tab stop', () => {
    const el = makeRegion('<a href="/p">Apollo</a>', { scrollHeight: 88, clientHeight: 62 });
    const { result } = renderHook(() => useScrollRegionNeedsTabStop(el));
    expect(result.current).toBe(false);
  });

  it('still needs a stop when the only controls are tabindex -1 or disabled', () => {
    const el = makeRegion('<button tabindex="-1">x</button><button disabled>y</button>', {
      scrollHeight: 88,
      clientHeight: 62,
    });
    const { result } = renderHook(() => useScrollRegionNeedsTabStop(el));
    expect(result.current).toBe(true);
  });

  it('is false when the region fits', () => {
    const el = makeRegion('<p>Pin a project.</p>', { scrollHeight: 62, clientHeight: 62 });
    const { result } = renderHook(() => useScrollRegionNeedsTabStop(el));
    expect(result.current).toBe(false);
  });

  it('follows a window resize through the ResizeObserver', () => {
    const el = makeRegion('<p>Pin a project.</p>', { scrollHeight: 62, clientHeight: 62 });
    const { result } = renderHook(() => useScrollRegionNeedsTabStop(el));
    expect(result.current).toBe(false);
    act(() => {
      Object.defineProperty(el, 'clientHeight', { configurable: true, value: 40 });
      roCallback?.();
    });
    expect(result.current).toBe(true);
  });

  it('drops the stop once a pin adds a focusable row, and restores it when removed', async () => {
    const el = makeRegion('<p>Pin a project.</p>', { scrollHeight: 88, clientHeight: 62 });
    const { result } = renderHook(() => useScrollRegionNeedsTabStop(el));
    expect(result.current).toBe(true);

    await act(async () => {
      el.innerHTML = '<a href="/p">Apollo</a>';
      await Promise.resolve();
    });
    expect(result.current).toBe(false);

    await act(async () => {
      el.innerHTML = '<p>Pin a project.</p>';
      await Promise.resolve();
    });
    expect(result.current).toBe(true);
  });
});
