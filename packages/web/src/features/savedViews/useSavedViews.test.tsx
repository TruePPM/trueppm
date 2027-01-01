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

function setup(url: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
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
