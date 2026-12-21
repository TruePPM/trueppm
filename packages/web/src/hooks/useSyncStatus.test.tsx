/**
 * useSyncStatus — the fix for #1945: an *online 4xx client rejection* must not
 * be counted as an offline-pending write nor drive the global sync badge, while
 * a 5xx (possibly transient) still does.
 */
import { renderHook, waitFor, act } from '@testing-library/react';
import {
  QueryClient,
  QueryClientProvider,
  onlineManager,
  useMutation,
} from '@tanstack/react-query';
import { AxiosError, type AxiosResponse } from 'axios';
import { afterEach, describe, it, expect } from 'vitest';
import type { ReactNode } from 'react';
import { createElement } from 'react';
import { getPendingWriteCount, useSyncStatus } from './useSyncStatus';
import { useWsConnectionStore } from '@/stores/wsConnectionStore';
import { useOutboxStore, type OutboxEntry } from '@/lib/pwa/outbox';

function axiosError(status: number): AxiosError {
  const err = new AxiosError('Request failed with status code ' + status);
  err.response = { status, data: { detail: 'nope' } } as AxiosResponse;
  return err;
}

function makeQC() {
  return new QueryClient({
    defaultOptions: { mutations: { retry: false } },
  });
}

function wrapper(qc: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return createElement(QueryClientProvider, { client: qc }, children);
  };
}

/** Drives a failing mutation alongside the live sync-status projection. */
function useProbe(error: unknown) {
  const mutation = useMutation({
    mutationFn: async (): Promise<never> => {
      await Promise.resolve();
      throw error;
    },
  });
  const view = useSyncStatus();
  return { mutation, view };
}

describe('useSyncStatus — online client-rejection exclusion (#1945)', () => {
  it('keeps a 4xx validation failure OFF the sync badge and out of pending writes', async () => {
    const qc = makeQC();
    const { result } = renderHook(() => useProbe(axiosError(400)), { wrapper: wrapper(qc) });

    result.current.mutation.mutate();
    await waitFor(() => expect(result.current.mutation.isError).toBe(true));

    // The badge stays calm: no error state, no pending-write row for the rejection.
    expect(result.current.view.status.kind).toBe('synced');
    expect(result.current.view.pendingWrites).toHaveLength(0);
  });

  it('still surfaces a 5xx server error through the badge (may be transient)', async () => {
    const qc = makeQC();
    const { result } = renderHook(() => useProbe(axiosError(500)), { wrapper: wrapper(qc) });

    result.current.mutation.mutate();
    await waitFor(() => expect(result.current.mutation.isError).toBe(true));

    expect(result.current.view.status.kind).toBe('error');
    expect(result.current.view.pendingWrites).toHaveLength(1);
  });
});

describe('useSyncStatus — live-update degradation surfaces as stale (#2053)', () => {
  // The WS connection store is a module singleton; restore it after each case.
  afterEach(() =>
    act(() => {
      useWsConnectionStore.setState({ state: 'connecting', reconnectAttempts: 0 });
    }),
  );

  it.each([
    { socketState: 'stale', expected: 'stale', label: 'the socket is prolonged-down (stale)' },
    { socketState: 'failed', expected: 'stale', label: 'the socket has failed terminally' },
    {
      socketState: 'reconnecting',
      expected: 'synced',
      // A brief blip must not alarm — only stale/failed count.
      label: 'the socket is in a transient state (reconnecting)',
    },
  ] as const)('derives $expected when $label', ({ socketState, expected }) => {
    act(() => {
      useWsConnectionStore.setState({ state: socketState });
    });
    const { result } = renderHook(() => useSyncStatus(), { wrapper: wrapper(makeQC()) });
    expect(result.current.status.kind).toBe(expected);
  });
});

describe('useSyncStatus — read-only demo has no socket by design (#4048)', () => {
  afterEach(() =>
    act(() => {
      useWsConnectionStore.setState({ state: 'connecting', reconnectAttempts: 0 });
    }),
  );

  it.each([
    { demo: true, expected: 'synced' },
    { demo: false, expected: 'stale' },
  ] as const)(
    'with demo_read_only=$demo and a failed socket derives $expected',
    ({ demo, expected }) => {
      const qc = makeQC();
      qc.setQueryData(['edition'], { edition: 'community', demo_read_only: demo });
      act(() => {
        useWsConnectionStore.setState({ state: 'failed' });
      });
      const { result } = renderHook(() => useSyncStatus(), { wrapper: wrapper(qc) });
      expect(result.current.status.kind).toBe(expected);
    },
  );
});

