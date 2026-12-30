import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useDragCpm, projectFinishDelta, WORKER_REPLY_TIMEOUT_MS } from './useDragCpm';
import { createCpmWorker } from '@/workers/createCpmWorker';
import { useDragStore } from '@/stores/dragStore';
import { GanttEngineStub } from '@/features/schedule/engine';
import type { GanttEngineEventMap } from '@/features/schedule/engine';
import type { GanttScaleData } from '@/features/schedule/engine';
import type { ResizeMoveMessage, ResultMessage } from '@/workers/cpmWorker.types';
import { runCpmResizeForwardPass } from '@/workers/cpmEngine';
import type { Task, TaskLink } from '@/types';
import { createRef, type MutableRefObject } from 'react';

// ---------------------------------------------------------------------------
// Hoisted mocks — must be created before vi.mock() calls (which are hoisted)
// ---------------------------------------------------------------------------

const workerMock = vi.hoisted(() => {
  let _handler: ((e: MessageEvent) => void) | null = null;
  return {
    postMessage: vi.fn(),
    terminate: vi.fn(),
    get onmessage() {
      return _handler;
    },
    set onmessage(h: ((e: MessageEvent) => void) | null) {
      _handler = h;
    },
    /** Fire a ResultMessage as if coming from the worker. */
    simulateResult(data: ResultMessage) {
      _handler?.(new MessageEvent('message', { data }));
    },
    reset() {
      _handler = null;
      this.postMessage.mockClear();
      this.terminate.mockClear();
    },
  };
});

vi.mock('@/workers/createCpmWorker', () => ({
  createCpmWorker: vi.fn(() => workerMock),
}));

vi.mock('@/features/schedule/buildSubgraph', () => ({
  buildSubgraph: vi.fn(() => ({ tasks: [], edges: [] })),
}));

// ---------------------------------------------------------------------------
// Controllable engine — stores event handlers so tests can fire events
// ---------------------------------------------------------------------------

const MOCK_SCALES: GanttScaleData = {
  start: new Date('2025-01-01T00:00:00Z'),
  end: new Date('2025-12-31T00:00:00Z'),
  totalWidth: 364 * 12,
  zoomLevel: 'week',
  pxPerMs: 12 / 86_400_000,
};

class ControllableEngine extends GanttEngineStub {
  private _map = new Map<string, Set<(p: unknown) => void>>();
  cancelDragCalled = false;

  override readonly scales: GanttScaleData = MOCK_SCALES;

  override on<K extends keyof GanttEngineEventMap>(
    event: K,
    handler: (p: GanttEngineEventMap[K]) => void,
  ): () => void {
    if (!this._map.has(event)) this._map.set(event, new Set());
    const h = handler as (p: unknown) => void;
    this._map.get(event)!.add(h);
    return () => this._map.get(event)?.delete(h);
  }

  emit<K extends keyof GanttEngineEventMap>(event: K, payload: GanttEngineEventMap[K]): void {
    this._map.get(event)?.forEach((h) => h(payload));
  }

