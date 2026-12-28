import { act, renderHook } from '@testing-library/react';
import { AxiosError, AxiosHeaders, type AxiosResponse } from 'axios';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useRetryCountdown } from './useRetryCountdown';

function refusal(status: number, retryAfter?: string): AxiosError {
  const config = { headers: new AxiosHeaders() };
  return new AxiosError('refused', undefined, config, null, {
    status,
    statusText: '',
    data: {},
    headers: retryAfter ? { 'retry-after': retryAfter } : {},
    config,
  } as AxiosResponse);
}

describe('useRetryCountdown', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('drops "ready" once the error is no longer a throttle', () => {
    const throttled = refusal(429, '2');
    const { result, rerender } = renderHook(({ error }) => useRetryCountdown(error), {
      initialProps: { error: throttled as unknown },
    });
    expect(result.current).toEqual({ throttled: true, countdown: 2, ready: false });
    act(() => void vi.advanceTimersByTime(2000));
    expect(result.current).toEqual({ throttled: true, countdown: 0, ready: true });

    rerender({ error: refusal(500) });
    expect(result.current).toEqual({ throttled: false, countdown: 0, ready: false });
  });
});
