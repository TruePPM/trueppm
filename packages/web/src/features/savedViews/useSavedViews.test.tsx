import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { MemoryRouter, useLocation, useSearchParams } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { toSavedConfig } from './savedView';
import { useSavedViews } from './useSavedViews';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() }));
const info = vi.hoisted(() => vi.fn());
const error = vi.hoisted(() => vi.fn());
const role = vi.hoisted(() => ({ value: 100 }));
vi.mock('@/api/client', () => ({ apiClient: api }));
vi.mock('@/components/Toast/toast', () => ({ toast: { info, error } }));
vi.mock('@/hooks/useCurrentUser', () => ({ useCurrentUser: () => ({ user: { id: '7' } }) }));
vi.mock('@/hooks/useCurrentUserRole', () => ({
  useCurrentUserRole: () => ({ role: role.value, isError: false }),
}));

const ID = '11111111-1111-4111-8111-111111111111';
const view = (over: Record<string, unknown> = {}) => ({
  id: ID,
  name: 'Mine, critical',
  config: {
    ...toSavedConfig('grid', { owner: 'me', critical: '1' }),
    filter_priority: ['high'],
  },
  schema_version: 4,
  created_by: 7,
  ...over,
});

const client = (staleTime = 0) =>
  new QueryClient({ defaultOptions: { queries: { retry: false, staleTime } } });

function setup(url: string, qc = client()) {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[url]}>{children}</MemoryRouter>
    </QueryClientProvider>
  );
  return renderHook(
    () => ({
      saved: useSavedViews({ projectId: 'p1', home: 'grid' }),
      search: useLocation().search,
      setParams: useSearchParams()[1],
    }),
    { wrapper },
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  role.value = 100;
  api.get.mockReset();
  api.get.mockResolvedValue({ data: [view()] });
});

