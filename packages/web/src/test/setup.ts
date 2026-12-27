import { useFieldWriteStore } from '@/stores/fieldWriteStore';
import '@testing-library/jest-dom';
import { cleanup } from '@testing-library/react';
import { afterAll, afterEach, beforeEach, expect, vi } from 'vitest';
import { ACT_WARNING_BASELINE } from './actWarningBaseline';

// Silence jsdom's VirtualConsole noise from unmocked apiClient XHRs. When a
// component leaks a request after unmount (TanStack Query polling, deferred
// refetch), jsdom logs an AggregateError per attempt via console.error — at
// volume this floods the worker's stderr IPC pipe and trips EPIPE, killing
// vitest's fork even with dangerouslyIgnoreUnhandledErrors. VirtualConsole
// passes the stack as the first arg (a string) — filter by the exact jsdom
// XHR signature so unrelated console.error calls still surface.
const originalConsoleError = console.error;
// Fail on React's "not wrapped in act(...)" warning (#3443): it means an
// assertion may have run against a tree React had not finished updating. Files
// already emitting it are capped at their measured count; everything else at 0.
// A test that replaces console.error with a mock hides its warnings from this.
const testFile = (expect.getState().testPath ?? '').replace(/\\/g, '/');
const actCeiling =
  Object.entries(ACT_WARNING_BASELINE).find(([file]) => testFile.endsWith(`/${file}`))?.[1] ?? 0;
let actCount = 0;
let actFailure: string | null = null;

console.error = (...args: unknown[]) => {
  const first = args[0];
  if (typeof first === 'string' && first.includes('not wrapped in act(')) {
    actCount += 1;
    if (actCount > actCeiling) {
      actFailure =
        `act() warning ${actCount} exceeds this file's ceiling of ${actCeiling} ` +
        `(src/test/actWarningBaseline.ts). Await the state change (findBy*/waitFor) ` +
        `instead of raising the ceiling. Component: ${String(args[1])}`;
    }
  }
  if (
    typeof first === 'string' &&
    first.startsWith('Error: AggregateError') &&
    /jsdom[\\/].+xhr/.test(first)
  ) {
    return;
  }
  originalConsoleError(...args);
};

// happy-dom (the default test environment) performs REAL network I/O for an
// unmocked XHR/fetch, aimed at its default origin (localhost:3000) — unlike
// jsdom, whose failures were a handful of console lines. A component that leaks
// a request after unmount (TanStack Query polling) would otherwise emit an
// ECONNREFUSED AggregateError per attempt (~1000 per shard), the same stderr
// flood described above. Fail every outbound request locally, as a network
// error, before a socket opens: the caller sees the same rejection it saw when
// nothing was listening, and no test can depend on a real server. Tests that
// need a response mock the client (vi.mock / msw-style stubs), not the network.
// Under `// @vitest-environment jsdom` files `window.happyDOM` is undefined.
const happyDom = (window as unknown as {
  happyDOM?: {
    settings: {
      fetch: {
        interceptor: {
          beforeAsyncRequest?: () => Promise<never>;
          beforeSyncRequest?: () => never;
        } | null;
      };
    };
  };
}).happyDOM;
if (happyDom) {
  happyDom.settings.fetch.interceptor = {
    beforeAsyncRequest: () => Promise.reject(new TypeError('Network request blocked in tests')),
    beforeSyncRequest: () => {
      throw new TypeError('Network request blocked in tests');
    },
  };
}

// Thrown from hooks, not from console.error, where React would misroute it.
// Registered before cleanup so it runs after it; afterAll catches late ones.
function assertNoNewActWarnings(): void {
  const failure = actFailure;
  actFailure = null;
  if (failure) throw new Error(failure);
}
afterEach(assertNoNewActWarnings);
afterAll(assertNoNewActWarnings);

// Explicit cleanup after every test — @testing-library/react auto-registers
// afterEach(cleanup) per module, but in singleFork mode (all files share one
// Node process) the auto-registration can misfire between test files, leaving
// stale DOM nodes that cause "Found multiple elements" errors.  Calling it
// explicitly here in the global setup guarantees it always runs.
afterEach(cleanup);