  override cancelDrag(): void {
    this.cancelDragCalled = true;
  }
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const TASKS: Task[] = [
  {
    id: 't1',
    wbs: '1',
    name: 'Task 1',
    start: '2025-01-06',
    finish: '2025-01-10',
    duration: 5,
    progress: 0,
    parentId: null,
    isCritical: false,
    isComplete: false,
    isSummary: false,
    isMilestone: false,
    status: 'NOT_STARTED',
    assignees: [],
    notes: '',
  },
];
const LINKS: TaskLink[] = [];

const INITIAL_STORE = {
  phase: 'idle' as const,
  draggedTaskId: null,
  previewResults: [],
  worstMilestone: null,
  overflowCount: 0,
  isKeyboardMode: false,
  keyboardDelta: 0,
  confirmedStart: null,
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeAriaRef(): MutableRefObject<HTMLDivElement | null> {
  const ref = createRef<HTMLDivElement>() as MutableRefObject<HTMLDivElement | null>;
  ref.current = document.createElement('div');
  return ref;
}

function renderCpm(
  engine: ControllableEngine | null,
  keyboardModeRef?: MutableRefObject<boolean>,
  linksUnknown?: boolean,
) {
  const ariaLiveRef = makeAriaRef();
  return {
    ...renderHook(() =>
      useDragCpm({
        engine,
        tasks: TASKS,
        links: LINKS,
        ariaLiveRef,
        keyboardModeRef,
        linksUnknown,
      }),
    ),
    ariaLiveRef,
  };
}

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

beforeEach(() => {
  useDragStore.setState(INITIAL_STORE);
  workerMock.reset();
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('useDragCpm', () => {
  describe('worker lifecycle', () => {
    it('terminates the worker on unmount', () => {
      const engine = new ControllableEngine();
      const { unmount } = renderCpm(engine);
      unmount();
      expect(workerMock.terminate).toHaveBeenCalledTimes(1);
    });

    it('does not post messages when engine is null', () => {
      renderCpm(null);
      expect(workerMock.postMessage).not.toHaveBeenCalled();
    });
  });

  // #5464: one input that hung the worker disabled every later preview until the
  // Schedule view remounted.
  describe('reply watchdog (#5464)', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('restarts a worker that does not answer a move, once per gesture', () => {
      vi.useFakeTimers();
      const engine = new ControllableEngine();
      renderCpm(engine);
      const spawned = vi.mocked(createCpmWorker).mock.calls.length;
      void act(() => engine.emit('drag-task', { id: 't1' }));
      void act(() => engine.emit('drag-task-move', { id: 't1', left: 0 }));
      act(() => {
        vi.advanceTimersByTime(WORKER_REPLY_TIMEOUT_MS);
      });
      expect(workerMock.terminate).toHaveBeenCalledTimes(1);
      expect(vi.mocked(createCpmWorker).mock.calls.length).toBe(spawned + 1);

      // The fresh worker holds no subgraph, so the rest of this gesture gets no
      // reply; that must not restart it again on every move.
      void act(() => engine.emit('drag-task-move', { id: 't1', left: 100 }));
      act(() => {
        vi.advanceTimersByTime(WORKER_REPLY_TIMEOUT_MS);
      });
      expect(workerMock.terminate).toHaveBeenCalledTimes(1);

      // The next gesture re-arms it.
      void act(() => engine.emit('resize-task', { id: 't1' }));
      void act(() => engine.emit('resize-task-move', { id: 't1', right: 300 }));
      act(() => {
        vi.advanceTimersByTime(WORKER_REPLY_TIMEOUT_MS);
      });
      expect(workerMock.terminate).toHaveBeenCalledTimes(2);
    });

    it('leaves a worker that answers alone', () => {
      vi.useFakeTimers();
      const engine = new ControllableEngine();
      renderCpm(engine);
      void act(() => engine.emit('drag-task', { id: 't1' }));
      void act(() => engine.emit('drag-task-move', { id: 't1', left: 0 }));
      act(() => {
        workerMock.simulateResult({
          type: 'RESULT',
          seq: 1,
          draggedTaskId: 't1',
          results: [],
          worstMilestone: null,
          overflowCount: 0,
        } as ResultMessage);
        vi.advanceTimersByTime(WORKER_REPLY_TIMEOUT_MS * 2);
      });
      expect(workerMock.terminate).not.toHaveBeenCalled();
    });
  });

  describe('drag-task event', () => {
    it('transitions the store to dragging with the correct task id', () => {
      const engine = new ControllableEngine();
      renderCpm(engine);
      void act(() => engine.emit('drag-task', { id: 't1' }));
      expect(useDragStore.getState().phase).toBe('dragging');
      expect(useDragStore.getState().draggedTaskId).toBe('t1');
    });

    it('posts a DRAG_START carrying the subgraph once at drag start (issue 1524)', () => {
      const engine = new ControllableEngine();
      renderCpm(engine);
      void act(() => engine.emit('drag-task', { id: 't1' }));
      // The subgraph is built and shipped exactly once, on drag start — not per
      // move — so subsequent frames can send only the changed start date.
      expect(workerMock.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'DRAG_START',
          draggedTaskId: 't1',
          subgraph: { tasks: [], edges: [] },
        }),
      );
    });
  });

  describe('drag-task-move event', () => {
    it('posts a DRAG_MOVE with seq = 1 and no subgraph on the first move', () => {
      const engine = new ControllableEngine();
      renderCpm(engine);
      void act(() => engine.emit('drag-task', { id: 't1' }));
      workerMock.postMessage.mockClear(); // drop the DRAG_START call
      void act(() => engine.emit('drag-task-move', { id: 't1', left: 0 }));
      // Per-frame payload is just {seq, newStartIso} — the worker already holds
      // the resident subgraph, so no subgraph is re-sent (issue 1524).
      const call = workerMock.postMessage.mock.calls[0]?.[0] as Record<string, unknown> | undefined;
      expect(call).toMatchObject({ type: 'DRAG_MOVE', seq: 1 });
      expect(call).toHaveProperty('newStartIso');
      expect(call).not.toHaveProperty('subgraph');
    });

    it('increments seq on each move event', () => {
      const engine = new ControllableEngine();
      renderCpm(engine);
      void act(() => engine.emit('drag-task', { id: 't1' }));
      void act(() => engine.emit('drag-task-move', { id: 't1', left: 0 }));
      void act(() => engine.emit('drag-task-move', { id: 't1', left: 100 }));
      expect(workerMock.postMessage).toHaveBeenLastCalledWith(
        expect.objectContaining({ type: 'DRAG_MOVE', seq: 2 }),
      );
    });
  });

  describe('RESULT message from worker', () => {
    it('updates the store when seq matches the current sequence', () => {
      const engine = new ControllableEngine();
      renderCpm(engine);
      void act(() => engine.emit('drag-task', { id: 't1' }));
      void act(() => engine.emit('drag-task-move', { id: 't1', left: 0 }));
      void act(() => {
        workerMock.simulateResult({
          type: 'RESULT',
          seq: 1,
          draggedTaskId: 't1',
          results: [
            {
              taskId: 't1',
              earlyStart: '2025-01-07',
              earlyFinish: '2025-01-11',
              isCritical: false,
              deltaDays: 1,
            },
          ],
          worstMilestone: null,
          overflowCount: 0,
        });
      });
      expect(useDragStore.getState().previewResults).toHaveLength(1);
    });

    it('discards a stale result whose seq is less than the current seq', () => {
      const engine = new ControllableEngine();
      renderCpm(engine);
      void act(() => engine.emit('drag-task', { id: 't1' }));
      // Two moves → seq = 2
      void act(() => engine.emit('drag-task-move', { id: 't1', left: 0 }));
      void act(() => engine.emit('drag-task-move', { id: 't1', left: 50 }));
      // Result for seq = 1 (stale)
      void act(() => {
        workerMock.simulateResult({
          type: 'RESULT',
          seq: 1,
          draggedTaskId: 't1',
          results: [
            {
              taskId: 't1',
              earlyStart: '2025-01-07',
              earlyFinish: '2025-01-11',
              isCritical: false,
              deltaDays: 1,
            },
          ],
          worstMilestone: null,
          overflowCount: 0,
        });
      });
      // Store must remain empty — stale result rejected
      expect(useDragStore.getState().previewResults).toHaveLength(0);
    });

    it('updates the aria-live ref with the worst milestone slip message', () => {
      const engine = new ControllableEngine();
      const { ariaLiveRef } = renderCpm(engine);
      void act(() => engine.emit('drag-task', { id: 't1' }));
      void act(() => engine.emit('drag-task-move', { id: 't1', left: 0 }));
      void act(() => {
        workerMock.simulateResult({
          type: 'RESULT',
          seq: 1,
          draggedTaskId: 't1',
          results: [],
          worstMilestone: {
            taskId: 'm1',
            name: 'Launch',
            baselineFinish: '2025-03-01',
            newFinish: '2025-03-04',
            deltaDays: 3,
            milestoneAtDayEnd: false,
          },
          overflowCount: 0,
        });
      });
      expect(ariaLiveRef.current?.textContent).toBe('Launch slips 3 days');
    });

    it('uses singular "day" when deltaDays = 1', () => {
      const engine = new ControllableEngine();
      const { ariaLiveRef } = renderCpm(engine);
      void act(() => engine.emit('drag-task', { id: 't1' }));
      void act(() => engine.emit('drag-task-move', { id: 't1', left: 0 }));
      void act(() => {
        workerMock.simulateResult({
          type: 'RESULT',
          seq: 1,
          draggedTaskId: 't1',
          results: [],
          worstMilestone: {
            taskId: 'm1',
            name: 'Ship',
            baselineFinish: '2025-03-01',
            newFinish: '2025-03-02',
            deltaDays: 1,
            milestoneAtDayEnd: false,
          },
          overflowCount: 0,
        });
      });
      expect(ariaLiveRef.current?.textContent).toBe('Ship slips 1 day');
    });
  });

  describe('drag-task-end event', () => {
    it('posts a DRAG_END to release the resident subgraph (issue 1524)', () => {
      const engine = new ControllableEngine();
      renderCpm(engine);
      void act(() => engine.emit('drag-task', { id: 't1' }));
      workerMock.postMessage.mockClear(); // drop the DRAG_START call
      void act(() => engine.emit('drag-task-end', { id: 't1', left: 0 }));
      expect(workerMock.postMessage).toHaveBeenCalledWith({ type: 'DRAG_END' });
    });

    it('calls cancelDrag when ev.cancelled is true', () => {
      const engine = new ControllableEngine();
      renderCpm(engine);
      void act(() => engine.emit('drag-task', { id: 't1' }));
      void act(() => engine.emit('drag-task-end', { id: 't1', left: 0, cancelled: true }));
      expect(useDragStore.getState().phase).toBe('idle');
    });

    it('calls commitDrag when online and not cancelled', () => {
      const engine = new ControllableEngine();
      renderCpm(engine);
      void act(() => engine.emit('drag-task', { id: 't1' }));
      void act(() => engine.emit('drag-task-end', { id: 't1', left: 0 }));
      expect(useDragStore.getState().phase).toBe('committing');
    });

    it('calls cancelDrag + setError when offline (rule 29)', () => {
      const spy = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
      try {
        const engine = new ControllableEngine();
        renderCpm(engine);
        void act(() => engine.emit('drag-task', { id: 't1' }));
        void act(() => engine.emit('drag-task-end', { id: 't1', left: 0 }));
        expect(useDragStore.getState().phase).toBe('error');
      } finally {
        spy.mockRestore();
      }
    });
  });

  // Resize preview (issue #4237) — mirrors the drag-task-* describe blocks
  // above one-for-one, since resize-task-* is the same protocol with a
  // duration override instead of a start override.
  describe('resize-task event', () => {
    it('transitions the store to dragging with the correct task id', () => {
      const engine = new ControllableEngine();
      renderCpm(engine);
      void act(() => engine.emit('resize-task', { id: 't1' }));
      expect(useDragStore.getState().phase).toBe('dragging');
      expect(useDragStore.getState().draggedTaskId).toBe('t1');
    });

    it('posts a RESIZE_START carrying the subgraph once at resize start', () => {
      const engine = new ControllableEngine();
      renderCpm(engine);
      void act(() => engine.emit('resize-task', { id: 't1' }));
      expect(workerMock.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'RESIZE_START',
          resizedTaskId: 't1',
          subgraph: { tasks: [], edges: [] },
        }),
      );
    });

    it('sends the data date at resize start, so moved tasks are floored (#5463)', () => {
      const engine = new ControllableEngine();
      const ariaLiveRef = makeAriaRef();
      renderHook(() =>
        useDragCpm({ engine, tasks: TASKS, links: LINKS, ariaLiveRef, statusDate: '2027-03-10' }),
      );
      void act(() => engine.emit('resize-task', { id: 't1' }));
      expect(workerMock.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'RESIZE_START', statusDate: '2027-03-10' }),
      );
    });

