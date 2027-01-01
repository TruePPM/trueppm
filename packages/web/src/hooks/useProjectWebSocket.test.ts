/**
 * useProjectWebSocket unit tests — focused on the `dependency_*` handlers
 * added in #314 so collaborators see new/edited dep edges (and their CPM
 * cascade) immediately rather than after the next fallback poll.
 *
 * The real `WebSocket` constructor is replaced with a mock that captures the
 * latest instance and lets tests dispatch synthetic message events.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { createElement } from 'react';
import { SEQ_REORDER_WINDOW_MS } from './wsSeqGate';
import { SCHEDULE_MARKER_FOLLOW_UP_DELAYS_MS, useProjectWebSocket } from './useProjectWebSocket';
import { useQuery } from '@tanstack/react-query';
import { useBoardSavedViews } from './useBoardSavedViews';
import { useAuthStore } from '@/stores/authStore';
import { useReconcileStore } from '@/stores/reconcileStore';
import { useSchedulerStore } from '@/stores/schedulerStore';
import { useTaskRunStore } from '@/stores/taskRunStore';
import { usePresenceStore } from '@/stores/presenceStore';
import { useWsConnectionStore } from '@/stores/wsConnectionStore';
import { TASK_SPLICE_MAX_PEERS } from './taskRowSplice';
import type { Task } from '@/types';

// The hook now mints a single-use ticket (ADR-0141) before opening the socket.
// These tests exercise event handling, not the ticket round-trip, so mock
// fetchWsTicket with a *synchronous* thenable: it resolves in-line so the socket
// is created during connect() and the existing synchronous assertions still hold.
// The real async ticket flow is covered in wsTicket.test.ts + the ticket-flow
// test below.
//
// `wsTicketControl.mode` lets a test flip the mint from resolve → reject so the
// `.catch()` failure branch (session-expired vs back-off-and-retry) can be
// exercised synchronously. It defaults to 'success' and every describe resets to
// it, so the existing synchronous-resolve behavior is unchanged.
//
// 'defer' is a third mode in which the mint settles neither way until a test
// invokes the captured callback. It is the only way to reach the guards that run
// *after* the ticket round-trip — the component unmounted, or projectId changed,
// while the mint was in flight — because the synchronous thenable above always
// settles inside connect().
const wsTicketControl = vi.hoisted(() => ({
  mode: 'success' as 'success' | 'reject' | 'defer',
  deferredResolve: null as ((ticket: string) => void) | null,
  deferredReject: null as ((reason: unknown) => void) | null,
}));
vi.mock('@/api/wsTicket', () => ({
  fetchWsTicket: () => ({
    then(onFulfilled: (t: string) => void) {
      if (wsTicketControl.mode === 'success') onFulfilled('test-ticket');
      else if (wsTicketControl.mode === 'defer') wsTicketControl.deferredResolve = onFulfilled;
      return this;
    },
    catch(onRejected: (e: unknown) => void) {
      if (wsTicketControl.mode === 'reject') onRejected(new Error('mint failed'));
      else if (wsTicketControl.mode === 'defer') wsTicketControl.deferredReject = onRejected;
      return this;
    },
  }),
}));

// Membership events toast the current user when their own role changes (#2039).
// Hoisted so the vi.mock factory (itself hoisted) can close over it.
const apiGetMock = vi.hoisted(() => vi.fn());
vi.mock('@/api/client', () => ({ apiClient: { get: apiGetMock } }));

const toastMock = vi.hoisted(() => ({
  info: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  warm: vi.fn(),
}));
vi.mock('@/components/Toast/toast', () => ({ toast: toastMock }));

class MockWebSocket {
  static OPEN = 1;
  static CLOSED = 3;
  static instances: MockWebSocket[] = [];

  url: string;
  readyState = 0;
  listeners: Record<string, Array<(e: unknown) => void>> = {};
  send = vi.fn();
  close = vi.fn(() => {
    this.readyState = MockWebSocket.CLOSED;
  });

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

function makeWrapper(qc: QueryClient) {
  function Wrapper({ children }: { children: ReactNode }) {
    return createElement(QueryClientProvider, { client: qc }, children);
  }
  return Wrapper;
}

describe('useProjectWebSocket — dependency event handlers (#314)', () => {
  const originalWebSocket = globalThis.WebSocket;
  let qc: QueryClient;

  beforeEach(() => {
    // Gantt-data invalidations (tasks/dependencies) are trailing-debounced
    // (#773), so a burst of events flushes as one invalidation per key after
    // ~300 ms. Fake timers let us advance past that window deterministically.
    vi.useFakeTimers();
    MockWebSocket.instances = [];
    // @ts-expect-error — overriding WebSocket for the test environment
    globalThis.WebSocket = MockWebSocket;
    act(() => {
      useAuthStore.setState({
        accessToken: 'tok-abc',
        isAuthenticated: true,
      });
    });
    qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.WebSocket = originalWebSocket;
    act(() => {
      useAuthStore.setState({
        accessToken: null,
        isAuthenticated: false,
      });
    });
  });

  function dispatchEvent(eventType: string) {
    act(() => {
      MockWebSocket.instances[0].dispatch('message', {
        data: JSON.stringify({ event_type: eventType, payload: { id: 'dep-1' } }),
      });
    });
  }

  /** Advance past the trailing-debounce window so coalesced invalidations fire. */
  function flushDebounce() {
    act(() => {
      vi.advanceTimersByTime(400);
    });
  }

  it('refreshes the area switches and project views on capability_changed', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatchEvent('capability_changed');

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['workspace-settings'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['project-views'] });
  });

  it('invalidates dependencies and tasks on dependency_created', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatchEvent('dependency_created');
    flushDebounce();

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['dependencies', 'proj-1'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tasks', 'proj-1'] });
  });

  it('holds a tasks invalidation until the running load settles, then fires once (#4655)', () => {
    qc.setQueryData(['tasks', 'proj-1'], []);
    const fetching = vi.spyOn(qc, 'isFetching').mockReturnValue(1);
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    // Three events land during the one in-flight load (a 300 ms debounce apart).
    dispatchEvent('dependency_created');
    flushDebounce();
    dispatchEvent('dependency_updated');
    flushDebounce();
    dispatchEvent('dependency_deleted');
    flushDebounce();
    // The load is still running: nothing may cancel it and stack a second one.
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['tasks', 'proj-1'] });
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['dependencies', 'proj-1'] });

    fetching.mockReturnValue(0);
    flushDebounce();
    const tasksCalls = invalidateSpy.mock.calls.filter(
      (c) => JSON.stringify(c[0]) === JSON.stringify({ queryKey: ['tasks', 'proj-1'] }),
    );
    expect(tasksCalls).toHaveLength(1);
    const depCalls = invalidateSpy.mock.calls.filter(
      (c) => JSON.stringify(c[0]) === JSON.stringify({ queryKey: ['dependencies', 'proj-1'] }),
    );
    expect(depCalls).toHaveLength(1);
  });

  it('invalidates poker and the sprint backlog on poker_session_updated (#863)', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatchEvent('poker_session_updated');
    flushDebounce();

    // The payload carries no sprint_id, so every mounted poker query is invalidated;
    // a commit also writes story_points, so the planning backlog refreshes.
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['poker'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['sprint-backlog', 'proj-1'] });
  });

  // The server hides a round while its task is deleted (#751), and a delete or restore
  // sends no poker event of its own.
  it.each(['task_deleted', 'task_restored', 'tasks_bulk_mutated', 'tasks_restructured'])(
    'refreshes the poker card once for a burst of %s',
    (eventType) => {
      const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
      renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

      dispatchEvent(eventType);
      dispatchEvent(eventType);
      flushDebounce();

      for (const queryKey of [['poker'], ['sprint-backlog', 'proj-1']]) {
        const calls = invalidateSpy.mock.calls.filter(
          ([arg]) => JSON.stringify(arg?.queryKey) === JSON.stringify(queryKey),
        );
        expect(calls, String(queryKey)).toHaveLength(1);
      }
    },
  );

  it.each(['task_created', 'tasks_reordered'])('leaves the poker card alone on %s', (eventType) => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatchEvent(eventType);
    flushDebounce();

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tasks', 'proj-1'] });
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['poker'] });
  });

  it('invalidates dependencies and tasks on dependency_updated', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatchEvent('dependency_updated');
    flushDebounce();

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['dependencies', 'proj-1'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tasks', 'proj-1'] });
  });

  it('invalidates dependencies and tasks on dependency_deleted', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatchEvent('dependency_deleted');
    flushDebounce();

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['dependencies', 'proj-1'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tasks', 'proj-1'] });
  });

  it.each(['dependency_bulk_created', 'dependencies_bulk_created'])(
    'invalidates dependencies and tasks on %s (#3770, #4481)',
    (eventType) => {
      // The aggregated form POST /tasks/bulk/ emits for a batch of applied edges —
      // one event per request instead of one dependency_created per edge. Same
      // invalidation as its singular sibling above.
      const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
      renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

      act(() => {
        MockWebSocket.instances[0].dispatch('message', {
          data: JSON.stringify({
            event_type: eventType,
            payload: { dependency_ids: ['dep-1', 'dep-2', 'dep-3'] },
          }),
        });
      });
      flushDebounce();

      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['dependencies', 'proj-1'] });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tasks', 'proj-1'] });
    },
  );

  // #37 (CodeQL js/unvalidated-dynamic-method-call): event_type is read straight
  // off the wire frame and used to index the handler table. A frame whose
  // event_type collides with an Object.prototype key must never resolve to a
  // prototype method and be invoked — the Object.hasOwn guard makes it an inert
  // no-op instead of a TypeError (__proto__) or a stray prototype-method call
  // (hasOwnProperty / toString / valueOf / constructor).
  it.each(['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf'])(
    'ignores a frame whose event_type is the prototype key %p (no throw, no dispatch)',
    (protoKey) => {
      const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
      renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });
      flushDebounce();
      const callsBefore = invalidateSpy.mock.calls.length;

      expect(() => dispatchEvent(protoKey)).not.toThrow();
      flushDebounce();

      expect(invalidateSpy.mock.calls.length).toBe(callsBefore);
    },
  );

  it('invalidates the decisions list and task-notes on task_note_decision_toggled (#748)', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    act(() => {
      MockWebSocket.instances[0].dispatch('message', {
        data: JSON.stringify({
          event_type: 'task_note_decision_toggled',
          payload: { id: 'note-1', task_id: 'task-1', decision: true },
        }),
      });
    });
    flushDebounce();

    // The toggle flips a per-task note chip AND re-sorts the project Decisions list.
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['task-notes', 'task-1'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['decisions', 'proj-1'] });
  });

  it('does not invalidate the decisions list for a plain task_note_pinned event (#748)', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    act(() => {
      MockWebSocket.instances[0].dispatch('message', {
        data: JSON.stringify({
          event_type: 'task_note_pinned',
          payload: { id: 'note-1', task_id: 'task-1', pinned: true },
        }),
      });
    });
    flushDebounce();

    // Pin still refreshes the per-task notes, but the Decisions list is decision-only.
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['task-notes', 'task-1'] });
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['decisions', 'proj-1'] });
  });

  it('does not invalidate dependencies for unrelated events', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatchEvent('task_created');
    flushDebounce();

    // task_created invalidates ['tasks'] only, never ['dependencies'].
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tasks', 'proj-1'] });
    expect(invalidateSpy).not.toHaveBeenCalledWith({
      queryKey: ['dependencies', 'proj-1'],
    });
  });

  // Project lifecycle events (#780) — archive/unarchive/transfer/hard-delete
  // had no client handler, so a project changing under the user went unnoticed.

  it('invalidates project and projects list on project_archived', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatchEvent('project_archived');

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['project', 'proj-1'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['projects'] });
    // An archive changes only which projects have a badge row; no band changes.
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['program-rollup'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['projectsHealthSummary'] });
  });

  it('refetches the project detail and calendars on project_calendar_changed (#4170)', () => {
    // The detail carries `scheduling_calendar`, which the drag preview steps on:
    // a holiday another admin adds must reach this client's preview.
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatchEvent('project_calendar_changed');

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['project', 'proj-1'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['calendars'] });
  });

  // #3245: the payload names the editor so dates do not move by themselves.
  function dispatchCalendarChanged(payload: Record<string, unknown>) {
    act(() => {
      MockWebSocket.instances[0].dispatch('message', {
        data: JSON.stringify({ event_type: 'project_calendar_changed', payload }),
      });
    });
  }

  it("names a peer's shared-calendar edit in a toast on project_calendar_changed", () => {
    toastMock.info.mockClear();
    qc.setQueryData(['current-user'], { id: '7' });
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatchCalendarChanged({ id: 'proj-1', actor: 'Dana Ortiz', actor_id: '42' });

    expect(toastMock.info).toHaveBeenCalledTimes(1);
    expect(toastMock.info).toHaveBeenCalledWith(
      "Dana Ortiz changed this project's working-time calendar. Dates may move.",
    );
  });

  it('does not toast the editor their own calendar change, across id encodings', () => {
    toastMock.info.mockClear();
    // /auth/me/ carries the id as a string; compare through isSameUser, never ===.
    qc.setQueryData(['current-user'], { id: '42' });
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatchCalendarChanged({ id: 'proj-1', actor: 'Dana Ortiz', actor_id: 42 });

    expect(toastMock.info).not.toHaveBeenCalled();
  });

  it('does not toast a system-originated calendar change, but still refetches', () => {
    toastMock.info.mockClear();
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatchCalendarChanged({ id: 'proj-1', actor: '', actor_id: null });

    expect(toastMock.info).not.toHaveBeenCalled();
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['calendars'] });
  });

  it('refreshes shellStats on project_updated so the health chip follows the report', () => {
    // #3501: the top bar's chip word is the server's `health_band`, which folds
    // in the manual `Project.health` report. A PM filing a status emits
    // `project_updated`; without the shellStats invalidation the chip keeps the
    // old word for every other viewer and contradicts the Overview header again.
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatchEvent('project_updated');

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['shellStats', 'proj-1'] });
    // …and the two that were already there (registration is additive since #3050).
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['project', 'proj-1'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['projects'] });
    // A peer's commitment date moves the forecast's delta, which this query carries.
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['monte-carlo-latest', 'proj-1'] });
  });

  it('refreshes project-cost on project_updated so a budget edit moves cost variance (#5103)', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatchEvent('project_updated');

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['project-cost', 'proj-1'] });
  });

  it('refetches the resolved view set on project_updated, the project-default write (#1593)', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatchEvent('project_updated');

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['project-views', 'proj-1'] });
  });

  it('re-running the effect does not accumulate handlers (#3050)', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });
    // Deps are [projectId, accessToken, liveUpdates]; a token refresh really re-runs
    // the effect, which rebuilds the handler table and opens a new socket.
    act(() => {
      useAuthStore.setState({ accessToken: 'tok-refreshed' });
    });
    expect(MockWebSocket.instances.length).toBeGreaterThan(1);

    invalidateSpy.mockClear();
    act(() => {
      MockWebSocket.instances[MockWebSocket.instances.length - 1].dispatch('message', {
        data: JSON.stringify({ event_type: 'project_updated', payload: { id: 'proj-1' } }),
      });
    });

    const callsFor = (key: string) =>
      invalidateSpy.mock.calls.filter(
        ([f]) => JSON.stringify(f?.queryKey) === JSON.stringify([key]),
      ).length;
    expect(callsFor('projects')).toBe(1);
  });

  it('invalidates project and projects list on project_transferred', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatchEvent('project_transferred');

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['project', 'proj-1'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['projects'] });
  });

  // ADR-0074 — sprint state and rollup events both refresh tasks ----------

  it('invalidates tasks AND sprints on sprint_closed (rollup may have changed)', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatchEvent('sprint_closed');
    // sprints invalidates immediately; tasks is coalesced.
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['sprints', 'proj-1'] });
    flushDebounce();
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tasks', 'proj-1'] });
  });

  it.each([
    'task_updated',
    'task_created',
    'sprint_updated',
    'sprint_scope_changed',
    'board_config_updated',
  ])('refreshes the view badges on %s (#1465)', (eventType) => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatchEvent(eventType);
    flushDebounce();

    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['shellStats', 'proj-1', 'viewBadges'],
    });
  });

  it('refetches the project detail on sprint_closed, not on other sprint events (#3339)', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });
    const detail = { queryKey: ['project', 'proj-1'], exact: true };

    dispatchEvent('sprint_updated');
    expect(invalidateSpy).not.toHaveBeenCalledWith(detail);
    dispatchEvent('sprint_closed');
    expect(invalidateSpy).toHaveBeenCalledWith(detail);
  });

  it('invalidates every mounted sprint burndown on sprint_activated', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatchEvent('sprint_activated');
    const predicateCall = invalidateSpy.mock.calls.find(
      ([f]) => typeof (f as { predicate?: unknown })?.predicate === 'function',
    );
    expect(predicateCall).toBeDefined();
    const pred = (
      predicateCall![0] as unknown as {
        predicate: (q: { queryKey: unknown[] }) => boolean;
      }
    ).predicate;
    expect(pred({ queryKey: ['sprint', 'sp-1', 'burndown'] })).toBe(true);
    expect(pred({ queryKey: ['sprint', 'sp-1', 'retro'] })).toBe(false);
  });

  // #2992 — a terminal close failure is pushed, not polled for -------------

  it('invalidates sprints and the close-request read on sprint_close_failed', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    act(() => {
      MockWebSocket.instances[0].dispatch('message', {
        data: JSON.stringify({
          event_type: 'sprint_close_failed',
          payload: { id: 'sp-7', request_id: 'req-1', failure_reason: 'error', terminal: true },
        }),
      });
    });

    // The sprint is still ACTIVE, so the list on screen is wrong...
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['sprints', 'proj-1'] });
    // ...and the surface reads its verdict (and the role-gated failure text)
    // from the endpoint rather than from the broadcast.
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['sprint', 'sp-7', 'close-request'],
    });
  });

  it('falls back to every mounted close-request query when the payload has no sprint id', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    act(() => {
      MockWebSocket.instances[0].dispatch('message', {
        data: JSON.stringify({ event_type: 'sprint_close_failed', payload: {} }),
      });
    });

    const predicateCall = invalidateSpy.mock.calls.find(
      (c) => typeof (c[0] as { predicate?: unknown } | undefined)?.predicate === 'function',
    );
    expect(predicateCall).toBeDefined();
  });

  it('renders nothing on receipt of sprint_close_failed — it only invalidates', () => {
    // The event is persisted to the board-event buffer and replayed on every
    // reconnect for the retention window. Anything that fired a toast here
    // would re-alarm the user about the same dead close for the rest of the day,
    // so the handler must be invalidation-only and let the refetched `terminal`
    // decide what is shown.
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    act(() => {
      MockWebSocket.instances[0].dispatch('message', {
        data: JSON.stringify({
          event_type: 'sprint_close_failed',
          payload: { id: 'sp-7', terminal: true },
        }),
      });
    });

    expect(toastMock.error).not.toHaveBeenCalled();
    expect(toastMock.success).not.toHaveBeenCalled();
    expect(toastMock.warm).not.toHaveBeenCalled();
  });

  // ADR-0113 — a sprint's velocity contribution changes on sprint state events
  // (close adds a data point, exclude_from_velocity drops one). A peer with the
  // velocity band or delivery forecast open must refetch, matching the local
  // mutation in useSprints — otherwise they hold a stale band until refresh.
  it('invalidates velocity and forecast on sprint_updated (exclude_from_velocity peer refresh)', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatchEvent('sprint_updated');
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['sprints', 'proj-1'] });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['project', 'proj-1', 'velocity'],
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['project', 'proj-1', 'forecast'],
    });
  });

  it.each([
    'cpm_complete',
    'task_created',
    'task_updated',
    'task_deleted',
    'dependency_created',
    'dependency_updated',
    'dependency_deleted',
    'dependency_accepted',
    'dependency_bulk_created',
    'tasks_restructured',
    'tasks_bulk_mutated',
  ])('re-reads the header forecasts on %s, which may move no date', (eventType) => {
    const keys = ['forecast', 'sprint-forecast'].map((read) => ['project', 'proj-1', read]);
    for (const key of keys) qc.setQueryData(key, {});
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatchEvent(eventType);
    flushDebounce();

    for (const key of keys) expect(qc.getQueryState(key)?.isInvalidated).toBe(true);
  });

  it.each([
    'sprint_created',
    'sprint_updated',
    'sprint_deleted',
    'sprint_activated',
    'sprint_cancelled',
    'sprint_closed',
  ])('re-reads the team forecast the header leads with on %s (#5134)', (eventType) => {
    const key = ['project', 'proj-1', 'sprint-forecast'];
    qc.setQueryData(key, {});
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatchEvent(eventType);

    expect(qc.getQueryState(key)?.isInvalidated).toBe(true);
  });

  it('invalidates tasks and sprints on milestone_rollup_updated', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatchEvent('milestone_rollup_updated');
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['sprints', 'proj-1'] });
    flushDebounce();
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tasks', 'proj-1'] });
  });

  // ADR-0106 §3.4 (#1007) — a sprint close reforecast pushes the new milestone
  // range to peers; the forecast read + promote-dialog preview must refresh.
  it('invalidates the project forecast, milestone list, and reforecast preview on milestone_forecast_updated', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatchEvent('milestone_forecast_updated');

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['project', 'proj-1', 'forecast'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['project-milestones', 'proj-1'] });
    // Today reads the band from the overview, and the story picker from the sprint.
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['project-overview', 'proj-1'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['sprints', 'proj-1'] });
    // The open promote dialog's live preview is keyed by sprint id, so it is
    // matched by a predicate that targets the 'reforecast-preview' query family.
    const predicateCall = invalidateSpy.mock.calls.find(
      ([arg]) => typeof (arg as { predicate?: unknown }).predicate === 'function',
    );
    expect(predicateCall).toBeDefined();
    const { predicate } = predicateCall![0] as unknown as {
      predicate: (q: { queryKey: readonly unknown[] }) => boolean;
    };
    expect(predicate({ queryKey: ['reforecast-preview', 'sp-1', null] })).toBe(true);
    expect(predicate({ queryKey: ['sprints', 'proj-1'] })).toBe(false);
  });

  // ADR-0102 — a peer accepting/rejecting a pending scope injection must also
  // refetch the affected sprint's burndown (a separate query key from the
  // sprint list), or a peer with the chart open keeps the pre-decision curve.

  it('invalidates the targeted burndown on sprint_scope_changed when the payload carries sprint_id', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    act(() => {
      MockWebSocket.instances[0].dispatch('message', {
        data: JSON.stringify({
          event_type: 'sprint_scope_changed',
          payload: { sprint_id: 's1', task_id: 't1' },
        }),
      });
    });

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['sprints', 'proj-1'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['sprint', 's1', 'burndown'] });
    flushDebounce();
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tasks', 'proj-1'] });
  });

  it("invalidates the sprint's scope-change list on sprint_scope_changed (ADR-1485 D1)", () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    act(() => {
      MockWebSocket.instances[0].dispatch('message', {
        data: JSON.stringify({
          event_type: 'sprint_scope_changed',
          payload: { sprint_id: 's1', task_id: 't1' },
        }),
      });
    });

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['sprint', 's1', 'scope-changes'] });
  });

  it('invalidates all burndown queries on sprint_scope_changed when sprint_id is absent', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    act(() => {
      MockWebSocket.instances[0].dispatch('message', {
        data: JSON.stringify({ event_type: 'sprint_scope_changed', payload: {} }),
      });
    });

    // No exact sprint id → fall back to the predicate form that matches any
    // ['sprint', <id>, 'burndown'] key.
    const predicateCall = invalidateSpy.mock.calls.find(
      ([arg]) => typeof (arg as { predicate?: unknown }).predicate === 'function',
    );
    expect(predicateCall).toBeDefined();
  });

  // ADR-0118 amend (#1130/#1131/#1132) — a peer reordering the demo list, setting
  // a presenter/note, or flagging a story for backlog must refetch the consolidated
  // Sprint Review read so co-viewers don't drift until a manual refresh.
  it.each([
    'demo_toggled',
    'demo_reordered',
    'demo_presenter_set',
    'review_note_set',
    'flagged_for_backlog',
  ])('invalidates the targeted outcome read on %s when the payload carries sprint_id', (evt) => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    act(() => {
      MockWebSocket.instances[0].dispatch('message', {
        data: JSON.stringify({ event_type: evt, payload: { sprint_id: 's1' } }),
      });
    });

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['sprint', 's1', 'outcome'] });
  });

  it('falls back to all outcome queries on a review-curation event with no sprint_id', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    act(() => {
      MockWebSocket.instances[0].dispatch('message', {
        data: JSON.stringify({ event_type: 'demo_reordered', payload: {} }),
      });
    });

    const predicateCall = invalidateSpy.mock.calls.find(
      ([arg]) => typeof (arg as { predicate?: unknown }).predicate === 'function',
    );
    expect(predicateCall).toBeDefined();
  });

  // --- Trailing-debounce coalescing (#773) ------------------------------

  it('coalesces a burst of task events into a single tasks invalidation', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    // Simulate a sync batch: one event per row.
    dispatchEvent('task_updated');
    dispatchEvent('task_updated');
    dispatchEvent('task_created');
    dispatchEvent('task_deleted');

    // Nothing fires until the burst goes quiet.
    const tasksCallsBefore = invalidateSpy.mock.calls.filter(
      ([arg]) => Array.isArray(arg?.queryKey) && arg.queryKey[0] === 'tasks',
    ).length;
    expect(tasksCallsBefore).toBe(0);

    flushDebounce();

    const tasksCallsAfter = invalidateSpy.mock.calls.filter(
      ([arg]) => Array.isArray(arg?.queryKey) && arg.queryKey[0] === 'tasks',
    ).length;
    // Four events → exactly one coalesced invalidation.
    expect(tasksCallsAfter).toBe(1);
  });

  // #2848 (F6): the window is armed by the FIRST event and never reset, so a
  // continuous burst flushes every window (a throttle), not once after it ends.
  it('throttles a long burst: flushes mid-burst, not once after it ends', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });
    const tasksCalls = () =>
      invalidateSpy.mock.calls.filter(
        ([arg]) => Array.isArray(arg?.queryKey) && arg.queryKey[0] === 'tasks',
      ).length;

    // 10 events over ~1 s, 100 ms apart (t = 0 .. 900 ms).
    for (let i = 0; i < 10; i += 1) {
      dispatchEvent('task_updated');
      act(() => {
        vi.advanceTimersByTime(100);
      });
      if (i === 3) expect(tasksCalls()).toBe(1); // first window closed at 300 ms, mid-burst
    }
    flushDebounce();
    // t = 300, 600, 900 windows plus the final trailing flush: more than one, never ten.
    expect(tasksCalls()).toBe(4);
  });

  it('still fires a trailing tasks invalidation for a single event', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatchEvent('task_updated');
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['tasks', 'proj-1'] });

    flushDebounce();
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tasks', 'proj-1'] });
  });

  it('coalesces dependency and task keys independently within one burst', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatchEvent('dependency_created');
    dispatchEvent('dependency_created');
    dispatchEvent('task_updated');
    flushDebounce();

    const depsCalls = invalidateSpy.mock.calls.filter(
      ([arg]) => Array.isArray(arg?.queryKey) && arg.queryKey[0] === 'dependencies',
    ).length;
    const tasksCalls = invalidateSpy.mock.calls.filter(
      ([arg]) => Array.isArray(arg?.queryKey) && arg.queryKey[0] === 'tasks',
    ).length;
    expect(depsCalls).toBe(1);
    expect(tasksCalls).toBe(1);
  });

  // --- ADR-0152 (#327): task_updated delta — self-echo + version dedup ---

  function dispatchTaskUpdated(payload: Record<string, unknown>) {
    act(() => {
      MockWebSocket.instances[0].dispatch('message', {
        data: JSON.stringify({ event_type: 'task_updated', payload }),
      });
    });
  }

  function tasksInvalidationCount(calls: unknown[][]): number {
    return calls.filter((call) => {
      const arg = call[0] as { queryKey?: unknown[] } | undefined;
      return Array.isArray(arg?.queryKey) && arg.queryKey[0] === 'tasks';
    }).length;
  }

  it('refetches the phases read when a task_updated frame changes a color (#5210)', () => {
    vi.useFakeTimers();
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });
    const phasesCalls = () =>
      invalidateSpy.mock.calls.filter(([arg]) => arg?.queryKey?.[0] === 'project-phases');

    dispatchTaskUpdated({ id: 't1', version: 1, changed_fields: ['name'] });
    act(() => void vi.runOnlyPendingTimers());
    expect(phasesCalls()).toHaveLength(0);

    dispatchTaskUpdated({ id: 't1', version: 2, changed_fields: ['color'] });
    act(() => void vi.runOnlyPendingTimers());
    expect(phasesCalls()).toEqual([[{ queryKey: ['project-phases', 'proj-1'] }]]);
    vi.useRealTimers();
  });

  it.each([
    ['no changed_fields', {}],
    ['empty changed_fields', { changed_fields: [] }],
  ])('refetches the phases read on a frame with %s, which may be a recolor', (_, frame) => {
    vi.useFakeTimers();
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatchTaskUpdated({ id: 't1', version: 1, ...frame });
    act(() => void vi.runOnlyPendingTimers());
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['project-phases', 'proj-1'] });
    vi.useRealTimers();
  });

  it('suppresses a self-echo task_updated (actor is the current user)', () => {
    qc.setQueryData(['current-user'], { id: 'me' });
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatchTaskUpdated({ id: 't1', actor_id: 'me', version: 5, changed_fields: ['status'] });
    flushDebounce();

    // The originating client already applied its optimistic update — no refetch.
    expect(tasksInvalidationCount(invalidateSpy.mock.calls)).toBe(0);
  });

  it('invalidates tasks on a remote-actor task_updated', () => {
    qc.setQueryData(['current-user'], { id: 'me' });
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatchTaskUpdated({
      id: 't1',
      actor_id: 'someone-else',
      version: 5,
      changed_fields: ['status'],
    });
    flushDebounce();

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tasks', 'proj-1'] });
  });

  it('ignores a duplicate/replayed task_updated at a version already observed', () => {
    qc.setQueryData(['current-user'], { id: 'me' });
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatchTaskUpdated({
      id: 't1',
      actor_id: 'someone-else',
      version: 7,
      changed_fields: ['status'],
    });
    flushDebounce();
    dispatchTaskUpdated({
      id: 't1',
      actor_id: 'someone-else',
      version: 7,
      changed_fields: ['status'],
    });
    flushDebounce();

    // First event invalidates; the replay at the same version is a no-op.
    expect(tasksInvalidationCount(invalidateSpy.mock.calls)).toBe(1);
  });

  // --- #2341: remote task_updated splices one row instead of refetching the list ---

  describe('task_updated single-row splice (#2341)', () => {
    const cached = (): Task[] =>
      [
        { id: 't1', name: 'Old', serverVersion: 1, wbs: '1' },
        { id: 't2', name: 'Other', serverVersion: 1, wbs: '2' },
      ] as unknown as Task[];

    beforeEach(() => {
      apiGetMock.mockReset();
      qc.setQueryData(['current-user'], { id: 'me' });
      qc.setQueryData(['tasks', 'proj-1'], cached());
    });

    async function settle() {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
    }

    it('reads the row back once and splices it, with no list refetch', async () => {
      apiGetMock.mockResolvedValue({
        data: { id: 't1', name: 'New', server_version: 3, is_summary: false },
      });
      const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
      renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

      dispatchTaskUpdated({ id: 't1', actor_id: 'x', version: 2, changed_fields: ['name'] });
      dispatchTaskUpdated({ id: 't1', actor_id: 'x', version: 3, changed_fields: ['name'] });
      await settle();

      expect(apiGetMock).toHaveBeenCalledTimes(1);
      expect(apiGetMock).toHaveBeenCalledWith('/tasks/t1/', expect.anything());
      const rows = qc.getQueryData<Task[]>(['tasks', 'proj-1'])!;
      expect(rows[0]).toMatchObject({ name: 'New', wbs: '1' });
      expect(rows[1].name).toBe('Other');
      expect(tasksInvalidationCount(invalidateSpy.mock.calls)).toBe(0);
    });

    it('reads a child status edit back together with its ancestor summary, no list refetch', async () => {
      qc.setQueryData(['tasks', 'proj-1'], [
        { id: 'sum', name: 'Sum', serverVersion: 1, wbs: '1', parentId: null },
        { id: 't1', name: 'Old', serverVersion: 1, wbs: '1.1', parentId: 'sum' },
      ] as unknown as Task[]);
      apiGetMock.mockImplementation((url: string) =>
        Promise.resolve({
          data: { id: url.split('/')[2], name: 'x', server_version: 3, is_summary: false },
        }),
      );
      const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
      renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

      dispatchTaskUpdated({ id: 't1', actor_id: 'x', version: 3, changed_fields: ['status'] });
      await settle();

      expect(apiGetMock.mock.calls.map((c) => String(c[0])).sort()).toEqual([
        '/tasks/sum/',
        '/tasks/t1/',
      ]);
      expect(tasksInvalidationCount(invalidateSpy.mock.calls)).toBe(0);
    });

    function dispatchDependency(eventType: string, id: string) {
      act(() => {
        MockWebSocket.instances[0].dispatch('message', {
          data: JSON.stringify({ event_type: eventType, payload: { id } }),
        });
      });
    }

    // #4950: rows whose derived fields another row's change moves.
    const graph = () => {
      qc.setQueryData(['tasks', 'proj-1'], [
        { id: 'sum', serverVersion: 1, wbs: '1', parentId: null, progress: 0 },
        { id: 't1', serverVersion: 1, wbs: '1.1', parentId: 'sum', progress: 0 },
        { id: 't2', serverVersion: 1, wbs: '2', parentId: null, isBlocked: true },
        { id: 't3', serverVersion: 1, wbs: '3', parentId: null, isBlocked: false },
      ] as unknown as Task[]);
      qc.setQueryData(['dependencies', 'proj-1'], [{ id: 'd1', sourceId: 't1', targetId: 't2' }]);
    };
    const readRows = (edge = { predecessor: 't1', successor: 't3' }) =>
      apiGetMock.mockImplementation((url: string) => {
        const [, resource, id] = url.split('/');
        if (resource === 'dependencies') return Promise.resolve({ data: edge });
        return Promise.resolve({
          data: { id, server_version: 3, percent_complete: 50, is_blocked: false },
        });
      });
    /** URLs read so far; a batched peer read names its ids. */
    const gets = () =>
      apiGetMock.mock.calls
        .map((c) => {
          const ids = (c[1] as { params?: { id__in?: string } } | undefined)?.params?.id__in;
          return ids ? `${String(c[0])}?id__in=${ids.split(',').sort().join(',')}` : String(c[0]);
        })
        .sort();
    type ReadConfig = { params?: { id__in?: string } };
    /** Answer both read shapes: one row by URL, or a `?id__in=` page of rows. */
    const answer = (url: string, config: ReadConfig | undefined, row: (id: string) => object) =>
      url === '/tasks/'
        ? { results: (config?.params?.id__in ?? '').split(',').map(row) }
        : row(url.split('/')[2]);

    it('updates the ancestor rollup in the cache after a child percent edit', async () => {
      graph();
      readRows();
      renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

      dispatchTaskUpdated({
        id: 't1',
        actor_id: 'x',
        version: 3,
        changed_fields: ['percent_complete'],
      });
      await settle();

      expect(gets()).toEqual(['/tasks/sum/', '/tasks/t1/']);
      expect(qc.getQueryData<Task[]>(['tasks', 'proj-1'])![0].progress).toBe(50);
    });

    it('completing an owned child updates ancestors and load peers, with no list refetch', async () => {
      qc.setQueryData(['tasks', 'proj-1'], [
        { id: 'sum', serverVersion: 1, wbs: '1', parentId: null, progress: 0, assignees: [] },
        { id: 't1', serverVersion: 1, wbs: '1.1', parentId: 'sum', status: 'IN_PROGRESS' },
        { id: 't9', serverVersion: 1, wbs: '2', parentId: null, assigneeIsOverallocated: true },
      ] as unknown as Task[]);
      apiGetMock.mockImplementation((url: string, config?: ReadConfig) =>
        Promise.resolve({
          data: answer(url, config, (id) => ({
            id,
            server_version: 3,
            status: id === 'sum' ? 'IN_PROGRESS' : 'COMPLETE',
            percent_complete: 100,
            assignee: id === 't1' ? 7 : null,
            assignee_is_overallocated: false,
          })),
        }),
      );
      const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
      renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

      // What the API announces for a PATCH of `status: COMPLETE`.
      dispatchTaskUpdated({
        id: 't1',
        actor_id: 'x',
        version: 3,
        changed_fields: ['actual_finish', 'percent_complete', 'remaining_points', 'status'],
      });
      await settle();

      expect(gets()).toEqual(['/tasks/?id__in=t9', '/tasks/sum/', '/tasks/t1/']);
      const rows = qc.getQueryData<Task[]>(['tasks', 'proj-1'])!;
      expect(rows.slice(0, 2).map((t) => t.progress)).toEqual([100, 100]);
      expect(rows[2].assigneeIsOverallocated).toBe(false);
      expect(tasksInvalidationCount(invalidateSpy.mock.calls)).toBe(0);
    });

    it.each([
      ['a cached milestone', 'sum', ['/tasks/sum/'], 0],
      ['a milestone outside the cache', 'elsewhere', [], 1],
    ])(
      'splices %s and its ancestors on milestone_rollup_updated',
      async (_label, milestoneId, expected, refetches) => {
        graph();
        readRows();
        const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
        renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

        dispatchFrame('milestone_rollup_updated', { milestone_id: milestoneId });
        await settle();

        expect(gets()).toEqual(expected);
        expect(tasksInvalidationCount(invalidateSpy.mock.calls)).toBe(refetches);
      },
    );

    it('also reads dependency successors on a status edit, with no list refetch', async () => {
      graph();
      readRows();
      const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
      renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

      dispatchTaskUpdated({ id: 't1', actor_id: 'x', version: 3, changed_fields: ['status'] });
      await settle();

      expect(gets()).toEqual(['/tasks/sum/', '/tasks/t1/', '/tasks/t2/']);
      expect(qc.getQueryData<Task[]>(['tasks', 'proj-1'])![2].isBlocked).toBe(false);
      expect(tasksInvalidationCount(invalidateSpy.mock.calls)).toBe(0);
    });

    it.each([
      ['closes it', 'IN_PROGRESS', 'COMPLETE', ['/tasks/?id__in=t2', '/tasks/t1/'], false],
      ['keeps it open', 'IN_PROGRESS', 'REVIEW', ['/tasks/t1/'], true],
    ])(
      'with another row overallocated, a status frame that %s reads what it can move',
      async (_label, from, to, expected, stillFlagged) => {
        qc.setQueryData(['tasks', 'proj-1'], [
          { id: 't1', serverVersion: 1, status: from },
          { id: 't2', serverVersion: 1, status: from, assigneeIsOverallocated: true },
        ] as unknown as Task[]);
        apiGetMock.mockImplementation((url: string, config?: ReadConfig) =>
          Promise.resolve({
            data: answer(url, config, (id) => ({
              id,
              server_version: id === 't1' ? 3 : 1,
              status: id === 't1' ? to : from,
              assignee_is_overallocated: false,
            })),
          }),
        );
        const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
        renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

        dispatchTaskUpdated({ id: 't1', actor_id: 'x', version: 3, changed_fields: ['status'] });
        await settle();

        expect(gets()).toEqual(expected);
        const peer = qc.getQueryData<Task[]>(['tasks', 'proj-1'])![1];
        expect(peer.assigneeIsOverallocated).toBe(stillFlagged);
        expect(tasksInvalidationCount(invalidateSpy.mock.calls)).toBe(0);
      },
    );

    it.each([
      ['an assignee', { assignee: 7 }, ['/tasks/?id__in=t2', '/tasks/t1/']],
      [
        'resource assignments',
        { assignments: [{ resource_id: 'r', units: '1.00' }] },
        ['/tasks/?id__in=t2', '/tasks/t1/'],
      ],
      ['nobody on it', { assignee: null, assignments: [] }, ['/tasks/t1/']],
    ])(
      'reopening a task with %s reads the owned rows only if it can flag them',
      async (_label, who, expected) => {
        qc.setQueryData(['tasks', 'proj-1'], [
          { id: 't1', serverVersion: 1, status: 'COMPLETE', assignees: [] },
          { id: 't2', serverVersion: 1, status: 'IN_PROGRESS', assignees: [], assigneeId: '7' },
        ] as unknown as Task[]);
        apiGetMock.mockImplementation((url: string, config?: ReadConfig) =>
          Promise.resolve({
            data: answer(url, config, (id) => ({
              id,
              server_version: 3,
              status: 'IN_PROGRESS',
              ...(id === 't1' ? who : {}),
            })),
          }),
        );
        const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
        renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

        // A progress edit that reopens the task: the transition is read off the fresh row.
        dispatchTaskUpdated({
          id: 't1',
          actor_id: 'x',
          version: 3,
          changed_fields: ['percent_complete'],
        });
        await settle();

        expect(gets()).toEqual(expected);
        expect(tasksInvalidationCount(invalidateSpy.mock.calls)).toBe(0);
      },
    );

    it('falls back once, with no GETs, for a burst of more than 20 dependency frames', async () => {
      graph();
      const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
      renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

      for (let i = 0; i < 21; i++) dispatchDependency('dependency_created', `new-${i}`);
      await settle();

      expect(apiGetMock).not.toHaveBeenCalled();
      expect(tasksInvalidationCount(invalidateSpy.mock.calls)).toBe(1);
    });

    it('refetches the list when a status edit has more successors than the burst cap', async () => {
      const many = Array.from({ length: 25 }, (_, i) => `s${i}`);
      qc.setQueryData(
        ['tasks', 'proj-1'],
        ['t1', ...many].map((id) => ({ id, serverVersion: 1 })) as unknown as Task[],
      );
      qc.setQueryData(
        ['dependencies', 'proj-1'],
        many.map((id) => ({ id: `d-${id}`, sourceId: 't1', targetId: id })),
      );
      const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
      renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

      dispatchTaskUpdated({ id: 't1', actor_id: 'x', version: 2, changed_fields: ['status'] });
      await settle();

      expect(apiGetMock).not.toHaveBeenCalled();
      expect(tasksInvalidationCount(invalidateSpy.mock.calls)).toBe(1);
    });

    it.each([
      ['dependency_created', 'd2', ['/dependencies/d2/', '/tasks/t3/']],
      ['dependency_updated', 'd1', ['/dependencies/d1/', '/tasks/t2/', '/tasks/t3/']],
      ['dependency_deleted', 'd1', ['/tasks/t2/']],
    ])('splices the successor row(s) on %s with no list refetch', async (event, id, expected) => {
      graph();
      readRows();
      const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
      renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

      dispatchDependency(event, id);
      await settle();

      expect(gets()).toEqual(expected);
      expect(tasksInvalidationCount(invalidateSpy.mock.calls)).toBe(0);
    });

    it.each([
      ['a deleted edge that is not cached', 'dependency_deleted', 'unknown'],
      ['an edge read that fails', 'dependency_created', 'd2'],
    ])('refetches the list for %s', async (_label, event, id) => {
      graph();
      apiGetMock.mockRejectedValue(new Error('404'));
      const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
      renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

      dispatchDependency(event, id);
      await settle();

      expect(tasksInvalidationCount(invalidateSpy.mock.calls)).toBe(1);
    });

    it.each([
      ['structural field', { changed_fields: ['parent'] }],
      ['sprint rollup input', { changed_fields: ['sprint'] }],
      ['load field beside a structural one', { changed_fields: ['assignee', 'parent'] }],
      ['missing changed_fields', {}],
      ['empty changed_fields', { changed_fields: [] }],
    ])('falls back to the list refetch for %s', async (_label, extra) => {
      const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
      renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

      dispatchTaskUpdated({ id: 't1', actor_id: 'x', version: 2, ...extra });
      await settle();

      expect(apiGetMock).not.toHaveBeenCalled();
      expect(tasksInvalidationCount(invalidateSpy.mock.calls)).toBe(1);
    });

    it('falls back once, with no GETs, for a burst of more than 20 tasks', async () => {
      const many = Array.from({ length: 25 }, (_, i) => ({
        id: `m${i}`,
        name: 'x',
        serverVersion: 1,
        wbs: `${i}`,
      })) as unknown as Task[];
      qc.setQueryData(['tasks', 'proj-1'], many);
      const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
      renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

      for (const t of many) {
        dispatchTaskUpdated({ id: t.id, actor_id: 'x', version: 2, changed_fields: ['name'] });
      }
      await settle();

      expect(apiGetMock).not.toHaveBeenCalled();
      expect(tasksInvalidationCount(invalidateSpy.mock.calls)).toBe(1);
    });

    it('splices a frame with no version', async () => {
      apiGetMock.mockResolvedValue({
        data: { id: 't1', name: 'NoVer', server_version: 2, is_summary: false },
      });
      renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

      dispatchTaskUpdated({ id: 't1', actor_id: 'x', changed_fields: ['name'] });
      await settle();

      expect(qc.getQueryData<Task[]>(['tasks', 'proj-1'])![0].name).toBe('NoVer');
    });

    it('discards a GET that resolves after unmount', async () => {
      let resolve!: (v: unknown) => void;
      apiGetMock.mockReturnValue(new Promise((r) => (resolve = r)));
      const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
      const { unmount } = renderHook(() => useProjectWebSocket('proj-1'), {
        wrapper: makeWrapper(qc),
      });
      dispatchTaskUpdated({ id: 't1', actor_id: 'x', version: 2, changed_fields: ['name'] });
      await settle();
      unmount();
      resolve({ data: { id: 't1', name: 'Late', server_version: 2, is_summary: false } });
      await settle();

      expect(qc.getQueryData<Task[]>(['tasks', 'proj-1'])![0].name).toBe('Old');
      expect(tasksInvalidationCount(invalidateSpy.mock.calls)).toBe(0);
    });

    it('falls back when the task is not in the cache', async () => {
      const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
      renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

      dispatchTaskUpdated({ id: 'nope', actor_id: 'x', version: 2, changed_fields: ['name'] });
      await settle();

      expect(apiGetMock).not.toHaveBeenCalled();
      expect(tasksInvalidationCount(invalidateSpy.mock.calls)).toBe(1);
    });

    it('falls back when the single GET fails', async () => {
      apiGetMock.mockRejectedValue(new Error('404'));
      const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
      renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

      dispatchTaskUpdated({ id: 't1', actor_id: 'x', version: 2, changed_fields: ['name'] });
      await settle();

      expect(tasksInvalidationCount(invalidateSpy.mock.calls)).toBe(1);
    });

    it('drops a read older than the cached version', async () => {
      qc.setQueryData(
        ['tasks', 'proj-1'],
        [{ id: 't1', name: 'Newer', serverVersion: 9, wbs: '1' }],
      );
      apiGetMock.mockResolvedValue({
        data: { id: 't1', name: 'Stale', server_version: 4, is_summary: false },
      });
      const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
      renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

      dispatchTaskUpdated({ id: 't1', actor_id: 'x', version: 4, changed_fields: ['name'] });
      await settle();

      expect(qc.getQueryData<Task[]>(['tasks', 'proj-1'])![0].name).toBe('Newer');
      expect(tasksInvalidationCount(invalidateSpy.mock.calls)).toBe(0);
    });

    // #4950: owner, blocker and bulk-dependency edits move OTHER rows.
    function dispatchFrame(eventType: string, payload: Record<string, unknown>) {
      act(() => {
        MockWebSocket.instances[0].dispatch('message', {
          data: JSON.stringify({ event_type: eventType, payload }),
        });
      });
    }
    const loadRow = (id: string, over: Partial<Task> = {}) => ({
      id,
      serverVersion: 1,
      wbs: id,
      parentId: null,
      status: 'IN_PROGRESS',
      assignees: [],
      assigneeId: null,
      assigneeIsOverallocated: false,
      ...over,
    });
    /** t1 is edited; `old` is the previous assignee's row, `new` the next one's. */
    const loaded = () =>
      qc.setQueryData(['tasks', 'proj-1'], [
        loadRow('t1', { assigneeId: '1' }),
        loadRow('old', { assigneeId: '1', assigneeIsOverallocated: true }),
        loadRow('new', { assignees: [{ resourceId: 'r2', name: 'B', units: 1 }] }),
        loadRow('idle'),
      ] as unknown as Task[]);
    const serve = (flags: Record<string, boolean>, assignee: number | null) =>
      apiGetMock.mockImplementation((url: string, config?: ReadConfig) =>
        Promise.resolve({
          data: answer(url, config, (id) => ({
            id,
            server_version: 3,
            status: 'IN_PROGRESS',
            assignee: id === 't1' ? assignee : id === 'old' ? 1 : null,
            assignments: id === 'new' ? [{ resource_id: 'r2', units: '1.00' }] : [],
            assignee_is_overallocated: flags[id] ?? false,
          })),
        }),
      );
    const flag = (id: string) =>
      qc.getQueryData<Task[]>(['tasks', 'proj-1'])!.find((t) => t.id === id)!
        .assigneeIsOverallocated;

    it.each([
      ['a reassignment', ['assignee'], 2, { new: true }],
      ['an unassignment', ['assignee'], null, {}],
      ['an owners write', ['owners'], 1, { new: true }],
    ])(
      "reads both the old and new owner's rows back on %s, with no list refetch",
      async (_label, fields, assignee, flags: Record<string, boolean>) => {
        loaded();
        serve(flags, assignee);
        const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
        renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

        dispatchTaskUpdated({ id: 't1', actor_id: 'x', version: 3, changed_fields: fields });
        await settle();

        expect(gets()).toEqual(['/tasks/?id__in=new,old', '/tasks/t1/']);
        expect(flag('old')).toBe(false);
        expect(flag('new')).toBe(flags.new ?? false);
        expect(tasksInvalidationCount(invalidateSpy.mock.calls)).toBe(0);
      },
    );

    it.each([
      ['assignment_created', ['/tasks/?id__in=new,old', '/tasks/t1/'], true],
      ['assignment_updated', ['/tasks/?id__in=new,old', '/tasks/t1/'], true],
      // Load only falls on a removal: only the flagged row can change.
      ['assignment_deleted', ['/tasks/?id__in=old', '/tasks/t1/'], false],
    ])('splices the affected rows on %s', async (event, expected, newFlag) => {
      loaded();
      serve({ new: true }, 1);
      const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
      renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

      dispatchFrame(event, { id: 'a1', task_id: 't1' });
      await settle();

      expect(gets()).toEqual(expected);
      expect(flag('old')).toBe(false);
      expect(flag('new')).toBe(newFlag);
      expect(tasksInvalidationCount(invalidateSpy.mock.calls)).toBe(0);
    });

    /** Every GET stays pending until the test resolves it. */
    const hold = () => {
      const held: { id: string; resolve: (flagged: boolean) => Promise<void> }[] = [];
      apiGetMock.mockImplementation((url: string, config?: ReadConfig) => {
        const id = config?.params?.id__in?.split(',').sort().join(',') ?? url.split('/')[2];
        return new Promise((done) => {
          held.push({
            id,
            resolve: async (flagged) => {
              await act(async () => {
                done({
                  data: answer(url, config, (rowId) => ({
                    id: rowId,
                    server_version: 3,
                    status: 'IN_PROGRESS',
                    assignee: 1,
                    assignments: [],
                    assignee_is_overallocated: flagged,
                  })),
                });
                await Promise.resolve();
              });
            },
          });
        });
      });
      return held;
    };

    it('re-reads rows still in flight when load falls, so an earlier read cannot win', async () => {
      loaded();
      const held = hold();
      renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

      dispatchFrame('assignment_created', { id: 'a1', task_id: 't1' });
      await settle();
      // The edited row is read first, then its load peers in one batch.
      expect(held.map((h) => h.id)).toEqual(['t1']);
      await held[0].resolve(true);
      await settle();
      expect(held.map((h) => h.id)).toEqual(['t1', 'new,old']);

      // `new` is not flagged in the cache yet, only its pending read will say so.
      dispatchFrame('assignment_deleted', { id: 'a1', task_id: 't1' });
      await settle();
      // No second read starts beside the first, so the two cannot resolve out of order.
      expect(held).toHaveLength(2);

      await held[1].resolve(true);
      expect(flag('new')).toBe(true);
      await settle();
      await held[2].resolve(false);
      await settle();
      expect(held.map((h) => h.id)).toEqual(['t1', 'new,old', 't1', 'new,old']);
      await held[3].resolve(false);

      expect([flag('t1'), flag('old'), flag('new')]).toEqual([false, false, false]);
    });

    it('re-reads rows instead of splicing them over a list load that landed meanwhile', async () => {
      loaded();
      const held = hold();
      renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });
      const listLoad = () =>
        act(async () => {
          await qc.fetchQuery({
            queryKey: ['tasks', 'proj-1'],
            queryFn: () => [loadRow('t1'), loadRow('old')] as unknown as Task[],
            staleTime: 0,
          });
        });

      dispatchFrame('assignment_deleted', { id: 'a1', task_id: 't1' });
      await settle();
      await listLoad(); // lands while the edited row is being read
      await held[0].resolve(true);
      await settle();
      await listLoad(); // lands while the peer batch is being read
      await held[1].resolve(true);
      expect([flag('t1'), flag('old')]).toEqual([false, false]);
      await settle();
      await held[2].resolve(false);
      await settle();
      expect(held.map((h) => h.id)).toEqual(['t1', 'old', 't1', 'old']);
    });

    it('reads many load peers in batches, with no list refetch', async () => {
      qc.setQueryData(
        ['tasks', 'proj-1'],
        ['t1', ...Array.from({ length: 250 }, (_, i) => `p${i}`)].map((id) =>
          loadRow(id, { assigneeId: '1' }),
        ) as unknown as Task[],
      );
      serve({ p0: true, p249: true }, 1);
      const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
      renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

      dispatchTaskUpdated({ id: 't1', actor_id: 'x', version: 3, changed_fields: ['owners'] });
      await settle();

      const batches = apiGetMock.mock.calls.filter(([url]) => url === '/tasks/');
      expect(
        batches.map(
          (c) => (c[1] as { params: { id__in: string } }).params.id__in.split(',').length,
        ),
      ).toEqual([100, 100, 50]);
      expect([flag('p0'), flag('p1'), flag('p249')]).toEqual([true, false, true]);
      expect(tasksInvalidationCount(invalidateSpy.mock.calls)).toBe(0);
    });

    it('refetches the list when a peer row is no longer listed', async () => {
      loaded();
      apiGetMock.mockImplementation((url: string) =>
        Promise.resolve({
          data:
            url === '/tasks/'
              ? { results: [] }
              : { id: 't1', server_version: 3, status: 'IN_PROGRESS', assignee: 1 },
        }),
      );
      const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
      renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

      dispatchTaskUpdated({ id: 't1', actor_id: 'x', version: 3, changed_fields: ['owners'] });
      await settle();

      expect(tasksInvalidationCount(invalidateSpy.mock.calls)).toBe(1);
    });

    it.each([
      ['the edited row is not cached', 'nope', 0],
      ['the load peers outnumber what batched reads are worth', 't1', TASK_SPLICE_MAX_PEERS + 1],
    ])('refetches the list when %s', async (_label, taskId, extra) => {
      qc.setQueryData(
        ['tasks', 'proj-1'],
        ['t1', ...Array.from({ length: extra }, (_, i) => `p${i}`)].map((id) =>
          loadRow(id, { assigneeId: '1' }),
        ) as unknown as Task[],
      );
      const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
      renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

      dispatchFrame('assignment_created', { id: 'a1', task_id: taskId });
      await settle();

      expect(apiGetMock).not.toHaveBeenCalled();
      expect(tasksInvalidationCount(invalidateSpy.mock.calls)).toBe(1);
    });

    it('refetches the list for an owner edit while a list load is in flight', async () => {
      loaded();
      const fetching = vi.spyOn(qc, 'isFetching').mockReturnValue(1);
      const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
      renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

      dispatchTaskUpdated({ id: 't1', actor_id: 'x', version: 3, changed_fields: ['owners'] });
      // The follow-up read is held until the running load settles (#4655).
      await settle();
      expect(tasksInvalidationCount(invalidateSpy.mock.calls)).toBe(0);
      fetching.mockReturnValue(0);
      await settle();

      expect(apiGetMock).not.toHaveBeenCalled();
      expect(tasksInvalidationCount(invalidateSpy.mock.calls)).toBe(1);
    });

    it.each([
      ['set', 'Waiting on parts'],
      ['cleared', ''],
    ])('splices one row when a blocker is %s, with no list refetch', async (_label, reason) => {
      loaded();
      apiGetMock.mockResolvedValue({
        data: { id: 't1', server_version: 3, status: 'IN_PROGRESS', blocked_reason: reason },
      });
      const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
      renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

      dispatchTaskUpdated({
        id: 't1',
        actor_id: 'x',
        version: 3,
        changed_fields: [
          'blocked_by',
          'blocked_reason',
          'blocked_since',
          'blocker_type',
          'blocking_task',
        ],
      });
      await settle();

      expect(gets()).toEqual(['/tasks/t1/']);
      expect(qc.getQueryData<Task[]>(['tasks', 'proj-1'])![0].blockedReason).toBe(reason);
      expect(tasksInvalidationCount(invalidateSpy.mock.calls)).toBe(0);
    });

    it.each(['dependency_bulk_created', 'dependencies_bulk_created'])(
      'splices the successor rows on %s within the burst cap',
      async (event) => {
        graph();
        apiGetMock.mockImplementation((url: string) => {
          const [, resource, id] = url.split('/');
          if (resource === 'dependencies') {
            return Promise.resolve({
              data: { predecessor: 't1', successor: id === 'n1' ? 't2' : 't3' },
            });
          }
          return Promise.resolve({ data: { id, server_version: 3, is_blocked: true } });
        });
        const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
        renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

        dispatchFrame(event, { dependency_ids: ['n1', 'n2'] });
        await settle();

        expect(gets()).toEqual([
          '/dependencies/n1/',
          '/dependencies/n2/',
          '/tasks/t2/',
          '/tasks/t3/',
        ]);
        expect(qc.getQueryData<Task[]>(['tasks', 'proj-1'])![3].isBlocked).toBe(true);
        expect(tasksInvalidationCount(invalidateSpy.mock.calls)).toBe(0);
      },
    );

    it('refetches the list for a dependency batch over the burst cap', async () => {
      graph();
      const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
      renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

      dispatchFrame('dependency_bulk_created', {
        dependency_ids: Array.from({ length: 21 }, (_, i) => `n${i}`),
      });
      await settle();

      expect(apiGetMock).not.toHaveBeenCalled();
      expect(tasksInvalidationCount(invalidateSpy.mock.calls)).toBe(1);
    });
  });

  // --- Drawer Activity feed freshness (#1867) ----------------------------

  function taskHistoryCalls(calls: unknown[][]): unknown[][] {
    return calls.filter((call) => {
      const arg = call[0] as { queryKey?: unknown[] } | undefined;
      return Array.isArray(arg?.queryKey) && arg.queryKey[0] === 'task-history';
    });
  }

  it('invalidates the per-task history key on a remote task_updated (#1867)', () => {
    qc.setQueryData(['current-user'], { id: 'me' });
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatchTaskUpdated({ id: 't1', actor_id: 'someone-else', version: 5 });

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['task-history', 'proj-1', 't1'] });
  });

  it('skips the task-history invalidation for a duplicate/replayed task_updated', () => {
    qc.setQueryData(['current-user'], { id: 'me' });
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatchTaskUpdated({ id: 't1', actor_id: 'someone-else', version: 7 });
    dispatchTaskUpdated({ id: 't1', actor_id: 'someone-else', version: 7 });

    expect(taskHistoryCalls(invalidateSpy.mock.calls)).toHaveLength(1);
  });

  it('invalidates the per-task history key on task_created and task_deleted (#1867)', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    // dispatchEvent sends payload { id: 'dep-1' } — the broadcast's task id.
    dispatchEvent('task_created');
    dispatchEvent('task_deleted');

    const calls = taskHistoryCalls(invalidateSpy.mock.calls);
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect((call[0] as { queryKey: unknown[] }).queryKey).toEqual([
        'task-history',
        'proj-1',
        'dep-1',
      ]);
    }
  });
});

