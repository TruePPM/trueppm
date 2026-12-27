import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useSchedulerStore } from '@/stores/schedulerStore';
import { RECALCULATION_DEBOUNCE_MS, useAfterRecalculation } from './useAfterRecalculation';

const recalculate = () =>
  act(() => {
    useSchedulerStore.getState().setCpmComplete();
  });
const wait = (ms: number) =>
  act(() => {
    vi.advanceTimersByTime(ms);
  });

describe('useAfterRecalculation', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useSchedulerStore.setState({ recalcSeq: 4 });
  });
  afterEach(() => vi.useRealTimers());

  it('does not run for a recalculation that finished before mount', () => {
    const callback = vi.fn();
    renderHook(() => useAfterRecalculation(callback));
    wait(RECALCULATION_DEBOUNCE_MS * 2);
    expect(callback).not.toHaveBeenCalled();
  });

  it('runs once per burst, after the last one, with the latest callback', () => {
    const first = vi.fn();
    const latest = vi.fn();
    const { rerender } = renderHook(({ cb }) => useAfterRecalculation(cb), {
      initialProps: { cb: first },
    });
    recalculate();
    wait(RECALCULATION_DEBOUNCE_MS - 1);
    recalculate();
    rerender({ cb: latest });
    wait(RECALCULATION_DEBOUNCE_MS - 1);
    expect(latest).not.toHaveBeenCalled();
    wait(1);
    expect(latest).toHaveBeenCalledTimes(1);
    expect(first).not.toHaveBeenCalled();
    recalculate();
    wait(RECALCULATION_DEBOUNCE_MS);
    expect(latest).toHaveBeenCalledTimes(2);
  });

  it('drops a pending run on unmount', () => {
    const callback = vi.fn();
    const { unmount } = renderHook(() => useAfterRecalculation(callback));
    recalculate();
    unmount();
    wait(RECALCULATION_DEBOUNCE_MS);
    expect(callback).not.toHaveBeenCalled();
  });
});
