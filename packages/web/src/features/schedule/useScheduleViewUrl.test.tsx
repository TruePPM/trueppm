import type { ReactNode } from 'react';
import { act, renderHook } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useScheduleStore } from '@/stores/scheduleStore';
import { useScheduleViewUrl } from './useScheduleViewUrl';
import { ZOOM_URL_DEBOUNCE_MS } from './zoomParam';

interface Props {
  enabled?: boolean;
  hasScale?: boolean;
  stored?: number | null;
}

function run(entry: string, initialProps: Props = {}) {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <MemoryRouter initialEntries={[entry]}>{children}</MemoryRouter>
  );
  return renderHook(
    ({ enabled = true, hasScale = true, stored = null }: Props) => {
      const linkedPx = useScheduleViewUrl({
        projectId: 'p1',
        enabled,
        hasScale,
        readPxPerDay: () => stored,
      });
      return { linkedPx, search: useLocation().search };
    },
    { wrapper, initialProps },
  );
}
const zoomTo = (pxPerDay: number) => {
  act(() => useScheduleStore.setState({ pxPerDay }));
  act(() => {
    vi.advanceTimersByTime(ZOOM_URL_DEBOUNCE_MS);
  });
};

describe('useScheduleViewUrl', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    useScheduleStore.setState({ viewMode: 'grid', pxPerDay: 7 });
  });
  afterEach(() => vi.useRealTimers());

  it('leaves an untouched visit with a clean address', () => {
    expect(run('/schedule').result.current).toEqual({ linkedPx: null, search: '' });
  });

  it('applies a linked layout without saving it as the reader’s own', () => {
    localStorage.setItem('schedule.viewMode', 'grid');
    const { result } = run('/schedule?layout=timeline&zoom=20');
    expect(useScheduleStore.getState().viewMode).toBe('timeline');
    expect(localStorage.getItem('schedule.viewMode')).toBe('grid');
    expect(result.current.linkedPx).toBe(20);
  });

  it('writes the stored layout only once the chart has a scale', () => {
    localStorage.setItem('schedule.viewMode', 'grid');
    const { result, rerender } = run('/schedule', { hasScale: false });
    expect(result.current.search).toBe('');
    rerender({ hasScale: true });
    expect(result.current.search).toBe('?layout=grid');
  });

  it('keeps the linked zoom until the framing applies it, then follows the reader', () => {
    const { result, rerender } = run('/schedule?zoom=20');
    // The store still holds a default the link must not be rewritten to.
    expect(result.current.search).toBe('?zoom=20');
    zoomTo(20);
    expect(result.current.search).toBe('?zoom=20');
    rerender({ stored: 31.41592 });
    zoomTo(31.41592);
    expect(result.current.search).toBe('?zoom=31.416');
  });

  it('ignores unreadable values and does nothing on the classic Schedule', () => {
    expect(run('/schedule?layout=sideways&zoom=huge').result.current.linkedPx).toBeNull();
    expect(useScheduleStore.getState().viewMode).toBe('grid');
    const classic = run('/schedule?layout=timeline&zoom=20', { enabled: false });
    expect(classic.result.current).toEqual({ linkedPx: null, search: '?layout=timeline&zoom=20' });
    expect(useScheduleStore.getState().viewMode).toBe('grid');
  });
});