describe('useProjectWebSocket — auth close-code handling (#352)', () => {
  const originalWebSocket = globalThis.WebSocket;
  let qc: QueryClient;

  beforeEach(() => {
    MockWebSocket.instances = [];
    // @ts-expect-error — overriding WebSocket for the test environment
    globalThis.WebSocket = MockWebSocket;
    act(() => {
      useAuthStore.setState({
        accessToken: 'tok-abc',
        isAuthenticated: true,
        sessionExpired: false,
      });
    });
    qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
  });

  afterEach(() => {
    globalThis.WebSocket = originalWebSocket;
    act(() => {
      useAuthStore.setState({
        accessToken: null,
        isAuthenticated: false,
        sessionExpired: false,
      });
    });
  });

  it('marks the session expired and dispatches the auth event on a SECOND consecutive 4001', () => {
    const eventSpy = vi.fn();
    window.addEventListener('auth:sessionExpired', eventSpy);
    try {
      renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });
      // First 4001: the ticket may simply have aged out (30 s TTL, single-use), so
      // the hook re-mints and re-dials instead of declaring the session dead (#4375).
      act(() => {
        MockWebSocket.instances[0].dispatch('close', { code: 4001 });
      });
      expect(useAuthStore.getState().sessionExpired).toBe(false);
      expect(eventSpy).not.toHaveBeenCalled();
      expect(MockWebSocket.instances).toHaveLength(2);
      // Second in a row: a real auth failure.
      act(() => {
        MockWebSocket.instances[1].dispatch('close', { code: 4001 });
      });
      expect(useAuthStore.getState().sessionExpired).toBe(true);
      expect(eventSpy).toHaveBeenCalled();
      expect(MockWebSocket.instances).toHaveLength(2);
    } finally {
      window.removeEventListener('auth:sessionExpired', eventSpy);
    }
  });

  it('an accept-then-4001 that never delivered a frame does not reset the re-mint allowance', () => {
    // A refusal is accept-then-close, so `open` fires before the 4001. If `open`
    // reset the allowance, two refusals would re-mint forever with no backoff.
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });
    act(() => {
      MockWebSocket.instances[0].dispatch('open', {});
      MockWebSocket.instances[0].dispatch('close', { code: 4001 });
    });
    act(() => {
      MockWebSocket.instances[1].dispatch('open', {});
      MockWebSocket.instances[1].dispatch('close', { code: 4001 });
    });
    expect(useAuthStore.getState().sessionExpired).toBe(true);
    expect(MockWebSocket.instances).toHaveLength(2);
  });

  it('a socket that delivered a frame earns a fresh re-mint on a later 4001', () => {
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });
    act(() => {
      MockWebSocket.instances[0].dispatch('close', { code: 4001 });
    });
    act(() => {
      MockWebSocket.instances[1].dispatch('open', {});
      MockWebSocket.instances[1].dispatch('message', {
        data: JSON.stringify({ event_type: 'presence_join', payload: {} }),
      });
      MockWebSocket.instances[1].dispatch('close', { code: 4001 });
    });
    expect(useAuthStore.getState().sessionExpired).toBe(false);
    expect(MockWebSocket.instances).toHaveLength(3);
  });

  it('does not mark the session expired on a normal close (network drop)', () => {
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });
    act(() => {
      MockWebSocket.instances[0].dispatch('close', { code: 1006 });
    });
    expect(useAuthStore.getState().sessionExpired).toBe(false);
  });
});

