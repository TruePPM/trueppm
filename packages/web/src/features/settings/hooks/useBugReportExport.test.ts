import { renderHook, waitFor } from '@testing-library/react';
import { AxiosError, AxiosHeaders } from 'axios';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { apiClient } from '@/api/client';
import {
  bugReportExportErrorText,
  fallbackBugReportFilename,
  filenameFromDisposition,
  useBugReportExport,
} from './useBugReportExport';

function httpError(status: number, headers: Record<string, string> = {}) {
  return new AxiosError('x', undefined, undefined, undefined, {
    status,
    statusText: '',
    data: new Blob(['{}']),
    headers,
    config: { headers: new AxiosHeaders() },
  });
}

function wrapper({ children }: { children: ReactNode }) {
  const qc = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  return createElement(QueryClientProvider, { client: qc }, children);
}

describe('filenameFromDisposition', () => {
  it('reads the quoted filename', () => {
    expect(filenameFromDisposition('attachment; filename="trueppm-schedule-ab12cd34.json"')).toBe(
      'trueppm-schedule-ab12cd34.json',
    );
  });
  it('rejects a path and a missing header', () => {
    expect(filenameFromDisposition('attachment; filename="../etc/x.json"')).toBeNull();
    expect(filenameFromDisposition(undefined)).toBeNull();
  });
});

describe('bugReportExportErrorText', () => {
  it('names the wait on a throttle (Retry-After)', () => {
    expect(bugReportExportErrorText(httpError(429, { 'retry-after': '42' }))).toBe(
      'You have exported too many times. Try again in 42 seconds.',
    );
  });
  it('names the wait when the engine is busy', () => {
    expect(bugReportExportErrorText(httpError(503, { 'retry-after': '5' }))).toBe(
      'The scheduling engine is busy. Try again in 5 seconds.',
    );
  });
  it('falls back to "in a moment" without a Retry-After', () => {
    expect(bugReportExportErrorText(httpError(503))).toContain('in a moment');
  });
  it('explains 403 and 400, and generic failures', () => {
    expect(bugReportExportErrorText(httpError(403))).toContain('Scheduler');
    expect(bugReportExportErrorText(httpError(400))).toContain('invalid');
    expect(bugReportExportErrorText(new Error('network'))).toContain('failed');
  });
});

describe('useBugReportExport', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    URL.createObjectURL = vi.fn(() => 'blob:x');
    URL.revokeObjectURL = vi.fn();
  });

  it('downloads the blob under the server-named file', async () => {
    const get = vi.spyOn(apiClient, 'get').mockResolvedValue({
      data: new Blob(['{}']),
      headers: { 'content-disposition': 'attachment; filename="trueppm-schedule-abcd1234.json"' },
    });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const { result } = renderHook(() => useBugReportExport('abcd1234-0000'), { wrapper });
    result.current.mutate();
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(get).toHaveBeenCalledWith(
      '/projects/abcd1234-0000/schedule/bug-report-export/',
      expect.objectContaining({ responseType: 'blob' }),
    );
    expect(result.current.data).toBe('trueppm-schedule-abcd1234.json');
    expect(click).toHaveBeenCalledTimes(1);
  });

  it('uses the fallback name when the header is unreadable', async () => {
    vi.spyOn(apiClient, 'get').mockResolvedValue({ data: new Blob(['{}']), headers: {} });
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const { result } = renderHook(() => useBugReportExport('abcd1234-0000'), { wrapper });
    result.current.mutate();
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toBe(fallbackBugReportFilename('abcd1234-0000'));
  });
});
