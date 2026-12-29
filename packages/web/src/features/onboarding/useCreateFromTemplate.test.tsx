import type { ReactNode } from 'react';
import { act, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APPLY_WAIT_MS, useCreateFromTemplate } from './useCreateFromTemplate';

const get = vi.fn();
const post = vi.fn();
const del = vi.fn();
vi.mock('@/api/client', () => ({
  apiClient: {
    get: (...a: unknown[]) => get(...a) as unknown,
    post: (...a: unknown[]) => post(...a) as unknown,
    delete: (...a: unknown[]) => del(...a) as unknown,
  },
}));

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>
);

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  post.mockImplementation((url: string) =>
    Promise.resolve({
      data: url === '/projects/' ? { id: 'p1' } : { queued: true, application: 'app-1' },
    }),
  );
});
afterEach(() => vi.useRealTimers());

describe('useCreateFromTemplate waiting on the apply', () => {
  it('keeps the project when the job never reports, because the job may still run', async () => {
    get.mockResolvedValue({ data: { status: 'pending' } });
    const { result } = renderHook(() => useCreateFromTemplate(), { wrapper });
    let outcome: unknown;
    await act(async () => {
      const run = result.current.run('tpl-1', { name: 'Clinic', start_date: '2027-01-04' });
      await vi.advanceTimersByTimeAsync(APPLY_WAIT_MS + 2000);
      outcome = await run;
    });
    expect(outcome).toEqual({ ok: true, projectId: 'p1', applicationId: 'app-1', settled: false });
    expect(del).not.toHaveBeenCalled();
  });

  it('rides out a failed status read', async () => {
    get.mockRejectedValueOnce(new Error('blip')).mockResolvedValue({ data: { status: 'success' } });
    const { result } = renderHook(() => useCreateFromTemplate(), { wrapper });
    let outcome: unknown;
    await act(async () => {
      const run = result.current.run('tpl-1', { name: 'Clinic', start_date: '2027-01-04' });
      await vi.advanceTimersByTimeAsync(2000);
      outcome = await run;
    });
    expect(outcome).toMatchObject({ ok: true, settled: true });
  });

  it('refetches program health after removing the empty project it made', async () => {
    const spy = vi.spyOn(QueryClient.prototype, 'invalidateQueries');
    post.mockImplementation((url: string) =>
      url === '/projects/'
        ? Promise.resolve({ data: { id: 'p1' } })
        : Promise.reject(new Error('refused')),
    );
    del.mockResolvedValue({});
    const { result } = renderHook(() => useCreateFromTemplate(), { wrapper });
    await act(async () => {
      await result.current.run('tpl-1', { name: 'Clinic', start_date: '2027-01-04' });
    });
    // The create refetches too, so only a refetch after the removal proves the cleanup.
    const removedAt = del.mock.invocationCallOrder[0];
    const after = spy.mock.calls.filter((_c, i) => spy.mock.invocationCallOrder[i] > removedAt);
    expect(after.map(([f]) => f?.queryKey)).toEqual(
      expect.arrayContaining([['projectsHealthSummary'], ['program-rollup']]),
    );
    spy.mockRestore();
  });

  it('keeps retrying an empty project whose removal failed twice', async () => {
    let made = 0;
    post.mockImplementation((url: string) => {
      if (url === '/projects/') return Promise.resolve({ data: { id: `p${++made}` } });
      return Promise.reject(new Error('refused'));
    });
    del.mockRejectedValue(new Error('down'));
    const { result } = renderHook(() => useCreateFromTemplate(), { wrapper });
    const attempt = () =>
      act(async () => {
        await result.current.run('tpl-1', { name: 'Clinic', start_date: '2027-01-04' });
      });
    await attempt();
    await attempt(); // p1 fails to delete again, and p2 is made.
    del.mockReset();
    del.mockResolvedValue({});
    await attempt();
    expect(del).toHaveBeenCalledWith('/projects/p1/');
    expect(del).toHaveBeenCalledWith('/projects/p2/');
  });
});