describe('useProjectWebSocket — role refusal (#4375)', () => {
  const originalWebSocket = globalThis.WebSocket;
  let qc: QueryClient;

  beforeEach(() => {
    vi.useFakeTimers();
    MockWebSocket.instances = [];
    // @ts-expect-error — overriding WebSocket for the test environment
    globalThis.WebSocket = MockWebSocket;
    act(() => {
      useAuthStore.setState({ accessToken: 'tok', isAuthenticated: true, sessionExpired: false });
      useWsConnectionStore.setState({ state: 'connecting', reconnectAttempts: 0 });
    });
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.WebSocket = originalWebSocket;
    act(() => {
      useAuthStore.setState({ accessToken: null, isAuthenticated: false, sessionExpired: false });
    });
  });

  it('a 4003 close is terminal: state refused, no reconnect scheduled, verdict re-read', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });
    act(() => {
      MockWebSocket.instances[0].dispatch('open', {});
      MockWebSocket.instances[0].dispatch('close', { code: 4003 });
    });
    expect(useWsConnectionStore.getState().state).toBe('refused');
    // Well past the 30 s backoff cap: nothing re-dials.
    act(() => {
      vi.advanceTimersByTime(120_000);
    });
    expect(MockWebSocket.instances).toHaveLength(1);
    expect(useWsConnectionStore.getState().state).toBe('refused');
    expect(useAuthStore.getState().sessionExpired).toBe(false);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['project', 'proj-1'] });
  });

  it('negative control: a 1006 close (what a pre-accept refusal looks like) still retries', () => {
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });
    act(() => {
      MockWebSocket.instances[0].dispatch('close', { code: 1006 });
    });
    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(MockWebSocket.instances).toHaveLength(2);
    expect(useWsConnectionStore.getState().state).toBe('reconnecting');
  });

  it('liveUpdates: false never dials and reports refused', () => {
    const { unmount } = renderHook(() => useProjectWebSocket('proj-1', { liveUpdates: false }), {
      wrapper: makeWrapper(qc),
    });
    expect(MockWebSocket.instances).toHaveLength(0);
    expect(useWsConnectionStore.getState().state).toBe('refused');
    act(() => {
      vi.advanceTimersByTime(120_000);
    });
    expect(MockWebSocket.instances).toHaveLength(0);
    // Leaving the project resets to idle, like controller.stop().
    unmount();
    expect(useWsConnectionStore.getState().state).toBe('connecting');
  });

  it('liveUpdates: undefined (verdict unknown) dials — the server enforces', () => {
    renderHook(() => useProjectWebSocket('proj-1', { liveUpdates: undefined }), {
      wrapper: makeWrapper(qc),
    });
    expect(MockWebSocket.instances).toHaveLength(1);
  });

  it('flipping liveUpdates to false (evicted member re-read) closes the live socket', () => {
    const { rerender } = renderHook(
      ({ live }: { live: boolean }) => useProjectWebSocket('proj-1', { liveUpdates: live }),
      { wrapper: makeWrapper(qc), initialProps: { live: true } },
    );
    expect(MockWebSocket.instances).toHaveLength(1);
    rerender({ live: false });
    expect(MockWebSocket.instances[0].close).toHaveBeenCalled();
    expect(useWsConnectionStore.getState().state).toBe('refused');
    expect(MockWebSocket.instances).toHaveLength(1);
  });
});

