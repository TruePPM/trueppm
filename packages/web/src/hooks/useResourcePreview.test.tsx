/**
 * The states of the unsaved review verdict, on a fake clock so that "not asked yet" and
 * "never asked" are different results.
 */
import { act, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CreateResourcePayload } from './useResources';
import { useResourcePreview } from './useResourcePreview';

const { postMock } = vi.hoisted(() => ({ postMock: vi.fn() }));
vi.mock('@/api/client', () => ({ apiClient: { post: postMock } }));

const answer = (rate: string) => ({ data: { review: { effective_rate: rate } } });
const bot = (throughput: string): CreateResourcePayload => ({
  name: 'Bot',
  kind: 'ai_agent',
  profile: { throughput },
});
const asked = () => (postMock.mock.calls as [string, { throughput: string }][]).map((c) => c[1]);
const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

function setOnline(online: boolean) {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(online);
  act(() => void window.dispatchEvent(new Event(online ? 'online' : 'offline')));
}

function render(first: CreateResourcePayload) {
  const client = new QueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return renderHook((payload: CreateResourcePayload) => useResourcePreview(payload), {
    wrapper,
    initialProps: first,
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  postMock.mockReset();
  postMock.mockResolvedValue(answer('8.00'));
});

afterEach(() => {
  setOnline(true);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('useResourcePreview', () => {
  it('waits for the form to settle, then asks once for the latest numbers', async () => {
    const { result, rerender } = render(bot('5'));
    await advance(1000);
    postMock.mockClear();

    rerender(bot('1'));
    await advance(200);
    rerender(bot('12'));
    await advance(300); // 500 ms after "1", 300 ms after "12"
    expect(postMock).not.toHaveBeenCalled();
    expect(result.current.isStale).toBe(true);

    await advance(100);
    expect(asked()).toEqual([expect.objectContaining({ throughput: '12' })]);
    await advance(100); // the answer itself lands on a later tick
    expect(result.current.isStale).toBe(false);
  });

  it('does not ask again for a name', async () => {
    const { rerender } = render(bot('12'));
    await advance(1000);
    rerender({ ...bot('12'), name: 'Another name' });
    await advance(1000);
    expect(postMock).toHaveBeenCalledTimes(1);
  });

  it('gives the error and no verdict when the answer fails, and recovers on retry', async () => {
    const { result } = render(bot('12'));
    await advance(1000);
    expect(result.current.review).toEqual({ effective_rate: '8.00' });

    // The same numbers asked again: the earlier answer is still cached, and must not show.
    postMock.mockRejectedValue(new Error('Network Error'));
    act(() => result.current.retry());
    await advance(1000);
    expect(result.current.error?.message).toBe('Network Error');
    expect(result.current.review).toBeUndefined();
    expect(postMock).toHaveBeenCalledTimes(2); // no automatic retry

    postMock.mockResolvedValue(answer('2.00'));
    act(() => result.current.retry());
    await advance(1000);
    expect(result.current.error).toBeNull();
    expect(result.current.review).toEqual({ effective_rate: '2.00' });
  });

  it('asks nothing and shows nothing offline, then asks once back online', async () => {
    const { result, rerender } = render(bot('5'));
    await advance(1000);
    postMock.mockClear();

    setOnline(false);
    expect(result.current.isOffline).toBe(true);
    expect(result.current.review).toBeUndefined();
    rerender(bot('12'));
    await advance(1000);
    expect(postMock).not.toHaveBeenCalled();
    expect(result.current.error).toBeNull();

    setOnline(true);
    await advance(1000);
    expect(asked()).toEqual([expect.objectContaining({ throughput: '12' })]);
    expect(result.current.isOffline).toBe(false);
  });

  it('asks nothing when the form was opened offline, with no offline event to hear', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const { result } = render(bot('12'));
    await advance(1000);
    expect(result.current.isOffline).toBe(true);
    expect(postMock).not.toHaveBeenCalled();
  });

  it('drops the earlier verdict when the kind changes', async () => {
    const { result, rerender } = render(bot('12'));
    await advance(1000);
    postMock.mockReturnValue(new Promise(() => {}));
    rerender({ ...bot('12'), kind: 'machine' });
    await advance(1000);
    expect(result.current.review).toBeUndefined();
  });
});
