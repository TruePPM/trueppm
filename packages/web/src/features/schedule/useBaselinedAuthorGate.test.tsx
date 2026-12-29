import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useBaselinedAuthorGate } from './useBaselinedAuthorGate';

const get = vi.fn();
const post = vi.fn();
vi.mock('@/api/client', () => ({
  apiClient: {
    get: (...args: unknown[]) => get(...args) as unknown,
    post: (...args: unknown[]) => post(...args) as unknown,
  },
}));
vi.mock('@/hooks/useCurrentUser', () => ({ useCurrentUser: () => ({ user: { id: 'u1' } }) }));
vi.mock('@/hooks/useDemoMode', () => ({ useDemoMode: () => ({ isDemoReadOnly: false }) }));
let activeId = 'b1';
vi.mock('@/hooks/useBaselines', () => ({
  useBaselines: () => ({
    data: [{ id: activeId, name: 'Baseline v1', is_active: true }],
    isLoading: false,
    isError: false,
  }),
}));

const KEY = 'trueppm.schedule.baselineAck.u1.p1';

function setup() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const toggle = vi.fn();
  const view = renderHook(() => useBaselinedAuthorGate('p1', 'read', toggle), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
  const request = () => {
    let changed = false;
    act(() => {
      changed = view.result.current.requestToggle();
    });
    return changed;
  };
  const settled = () =>
    waitFor(() => expect(client.getQueryCache().getAll()[0]?.state.status).not.toBe('pending'));
  return { ...view, toggle, request, settled };
}

beforeEach(() => {
  activeId = 'b1';
  window.localStorage.clear();
  get.mockReset();
  post.mockReset();
  post.mockResolvedValue({ data: { acknowledged: true, acknowledged_at: '2026-04-01T00:00:00Z' } });
});

describe('useBaselinedAuthorGate server acknowledgment (ADR-1749)', () => {
  it('does not ask when another device already acknowledged this baseline', async () => {
    get.mockResolvedValue({ data: { acknowledged: true, acknowledged_at: 'x' } });
    const t = setup();
    await t.settled();
    expect(t.request()).toBe(true);
    expect(t.toggle).toHaveBeenCalledTimes(1);
    expect(window.localStorage.getItem(KEY)).toBe('b1');
    expect(post).not.toHaveBeenCalled();
  });

  it('asks, then records on confirm', async () => {
    get.mockResolvedValue({ data: { acknowledged: false, acknowledged_at: null } });
    const t = setup();
    await t.settled();
    expect(t.request()).toBe(false);
    act(() => t.result.current.confirm());
    expect(t.toggle).toHaveBeenCalledTimes(1);
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith('/projects/p1/baselines/b1/acknowledgment/'),
    );
  });

  it('asks when the read fails, and the confirm still works when the write fails', async () => {
    get.mockRejectedValue(new Error('offline'));
    post.mockRejectedValue(new Error('offline'));
    const t = setup();
    await t.settled();
    expect(t.request()).toBe(false);
    act(() => t.result.current.confirm());
    expect(t.toggle).toHaveBeenCalledTimes(1);
    expect(window.localStorage.getItem(KEY)).toBe('b1');
  });

  it('sends a confirm the server never received', async () => {
    window.localStorage.setItem(KEY, 'b1');
    get.mockResolvedValue({ data: { acknowledged: false, acknowledged_at: null } });
    const t = setup();
    await t.settled();
    expect(t.request()).toBe(true);
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
  });

  it('asks again for a different active baseline', async () => {
    window.localStorage.setItem(KEY, 'b1');
    activeId = 'b2';
    get.mockResolvedValue({ data: { acknowledged: false, acknowledged_at: null } });
    const t = setup();
    await t.settled();
    expect(t.request()).toBe(false);
  });
});
