import { act, render } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '@/stores/authStore';
import { ProgramScheduleLiveSync } from './ProgramScheduleLiveSync';

// Synchronous thenable so the socket is created inside connect() and each
// assertion can count sockets without awaiting the ticket round-trip. Every
// resolved mint opens exactly one socket, so the socket count is the mint count.
const ticketControl = vi.hoisted(() => ({
  defer: false,
  resolvers: [] as Array<(t: string) => void>,
}));
vi.mock('@/api/wsTicket', () => ({
  fetchWsTicket: () => ({
    then(onFulfilled: (t: string) => void) {
      if (ticketControl.defer) ticketControl.resolvers.push(onFulfilled);
      else onFulfilled('test-ticket');
      return this;
    },
    catch() {
      return this;
    },
  }),
}));

class MockWebSocket {
  static instances: MockWebSocket[] = [];
  url: string;
  listeners: Record<string, Array<(e: unknown) => void>> = {};
  close = vi.fn();

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  addEventListener(type: string, cb: (e: unknown) => void) {
    (this.listeners[type] ||= []).push(cb);
  }

  removeEventListener(type: string, cb: (e: unknown) => void) {
    this.listeners[type] = (this.listeners[type] ?? []).filter((fn) => fn !== cb);
  }

  dispatch(type: string, event: unknown) {
    (this.listeners[type] ?? []).forEach((cb) => {
      cb(event);
    });
  }
}

function socketsFor(projectId: string): MockWebSocket[] {
  return MockWebSocket.instances.filter((ws) => ws.url.includes(`/projects/${projectId}/`));
}