    it('sends the project start at resize start, so a project-start-held milestone links from its own instant (#4225)', () => {
      const engine = new ControllableEngine();
      renderHook(() =>
        useDragCpm({
          engine,
          tasks: TASKS,
          links: LINKS,
          ariaLiveRef: makeAriaRef(),
          projectStart: '2027-03-08',
        }),
      );
      void act(() => engine.emit('resize-task', { id: 't1' }));
      expect(workerMock.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'RESIZE_START', projectStart: '2027-03-08' }),
      );
    });
  });

  describe('project calendar (#4170)', () => {
    const CALENDAR = {
      working_days: 0b0111111,
      exceptions: [{ start: '2025-01-15', end: '2025-01-15' }],
    };

    it('ships the composed calendar with DRAG_START and RESIZE_START', () => {
      const engine = new ControllableEngine();
      renderHook(() =>
        useDragCpm({
          engine,
          tasks: TASKS,
          links: LINKS,
          ariaLiveRef: makeAriaRef(),
          calendar: CALENDAR,
        }),
      );
      void act(() => engine.emit('drag-task', { id: 't1' }));
      expect(workerMock.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'DRAG_START', calendar: CALENDAR }),
      );
      void act(() => engine.emit('resize-task', { id: 't1' }));
      expect(workerMock.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'RESIZE_START', calendar: CALENDAR }),
      );
    });

    it('ships the project start with DRAG_START for the data-date cap (#5045)', () => {
      const engine = new ControllableEngine();
      renderHook(() =>
        useDragCpm({
          engine,
          tasks: TASKS,
          links: LINKS,
          ariaLiveRef: makeAriaRef(),
          projectStart: '2025-01-06',
        }),
      );
      void act(() => engine.emit('drag-task', { id: 't1' }));
      expect(workerMock.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'DRAG_START', projectStart: '2025-01-06' }),
      );
    });

    it('sends null when the project detail carries no calendar', () => {
      const engine = new ControllableEngine();
      renderCpm(engine);
      void act(() => engine.emit('drag-task', { id: 't1' }));
      expect(workerMock.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'DRAG_START', calendar: null }),
      );
    });
  });

  describe('resize-task-move event', () => {
    it('posts a RESIZE_MOVE with seq = 1 and the working-day duration for the dropped edge', () => {
      const engine = new ControllableEngine();
      renderCpm(engine);
      void act(() => engine.emit('resize-task', { id: 't1' }));
      workerMock.postMessage.mockClear(); // drop the RESIZE_START call
      // right = 180px → 15 days from the scale origin (12px/day) → the
      // handle is dropped on 2025-01-16 (exclusive edge) → finish 2025-01-15.
      // t1 runs Jan 6 (Mon) .. Jan 15 (Wed) inclusive under the default
      // Mon–Fri mask = 8 working days (vs. its original 5-day duration).
      void act(() => engine.emit('resize-task-move', { id: 't1', right: 180 }));
      expect(workerMock.postMessage).toHaveBeenCalledWith({
        type: 'RESIZE_MOVE',
        seq: 1,
        newDurationDays: 8,
      });
    });

    it('increments seq on each move event', () => {
      const engine = new ControllableEngine();
      renderCpm(engine);
      void act(() => engine.emit('resize-task', { id: 't1' }));
      void act(() => engine.emit('resize-task-move', { id: 't1', right: 132 }));
      void act(() => engine.emit('resize-task-move', { id: 't1', right: 180 }));
      expect(workerMock.postMessage).toHaveBeenLastCalledWith(
        expect.objectContaining({ type: 'RESIZE_MOVE', seq: 2 }),
      );
    });

    it('does not post a RESIZE_MOVE when the dropped edge resolves before the task start', () => {
      const engine = new ControllableEngine();
      renderCpm(engine);
      void act(() => engine.emit('resize-task', { id: 't1' }));
      workerMock.postMessage.mockClear();
      // right = 0 → the scale origin itself (2025-01-01) → exclusive-edge-minus-
      // one-day finish is 2024-12-31, before t1's 2025-01-06 start.
      void act(() => engine.emit('resize-task-move', { id: 't1', right: 0 }));
      expect(workerMock.postMessage).not.toHaveBeenCalled();
    });

    it('uses the project working-days mask passed in, not the Mon–Fri default (#4237)', () => {
      const engine = new ControllableEngine();
      const ariaLiveRef = makeAriaRef();
      // Mon–Sat (63) — one more working day in range than the default Mon–Fri
      // mask, so the two must disagree if the mask is actually threaded through.
      renderHook(() =>
        useDragCpm({
          engine,
          tasks: TASKS,
          links: LINKS,
          ariaLiveRef,
          workingDaysMask: 63,
        }),
      );
      void act(() => engine.emit('resize-task', { id: 't1' }));
      workerMock.postMessage.mockClear();
      void act(() => engine.emit('resize-task-move', { id: 't1', right: 180 }));
      expect(workerMock.postMessage).toHaveBeenCalledWith({
        type: 'RESIZE_MOVE',
        seq: 1,
        newDurationDays: 9,
      });
    });

    it('a resize past a holiday previews the finish ON the handle date (#4170)', () => {
      // Tue 2025-01-14 is a holiday. The handle (right=192 → exclusive edge
      // 01-17) points at Thu 01-16. Counted on the composed calendar that is 8
      // working days; a mask-only count says 9, which the worker — stepping on
      // the same calendar — would lay out to Fri 01-17, a day past the handle.
      const calendar = {
        working_days: 0b0011111,
        exceptions: [{ start: '2025-01-14', end: '2025-01-14' }],
      };
      const engine = new ControllableEngine();
      renderHook(() =>
        useDragCpm({ engine, tasks: TASKS, links: LINKS, ariaLiveRef: makeAriaRef(), calendar }),
      );
      void act(() => engine.emit('resize-task', { id: 't1' }));
      workerMock.postMessage.mockClear();
      void act(() => engine.emit('resize-task-move', { id: 't1', right: 192 }));
      const move = workerMock.postMessage.mock.calls.at(-1)?.[0] as ResizeMoveMessage;
      expect(move.newDurationDays).toBe(8);

      // Feed that count to the engine the worker runs, on the same calendar.
      // (buildSubgraph is mocked in this file, so the wire task is built by hand.)
      const wire = {
        id: 't1',
        name: 'Task 1',
        earlyStart: '2025-01-06',
        earlyFinish: '2025-01-10',
        lateFinish: '2025-01-10',
        durationDays: 5,
        isMilestone: false,
      };
      const { results } = runCpmResizeForwardPass([wire], [], 't1', move.newDurationDays, calendar);
      expect(results.find((r) => r.taskId === 't1')?.earlyFinish).toBe('2025-01-16');
    });
  });

  describe('resize-task-end event', () => {
    it('posts a RESIZE_END to release the resident subgraph', () => {
      const engine = new ControllableEngine();
      renderCpm(engine);
      void act(() => engine.emit('resize-task', { id: 't1' }));
      workerMock.postMessage.mockClear(); // drop the RESIZE_START call
      void act(() => engine.emit('resize-task-end', { id: 't1', right: 0 }));
      expect(workerMock.postMessage).toHaveBeenCalledWith({ type: 'RESIZE_END' });
    });

    it('calls cancelDrag and announces "Resize cancelled" when ev.cancelled is true', () => {
      const engine = new ControllableEngine();
      const { ariaLiveRef } = renderCpm(engine);
      void act(() => engine.emit('resize-task', { id: 't1' }));
      void act(() => engine.emit('resize-task-end', { id: 't1', right: 0, cancelled: true }));
      expect(useDragStore.getState().phase).toBe('idle');
      expect(ariaLiveRef.current?.textContent).toBe('Resize cancelled');
    });

    it('calls commitDrag when online and not cancelled', () => {
      const engine = new ControllableEngine();
      renderCpm(engine);
      void act(() => engine.emit('resize-task', { id: 't1' }));
      void act(() => engine.emit('resize-task-end', { id: 't1', right: 0 }));
      expect(useDragStore.getState().phase).toBe('committing');
    });

    it('calls cancelDrag + setError when offline (rule 29)', () => {
      const spy = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
      try {
        const engine = new ControllableEngine();
        renderCpm(engine);
        void act(() => engine.emit('resize-task', { id: 't1' }));
        void act(() => engine.emit('resize-task-end', { id: 't1', right: 0 }));
        expect(useDragStore.getState().phase).toBe('error');
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe('Escape key handler (rule 28)', () => {
    it('cancels an active pointer drag and calls engine.cancelDrag', () => {
      const engine = new ControllableEngine();
      renderCpm(engine);
      void act(() => engine.emit('drag-task', { id: 't1' }));
      void act(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
      expect(useDragStore.getState().phase).toBe('idle');
      expect(engine.cancelDragCalled).toBe(true);
    });

    it('does nothing when phase is already idle', () => {
      const engine = new ControllableEngine();
      renderCpm(engine);
      void act(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
      expect(engine.cancelDragCalled).toBe(false);
      expect(useDragStore.getState().phase).toBe('idle');
    });

    it('yields to useKeyboardReschedule when keyboardModeRef is true (issue #34)', () => {
      const engine = new ControllableEngine();
      const keyboardModeRef = { current: true };
      renderCpm(engine, keyboardModeRef);
      void act(() => engine.emit('drag-task', { id: 't1' }));
      void act(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
      // keyboard mode owns Escape — pointer drag must NOT be cancelled
      expect(useDragStore.getState().phase).toBe('dragging');
      expect(engine.cancelDragCalled).toBe(false);
    });

    it('ignores non-Escape keys', () => {
      const engine = new ControllableEngine();
      renderCpm(engine);
      void act(() => engine.emit('drag-task', { id: 't1' }));
      void act(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' })));
      // Enter must not cancel the drag
      expect(useDragStore.getState().phase).toBe('dragging');
      expect(engine.cancelDragCalled).toBe(false);
    });

    it('works without a keyboardModeRef (optional ref not provided)', () => {
      const engine = new ControllableEngine();
      // renderCpm without a keyboardModeRef — exercises the keyboardModeRef?.current optional chain
      const ariaLiveRef = makeAriaRef();
      renderHook(() => useDragCpm({ engine, tasks: TASKS, links: LINKS, ariaLiveRef }));
      void act(() => engine.emit('drag-task', { id: 't1' }));
      void act(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
      expect(useDragStore.getState().phase).toBe('idle');
    });

    it('writes aria-live text on Escape cancel when ariaLiveRef is attached', () => {
      const engine = new ControllableEngine();
      const { ariaLiveRef } = renderCpm(engine);
      void act(() => engine.emit('drag-task', { id: 't1' }));
      void act(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
      expect(ariaLiveRef.current?.textContent).toBe('Drag cancelled');
    });

    it('writes "Resize cancelled" on Escape cancel of an active resize (#4237)', () => {
      const engine = new ControllableEngine();
      const { ariaLiveRef } = renderCpm(engine);
      void act(() => engine.emit('resize-task', { id: 't1' }));
      void act(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
      expect(useDragStore.getState().phase).toBe('idle');
      expect(engine.cancelDragCalled).toBe(true);
      expect(ariaLiveRef.current?.textContent).toBe('Resize cancelled');
    });
  });

  describe('drag-task-end cancelled branch — aria-live text', () => {
    it('writes "Drag cancelled" to aria-live when drag-task-end is cancelled', () => {
      const engine = new ControllableEngine();
      const { ariaLiveRef } = renderCpm(engine);
      void act(() => engine.emit('drag-task', { id: 't1' }));
      void act(() => engine.emit('drag-task-end', { id: 't1', left: 0, cancelled: true }));
      expect(ariaLiveRef.current?.textContent).toBe('Drag cancelled');
    });

    it('does not throw when ariaLiveRef.current is null on cancelled drag-task-end', () => {
      const engine = new ControllableEngine();
      const ariaLiveRef: MutableRefObject<HTMLDivElement | null> = { current: null };
      renderHook(() => useDragCpm({ engine, tasks: TASKS, links: LINKS, ariaLiveRef }));
      void act(() => engine.emit('drag-task', { id: 't1' }));
      expect(() => {
        act(() => engine.emit('drag-task-end', { id: 't1', left: 0, cancelled: true }));
      }).not.toThrow();
    });

    it('does not throw when ariaLiveRef.current is null on Escape cancel', () => {
      const engine = new ControllableEngine();
      const ariaLiveRef: MutableRefObject<HTMLDivElement | null> = { current: null };
      renderHook(() => useDragCpm({ engine, tasks: TASKS, links: LINKS, ariaLiveRef }));
      void act(() => engine.emit('drag-task', { id: 't1' }));
      expect(() => {
        void act(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
      }).not.toThrow();
    });
  });
});

describe('projectFinishDelta (#4314)', () => {
  const t = (id: string, finish: string, isSummary = false) =>
    ({ id, finish, isSummary }) as unknown as Task;
  const sub = { taskId: 'a', ids: new Set(['a', 'b']) };

  it('is the shift of the latest finish when the cascade holds the project end', () => {
    const tasks = [t('a', '2026-03-02'), t('b', '2026-03-10'), t('z', '2026-03-05')];
    expect(projectFinishDelta(tasks, sub, 'a', '2026-03-13')).toBe(3);
    expect(projectFinishDelta(tasks, sub, 'a', '2026-03-08')).toBe(-2);
  });

  it('is 0 when a task off the cascade still holds the finish', () => {
    const tasks = [t('a', '2026-03-02'), t('b', '2026-03-10'), t('z', '2026-04-01')];
    expect(projectFinishDelta(tasks, sub, 'a', '2026-03-20')).toBe(0);
  });

  it('ignores summary rows and is null without a matching subgraph', () => {
    const tasks = [t('a', '2026-03-02'), t('b', '2026-03-10'), t('s', '2026-09-09', true)];
    expect(projectFinishDelta(tasks, sub, 'a', '2026-03-10')).toBe(0);
    expect(projectFinishDelta(tasks, null, 'a', '2026-03-10')).toBeNull();
    expect(projectFinishDelta(tasks, sub, 'other', '2026-03-10')).toBeNull();
  });
});

describe('anchors in the subgraph (#5193)', () => {
  it('counts an anchor with the latest finish toward the project finish delta', async () => {
    const { buildSubgraph } = await import('@/features/schedule/buildSubgraph');
    const mk = (id: string, start: string, finish: string): Task => ({
      ...TASKS[0],
      id,
      start,
      finish,
    });
    const tasks = [mk('a', '2026-03-02', '2026-03-06'), mk('b', '2026-03-02', '2026-03-31')];
    const cpm = (id: string, fixedInput?: boolean) =>
      ({ id, fixedInput }) as unknown as ReturnType<typeof buildSubgraph>['tasks'][number];
    vi.mocked(buildSubgraph).mockReturnValueOnce({
      tasks: [cpm('a'), cpm('b', true)],
      edges: [],
    });
    useDragStore.setState(INITIAL_STORE);
    const engine = new ControllableEngine();
    const ariaLiveRef = makeAriaRef();
    renderHook(() => useDragCpm({ engine, tasks, links: LINKS, ariaLiveRef }));
    void act(() => engine.emit('drag-task', { id: 'a' }));
    void act(() => engine.emit('drag-task-move', { id: 'a', left: 0 }));
    void act(() => {
      workerMock.simulateResult({
        type: 'RESULT',
        seq: 1,
        draggedTaskId: 'a',
        results: [],
        worstMilestone: null,
        overflowCount: 0,
        movedCount: 1,
        maxFinish: '2026-03-04',
      });
    });
    // B (an anchor, finish 03-31) holds the project end, so the delta is 0.
    // Without the filter B is in `ids`, nothing is "outside", and the delta
    // would be 03-04 - 03-31 = -27.
    expect(useDragStore.getState().cascade?.finishDeltaDays).toBe(0);
  });

  it('keeps an anchor out of the recomputed ids on resize too', async () => {
    const { buildSubgraph } = await import('@/features/schedule/buildSubgraph');
    const mk = (id: string, start: string, finish: string): Task => ({
      ...TASKS[0],
      id,
      start,
      finish,
    });
    const tasks = [mk('a', '2026-03-02', '2026-03-06'), mk('b', '2026-03-02', '2026-03-31')];
    const cpm = (id: string, fixedInput?: boolean) =>
      ({ id, fixedInput }) as unknown as ReturnType<typeof buildSubgraph>['tasks'][number];
    vi.mocked(buildSubgraph).mockReturnValueOnce({
      tasks: [cpm('a'), cpm('b', true)],
      edges: [],
    });
    useDragStore.setState(INITIAL_STORE);
    const engine = new ControllableEngine();
    const ariaLiveRef = makeAriaRef();
    renderHook(() => useDragCpm({ engine, tasks, links: LINKS, ariaLiveRef }));
    void act(() => engine.emit('resize-task', { id: 'a' }));
    void act(() => engine.emit('resize-task-move', { id: 'a', right: 180 }));
    void act(() => {
      workerMock.simulateResult({
        type: 'RESULT',
        seq: 1,
        draggedTaskId: 'a',
        results: [],
        worstMilestone: null,
        overflowCount: 0,
        movedCount: 1,
        maxFinish: '2026-03-04',
      });
    });
    // Anchor B (finish 03-31) holds the project end, so the delta is 0.
    expect(useDragStore.getState().cascade?.finishDeltaDays).toBe(0);
  });
});

describe('held drop reaches the cascade with the drop it answers (#5194)', () => {
  it('copies draggedStart, its day-end reading and its drop identity off the RESULT', () => {
    useDragStore.setState(INITIAL_STORE);
    const engine = new ControllableEngine();
    renderCpm(engine);
    void act(() => engine.emit('drag-task', { id: 't1' }));
    void act(() => engine.emit('drag-task-move', { id: 't1', left: 0 }));
    void act(() => {
      workerMock.simulateResult({
        type: 'RESULT',
        seq: 1,
        draggedTaskId: 't1',
        results: [],
        worstMilestone: null,
        overflowCount: 0,
        movedCount: 0,
        maxFinish: null,
        draggedStart: '2025-01-13',
        draggedAtDayEnd: true,
        forStartIso: '2025-01-08',
      });
    });
    expect(useDragStore.getState().cascade).toMatchObject({
      taskId: 't1',
      draggedStart: '2025-01-13',
      draggedAtDayEnd: true,
      draggedStartFor: '2025-01-08',
    });
  });

  it('records no drop identity when an older worker build omits it', () => {
    useDragStore.setState(INITIAL_STORE);
    const engine = new ControllableEngine();
    renderCpm(engine);
    void act(() => engine.emit('drag-task', { id: 't1' }));
    void act(() => engine.emit('drag-task-move', { id: 't1', left: 0 }));
    void act(() => {
      workerMock.simulateResult({
        type: 'RESULT',
        seq: 1,
        draggedTaskId: 't1',
        results: [],
        worstMilestone: null,
        overflowCount: 0,
        movedCount: 0,
        draggedStart: '2025-01-13',
      });
    });
    expect(useDragStore.getState().cascade?.draggedStartFor).toBeNull();
  });
});

describe('useDragCpm — dependency list not loaded (#3382)', () => {
  it.each(['drag-task', 'resize-task'] as const)('marks the %s summary as blind', (start) => {
    const engine = new ControllableEngine();
    renderCpm(engine, undefined, true);
    void act(() => engine.emit(start, { id: 't1' }));
    void act(() => {
      workerMock.simulateResult({
        type: 'RESULT',
        seq: 1,
        draggedTaskId: 't1',
        results: [],
        worstMilestone: null,
        overflowCount: 0,
        movedCount: 0,
      });
    });
    expect(useDragStore.getState().cascade?.linksUnknown).toBe(true);
  });

  it.each(['drag-task', 'resize-task'] as const)(
    'keeps the %s blind when the links arrive mid-gesture',
    (start) => {
      const engine = new ControllableEngine();
      const ariaLiveRef = makeAriaRef();
      const { rerender } = renderHook(
        ({ linksUnknown }) =>
          useDragCpm({ engine, tasks: TASKS, links: LINKS, ariaLiveRef, linksUnknown }),
        { initialProps: { linksUnknown: true } },
      );
      void act(() => engine.emit(start, { id: 't1' }));
      rerender({ linksUnknown: false });
      void act(() => {
        workerMock.simulateResult({
          type: 'RESULT',
          seq: 1,
          draggedTaskId: 't1',
          results: [],
          worstMilestone: null,
          overflowCount: 0,
          movedCount: 0,
        });
      });
      expect(useDragStore.getState().cascade?.linksUnknown).toBe(true);
    },
  );
});