describe('useProjectWebSocket — task_dates_updated splice (ADR-0091)', () => {
  const originalWebSocket = globalThis.WebSocket;
  let qc: QueryClient;

  // Minimal cached Task[] shape — only the fields the splice touches matter here.
  function seedTasks() {
    const tasks = [
      {
        id: 't1',
        name: 'Alpha',
        start: '2026-10-05',
        finish: '2026-10-15',
        duration: 10,
        isCritical: false,
        totalFloat: 5,
        plannedStart: null,
        isSummary: false,
        progress: 0,
        status: 'NOT_STARTED',
      },
      {
        id: 't2',
        name: 'Beta',
        start: '2026-10-16',
        finish: '2026-10-20',
        duration: 4,
        isCritical: false,
        totalFloat: 2,
        plannedStart: null,
        isSummary: false,
        progress: 0,
        status: 'NOT_STARTED',
      },
    ] as unknown as Task[];
    qc.setQueryData(['tasks', 'proj-1'], tasks);
  }

  function dispatch(payload: Record<string, unknown>) {
    act(() => {
      MockWebSocket.instances[0].dispatch('message', {
        data: JSON.stringify({ event_type: 'task_dates_updated', payload }),
      });
    });
  }

  beforeEach(() => {
    vi.useFakeTimers();
    MockWebSocket.instances = [];
    // @ts-expect-error — overriding WebSocket for the test environment
    globalThis.WebSocket = MockWebSocket;
    act(() => {
      useAuthStore.setState({ accessToken: 'tok', isAuthenticated: true });
    });
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.WebSocket = originalWebSocket;
    act(() => {
      useAuthStore.setState({ accessToken: null, isAuthenticated: false });
    });
  });

  it('splices per-task deltas into the tasks cache without invalidating', () => {
    seedTasks();
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch({
      count: 1,
      tasks: [
        {
          id: 't1',
          early_start: '2026-11-02',
          early_finish: '2026-11-12',
          late_start: '2026-11-05',
          late_finish: '2026-11-15',
          total_float: 0,
          free_float: 0,
          is_critical: true,
          planned_start: null,
          duration: 10,
        },
      ],
    });

    const cached = qc.getQueryData(['tasks', 'proj-1']) as Array<Record<string, unknown>>;
    const t1 = cached.find((t) => t.id === 't1')!;
    expect(t1.start).toBe('2026-11-02');
    expect(t1.finish).toBe('2026-11-12');
    expect(t1.isCritical).toBe(true);
    expect(t1.totalFloat).toBe(0);
    // Untouched task is left intact (same reference identity is not required, value is).
    const t2 = cached.find((t) => t.id === 't2')!;
    expect(t2.start).toBe('2026-10-16');
    // No re-fetch of the tasks query — the whole point of the delta event.
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['tasks', 'proj-1'] });
  });

  // #3041 — the wiring seam. `reconcileState`'s reducer is covered exhaustively in
  // `reconcile/reconcileCascade.test.ts`; what only this layer can prove is that
  // the delta handler actually HANDS it the old value. Without `previous` the
  // reducer cannot tell a cascade from a routine snapshot observation and marks
  // nothing, which is precisely the bug #3041 reports — so a silent regression
  // here would restore it with every reducer test still green.
  it('feeds the pre-splice value to reconciliation, so an untouched row can be marked', () => {
    seedTasks();
    useReconcileStore.setState({ projectId: 'proj-1', entries: {} });
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    // Nobody previewed t1. Before #3041 this produced no entry at all.
    dispatch({
      count: 1,
      tasks: [
        {
          id: 't1',
          early_start: '2026-11-02',
          early_finish: '2026-11-12',
          late_start: '2026-11-05',
          late_finish: '2026-11-15',
          total_float: 0,
          free_float: 0,
          is_critical: true,
          planned_start: null,
          duration: 10,
        },
      ],
    });

    const entries = useReconcileStore.getState().entries;
    expect(entries['t1:start']).toMatchObject({
      status: 'cascade',
      expected: '2026-10-05', // the value the planner was looking at
      actual: '2026-11-02',
    });
    expect(entries['t1:finish']).toMatchObject({
      status: 'cascade',
      expected: '2026-10-15',
      actual: '2026-11-12',
    });
    // t2 was not in the delta, so nothing was observed for it and nothing marked.
    expect(entries['t2:start']).toBeUndefined();
  });

  // #2598 — a critical-path edit's split delta: the bar row ships in full
  // (`tasks`), the rows whose only change is re-anchored late dates / float ship
  // compact (`float_tasks`). Both must land without a re-fetch, and the bar row
  // must still reach reconciliation with its previous value (#3158).
  it('splices a split delta: full bar rows plus compact float-only rows', () => {
    seedTasks();
    useReconcileStore.setState({ projectId: 'proj-1', entries: {} });
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch({
      count: 2,
      tasks: [
        {
          id: 't1',
          early_start: '2026-10-05',
          early_finish: '2026-10-19',
          late_start: '2026-10-05',
          late_finish: '2026-10-19',
          total_float: 0,
          free_float: 0,
          is_critical: true,
          planned_start: null,
          duration: 12,
        },
      ],
      float_tasks: [['t2', '2026-10-20', '2026-10-24', 4, 3]],
    });
    act(() => {
      vi.advanceTimersByTime(400);
    });

    const cached = qc.getQueryData(['tasks', 'proj-1']) as Array<Record<string, unknown>>;
    const t1 = cached.find((t) => t.id === 't1')!;
    expect(t1.finish).toBe('2026-10-19');
    const t2 = cached.find((t) => t.id === 't2')!;
    expect(t2.totalFloat).toBe(4);
    expect(t2.freeFloat).toBe(3);
    expect(t2.lateFinish).toBe('2026-10-24');
    // The float-only row's bar is untouched.
    expect(t2.start).toBe('2026-10-16');
    expect(t2.finish).toBe('2026-10-20');

    const entries = useReconcileStore.getState().entries;
    expect(entries['t1:finish']).toMatchObject({ status: 'cascade', actual: '2026-10-19' });
    // A float-only row moved no bar, so it opens no reconcile entry.
    expect(entries['t2:start']).toBeUndefined();
    expect(entries['t2:finish']).toBeUndefined();
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['tasks', 'proj-1'] });
  });

  it('splices the bar rows and re-fetches for float when float_truncated is set', () => {
    seedTasks();
    useReconcileStore.setState({ projectId: 'proj-1', entries: {} });
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch({
      count: 9000,
      tasks: [
        {
          id: 't1',
          early_start: '2026-10-05',
          early_finish: '2026-10-19',
          late_start: '2026-10-05',
          late_finish: '2026-10-19',
          total_float: 0,
          free_float: 0,
          is_critical: true,
          planned_start: null,
          duration: 12,
        },
      ],
      float_truncated: true,
    });
    act(() => {
      vi.advanceTimersByTime(400);
    });

    const cached = qc.getQueryData(['tasks', 'proj-1']) as Array<Record<string, unknown>>;
    expect(cached.find((t) => t.id === 't1')!.finish).toBe('2026-10-19');
    // The bar row still explains itself — unlike the fully truncated branch.
    expect(useReconcileStore.getState().entries['t1:finish']).toMatchObject({
      status: 'cascade',
    });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tasks', 'proj-1'] });
  });

  it('ignores malformed float_tasks rows instead of throwing', () => {
    seedTasks();
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch({ count: 1, tasks: [], float_tasks: [null, [42, 'x'], 'junk'] });

    const cached = qc.getQueryData(['tasks', 'proj-1']) as Array<Record<string, unknown>>;
    expect(cached.find((t) => t.id === 't2')!.totalFloat).toBe(2);
  });

  // #4203: the delta carries no working-time baseline variance, so a splice that
  // moves a baselined row's finish drops it and the chip falls back to shown-day
  // subtraction. With the socket live nothing else re-fetches — the handler must.
  it('re-fetches tasks when a splice leaves a baselined row without its server variance', () => {
    seedTasks();
    const rows = qc.getQueryData<Task[]>(['tasks', 'proj-1'])!;
    qc.setQueryData(
      ['tasks', 'proj-1'],
      rows.map((t) =>
        t.id === 't1' ? { ...t, baselineFinish: '2026-10-15', baselineFinishVarianceDays: 0 } : t,
      ),
    );
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch({
      count: 1,
      tasks: [
        {
          id: 't1',
          early_start: '2026-10-12',
          early_finish: '2026-10-22',
          late_start: '2026-10-12',
          late_finish: '2026-10-22',
          total_float: 0,
          free_float: 0,
          is_critical: true,
          planned_start: null,
          duration: 10,
        },
      ],
    });
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tasks', 'proj-1'] });
  });

  it('does not re-fetch when the spliced baselined row keeps its server variance', () => {
    seedTasks();
    const rows = qc.getQueryData<Task[]>(['tasks', 'proj-1'])!;
    qc.setQueryData(
      ['tasks', 'proj-1'],
      rows.map((t) =>
        t.id === 't1' ? { ...t, baselineFinish: '2026-10-15', baselineFinishVarianceDays: 0 } : t,
      ),
    );
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    // Only float moved; the finish (and so the variance) is unchanged.
    dispatch({
      count: 1,
      tasks: [
        {
          id: 't1',
          early_start: '2026-10-05',
          early_finish: '2026-10-15',
          late_start: '2026-10-07',
          late_finish: '2026-10-17',
          total_float: 2,
          free_float: 2,
          is_critical: false,
          planned_start: null,
          duration: 10,
        },
      ],
    });
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['tasks', 'proj-1'] });
  });

  it('invalidates the tasks query on a truncated payload', () => {
    seedTasks();
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch({ count: 1287, truncated: true });
    act(() => {
      vi.advanceTimersByTime(400); // flush the trailing-debounce window
    });

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tasks', 'proj-1'] });
  });

  // #3158: the re-fetch a truncated frame triggers carries no `previous`, so it
  // opens no cascade entries. Without a record of the run the reforecast panel
  // stays silent for exactly the largest cascades.
  it('records a truncated run for the reforecast panel without inventing per-task entries', () => {
    seedTasks();
    useReconcileStore.setState({ projectId: 'proj-1', entries: {}, unitemizedRun: null });
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch({ count: 1287, truncated: true });

    const s = useReconcileStore.getState();
    expect(s.unitemizedRun?.count).toBe(1287);
    // Count only — no task is named and no row is marked from it.
    expect(s.entries).toEqual({});
  });

  it('records a replayed truncated frame as a reloaded run, not a count', () => {
    seedTasks();
    useReconcileStore.setState({ projectId: 'proj-1', entries: {}, unitemizedRun: null });
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    act(() => {
      MockWebSocket.instances[0].dispatch('message', {
        data: JSON.stringify({
          event_type: 'task_dates_updated',
          payload: { count: 3, truncated: true },
          replayed: true,
        }),
      });
    });

    expect(useReconcileStore.getState().unitemizedRun).toMatchObject({
      count: null,
      source: 'reloaded',
    });
  });

  it('records a truncated run with no count when the frame carries none', () => {
    seedTasks();
    useReconcileStore.setState({ projectId: 'proj-1', entries: {}, unitemizedRun: null });
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch({ count: 'lots', truncated: true });

    expect(useReconcileStore.getState().unitemizedRun).toMatchObject({ count: null });
  });

  it('does not record an unitemized run for an ordinary delta', () => {
    seedTasks();
    useReconcileStore.setState({ projectId: 'proj-1', entries: {}, unitemizedRun: null });
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch({ count: 0, tasks: [] });

    expect(useReconcileStore.getState().unitemizedRun).toBeNull();
  });

  // #2573: the server used to build the delta from the whole CPM write-back set,
  // so a 1,000-task project always shipped `truncated` and every client re-fetched
  // ~5 pages per single-field edit. With the server sending only the moved subset,
  // the payload a big project produces is small — assert the hook actually splices
  // a bounded delta into a large cache and refetches nothing.
  it('splices a bounded delta into a large task cache without any re-fetch', () => {
    const cachedTasks = Array.from({ length: 1000 }, (_, i) => ({
      id: `t${i}`,
      name: `Task ${i}`,
      start: '2026-10-05',
      finish: '2026-10-15',
      duration: 10,
      isCritical: false,
      totalFloat: 5,
      plannedStart: null,
      isSummary: false,
      progress: 0,
      status: 'NOT_STARTED',
    })) as unknown as Task[];
    qc.setQueryData(['tasks', 'proj-1'], cachedTasks);

    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    // The moved subgraph of a one-field edit: five of a thousand rows.
    const movedIds = ['t5', 't6', 't7', 't8', 't9'];
    dispatch({
      count: movedIds.length,
      tasks: movedIds.map((id) => ({
        id,
        early_start: '2026-11-02',
        early_finish: '2026-11-12',
        late_start: '2026-11-05',
        late_finish: '2026-11-15',
        total_float: 0,
        free_float: 0,
        is_critical: true,
        planned_start: null,
        duration: 10,
      })),
    });
    act(() => {
      vi.advanceTimersByTime(400); // let any debounced invalidate fire if one was queued
    });

    const cached = qc.getQueryData(['tasks', 'proj-1']) as Array<Record<string, unknown>>;
    expect(cached).toHaveLength(1000);
    for (const id of movedIds) {
      const moved = cached.find((t) => t.id === id)!;
      expect(moved.start).toBe('2026-11-02');
      expect(moved.isCritical).toBe(true);
      expect(moved.totalFloat).toBe(0);
    }
    // Every unmoved row is untouched — the splice is scoped to the delta.
    const untouched = cached.filter((t) => !movedIds.includes(t.id as string));
    expect(untouched).toHaveLength(995);
    expect(untouched.every((t) => t.start === '2026-10-05' && t.isCritical === false)).toBe(true);
    // And the cost that #2573 was about: zero page re-fetches.
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['tasks', 'proj-1'] });
  });
});

// Wave-2 broadcast-check (#835) — backend emits these on commit but the client
// had no handler, so collaborators saw stale data until reload.
describe('useProjectWebSocket — wave-2 missing handlers (#835)', () => {
  const originalWebSocket = globalThis.WebSocket;
  let qc: QueryClient;

  beforeEach(() => {
    vi.useFakeTimers();
    MockWebSocket.instances = [];
    // @ts-expect-error — overriding WebSocket for the test environment
    globalThis.WebSocket = MockWebSocket;
    act(() => {
      useAuthStore.setState({
        accessToken: 'tok-abc',
        isAuthenticated: true,
      });
    });
    qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.WebSocket = originalWebSocket;
    act(() => {
      useAuthStore.setState({
        accessToken: null,
        isAuthenticated: false,
      });
    });
  });

  function dispatch(eventType: string, payload: Record<string, unknown>) {
    act(() => {
      MockWebSocket.instances[0].dispatch('message', {
        data: JSON.stringify({ event_type: eventType, payload }),
      });
    });
  }

  function flushDebounce() {
    act(() => {
      vi.advanceTimersByTime(400);
    });
  }

  it.each(['task_link_created', 'task_link_updated', 'task_link_deleted'])(
    'invalidates the task-links query on %s',
    (eventType) => {
      const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
      renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

      dispatch(eventType, { task_id: 'task-9' });

      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['task-links', 'task-9'] });
    },
  );

  it('invalidates the tasks feed and My Work on suggestion_created', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('suggestion_created', { task_id: 'task-9', suggestion_id: 's-1' });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['me', 'work'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['timesheet', 'assignments'] });
    flushDebounce();
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tasks', 'proj-1'] });
  });

  it.each(['api_token_minted', 'api_token_revoked'])(
    'invalidates the api-tokens query on %s',
    (eventType) => {
      const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
      renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

      dispatch(eventType, { id: 'tok-1' });

      expect(invalidateSpy).toHaveBeenCalledWith({
        queryKey: ['api-tokens', 'project', 'proj-1'],
      });
    },
  );

  it('invalidates the customFields query on project_custom_fields_updated', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('project_custom_fields_updated', { action: 'created' });

    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['project-custom-fields', 'proj-1'],
    });
  });

  // #837 — reaction/ack broadcasts refetch the task-comments cache (inline render).
  it.each([
    'task_comment_reaction_added',
    'task_comment_reaction_removed',
    'task_comment_ack_changed',
  ])('invalidates the task-comments query on %s', (eventType) => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch(eventType, { task_id: 'task-7', comment_id: 'c-1' });

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['task-comments', 'task-7'] });
  });

  // #927 (ADR-0078) — a facet/role reassign broadcasts team_member_changed.
  // The roster query is keyed by team id (the payload carries team_id, not
  // project_id), so a second admin viewing the Team tab sees it live.
  it('invalidates the team roster on team_member_changed (keyed by team_id)', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('team_member_changed', {
      team_id: 'team-1',
      membership_id: 'm-1',
      is_scrum_master: true,
    });

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['team-members', 'team-1'] });
  });

  it('does not invalidate the roster on team_member_changed without a team_id', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('team_member_changed', { membership_id: 'm-1' });

    expect(invalidateSpy).not.toHaveBeenCalledWith({
      queryKey: ['team-members', undefined],
    });
  });
});

// #1264 / ADR-0160 Amendment B1 — the board activity panel goes live by
// invalidating ['board-activity', projectId] on the existing card-sync events,
// refetched through the already role-gated read API. No new WS event type.
describe('useProjectWebSocket — board activity feed live updates (#1264)', () => {
  const originalWebSocket = globalThis.WebSocket;
  let qc: QueryClient;

  beforeEach(() => {
    vi.useFakeTimers();
    MockWebSocket.instances = [];
    // @ts-expect-error — overriding WebSocket for the test environment
    globalThis.WebSocket = MockWebSocket;
    act(() => {
      useAuthStore.setState({ accessToken: 'tok-abc', isAuthenticated: true });
    });
    qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.WebSocket = originalWebSocket;
    act(() => {
      useAuthStore.setState({ accessToken: null, isAuthenticated: false });
    });
  });

  function dispatch(eventType: string, payload: Record<string, unknown> = {}) {
    act(() => {
      MockWebSocket.instances[0].dispatch('message', {
        data: JSON.stringify({ event_type: eventType, payload }),
      });
    });
  }

  function flushDebounce() {
    act(() => {
      vi.advanceTimersByTime(400);
    });
  }

  function boardActivityInvalidationCount(calls: unknown[][]): number {
    return calls.filter((call) => {
      const arg = call[0] as { queryKey?: unknown[] } | undefined;
      return (
        Array.isArray(arg?.queryKey) &&
        arg.queryKey[0] === 'board-activity' &&
        arg.queryKey[1] === 'proj-1'
      );
    }).length;
  }

  it.each(['task_created', 'task_deleted'])(
    'invalidates the board activity feed on %s',
    (eventType) => {
      const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
      renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

      dispatch(eventType, { id: 't1' });
      flushDebounce();

      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['board-activity', 'proj-1'] });
    },
  );

  it('invalidates the board activity feed on a remote-actor task_updated', () => {
    qc.setQueryData(['current-user'], { id: 'me' });
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('task_updated', { id: 't1', actor_id: 'someone-else', version: 3 });
    flushDebounce();

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['board-activity', 'proj-1'] });
  });

  it('refreshes the cached sprint list on task_updated and task_created, coalesced (#3568)', () => {
    qc.setQueryData(['current-user'], { id: 'me' });
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('task_updated', { id: 't1', actor_id: 'someone-else', version: 3 });
    dispatch('task_created', { id: 't2' });
    dispatch('task_deleted', { id: 't3' });
    // Nothing fires until the debounce window closes ...
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['sprints', 'proj-1'] });
    flushDebounce();
    // ... and a burst of three events is ONE refetch.
    const sprintCalls = invalidateSpy.mock.calls.filter((c) => {
      const k = (c[0] as { queryKey?: unknown[] })?.queryKey;
      return Array.isArray(k) && k[0] === 'sprints';
    });
    expect(sprintCalls).toHaveLength(1);
  });

  it('refetches the feed even on a self-echo task_updated (append-only audit log)', () => {
    // Unlike the tasks cache (which suppresses self-echo to protect an in-flight
    // optimistic edit), the activity feed has no optimistic state and should show
    // the originating user's own action — so it still refetches.
    qc.setQueryData(['current-user'], { id: 'me' });
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('task_updated', { id: 't1', actor_id: 'me', version: 5 });
    flushDebounce();

    expect(boardActivityInvalidationCount(invalidateSpy.mock.calls)).toBe(1);
    // ...but the tasks cache is NOT refetched on a self-echo (optimistic update stands).
    const tasksCalls = invalidateSpy.mock.calls.filter((call) => {
      const arg = call[0] as { queryKey?: unknown[] } | undefined;
      return Array.isArray(arg?.queryKey) && arg.queryKey[0] === 'tasks';
    }).length;
    expect(tasksCalls).toBe(0);
  });

  it('does not refetch the feed for a duplicate/replayed task_updated', () => {
    qc.setQueryData(['current-user'], { id: 'me' });
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('task_updated', { id: 't1', actor_id: 'someone-else', version: 7 });
    flushDebounce();
    dispatch('task_updated', { id: 't1', actor_id: 'someone-else', version: 7 });
    flushDebounce();

    // First event refetches the feed; the same-version replay is a no-op.
    expect(boardActivityInvalidationCount(invalidateSpy.mock.calls)).toBe(1);
  });

  it('invalidates the board activity feed on task_comment_created', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('task_comment_created', { task_id: 't1', comment_id: 'c1' });
    flushDebounce();

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['board-activity', 'proj-1'] });
  });

  it.each(['task_comment_updated', 'task_comment_deleted', 'task_comment_reaction_added'])(
    'does not invalidate the feed on %s (no new feed row)',
    (eventType) => {
      const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
      renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

      dispatch(eventType, { task_id: 't1', comment_id: 'c1' });
      flushDebounce();

      expect(boardActivityInvalidationCount(invalidateSpy.mock.calls)).toBe(0);
    },
  );

  it('invalidates the board activity feed on sprint_scope_changed', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('sprint_scope_changed', { sprint_id: 's1', task_id: 't1' });
    flushDebounce();

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['board-activity', 'proj-1'] });
  });

  it('coalesces a burst of card mutations into a single feed invalidation', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('task_created', { id: 't1' });
    dispatch('task_updated', { id: 't2', actor_id: 'x', version: 1 });
    dispatch('task_deleted', { id: 't3' });

    // Nothing fires until the burst goes quiet.
    expect(boardActivityInvalidationCount(invalidateSpy.mock.calls)).toBe(0);
    flushDebounce();
    expect(boardActivityInvalidationCount(invalidateSpy.mock.calls)).toBe(1);
  });

  it('does not invalidate the feed for an unrelated event', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('board_config_updated', {});
    flushDebounce();

    expect(boardActivityInvalidationCount(invalidateSpy.mock.calls)).toBe(0);
  });
});

// Wave-2 broadcast-check (#1323) — cross-project dep accept/reject, the suggestion
// decline/revoke lifecycle, and the slip-conflict acknowledge had no client handler;
// task_duration_changed must stay a deliberate no-op (the delta arrives via
// task_updated with ADR-0152 self-echo suppression, so a tasks invalidate here would
// clobber the editor's in-flight optimistic edit).
describe('useProjectWebSocket — wave-2 missing handlers (#1323)', () => {
  const originalWebSocket = globalThis.WebSocket;
  let qc: QueryClient;

  beforeEach(() => {
    vi.useFakeTimers();
    MockWebSocket.instances = [];
    // @ts-expect-error — overriding WebSocket for the test environment
    globalThis.WebSocket = MockWebSocket;
    act(() => {
      useAuthStore.setState({ accessToken: 'tok-abc', isAuthenticated: true });
    });
    qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.WebSocket = originalWebSocket;
    act(() => {
      useAuthStore.setState({ accessToken: null, isAuthenticated: false });
    });
  });

  function dispatch(eventType: string, payload: Record<string, unknown> = {}) {
    act(() => {
      MockWebSocket.instances[0].dispatch('message', {
        data: JSON.stringify({ event_type: eventType, payload }),
      });
    });
  }

  function flushDebounce() {
    act(() => {
      vi.advanceTimersByTime(400);
    });
  }

  it.each(['dependency_accepted', 'dependency_rejected'])(
    'invalidates dependencies and tasks on %s (cross-project edge resolution)',
    (eventType) => {
      const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
      renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

      dispatch(eventType, { id: 'dep-1' });
      flushDebounce();

      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['dependencies', 'proj-1'] });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tasks', 'proj-1'] });
    },
  );

  it.each(['suggestion_declined', 'suggestion_revoked'])(
    'invalidates the tasks feed and My Work on %s',
    (eventType) => {
      const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
      renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

      dispatch(eventType, { id: 's-1', task_id: 'task-9' });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['me', 'work'] });
      flushDebounce();
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tasks', 'proj-1'] });
    },
  );

  it.each(['slip_conflict_acknowledged', 'slip_conflicts_updated'])(
    'invalidates the slip-conflicts query on %s',
    (eventType) => {
      const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
      renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

      dispatch(eventType, { id: 'conflict-1' });

      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['slip-conflicts'] });
    },
  );

  it('invalidates the named sprint retro on sprint_retro_updated', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('sprint_retro_updated', { sprint_id: 'sprint-7' });

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['sprint', 'sprint-7', 'retro'] });
  });

  it('ignores a sprint_retro_updated event with no sprint_id', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('sprint_retro_updated', {});

    expect(invalidateSpy).not.toHaveBeenCalledWith({
      queryKey: ['sprint', undefined, 'retro'],
    });
  });

  it('does NOT invalidate tasks on task_duration_changed (covered by task_updated)', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('task_duration_changed', { task_id: 'task-9', new_duration: 5 });
    flushDebounce();

    // Re-invalidating here would clobber the editor's optimistic edit (ADR-0152);
    // the task_updated event in the same commit batch is the sole tasks-cache driver.
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['tasks', 'proj-1'] });
  });
});