describe('ProgramScheduleLiveSync — per-project close codes (#4375)', () => {
  const originalWebSocket = globalThis.WebSocket;

  beforeEach(() => {
    vi.useFakeTimers();
    MockWebSocket.instances = [];
    // @ts-expect-error — overriding WebSocket for the test environment
    globalThis.WebSocket = MockWebSocket;
    act(() => {
      useAuthStore.setState({ accessToken: 'tok', isAuthenticated: true, sessionExpired: false });
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.WebSocket = originalWebSocket;
    act(() => {
      useAuthStore.setState({ accessToken: null, isAuthenticated: false, sessionExpired: false });
    });
  });

  function mount(projectIds: string[], qc: QueryClient = new QueryClient()) {
    return render(
      <QueryClientProvider client={qc}>
        <ProgramScheduleLiveSync programId="prog-1" projectIds={projectIds} />
      </QueryClientProvider>,
    );
  }

  it('mounts no channel in the read-only demo, which refuses the ticket POST', () => {
    const qc = new QueryClient();
    qc.setQueryData(['edition'], { demo_read_only: true });
    mount(['proj-a'], qc);
    expect(MockWebSocket.instances).toHaveLength(0);
  });

  it('coalesces events from every member project into one refetch per window (#2839)', () => {
    const qc = new QueryClient();
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    mount(['proj-a', 'proj-b', 'proj-c'], qc);
    const frame = { data: JSON.stringify({ event_type: 'cpm_complete' }) };
    act(() => {
      for (const id of ['proj-a', 'proj-b', 'proj-c']) socketsFor(id)[0].dispatch('message', frame);
    });
    act(() => {
      vi.advanceTimersByTime(300);
    });
    // Three channels, one window: exactly one refetch, not one per channel.
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['programs', 'prog-1', 'schedule'] });

    // A later window refetches again.
    act(() => {
      socketsFor('proj-b')[0].dispatch('message', frame);
      vi.advanceTimersByTime(300);
    });
    expect(invalidateSpy).toHaveBeenCalledTimes(2);
  });

  function refetchesAfter(frames: Array<{ event_type: string; payload?: unknown }>): number {
    const qc = new QueryClient();
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    const view = mount(['proj-a'], qc);
    const socket = socketsFor('proj-a').at(-1);
    act(() => {
      for (const frame of frames) socket?.dispatch('message', { data: JSON.stringify(frame) });
      vi.advanceTimersByTime(1_000);
    });
    view.unmount();
    return invalidateSpy.mock.calls.length;
  }

  it('waits for the recalculation instead of refetching on the write that caused it (#4094)', () => {
    const edit = (changed_fields: string[]) => ({
      event_type: 'task_updated',
      payload: { id: 't1', changed_fields },
    });
    // Fields the server recalculates for, and fields the page does not show.
    for (const fields of [['duration'], ['percent_complete', 'status'], ['notes'], ['labels']]) {
      expect(refetchesAfter([edit(fields)])).toBe(0);
    }
    expect(refetchesAfter([{ event_type: 'task_created', payload: { id: 't1' } }])).toBe(0);
    // One edit, one refetch: the write's own frame adds none.
    expect(
      refetchesAfter([
        edit(['duration']),
        { event_type: 'task_dates_updated', payload: { count: 1, tasks: [] } },
        { event_type: 'cpm_complete', payload: {} },
      ]),
    ).toBe(1);
  });

  it('refetches when the recalculation is refused, times out or is canceled (#4094)', () => {
    const edit = {
      event_type: 'task_updated',
      payload: { id: 't1', changed_fields: ['duration'] },
    };
    const ended = (event_type: string, task_name?: string) => ({
      event_type,
      payload: { task_run_id: 'r1', task_name },
    });
    const timeout = { event_type: 'cpm_error', payload: { error: 'timeout' } };
    // The edit is saved but no cpm_complete will follow, so the failure is its only signal.
    expect(refetchesAfter([edit, ended('task_run_failed', 'scheduling.recalculate')])).toBe(1);
    expect(refetchesAfter([edit, ended('task_run_cancelled', 'scheduling.recalculate')])).toBe(1);
    expect(refetchesAfter([edit, timeout])).toBe(1);
    // A timeout sends both frames; the shared debounce makes them one refetch.
    expect(
      refetchesAfter([edit, ended('task_run_failed', 'scheduling.recalculate'), timeout]),
    ).toBe(1);
    // A forecast run that fails moved nothing; a run that names no task might have.
    for (const event of ['task_run_failed', 'task_run_cancelled']) {
      expect(refetchesAfter([ended(event, 'scheduling.monte_carlo')])).toBe(0);
      expect(refetchesAfter([ended(event)])).toBe(1);
    }
  });

  it('refetches on a rename, which no recalculation reports (#4094)', () => {
    expect(
      refetchesAfter([
        { event_type: 'task_updated', payload: { id: 't1', changed_fields: ['name', 'notes'] } },
      ]),
    ).toBe(1);
  });

  it('refetches on a task_updated that does not say what changed (#4094)', () => {
    for (const payload of [undefined, null, { id: 't1' }, { id: 't1', changed_fields: [] }]) {
      expect(refetchesAfter([{ event_type: 'task_updated', payload }])).toBe(1);
    }
  });

  it('ignores events that cannot move the schedule', () => {
    const qc = new QueryClient();
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    mount(['proj-a'], qc);
    act(() => {
      socketsFor('proj-a')[0].dispatch('message', {
        data: JSON.stringify({ event_type: 'comment_created' }),
      });
      vi.advanceTimersByTime(1_000);
    });
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('a Monte Carlo run completing does not refetch the merged schedule (#2273)', () => {
    const qc = new QueryClient();
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    mount(['proj-a'], qc);
    const completed = (payload: Record<string, unknown>) => ({
      data: JSON.stringify({ event_type: 'task_run_completed', payload }),
    });
    act(() => {
      socketsFor('proj-a')[0].dispatch(
        'message',
        completed({ task_run_id: 'mc-1', task_name: 'scheduling.monte_carlo' }),
      );
      vi.advanceTimersByTime(1_000);
    });
    expect(invalidateSpy).not.toHaveBeenCalled();

    // A CPM recalc completing still refetches, and so does one naming no task.
    act(() => {
      socketsFor('proj-a')[0].dispatch(
        'message',
        completed({ task_run_id: 'cpm-1', task_name: 'scheduling.recalculate' }),
      );
      vi.advanceTimersByTime(300);
    });
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    act(() => {
      socketsFor('proj-a')[0].dispatch('message', completed({ task_run_id: 'old-pod' }));
      vi.advanceTimersByTime(300);
    });
    expect(invalidateSpy).toHaveBeenCalledTimes(2);
  });

  it('a 4003 on one member project is terminal for that project only', () => {
    mount(['viewer-proj', 'member-proj']);
    expect(socketsFor('viewer-proj')).toHaveLength(1);
    expect(socketsFor('member-proj')).toHaveLength(1);

    act(() => {
      const [refused] = socketsFor('viewer-proj');
      refused.dispatch('open', {});
      refused.dispatch('close', { code: 4003 });
    });
    // Far past the 30 s backoff cap: the refused project is never re-dialed.
    act(() => {
      vi.advanceTimersByTime(120_000);
    });
    expect(socketsFor('viewer-proj')).toHaveLength(1);
    // The healthy sibling channel is untouched.
    expect(socketsFor('member-proj')).toHaveLength(1);
  });

  it('a refusal survives a token refresh: the refused project is not re-dialed', () => {
    const qc = new QueryClient();
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    mount(['viewer-proj', 'member-proj'], qc);
    act(() => {
      const [refused] = socketsFor('viewer-proj');
      refused.dispatch('open', {});
      refused.dispatch('close', { code: 4003 });
    });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['programs', 'prog-1', 'schedule'] });

    // A new access token re-runs every channel's effect (15-minute token life).
    act(() => {
      useAuthStore.setState({ accessToken: 'tok-refreshed' });
    });
    act(() => {
      vi.advanceTimersByTime(120_000);
    });
    expect(socketsFor('viewer-proj')).toHaveLength(1);
    // The healthy channel does reconnect on the new token, as before.
    expect(socketsFor('member-proj')).toHaveLength(2);
  });

  it('negative control: a 1006 drop still reconnects with backoff', () => {
    mount(['proj-a']);
    act(() => {
      socketsFor('proj-a')[0].dispatch('close', { code: 1006 });
    });
    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(socketsFor('proj-a')).toHaveLength(2);
  });

  it('reconnect delay is full-jittered inside the exponential window (#4606)', () => {
    const rnd = vi.spyOn(Math, 'random').mockReturnValue(0.5);
    mount(['proj-a']);
    act(() => {
      socketsFor('proj-a')[0].dispatch('close', { code: 1006 });
    });
    // Window is 1 s, random 0.5 -> 500 ms: not yet at 499, dialed at 500.
    act(() => {
      vi.advanceTimersByTime(499);
    });
    expect(socketsFor('proj-a')).toHaveLength(1);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(socketsFor('proj-a')).toHaveLength(2);
    // Second drop: the window doubled to 2 s -> 1000 ms.
    act(() => {
      socketsFor('proj-a')[1].dispatch('close', { code: 1006 });
    });
    act(() => {
      vi.advanceTimersByTime(999);
    });
    expect(socketsFor('proj-a')).toHaveLength(2);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(socketsFor('proj-a')).toHaveLength(3);
    rnd.mockRestore();
  });

  it('a first 4001 re-mints once; a second in a row stops', () => {
    mount(['proj-a']);
    act(() => {
      socketsFor('proj-a')[0].dispatch('open', {});
      socketsFor('proj-a')[0].dispatch('close', { code: 4001 });
    });
    // Re-minted immediately (an aged ticket is not an expired session).
    expect(socketsFor('proj-a')).toHaveLength(2);
    act(() => {
      socketsFor('proj-a')[1].dispatch('open', {});
      socketsFor('proj-a')[1].dispatch('close', { code: 4001 });
    });
    act(() => {
      vi.advanceTimersByTime(120_000);
    });
    expect(socketsFor('proj-a')).toHaveLength(2);
  });

  it('a socket that delivered a frame earns a fresh re-mint on a later 4001', () => {
    mount(['proj-a']);
    act(() => {
      socketsFor('proj-a')[0].dispatch('close', { code: 4001 });
    });
    act(() => {
      const live = socketsFor('proj-a')[1];
      live.dispatch('open', {});
      live.dispatch('message', { data: JSON.stringify({ event_type: 'presence_join' }) });
      live.dispatch('close', { code: 4001 });
    });
    expect(socketsFor('proj-a')).toHaveLength(3);
  });
});

