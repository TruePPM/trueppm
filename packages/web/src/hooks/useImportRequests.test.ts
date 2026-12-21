/**
 * useImportRequestOutcome (#4940): polls the provenance list for one import
 * request until it is terminal, and must not poll forever when the row never
 * shows up or the consuming modal closes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';

const { getMock } = vi.hoisted(() => ({ getMock: vi.fn() }));
vi.mock('@/api/client', () => ({ apiClient: { get: getMock } }));

import {
  IMPORT_POLL_INTERVAL_MS,
  IMPORT_POLL_MAX_ATTEMPTS,
  useImportRequestOutcome,
  type ImportProvenanceRow,
} from './useImportRequests';

function row(status: ImportProvenanceRow['status'], extra: Partial<ImportProvenanceRow> = {}) {
  return {
    id: 'req-1',
    filename: 'plan.xml',
    status,
    creates_project: false,
    requested_at: '2026-12-01T00:00:00Z',
    initiated_by_username: 'kelly',
    task_count: null,
    ...extra,
  } satisfies ImportProvenanceRow;
}

function wrapper(qc: QueryClient) {
  return function W({ children }: { children: ReactNode }) {
    return createElement(QueryClientProvider, { client: qc }, children);
  };
}

describe('useImportRequestOutcome', () => {
  let qc: QueryClient;
  beforeEach(() => {
    vi.useFakeTimers();
    getMock.mockReset();
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('does not fetch without a project or request id', async () => {
    renderHook(() => useImportRequestOutcome('p1', undefined), { wrapper: wrapper(qc) });
    renderHook(() => useImportRequestOutcome(null, 'req-1'), { wrapper: wrapper(qc) });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(IMPORT_POLL_INTERVAL_MS * 3);
    });
    expect(getMock).not.toHaveBeenCalled();
  });

  it('picks its row by id and keeps polling until it is done', async () => {
    getMock.mockResolvedValueOnce({ data: { results: [row('dispatched')] } }).mockResolvedValue({
      data: { results: [row('done', { task_count: 7, warnings: ['dropped a baseline'] })] },
    });
    const { result } = renderHook(() => useImportRequestOutcome('p1', 'req-1'), {
      wrapper: wrapper(qc),
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.data?.status).toBe('dispatched');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(IMPORT_POLL_INTERVAL_MS * 2);
    });
    expect(result.current.data?.status).toBe('done');
    expect(result.current.gaveUp).toBe(false);
    expect(result.current.data?.task_count).toBe(7);

    const calls = getMock.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(IMPORT_POLL_INTERVAL_MS * 5);
    });
    expect(getMock).toHaveBeenCalledTimes(calls);
    expect(getMock).toHaveBeenCalledWith('/projects/p1/imports/');
  });

  it('stops on a dead import', async () => {
    getMock.mockResolvedValue({ data: { results: [row('dead')] } });
    renderHook(() => useImportRequestOutcome('p1', 'req-1'), { wrapper: wrapper(qc) });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(IMPORT_POLL_INTERVAL_MS * 5);
    });
    expect(getMock).toHaveBeenCalledTimes(1);
  });

  it('gives up after the ceiling when the row never appears', async () => {
    getMock.mockResolvedValue({ data: { results: [] } });
    const { result } = renderHook(() => useImportRequestOutcome('p1', 'req-1'), {
      wrapper: wrapper(qc),
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(IMPORT_POLL_INTERVAL_MS * (IMPORT_POLL_MAX_ATTEMPTS + 20));
    });
    expect(result.current.data).toBeNull();
    expect(result.current.gaveUp).toBe(true);
    expect(getMock).toHaveBeenCalledTimes(IMPORT_POLL_MAX_ATTEMPTS);
  });

  it('gives up after the ceiling when the endpoint keeps failing', async () => {
    getMock.mockRejectedValue(new Error('Network Error'));
    const { result } = renderHook(() => useImportRequestOutcome('p1', 'req-1'), {
      wrapper: wrapper(qc),
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(IMPORT_POLL_INTERVAL_MS * (IMPORT_POLL_MAX_ATTEMPTS + 20));
    });
    expect(result.current.data).toBeUndefined();
    expect(result.current.gaveUp).toBe(true);
    expect(getMock).toHaveBeenCalledTimes(IMPORT_POLL_MAX_ATTEMPTS);
  });

  it('stops polling when the consumer unmounts (the modal closing)', async () => {
    getMock.mockResolvedValue({ data: { results: [] } });
    const { unmount } = renderHook(() => useImportRequestOutcome('p1', 'req-1'), {
      wrapper: wrapper(qc),
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(IMPORT_POLL_INTERVAL_MS * 2);
    });
    const calls = getMock.mock.calls.length;
    expect(calls).toBeGreaterThan(0);
    unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(IMPORT_POLL_INTERVAL_MS * 10);
    });
    expect(getMock).toHaveBeenCalledTimes(calls);
  });
});