describe('useProjectWebSocket — event replay sequence handling (ADR-0236, #321)', () => {
  const originalWebSocket = globalThis.WebSocket;
  let qc: QueryClient;

  beforeEach(() => {
    vi.useFakeTimers();
    MockWebSocket.instances = [];
    // @ts-expect-error — overriding WebSocket for the test environment
    globalThis.WebSocket = MockWebSocket;
    act(() => {
      useAuthStore.setState({ accessToken: 'tok-abc', isAuthenticated: true });
    });
    qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.WebSocket = originalWebSocket;
    act(() => {
      useAuthStore.setState({ accessToken: null, isAuthenticated: false });
    });
  });

  function dispatch(payloadObj: Record<string, unknown>) {
    act(() => {
      MockWebSocket.instances[0].dispatch('message', { data: JSON.stringify(payloadObj) });
    });
  }

  function flushDebounce() {
    act(() => {
      vi.advanceTimersByTime(400);
    });
  }

  it('fresh connect omits &since (nothing processed yet)', () => {
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });
    expect(MockWebSocket.instances[0].url).not.toContain('since=');
    expect(MockWebSocket.instances[0].url).toContain('ticket=test-ticket');
  });

  it('reconnect carries &since=<highest seq processed>', () => {
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    // Process a persisted (seq-bearing) event.
    dispatch({ event_type: 'task_created', payload: { id: 't1' }, seq: 7 });
    flushReorderWindow();
    flushDebounce();

    // Trigger a retryable close → backoff reconnect.
    act(() => {
      MockWebSocket.instances[0].dispatch('close', { code: 1006 });
    });
    act(() => {
      vi.advanceTimersByTime(1000); // first backoff window
    });

    expect(MockWebSocket.instances.length).toBe(2);
    expect(MockWebSocket.instances[1].url).toContain('&since=7');
  });

  // A fresh (unbaselined) client holds its first frame for the reorder window
  // unless it is seq 1 (ADR-1285, #4386) — wait it out before asserting the cursor.
  function flushReorderWindow() {
    act(() => {
      vi.advanceTimersByTime(SEQ_REORDER_WINDOW_MS);
    });
  }

  it('drops an event whose seq was already processed (replay↔live dedup)', () => {
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    // Advance the cursor to 5 via a task event.
    dispatch({ event_type: 'task_created', payload: { id: 't1' }, seq: 5 });
    flushReorderWindow();
    flushDebounce();

    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    // A stale/duplicate event at seq <= 5 must be dropped entirely.
    dispatch({ event_type: 'dependency_created', payload: { id: 'd1' }, seq: 3 });
    flushDebounce();

    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['dependencies', 'proj-1'] });
  });

  it('does not gate ephemeral frames without a seq, and they do not advance the cursor', () => {
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch({ event_type: 'task_created', payload: { id: 't1' }, seq: 9 });
    flushReorderWindow();
    flushDebounce();
    // A seq-less presence frame processes normally and must NOT bump the cursor.
    dispatch({ event_type: 'presence_join', payload: { user_id: 'u2', display_name: 'Bo' } });

    act(() => {
      MockWebSocket.instances[0].dispatch('close', { code: 1006 });
    });
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    // Cursor stayed at 9 (presence did not advance it).
    expect(MockWebSocket.instances[1].url).toContain('&since=9');
  });

  it('a seq gap (1, 2, 5) refetches project caches once the window expires and advances to 5 (#2848)', () => {
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });
    dispatch({ event_type: 'task_created', payload: { id: 't1' }, seq: 1 });
    dispatch({ event_type: 'task_created', payload: { id: 't2' }, seq: 2 });
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');

    dispatch({ event_type: 'task_created', payload: { id: 't5' }, seq: 5 });
    // Held while 3 and 4 may still be in flight: no gap signal yet.
    expect(invalidateSpy.mock.calls.some((c) => typeof c[0]?.predicate === 'function')).toBe(false);

    act(() => {
      vi.advanceTimersByTime(SEQ_REORDER_WINDOW_MS);
    });
    expect(invalidateSpy.mock.calls.some((c) => typeof c[0]?.predicate === 'function')).toBe(true);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['projects'] });

    // Cursor advanced to 5: a reconnect asks for nothing it already applied.
    act(() => {
      MockWebSocket.instances[0].dispatch('close', { code: 1006 });
    });
    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(MockWebSocket.instances[1].url).toContain('&since=5');
  });

  it('contiguous frames (1, 2, 3) raise no gap refetch (#2848)', () => {
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    for (const seq of [1, 2, 3]) {
      dispatch({ event_type: 'presence_join', payload: {}, seq });
    }
    act(() => {
      vi.advanceTimersByTime(SEQ_REORDER_WINDOW_MS);
    });
    expect(invalidateSpy.mock.calls.some((c) => typeof c[0]?.predicate === 'function')).toBe(false);
  });

  it('a mid-window disconnect with a held frame raises no gap refetch; reconnect replays it (#2848)', () => {
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });
    dispatch({ event_type: 'task_created', payload: { id: 't1' }, seq: 1 });
    dispatch({ event_type: 'task_created', payload: { id: 't3' }, seq: 3 });
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    act(() => {
      MockWebSocket.instances[0].dispatch('close', { code: 1006 });
    });
    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(invalidateSpy.mock.calls.some((c) => typeof c[0]?.predicate === 'function')).toBe(false);
    expect(MockWebSocket.instances[1].url).toContain('&since=1');
  });

  it('resync_required refetches project caches and does not throw', () => {
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');

    dispatch({ event_type: 'resync_required', payload: { latest_seq: 42 }, seq: null });

    // The projects list is refetched, plus a project-scoped predicate sweep.
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['projects'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['program-rollup'] });
    const sawPredicateSweep = invalidateSpy.mock.calls.some(
      (call) => typeof call[0]?.predicate === 'function',
    );
    expect(sawPredicateSweep).toBe(true);
  });

  it('resync_required marks the next snapshot as a reload for the reforecast panel (#4949)', () => {
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });
    useReconcileStore.setState({ reloadExpectedAt: null });
    dispatch({ event_type: 'resync_required', payload: { latest_seq: 42 }, seq: null });
    expect(useReconcileStore.getState().reloadExpectedAt).not.toBeNull();
  });

  it('resync_required also refreshes cached sprint burndowns, whose key carries no project id (#3568)', () => {
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');

    dispatch({ event_type: 'resync_required', payload: { latest_seq: 42 }, seq: null });

    const preds = invalidateSpy.mock.calls
      .map((c) => (c[0] as { predicate?: (q: { queryKey: unknown[] }) => boolean })?.predicate)
      .filter((p): p is (q: { queryKey: unknown[] }) => boolean => typeof p === 'function');
    expect(preds.some((p) => p({ queryKey: ['sprint', 'sp-1', 'burndown'] }))).toBe(true);
    expect(preds.some((p) => p({ queryKey: ['sprint', 'sp-1', 'retro'] }))).toBe(false);
  });

  it('resync_required also refreshes poker rounds, whose key carries no project id', () => {
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');

    dispatch({ event_type: 'resync_required', payload: { latest_seq: 42 }, seq: null });

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['poker'] });
  });

  it('after resync, the next reconnect requests since=latest_seq from the frame', () => {
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch({ event_type: 'resync_required', payload: { latest_seq: 42 }, seq: null });

    act(() => {
      MockWebSocket.instances[0].dispatch('close', { code: 1006 });
    });
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(MockWebSocket.instances[1].url).toContain('&since=42');
  });

  // #4386: two events committed 10 then 11 but delivered 11-first. The old
  // high-water gate applied 11 and dropped 10 as a duplicate, leaving the Gantt on
  // stale dates. Both must now apply, in seq order, with no wait once 10 lands.
  it('applies both frames of a reversed pair instead of dropping the earlier one', () => {
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });
    // Baseline the cursor to 9, as a reconnect's resync would.
    dispatch({ event_type: 'resync_required', payload: { latest_seq: 9 }, seq: null });
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');

    // 11 overtakes 10: it is held, not applied, while 10 is still owed.
    dispatch({ event_type: 'dependency_created', payload: { id: 'd1' }, seq: 11 });
    flushDebounce();
    expect(invalidateSpy).not.toHaveBeenCalled();

    // 10 lands: both apply (seq order itself is pinned in wsSeqGate.test.ts).
    dispatch({ event_type: 'project_updated', payload: { id: 'proj-1' }, seq: 10 });
    flushDebounce();
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['project', 'proj-1'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['dependencies', 'proj-1'] });

    // The cursor is 11: a reconnect asks for nothing it already applied.
    act(() => {
      MockWebSocket.instances[0].dispatch('close', { code: 1006 });
    });
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(MockWebSocket.instances[1].url).toContain('&since=11');
  });

  // #4386 round 2: a socket that drops while a frame is held must not let the
  // 750 ms window flush it during the >= 1 s backoff. That would move the cursor
  // past the hole, and the reconnect's ?since= would never replay event 10.
  // The 4001 re-mint path reconnects through connect() without the backoff timer,
  // and its ticket fetch can take longer than the 750 ms window. The held frame
  // must already be gone when that window would have expired.
  it('drops a held frame on a 4001 re-mint so the reconnect replays the hole', () => {
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });
    dispatch({ event_type: 'resync_required', payload: { latest_seq: 9 }, seq: null });
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');

    dispatch({ event_type: 'project_updated', payload: { id: 'proj-1' }, seq: 11 });
    wsTicketControl.mode = 'defer';
    try {
      act(() => {
        MockWebSocket.instances[0].dispatch('close', { code: 4001 });
      });
      // The re-mint is in flight; the reorder window would expire meanwhile.
      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['project', 'proj-1'] });

      act(() => {
        wsTicketControl.deferredResolve?.('fresh-ticket');
      });
      expect(MockWebSocket.instances.length).toBe(2);
      expect(MockWebSocket.instances[1].url).toContain('&since=9');
      expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['project', 'proj-1'] });
    } finally {
      wsTicketControl.mode = 'success';
      wsTicketControl.deferredResolve = null;
      wsTicketControl.deferredReject = null;
    }
  });

  it('drops a held frame on a retryable close so the reconnect replays the hole', () => {
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });
    dispatch({ event_type: 'resync_required', payload: { latest_seq: 9 }, seq: null });
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');

    // 11 overtakes 10 and is held; then the socket drops before 10 arrives.
    dispatch({ event_type: 'project_updated', payload: { id: 'proj-1' }, seq: 11 });
    expect(invalidateSpy).not.toHaveBeenCalled();
    act(() => {
      MockWebSocket.instances[0].dispatch('close', { code: 1006 });
    });
    act(() => {
      vi.advanceTimersByTime(1000); // past the 750 ms window and the first backoff
    });

    // 11 was never applied, and the reconnect asks for everything after 9.
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['project', 'proj-1'] });
    expect(MockWebSocket.instances.length).toBe(2);
    expect(MockWebSocket.instances[1].url).toContain('&since=9');
  });
});

// Recalculating-badge lifecycle (#1976) — the shell "Recalculating…" badge is
// driven by schedulerStore.isRecalculating. It must clear on ANY completed
// scheduling.recalculate run, even one that produced no finish date (empty
// project, program escalation), or the badge spins forever.
describe('useProjectWebSocket — recalculating badge lifecycle (#1976)', () => {
  const originalWebSocket = globalThis.WebSocket;
  let qc: QueryClient;

  function dispatch(eventType: string, payload: Record<string, unknown>) {
    act(() => {
      MockWebSocket.instances[0].dispatch('message', {
        data: JSON.stringify({ event_type: eventType, payload }),
      });
    });
  }

  beforeEach(() => {
    vi.useFakeTimers();
    MockWebSocket.instances = [];
    // @ts-expect-error — overriding WebSocket for the test environment
    globalThis.WebSocket = MockWebSocket;
    act(() => {
      useAuthStore.setState({ accessToken: 'tok', isAuthenticated: true });
      useSchedulerStore.setState({ isRecalculating: false, cpmError: null, recalcSeq: 0 });
      useTaskRunStore.setState({ runs: {} });
    });
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.WebSocket = originalWebSocket;
    act(() => {
      useAuthStore.setState({ accessToken: null, isAuthenticated: false });
      useSchedulerStore.setState({ isRecalculating: false, cpmError: null, recalcSeq: 0 });
      useTaskRunStore.setState({ runs: {} });
    });
  });

  it('sets isRecalculating on a scheduling.recalculate task_run_started', () => {
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('task_run_started', {
      task_run_id: 'run-1',
      task_name: 'scheduling.recalculate',
      project_id: 'proj-1',
    });

    expect(useSchedulerStore.getState().isRecalculating).toBe(true);
  });

  it('clears isRecalculating and counts the run when it yields a date', () => {
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('task_run_started', {
      task_run_id: 'run-1',
      task_name: 'scheduling.recalculate',
      project_id: 'proj-1',
    });
    dispatch('task_run_completed', {
      task_run_id: 'run-1',
      result_summary: { project_finish: '2026-09-29T00:00:00Z' },
    });

    expect(useSchedulerStore.getState().isRecalculating).toBe(false);
    expect(useSchedulerStore.getState().recalcSeq).toBe(1);
  });

  it('clears isRecalculating when a scheduling run completes with no finish date (#1976)', () => {
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('task_run_started', {
      task_run_id: 'run-1',
      task_name: 'scheduling.recalculate',
      project_id: 'proj-1',
    });
    // Successful recalc that produced no dates (empty project / program escalation):
    // result_summary is null. Previously this left the badge spinning forever.
    dispatch('task_run_completed', { task_run_id: 'run-1', result_summary: null });

    expect(useSchedulerStore.getState().isRecalculating).toBe(false);
    // It still recalculated: the panels that explain the schedule must refetch (#5531).
    expect(useSchedulerStore.getState().recalcSeq).toBe(1);
  });

  it('leaves isRecalculating untouched for a non-scheduling run completing with no result', () => {
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    // A scheduling run is in flight…
    dispatch('task_run_started', {
      task_run_id: 'sched-1',
      task_name: 'scheduling.recalculate',
      project_id: 'proj-1',
    });
    // …an unrelated background run completes with a null summary. It must NOT
    // clear the scheduling spinner.
    dispatch('task_run_started', {
      task_run_id: 'other-1',
      task_name: 'export.pdf',
      project_id: 'proj-1',
    });
    dispatch('task_run_completed', { task_run_id: 'other-1', result_summary: null });

    expect(useSchedulerStore.getState().isRecalculating).toBe(true);
  });

  // Everything a finished simulation moves: the date, the bands that read it, the cost.
  const forecastKeys = (projectId: string) => [
    ['monte-carlo-latest', projectId],
    ['monte-carlo-history', projectId],
    ['shellStats', projectId],
    ['projectsHealthSummary'],
    ['project-cost', projectId],
    ['program-rollup'],
  ];

  it('refetches the forecast when a simulation nobody here started completes (#5650)', () => {
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });
    const spy = vi.spyOn(qc, 'invalidateQueries');
    dispatch('task_run_started', {
      task_run_id: 'mc-1',
      task_name: 'scheduling.monte_carlo',
      project_id: 'proj-1',
    });
    expect(spy).not.toHaveBeenCalledWith({ queryKey: ['monte-carlo-latest', 'proj-1'] });
    dispatch('task_run_completed', { task_run_id: 'mc-1', result_summary: null });
    for (const queryKey of forecastKeys('proj-1')) {
      expect(spy).toHaveBeenCalledWith({ queryKey });
    }
  });

  it('refetches the forecast for a simulation that started before the socket connected', () => {
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });
    const spy = vi.spyOn(qc, 'invalidateQueries');
    dispatch('task_run_completed', {
      task_run_id: 'unseen-export',
      task_name: 'export.pdf',
      result_summary: null,
    });
    expect(spy).not.toHaveBeenCalledWith({ queryKey: ['monte-carlo-latest', 'proj-1'] });
    dispatch('task_run_completed', {
      task_run_id: 'unseen-mc',
      task_name: 'scheduling.monte_carlo',
      result_summary: null,
    });
    for (const queryKey of forecastKeys('proj-1')) {
      expect(spy).toHaveBeenCalledWith({ queryKey });
    }
  });

  describe('getting-started checklist refetch', () => {
    const CHECKLIST = { queryKey: ['getting-started'] };

    it('refetches when an import run completes (its rows are written after the 202)', () => {
      renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });
      const spy = vi.spyOn(qc, 'invalidateQueries');
      dispatch('task_run_started', {
        task_run_id: 'imp-1',
        task_name: 'import.msproject',
        project_id: 'proj-1',
      });
      expect(spy).not.toHaveBeenCalledWith(CHECKLIST);
      dispatch('task_run_completed', { task_run_id: 'imp-1', result_summary: null });
      expect(spy).toHaveBeenCalledWith(CHECKLIST);
    });

    it('refetches for a run this socket never saw start, which may be an import', () => {
      renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });
      const spy = vi.spyOn(qc, 'invalidateQueries');
      dispatch('task_run_completed', { task_run_id: 'unseen-1', result_summary: null });
      expect(spy).toHaveBeenCalledWith(CHECKLIST);
    });

    it('does not refetch when a scheduling or export run completes', () => {
      renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });
      const spy = vi.spyOn(qc, 'invalidateQueries');
      dispatch('task_run_started', {
        task_run_id: 'sched-1',
        task_name: 'scheduling.recalculate',
        project_id: 'proj-1',
      });
      dispatch('task_run_completed', { task_run_id: 'sched-1', result_summary: null });
      dispatch('task_run_started', {
        task_run_id: 'exp-1',
        task_name: 'export.pdf',
        project_id: 'proj-1',
      });
      dispatch('task_run_completed', { task_run_id: 'exp-1', result_summary: null });
      expect(spy).not.toHaveBeenCalledWith(CHECKLIST);
    });
  });
});

describe('useProjectWebSocket — membership events refresh self-role (#2039)', () => {
  const originalWebSocket = globalThis.WebSocket;
  let qc: QueryClient;

  beforeEach(() => {
    vi.useFakeTimers();
    MockWebSocket.instances = [];
    toastMock.info.mockClear();
    // @ts-expect-error — overriding WebSocket for the test environment
    globalThis.WebSocket = MockWebSocket;
    act(() => {
      useAuthStore.setState({ accessToken: 'tok-abc', isAuthenticated: true });
    });
    qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.WebSocket = originalWebSocket;
    act(() => {
      useAuthStore.setState({ accessToken: null, isAuthenticated: false });
    });
  });

  function dispatch(eventType: string, payload: Record<string, unknown> = {}) {
    act(() => {
      MockWebSocket.instances[0].dispatch('message', {
        data: JSON.stringify({ event_type: eventType, payload }),
      });
    });
  }

  function selfRoleInvalidations(calls: unknown[][]): number {
    return calls.filter((call) => {
      const arg = call[0] as { queryKey?: unknown[] } | undefined;
      return (
        Array.isArray(arg?.queryKey) &&
        arg.queryKey[0] === 'project-member-self' &&
        arg.queryKey[1] === 'proj-1'
      );
    }).length;
  }

  it.each(['member_added', 'member_role_changed', 'member_removed'])(
    'invalidates the caller self-role query on %s',
    (eventType) => {
      const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
      renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

      dispatch(eventType, { membership_id: 'm1', user_id: 'someone-else' });

      expect(selfRoleInvalidations(invalidateSpy.mock.calls)).toBe(1);
    },
  );

  it('toasts when the current user is the one whose role changed', () => {
    qc.setQueryData(['current-user'], { id: 'me' });
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('member_role_changed', { membership_id: 'm1', user_id: 'me', role: 100 });

    expect(toastMock.info).toHaveBeenCalledTimes(1);
  });

  it('does not toast when a different member had their role changed', () => {
    qc.setQueryData(['current-user'], { id: 'me' });
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('member_role_changed', { membership_id: 'm1', user_id: 'other', role: 100 });

    expect(toastMock.info).not.toHaveBeenCalled();
  });

  it('does not toast for member_added/member_removed even when it targets the current user', () => {
    qc.setQueryData(['current-user'], { id: 'me' });
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('member_added', { membership_id: 'm1', user_id: 'me' });
    dispatch('member_removed', { membership_id: 'm1', user_id: 'me' });

    expect(toastMock.info).not.toHaveBeenCalled();
  });
});