describe('a ?view= link', () => {
  it('applies the view and names what the page cannot filter by', async () => {
    const { result } = setup(`/grid?mode=outline&view=${ID}`);
    await waitFor(() => expect(result.current.search).toContain('owner=me'));
    expect(result.current.search).toContain('critical=1');
    expect(result.current.search).toContain('mode=outline');
    expect(result.current.saved.activeId).toBe(ID);
    expect(info).toHaveBeenCalledTimes(1);
    expect(info).toHaveBeenCalledWith(expect.stringContaining('Priority'));
  });

  it("keeps the link's own filters and drops a view they no longer match", async () => {
    const { result } = setup(`/grid?view=${ID}&q=pump`);
    await waitFor(() => expect(result.current.search).toBe('?q=pump'));
  });

  it('says once that the list could not be read, and keeps the link', async () => {
    api.get.mockRejectedValue(new Error('down'));
    const { result } = setup(`/grid?view=${ID}`);
    await waitFor(() => expect(result.current.saved.status).toBe('error'));
    expect(error).toHaveBeenCalledWith("Couldn't load the saved view in this link.");
    const reads = api.get.mock.calls.length;
    act(() => result.current.saved.retry());
    await waitFor(() => expect(api.get.mock.calls.length).toBeGreaterThan(reads));
    await waitFor(() => expect(result.current.saved.status).toBe('error'));
    expect(error).toHaveBeenCalledTimes(1);
    expect(result.current.search).toBe(`?view=${ID}`);
  });

  it('says when the view is gone', async () => {
    api.get.mockResolvedValue({ data: [] });
    const { result } = setup(`/grid?view=${ID}`);
    await waitFor(() => expect(result.current.search).toBe(''));
    expect(info).toHaveBeenCalledWith('The saved view in this link no longer exists.');
  });

  describe('when a list read before the link was opened lacks the view', () => {
    const GONE = 'The saved view in this link no longer exists.';
    const deferred = () => {
      let settle = { resolve: (_: unknown) => {}, reject: (_: unknown) => {} };
      api.get.mockReturnValueOnce(
        new Promise((resolve, reject) => {
          settle = { resolve, reject };
        }),
      );
      return () => settle;
    };
    // A long stale time means nothing else rereads the list: the hook has to ask.
    const withOldList = async (staleTime: number) => {
      const qc = client(staleTime);
      api.get.mockResolvedValueOnce({ data: [] });
      const first = setup('/grid', qc);
      act(() => first.result.current.saved.request());
      await waitFor(() => expect(first.result.current.saved.status).toBe('ready'));
      return { qc, first };
    };

    it.each([
      ['fresh enough to be reused', 60_000],
      ['stale', 0],
    ])('reads the list again and opens the view (cache %s)', async (_name, staleTime) => {
      const { qc, first } = await withOldList(staleTime);
      first.unmount();
      const reading = deferred();
      const { result } = setup(`/grid?view=${ID}`, qc);
      await waitFor(() => expect(api.get).toHaveBeenCalledTimes(2));
      expect(result.current.search).toBe(`?view=${ID}`);
      expect(info).not.toHaveBeenCalled();
      await act(() => Promise.resolve(reading().resolve({ data: [view()] })));
      await waitFor(() => expect(result.current.search).toContain('owner=me'));
      expect(result.current.saved.activeId).toBe(ID);
      expect(info).not.toHaveBeenCalledWith(GONE);
      expect(api.get).toHaveBeenCalledTimes(2);
    });

    it('does the same for a link followed without leaving the page', async () => {
      const { first } = await withOldList(60_000);
      act(() => first.result.current.setParams({ view: ID }));
      await waitFor(() => expect(first.result.current.search).toContain('owner=me'));
      expect(info).not.toHaveBeenCalledWith(GONE);
    });

    it('says the view is gone once a new list lacks it too, after one read', async () => {
      const { qc, first } = await withOldList(60_000);
      first.unmount();
      api.get.mockResolvedValue({ data: [] });
      const { result } = setup(`/grid?view=${ID}`, qc);
      await waitFor(() => expect(result.current.search).toBe(''));
      expect(info).toHaveBeenCalledWith(GONE);
      expect(api.get).toHaveBeenCalledTimes(2);
    });

    it('says the list could not be read when that read fails, and recovers on Retry', async () => {
      const { qc, first } = await withOldList(60_000);
      first.unmount();
      api.get.mockRejectedValueOnce(new Error('down'));
      const { result } = setup(`/grid?view=${ID}`, qc);
      await waitFor(() => expect(error).toHaveBeenCalledTimes(1));
      expect(error).toHaveBeenCalledWith("Couldn't load the saved view in this link.");
      expect(info).not.toHaveBeenCalled();
      expect(result.current.search).toBe(`?view=${ID}`);
      // Renders in between must not start another read.
      act(() => result.current.saved.request());
      expect(api.get).toHaveBeenCalledTimes(2);

      act(() => result.current.saved.retry());
      await waitFor(() => expect(result.current.search).toContain('owner=me'));
      expect(error).toHaveBeenCalledTimes(1);
    });
  });

  it('stops naming the view once the reader clears its filters', async () => {
    const { result } = setup(`/grid?view=${ID}`);
    await waitFor(() => expect(result.current.search).toContain('owner=me'));
    act(() =>
      result.current.setParams((prev) => {
        prev.delete('owner');
        prev.delete('critical');
        return prev;
      }),
    );
    await waitFor(() => expect(result.current.search).toBe(''));
  });
});

it('reads nothing until the list is asked for', async () => {
  const { result } = setup('/grid?owner=me');
  expect(api.get).not.toHaveBeenCalled();
  act(() => result.current.saved.request());
  await waitFor(() => expect(result.current.saved.status).toBe('ready'));
});

it('saves the filters on screen under the current view', async () => {
  api.post.mockResolvedValue({ data: view({ id: 'new' }) });
  const { result } = setup('/grid?status=REVIEW');
  await act(() => result.current.saved.save('Stuck'));
  expect(api.post).toHaveBeenCalledWith(
    '/projects/p1/board-views/',
    expect.objectContaining({
      name: 'Stuck',
      config: expect.objectContaining({ home_view: 'grid', filter_status: ['REVIEW'] }) as unknown,
    }),
  );
});

it('lets a Viewer open views but not save or delete them', async () => {
  role.value = 0;
  const { result } = setup(`/grid?view=${ID}`);
  await waitFor(() => expect(result.current.saved.views).toHaveLength(1));
  expect(result.current.saved.canCreate).toBe(false);
  expect(result.current.saved.canDelete(result.current.saved.views[0])).toBe(false);
});
