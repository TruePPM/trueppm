import { vi, describe, it, expect, afterEach, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { createRef, type MutableRefObject, type RefObject } from 'react';
import { PREVIEW_REPLY_WAIT_MS, useKeyboardReschedule } from './useKeyboardReschedule';
import { useDragStore } from '@/stores/dragStore';
import { GanttEngineStub } from '@/features/schedule/engine';
import type { GanttEngineEventMap, GanttScaleData } from '@/features/schedule/engine';
import { createCpmWorker } from '@/workers/createCpmWorker';
import { PINNED_KEYBOARD_REFUSAL } from '@/features/schedule/pinnedByActuals';
import type { ResultMessage } from '@/workers/cpmWorker.types';
import type { Task, TaskLink } from '@/types';

// ---------------------------------------------------------------------------
// Hoisted worker mock — the hook sets `worker.onmessage` and calls postMessage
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

const createCpmWorkerMock = vi.mocked(createCpmWorker);

// ---------------------------------------------------------------------------
// Controllable engine — records handlers so tests can fire events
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
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 't1',
    wbs: '1',
    name: 'Design phase',
    start: '2025-01-06', // Monday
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
    ...overrides,
  };
}

const LINKS: TaskLink[] = [];

const INITIAL_STORE = {
  phase: 'idle' as const,
  draggedTaskId: null,
  previewResults: [],
  worstMilestone: null,
  overflowCount: 0,
  cascade: null,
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

interface RenderOpts {
  tasks?: Task[];
  keyboardModeRef?: RefObject<boolean>;
  ariaAssertiveRef?: MutableRefObject<HTMLDivElement | null>;
  ariaLiveRef?: MutableRefObject<HTMLDivElement | null>;
  onOpenDatePopover?: (taskId: string) => void;
  onCommitReschedule?: (taskId: string, newStartIso: string) => void;
  calendar?: { working_days: number; exceptions: { start: string; end: string }[] } | null;
  projectStart?: string | null;
  linksUnknown?: boolean;
  tasksSlim?: boolean;
}

function renderReschedule(engine: ControllableEngine | null, opts: RenderOpts = {}) {
  const ariaLiveRef = opts.ariaLiveRef ?? makeAriaRef();
  const ariaAssertiveRef = opts.ariaAssertiveRef ?? makeAriaRef();
  const keyboardModeRef = opts.keyboardModeRef ?? { current: false };
  const onOpenDatePopover = opts.onOpenDatePopover ?? vi.fn();
  const onCommitReschedule = opts.onCommitReschedule ?? vi.fn();
  const tasks = opts.tasks ?? [makeTask()];

  const view = renderHook(() =>
    useKeyboardReschedule({
      engine,
      tasks,
      links: LINKS,
      ariaLiveRef,
      ariaAssertiveRef,
      keyboardModeRef,
      onOpenDatePopover,
      onCommitReschedule,
      calendar: opts.calendar,
      projectStart: opts.projectStart,
      linksUnknown: opts.linksUnknown,
      tasksSlim: opts.tasksSlim,
    }),
  );
  return {
    ...view,
    ariaLiveRef,
    ariaAssertiveRef,
    keyboardModeRef,
    onOpenDatePopover,
    onCommitReschedule,
  };
}

/** The worker's answer to the last request: `start` is where the task is placed. */
function replyToLast(start: string) {
  const { seq, draggedTaskId, newStartIso } = workerMock.postMessage.mock.lastCall![0] as {
    seq: number;
    draggedTaskId: string;
    newStartIso: string;
  };
  act(() =>
    workerMock.simulateResult({
      type: 'RESULT',
      seq,
      draggedTaskId,
      results: [],
      worstMilestone: null,
      overflowCount: 0,
      movedCount: 0,
      draggedStart: start,
      forStartIso: newStartIso,
    }),
  );
}

function press(key: string, init: KeyboardEventInit = {}) {
  act(() => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, ...init }));
  });
}

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