// --- Task-run progress lifecycle → taskRunStore side effects --------------
// The task_run_* events feed the global TaskRunIndicator via taskRunStore.
// These assert the concrete store mutations (and the scheduling-integration
// branches) rather than just query invalidations.
describe('useProjectWebSocket — task-run lifecycle store effects', () => {
  const originalWebSocket = globalThis.WebSocket;
  let qc: QueryClient;

  function dispatch(eventType: string, payload: Record<string, unknown>) {
    act(() => {
      MockWebSocket.instances[0].dispatch('message', {
        data: JSON.stringify({ event_type: eventType, payload }),
      });
    });
  }

  beforeEach(() => {
    MockWebSocket.instances = [];
    // @ts-expect-error — overriding WebSocket for the test environment
    globalThis.WebSocket = MockWebSocket;
    act(() => {
      useAuthStore.setState({ accessToken: 'tok', isAuthenticated: true });
      useSchedulerStore.setState({ isRecalculating: false, cpmError: null, recalcSeq: 0 });
      useTaskRunStore.setState({ runs: {}, activeCount: 0 });
    });
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(() => {
    globalThis.WebSocket = originalWebSocket;
    act(() => {
      useAuthStore.setState({ accessToken: null, isAuthenticated: false });
      useSchedulerStore.setState({ isRecalculating: false, cpmError: null, recalcSeq: 0 });
      useTaskRunStore.setState({ runs: {}, activeCount: 0 });
    });
  });

  it('adds a run to the store on task_run_started with pct 0 and running status', () => {
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('task_run_started', {
      task_run_id: 'run-1',
      task_name: 'export.pdf',
      project_id: 'proj-1',
    });

    const run = useTaskRunStore.getState().runs['run-1'];
    expect(run).toMatchObject({
      taskRunId: 'run-1',
      taskName: 'export.pdf',
      status: 'running',
      pct: 0,
    });
    expect(run.projectId).toBe('proj-1');
    // A non-scheduling run must NOT flip the recalculating badge.
    expect(useSchedulerStore.getState().isRecalculating).toBe(false);
  });

  it('coerces a null project_id to null on task_run_started', () => {
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('task_run_started', {
      task_run_id: 'run-2',
      task_name: 'export.pdf',
      project_id: null,
    });

    expect(useTaskRunStore.getState().runs['run-2'].projectId).toBeNull();
  });

  it('updates progress pct/msg on task_run_progress for a known run', () => {
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('task_run_started', {
      task_run_id: 'r',
      task_name: 'export.pdf',
      project_id: 'proj-1',
    });
    dispatch('task_run_progress', { task_run_id: 'r', pct: 42, msg: 'halfway' });

    const run = useTaskRunStore.getState().runs['r'];
    expect(run.pct).toBe(42);
    expect(run.msg).toBe('halfway');
  });

  it('defaults pct to 0 and msg to empty when task_run_progress carries wrong types', () => {
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('task_run_started', {
      task_run_id: 'r',
      task_name: 'export.pdf',
      project_id: 'proj-1',
    });
    // pct/msg present but wrong types → the type-guards fall back to defaults.
    dispatch('task_run_progress', { task_run_id: 'r', pct: 'nope', msg: 99 });

    const run = useTaskRunStore.getState().runs['r'];
    expect(run.pct).toBe(0);
    expect(run.msg).toBe('');
  });

  it('marks a run failed and records the error detail on task_run_failed', () => {
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('task_run_started', {
      task_run_id: 'r',
      task_name: 'export.pdf',
      project_id: 'proj-1',
    });
    dispatch('task_run_failed', { task_run_id: 'r', error_detail: 'boom' });

    const run = useTaskRunStore.getState().runs['r'];
    expect(run.status).toBe('failed');
    expect(run.msg).toBe('boom');
    // A non-scheduling failure must not set CPM error state.
    expect(useSchedulerStore.getState().cpmError).toBeNull();
  });

  it('sets CPM error state when the failed run was the scheduling recalculate', () => {
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('task_run_started', {
      task_run_id: 'r',
      task_name: 'scheduling.recalculate',
      project_id: 'proj-1',
    });
    dispatch('task_run_failed', { task_run_id: 'r' }); // no error_detail → '' default

    expect(useTaskRunStore.getState().runs['r'].status).toBe('failed');
    expect(useSchedulerStore.getState().cpmError).toEqual({ error: 'internal_error', cycle: [] });
  });

  it('re-reads the project after a failed recalculation so the persisted marker shows (#4831)', () => {
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    dispatch('task_run_started', {
      task_run_id: 'r',
      task_name: 'scheduling.recalculate',
      project_id: 'proj-1',
    });
    dispatch('task_run_failed', { task_run_id: 'r' });
    expect(rereadsMarker(invalidateSpy)).toBe(true);
  });

  it('re-reads the project on a successful recalculation only while the cached marker is set (#4831)', () => {
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    const finish = (id: string) => {
      dispatch('task_run_started', {
        task_run_id: id,
        task_name: 'scheduling.recalculate',
        project_id: 'proj-1',
      });
      dispatch('task_run_completed', { task_run_id: id, result_summary: null });
    };
    qc.setQueryData(['project', 'proj-1'], { id: 'proj-1', schedule_failed_at: null });
    finish('ok-1');
    expect(rereadsMarker(invalidateSpy)).toBe(false);
    qc.setQueryData(['project', 'proj-1'], {
      id: 'proj-1',
      schedule_failed_at: '2026-12-01T00:00:00Z',
    });
    finish('ok-2');
    expect(rereadsMarker(invalidateSpy)).toBe(true);
  });

  it('marks a run cancelled on task_run_cancelled', () => {
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('task_run_started', {
      task_run_id: 'r',
      task_name: 'export.pdf',
      project_id: 'proj-1',
    });
    dispatch('task_run_cancelled', { task_run_id: 'r' });

    expect(useTaskRunStore.getState().runs['r'].status).toBe('cancelled');
  });
});

/** True when a spied `invalidateQueries` call re-read proj-1's detail (the marker). */
function rereadsMarker(spy: { mock: { calls: unknown[][] } }): boolean {
  return spy.mock.calls.some(([filters]) => {
    const predicate = (filters as { predicate?: (q: { queryKey: unknown[] }) => boolean })
      ?.predicate;
    return typeof predicate === 'function' && predicate({ queryKey: ['project', 'proj-1'] });
  });
}

// --- #4831: the marker re-read survives the frame-before-write race -------
// The server sends task_run_failed / task_run_completed BEFORE it writes
// schedule_failed_at, so the first re-read can return the old value. The hook
// keeps re-reading on a bounded backoff until the fetched marker agrees.
describe('useProjectWebSocket — schedule_failed_at follow-up re-read', () => {
  const originalWebSocket = globalThis.WebSocket;
  let qc: QueryClient;

  function dispatch(eventType: string, payload: Record<string, unknown>) {
    act(() => {
      MockWebSocket.instances[0].dispatch('message', {
        data: JSON.stringify({ event_type: eventType, payload }),
      });
    });
  }

  async function flush(ms = 0) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  }

  /** Mount the socket hook beside an observer of the detail, served by `markers`. */
  async function mount(markers: (string | null)[]) {
    let i = 0;
    const fetchDetail = vi.fn(() => {
      const value = markers[Math.min(i, markers.length - 1)];
      i += 1;
      return Promise.resolve({ id: 'proj-1', schedule_failed_at: value });
    });
    const view = renderHook(
      ({ pid }: { pid: string }) => {
        useProjectWebSocket(pid);
        return useQuery({ queryKey: ['project', 'proj-1'], queryFn: fetchDetail });
      },
      { wrapper: makeWrapper(qc), initialProps: { pid: 'proj-1' } },
    );
    await flush();
    fetchDetail.mockClear();
    return { view, fetchDetail };
  }

  /** The detail the Schedule's banner reads, straight from the cache. */
  function markerInCache() {
    return qc.getQueryData<{ schedule_failed_at: string | null }>(['project', 'proj-1'])
      ?.schedule_failed_at;
  }

  function startRecalc(id: string) {
    dispatch('task_run_started', {
      task_run_id: id,
      task_name: 'scheduling.recalculate',
      project_id: 'proj-1',
    });
  }

  beforeEach(() => {
    vi.useFakeTimers();
    MockWebSocket.instances = [];
    // @ts-expect-error — overriding WebSocket for the test environment
    globalThis.WebSocket = MockWebSocket;
    act(() => {
      useAuthStore.setState({ accessToken: 'tok', isAuthenticated: true });
      useSchedulerStore.setState({ isRecalculating: false, cpmError: null, recalcSeq: 0 });
      useTaskRunStore.setState({ runs: {}, activeCount: 0 });
    });
    qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000 } } });
  });

  afterEach(() => {
    qc.clear();
    vi.useRealTimers();
    globalThis.WebSocket = originalWebSocket;
    act(() => {
      useAuthStore.setState({ accessToken: null, isAuthenticated: false });
      useSchedulerStore.setState({ isRecalculating: false, cpmError: null, recalcSeq: 0 });
      useTaskRunStore.setState({ runs: {}, activeCount: 0 });
    });
  });

  it('re-reads after a failure until the fetched marker is set, then stops', async () => {
    // Mount read: clear. Immediate re-read: still clear (the write has not landed).
    // First follow-up: still clear. Second follow-up: the new marker.
    const { fetchDetail } = await mount([null, null, null, '2026-12-06T10:00:00Z']);
    startRecalc('r');
    dispatch('task_run_failed', { task_run_id: 'r' });
    await flush();
    expect(fetchDetail).toHaveBeenCalledTimes(1);
    await flush(SCHEDULE_MARKER_FOLLOW_UP_DELAYS_MS[0]);
    expect(fetchDetail).toHaveBeenCalledTimes(2);
    await flush(SCHEDULE_MARKER_FOLLOW_UP_DELAYS_MS[1]);
    expect(fetchDetail).toHaveBeenCalledTimes(3);
    expect(markerInCache()).toBe('2026-12-06T10:00:00Z');
    // Agreed: no further re-read however long we wait.
    await flush(10_000);
    expect(fetchDetail).toHaveBeenCalledTimes(3);
  });

  it('treats a re-read of the PREVIOUS failure time as stale on a new failure', async () => {
    // A second failure must reach a fresher stamp, not settle on the old one.
    const { fetchDetail } = await mount([
      '2026-12-06T09:00:00Z',
      '2026-12-06T09:00:00Z',
      '2026-12-06T10:00:00Z',
    ]);
    startRecalc('r');
    dispatch('task_run_failed', { task_run_id: 'r' });
    await flush();
    await flush(SCHEDULE_MARKER_FOLLOW_UP_DELAYS_MS[0]);
    expect(fetchDetail).toHaveBeenCalledTimes(2);
    await flush(10_000);
    expect(fetchDetail).toHaveBeenCalledTimes(2);
    expect(qc.getQueryData<{ schedule_failed_at: string }>(['project', 'proj-1'])).toMatchObject({
      schedule_failed_at: '2026-12-06T10:00:00Z',
    });
  });

  it('re-reads after a success until the fetched marker is cleared', async () => {
    const { fetchDetail } = await mount(['2026-12-06T09:00:00Z', '2026-12-06T09:00:00Z', null]);
    startRecalc('ok');
    dispatch('task_run_completed', { task_run_id: 'ok', result_summary: null });
    await flush();
    expect(fetchDetail).toHaveBeenCalledTimes(1);
    await flush(SCHEDULE_MARKER_FOLLOW_UP_DELAYS_MS[0]);
    expect(fetchDetail).toHaveBeenCalledTimes(2);
    expect(markerInCache()).toBeNull();
    await flush(10_000);
    expect(fetchDetail).toHaveBeenCalledTimes(2);
  });

  it('stops at the cap when the marker never agrees', async () => {
    const { fetchDetail } = await mount([null]);
    dispatch('cpm_error', { error: 'timeout' });
    await flush();
    for (const delay of SCHEDULE_MARKER_FOLLOW_UP_DELAYS_MS) await flush(delay);
    // The immediate re-read plus one per follow-up delay, and nothing after.
    expect(fetchDetail).toHaveBeenCalledTimes(1 + SCHEDULE_MARKER_FOLLOW_UP_DELAYS_MS.length);
    await flush(60_000);
    expect(fetchDetail).toHaveBeenCalledTimes(1 + SCHEDULE_MARKER_FOLLOW_UP_DELAYS_MS.length);
  });

  it('cancels a pending follow-up on unmount', async () => {
    // The detail observer stays mounted while the socket hook goes away, so the
    // query is still active and a surviving follow-up WOULD refetch it.
    const fetchDetail = vi.fn(() =>
      Promise.resolve({ id: 'proj-1', schedule_failed_at: null as string | null }),
    );
    renderHook(() => useQuery({ queryKey: ['project', 'proj-1'], queryFn: fetchDetail }), {
      wrapper: makeWrapper(qc),
    });
    const socket = renderHook(() => useProjectWebSocket('proj-1'), {
      wrapper: makeWrapper(qc),
    });
    await flush();
    fetchDetail.mockClear();
    dispatch('cpm_error', { error: 'timeout' });
    await flush();
    expect(fetchDetail).toHaveBeenCalledTimes(1);
    socket.unmount();
    await flush(60_000);
    expect(fetchDetail).toHaveBeenCalledTimes(1);
  });

  it('lets a success frame supersede a failure follow-up even when the cache is clear', async () => {
    // Mount: clear. Failure's immediate re-read: still clear, so a follow-up is
    // pending. The success frame arrives with the cache clear; its re-read lands
    // the earlier failure's stamp (written before the success's clear), and the
    // next re-read sees the clear. Without the supersede, the failure follow-up
    // would read the stamp, call it agreement, and leave a stale banner.
    const { fetchDetail } = await mount([null, null, '2026-12-06T10:00:00Z', null]);
    dispatch('cpm_error', { error: 'timeout' });
    await flush();
    expect(fetchDetail).toHaveBeenCalledTimes(1);
    startRecalc('ok');
    dispatch('task_run_completed', { task_run_id: 'ok', result_summary: null });
    await flush();
    expect(fetchDetail).toHaveBeenCalledTimes(2);
    expect(markerInCache()).toBe('2026-12-06T10:00:00Z');
    await flush(SCHEDULE_MARKER_FOLLOW_UP_DELAYS_MS[0]);
    expect(fetchDetail).toHaveBeenCalledTimes(3);
    expect(markerInCache()).toBeNull();
    await flush(10_000);
    expect(markerInCache()).toBeNull();
  });

  it('keeps a pending follow-up across a token refresh', async () => {
    // A refresh re-dials the socket, but the failure frame is not replayed, so
    // the follow-up is the only thing that will ever read the new marker.
    const { fetchDetail } = await mount([null, null, '2026-12-06T10:00:00Z']);
    dispatch('cpm_error', { error: 'timeout' });
    await flush();
    expect(fetchDetail).toHaveBeenCalledTimes(1);
    act(() => {
      useAuthStore.setState({ accessToken: 'tok-refreshed' });
    });
    await flush(SCHEDULE_MARKER_FOLLOW_UP_DELAYS_MS[0]);
    expect(fetchDetail).toHaveBeenCalledTimes(2);
    expect(markerInCache()).toBe('2026-12-06T10:00:00Z');
  });

  it('cancels a pending follow-up on a project change', async () => {
    const { view, fetchDetail } = await mount([null]);
    dispatch('cpm_error', { error: 'timeout' });
    await flush();
    expect(fetchDetail).toHaveBeenCalledTimes(1);
    view.rerender({ pid: 'proj-2' });
    await flush(60_000);
    expect(fetchDetail).toHaveBeenCalledTimes(1);
  });

  it('leaves the rest of the project prefix alone', async () => {
    await mount([null, '2026-12-06T10:00:00Z']);
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    dispatch('cpm_error', { error: 'timeout' });
    await flush();
    const filters = invalidateSpy.mock.calls[0]?.[0] as unknown as {
      predicate: (q: { queryKey: unknown[] }) => boolean;
    };
    expect(filters.predicate({ queryKey: ['project', 'proj-1'] })).toBe(true);
    expect(
      filters.predicate({ queryKey: ['project', 'proj-1', 'latest-failed-recalculation', null] }),
    ).toBe(true);
    expect(filters.predicate({ queryKey: ['project', 'proj-1', 'velocity'] })).toBe(false);
    expect(filters.predicate({ queryKey: ['project', 'proj-2'] })).toBe(false);
  });
});

// --- Presence, CPM compat, and CPM error handlers -------------------------
describe('useProjectWebSocket — presence and CPM handlers', () => {
  const originalWebSocket = globalThis.WebSocket;
  let qc: QueryClient;

  function dispatch(eventType: string, payload: Record<string, unknown>) {
    act(() => {
      MockWebSocket.instances[0].dispatch('message', {
        data: JSON.stringify({ event_type: eventType, payload }),
      });
    });
  }

  beforeEach(() => {
    MockWebSocket.instances = [];
    // @ts-expect-error — overriding WebSocket for the test environment
    globalThis.WebSocket = MockWebSocket;
    act(() => {
      useAuthStore.setState({ accessToken: 'tok', isAuthenticated: true });
      useSchedulerStore.setState({ isRecalculating: true, cpmError: null, recalcSeq: 0 });
      usePresenceStore.getState().reset();
    });
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(() => {
    globalThis.WebSocket = originalWebSocket;
    act(() => {
      useAuthStore.setState({ accessToken: null, isAuthenticated: false });
      useSchedulerStore.setState({ isRecalculating: false, cpmError: null, recalcSeq: 0 });
      usePresenceStore.getState().reset();
    });
  });

  it('adds a presence user with the supplied display_name on presence_join', () => {
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('presence_join', { user_id: 'u1', display_name: 'Ada' });

    expect(usePresenceStore.getState().users['u1']).toEqual({ user_id: 'u1', display_name: 'Ada' });
  });

  it('falls back to the user_id as display_name when presence_join omits it', () => {
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('presence_join', { user_id: 'u2' });

    expect(usePresenceStore.getState().users['u2'].display_name).toBe('u2');
  });

  it('removes a presence user on presence_leave', () => {
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('presence_join', { user_id: 'u1', display_name: 'Ada' });
    dispatch('presence_leave', { user_id: 'u1' });

    expect(usePresenceStore.getState().users['u1']).toBeUndefined();
  });

  it('sets the CPM error from the payload and clears the recalculating badge on cpm_error', () => {
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('cpm_error', { error: 'cyclic_dependency' });

    expect(useSchedulerStore.getState().cpmError).toEqual({
      error: 'cyclic_dependency',
      cycle: [],
    });
    expect(useSchedulerStore.getState().isRecalculating).toBe(false);
  });

  it('defaults the CPM error to timeout when cpm_error omits an error string', () => {
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('cpm_error', {});

    expect(useSchedulerStore.getState().cpmError).toEqual({ error: 'timeout', cycle: [] });
  });

  it('counts the run and refreshes shellStats on the cpm_complete compat event', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('cpm_complete', { project_finish: '2026-12-01T00:00:00Z' });

    expect(useSchedulerStore.getState().recalcSeq).toBe(1);
    expect(useSchedulerStore.getState().isRecalculating).toBe(false);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['shellStats', 'proj-1'] });
    // The coarse compat event must NOT invalidate the tasks cache (ADR-0091).
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['tasks', 'proj-1'] });
  });

  // #4659: the arming run's refetch nudge — and only that — refreshes the tasks cache.
  it('invalidates the tasks cache when cpm_complete carries dates_changed: true', () => {
    vi.useFakeTimers(); // this describe runs on real timers; the debounce needs fake ones
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('cpm_complete', { project_finish: '2026-12-01', dates_changed: true });
    act(() => {
      vi.advanceTimersByTime(400); // flush the trailing scheduleInvalidate debounce
    });

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tasks', 'proj-1'] });
    vi.useRealTimers();
  });

  it.each([false, 'true', 1])(
    'leaves the tasks cache alone when dates_changed is %p (only a literal true counts)',
    (value) => {
      vi.useFakeTimers();
      const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
      renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

      dispatch('cpm_complete', { project_finish: '2026-12-01', dates_changed: value });
      act(() => {
        vi.advanceTimersByTime(400);
      });

      expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['tasks', 'proj-1'] });
      vi.useRealTimers();
    },
  );

  // A program pass that moves only the OTHER project sends this project cpm_complete and
  // nothing else, so it is the one signal that a cached anchor's dates are stale.
  it.each([
    ['dated anchor', { start: '2027-03-01', finish: '2027-03-12' }, true],
    ['anchor with no dates yet', null, true],
    ['no link from another project', undefined, false],
  ])('cpm_complete refetches the links when the cache holds: %s', (_name, anchor, refetches) => {
    vi.useFakeTimers();
    qc.setQueryData(
      ['dependencies', 'proj-1'],
      [
        { id: 'local', sourceId: 'a', targetId: 'b', type: 'FS', lag: 0 },
        { id: 'in', sourceId: 'x', targetId: 'b', type: 'FS', lag: 0, externalPredecessor: anchor },
      ],
    );
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('cpm_complete', { project_finish: '2026-12-01' });
    act(() => {
      vi.advanceTimersByTime(400);
    });

    const calls = invalidateSpy.mock.calls.map(([f]) => JSON.stringify(f?.queryKey));
    expect(calls.includes('["dependencies","proj-1"]')).toBe(refetches);
    expect(calls).not.toContain('["tasks","proj-1"]');
    vi.useRealTimers();
  });

  it('counts a recalculation whose finish did not move, or that names none (#5531)', () => {
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('cpm_complete', { project_finish: '2026-12-01' });
    dispatch('cpm_complete', { project_finish: '2026-12-01' });
    dispatch('cpm_complete', {});

    expect(useSchedulerStore.getState().recalcSeq).toBe(3);
  });

  it('marks unshown driving chains of this project stale without fetching them (#5531)', () => {
    const why = ['schedule', 'driving-chain', 'proj-1', 't1'];
    const overview = ['driving-chain', 'proj-1', 't1'];
    const other = ['driving-chain', 'proj-2', 't1'];
    for (const key of [why, overview, other]) qc.setQueryData(key, {});
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('cpm_complete', { project_finish: '2026-12-01' });

    expect(qc.getQueryState(why)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(overview)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(other)?.isInvalidated).toBe(false);
    expect(qc.getQueryState(why)?.fetchStatus).toBe('idle');
  });
});

// --- Remaining invalidation handlers (baselines, bulk, risks, attachments,
//     retro board, assignments, mention groups, board views) ---------------
describe('useProjectWebSocket — remaining invalidation handlers', () => {
  const originalWebSocket = globalThis.WebSocket;
  let qc: QueryClient;

  function dispatch(eventType: string, payload: Record<string, unknown> = {}) {
    act(() => {
      MockWebSocket.instances[0].dispatch('message', {
        data: JSON.stringify({ event_type: eventType, payload }),
      });
    });
  }

  function flushDebounce() {
    act(() => {
      vi.advanceTimersByTime(400);
    });
  }

  beforeEach(() => {
    vi.useFakeTimers();
    MockWebSocket.instances = [];
    // @ts-expect-error — overriding WebSocket for the test environment
    globalThis.WebSocket = MockWebSocket;
    act(() => {
      useAuthStore.setState({ accessToken: 'tok', isAuthenticated: true });
    });
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.WebSocket = originalWebSocket;
    act(() => {
      useAuthStore.setState({ accessToken: null, isAuthenticated: false });
    });
  });

  // Everything that reads the date health is measured against (ADR-1464).
  const COMMITMENT_KEYS = [
    ['shellStats', 'proj-1'],
    ['projectsHealthSummary'],
    ['getting-started'],
  ];

  it.each(['baseline_created', 'baseline_updated'])(
    'invalidates only baselines on %s (no task overlay change)',
    (eventType) => {
      const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
      renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

      dispatch(eventType, { id: 'b1' });
      flushDebounce();

      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['baselines', 'proj-1'] });
      expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['tasks', 'proj-1'] });
      // A capture can be a Take v2, which moves the finish health is measured against;
      // a rename cannot.
      for (const queryKey of COMMITMENT_KEYS) {
        if (eventType === 'baseline_created') {
          expect(invalidateSpy).toHaveBeenCalledWith({ queryKey });
        } else {
          expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey });
        }
      }
      if (eventType === 'baseline_updated') {
        expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['changeset', 'proj-1'] });
        expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['task-baseline', 'proj-1'] });
      }
    },
  );

  it.each(['baseline_activated', 'baseline_deleted'])(
    'invalidates baselines AND tasks on %s (active-baseline overlay changed)',
    (eventType) => {
      const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
      renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

      dispatch(eventType, { id: 'b1' });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['baselines', 'proj-1'] });
      flushDebounce();
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tasks', 'proj-1'] });
      for (const queryKey of COMMITMENT_KEYS) {
        expect(invalidateSpy).toHaveBeenCalledWith({ queryKey });
      }
    },
  );

  it('changeset_updated refetches the changeset, decisions, baselines and the task overlay', () => {
    // A peer's "Take v2" (ADR-1477 §5): the counts-only payload cannot say the
    // active baseline moved, so every other client refetches what draws it.
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('changeset_updated', {
      id: 'proj-1',
      project_id: 'proj-1',
      open_count: 0,
      unreasoned_count: 0,
    });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['changeset', 'proj-1'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['baselineDecisions', 'proj-1'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['baselines', 'proj-1'] });
    flushDebounce();
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tasks', 'proj-1'] });
  });

  it.each([
    'tasks_reordered',
    'tasks_restructured',
    'tasks_bulk_mutated',
    'phases_reordered',
    'queue_reordered',
  ])('coalesces a tasks invalidation on the bulk-mutation event %s', (eventType) => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch(eventType);
    flushDebounce();

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tasks', 'proj-1'] });
  });

  it('invalidates the resource pool on tasks_bulk_mutated, and only there (#2793)', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('tasks_bulk_mutated');
    flushDebounce();
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['project-resource-pool', 'proj-1'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tasks', 'proj-1'] });

    invalidateSpy.mockClear();
    dispatch('tasks_reordered');
    flushDebounce();
    expect(invalidateSpy).not.toHaveBeenCalledWith({
      queryKey: ['project-resource-pool', 'proj-1'],
    });
  });

  it('refreshes the sprint totals on tasks_bulk_mutated', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('tasks_bulk_mutated');
    flushDebounce();

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['sprints', 'proj-1'] });
  });

  it.each(['assignment_created', 'assignment_updated', 'assignment_deleted', 'roster_changed'])(
    'invalidates the resource pool and tasks on %s (#2793)',
    (eventType) => {
      const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
      renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

      dispatch(eventType);
      flushDebounce();

      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['project-resource-pool', 'proj-1'] });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tasks', 'proj-1'] });
    },
  );

  it('refetches the cross-project load reads when a booking or roster row changes', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('roster_changed');

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['people-load'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['capacity-what-if'] });
  });

  it('invalidates dependencies as well as tasks on tasks_restructured', () => {
    // Ungroup deletes the wrapper's own dependency edges and structural undo restores
    // them (ADR-0880, #2974), so this event is the one member of the bulk-mutation
    // group that moves edges. Pinned separately so both the tasks and the
    // dependencies invalidations are asserted for this event.
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('tasks_restructured');
    flushDebounce();

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tasks', 'proj-1'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['dependencies', 'proj-1'] });
  });

  it('invalidates the product backlog and tasks on backlog_reranked', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('backlog_reranked');
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['product-backlog', 'proj-1'] });
    flushDebounce();
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tasks', 'proj-1'] });
  });

  it.each(['risk_created', 'risk_updated', 'risk_deleted', 'risks_imported'])(
    'invalidates the risks query on %s',
    (eventType) => {
      const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
      renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

      dispatch(eventType, { id: 'r1' });

      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['risks', 'proj-1'] });
    },
  );

  it('invalidates riskComments (not task-comments) on comment_created', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('comment_created', { id: 'c1' });

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['riskComments', 'proj-1'] });
  });

  it.each(['task_attachment_created', 'task_attachment_deleted'])(
    'invalidates the task-attachments query keyed by task_id on %s',
    (eventType) => {
      const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
      renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

      dispatch(eventType, { task_id: 'task-3' });

      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['task-attachments', 'task-3'] });
    },
  );

  it('does not invalidate task-attachments when the event omits task_id', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('task_attachment_created', {});

    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['task-attachments', undefined] });
  });

  it.each(['retro_item_created', 'retro_item_updated', 'retro_item_deleted', 'retro_item_moved'])(
    'invalidates open retro-board queries via predicate on %s',
    (eventType) => {
      const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
      renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

      dispatch(eventType, { retro_id: 'retro-1' });

      const predicateCall = invalidateSpy.mock.calls.find(
        ([arg]) => typeof (arg as { predicate?: unknown }).predicate === 'function',
      );
      expect(predicateCall).toBeDefined();
      const { predicate } = predicateCall![0] as unknown as {
        predicate: (q: { queryKey: readonly unknown[] }) => boolean;
      };
      // The retro board cache is ['sprint', <id>, 'retro-board'].
      expect(predicate({ queryKey: ['sprint', 's1', 'retro-board'] })).toBe(true);
      expect(predicate({ queryKey: ['sprint', 's1', 'burndown'] })).toBe(false);
    },
  );

  it.each(['assignment_created', 'assignment_updated', 'assignment_deleted', 'roster_changed'])(
    'coalesces a tasks invalidation on the resource event %s',
    (eventType) => {
      const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
      renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

      dispatch(eventType);
      flushDebounce();

      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tasks', 'proj-1'] });
    },
  );

  it('invalidates the program mention-group cache for a program-scoped mention_group_changed', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('mention_group_changed', { scope: 'program', program_id: 'prog-9' });

    // Program-scoped groups ride project channels but target the program cache —
    // never the project key, which would spuriously refetch an unrelated list.
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['program-mention-groups', 'prog-9'] });
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['mention-groups', 'proj-1'] });
  });

  it('invalidates the project mention-group cache for a project-scoped mention_group_changed', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('mention_group_changed', { scope: 'project' });

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['mention-groups', 'proj-1'] });
  });

  it('does nothing for a program-scoped mention_group_changed that omits program_id', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('mention_group_changed', { scope: 'program' });

    expect(invalidateSpy).not.toHaveBeenCalledWith({
      queryKey: ['program-mention-groups', undefined],
    });
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['mention-groups', 'proj-1'] });
  });

  // Reads the list through the real hook: asserting a key here once agreed with the handler
  // while neither matched the query.
  it.each(['board_view_created', 'board_view_updated', 'board_view_deleted'])(
    'rereads an open saved-view list on %s',
    async (eventType) => {
      vi.useRealTimers();
      apiGetMock.mockReset();
      apiGetMock.mockResolvedValue({ data: [] });
      renderHook(
        () => {
          useProjectWebSocket('proj-1');
          return useBoardSavedViews('proj-1');
        },
        { wrapper: makeWrapper(qc) },
      );
      const reads = () =>
        apiGetMock.mock.calls.filter(([url]) => url === '/projects/proj-1/board-views/').length;
      await waitFor(() => expect(reads()).toBe(1));

      dispatch(eventType);

      await waitFor(() => expect(reads()).toBe(2));
    },
  );

  it('invalidates boardConfig on board_config_updated', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('board_config_updated');

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['boardConfig', 'proj-1'] });
  });

  // #3773 — a second Owner/Admin with Project Settings → Guardrails open
  // concurrently must see the other's PATCH without a reload. Payload is
  // signal-only (policy id), so the handler always refetches unconditionally.
  it('invalidates guardrail-policy on guardrail_policy_updated', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('guardrail_policy_updated', { id: 'policy-1' });

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['guardrail-policy', 'proj-1'] });
  });

  it('actually matches the current project in the resync_required predicate', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    act(() => {
      MockWebSocket.instances[0].dispatch('message', {
        data: JSON.stringify({ event_type: 'resync_required', payload: {}, seq: null }),
      });
    });

    const predicateCall = invalidateSpy.mock.calls.find(
      ([arg]) => typeof (arg as { predicate?: unknown }).predicate === 'function',
    );
    expect(predicateCall).toBeDefined();
    const { predicate } = predicateCall![0] as unknown as {
      predicate: (q: { queryKey: readonly unknown[] }) => boolean;
    };
    // Any cache entry whose key includes the current project id is swept.
    expect(predicate({ queryKey: ['tasks', 'proj-1'] })).toBe(true);
    expect(predicate({ queryKey: ['tasks', 'other-proj'] })).toBe(false);
  });
});

