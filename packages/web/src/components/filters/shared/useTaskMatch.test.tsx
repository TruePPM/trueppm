import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MatchParams } from '@/test/fakeTaskMatch';
import { useTaskMatch } from './useTaskMatch';

const get = vi.hoisted(() => vi.fn());
vi.mock('@/api/client', () => ({ apiClient: { get } }));

function setup(initial: MatchParams) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const hook = renderHook(({ params }) => useTaskMatch('p1', params), {
    wrapper,
    initialProps: { params: initial },
  });
  return { client, ...hook };
}

describe('useTaskMatch', () => {
  beforeEach(() => {
    get.mockReset();
    get.mockResolvedValue({ data: { count: 1, ids: ['a'] } });
  });

  it('asks nothing while nothing filters', () => {
    const { result } = setup({});
    expect(result.current).toMatchObject({ status: 'idle', ids: null });
    expect(get).not.toHaveBeenCalled();
  });

  it('is first-load until the opening filter is answered', async () => {
    const { result } = setup({ owner: 'me' });
    expect(result.current).toMatchObject({ status: 'first-load', ids: null });
    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(result.current.ids).toEqual(new Set(['a']));
    expect(get).toHaveBeenCalledWith('/tasks/', {
      params: { project: 'p1', ids_only: 1, owner: 'me' },
    });
  });

  it('keeps the previous result on screen while a change is being answered', async () => {
    const { result, rerender } = setup({ owner: 'me' });
    await waitFor(() => expect(result.current.status).toBe('ready'));
    get.mockResolvedValue({ data: { count: 1, ids: ['b'] } });
    rerender({ params: { critical: '1' } });
    expect(result.current).toMatchObject({ status: 'filtering', ids: new Set(['a']) });
    await waitFor(() => expect(result.current.ids).toEqual(new Set(['b'])));
  });

  it('shows everything on a failed first read, and recovers on retry', async () => {
    get.mockRejectedValueOnce(new Error('down'));
    const { result } = setup({ owner: 'me' });
    await waitFor(() => expect(result.current.status).toBe('error'));
    expect(result.current.ids).toBeNull();
    act(() => result.current.retry());
    await waitFor(() => expect(result.current.status).toBe('ready'));
  });

  it('asks again when the project rows change', async () => {
    const { client, result } = setup({ owner: 'me' });
    await waitFor(() => expect(result.current.status).toBe('ready'));
    get.mockResolvedValue({ data: { count: 0, ids: [] } });
    act(() => {
      client.setQueryData(['tasks', 'p1'], [{ id: 'a' }]);
    });
    await waitFor(() => expect(result.current.ids).toEqual(new Set()));
    act(() => {
      client.setQueryData(['tasks', 'other'], [{ id: 'z' }]);
    });
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('asks again when a cleared filter is applied anew, and is not ready until answered', async () => {
    const { result, rerender } = setup({ owner: 'me' });
    await waitFor(() => expect(result.current.status).toBe('ready'));
    rerender({ params: {} });
    get.mockResolvedValue({ data: { count: 1, ids: ['b'] } });
    rerender({ params: { owner: 'me' } });
    expect(result.current).toMatchObject({ status: 'filtering', ids: null });
    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(result.current.ids).toEqual(new Set(['b']));
  });

  it('does not report a cached answer as ready after leaving and returning', async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 60_000 } },
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    const mount = () => renderHook(() => useTaskMatch('p1', { owner: 'me' }), { wrapper });
    const first = mount();
    await waitFor(() => expect(first.result.current.status).toBe('ready'));
    first.unmount();
    get.mockResolvedValue({ data: { count: 1, ids: ['b'] } });
    const second = mount();
    expect(second.result.current).toMatchObject({ status: 'first-load', ids: null });
    await waitFor(() => expect(second.result.current.ids).toEqual(new Set(['b'])));
  });
});
