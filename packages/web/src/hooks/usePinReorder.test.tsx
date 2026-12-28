import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import type { PinnedItem } from '@/api/types';
import { movePin, useReorderPin } from './usePinReorder';
import { PINNED_KEY } from './usePins';

const postMock = vi.fn();
const toastError = vi.fn();
vi.mock('@/api/client', () => ({
  apiClient: { post: (...a: unknown[]) => postMock(...a) as Promise<unknown> },
}));
vi.mock('@/components/Toast', () => ({
  toast: { error: (...a: unknown[]) => void toastError(...a) },
}));

const pin = (id: string, position: number | null = null): PinnedItem => ({
  kind: 'project',
  id,
  name: id.toUpperCase(),
  code: null,
  program_id: null,
  program_name: null,
  pinned_at: '2026-01-01T00:00:00Z',
  position,
});
const LIST = [pin('a'), pin('b'), pin('c')];
const ids = (list: PinnedItem[] | undefined) => (list ?? []).map((p) => p.id).join('');

describe('movePin', () => {
  it.each([
    ['c', { before_id: 'a' }, 'cab'],
    ['a', { after_id: 'b' }, 'bac'],
    ['a', { to_end: true as const }, 'bca'],
  ])('moves %s to %o', (id, anchor, expected) => {
    const next = movePin(LIST, id, anchor);
    expect(ids(next)).toBe(expected);
    expect(next.map((p) => p.position)).toEqual([1, 2, 3]);
  });

  it('leaves the list alone when the pin or its anchor is not in it', () => {
    expect(movePin(LIST, 'x', { to_end: true })).toBe(LIST);
    expect(movePin(LIST, 'a', { before_id: 'x' })).toBe(LIST);
  });
});

describe('useReorderPin', () => {
  let qc: QueryClient;
  const setup = () => {
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
    return renderHook(() => useReorderPin(), { wrapper }).result;
  };
  const cached = () => ids(qc.getQueryData<PinnedItem[]>(PINNED_KEY));

  beforeEach(() => {
    vi.clearAllMocks();
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(PINNED_KEY, LIST);
  });

  it('sends a neighbor and never a number, moves at once, then takes the server list', async () => {
    let answer!: (v: unknown) => void;
    postMock.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const result = setup();
    act(() => result.current.mutate({ id: 'c', name: 'C', anchor: { before_id: 'a' } }));
    await waitFor(() => expect(cached()).toBe('cab'));
    expect(postMock).toHaveBeenCalledWith('/me/pinned/reorder/', { id: 'c', before_id: 'a' });
    // Another device pinned D meanwhile: the server's list wins.
    answer({ data: [pin('c', 1), pin('a', 2), pin('b', 3), pin('d')] });
    await waitFor(() => expect(cached()).toBe('cabd'));
  });

  it('puts the old order back and says so when the server refuses', async () => {
    postMock.mockRejectedValue(new Error('boom'));
    const result = setup();
    act(() => result.current.mutate({ id: 'c', name: 'C', anchor: { before_id: 'a' } }));
    await waitFor(() => expect(toastError).toHaveBeenCalled());
    expect(cached()).toBe('abc');
    expect(toastError).toHaveBeenCalledWith("Couldn't move C — try again.");
  });

  it('plans from the live list before anything has re-rendered', () => {
    postMock.mockReturnValue(new Promise(() => {}));
    const result = setup();
    act(() => {
      expect(result.current.plan('c', 'up')).toEqual({
        anchor: { before_id: 'b' },
        position: 2,
        total: 3,
      });
      result.current.mutate({ id: 'c', name: 'C', anchor: { before_id: 'b' } });
      expect(result.current.plan('c', 'up')).toEqual({
        anchor: { before_id: 'a' },
        position: 1,
        total: 3,
      });
    });
    expect(result.current.plan('c', 'down')).toMatchObject({ anchor: { after_id: 'b' } });
    expect(result.current.plan('b', 'up')).toMatchObject({ anchor: { before_id: 'c' } });
    expect(result.current.plan('b', 'down')).toEqual({ anchor: null, position: 3, total: 3 });
    expect(result.current.plan('x', 'up')).toBeNull();
  });

  it('cancels a refetch in flight so it cannot overwrite the new order', async () => {
    let refetched!: (v: PinnedItem[]) => void;
    const fetching = qc.fetchQuery({
      queryKey: PINNED_KEY,
      staleTime: 0,
      queryFn: () => new Promise<PinnedItem[]>((resolve) => (refetched = resolve)),
    });
    postMock.mockReturnValue(new Promise(() => {}));
    const result = setup();
    act(() => result.current.mutate({ id: 'c', name: 'C', anchor: { before_id: 'a' } }));
    refetched(LIST);
    await fetching;
    expect(cached()).toBe('cab');
  });

  it('sends quick moves in order, and an early answer does not undo a later move', async () => {
    const answers: ((v: unknown) => void)[] = [];
    postMock.mockImplementation(() => new Promise((resolve) => answers.push(resolve)));
    const result = setup();
    act(() => result.current.mutate({ id: 'c', name: 'C', anchor: { before_id: 'b' } }));
    // Written in the press itself, not after an await.
    expect(cached()).toBe('acb');
    act(() => result.current.mutate({ id: 'c', name: 'C', anchor: { before_id: 'a' } }));
    await waitFor(() => expect(cached()).toBe('cab'));
    expect(postMock).toHaveBeenCalledTimes(1);

    act(() => answers[0]({ data: [pin('a', 1), pin('c', 2), pin('b', 3)] }));
    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(2));
    expect(cached()).toBe('cab');
    act(() => answers[1]({ data: [pin('c', 1), pin('a', 2), pin('b', 3)] }));
    await waitFor(() => expect(qc.isMutating()).toBe(0));
    expect(cached()).toBe('cab');
  });
});
