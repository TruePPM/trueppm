import type { ReactNode } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Methodology } from '@/types';
import { PROVENANCE_TIMEOUT_MS, useMethodologyProvenance } from './useMethodologyProvenance';

const get = vi.fn();
vi.mock('@/api/client', () => ({
  apiClient: { get: (...args: unknown[]) => get(...args) as Promise<unknown> },
}));

function setup(initial?: Methodology) {
  const qc = new QueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
  return renderHook(({ value }) => useMethodologyProvenance('/projects/p-1', value), {
    wrapper,
    initialProps: { value: initial },
  });
}

describe('useMethodologyProvenance', () => {
  beforeEach(() => {
    get.mockReset();
  });

  it('reads the object the page is showing', async () => {
    get.mockResolvedValue({ data: { set_at: '2026-08-12T12:00:00Z', set_by: 'K. Hair' } });
    const { result } = setup('AGILE');
    expect(result.current.status).toBe('loading');
    await waitFor(() =>
      expect(result.current).toEqual({
        status: 'changed',
        setAt: '2026-08-12T12:00:00Z',
        setBy: 'K. Hair',
      }),
    );
    expect(get).toHaveBeenCalledWith('/projects/p-1/methodology-provenance/', {
      timeout: PROVENANCE_TIMEOUT_MS,
    });
  });

  it('keeps null (never changed) apart from absent (not known)', async () => {
    get.mockResolvedValue({ data: { created_at: '2026-01-14T12:00:00Z', set_at: null } });
    const never = setup('AGILE');
    await waitFor(() =>
      expect(never.result.current).toEqual({ status: 'never', createdAt: '2026-01-14T12:00:00Z' }),
    );
    get.mockResolvedValue({ data: { created_at: '2026-01-14T12:00:00Z' } });
    const unknown = setup('AGILE');
    await waitFor(() => expect(unknown.result.current).toEqual({ status: 'unknown' }));
  });

  it('fails without retrying by itself, and recovers on the manual retry', async () => {
    get.mockRejectedValue(new Error('boom'));
    const { result } = setup('AGILE');
    await waitFor(() => expect(result.current.status).toBe('failed'));
    expect(get).toHaveBeenCalledTimes(1);

    get.mockResolvedValue({ data: { set_at: null } });
    act(() => {
      if (result.current.status === 'failed') result.current.retry();
    });
    await waitFor(() => expect(result.current.status).toBe('never'));
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('treats a read that has not answered in 8 seconds as failed', () => {
    vi.useFakeTimers();
    get.mockReturnValue(new Promise(() => undefined));
    const { result } = setup('AGILE');
    act(() => void vi.advanceTimersByTime(PROVENANCE_TIMEOUT_MS - 1));
    expect(result.current.status).toBe('loading');
    act(() => void vi.advanceTimersByTime(1));
    expect(result.current.status).toBe('failed');
  });

  it('never pairs a new value with the name behind the old one', async () => {
    get.mockResolvedValueOnce({ data: { set_at: '2026-08-12T12:00:00Z', set_by: 'Old Name' } });
    const { result, rerender } = setup('AGILE');
    await waitFor(() => expect(result.current.status).toBe('changed'));

    get.mockResolvedValueOnce({ data: { set_at: '2026-09-01T12:00:00Z', set_by: 'New Name' } });
    rerender({ value: 'WATERFALL' });
    expect(result.current.status).toBe('loading');
    await waitFor(() => expect(result.current).toMatchObject({ setBy: 'New Name' }));
  });

  it('asks nothing until the page knows the value', () => {
    setup();
    expect(get).not.toHaveBeenCalled();
  });
});