// Restore real timers after every test. In singleFork mode all files share one
// Node process, so a file that calls `vi.useFakeTimers()` without restoring
// leaks fake timers into the *next* file. There, `userEvent`'s inter-keystroke
// delay runs on setTimeout that never advances, so typed characters are silently
// dropped — a nondeterministic flake that surfaces on the slower CI runner but
// not locally (#2029/#2054 TaskDetailDrawer). Every fake-timer test re-arms
// timers in its own beforeEach/inline block, so resetting here between tests is
// safe and closes the leak class regardless of which file forgot to restore.
afterEach(() => {
  vi.useRealTimers();
});

// Stub Web Worker — neither jsdom nor happy-dom provides a usable Worker here.
// useDragCpm spawns a Worker only when ganttApi is non-null; in tests ganttApi
// is always null (SVAR is mocked), so the worker is never instantiated.
// The stub prevents the "Worker is not defined" ReferenceError during module load.
class WorkerStub {
  onmessage: ((ev: MessageEvent) => void) | null = null;
  postMessage(_data: unknown): void {}
  terminate(): void {}
}
(globalThis as unknown as Record<string, unknown>).Worker = WorkerStub;

// Stub WebSocket — replaces the DOM environment's implementation, which would try to open a real connection.
// useProjectWebSocket only opens a socket when projectId and accessToken are
// both present; in App-level tests neither is set, so the stub is never
// instantiated, but module load still requires the global to exist.
class WebSocketStub {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readyState = WebSocketStub.OPEN;
  constructor(_url: string) {}
  addEventListener(_type: string, _handler: unknown): void {}
  removeEventListener(_type: string, _handler: unknown): void {}
  close(): void {}
}
(globalThis as unknown as Record<string, unknown>).WebSocket = WebSocketStub;

// jsdom does not implement Element.scrollIntoView (happy-dom does; the guard keeps both working); the settings scroll-spy
// (ADR-0146) calls it on rail-item activation. No-op it so those tests don't throw.
if (typeof Element.prototype.scrollIntoView !== 'function') {
  Element.prototype.scrollIntoView = function () {};
}

// Required by components that use responsive design / media queries.
// `min-width` queries default to `matches: true` so `useBreakpoint` reports
// the `lg` tier — the reference layout that existing tests were written
// against (#568). Tests that need a narrower viewport can override
// `window.matchMedia` per-test via `vi.stubGlobal('matchMedia', …)`.
Object.defineProperty(window, 'matchMedia', {
  writable: true,
  value: (query: string) => ({
    matches: /^\(min-width:/.test(query),
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  }),
});

// Identity route resolver (ADR-1237 §7). A `:projectId` / `:programId` segment that
// is not a UUID is now a KEY, resolved over `GET /resolve/` before any id reaches a
// component — and nearly every unit test routes with a readable fake id (`p1`,
// `prog-1`) that was never meant as a key, often with no QueryClientProvider at
// all. Resolving each such ref to itself keeps those tests exercising the component
// they were written for. This is the unit-test twin of the e2e
// `setupIdentityResolver` fixture, and like it, it does not stand in for key
// behavior: `useResolveRef.test.ts` and `RefBoundary.test.tsx` restore the real
// hook with their own `vi.mock(..., importOriginal)`.
vi.mock('@/hooks/useResolveRef', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/useResolveRef')>();
  return {
    ...actual,
    useResolveRef: (kind: 'project' | 'program', ref: string | undefined) => ({
      data: ref
        ? {
            type: kind,
            id: ref,
            project_id: kind === 'project' ? ref : null,
            program_id: kind === 'program' ? ref : null,
            key: null,
            canonical_ref: ref,
          }
        : undefined,
      error: null,
      isError: false,
      status: ref ? 'success' : 'pending',
      fetchStatus: 'idle',
    }),
  };
});

// Field writes outlive the component that sent them by design, so a test that leaves one
// unanswered would queue the next test's edit of the same field behind it.
beforeEach(() => useFieldWriteStore.getState().reset());