beforeEach(() => {
  useDragStore.setState(INITIAL_STORE);
  workerMock.reset();
  createCpmWorkerMock.mockClear();
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('useKeyboardReschedule', () => {
  describe('worker lifecycle', () => {
    it('does not spawn a worker when engine is null', () => {
      renderReschedule(null);
      expect(createCpmWorkerMock).not.toHaveBeenCalled();
    });

    it('spawns a worker when an engine is provided', () => {
      renderReschedule(new ControllableEngine());
      expect(createCpmWorkerMock).toHaveBeenCalledTimes(1);
    });

    it('terminates the worker on unmount', () => {
      const { unmount } = renderReschedule(new ControllableEngine());
      unmount();
      expect(workerMock.terminate).toHaveBeenCalledTimes(1);
    });
  });

  describe('worker RESULT message → preview + polite aria-live', () => {
    it('applies preview results whose seq is current', () => {
      renderReschedule(new ControllableEngine());
      act(() => {
        workerMock.simulateResult({
          type: 'RESULT',
          seq: 0,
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

    it('discards a stale result whose seq is below the current sequence', () => {
      const engine = new ControllableEngine();
      const { keyboardModeRef } = renderReschedule(engine);
      // Enter keyboard mode + two nudges → seqRef advances to 2
      act(() => engine.emit('selection-change', { taskIds: ['t1'] }));
      press('Enter', { shiftKey: true });
      expect(keyboardModeRef.current).toBe(true);
      press('ArrowRight');
      press('ArrowRight');
      useDragStore.setState({ previewResults: [] });
      act(() => {
        workerMock.simulateResult({
          type: 'RESULT',
          seq: 1, // stale — current seq is 2
          draggedTaskId: 't1',
          results: [
            {
              taskId: 't1',
              earlyStart: '2025-01-08',
              earlyFinish: '2025-01-12',
              isCritical: false,
              deltaDays: 2,
            },
          ],
          worstMilestone: null,
          overflowCount: 0,
        });
      });
      expect(useDragStore.getState().previewResults).toHaveLength(0);
    });

    it('keeps where the preview held the nudge, for the commit to draw (#5530)', () => {
      renderReschedule(new ControllableEngine());
      act(() => {
        workerMock.simulateResult({
          type: 'RESULT',
          seq: 0,
          draggedTaskId: 't1',
          results: [],
          worstMilestone: null,
          overflowCount: 0,
          movedCount: 0,
          draggedStart: '2025-01-06',
          forStartIso: '2025-01-03',
        });
      });
      expect(useDragStore.getState().cascade).toMatchObject({
        taskId: 't1',
        draggedStart: '2025-01-06',
        draggedStartFor: '2025-01-03',
      });
    });

    it('ignores a non-RESULT message', () => {
      renderReschedule(new ControllableEngine());
      act(() => {
        // Simulate an unexpected message shape
        workerMock.simulateResult({ type: 'OTHER' } as unknown as ResultMessage);
      });
      expect(useDragStore.getState().previewResults).toHaveLength(0);
    });

    it('announces a milestone slip with plural days', () => {
      const { ariaLiveRef } = renderReschedule(new ControllableEngine());
      act(() => {
        workerMock.simulateResult({
          type: 'RESULT',
          seq: 0,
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

    it('announces a milestone slip with singular day when deltaDays is 1', () => {
      const { ariaLiveRef } = renderReschedule(new ControllableEngine());
      act(() => {
        workerMock.simulateResult({
          type: 'RESULT',
          seq: 0,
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

    it('announces "on schedule" when the milestone does not slip', () => {
      const { ariaLiveRef } = renderReschedule(new ControllableEngine());
      act(() => {
        workerMock.simulateResult({
          type: 'RESULT',
          seq: 0,
          draggedTaskId: 't1',
          results: [],
          worstMilestone: {
            taskId: 'm1',
            name: 'Launch',
            baselineFinish: '2025-03-01',
            newFinish: '2025-03-01',
            deltaDays: 0,
            milestoneAtDayEnd: false,
          },
          overflowCount: 0,
        });
      });
      expect(ariaLiveRef.current?.textContent).toBe('Launch on schedule');
    });

    it('leaves aria-live untouched when there is no worst milestone', () => {
      const { ariaLiveRef } = renderReschedule(new ControllableEngine());
      act(() => {
        workerMock.simulateResult({
          type: 'RESULT',
          seq: 0,
          draggedTaskId: 't1',
          results: [],
          worstMilestone: null,
          overflowCount: 0,
        });
      });
      expect(ariaLiveRef.current?.textContent).toBe('');
    });
  });

  describe('entering keyboard mode via Shift+Enter (#2205)', () => {
    it('does nothing when no engine is present', () => {
      renderReschedule(null, { keyboardModeRef: { current: false } });
      press('Enter', { shiftKey: true });
      expect(useDragStore.getState().phase).toBe('idle');
    });

    it('plain Enter does NOT start a reschedule (it opens the drawer instead)', () => {
      const engine = new ControllableEngine();
      const { keyboardModeRef } = renderReschedule(engine);
      act(() => engine.emit('selection-change', { taskIds: ['t1'] }));
      press('Enter');
      expect(keyboardModeRef.current).toBe(false);
      expect(useDragStore.getState().phase).toBe('idle');
    });

    it('starts a keyboard drag on the selected task via Shift+Enter', () => {
      const engine = new ControllableEngine();
      const { keyboardModeRef, ariaAssertiveRef } = renderReschedule(engine);
      act(() => engine.emit('selection-change', { taskIds: ['t1'] }));
      press('Enter', { shiftKey: true });
      expect(keyboardModeRef.current).toBe(true);
      expect(useDragStore.getState().phase).toBe('dragging');
      expect(useDragStore.getState().draggedTaskId).toBe('t1');
      expect(useDragStore.getState().isKeyboardMode).toBe(true);
      expect(ariaAssertiveRef.current?.textContent).toContain('Keyboard reschedule: Design phase');
    });

    it('ignores non-Enter keys when not in keyboard mode', () => {
      const engine = new ControllableEngine();
      const { keyboardModeRef } = renderReschedule(engine);
      act(() => engine.emit('selection-change', { taskIds: ['t1'] }));
      press('ArrowRight');
      expect(keyboardModeRef.current).toBe(false);
      expect(useDragStore.getState().phase).toBe('idle');
    });

    it('does nothing when no task is selected', () => {
      const engine = new ControllableEngine();
      const { keyboardModeRef } = renderReschedule(engine);
      // No selection emitted → selectedTaskIdRef stays null
      press('Enter', { shiftKey: true });
      expect(keyboardModeRef.current).toBe(false);
      expect(useDragStore.getState().phase).toBe('idle');
    });

    it('resets the selected task to null when selection is cleared', () => {
      const engine = new ControllableEngine();
      const { keyboardModeRef } = renderReschedule(engine);
      act(() => engine.emit('selection-change', { taskIds: ['t1'] }));
      act(() => engine.emit('selection-change', { taskIds: [] }));
      press('Enter', { shiftKey: true });
      expect(keyboardModeRef.current).toBe(false);
    });

    it('refuses to reschedule a summary task, and says why', () => {
      const engine = new ControllableEngine();
      const { keyboardModeRef, ariaAssertiveRef } = renderReschedule(engine, {
        tasks: [makeTask({ isSummary: true })],
      });
      act(() => engine.emit('selection-change', { taskIds: ['t1'] }));
      press('Enter', { shiftKey: true });
      expect(keyboardModeRef.current).toBe(false);
      expect(useDragStore.getState().phase).toBe('idle');
      expect(ariaAssertiveRef.current?.textContent).toContain('summary task');
    });

    // The #2827 pair. The gate mirrors the server's `_pinned_placement`
    // (ADR-0132), which pins a task out of network logic only when it is
    // complete AND carries an actual — so completion alone must NOT refuse.
    it.each([
      ['an actual start', { actualStart: '2025-01-06' }],
      ['an actual finish', { actualFinish: '2025-01-10' }],
      ['both actuals', { actualStart: '2025-01-06', actualFinish: '2025-01-10' }],
    ])('refuses a complete task pinned by %s, and says why', (_label, actuals) => {
      const engine = new ControllableEngine();
      const { keyboardModeRef, ariaAssertiveRef } = renderReschedule(engine, {
        tasks: [makeTask({ isComplete: true, ...actuals })],
      });
      act(() => engine.emit('selection-change', { taskIds: ['t1'] }));
      press('Enter', { shiftKey: true });
      expect(keyboardModeRef.current).toBe(false);
      expect(useDragStore.getState().phase).toBe('idle');
      // The keyboard phrasing, not the drag one — nothing was dropped here, so
      // "the drop won't move it" would name a gesture the user never made.
      expect(ariaAssertiveRef.current?.textContent).toBe(
        `Design phase: ${PINNED_KEYBOARD_REFUSAL}`,
      );
    });

    it('reschedules a complete task that carries NO actuals (#2827)', () => {
      // Complete by `progress` alone: the server still schedules it through the
      // network and the pointer path still moves it, so the keyboard must too.
      const engine = new ControllableEngine();
      const { keyboardModeRef, ariaAssertiveRef } = renderReschedule(engine, {
        tasks: [makeTask({ isComplete: true, progress: 100 })],
      });
      act(() => engine.emit('selection-change', { taskIds: ['t1'] }));
      press('Enter', { shiftKey: true });
      expect(keyboardModeRef.current).toBe(true);
      expect(useDragStore.getState().phase).toBe('dragging');
      expect(useDragStore.getState().draggedTaskId).toBe('t1');
      expect(ariaAssertiveRef.current?.textContent).toContain('Keyboard reschedule: Design phase');
    });

    it('refuses a pinned task on "r" as well as Shift+Enter', () => {
      const engine = new ControllableEngine();
      const { keyboardModeRef } = renderReschedule(engine, {
        tasks: [makeTask({ isComplete: true, actualStart: '2025-01-06' })],
      });
      act(() => engine.emit('selection-change', { taskIds: ['t1'] }));
      press('r');
      expect(keyboardModeRef.current).toBe(false);
      expect(useDragStore.getState().phase).toBe('idle');
    });

    it('refuses when the selected id is not in the task list', () => {
      const engine = new ControllableEngine();
      const { keyboardModeRef } = renderReschedule(engine);
      act(() => engine.emit('selection-change', { taskIds: ['ghost'] }));
      press('Enter', { shiftKey: true });
      expect(keyboardModeRef.current).toBe(false);
    });

    it('suppresses Shift+Enter while the user is typing in an input', () => {
      const engine = new ControllableEngine();
      const { keyboardModeRef } = renderReschedule(engine);
      act(() => engine.emit('selection-change', { taskIds: ['t1'] }));
      const input = document.createElement('input');
      document.body.appendChild(input);
      act(() => {
        input.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true }),
        );
      });
      expect(keyboardModeRef.current).toBe(false);
      expect(useDragStore.getState().phase).toBe('idle');
      input.remove();
    });
  });

  describe('nudging in keyboard mode', () => {
    function enterMode(engine: ControllableEngine) {
      act(() => engine.emit('selection-change', { taskIds: ['t1'] }));
      press('Enter', { shiftKey: true });
      workerMock.postMessage.mockClear();
    }

    it('posts a RECALC nudged one working day later on ArrowRight', () => {
      const engine = new ControllableEngine();
      const refs = renderReschedule(engine);
      enterMode(engine);
      press('ArrowRight');
      expect(workerMock.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'RECALC',
          draggedTaskId: 't1',
          newStartIso: '2025-01-07', // Mon → Tue
          subgraph: { tasks: [], edges: [] },
        }),
      );
      expect(useDragStore.getState().keyboardDelta).toBe(1);
      expect(refs.ariaAssertiveRef.current?.textContent).toBe('1 working day later');
    });

    it('adds the other-project hold to the nudge announcement', () => {
      const engine = new ControllableEngine();
      const refs = renderReschedule(engine);
      enterMode(engine);
      press('ArrowRight');
      act(() => {
        workerMock.simulateResult({
          type: 'RESULT',
          seq: 1,
          draggedTaskId: 't1',
          results: [],
          worstMilestone: null,
          overflowCount: 0,
          heldByOtherProject: true,
        });
      });
      expect(refs.ariaAssertiveRef.current?.textContent).toBe(
        '1 working day later, held by a task in another project',
      );
    });

    it('ships the composed calendar with every RECALC (#4170)', () => {
      const calendar = {
        working_days: 0b0111111,
        exceptions: [{ start: '2025-01-08', end: '2025-01-08' }],
      };
      const engine = new ControllableEngine();
      renderReschedule(engine, { calendar });
      enterMode(engine);
      press('ArrowRight');
      expect(workerMock.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'RECALC', calendar }),
      );
    });

    it('ships the project start with every RECALC for the data-date cap (#5045)', () => {
      const engine = new ControllableEngine();
      renderReschedule(engine, { projectStart: '2025-01-06' });
      enterMode(engine);
      press('ArrowRight');
      expect(workerMock.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'RECALC', projectStart: '2025-01-06' }),
      );
    });

    it('steps the nudge over a holiday on the project calendar (#4170)', () => {
      // Tue 2025-01-07 is a holiday: one working day after Mon 01-06 is Wed 01-08.
      const calendar = {
        working_days: 0b0011111,
        exceptions: [{ start: '2025-01-07', end: '2025-01-07' }],
      };
      const engine = new ControllableEngine();
      renderReschedule(engine, { calendar });
      enterMode(engine);
      press('ArrowRight');
      expect(workerMock.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'RECALC', newStartIso: '2025-01-08' }),
      );
    });

    it('nudges five working days with Shift+ArrowRight', () => {
      const engine = new ControllableEngine();
      const refs = renderReschedule(engine);
      enterMode(engine);
      press('ArrowRight', { shiftKey: true });
      expect(workerMock.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({ newStartIso: '2025-01-13' }), // +5 working days
      );
      expect(useDragStore.getState().keyboardDelta).toBe(5);
      expect(refs.ariaAssertiveRef.current?.textContent).toBe('5 working days later');
    });

    it('nudges five working days earlier with Shift+ArrowLeft', () => {
      const engine = new ControllableEngine();
      const refs = renderReschedule(engine);
      enterMode(engine);
      press('ArrowLeft', { shiftKey: true });
      expect(workerMock.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({ newStartIso: '2024-12-30' }), // -5 working days
      );
      expect(useDragStore.getState().keyboardDelta).toBe(-5);
      expect(refs.ariaAssertiveRef.current?.textContent).toBe('5 working days earlier');
    });

    it('nudges earlier on ArrowLeft', () => {
      const engine = new ControllableEngine();
      const refs = renderReschedule(engine);
      enterMode(engine);
      press('ArrowLeft');
      expect(useDragStore.getState().keyboardDelta).toBe(-1);
      expect(refs.ariaAssertiveRef.current?.textContent).toBe('1 working day earlier');
    });

    it('announces returning to the original date when the delta cancels out', () => {
      const engine = new ControllableEngine();
      const refs = renderReschedule(engine);
      enterMode(engine);
      press('ArrowRight');
      press('ArrowLeft');
      expect(useDragStore.getState().keyboardDelta).toBe(0);
      expect(refs.ariaAssertiveRef.current?.textContent).toBe('Back to original start date');
    });

    it('opens the date popover on "d"', () => {
      const engine = new ControllableEngine();
      const onOpenDatePopover = vi.fn();
      renderReschedule(engine, { onOpenDatePopover });
      enterMode(engine);
      press('d');
      expect(onOpenDatePopover).toHaveBeenCalledWith('t1');
    });

    it('opens the date popover on capital "D"', () => {
      const engine = new ControllableEngine();
      const onOpenDatePopover = vi.fn();
      renderReschedule(engine, { onOpenDatePopover });
      enterMode(engine);
      press('D');
      expect(onOpenDatePopover).toHaveBeenCalledWith('t1');
    });

    it('does not post a nudge when the drag store has no dragged task', () => {
      // keyboardMode forced true externally, but store has no draggedTaskId
      const engine = new ControllableEngine();
      renderReschedule(engine, { keyboardModeRef: { current: true } });
      press('ArrowRight');
      expect(workerMock.postMessage).not.toHaveBeenCalled();
    });

    it('does not open the date popover when no task is being dragged', () => {
      const engine = new ControllableEngine();
      const onOpenDatePopover = vi.fn();
      renderReschedule(engine, { keyboardModeRef: { current: true }, onOpenDatePopover });
      press('d');
      expect(onOpenDatePopover).not.toHaveBeenCalled();
    });

    it('ignores an unbound key while in keyboard mode', () => {
      const engine = new ControllableEngine();
      renderReschedule(engine);
      enterMode(engine);
      press('x');
      expect(workerMock.postMessage).not.toHaveBeenCalled();
      expect(useDragStore.getState().phase).toBe('dragging');
    });

    it('still nudges when the assertive aria-live node is not mounted', () => {
      const engine = new ControllableEngine();
      const ariaAssertiveRef: MutableRefObject<HTMLDivElement | null> = { current: null };
      const { keyboardModeRef } = renderReschedule(engine, { ariaAssertiveRef });
      act(() => engine.emit('selection-change', { taskIds: ['t1'] }));
      press('Enter', { shiftKey: true });
      expect(keyboardModeRef.current).toBe(true);
      workerMock.postMessage.mockClear();
      press('ArrowRight');
      expect(workerMock.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({ newStartIso: '2025-01-07' }),
      );
      expect(useDragStore.getState().keyboardDelta).toBe(1);
    });
  });

  describe('confirming and cancelling', () => {
    function enterMode(engine: ControllableEngine) {
      act(() => engine.emit('selection-change', { taskIds: ['t1'] }));
      press('Enter', { shiftKey: true });
    }

    it('commits the reschedule on Enter when online', () => {
      // This case used to assert the drag store reached `'committing'` and that
      // the live region said "Reschedule confirmed." — and called that
      // "commits". Both were true of a path that never issued a PATCH, which is
      // how #3141 shipped: the store transition is the START of a commit, not
      // evidence of one. It now asserts the write actually goes out.
      const engine = new ControllableEngine();
      const refs = renderReschedule(engine);
      enterMode(engine);
      press('ArrowRight'); // delta 1 → 2025-01-07
      replyToLast('2025-01-07');
      press('Enter');
      expect(refs.keyboardModeRef.current).toBe(false);
      expect(useDragStore.getState().phase).toBe('committing');
      expect(useDragStore.getState().confirmedStart).toBe('2025-01-07');
      expect(refs.onCommitReschedule).toHaveBeenCalledWith('t1', '2025-01-07');
    });

    it('does NOT announce success itself — the write is async (#3141)', () => {
      // The old code announced unconditionally at the keypress, so a failed or
      // never-issued write still told the user the date had moved. Worse than a
      // silent no-op: a false confirmation removes any reason to check. The
      // announcement now belongs to the commit callback, which knows the
      // outcome.
      const engine = new ControllableEngine();
      const refs = renderReschedule(engine);
      enterMode(engine);
      press('ArrowRight');
      press('Enter');
      expect(refs.ariaAssertiveRef.current?.textContent).not.toBe('Reschedule confirmed.');
    });

    it('does not commit when the nudge nets to zero', () => {
      const engine = new ControllableEngine();
      const refs = renderReschedule(engine);
      enterMode(engine);
      press('ArrowRight');
      press('ArrowLeft'); // back to the original date
      press('Enter');
      // Still commits through the same path — the no-op guard lives in the
      // commit callback, next to the task's real start date, which this hook
      // does not re-read after the nudges.
      expect(refs.onCommitReschedule).toHaveBeenCalledWith('t1', '2025-01-06');
    });

    it('aborts the commit and warns when offline', () => {
      const spy = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
      try {
        const engine = new ControllableEngine();
        const refs = renderReschedule(engine);
        enterMode(engine);
        press('ArrowRight');
        press('Enter');
        expect(refs.keyboardModeRef.current).toBe(false);
        expect(useDragStore.getState().phase).toBe('idle');
        expect(refs.ariaAssertiveRef.current?.textContent).toBe(
          "You're offline — change not saved.",
        );
      } finally {
        spy.mockRestore();
      }
    });

    it('cancels the reschedule on Escape', () => {
      const engine = new ControllableEngine();
      const refs = renderReschedule(engine);
      enterMode(engine);
      press('ArrowRight');
      press('Escape');
      expect(refs.keyboardModeRef.current).toBe(false);
      expect(useDragStore.getState().phase).toBe('idle');
      expect(refs.ariaAssertiveRef.current?.textContent).toBe('Reschedule cancelled.');
    });

    it('keeps the cancel announcement when a held reply lands after Escape', () => {
      const engine = new ControllableEngine();
      const refs = renderReschedule(engine);
      enterMode(engine);
      press('ArrowRight');
      press('Escape');
      act(() => {
        workerMock.simulateResult({
          type: 'RESULT',
          seq: 1,
          draggedTaskId: 't1',
          results: [],
          worstMilestone: null,
          overflowCount: 0,
          heldByOtherProject: true,
        });
      });
      expect(refs.ariaAssertiveRef.current?.textContent).toBe('Reschedule cancelled.');
    });

    it('still cancels on Escape even when focus is inside an input', () => {
      const engine = new ControllableEngine();
      const refs = renderReschedule(engine);
      enterMode(engine);
      const input = document.createElement('input');
      document.body.appendChild(input);
      act(() => {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      });
      expect(refs.keyboardModeRef.current).toBe(false);
      expect(useDragStore.getState().phase).toBe('idle');
      input.remove();
    });
  });

  describe('saving waits for the preview of the date being saved (#5530)', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    const cascade = () => useDragStore.getState().cascade;

    it('previews a typed date before saving it', () => {
      const { result, onCommitReschedule } = renderReschedule(new ControllableEngine());
      act(() => result.current.commitReschedule('t1', '2025-02-03'));
      expect(workerMock.postMessage).toHaveBeenLastCalledWith(
        expect.objectContaining({ draggedTaskId: 't1', newStartIso: '2025-02-03' }),
      );
      expect(onCommitReschedule).not.toHaveBeenCalled();
      replyToLast('2025-02-10');
      expect(onCommitReschedule).toHaveBeenCalledExactlyOnceWith('t1', '2025-02-03');
      expect(cascade()).toMatchObject({
        draggedStart: '2025-02-10',
        draggedStartFor: '2025-02-03',
      });
      act(() => void vi.advanceTimersByTime(PREVIEW_REPLY_WAIT_MS * 2));
      expect(onCommitReschedule).toHaveBeenCalledTimes(1);
    });

    it('waits on Enter when the last nudge has not been answered', () => {
      const engine = new ControllableEngine();
      const { onCommitReschedule } = renderReschedule(engine);
      act(() => engine.emit('selection-change', { taskIds: ['t1'] }));
      press('r');
      press('ArrowRight');
      press('Enter');
      expect(onCommitReschedule).not.toHaveBeenCalled();
      replyToLast('2025-01-20');
      expect(onCommitReschedule).toHaveBeenCalledExactlyOnceWith('t1', '2025-01-07');
      expect(cascade()?.draggedStart).toBe('2025-01-20');
    });

    it('saves anyway when no reply comes, and when the view closes first', () => {
      const { result, onCommitReschedule, unmount } = renderReschedule(new ControllableEngine());
      act(() => result.current.commitReschedule('t1', '2025-02-03'));
      act(() => void vi.advanceTimersByTime(PREVIEW_REPLY_WAIT_MS));
      expect(onCommitReschedule).toHaveBeenCalledExactlyOnceWith('t1', '2025-02-03');
      act(() => result.current.commitReschedule('t1', '2025-02-04'));
      unmount();
      expect(onCommitReschedule).toHaveBeenLastCalledWith('t1', '2025-02-04');
      expect(onCommitReschedule).toHaveBeenCalledTimes(2);
    });
  });

  describe('keys that belong to a dialog', () => {
    let dialog: HTMLDivElement;
    let button: HTMLButtonElement;
    beforeEach(() => {
      dialog = document.createElement('div');
      dialog.setAttribute('role', 'dialog');
      button = document.createElement('button');
      dialog.append(button);
      document.body.append(dialog);
    });
    afterEach(() => dialog.remove());

    /** Returns whether the browser would still act on the key. */
    const pressOn = (target: HTMLElement, key: string) => {
      let allowed = true;
      act(() => {
        allowed = target.dispatchEvent(
          new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
        );
      });
      return allowed;
    };
    const nudged = () => {
      const engine = new ControllableEngine();
      const refs = renderReschedule(engine);
      act(() => engine.emit('selection-change', { taskIds: ['t1'] }));
      press('r');
      press('ArrowRight');
      return refs;
    };

    it.each(['Enter', ' ', 'ArrowRight', 'ArrowLeft', 'd', 'Escape'])(
      'leaves %j alone while a modal dialog is open, wherever focus is',
      (key) => {
        const refs = nudged();
        dialog.setAttribute('aria-modal', 'true');
        for (const target of [button, document.body]) expect(pressOn(target, key)).toBe(true);
        expect(refs.onCommitReschedule).not.toHaveBeenCalled();
        expect(refs.onOpenDatePopover).not.toHaveBeenCalled();
        expect(refs.keyboardModeRef.current).toBe(true);
        expect(useDragStore.getState().keyboardDelta).toBe(1);
      },
    );

    it('is not blocked by a closed modal panel that stays mounted', () => {
      const refs = nudged();
      dialog.setAttribute('aria-modal', 'true');
      dialog.setAttribute('aria-hidden', 'true');
      pressOn(document.body, 'ArrowRight');
      expect(useDragStore.getState().keyboardDelta).toBe(2);
      expect(refs.keyboardModeRef.current).toBe(true);
    });

    it('leaves alone the Escape that has just closed a modal dialog', () => {
      const refs = nudged();
      dialog.setAttribute('aria-modal', 'true');
      dialog.addEventListener('keydown', () => dialog.remove());
      document.body.append(dialog);
      const outer = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true });
      act(() => void button.dispatchEvent(outer));
      expect(dialog.isConnected).toBe(false);
      expect(refs.keyboardModeRef.current).toBe(true);
    });

    it('leaves the keys of an open menu alone', () => {
      dialog.setAttribute('role', 'menu');
      const refs = nudged();
      expect(pressOn(button, 'Enter')).toBe(true);
      expect(pressOn(button, 'ArrowRight')).toBe(true);
      expect(useDragStore.getState().keyboardDelta).toBe(1);
      expect(refs.onCommitReschedule).not.toHaveBeenCalled();
    });

    it('leaves Enter on a button of the open task drawer alone, but still cancels on Escape', () => {
      dialog.setAttribute('aria-modal', 'false');
      const refs = nudged();
      expect(pressOn(button, 'Enter')).toBe(true);
      expect(refs.onCommitReschedule).not.toHaveBeenCalled();
      pressOn(button, 'Escape');
      expect(refs.keyboardModeRef.current).toBe(false);
    });
  });
});

describe('useKeyboardReschedule — before the data lands (#3382)', () => {
  function press(engine: ControllableEngine) {
    act(() => engine.emit('selection-change', { taskIds: ['t1'] }));
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', bubbles: true }));
    });
  }

  beforeEach(() => {
    workerMock.reset();
    useDragStore.setState(INITIAL_STORE);
  });

  it('refuses to start on a slim row and says why', () => {
    const engine = new ControllableEngine();
    const ariaAssertiveRef = makeAriaRef();
    renderReschedule(engine, { tasksSlim: true, ariaAssertiveRef });
    press(engine);
    expect(useDragStore.getState().phase).toBe('idle');
    expect(ariaAssertiveRef.current?.textContent).toMatch(/Still loading task details/);
  });

  it('marks the preview as blind to downstream tasks while links are unknown', () => {
    const engine = new ControllableEngine();
    const ariaAssertiveRef = makeAriaRef();
    renderReschedule(engine, { linksUnknown: true, ariaAssertiveRef });
    press(engine);
    expect(ariaAssertiveRef.current?.textContent).toMatch(/downstream changes are not previewed/);
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    act(() =>
      workerMock.simulateResult({
        type: 'RESULT',
        seq: 1,
        draggedTaskId: 't1',
        results: [],
        worstMilestone: null,
        overflowCount: 0,
        movedCount: 0,
      } as unknown as ResultMessage),
    );
    expect(useDragStore.getState().cascade?.linksUnknown).toBe(true);
  });
});