describe('getPendingWriteCount — the real count behind the chunk-reload guard (ADR-1249)', () => {
  /** A mutation that stays pending until `release()` is called. */
  function pendingMutation(qc: QueryClient) {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const m = qc.getMutationCache().build(qc, { mutationFn: () => gate });
    void m.execute(undefined).catch(() => undefined);
    return { release };
  }

  it('is 0 for an empty queue', () => {
    expect(getPendingWriteCount(makeQC())).toBe(0);
  });

  it('counts every in-flight write, and drops them once they settle', async () => {
    const qc = makeQC();
    const a = pendingMutation(qc);
    const b = pendingMutation(qc);
    const c = pendingMutation(qc);
    expect(getPendingWriteCount(qc)).toBe(3);

    a.release();
    b.release();
    await waitFor(() => expect(getPendingWriteCount(qc)).toBe(1));
    c.release();
    await waitFor(() => expect(getPendingWriteCount(qc)).toBe(0));
  });

  it('does not count a settled rejection or a settled success', async () => {
    const qc = makeQC();
    const rejected = qc.getMutationCache().build(qc, {
      mutationFn: () => Promise.reject(axiosError(400)),
    });
    await rejected.execute(undefined).catch(() => undefined);
    const ok = qc.getMutationCache().build(qc, { mutationFn: () => Promise.resolve('ok') });
    await ok.execute(undefined);
    expect(getPendingWriteCount(qc)).toBe(0);
  });

  it('does not count a pending mutation that carries a 4xx rejection', () => {
    // A settled mutation is never pending, so only a pending state that still holds a
    // client-rejection error exercises the `isClientRejection` skip: removing it makes
    // this count 1. (Mirrors usePendingWriteCount.)
    const qc = makeQC();
    qc.getMutationCache().build(
      qc,
      { mutationFn: () => new Promise<void>(() => undefined) },
      {
        context: undefined,
        data: undefined,
        error: axiosError(400),
        failureCount: 0,
        failureReason: null,
        isPaused: false,
        status: 'pending',
        variables: undefined,
        submittedAt: Date.now(),
      },
    );
    expect(getPendingWriteCount(qc)).toBe(0);
  });

  it('counts an offline-paused write, then drops it once back online and resumed', async () => {
    const qc = makeQC();
    onlineManager.setOnline(false);
    try {
      const m = qc.getMutationCache().build(qc, { mutationFn: () => Promise.resolve('ok') });
      void m.execute(undefined).catch(() => undefined);
      await waitFor(() => expect(m.state.isPaused).toBe(true));
      expect(getPendingWriteCount(qc)).toBe(1);

      onlineManager.setOnline(true);
      await qc.resumePausedMutations();
      await waitFor(() => expect(getPendingWriteCount(qc)).toBe(0));
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it('agrees with the live badge projection while a write is pending', async () => {
    const qc = makeQC();
    const { result } = renderHook(() => useSyncStatus(), { wrapper: wrapper(qc) });
    pendingMutation(qc);
    await waitFor(() => expect(result.current.pendingWrites.length).toBe(1));
    expect(getPendingWriteCount(qc)).toBe(1);
  });
});

describe('useSyncStatus — the persistent PWA outbox (ADR-1523 §6)', () => {
  afterEach(() =>
    act(() => {
      useOutboxStore.setState({ entries: [] });
    }),
  );

  function outboxEntry(id: string, state: OutboxEntry['state']): OutboxEntry {
    return {
      id,
      userId: '7',
      createdAt: 1,
      attempts: 0,
      state,
      kind: 'log_time',
      payload: {
        taskId: 't1',
        taskName: 'Pour slab',
        minutes: 60,
        entryDate: '2026-12-02',
        note: '',
        idempotencyKey: id,
      },
    };
  }

  it('never reads "Synced" while outbox entries wait: online they count as syncing', () => {
    useOutboxStore.setState({
      entries: [outboxEntry('a', 'pending'), outboxEntry('b', 'syncing')],
    });
    const { result } = renderHook(() => useSyncStatus(), { wrapper: wrapper(makeQC()) });
    expect(result.current.status).toMatchObject({ kind: 'syncing', count: 2 });
    expect(result.current.pendingWrites).toEqual([
      { id: 'outbox:a', label: 'Log time · Pour slab', state: 'sending' },
      { id: 'outbox:b', label: 'Log time · Pour slab', state: 'sending' },
    ]);
    expect(result.current.outboxAttention).toBe(0);
  });

  it('lists an entry backing off after a transient failure as queued, not sending', () => {
    useOutboxStore.setState({
      entries: [{ ...outboxEntry('a', 'pending'), attempts: 2 }, outboxEntry('b', 'syncing')],
    });
    const { result } = renderHook(() => useSyncStatus(), { wrapper: wrapper(makeQC()) });
    // Still outstanding: never "Synced" while it waits.
    expect(result.current.status).toMatchObject({ kind: 'syncing', count: 2 });
    expect(result.current.pendingWrites).toEqual([
      { id: 'outbox:a', label: 'Log time · Pour slab', state: 'queued' },
      { id: 'outbox:b', label: 'Log time · Pour slab', state: 'sending' },
    ]);
  });

  it('reports dead letters separately, outside the status the badge Retry acts on', () => {
    useOutboxStore.setState({
      entries: [
        outboxEntry('a', 'failed'),
        outboxEntry('b', 'expired'),
        outboxEntry('c', 'synced'),
      ],
    });
    const { result } = renderHook(() => useSyncStatus(), { wrapper: wrapper(makeQC()) });
    expect(result.current.status.kind).toBe('synced');
    expect(result.current.outboxAttention).toBe(2);
    expect(result.current.pendingWrites).toEqual([]);
  });
});