// --- #4422: a cleaned-up effect run must stay inert -------------------------
// Cleanup flips the shared mountedRef false and the next effect run flips it back
// true synchronously, so the old run's late close / in-flight ticket passed the
// guard and opened a stray socket.
describe('ProgramScheduleLiveSync — stale effect run is inert (#4422)', () => {
  const originalWebSocket = globalThis.WebSocket;

  beforeEach(() => {
    vi.useFakeTimers();
    MockWebSocket.instances = [];
    ticketControl.defer = false;
    ticketControl.resolvers = [];
    // @ts-expect-error — overriding WebSocket for the test environment
    globalThis.WebSocket = MockWebSocket;
    act(() => {
      useAuthStore.setState({ accessToken: 'tok', isAuthenticated: true, sessionExpired: false });
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    ticketControl.defer = false;
    globalThis.WebSocket = originalWebSocket;
    act(() => {
      useAuthStore.setState({ accessToken: null, isAuthenticated: false, sessionExpired: false });
    });
  });

  function mount() {
    return render(
      <QueryClientProvider client={new QueryClient()}>
        <ProgramScheduleLiveSync programId="prog-1" projectIds={['proj-a']} />
      </QueryClientProvider>,
    );
  }

  it('a late close on the old socket after a token change opens no extra socket', () => {
    mount();
    act(() => {
      useAuthStore.setState({ accessToken: 'tok-2' });
    });
    expect(socketsFor('proj-a')).toHaveLength(2);

    act(() => {
      socketsFor('proj-a')[0].dispatch('close', { code: 1006 });
    });
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(socketsFor('proj-a')).toHaveLength(2);
  });

  it('a ticket that resolves after cleanup opens no socket', () => {
    ticketControl.defer = true;
    const { unmount } = mount();
    expect(ticketControl.resolvers).toHaveLength(1);
    // Token change re-runs the effect: the first run's mint is now stale.
    act(() => {
      useAuthStore.setState({ accessToken: 'tok-2' });
    });
    expect(ticketControl.resolvers).toHaveLength(2);

    act(() => {
      ticketControl.resolvers[0]('stale-ticket');
    });
    expect(socketsFor('proj-a')).toHaveLength(0);

    act(() => {
      ticketControl.resolvers[1]('live-ticket');
    });
    expect(socketsFor('proj-a')).toHaveLength(1);
    unmount();
  });

  it('a backoff timer armed before a token change opens no extra socket', () => {
    mount();
    act(() => {
      socketsFor('proj-a')[0].dispatch('close', { code: 1006 });
    });
    act(() => {
      socketsFor('proj-a')[0].dispatch('close', { code: 1006 });
    });
    act(() => {
      useAuthStore.setState({ accessToken: 'tok-2' });
    });
    const after = socketsFor('proj-a').length;
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(socketsFor('proj-a')).toHaveLength(after);
  });
});

describe('ProgramScheduleLiveSync — slip and pending-link lists (ADR-0120 D2/D4)', () => {
  const originalWebSocket = globalThis.WebSocket;

  beforeEach(() => {
    MockWebSocket.instances = [];
    // @ts-expect-error -- test double
    globalThis.WebSocket = MockWebSocket;
    act(() => {
      useAuthStore.setState({ accessToken: 'tok', isAuthenticated: true, sessionExpired: false });
    });
  });

  afterEach(() => {
    globalThis.WebSocket = originalWebSocket;
  });

  function dispatchToAll(eventTypes: string[]) {
    vi.useFakeTimers();
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'invalidateQueries');
    const view = render(
      <QueryClientProvider client={qc}>
        <ProgramScheduleLiveSync programId="prog" projectIds={['p1', 'p2', 'p3']} />
      </QueryClientProvider>,
    );
    act(() => {
      for (const id of ['p1', 'p2', 'p3']) {
        for (const event_type of eventTypes) {
          socketsFor(id)[0].dispatch('message', { data: JSON.stringify({ event_type }) });
        }
      }
    });
    const beforeWindowCloses = spy.mock.calls.length;
    act(() => {
      vi.advanceTimersByTime(300);
    });
    const keys = spy.mock.calls.map(([filters]) => filters?.queryKey);
    view.unmount();
    vi.useRealTimers();
    return { beforeWindowCloses, keys };
  }

  it.each([
    ['slip_conflict_acknowledged', 'slip-conflicts'],
    ['slip_conflicts_updated', 'slip-conflicts'],
  ])('refreshes the slip list once per window on %s', (eventType, key) => {
    const { beforeWindowCloses, keys } = dispatchToAll([eventType, eventType]);
    expect(beforeWindowCloses).toBe(0);
    expect(keys).toEqual([[key]]);
  });

  it('refreshes the pending links once per window, with the schedule (#2839)', () => {
    const { beforeWindowCloses, keys } = dispatchToAll([
      'dependency_updated',
      'dependency_updated',
    ]);
    expect(beforeWindowCloses).toBe(0);
    expect(keys).toEqual([['programs', 'prog', 'schedule'], ['pending-incoming-deps']]);
  });
});
