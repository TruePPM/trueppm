import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useSearchableProjects } from './useSearchableProjects';

const get = vi.hoisted(() => vi.fn<(url: string) => Promise<unknown>>());
vi.mock('@/api/client', () => ({ apiClient: { get } }));

const row = (id: string, name: string) => ({
  id,
  name,
  description: '',
  start_date: '2026-01-01',
  calendar: 'c',
});

function serve(count: number) {
  get.mockImplementation((url: string) =>
    Promise.resolve({
      data: url.includes('search=')
        ? { count: 1, results: [row('far', 'Zephyr Far')] }
        : { count, results: [row('near', 'Near')] },
    }),
  );
}

let client: QueryClient;

function wrapper({ children }: { children: ReactNode }) {
  return createElement(QueryClientProvider, { client }, children);
}

const render = () =>
  renderHook(({ q }: { q: string }) => useSearchableProjects(q), {
    wrapper,
    initialProps: { q: '' },
  });

describe('useSearchableProjects (#5619)', () => {
  beforeEach(() => {
    get.mockReset();
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  it('keeps unchanged matches when a project is added while a search is typed', async () => {
    serve(201);
    const { result, rerender } = render();
    await waitFor(() => expect(result.current.cutoff).not.toBeNull());
    rerender({ q: 'zephyr far' });
    await waitFor(() => expect(result.current.data).toHaveLength(2));

    // The refetched matches are identical; only the total moves.
    serve(202);
    await act(() => client.invalidateQueries({ queryKey: ['projects'] }));
    await waitFor(() => expect(result.current.cutoff?.total).toBe(202));
    expect(result.current.data?.map((p) => p.id)).toEqual(['near', 'far']);
  });

  it('drops a match that a later search read no longer returns', async () => {
    serve(202);
    const { result, rerender } = render();
    await waitFor(() => expect(result.current.cutoff).not.toBeNull());
    rerender({ q: 'zephyr far' });
    await waitFor(() => expect(result.current.data).toHaveLength(2));

    // The far project is deleted: the total and the matches both change.
    get.mockImplementation((url: string) =>
      Promise.resolve({
        data: url.includes('search=')
          ? { count: 0, results: [] }
          : { count: 201, results: [row('near', 'Near')] },
      }),
    );
    await act(() => client.invalidateQueries({ queryKey: ['projects'] }));
    await waitFor(() => expect(result.current.data?.map((p) => p.id)).toEqual(['near']));
  });

  it('reaches a project past the first page, and keeps it after the query clears', async () => {
    serve(201);
    const { result, rerender } = render();
    await waitFor(() => expect(result.current.cutoff).toEqual({ shown: 1, total: 201 }));

    rerender({ q: 'zephyr far' });
    await waitFor(() => expect(result.current.data?.map((p) => p.id)).toEqual(['near', 'far']));
    expect(get).toHaveBeenCalledWith('/projects/?search=zephyr%20far');

    rerender({ q: '' });
    expect(result.current.data?.map((p) => p.id)).toEqual(['near', 'far']);
  });

  it('sends no search and reports no cutoff when one page holds everything', async () => {
    serve(1);
    const { result, rerender } = render();
    await waitFor(() => expect(result.current.data).toHaveLength(1));
    rerender({ q: 'zephyr' });
    // Past the debounce: the hook would have asked by now.
    await act(() => new Promise((resolve) => setTimeout(resolve, 300)));
    expect(result.current.cutoff).toBeNull();
    expect(get).toHaveBeenCalledTimes(1);
  });
});