// --- Connection-state machine (wsConnectionStore) side effects ------------
// The socket lifecycle callbacks drive the StatusBar connection pill (#643).
describe('useProjectWebSocket — connection-state lifecycle', () => {
  const originalWebSocket = globalThis.WebSocket;
  let qc: QueryClient;

  beforeEach(() => {
    vi.useFakeTimers();
    MockWebSocket.instances = [];
    // @ts-expect-error — overriding WebSocket for the test environment
    globalThis.WebSocket = MockWebSocket;
    act(() => {
      useAuthStore.setState({ accessToken: 'tok', isAuthenticated: true, sessionExpired: false });
      useWsConnectionStore.setState({ state: 'connecting', reconnectAttempts: 0 });
    });
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.WebSocket = originalWebSocket;
    act(() => {
      useAuthStore.setState({ accessToken: null, isAuthenticated: false, sessionExpired: false });
      useWsConnectionStore.setState({ state: 'connecting', reconnectAttempts: 0 });
    });
  });

  it('transitions to live when the socket open event fires', () => {
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    act(() => {
      MockWebSocket.instances[0].dispatch('open', {});
    });

    expect(useWsConnectionStore.getState().state).toBe('live');
    expect(useWsConnectionStore.getState().reconnectAttempts).toBe(0);
  });

  it('escalates reconnecting → stale over repeated retryable closes', () => {
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    // First retryable drop → reconnecting.
    act(() => {
      MockWebSocket.instances[0].dispatch('close', { code: 1006 });
    });
    expect(useWsConnectionStore.getState().state).toBe('reconnecting');

    // Drive the backoff reconnects and drop each socket again until STALE_AFTER_ATTEMPTS.
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    act(() => {
      MockWebSocket.instances[1].dispatch('close', { code: 1006 });
    });
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    act(() => {
      MockWebSocket.instances[2].dispatch('close', { code: 1006 });
    });

    expect(useWsConnectionStore.getState().state).toBe('stale');
  });

  it('resets the connection state to connecting when the effect tears down (project change)', () => {
    const { rerender } = renderHook(({ pid }) => useProjectWebSocket(pid), {
      wrapper: makeWrapper(qc),
      initialProps: { pid: 'proj-1' as string | null },
    });

    act(() => {
      MockWebSocket.instances[0].dispatch('open', {});
    });
    expect(useWsConnectionStore.getState().state).toBe('live');

    // Changing the projectId re-runs the effect: cleanup resets to 'connecting'.
    rerender({ pid: 'proj-2' });
    expect(useWsConnectionStore.getState().state).toBe('connecting');
  });

  it('does not open a socket when there is no accessToken', () => {
    act(() => {
      useAuthStore.setState({ accessToken: null, isAuthenticated: false });
    });
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    expect(MockWebSocket.instances.length).toBe(0);
  });

  it('does not open a socket when projectId is null', () => {
    renderHook(() => useProjectWebSocket(null), { wrapper: makeWrapper(qc) });

    expect(MockWebSocket.instances.length).toBe(0);
  });

  it('closes and removes the message listener on unmount', () => {
    const { unmount } = renderHook(() => useProjectWebSocket('proj-1'), {
      wrapper: makeWrapper(qc),
    });
    const socket = MockWebSocket.instances[0];

    unmount();

    expect(socket.close).toHaveBeenCalled();
    // A late message after unmount must be inert (listener removed).
    expect(() =>
      socket.dispatch('message', {
        data: JSON.stringify({ event_type: 'task_created', payload: { id: 't1' } }),
      }),
    ).not.toThrow();
  });

  it('ignores a malformed (non-JSON) frame without throwing', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    expect(() =>
      act(() => {
        MockWebSocket.instances[0].dispatch('message', { data: 'not json {' });
      }),
    ).not.toThrow();
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('ignores a retryable close that arrives after unmount', () => {
    const { unmount } = renderHook(() => useProjectWebSocket('proj-1'), {
      wrapper: makeWrapper(qc),
    });
    const socket = MockWebSocket.instances[0];
    unmount();
    act(() => {
      useWsConnectionStore.setState({ state: 'connecting', reconnectAttempts: 0 });
    });

    // The close listener is still attached, but the mountedRef guard makes it inert.
    act(() => {
      socket.dispatch('close', { code: 1006 });
    });
    // No reconnect scheduled, no escalation to reconnecting.
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(MockWebSocket.instances.length).toBe(1);
    expect(useWsConnectionStore.getState().state).toBe('connecting');
  });

  it('clears a pending coalesced invalidation timer on unmount without flushing it', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    const { unmount } = renderHook(() => useProjectWebSocket('proj-1'), {
      wrapper: makeWrapper(qc),
    });

    // Arm the trailing-debounce timer but unmount before it fires.
    act(() => {
      MockWebSocket.instances[0].dispatch('message', {
        data: JSON.stringify({ event_type: 'task_created', payload: { id: 't1' } }),
      });
    });
    unmount();
    act(() => {
      vi.advanceTimersByTime(1000);
    });

    // The pending tasks invalidation was dropped, not flushed after teardown.
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['tasks', 'proj-1'] });
  });
});

// --- Payload type-guard branches (null/absent id fields) ------------------
describe('useProjectWebSocket — payload type-guard branches', () => {
  const originalWebSocket = globalThis.WebSocket;
  let qc: QueryClient;

  function dispatch(eventType: string, payload: Record<string, unknown>) {
    act(() => {
      MockWebSocket.instances[0].dispatch('message', {
        data: JSON.stringify({ event_type: eventType, payload }),
      });
    });
  }

  function flushDebounce() {
    act(() => {
      vi.advanceTimersByTime(400);
    });
  }

  beforeEach(() => {
    vi.useFakeTimers();
    MockWebSocket.instances = [];
    // @ts-expect-error — overriding WebSocket for the test environment
    globalThis.WebSocket = MockWebSocket;
    act(() => {
      useAuthStore.setState({ accessToken: 'tok', isAuthenticated: true });
    });
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.WebSocket = originalWebSocket;
    act(() => {
      useAuthStore.setState({ accessToken: null, isAuthenticated: false });
    });
  });

  it('falls back to the project-wide task-history key when task_updated has no string id', () => {
    qc.setQueryData(['current-user'], { id: 'me' });
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    // id absent → taskId resolves to null → project-scoped history key.
    dispatch('task_updated', { actor_id: 'someone-else', version: 3 });
    flushDebounce();

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['task-history', 'proj-1'] });
  });

  it('falls back to the project-wide task-history key when task_created has no string id', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('task_created', {});
    flushDebounce();

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['task-history', 'proj-1'] });
  });

  it('still invalidates members but skips the self-role toast when member event has no user_id', () => {
    qc.setQueryData(['current-user'], { id: 'me' });
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    // user_id absent → affectedUserId null branch: no toast, but members refresh.
    dispatch('member_role_changed', { membership_id: 'm1' });

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['members', 'proj-1'] });
    expect(toastMock.info).not.toHaveBeenCalled();
  });

  it('invokes the burndown fallback predicate on sprint_scope_changed with no sprint_id', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('sprint_scope_changed', {});

    const predicateCall = invalidateSpy.mock.calls.find(
      ([arg]) => typeof (arg as { predicate?: unknown }).predicate === 'function',
    );
    const { predicate } = predicateCall![0] as unknown as {
      predicate: (q: { queryKey: readonly unknown[] }) => boolean;
    };
    expect(predicate({ queryKey: ['sprint', 's1', 'burndown'] })).toBe(true);
    expect(predicate({ queryKey: ['sprint', 's1', 'retro'] })).toBe(false);
  });

  it('invokes the outcome fallback predicate on a review-curation event with no sprint_id', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('review_note_set', {});

    const predicateCall = invalidateSpy.mock.calls.find(
      ([arg]) => typeof (arg as { predicate?: unknown }).predicate === 'function',
    );
    const { predicate } = predicateCall![0] as unknown as {
      predicate: (q: { queryKey: readonly unknown[] }) => boolean;
    };
    expect(predicate({ queryKey: ['sprint', 's1', 'outcome'] })).toBe(true);
    expect(predicate({ queryKey: ['sprint', 's1', 'burndown'] })).toBe(false);
  });
});

// --- Ticket-mint failure path (ADR-0141) ----------------------------------
// fetchWsTicket() is called on every (re)connect. When the mint rejects, the
// hook must NOT retry into a void if the session expired (mark failed, stop);
// otherwise it treats the failure like a transient drop (mark disconnected +
// schedule a backoff reconnect). This exercises the .catch() branch that the
// synchronous-resolve mock in the other suites never reaches (lines 882-891).
describe('useProjectWebSocket — ticket-mint failure path (ADR-0141)', () => {
  const originalWebSocket = globalThis.WebSocket;
  let qc: QueryClient;

  beforeEach(() => {
    vi.useFakeTimers();
    MockWebSocket.instances = [];
    wsTicketControl.mode = 'reject';
    // @ts-expect-error — overriding WebSocket for the test environment
    globalThis.WebSocket = MockWebSocket;
    act(() => {
      useAuthStore.setState({ accessToken: 'tok', isAuthenticated: true, sessionExpired: false });
      useWsConnectionStore.setState({ state: 'connecting', reconnectAttempts: 0 });
    });
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.WebSocket = originalWebSocket;
    wsTicketControl.mode = 'success';
    act(() => {
      useAuthStore.setState({ accessToken: null, isAuthenticated: false, sessionExpired: false });
      useWsConnectionStore.setState({ state: 'connecting', reconnectAttempts: 0 });
    });
  });

  it('opens no socket and marks the connection reconnecting when the mint fails and the session is live', () => {
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    // The mint rejected before openSocket, so no WebSocket was constructed.
    expect(MockWebSocket.instances.length).toBe(0);
    // A live-session mint failure is treated as a transient drop.
    expect(useWsConnectionStore.getState().state).toBe('reconnecting');
    expect(useWsConnectionStore.getState().reconnectAttempts).toBe(1);
  });

  it('jitters the reconnect delay inside a window that doubles per attempt (#4606)', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });
    expect(useWsConnectionStore.getState().reconnectAttempts).toBe(1);

    // Window 1 s x 0.5 = 500 ms.
    act(() => {
      vi.advanceTimersByTime(499);
    });
    expect(useWsConnectionStore.getState().reconnectAttempts).toBe(1);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(useWsConnectionStore.getState().reconnectAttempts).toBe(2);

    // Window doubled to 2 s x 0.5 = 1000 ms.
    act(() => {
      vi.advanceTimersByTime(999);
    });
    expect(useWsConnectionStore.getState().reconnectAttempts).toBe(2);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(useWsConnectionStore.getState().reconnectAttempts).toBe(3);
  });

  it('schedules a backoff reconnect that re-attempts the mint on a live-session failure', () => {
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    expect(useWsConnectionStore.getState().reconnectAttempts).toBe(1);

    // Advancing past the first backoff window fires scheduleReconnect → connect()
    // again; the mint rejects again, incrementing the attempt counter.
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(useWsConnectionStore.getState().reconnectAttempts).toBe(2);

    // A third failed attempt escalates reconnecting → stale (STALE_AFTER_ATTEMPTS).
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(useWsConnectionStore.getState().reconnectAttempts).toBe(3);
    expect(useWsConnectionStore.getState().state).toBe('stale');
    // Still no socket ever opened — every mint rejected.
    expect(MockWebSocket.instances.length).toBe(0);
  });

  it('marks the connection failed (no reconnect) when the mint fails because the session expired', () => {
    act(() => {
      useAuthStore.setState({ sessionExpired: true });
    });
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    // An expired-session mint failure is terminal: mark failed, do not retry.
    expect(useWsConnectionStore.getState().state).toBe('failed');

    // No backoff reconnect was scheduled — advancing time does not re-attempt.
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(useWsConnectionStore.getState().state).toBe('failed');
    expect(MockWebSocket.instances.length).toBe(0);
  });

  it('recovers and opens a socket once the mint starts succeeding again after a failure', () => {
    const { rerender } = renderHook(({ pid }) => useProjectWebSocket(pid), {
      wrapper: makeWrapper(qc),
      initialProps: { pid: 'proj-1' as string | null },
    });
    // First mount: mint rejected, no socket, reconnecting.
    expect(MockWebSocket.instances.length).toBe(0);
    expect(useWsConnectionStore.getState().state).toBe('reconnecting');

    // The mint recovers; a project change re-runs the effect and connects cleanly.
    wsTicketControl.mode = 'success';
    rerender({ pid: 'proj-2' });

    expect(MockWebSocket.instances.length).toBe(1);
    expect(MockWebSocket.instances[0].url).toContain('/ws/v1/projects/proj-2/');
    expect(MockWebSocket.instances[0].url).toContain('ticket=test-ticket');
  });
});

describe('useProjectWebSocket — async import failure surfacing (#2151)', () => {
  const originalWebSocket = globalThis.WebSocket;
  let qc: QueryClient;

  beforeEach(() => {
    MockWebSocket.instances = [];
    wsTicketControl.mode = 'success';
    toastMock.error.mockClear();
    // @ts-expect-error — overriding WebSocket for the test environment
    globalThis.WebSocket = MockWebSocket;
    act(() => {
      useAuthStore.setState({ accessToken: 'tok-abc', isAuthenticated: true });
      useTaskRunStore.setState({ runs: {} });
    });
    qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
  });

  afterEach(() => {
    globalThis.WebSocket = originalWebSocket;
    act(() => {
      useAuthStore.setState({ accessToken: null, isAuthenticated: false });
      useTaskRunStore.setState({ runs: {} });
    });
  });

  function dispatchFailed(taskRunId: string) {
    act(() => {
      MockWebSocket.instances[0].dispatch('message', {
        data: JSON.stringify({
          event_type: 'task_run_failed',
          payload: { task_run_id: taskRunId, error_detail: 'worker exploded' },
        }),
      });
    });
  }

  function seedRun(taskRunId: string, taskName: string) {
    act(() => {
      useTaskRunStore.getState().addRun({
        taskRunId,
        taskName,
        projectId: 'proj-1',
        pct: 50,
        msg: '',
        status: 'running',
      });
    });
  }

  it('toasts when an async MS Project import run fails', () => {
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });
    seedRun('run-imp', 'import.msproject');

    dispatchFailed('run-imp');

    expect(toastMock.error).toHaveBeenCalledWith(
      'Import failed — see recent imports on the project Overview.',
    );
  });

  it('toasts for any import.* run (e.g. Jira import)', () => {
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });
    seedRun('run-jira', 'import.jira');

    dispatchFailed('run-jira');

    expect(toastMock.error).toHaveBeenCalledTimes(1);
  });

  it('does NOT toast an import failure for a scheduling recalc run', () => {
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });
    seedRun('run-cpm', 'scheduling.recalculate');

    dispatchFailed('run-cpm');

    expect(toastMock.error).not.toHaveBeenCalled();
  });
});

// --- Payload guards on the per-entity invalidation handlers ---------------
// Every task_-scoped handler keys its invalidation off a `task_id` read straight
// off the wire. A frame that omits it (or ships a non-string) must not invalidate
// a bogus ['<key>', undefined] entry — the sibling project-wide refresh still runs.
describe('useProjectWebSocket — missing task_id guards', () => {
  const originalWebSocket = globalThis.WebSocket;
  let qc: QueryClient;

  function dispatch(eventType: string, payload: Record<string, unknown>) {
    act(() => {
      MockWebSocket.instances[0].dispatch('message', {
        data: JSON.stringify({ event_type: eventType, payload }),
      });
    });
  }

  function flushDebounce() {
    act(() => {
      vi.advanceTimersByTime(400);
    });
  }

  function keysInvalidated(calls: unknown[][], head: string): unknown[][] {
    return calls.filter((call) => {
      const arg = call[0] as { queryKey?: unknown[] } | undefined;
      return Array.isArray(arg?.queryKey) && arg.queryKey[0] === head;
    });
  }

  beforeEach(() => {
    vi.useFakeTimers();
    MockWebSocket.instances = [];
    wsTicketControl.mode = 'success';
    // @ts-expect-error — overriding WebSocket for the test environment
    globalThis.WebSocket = MockWebSocket;
    act(() => {
      useAuthStore.setState({ accessToken: 'tok', isAuthenticated: true });
    });
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.WebSocket = originalWebSocket;
    act(() => {
      useAuthStore.setState({ accessToken: null, isAuthenticated: false });
    });
  });

  it('skips the per-task comment refresh but still refreshes the feed when task_id is absent', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('task_comment_created', { comment_id: 'c1' });
    flushDebounce();

    expect(keysInvalidated(invalidateSpy.mock.calls, 'task-comments')).toHaveLength(0);
    // The board activity feed is task-agnostic, so it still refetches.
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['board-activity', 'proj-1'] });
  });

  it('ignores a non-string task_id on a task-comment event', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('task_comment_updated', { task_id: 42 });

    expect(keysInvalidated(invalidateSpy.mock.calls, 'task-comments')).toHaveLength(0);
  });

  it('skips the per-task notes refresh but still refreshes tasks when task_id is absent', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('task_note_created', { id: 'note-1' });
    flushDebounce();

    expect(keysInvalidated(invalidateSpy.mock.calls, 'task-notes')).toHaveLength(0);
    // latest_note_at is annotated on the task serializer, so the list still refreshes.
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tasks', 'proj-1'] });
  });

  it('coalesces a burst of task_note events into one debounced tasks refetch (#1537)', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('task_note_created', { id: 'n1', task_id: 'task-1' });
    dispatch('task_note_updated', { id: 'n1', task_id: 'task-1' });
    dispatch('task_note_pinned', { id: 'n2', task_id: 'task-2' });

    // Per-task notes refresh immediately; the heavy tasks list has not fired yet.
    expect(keysInvalidated(invalidateSpy.mock.calls, 'task-notes')).toHaveLength(3);
    expect(keysInvalidated(invalidateSpy.mock.calls, 'tasks')).toHaveLength(0);

    flushDebounce();

    expect(keysInvalidated(invalidateSpy.mock.calls, 'tasks')).toHaveLength(1);
  });

  it('does nothing for a task-link event with no task_id', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('task_link_created', { id: 'link-1' });
    flushDebounce();

    expect(keysInvalidated(invalidateSpy.mock.calls, 'task-links')).toHaveLength(0);
  });
});

// --- task_dates_updated: the no-op shapes (ADR-0091) ----------------------
describe('useProjectWebSocket — task_dates_updated no-op payloads', () => {
  const originalWebSocket = globalThis.WebSocket;
  let qc: QueryClient;

  const SEEDED = [
    {
      id: 't1',
      name: 'Alpha',
      start: '2026-10-05',
      finish: '2026-10-15',
      duration: 10,
      isCritical: false,
      totalFloat: 5,
      plannedStart: null,
      isSummary: false,
      progress: 0,
      status: 'NOT_STARTED',
    },
  ] as unknown as Task[];

  function dispatch(payload: Record<string, unknown>) {
    act(() => {
      MockWebSocket.instances[0].dispatch('message', {
        data: JSON.stringify({ event_type: 'task_dates_updated', payload }),
      });
    });
  }

  beforeEach(() => {
    vi.useFakeTimers();
    MockWebSocket.instances = [];
    wsTicketControl.mode = 'success';
    // @ts-expect-error — overriding WebSocket for the test environment
    globalThis.WebSocket = MockWebSocket;
    act(() => {
      useAuthStore.setState({ accessToken: 'tok', isAuthenticated: true });
    });
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(['tasks', 'proj-1'], SEEDED);
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.WebSocket = originalWebSocket;
    act(() => {
      useAuthStore.setState({ accessToken: null, isAuthenticated: false });
    });
  });

  it('leaves the cache untouched when the frame is neither truncated nor a task list', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch({ count: 0 });
    act(() => {
      vi.advanceTimersByTime(400);
    });

    // Same array identity — no splice ran, so no consumer re-renders.
    expect(qc.getQueryData(['tasks', 'proj-1'])).toBe(SEEDED);
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['tasks', 'proj-1'] });
  });

  it('leaves the cache untouched for an empty delta list', () => {
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch({ count: 0, tasks: [] });

    expect(qc.getQueryData(['tasks', 'proj-1'])).toBe(SEEDED);
  });

  it('leaves the cache untouched when truncated is falsy and tasks is not an array', () => {
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch({ truncated: false, tasks: null });

    expect(qc.getQueryData(['tasks', 'proj-1'])).toBe(SEEDED);
  });

  it('invalidates the tasks query for a truncated replay-shaped frame (#4097)', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    // The shape a replayed frame takes once its delta list exceeded the bound: no
    // per-task rows, just the count and the truncated flag.
    dispatch({ truncated: true, count: 3 });
    act(() => {
      vi.advanceTimersByTime(400);
    });

    expect(invalidateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: ['tasks', 'proj-1'] }),
    );
  });
});

// --- Reconnect guards that fire after teardown ----------------------------
// Two retryable closes on the same socket arm two backoff timers; stop() only
// clears the most recent one, so the orphaned timer still fires after teardown.
// The guards inside connect() are what keep that from opening a zombie socket.
describe('useProjectWebSocket — connect() guards on a late reconnect', () => {
  const originalWebSocket = globalThis.WebSocket;
  let qc: QueryClient;

  beforeEach(() => {
    vi.useFakeTimers();
    MockWebSocket.instances = [];
    wsTicketControl.mode = 'success';
    // @ts-expect-error — overriding WebSocket for the test environment
    globalThis.WebSocket = MockWebSocket;
    act(() => {
      useAuthStore.setState({ accessToken: 'tok', isAuthenticated: true, sessionExpired: false });
      useWsConnectionStore.setState({ state: 'connecting', reconnectAttempts: 0 });
    });
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.WebSocket = originalWebSocket;
    act(() => {
      useAuthStore.setState({ accessToken: null, isAuthenticated: false, sessionExpired: false });
      useWsConnectionStore.setState({ state: 'connecting', reconnectAttempts: 0 });
    });
  });

  /** Arm two backoff timers so one survives the controller's stop(). */
  function armOrphanedRetry() {
    act(() => {
      MockWebSocket.instances[0].dispatch('close', { code: 1006 });
    });
    act(() => {
      MockWebSocket.instances[0].dispatch('close', { code: 1006 });
    });
  }

  it('opens no socket when an orphaned backoff timer fires after unmount', () => {
    const { unmount } = renderHook(() => useProjectWebSocket('proj-1'), {
      wrapper: makeWrapper(qc),
    });
    armOrphanedRetry();

    unmount();
    act(() => {
      vi.advanceTimersByTime(10_000);
    });

    // The mountedRef guard makes the late retry inert — no zombie connection.
    expect(MockWebSocket.instances.length).toBe(1);
  });

  it('opens no socket when the token is gone by the time the retry fires', () => {
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });
    armOrphanedRetry();

    // Signing out re-runs the effect (which returns early) but leaves the
    // component mounted, so the orphaned timer still fires with a null token.
    act(() => {
      useAuthStore.setState({ accessToken: null, isAuthenticated: false });
    });
    act(() => {
      vi.advanceTimersByTime(10_000);
    });

    expect(MockWebSocket.instances.length).toBe(1);
  });
});

