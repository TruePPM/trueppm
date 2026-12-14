import { renderHook, act } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { useScheduleLegendCollapsed } from './useScheduleLegendCollapsed';

const STORAGE_KEY = 'trueppm.schedule.legend.collapsed.v1';

describe('useScheduleLegendCollapsed', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('is closed by default, on every visit (#5358)', () => {
    const { result } = renderHook(() => useScheduleLegendCollapsed());
    expect(result.current.collapsed).toBe(true);
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  it('respects an explicit stored open choice', () => {
    localStorage.setItem(STORAGE_KEY, 'false');
    const { result } = renderHook(() => useScheduleLegendCollapsed());
    expect(result.current.collapsed).toBe(false);
  });

  it('toggle flips state and persists to localStorage', () => {
    const { result } = renderHook(() => useScheduleLegendCollapsed());
    act(() => result.current.toggle());
    expect(result.current.collapsed).toBe(false);
    expect(localStorage.getItem(STORAGE_KEY)).toBe('false');
    act(() => result.current.toggle());
    expect(result.current.collapsed).toBe(true);
    expect(localStorage.getItem(STORAGE_KEY)).toBe('true');
  });

  it('keeps every consumer in sync', () => {
    const { result } = renderHook(() => ({
      toolbar: useScheduleLegendCollapsed(),
      panel: useScheduleLegendCollapsed(),
    }));
    act(() => result.current.toolbar.setCollapsed(false));
    expect(result.current.panel.collapsed).toBe(false);
  });
});