// --- Guards that run after the ticket round-trip (ADR-0141) ---------------
describe('useProjectWebSocket — ticket settles after teardown', () => {
  const originalWebSocket = globalThis.WebSocket;
  let qc: QueryClient;

  beforeEach(() => {
    vi.useFakeTimers();
    MockWebSocket.instances = [];
    wsTicketControl.mode = 'defer';
    wsTicketControl.deferredResolve = null;
    wsTicketControl.deferredReject = null;
    // @ts-expect-error — overriding WebSocket for the test environment
    globalThis.WebSocket = MockWebSocket;
    act(() => {
      useAuthStore.setState({ accessToken: 'tok', isAuthenticated: true, sessionExpired: false });
      useWsConnectionStore.setState({ state: 'connecting', reconnectAttempts: 0 });
    });
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.WebSocket = originalWebSocket;
    wsTicketControl.mode = 'success';
    wsTicketControl.deferredResolve = null;
    wsTicketControl.deferredReject = null;
    act(() => {
      useAuthStore.setState({ accessToken: null, isAuthenticated: false, sessionExpired: false });
      useWsConnectionStore.setState({ state: 'connecting', reconnectAttempts: 0 });
    });
  });

  it('does not open a socket when the mint resolves after unmount', () => {
    const { unmount } = renderHook(() => useProjectWebSocket('proj-1'), {
      wrapper: makeWrapper(qc),
    });
    // The mint is still in flight, so nothing has been opened yet.
    expect(MockWebSocket.instances.length).toBe(0);
    const resolve = wsTicketControl.deferredResolve;

    unmount();
    act(() => {
      resolve?.('late-ticket');
    });

    expect(MockWebSocket.instances.length).toBe(0);
  });

  it('does not open a socket for a ticket minted for a project the user has left', () => {
    const { rerender } = renderHook(({ pid }) => useProjectWebSocket(pid), {
      wrapper: makeWrapper(qc),
      initialProps: { pid: 'proj-1' as string | null },
    });
    const staleResolve = wsTicketControl.deferredResolve;

    // Navigating to another project re-runs the effect and starts a second mint.
    rerender({ pid: 'proj-2' });
    act(() => {
      staleResolve?.('stale-ticket');
    });
    expect(MockWebSocket.instances.length).toBe(0);

    // The in-flight mint for the *current* project still opens normally.
    act(() => {
      wsTicketControl.deferredResolve?.('fresh-ticket');
    });
    expect(MockWebSocket.instances.length).toBe(1);
    expect(MockWebSocket.instances[0].url).toContain('/ws/v1/projects/proj-2/');
    expect(MockWebSocket.instances[0].url).toContain('ticket=fresh-ticket');
  });

  it('does not schedule a reconnect when the mint rejects after unmount', () => {
    const { unmount } = renderHook(() => useProjectWebSocket('proj-1'), {
      wrapper: makeWrapper(qc),
    });
    const reject = wsTicketControl.deferredReject;

    unmount();
    act(() => {
      reject?.(new Error('mint failed'));
    });

    // Teardown left the pill idle; a post-unmount failure must not escalate it
    // to reconnecting, nor arm a backoff retry.
    expect(useWsConnectionStore.getState().state).toBe('connecting');
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(MockWebSocket.instances.length).toBe(0);
  });
});

// --- Secure-origin socket scheme -----------------------------------------
// WS_BASE is derived once at module load, so the https → wss mapping can only be
// exercised by re-importing the module against a stubbed location. Only `src/`
// modules are reset (node_modules stay externalized), so React and TanStack Query
// remain a single shared instance and the provider context still resolves.
describe('useProjectWebSocket — secure-origin scheme', () => {
  const originalWebSocket = globalThis.WebSocket;

  afterEach(() => {
    globalThis.WebSocket = originalWebSocket;
    vi.resetModules();
  });

  it('opens wss:// when the page itself is served over https', async () => {
    const realLocation = window.location;
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { protocol: 'https:', host: 'app.example.test' },
    });
    MockWebSocket.instances = [];
    // @ts-expect-error — overriding WebSocket for the test environment
    globalThis.WebSocket = MockWebSocket;
    vi.resetModules();
    try {
      const freshHook = await import('./useProjectWebSocket');
      const freshAuth = await import('@/stores/authStore');
      act(() => {
        freshAuth.useAuthStore.setState({ accessToken: 'tok', isAuthenticated: true });
      });
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      renderHook(() => freshHook.useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

      expect(MockWebSocket.instances[0].url).toContain('wss://app.example.test/ws/v1/projects/');
    } finally {
      Object.defineProperty(window, 'location', { configurable: true, value: realLocation });
    }
  });
});

// ---------------------------------------------------------------------------
// Overview rollups — the page whose whole job is to be current (#2912)
// ---------------------------------------------------------------------------

describe('useProjectWebSocket — Overview rollup invalidation (#2912)', () => {
  const originalWebSocket = globalThis.WebSocket;
  let qc: QueryClient;

  // The server-computed keys the Overview page reads. `monte-carlo-latest` was
  // deliberately absent until #3140, on the grounds that a task edit would re-fetch an
  // identical row; the payload now carries a per-response staleness discriminant, so
  // the row differs and the forecast bar's Rerun action depends on it being refreshed.
  const OVERVIEW_KEYS = [
    'project-overview',
    'project-cost',
    'project-attention',
    'project-my-tasks',
    'cp-tasks',
    'monte-carlo-latest',
  ] as const;

  beforeEach(() => {
    vi.useFakeTimers();
    MockWebSocket.instances = [];
    // @ts-expect-error — overriding WebSocket for the test environment
    globalThis.WebSocket = MockWebSocket;
    act(() => {
      useAuthStore.setState({ accessToken: 'tok-abc', isAuthenticated: true });
    });
    qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.WebSocket = originalWebSocket;
    act(() => {
      useAuthStore.setState({ accessToken: null, isAuthenticated: false });
    });
  });

  function dispatch(eventType: string, payload: Record<string, unknown> = { id: 'task-1' }) {
    act(() => {
      MockWebSocket.instances[0].dispatch('message', {
        data: JSON.stringify({ event_type: eventType, payload }),
      });
    });
  }

  function flushDebounce() {
    act(() => {
      vi.advanceTimersByTime(400);
    });
  }

  function expectOverviewInvalidated(spy: ReturnType<typeof vi.spyOn>) {
    for (const key of OVERVIEW_KEYS) {
      expect(spy).toHaveBeenCalledWith({ queryKey: [key, 'proj-1'] });
    }
  }

  it.each([
    'task_created',
    'task_deleted',
    'task_restored',
    'tasks_restructured',
    'dependency_created',
    'dependency_deleted',
    'dependency_bulk_created',
    'dependencies_bulk_created',
  ])('refreshes the Overview rollups on %s', (eventType) => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch(eventType);
    flushDebounce();

    expectOverviewInvalidated(invalidateSpy);
  });

  it('refreshes cost and the Overview on assignment_created (#5103)', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('assignment_created');
    flushDebounce();

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['project-cost', 'proj-1'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['project-overview', 'proj-1'] });
  });

  it('refreshes the Overview rollups when a CPM recompute lands', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    // The task_dates_updated delta splices moved rows into the tasks cache in place
    // (ADR-0091) and never refetches. The aggregates are server-computed, so the
    // splice cannot maintain them — this is the "stale critical path after a CPM run"
    // half of #2912.
    dispatch('task_dates_updated', { tasks: [], truncated: false });
    flushDebounce();

    expectOverviewInvalidated(invalidateSpy);
  });

  it('refreshes both project forecasts once per CPM burst (#5134)', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });
    const calls = (read: string) =>
      invalidateSpy.mock.calls.filter(
        ([filters]) =>
          JSON.stringify(filters?.queryKey) === JSON.stringify(['project', 'proj-1', read]),
      ).length;

    for (let i = 0; i < 3; i++) dispatch('task_dates_updated', { tasks: [], truncated: false });
    expect(calls('forecast')).toBe(0);
    flushDebounce();

    expect(calls('forecast')).toBe(1);
    expect(calls('sprint-forecast')).toBe(1);
  });

  it('marks the baseline moves stale, and only those, after a CPM recompute (#5134)', () => {
    const moves = ['baselines', 'proj-1', 'b1', 'variance', 'moves', 1];
    const others = [
      ['baselines', 'proj-1', 'b1', 'variance', 5],
      ['baselines', 'proj-1'],
      ['baselines', 'proj-2', 'b1', 'variance', 'moves', 1],
    ];
    for (const key of [moves, ...others]) qc.setQueryData(key, {});
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('task_dates_updated', { tasks: [], truncated: false });

    expect(qc.getQueryState(moves)?.isInvalidated).toBe(true);
    for (const key of others) expect(qc.getQueryState(key)?.isInvalidated).toBe(false);
  });

  it('does not fetch the baseline moves on the event itself: the chart debounces (#5134)', () => {
    const read = vi.fn(() => Promise.resolve({}));
    const queryKey = ['baselines', 'proj-1', 'b1', 'variance', 'moves', 1];
    qc.setQueryData(queryKey, {});
    renderHook(
      () => {
        useQuery({ queryKey, queryFn: read, staleTime: 60_000 });
        useProjectWebSocket('proj-1');
      },
      { wrapper: makeWrapper(qc) },
    );

    for (let i = 0; i < 3; i++) dispatch('task_dates_updated', { tasks: [], truncated: false });

    expect(read).not.toHaveBeenCalled();
    expect(qc.getQueryState(queryKey)?.isInvalidated).toBe(true);
  });

  it('refreshes the Overview rollups on a collaborator task_updated', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('task_updated', { id: 'task-1', actor_id: 'someone-else', version: 2 });
    flushDebounce();

    expectOverviewInvalidated(invalidateSpy);
  });

  it('refreshes the Overview rollups on the editor own edit, unlike the tasks cache', () => {
    // ADR-0152 suppresses the tasks refetch for a self-echo because the originating
    // client already applied an optimistic update. No client optimistically computes a
    // server-side rollup, so suppressing these too would leave the *editor's* own
    // health chip and critical path stale — the same defect, one user over.
    qc.setQueryData(['current-user'], { id: 'user-me' });
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('task_updated', { id: 'task-1', actor_id: 'user-me', version: 2 });
    flushDebounce();

    expectOverviewInvalidated(invalidateSpy);
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['tasks', 'proj-1'] });
  });

  it('coalesces a burst into one invalidation per key', () => {
    // The rollups are the most expensive reads on the page, and a paste-many or a CPM
    // cascade emits dozens of events. Routing them through scheduleInvalidate rather
    // than invalidating inline is what keeps that a single refetch.
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    for (let i = 0; i < 5; i += 1) dispatch('task_created', { id: `task-${i}` });
    flushDebounce();

    const overviewCalls = invalidateSpy.mock.calls.filter(
      ([arg]) =>
        Array.isArray((arg as { queryKey?: unknown[] }).queryKey) &&
        (arg as { queryKey: unknown[] }).queryKey[0] === 'project-overview',
    );
    expect(overviewCalls).toHaveLength(1);
  });

  it('invalidates monte-carlo-latest, whose staleness verdict every event moves (#3140)', () => {
    // The inverse of the pin this replaces. Until #3140 the forecast payload was a
    // function of the last simulation alone, so refetching it on a task edit returned
    // an identical row. It is now also a function of the project's live sync version
    // and last recalc, and the forecast bar gates its Rerun *action* on that field —
    // so NOT invalidating here is the difference between the user having the recompute
    // affordance after an edit and not having it.
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('task_created');
    flushDebounce();

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['monte-carlo-latest', 'proj-1'] });
  });

  it("invalidates monte-carlo-latest on the EDITOR's own edit too, not just a collaborator's", () => {
    // Web rule 331(a): self-echo suppression exists because the editing client already
    // applied its own row change optimistically. Nobody optimistically recomputes a
    // server-side classification, so suppressing it here would leave the editor's own
    // Rerun button missing after their own edit — the defect surviving its fix and
    // moving one user over.
    qc.setQueryData(['current-user'], { id: 'me' });
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('task_updated', { id: 'task-1', actor_id: 'me', version: 5 });
    flushDebounce();

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['monte-carlo-latest', 'proj-1'] });
  });
});

// #3771/#3772/#3774 — three backend-correct, frontend-absent WS events: the
// signal-privacy ceiling-voting family, the velocity-suggestion settlement
// pair, and the task-relation lifecycle. All three previously had zero
// registration in useProjectWebSocket.ts, so a peer's vote/accept/edit never
// reached an open panel until a manual reload.
describe('useProjectWebSocket — signal-privacy, velocity-suggestion, task-relation handlers (#3771/#3772/#3774)', () => {
  const originalWebSocket = globalThis.WebSocket;
  let qc: QueryClient;

  beforeEach(() => {
    vi.useFakeTimers();
    MockWebSocket.instances = [];
    // @ts-expect-error — overriding WebSocket for the test environment
    globalThis.WebSocket = MockWebSocket;
    act(() => {
      useAuthStore.setState({
        accessToken: 'tok-abc',
        isAuthenticated: true,
      });
    });
    qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.WebSocket = originalWebSocket;
    act(() => {
      useAuthStore.setState({
        accessToken: null,
        isAuthenticated: false,
      });
    });
  });

  function dispatch(eventType: string, payload: Record<string, unknown>) {
    act(() => {
      MockWebSocket.instances[0].dispatch('message', {
        data: JSON.stringify({ event_type: eventType, payload }),
      });
    });
  }

  function findPredicateCall(invalidateSpy: { mock: { calls: unknown[][] } }) {
    const call = invalidateSpy.mock.calls.find(
      (c) => typeof (c[0] as { predicate?: unknown } | undefined)?.predicate === 'function',
    );
    expect(call).toBeDefined();
    return (call![0] as { predicate: (q: { queryKey: readonly unknown[] }) => boolean }).predicate;
  }

  // --- #3771: signal-privacy ceiling voting ---
  it.each(['signal_privacy_changed', 'signal_ceiling_proposal_changed'])(
    'invalidates signal-privacy and ceiling-proposals on %s',
    (eventType) => {
      const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
      renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

      dispatch(eventType, { id: 'proj-1', signal_key: 'velocity', status: 'ratified' });

      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['signal-privacy', 'proj-1'] });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['ceiling-proposals', 'proj-1'] });
    },
  );

  it('invalidates ceiling-proposals and signal-privacy on signal_ceiling_vote_cast', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('signal_ceiling_vote_cast', { id: 'proposal-1', signal_key: 'velocity' });

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['ceiling-proposals', 'proj-1'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['signal-privacy', 'proj-1'] });
  });

  // --- #4283: Decisions-view oversight-visibility consent ---
  it.each(['decision_policy_changed', 'decisions_policy_changed'])(
    'invalidates decisions-policy, but not the decisions list, on %s',
    (eventType) => {
      // decisions-policy is what OversightConsentControl reads, so a Member+ peer's
      // control stays in sync with another admin's toggle. The decisions LIST is
      // deliberately NOT invalidated here: ProjectConsumer.connect() closes with
      // 4003 for any role below Member, and can_read_decisions gates oversight_visible
      // on exactly those same below-Member roles — so every socket that can receive
      // this event is already Member+, for whom the list read already succeeds
      // unconditionally regardless of oversight_visible. An oversight reader (below
      // Member) is never connected to this socket and sees the change on next load,
      // not live. (An earlier round of this fix added a ['decisions', id]
      // invalidation on a false premise that it would unlock such a reader live;
      // removed once that premise was verified false — completeness-check round 2.)
      const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
      renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

      dispatch(eventType, { id: 'proj-1', oversight_visible: true });

      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['decisions-policy', 'proj-1'] });
      expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['decisions', 'proj-1'] });
    },
  );

  // --- #3772: velocity-suggestion settlement ---
  it.each(['velocity_suggestion_accepted', 'velocity_suggestion_dismissed'])(
    'invalidates every velocity-suggestions query and the sprint backlog on %s',
    (eventType) => {
      const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
      renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

      // The broadcast payload is {id: suggestion_id} only — no task_id — so the
      // handler cannot target one ['velocity-suggestions', taskId] key and must
      // sweep every velocity-suggestions query (task-scoped banners AND the
      // project-wide pending list) via predicate.
      dispatch(eventType, { id: 'sugg-1' });

      const predicate = findPredicateCall(invalidateSpy);
      expect(predicate({ queryKey: ['velocity-suggestions', 'task-9'] })).toBe(true);
      expect(predicate({ queryKey: ['velocity-suggestions', 'pending'] })).toBe(true);
      expect(predicate({ queryKey: ['tasks', 'proj-1'] })).toBe(false);

      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['sprint-backlog', 'proj-1'] });
    },
  );

  // --- #2847: label catalog, sprint backlog rerank, project restore ---
  function flushCoalesced() {
    act(() => {
      vi.advanceTimersByTime(400); // the trailing scheduleInvalidate debounce window
    });
  }

  it('refreshes only the label catalog on label_created', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('label_created', { id: 'lbl-1' });
    flushCoalesced();

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['labels', 'proj-1'] });
    // A new label sits on no task yet, so no task row's chips can have changed.
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['tasks', 'proj-1'] });
  });

  it.each(['label_updated', 'label_deleted'])(
    'refreshes the label catalog and the task chips on %s',
    (eventType) => {
      const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
      renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

      dispatch(eventType, { id: 'lbl-1' });
      flushCoalesced();

      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['labels', 'proj-1'] });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tasks', 'proj-1'] });
    },
  );

  it('refreshes the named sprint backlog and the tasks cache on sprint_reranked', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('sprint_reranked', { id: 'spr-1', sprint_id: 'spr-1', project_id: 'proj-1' });
    flushCoalesced();

    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['sprint-backlog', 'proj-1', 'spr-1'],
    });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tasks', 'proj-1'] });
  });

  it('falls back to every sprint backlog of the project when sprint_reranked names no sprint', () => {
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

    dispatch('sprint_reranked', {});

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['sprint-backlog', 'proj-1'] });
  });

  // --- #3774: task-relation lifecycle ---
  it.each(['task_relation_created', 'task_relation_updated', 'task_relation_deleted'])(
    'invalidates every mounted task-relations query on %s',
    (eventType) => {
      const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
      renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });

      // The broadcast payload is {id: relation_id} only — neither the source nor
      // target task id — so the handler cannot target one ['task-relations',
      // taskId] key and must sweep every mounted relations query via predicate.
      dispatch(eventType, { id: 'rel-1' });

      const predicate = findPredicateCall(invalidateSpy);
      expect(predicate({ queryKey: ['task-relations', 'task-9'] })).toBe(true);
      expect(predicate({ queryKey: ['task-links', 'task-9'] })).toBe(false);
    },
  );
});

// --- #4422: a stopped controller must stay inert ---------------------------
// The effect cleanup flips the shared `mountedRef` false and the next run flips it
// back true synchronously, so the old socket's asynchronous `close` used to pass
// that guard and the *stopped* controller scheduled a reconnect, sharing the live
// cursor. The per-controller `stopped` flag is what makes it inert.
describe('useProjectWebSocket — stopped controller is inert (#4422)', () => {
  const originalWebSocket = globalThis.WebSocket;
  let qc: QueryClient;

  beforeEach(() => {
    vi.useFakeTimers();
    MockWebSocket.instances = [];
    wsTicketControl.mode = 'success';
    // @ts-expect-error — overriding WebSocket for the test environment
    globalThis.WebSocket = MockWebSocket;
    act(() => {
      useAuthStore.setState({ accessToken: 'tok', isAuthenticated: true, sessionExpired: false });
      useWsConnectionStore.setState({ state: 'connecting', reconnectAttempts: 0 });
    });
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.WebSocket = originalWebSocket;
    act(() => {
      useAuthStore.setState({ accessToken: null, isAuthenticated: false, sessionExpired: false });
      useWsConnectionStore.setState({ state: 'connecting', reconnectAttempts: 0 });
    });
  });

  const seqFrame = (seq: number) => ({
    data: JSON.stringify({ event_type: 'task_updated', seq, payload: { id: 't1' } }),
  });

  it('a late close on the old socket after a token change schedules no reconnect', () => {
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });
    act(() => {
      MockWebSocket.instances[0].dispatch('message', seqFrame(1));
    });

    act(() => {
      useAuthStore.setState({ accessToken: 'tok-2' });
    });
    expect(MockWebSocket.instances.length).toBe(2);
    expect(MockWebSocket.instances[1].url).toContain('&since=1');

    act(() => {
      MockWebSocket.instances[0].dispatch('close', { code: 1006 });
    });
    act(() => {
      vi.advanceTimersByTime(1_100);
    });

    expect(MockWebSocket.instances.length).toBe(2);
    expect(useWsConnectionStore.getState().reconnectAttempts).toBe(0);

    // The live controller still owns the cursor, untouched by the orphan.
    act(() => {
      MockWebSocket.instances[1].dispatch('close', { code: 1006 });
      vi.advanceTimersByTime(1_100);
    });
    expect(MockWebSocket.instances.length).toBe(3);
    expect(MockWebSocket.instances[2].url).toContain('&since=1');
  });

  it('a late close on the old socket after a project switch schedules no reconnect', () => {
    const { rerender } = renderHook(({ pid }) => useProjectWebSocket(pid), {
      wrapper: makeWrapper(qc),
      initialProps: { pid: 'proj-1' },
    });
    rerender({ pid: 'proj-2' });
    expect(MockWebSocket.instances.length).toBe(2);

    act(() => {
      MockWebSocket.instances[0].dispatch('close', { code: 1006 });
    });
    act(() => {
      vi.advanceTimersByTime(10_000);
    });

    expect(MockWebSocket.instances.length).toBe(2);
    expect(MockWebSocket.instances.every((w, i) => i === 0 || w.url.includes('proj-2'))).toBe(true);

    // The orphan must not feed the previous project's seqs into the new cursor:
    // a frame on it, then a forced reconnect of the live socket, carries no `since`.
    act(() => {
      MockWebSocket.instances[0].dispatch('message', seqFrame(1));
    });
    act(() => {
      MockWebSocket.instances[1].dispatch('close', { code: 1006 });
      vi.advanceTimersByTime(1_100);
    });
    expect(MockWebSocket.instances.length).toBe(3);
    expect(MockWebSocket.instances[2].url).toContain('proj-2');
    expect(MockWebSocket.instances[2].url).not.toContain('since=');
  });

  it('a backoff timer armed before stop() cannot reconnect after a token change', () => {
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });
    // Two closes arm two timers; stop() only clears the latest one.
    act(() => {
      MockWebSocket.instances[0].dispatch('close', { code: 1006 });
    });
    act(() => {
      MockWebSocket.instances[0].dispatch('close', { code: 1006 });
    });
    act(() => {
      useAuthStore.setState({ accessToken: 'tok-2' });
    });
    const afterChange = MockWebSocket.instances.length;

    act(() => {
      vi.advanceTimersByTime(10_000);
    });

    expect(MockWebSocket.instances.length).toBe(afterChange);
  });

  it('a late open on the old socket does not mark the new connection live', () => {
    renderHook(() => useProjectWebSocket('proj-1'), { wrapper: makeWrapper(qc) });
    act(() => {
      useAuthStore.setState({ accessToken: 'tok-2' });
    });
    act(() => {
      useWsConnectionStore.setState({ state: 'connecting' });
      MockWebSocket.instances[0].dispatch('open', {});
    });
    expect(useWsConnectionStore.getState().state).toBe('connecting');
  });
});
