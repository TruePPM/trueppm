import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createRef, type ReactNode, type MutableRefObject } from 'react';
import { createElement } from 'react';
import { useScheduleCommit } from './useScheduleCommit';
import { useDragCpm } from '@/hooks/useDragCpm';
import { useScheduleStore } from '@/stores/scheduleStore';
import { useDragStore } from '@/stores/dragStore';
import { GanttEngineStub } from './engine';
import type { GanttEngine, GanttEngineEventMap, GanttScaleData } from './engine';
import type { Task, ApiSprint } from '@/types';
import { axiosRefusal } from '@/test/axiosError';
import { useDemoOverlayStore } from '@/stores/demoOverlayStore';
import { useReconcileStore } from '@/stores/reconcileStore';
import { queryClient } from '@/lib/queryClient';

const { patchMock } = vi.hoisted(() => ({
  patchMock: vi.fn().mockResolvedValue({ data: {} }),
}));

const workerPost = vi.hoisted(() => vi.fn());
vi.mock('@/workers/createCpmWorker', () => ({
  createCpmWorker: vi.fn(() => ({ postMessage: workerPost, terminate: vi.fn(), onmessage: null })),
}));

vi.mock('@/api/client', () => ({
  apiClient: { patch: patchMock },
}));

// Day-1 = 0 px so leftToDate(0) = "2026-01-01". 1 px = 1 day.
const MOCK_SCALES: GanttScaleData = {
  start: new Date('2026-01-01T00:00:00Z'),
  end: new Date('2026-12-31T00:00:00Z'),
  totalWidth: 365,
  zoomLevel: 'day',
  pxPerMs: 1 / 86_400_000,
};

class ControllableEngine extends GanttEngineStub {
  private _map = new Map<string, Set<(p: unknown) => void>>();
  override readonly scales: GanttScaleData | null = MOCK_SCALES;
  override readonly scrollLeft: number = 0;
  updateTaskCalls: Array<{ id: string; patch: Partial<Task> }> = [];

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

  override updateTask(id: string, patch: Partial<Task>): void {
    this.updateTaskCalls.push({ id, patch });
  }
}

const TASK_A: Task = {
  id: 't1',
  wbs: '1',
  name: 'Task 1',
  start: '2026-01-10',
  finish: '2026-01-15',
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
};

const TASK_SPRINT: Task = {
  ...TASK_A,
  id: 't2',
  name: 'Sprint Task',
  sprintId: 'sp1',
};

// Calendar-consistent weekend fixture for resize math (#951). A 2-working-day
// task spanning a weekend: start Fri 2026-01-09, finish Mon 2026-01-12 (Sat/Sun
// are non-working) → duration 2. In the 1px/day MOCK_SCALES its bar's exclusive
// right edge (dateToRight) sits at day-12 px: 2026-01-12 is day 11, +1 day.
const TASK_WEEKEND: Task = {
  ...TASK_A,
  id: 'tw',
  name: 'Weekend Task',
  start: '2026-01-09',
  finish: '2026-01-12',
  duration: 2,
};

/**
 * Mon 2026-01-12 → Fri 2026-01-16, 5 working days (#2561). Finishing on a Friday is
 * the setup where dragging the handle 1–2 columns right lands on non-working time.
 */
const TASK_FRIDAY_FINISH: Task = {
  ...TASK_A,
  id: 'tf',
  name: 'Friday Finish',
  start: '2026-01-12',
  finish: '2026-01-16',
  duration: 5,
};

/** Mon–Fri (1+2+4+8+16) plus Saturday (32) — a six-day work week. */
const MASK_MON_SAT = 63;

const SPRINT_ACTIVE: ApiSprint = {
  id: 'sp1',
  server_version: 1,
  short_id: 'A1',
  short_id_display: 'SP-A1',
  name: 'Q2 2026',
  goal: '',
  notes: '',
  start_date: '2026-01-01',
  finish_date: '2026-01-14',
  state: 'ACTIVE',
  target_milestone: null,
  target_milestone_detail: null,
  committed_points: null,
  committed_task_count: null,
  completed_points: null,
  completed_task_count: null,
} as ApiSprint;

function makeAriaRef(): MutableRefObject<HTMLDivElement | null> {
  const ref = createRef<HTMLDivElement>() as MutableRefObject<HTMLDivElement | null>;
  ref.current = document.createElement('div');
  return ref;
}

function makeContainerRef(): MutableRefObject<HTMLDivElement | null> {
  const ref = createRef<HTMLDivElement>() as MutableRefObject<HTMLDivElement | null>;
  const el = document.createElement('div');
  // Mock getBoundingClientRect so the hook's anchor math is deterministic.
  Object.defineProperty(el, 'getBoundingClientRect', {
    value: () => ({
      left: 100,
      top: 50,
      right: 1000,
      bottom: 800,
      width: 900,
      height: 750,
      x: 100,
      y: 50,
      toJSON: () => ({}),
    }),
  });
  ref.current = el;
  return ref;
}

/** An engine that has not laid out its scales yet — every gesture must no-op. */
class ScalelessEngine extends ControllableEngine {
  override readonly scales: GanttScaleData | null = null;
}

function renderCommit(
  engine: ControllableEngine,
  opts: {
    tasks?: Task[];
    /** Override the visible-task list (defaults to `tasks`). Used to exercise the
     *  computeAnchor row-not-found path where a task exists in allTasks but not
     *  in the currently rendered rows. */
    visibleTasks?: Task[];
    sprints?: ApiSprint[];
    projectStartDate?: string | null;
    effectiveFloorDate?: string | null;
    /** Force a container ref whose `.current` is null (computeAnchor bails). */
    nullContainer?: boolean;
    projectId?: string | null;
    /** Force an aria-live ref whose `.current` is null (announcements skipped). */
    nullAria?: boolean;
    /** Project working-day bitmask (#2561). Omitted → the hook's Mon–Fri fallback. */
    workingDaysMask?: number | null;
    /** The composed calendar (#4170). Omitted → the mask alone. */
    calendar?: { working_days: number; exceptions: { start: string; end: string }[] } | null;
  } = {},
) {
  const ariaAssertiveRef = opts.nullAria
    ? (createRef<HTMLDivElement>() as MutableRefObject<HTMLDivElement | null>)
    : makeAriaRef();
  const canvasContainerRef = opts.nullContainer
    ? (createRef<HTMLDivElement>() as MutableRefObject<HTMLDivElement | null>)
    : makeContainerRef();
  const tasks = opts.tasks ?? [TASK_A];
  const sprints = opts.sprints ?? [];

  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });

  function Wrapper({ children }: { children: ReactNode }) {
    return createElement(QueryClientProvider, { client: qc }, children);
  }

  const view = renderHook(
    () =>
      useScheduleCommit({
        engine,
        projectId: opts.projectId === undefined ? 'p1' : opts.projectId,
        projectStartDate: opts.projectStartDate ?? null,
        effectiveFloorDate: opts.effectiveFloorDate ?? null,
        workingDaysMask: opts.workingDaysMask,
        calendar: opts.calendar,
        visibleTasks: opts.visibleTasks ?? tasks,
        allTasks: tasks,
        sprints,
        canvasContainerRef,
        ariaAssertiveRef,
      }),
    { wrapper: Wrapper },
  );

  return { ...view, ariaAssertiveRef, canvasContainerRef, qc };
}

beforeEach(() => {
  patchMock.mockClear();
  patchMock.mockResolvedValue({ data: {} });
  useScheduleStore.setState({
    zoomLevel: 'week',
    selectedTaskId: null,
    scrollToTaskId: null,
    scheduleError: null,
    scheduleActionToast: null,
    setSelectedTaskId: useScheduleStore.getState().setSelectedTaskId,
    scrollToTask: useScheduleStore.getState().scrollToTask,
    setScheduleError: useScheduleStore.getState().setScheduleError,
    setScheduleActionToast: useScheduleStore.getState().setScheduleActionToast,
  });
});

describe('useScheduleCommit', () => {
  it('does not open the popover on a cancelled drag-task-end', () => {
    const engine = new ControllableEngine();
    const { result } = renderCommit(engine);
    act(() => engine.emit('drag-task-end', { id: 't1', left: 100, cancelled: true }));
    expect(result.current.state).toBeNull();
  });

  it('does not open the popover when drag-end lands on the same day (no net move)', () => {
    const engine = new ControllableEngine();
    const { result } = renderCommit(engine);
    // TASK_A.start = 2026-01-10, which corresponds to day 9 → x = 9 * 86_400_000 px * pxPerMs.
    // With pxPerMs = 1/86_400_000, day 9 = 9 px from origin (UTC-only arithmetic per rule 56).
    act(() => engine.emit('drag-task-end', { id: 't1', left: 9, cancelled: false }));
    expect(result.current.state).toBeNull();
    expect(engine.updateTaskCalls).toHaveLength(0);
  });

  it('opens the popover on a real drag and moves the bar via engine.updateTask', () => {
    const engine = new ControllableEngine();
    const { result } = renderCommit(engine);
    // Day 30 → Sat 2026-01-31 in our deterministic 1-px-per-day scale, which the
    // server snaps FORWARD to Mon 02-02 as an SNET — so the proposal says 02-02 (#4170).
    act(() => engine.emit('drag-task-end', { id: 't1', left: 30, cancelled: false }));
    expect(result.current.state).not.toBeNull();
    expect(result.current.state!.action.kind).toBe('reschedule');
    expect(result.current.state!.action).toMatchObject({
      kind: 'reschedule',
      oldStartIso: '2026-01-10',
      newStartIso: '2026-02-02',
    });
    expect(result.current.state!.originalStart).toBe('2026-01-10');
    expect(result.current.state!.newStart).toBe('2026-02-02');
    expect(engine.updateTaskCalls).toHaveLength(1);
    expect(engine.updateTaskCalls[0]?.id).toBe('t1');
    expect(engine.updateTaskCalls[0]?.patch.start).toBe('2026-02-02');
    expect(typeof engine.updateTaskCalls[0]?.patch.finish).toBe('string');
  });

  describe('drop earlier than the network allows (#5194)', () => {
    afterEach(() => useDragStore.setState({ cascade: null }));

    /** The preview's answer for one drop, as `useDragCpm` writes it to the store. */
    function heldBy(
      taskId: string,
      draggedStart: string,
      draggedStartFor: string,
      draggedAtDayEnd = false,
      heldByOtherProject = false,
    ): void {
      useDragStore.setState({
        cascade: {
          taskId,
          movedCount: 0,
          finishDeltaDays: 0,
          draggedStart,
          draggedAtDayEnd,
          draggedStartFor,
          heldByOtherProject,
        },
      });
    }

    it('shows the held start but Confirm saves the raw drop as the SNET', async () => {
      const engine = new ControllableEngine();
      const { result } = renderCommit(engine);
      // Day 3 → Sun 2026-01-04, snapped to Mon 01-05: the raw drop. The preview
      // held THIS drop at its predecessors' floor, Thu 01-08.
      heldBy('t1', '2026-01-08', '2026-01-04');
      act(() => engine.emit('drag-task-end', { id: 't1', left: 3, cancelled: false }));
      expect(result.current.state!.newStart).toBe('2026-01-08');
      expect(result.current.state!.plannedStart).toBe('2026-01-05');
      expect(result.current.state!.action).toMatchObject({ newStartIso: '2026-01-08' });
      expect(engine.updateTaskCalls[0]?.patch.start).toBe('2026-01-08');
      act(() => result.current.handleConfirm());
      await waitFor(() =>
        expect(patchMock).toHaveBeenCalledWith(
          '/tasks/t1/',
          { planned_start: '2026-01-05' },
          { demoRefusalHandled: true },
        ),
      );
    });

    it('ignores a held start computed for an earlier pointer position (stale RESULT)', () => {
      const engine = new ControllableEngine();
      const { result } = renderCommit(engine);
      // The last reply to ARRIVE answered a drop on 01-02; the release is on 01-04
      // and its own reply has not landed yet.
      heldBy('t1', '2026-01-08', '2026-01-02');
      act(() => engine.emit('drag-task-end', { id: 't1', left: 3, cancelled: false }));
      expect(result.current.state!.newStart).toBe('2026-01-05');
      expect(engine.updateTaskCalls[0]?.patch.start).toBe('2026-01-05');
    });

    it('ignores a held start that is not later than the drop — a floor only pushes later', () => {
      const engine = new ControllableEngine();
      const { result } = renderCommit(engine);
      heldBy('t1', '2026-01-02', '2026-01-04');
      act(() => engine.emit('drag-task-end', { id: 't1', left: 3, cancelled: false }));
      expect(result.current.state!.newStart).toBe('2026-01-05');
    });

    const cachedRow = (qc: QueryClient) => qc.getQueryData<Task[]>(['tasks', 'p1'])?.[0];

    it('a held keyboard reschedule draws the held start and says what was saved (#5530)', async () => {
      const { result, qc, ariaAssertiveRef } = renderCommit(new ControllableEngine());
      qc.setQueryData<Task[]>(['tasks', 'p1'], [TASK_A]);
      heldBy('t1', '2026-01-08', '2026-01-04');
      act(() => result.current.commitKeyboardReschedule('t1', '2026-01-04'));
      await waitFor(() =>
        expect(patchMock).toHaveBeenCalledWith('/tasks/t1/', { planned_start: '2026-01-05' }),
      );
      expect(cachedRow(qc)).toMatchObject({ start: '2026-01-08', finish: '2026-01-14' });
      await waitFor(() =>
        expect(ariaAssertiveRef.current?.textContent).toMatch(
          /^Reschedule confirmed\. Saved: start no earlier than .*5.* The schedule places this task at .*8/,
        ),
      );
      expect(useScheduleStore.getState().scheduleActionToast?.message).toMatch(
        /start no earlier than/,
      );
    });

    it('a keyboard reschedule nothing holds draws the requested start', async () => {
      const { result, qc } = renderCommit(new ControllableEngine());
      qc.setQueryData<Task[]>(['tasks', 'p1'], [TASK_A]);
      act(() => result.current.commitKeyboardReschedule('t1', '2026-01-05'));
      await waitFor(() => expect(cachedRow(qc)?.start).toBe('2026-01-05'));
    });

    it.each([
      ['a pointer drop', true],
      ['a keyboard reschedule', false],
    ])(
      'snap to project start after %s draws where the task is held (#5530)',
      async (_n, pointer) => {
        const engine = new ControllableEngine();
        const { result, qc, ariaAssertiveRef } = renderCommit(engine, {
          projectStartDate: '2026-01-06',
        });
        qc.setQueryData<Task[]>(['tasks', 'p1'], [TASK_A]);
        heldBy('t1', '2026-01-08', '2026-01-04');
        if (pointer) {
          act(() => engine.emit('drag-task-end', { id: 't1', left: 3, cancelled: false }));
          act(() => result.current.handleConfirm());
        } else {
          act(() => result.current.commitKeyboardReschedule('t1', '2026-01-04'));
        }
        expect(result.current.beforeStartPrompt).not.toBeNull();
        act(() => result.current.handleSnapToProjectStart());
        await waitFor(() =>
          expect(patchMock).toHaveBeenCalledWith('/tasks/t1/', { planned_start: '2026-01-06' }),
        );
        expect(engine.updateTaskCalls.at(-1)?.patch).toMatchObject({ start: '2026-01-08' });
        expect(cachedRow(qc)?.start).toBe('2026-01-08');
        await waitFor(() =>
          expect(ariaAssertiveRef.current?.textContent).toBe(
            'Snapped to the project start date. Saved: start no earlier than Jan 6. The schedule places this task at Jan 8.',
          ),
        );
        expect(useScheduleStore.getState().scheduleActionToast?.message).toBe(
          'Saved: start no earlier than Jan 6.',
        );
      },
    );

    it('a snap to project start that nothing holds says only that it snapped', async () => {
      const { result, ariaAssertiveRef } = renderCommit(new ControllableEngine(), {
        projectStartDate: '2026-01-06',
      });
      // Held at the project start itself, which is where the snap puts it.
      heldBy('t1', '2026-01-06', '2026-01-04');
      act(() => result.current.commitKeyboardReschedule('t1', '2026-01-04'));
      act(() => result.current.handleSnapToProjectStart());
      await waitFor(() =>
        expect(ariaAssertiveRef.current?.textContent).toBe('Snapped to the project start date.'),
      );
      expect(useScheduleStore.getState().scheduleActionToast).toBeNull();
    });

    it.each([
      [
        'the network holds draws and names the held start',
        '2026-01-08',
        '2026-01-08',
        'Project start moved; task scheduled. Saved: start no earlier than Jan 5. The schedule places this task at Jan 8.',
        'Saved: start no earlier than Jan 5.',
      ],
      [
        'only the old project start held draws the requested start',
        '2026-01-06',
        '2026-01-05',
        'Project start moved; task scheduled.',
        undefined,
      ],
    ])(
      'moving the project start for a task %s (#5530)',
      async (_n, heldStart, drawn, announced, toast) => {
        const { result, qc, ariaAssertiveRef } = renderCommit(new ControllableEngine(), {
          projectStartDate: '2026-01-06',
        });
        qc.setQueryData<Task[]>(['tasks', 'p1'], [TASK_A]);
        heldBy('t1', heldStart, '2026-01-04');
        act(() => result.current.commitKeyboardReschedule('t1', '2026-01-04'));
        act(() => result.current.handleMoveProjectStart());
        await waitFor(() => expect(ariaAssertiveRef.current?.textContent).toBe(announced));
        expect(patchMock).toHaveBeenCalledWith('/tasks/t1/', { planned_start: '2026-01-05' });
        expect(cachedRow(qc)?.start).toBe(drawn);
        expect(useScheduleStore.getState().scheduleActionToast?.message).toBe(toast);
      },
    );

    it('ignores a cascade summary left by another task', () => {
      const engine = new ControllableEngine();
      const { result } = renderCommit(engine);
      heldBy('other', '2026-01-08', '2026-01-04');
      act(() => engine.emit('drag-task-end', { id: 't1', left: 3, cancelled: false }));
      expect(result.current.state!.newStart).toBe('2026-01-05');
    });

    it('opens no popover and writes nothing when the hold leaves the task where it is', () => {
      const engine = new ControllableEngine();
      // Mon 01-12 is already its predecessors' floor; dropped on Sun 01-04.
      const { result, ariaAssertiveRef } = renderCommit(engine, { tasks: [TASK_FRIDAY_FINISH] });
      heldBy('tf', '2026-01-12', '2026-01-04');
      act(() => engine.emit('drag-task-end', { id: 'tf', left: 3, cancelled: false }));
      expect(result.current.state).toBeNull();
      expect(engine.updateTaskCalls).toHaveLength(0);
      expect(patchMock).not.toHaveBeenCalled();
      expect(useScheduleStore.getState().scheduleActionToast?.message).toBe(
        "This task can't start before Jan 12 — it stays where it is, and the drop wasn't saved.",
      );
      expect(ariaAssertiveRef.current?.textContent).toBe(
        'Reschedule not applied. This task cannot start before Jan 12.',
      );
    });

    it('commits a drop that only another project holds, showing the task held', async () => {
      const engine = new ControllableEngine();
      const { result } = renderCommit(engine, { tasks: [TASK_FRIDAY_FINISH] });
      heldBy('tf', '2026-01-12', '2026-01-04', false, true);
      act(() => engine.emit('drag-task-end', { id: 'tf', left: 3, cancelled: false }));
      // The preview still shows the hold; the write carries the drop.
      expect(result.current.state).toMatchObject({
        newStart: '2026-01-12',
        plannedStart: '2026-01-05',
        action: { newStartIso: '2026-01-12', heldSaveIso: '2026-01-05' },
      });
      expect(useScheduleStore.getState().scheduleActionToast).toBeNull();
      act(() => result.current.handleConfirm());
      await waitFor(() =>
        expect(patchMock).toHaveBeenCalledWith(
          '/tasks/tf/',
          { planned_start: '2026-01-05' },
          { demoRefusalHandled: true },
        ),
      );
      await waitFor(() =>
        expect(useScheduleStore.getState().scheduleActionToast?.message).toBe(
          'Saved: start no earlier than Jan 5.',
        ),
      );
    });

    it('names the saved date when another project holds only part of the move', () => {
      const engine = new ControllableEngine();
      const { result } = renderCommit(engine);
      heldBy('t1', '2026-01-08', '2026-01-04', false, true);
      act(() => engine.emit('drag-task-end', { id: 't1', left: 3, cancelled: false }));
      expect(result.current.state!.action).toMatchObject({
        newStartIso: '2026-01-08',
        heldSaveIso: '2026-01-05',
      });
    });

    it('ignores a reply that lands after the popover opened — it keeps the raw drop', () => {
      const engine = new ControllableEngine();
      const { result } = renderCommit(engine);
      // Release before the worker answered: no cascade yet, the popover shows the drop.
      act(() => engine.emit('drag-task-end', { id: 't1', left: 3, cancelled: false }));
      expect(result.current.state!.newStart).toBe('2026-01-05');
      // The reply for that very drop arrives late.
      act(() => heldBy('t1', '2026-01-08', '2026-01-04'));
      expect(result.current.state!.newStart).toBe('2026-01-05');
      expect(result.current.state!.plannedStart).toBe('2026-01-05');
      expect(engine.updateTaskCalls).toHaveLength(1);
      expect(engine.updateTaskCalls[0]?.patch.start).toBe('2026-01-05');
    });

    describe('preview and commit read one drop (cross-hook identity)', () => {
      beforeEach(() => workerPost.mockClear());

      /** The newStartIso useDragCpm sends the worker for a pointer at `left`. */
      function previewSends(engine: ControllableEngine, task: Task, left: number): string {
        workerPost.mockClear();
        const ariaLiveRef = makeAriaRef();
        const { unmount } = renderHook(() =>
          useDragCpm({ engine, tasks: [task], links: [], ariaLiveRef }),
        );
        act(() => engine.emit('drag-task', { id: task.id }));
        act(() => engine.emit('drag-task-move', { id: task.id, left }));
        const move = workerPost.mock.calls
          .map((c) => c[0] as { type: string; newStartIso?: string })
          .find((m) => m.type === 'DRAG_MOVE');
        unmount();
        return move!.newStartIso!;
      }

      it('a normal task: the preview asks about the day the commit proposes', () => {
        const engine = new ControllableEngine();
        const { result } = renderCommit(engine);
        // Tue 2026-01-06 is a working day, so the proposal is the raw drop.
        expect(previewSends(engine, TASK_A, 5)).toBe('2026-01-06');
        act(() => engine.emit('drag-task-end', { id: 't1', left: 5, cancelled: false }));
        expect(result.current.state!.plannedStart).toBe('2026-01-06');
      });

      it('a day-end milestone: both read an in-place release as the unmoved start', () => {
        const engine = new ControllableEngine();
        const M: Task = {
          ...TASK_A,
          id: 'mx',
          start: '2026-01-13',
          finish: '2026-01-13',
          duration: 0,
          isMilestone: true,
          milestoneAtDayEnd: true,
        };
        const { result } = renderCommit(engine, { tasks: [M] });
        // x = 13 is the start of Wednesday, the diamond's own anchor.
        expect(previewSends(engine, M, 13)).toBe('2026-01-13');
        act(() => engine.emit('drag-task-end', { id: 'mx', left: 13, cancelled: false }));
        expect(result.current.state).toBeNull();
        // One day further is a real move for both.
        expect(previewSends(engine, M, 14)).toBe('2026-01-15');
        act(() => engine.emit('drag-task-end', { id: 'mx', left: 14, cancelled: false }));
        expect(result.current.state!.action).toMatchObject({ newStartIso: '2026-01-15' });
      });
    });

    describe('milestones', () => {
      // A start-of-day diamond on Tue 01-13, waiting on a predecessor.
      const M: Task = {
        ...TASK_A,
        id: 'm',
        name: 'Gate',
        start: '2026-01-13',
        finish: '2026-01-13',
        duration: 0,
        isMilestone: true,
        milestoneAtDayEnd: false,
      };

      it('holds a milestone at the end of its predecessor’s day and saves the raw drop', async () => {
        const engine = new ControllableEngine();
        const { result } = renderCommit(engine, { tasks: [M] });
        // Dropped on Tue 01-06; the preview held it at the end of Thu 01-08.
        heldBy('m', '2026-01-08', '2026-01-06', true);
        act(() => engine.emit('drag-task-end', { id: 'm', left: 5, cancelled: false }));
        expect(engine.updateTaskCalls[0]?.patch).toMatchObject({
          start: '2026-01-08',
          milestoneAtDayEnd: true,
        });
        expect(result.current.state!.newStart).toBe('2026-01-08');
        expect(result.current.state!.plannedStart).toBe('2026-01-06');
        act(() => result.current.handleConfirm());
        await waitFor(() =>
          expect(patchMock).toHaveBeenCalledWith(
            '/tasks/m/',
            { planned_start: '2026-01-06' },
            { demoRefusalHandled: true },
          ),
        );
      });

      it('holds a milestone at the end of the dropped day itself — later than its start', () => {
        const engine = new ControllableEngine();
        const { result } = renderCommit(engine, { tasks: [M] });
        heldBy('m', '2026-01-06', '2026-01-06', true);
        act(() => engine.emit('drag-task-end', { id: 'm', left: 5, cancelled: false }));
        expect(engine.updateTaskCalls[0]?.patch).toMatchObject({
          start: '2026-01-06',
          milestoneAtDayEnd: true,
        });
        expect(result.current.state!.newStart).toBe('2026-01-06');
      });

      it('leaves a milestone another project holds exactly where it was in the cache', async () => {
        const engine = new ControllableEngine();
        const atEnd: Task = {
          ...M,
          milestoneAtDayEnd: true,
          baselineFinish: '2026-01-12',
          baselineFinishVarianceDays: 1,
        };
        const { result, qc } = renderCommit(engine, { tasks: [atEnd] });
        qc.setQueryData<Task[]>(['tasks', 'p1'], [atEnd]);
        heldBy('m', '2026-01-13', '2026-01-06', true, true);
        act(() => engine.emit('drag-task-end', { id: 'm', left: 5, cancelled: false }));
        act(() => result.current.handleConfirm());
        await waitFor(() => expect(result.current.state).toBeNull());
        expect(patchMock).toHaveBeenCalledTimes(1);
        // The server holds it too, moves no date and sends no delta for the row.
        expect(qc.getQueryData<Task[]>(['tasks', 'p1'])![0]).toMatchObject({
          start: '2026-01-13',
          finish: '2026-01-13',
          milestoneAtDayEnd: true,
          baselineFinishVarianceDays: 1,
        });
      });

      it('opens no popover when the hold is the milestone’s current instant', () => {
        const engine = new ControllableEngine();
        const atEnd: Task = { ...M, milestoneAtDayEnd: true };
        const { result } = renderCommit(engine, { tasks: [atEnd] });
        heldBy('m', '2026-01-13', '2026-01-06', true);
        act(() => engine.emit('drag-task-end', { id: 'm', left: 5, cancelled: false }));
        expect(result.current.state).toBeNull();
        expect(engine.updateTaskCalls).toHaveLength(0);
      });
    });
  });

  describe('milestone drag (#4079)', () => {
    // Shown Tue 2026-01-13 (day 12). An end-of-day diamond is anchored at the
    // END of Tuesday — x = 13, the start of Wednesday — which is also what the
    // hit index hands the drag as the bar's left edge.
    const M_END: Task = {
      ...TASK_A,
      id: 'm-end',
      name: 'Gate',
      start: '2026-01-13',
      finish: '2026-01-13',
      duration: 0,
      isMilestone: true,
      milestoneAtDayEnd: true,
    };
    const M_START: Task = { ...M_END, id: 'm-start', milestoneAtDayEnd: false };

    it('treats an end-of-day milestone released in place as no move', () => {
      const engine = new ControllableEngine();
      const { result } = renderCommit(engine, { tasks: [M_END] });
      act(() => engine.emit('drag-task-end', { id: 'm-end', left: 13, cancelled: false }));
      expect(result.current.state).toBeNull();
      expect(engine.updateTaskCalls).toHaveLength(0);
    });

    it('proposes the day the diamond is dropped on for a one-day move', () => {
      const engine = new ControllableEngine();
      const { result } = renderCommit(engine, { tasks: [M_END] });
      // One day right of the anchor: the start of Thursday, where the diamond
      // is let go and where an SNET of Thursday will draw it.
      act(() => engine.emit('drag-task-end', { id: 'm-end', left: 14, cancelled: false }));
      expect(result.current.state!.action).toMatchObject({
        kind: 'reschedule',
        oldStartIso: '2026-01-13',
        newStartIso: '2026-01-15',
      });
      // The pending preview is floor-held, not end-of-day on the new date.
      expect(engine.updateTaskCalls[0]?.patch).toMatchObject({
        start: '2026-01-15',
        milestoneAtDayEnd: false,
      });
      // Cancel restores the edge it came from.
      act(() => result.current.handleCancel());
      expect(engine.updateTaskCalls.at(-1)?.patch).toMatchObject({
        start: '2026-01-13',
        milestoneAtDayEnd: true,
      });
    });

    it('leaves a start-of-day milestone on the plain day reading', () => {
      const engine = new ControllableEngine();
      const { result } = renderCommit(engine, { tasks: [M_START] });
      act(() => engine.emit('drag-task-end', { id: 'm-start', left: 12, cancelled: false }));
      expect(result.current.state).toBeNull();
      act(() => engine.emit('drag-task-end', { id: 'm-start', left: 13, cancelled: false }));
      expect(result.current.state!.action).toMatchObject({ newStartIso: '2026-01-14' });
    });
  });

  it('opens the popover on resize with a WORKING-day duration from the dropped finish (#951)', () => {
    const engine = new ControllableEngine();
    const { result } = renderCommit(engine, { tasks: [TASK_WEEKEND] });
    // Drop the exclusive right edge at day-15 px → inclusive finish 2026-01-15
    // (Thu). The bar extends Mon 01-12 → Thu 01-15 = +3 working days, so the
    // 2-working-day task becomes 5 — NOT the 6 raw calendar days the old
    // (right − start) math would have committed.
    act(() => engine.emit('resize-task-end', { id: 'tw', right: 15, cancelled: false }));
    expect(result.current.state).not.toBeNull();
    expect(result.current.state!.action).toMatchObject({
      kind: 'resize',
      oldDurationDays: 2,
      newDurationDays: 5,
    });
    expect(result.current.state!.newDuration).toBe(5);
    expect(result.current.state!.newFinish).toBe('2026-01-15');
  });

  it('does NOT open the popover on a no-op resize grab across a weekend (#951)', () => {
    const engine = new ControllableEngine();
    const { result } = renderCommit(engine, { tasks: [TASK_WEEKEND] });
    // A no-op grab releases the handle exactly where the bar already ends:
    // TASK_WEEKEND finishes Mon 2026-01-12, whose exclusive right edge is day-12
    // px. The old calendar-day math read this back as a 4-day span vs the stored
    // working-day duration 2 and falsely opened the resize popover.
    act(() => engine.emit('resize-task-end', { id: 'tw', right: 12, cancelled: false }));
    expect(result.current.state).toBeNull();
    expect(engine.updateTaskCalls).toHaveLength(0);
  });

  // #2561: dropping the handle past a Friday finish lands on Sat/Sun, which adds no
  // working days — so the PATCH would be a no-op and the CPM refetch would redraw
  // the bar where it started. Previously this opened a "5d → 5d" popover and the bar
  // appeared to snap back after the user confirmed it.
  it.each([
    ['Saturday', 17, 'Jan 17'],
    ['Sunday', 18, 'Jan 18'],
  ])(
    'does NOT open the popover when the resize drops on %s — no duration change is possible (#2561)',
    (_label, right, dayLabel) => {
      const engine = new ControllableEngine();
      const { result } = renderCommit(engine, { tasks: [TASK_FRIDAY_FINISH] });

      act(() => engine.emit('resize-task-end', { id: 'tf', right, cancelled: false }));

      expect(result.current.state).toBeNull();
      // No optimistic preview, and nothing sent — the bar simply stays put.
      expect(engine.updateTaskCalls).toHaveLength(0);
      expect(patchMock).not.toHaveBeenCalled();
      // The user is told why, naming the day they dropped on and the real finish.
      expect(useScheduleStore.getState().scheduleActionToast?.message).toBe(
        `${dayLabel} isn't a working day — this task still finishes Jan 16.`,
      );
    },
  );

  describe('on the composed calendar (#4170)', () => {
    // Tue 2026-01-20 is a holiday (1px/day scale: right=N → inclusive finish 01-N).
    const HOLIDAY_TUE = {
      working_days: 0b0011111,
      exceptions: [{ start: '2026-01-20', end: '2026-01-20' }],
    };

    it('does not count a holiday in the extended span', () => {
      const engine = new ControllableEngine();
      const { result } = renderCommit(engine, {
        tasks: [TASK_FRIDAY_FINISH],
        calendar: HOLIDAY_TUE,
      });
      // Handle on Wed 01-21: 12..16, 19, 21 = 7 working days (a mask-only count says 8).
      act(() => engine.emit('resize-task-end', { id: 'tf', right: 21, cancelled: false }));
      expect(result.current.state!.action).toMatchObject({ kind: 'resize', newDurationDays: 7 });
      expect(result.current.state!.newFinish).toBe('2026-01-21');
    });

    it('snaps a handle dropped ON a holiday back to the working day before it', () => {
      const engine = new ControllableEngine();
      const { result } = renderCommit(engine, {
        tasks: [TASK_FRIDAY_FINISH],
        calendar: HOLIDAY_TUE,
      });
      // Dropped on Tue 01-20 (the holiday): 12..16, 19 = 6 days, ending Mon 01-19 —
      // where the server's derived duration and the live preview both put it.
      act(() => engine.emit('resize-task-end', { id: 'tf', right: 20, cancelled: false }));
      expect(result.current.state!.action).toMatchObject({ kind: 'resize', newDurationDays: 6 });
      expect(result.current.state!.newFinish).toBe('2026-01-19');
      expect(engine.updateTaskCalls.at(-1)?.patch).toMatchObject({ finish: '2026-01-19' });
    });

    it('treats a drop whose only extra days are holidays as no change', () => {
      // Mon 01-19 and Tue 01-20 off: dropping on 01-20 adds no working day to a
      // task ending Fri 01-16, exactly like the weekend case above.
      const engine = new ControllableEngine();
      const { result } = renderCommit(engine, {
        tasks: [TASK_FRIDAY_FINISH],
        calendar: {
          working_days: 0b0011111,
          exceptions: [{ start: '2026-01-19', end: '2026-01-20' }],
        },
      });
      act(() => engine.emit('resize-task-end', { id: 'tf', right: 20, cancelled: false }));
      expect(result.current.state).toBeNull();
      expect(patchMock).not.toHaveBeenCalled();
      expect(useScheduleStore.getState().scheduleActionToast?.message).toBe(
        "Jan 20 isn't a working day — this task still finishes Jan 16.",
      );
    });
  });

  it('announces the suppressed resize on the assertive live region (#2561)', () => {
    const engine = new ControllableEngine();
    const { ariaAssertiveRef } = renderCommit(engine, { tasks: [TASK_FRIDAY_FINISH] });

    act(() => engine.emit('resize-task-end', { id: 'tf', right: 17, cancelled: false }));

    expect(ariaAssertiveRef.current?.textContent).toBe(
      'Resize not applied. Jan 17 is not a working day.',
    );
  });

  it('still opens the popover when the drop reaches the next WORKING day (#2561)', () => {
    const engine = new ControllableEngine();
    const { result } = renderCommit(engine, { tasks: [TASK_FRIDAY_FINISH] });

    // right=19 → inclusive finish Mon 2026-01-19: one working day past Fri 01-16.
    act(() => engine.emit('resize-task-end', { id: 'tf', right: 19, cancelled: false }));

    expect(result.current.state).not.toBeNull();
    expect(result.current.state!.action).toMatchObject({
      kind: 'resize',
      oldDurationDays: 5,
      newDurationDays: 6,
    });
    expect(result.current.state!.newFinish).toBe('2026-01-19');
  });

  // The guard must read the PROJECT's weekday mask, not a Mon–Fri constant. On a
  // six-day week Saturday IS a working day, so the identical gesture is a real
  // resize and must be offered — suppressing it would be the mirror-image bug.
  it('offers the resize when the project calendar treats Saturday as a working day (#2561)', () => {
    const engine = new ControllableEngine();
    const { result } = renderCommit(engine, {
      tasks: [TASK_FRIDAY_FINISH],
      workingDaysMask: MASK_MON_SAT,
    });

    act(() => engine.emit('resize-task-end', { id: 'tf', right: 17, cancelled: false }));

    expect(result.current.state).not.toBeNull();
    expect(result.current.state!.action).toMatchObject({
      kind: 'resize',
      oldDurationDays: 5,
      newDurationDays: 6,
    });
    expect(result.current.state!.newFinish).toBe('2026-01-17');
    expect(useScheduleStore.getState().scheduleActionToast).toBeNull();
  });

  // The mask arrives with the project-detail fetch, which resolves AFTER the engine
  // listeners subscribe. A plain closure over the prop would pin the Mon–Fri
  // fallback for the session, so a six-day-week project would keep getting the
  // suppression this fix adds — the original bug, inverted.
  it('picks up a working-day mask that arrives after the listeners subscribed (#2561)', () => {
    const engine = new ControllableEngine();
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    function Wrapper({ children }: { children: ReactNode }) {
      return createElement(QueryClientProvider, { client: qc }, children);
    }
    const view = renderHook(
      ({ mask }: { mask: number | null }) =>
        useScheduleCommit({
          engine,
          projectId: 'p1',
          projectStartDate: null,
          effectiveFloorDate: null,
          workingDaysMask: mask,
          visibleTasks: [TASK_FRIDAY_FINISH],
          allTasks: [TASK_FRIDAY_FINISH],
          sprints: [],
          canvasContainerRef: makeContainerRef(),
          ariaAssertiveRef: makeAriaRef(),
        }),
      { wrapper: Wrapper, initialProps: { mask: null as number | null } },
    );

    // Detail not loaded yet → Mon–Fri fallback → a Saturday drop is a no-op.
    act(() => engine.emit('resize-task-end', { id: 'tf', right: 17, cancelled: false }));
    expect(view.result.current.state).toBeNull();

    // Detail lands: this project works Saturdays, so the same gesture is real.
    view.rerender({ mask: MASK_MON_SAT });
    act(() => engine.emit('resize-task-end', { id: 'tf', right: 17, cancelled: false }));
    expect(view.result.current.state).not.toBeNull();
    expect(view.result.current.state!.action).toMatchObject({ newDurationDays: 6 });
  });

  it('surfaces the ACTIVE sprint name on the popover state', () => {
    const engine = new ControllableEngine();
    const { result } = renderCommit(engine, {
      tasks: [TASK_SPRINT],
      sprints: [SPRINT_ACTIVE],
    });
    act(() => engine.emit('drag-task-end', { id: 't2', left: 30, cancelled: false }));
    expect(result.current.state?.activeSprintName).toBe('Q2 2026');
  });

  it('does not surface a sprint name when the sprint is PLANNED or COMPLETED', () => {
    const engine = new ControllableEngine();
    const plannedSprint: ApiSprint = { ...SPRINT_ACTIVE, state: 'PLANNED' };
    const { result } = renderCommit(engine, {
      tasks: [TASK_SPRINT],
      sprints: [plannedSprint],
    });
    act(() => engine.emit('drag-task-end', { id: 't2', left: 30, cancelled: false }));
    expect(result.current.state?.activeSprintName).toBeNull();
  });

  it('Confirm fires PATCH with planned_start and closes the popover', async () => {
    // The success path used to also fire an `onCommitSuccess` callback whose only
    // consumer was the forecast bar's session mutation counter. #3140 replaced that
    // counter with a server-declared discriminant, so the callback had no caller left
    // and was removed rather than left as a shipped option nothing reads.
    const engine = new ControllableEngine();
    const { result } = renderCommit(engine);
    act(() => engine.emit('drag-task-end', { id: 't1', left: 30, cancelled: false }));
    act(() => result.current.handleConfirm());
    await waitFor(() =>
      expect(patchMock).toHaveBeenCalledWith(
        '/tasks/t1/',
        { planned_start: '2026-02-02' },
        {
          demoRefusalHandled: true,
        },
      ),
    );
    expect(result.current.state).toBeNull();
  });

  // -------------------------------------------------------------------------
  // The keyboard path (#3141). It had NO commit at all: `commitDrag()` moved the
  // drag store to 'committing', the hook announced "Reschedule confirmed.", and
  // nothing PATCHed — `useScheduleCommit` only listens for `drag-task-end`,
  // which the pointer path alone emits.
  // -------------------------------------------------------------------------

  it('commitKeyboardReschedule fires PATCH (#3141)', async () => {
    const engine = new ControllableEngine();
    const { result } = renderCommit(engine);
    act(() => result.current.commitKeyboardReschedule('t1', '2026-01-31'));
    // Same endpoint and same payload as the pointer path above — that is the point of
    // routing both through one function. The keyboard path deliberately carries NO
    // `demoRefusalHandled` config (#3926): it has no anchored surface, so the global
    // demo toast is its affordance.
    await waitFor(() =>
      expect(patchMock).toHaveBeenCalledWith('/tasks/t1/', { planned_start: '2026-02-02' }),
    );
  });

  it('commitKeyboardReschedule opens no popover — Enter already confirmed', () => {
    const engine = new ControllableEngine();
    const { result } = renderCommit(engine);
    act(() => result.current.commitKeyboardReschedule('t1', '2026-01-31'));
    expect(result.current.state).toBeNull();
  });

  it('commitKeyboardReschedule skips a no-op move', () => {
    const engine = new ControllableEngine();
    const { result } = renderCommit(engine);
    // Same date the task already has — nothing to persist.
    act(() => result.current.commitKeyboardReschedule('t1', TASK_A.start));
    expect(patchMock).not.toHaveBeenCalled();
  });

  it('commitKeyboardReschedule honours the project-start floor instead of PATCHing (#868)', () => {
    const engine = new ControllableEngine();
    const { result } = renderCommit(engine, {
      projectStartDate: '2026-02-01',
      effectiveFloorDate: '2026-02-02',
    });
    act(() => result.current.commitKeyboardReschedule('t1', '2026-01-05'));
    // Same rule as the pointer path: below the floor opens the snap/move/cancel
    // prompt rather than silently clamping or writing.
    expect(patchMock).not.toHaveBeenCalled();
    expect(result.current.beforeStartPrompt?.attemptedStart).toBe('2026-01-05');
  });

  it('Confirm on resize PATCHes planned_finish, not duration (#951)', async () => {
    const engine = new ControllableEngine();
    const { result } = renderCommit(engine, { tasks: [TASK_WEEKEND] });
    act(() => engine.emit('resize-task-end', { id: 'tw', right: 15, cancelled: false }));
    act(() => result.current.handleConfirm());
    // Server-authoritative: the client sends the dropped finish DATE; the API
    // derives the working-day duration from the project calendar (#951).
    await waitFor(() =>
      expect(patchMock).toHaveBeenCalledWith(
        '/tasks/tw/',
        { planned_finish: '2026-01-15' },
        {
          demoRefusalHandled: true,
        },
      ),
    );
  });

  it('Cancel reverts the engine and clears state without firing PATCH', () => {
    const engine = new ControllableEngine();
    const { result } = renderCommit(engine);
    act(() => engine.emit('drag-task-end', { id: 't1', left: 30, cancelled: false }));
    expect(engine.updateTaskCalls).toHaveLength(1);
    act(() => result.current.handleCancel());
    expect(engine.updateTaskCalls).toHaveLength(2);
    expect(engine.updateTaskCalls[1]).toEqual({
      id: 't1',
      patch: { start: '2026-01-10', finish: '2026-01-15', duration: 5 },
    });
    expect(patchMock).not.toHaveBeenCalled();
    expect(result.current.state).toBeNull();
  });

  it('click-outside dismiss reverts the engine and surfaces a toast', () => {
    const engine = new ControllableEngine();
    const { result } = renderCommit(engine);
    act(() => engine.emit('drag-task-end', { id: 't1', left: 30, cancelled: false }));
    act(() => result.current.handleDismissByOutsideClick());
    expect(result.current.state).toBeNull();
    expect(useScheduleStore.getState().scheduleActionToast?.message).toBe(
      'Reschedule cancelled — change not saved.',
    );
    expect(patchMock).not.toHaveBeenCalled();
  });

  it('aria-live region announces "Reschedule pending" on a real drag-end', () => {
    const engine = new ControllableEngine();
    const { ariaAssertiveRef } = renderCommit(engine);
    act(() => engine.emit('drag-task-end', { id: 't1', left: 30, cancelled: false }));
    expect(ariaAssertiveRef.current?.textContent).toBe('Reschedule pending. Confirm or cancel.');
  });

  it('aria-live region announces "Resize pending" on a real resize-end', () => {
    const engine = new ControllableEngine();
    const { ariaAssertiveRef } = renderCommit(engine);
    act(() => engine.emit('resize-task-end', { id: 't1', right: 19, cancelled: false }));
    expect(ariaAssertiveRef.current?.textContent).toBe('Resize pending. Confirm or cancel.');
  });

  it('confirm offline skips PATCH, reverts engine, and surfaces scheduleError', () => {
    const engine = new ControllableEngine();
    const onlineSpy = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const { result } = renderCommit(engine);
    act(() => engine.emit('drag-task-end', { id: 't1', left: 30, cancelled: false }));
    act(() => result.current.handleConfirm());
    expect(patchMock).not.toHaveBeenCalled();
    expect(useScheduleStore.getState().scheduleError).toBe("You're offline — change not saved.");
    expect(result.current.state).toBeNull();
    onlineSpy.mockRestore();
  });

  // --- Project-start floor prompt (#868) -----------------------------------
  // Scale is 1px/day from 2026-01-01: left=5 → 2026-01-06, left=25 → 2026-01-26.
  describe('project-start floor (#868)', () => {
    // #4221: t1 starts 2026-01-10, already short of a 2026-01-20 floor, so the
    // engine put it there. A later move that stays short of the floor must
    // neither prompt nor write (a write would move the project start, #867).
    it('does not prompt or PATCH a later drag of an engine-placed pre-start task (#4221)', () => {
      const engine = new ControllableEngine();
      const { result } = renderCommit(engine, { projectStartDate: '2026-01-20' });
      act(() => engine.emit('drag-task-end', { id: 't1', left: 10, cancelled: false }));
      // Declined at the drop: no "Confirm or cancel" popover opens at all.
      expect(result.current.beforeStartPrompt).toBeNull();
      expect(result.current.state).toBeNull();
      expect(patchMock).not.toHaveBeenCalled();
      expect(engine.updateTaskCalls.at(-1)?.patch).toEqual({
        start: '2026-01-10',
        finish: '2026-01-15',
        duration: 5,
      });
      expect(useScheduleStore.getState().scheduleActionToast?.message).toBe(
        'The schedule places this task before the project start — change not saved.',
      );
    });

    it('does not prompt or PATCH a later keyboard nudge of an engine-placed task (#4221)', () => {
      const engine = new ControllableEngine();
      const { result } = renderCommit(engine, { projectStartDate: '2026-01-20' });
      act(() => result.current.commitKeyboardReschedule('t1', '2026-01-12'));
      expect(result.current.beforeStartPrompt).toBeNull();
      expect(patchMock).not.toHaveBeenCalled();
      expect(useScheduleStore.getState().scheduleActionToast?.message).toContain(
        'change not saved',
      );
    });

    it('Confirm before the project start opens the prompt and fires no PATCH', () => {
      const engine = new ControllableEngine();
      const { result } = renderCommit(engine, { projectStartDate: '2026-01-20' });
      act(() => engine.emit('drag-task-end', { id: 't1', left: 5, cancelled: false }));
      act(() => result.current.handleConfirm());
      expect(result.current.beforeStartPrompt).not.toBeNull();
      expect(result.current.beforeStartPrompt!.attemptedStart).toBe('2026-01-06');
      expect(result.current.beforeStartPrompt!.projectStartDate).toBe('2026-01-20');
      expect(result.current.state).toBeNull();
      expect(patchMock).not.toHaveBeenCalled();
    });

    it('a drag on/after the project start commits normally (no prompt)', async () => {
      const engine = new ControllableEngine();
      const { result } = renderCommit(engine, { projectStartDate: '2026-01-20' });
      act(() => engine.emit('drag-task-end', { id: 't1', left: 25, cancelled: false }));
      act(() => result.current.handleConfirm());
      expect(result.current.beforeStartPrompt).toBeNull();
      await waitFor(() =>
        expect(patchMock).toHaveBeenCalledWith(
          '/tasks/t1/',
          { planned_start: '2026-01-26' },
          {
            demoRefusalHandled: true,
          },
        ),
      );
    });

    it('Snap re-pins the task to the project start date', async () => {
      const engine = new ControllableEngine();
      const { result } = renderCommit(engine, { projectStartDate: '2026-01-20' });
      act(() => engine.emit('drag-task-end', { id: 't1', left: 5, cancelled: false }));
      act(() => result.current.handleConfirm());
      act(() => result.current.handleSnapToProjectStart());
      await waitFor(() =>
        expect(patchMock).toHaveBeenCalledWith('/tasks/t1/', { planned_start: '2026-01-20' }),
      );
      await waitFor(() => expect(result.current.beforeStartPrompt).toBeNull());
    });

    it('Move project start PATCHes the project then the task', async () => {
      const engine = new ControllableEngine();
      const { result } = renderCommit(engine, { projectStartDate: '2026-01-20' });
      act(() => engine.emit('drag-task-end', { id: 't1', left: 5, cancelled: false }));
      act(() => result.current.handleConfirm());
      act(() => result.current.handleMoveProjectStart());
      await waitFor(() =>
        expect(patchMock).toHaveBeenCalledWith('/projects/p1/', { start_date: '2026-01-06' }),
      );
      await waitFor(() =>
        expect(patchMock).toHaveBeenCalledWith('/tasks/t1/', { planned_start: '2026-01-06' }),
      );
      await waitFor(() => expect(result.current.beforeStartPrompt).toBeNull());
    });

    it('Cancel reverts the engine bar and fires no PATCH', () => {
      const engine = new ControllableEngine();
      const { result } = renderCommit(engine, { projectStartDate: '2026-01-20' });
      act(() => engine.emit('drag-task-end', { id: 't1', left: 5, cancelled: false }));
      act(() => result.current.handleConfirm());
      act(() => result.current.handleCancelBeforeStart());
      expect(result.current.beforeStartPrompt).toBeNull();
      expect(patchMock).not.toHaveBeenCalled();
      const last = engine.updateTaskCalls[engine.updateTaskCalls.length - 1];
      expect(last?.patch.start).toBe('2026-01-10'); // reverted to TASK_A.start
    });

    it('Cancel-before-start surfaces the "change not saved" toast', () => {
      const engine = new ControllableEngine();
      const { ariaAssertiveRef, result } = renderCommit(engine, { projectStartDate: '2026-01-20' });
      act(() => engine.emit('drag-task-end', { id: 't1', left: 5, cancelled: false }));
      act(() => result.current.handleConfirm());
      act(() => result.current.handleCancelBeforeStart());
      expect(useScheduleStore.getState().scheduleActionToast?.message).toBe(
        'Reschedule cancelled — change not saved.',
      );
      expect(ariaAssertiveRef.current?.textContent).toBe('Reschedule cancelled.');
    });

    it('uses effectiveFloorDate (not the literal start) as the block threshold', async () => {
      // Literal start 2026-01-20 but the effective working-day floor is 2026-01-19.
      // A drag to 2026-01-19 (left=18) is AT the floor → commits, no prompt —
      // proving the floor, not projectStartDate, gates the check.
      const engine = new ControllableEngine();
      const { result } = renderCommit(engine, {
        projectStartDate: '2026-01-20',
        effectiveFloorDate: '2026-01-19',
      });
      act(() => engine.emit('drag-task-end', { id: 't1', left: 18, cancelled: false }));
      act(() => result.current.handleConfirm());
      expect(result.current.beforeStartPrompt).toBeNull();
      await waitFor(() =>
        expect(patchMock).toHaveBeenCalledWith(
          '/tasks/t1/',
          { planned_start: '2026-01-19' },
          { demoRefusalHandled: true },
        ),
      );
    });

    it('Snap targets the effective working-day floor, not the literal start', async () => {
      const engine = new ControllableEngine();
      const { result } = renderCommit(engine, {
        projectStartDate: '2026-01-20',
        effectiveFloorDate: '2026-01-19',
      });
      // Drag to 2026-01-06 (left=5) — before the floor → prompt.
      act(() => engine.emit('drag-task-end', { id: 't1', left: 5, cancelled: false }));
      act(() => result.current.handleConfirm());
      expect(result.current.beforeStartPrompt!.effectiveFloorDate).toBe('2026-01-19');
      act(() => result.current.handleSnapToProjectStart());
      await waitFor(() =>
        expect(patchMock).toHaveBeenCalledWith('/tasks/t1/', { planned_start: '2026-01-19' }),
      );
    });

    it('falls back to projectStartDate for the prompt header when no floor given', () => {
      // effectiveFloorDate null → prompt.projectStartDate comes from projectStartDate.
      const engine = new ControllableEngine();
      const { result } = renderCommit(engine, {
        projectStartDate: '2026-01-20',
        effectiveFloorDate: null,
      });
      act(() => engine.emit('drag-task-end', { id: 't1', left: 5, cancelled: false }));
      act(() => result.current.handleConfirm());
      expect(result.current.beforeStartPrompt!.projectStartDate).toBe('2026-01-20');
      expect(result.current.beforeStartPrompt!.effectiveFloorDate).toBe('2026-01-20');
    });

    it('uses effectiveFloorDate for the prompt header when projectStartDate is null', () => {
      const engine = new ControllableEngine();
      const { result } = renderCommit(engine, {
        projectStartDate: null,
        effectiveFloorDate: '2026-01-20',
      });
      act(() => engine.emit('drag-task-end', { id: 't1', left: 5, cancelled: false }));
      act(() => result.current.handleConfirm());
      expect(result.current.beforeStartPrompt!.projectStartDate).toBe('2026-01-20');
    });

    it('Snap while offline reverts the bar and surfaces scheduleError without a PATCH', () => {
      const engine = new ControllableEngine();
      const onlineSpy = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
      const { result } = renderCommit(engine, { projectStartDate: '2026-01-20' });
      // Set up the prompt while "online".
      onlineSpy.mockReturnValue(true);
      act(() => engine.emit('drag-task-end', { id: 't1', left: 5, cancelled: false }));
      act(() => result.current.handleConfirm());
      onlineSpy.mockReturnValue(false);
      act(() => result.current.handleSnapToProjectStart());
      expect(patchMock).not.toHaveBeenCalled();
      expect(useScheduleStore.getState().scheduleError).toBe("You're offline — change not saved.");
      expect(result.current.beforeStartPrompt).toBeNull();
      const last = engine.updateTaskCalls[engine.updateTaskCalls.length - 1];
      expect(last?.patch.start).toBe('2026-01-10'); // reverted to original
      onlineSpy.mockRestore();
    });

    it('Move-project-start while offline reverts the bar and surfaces scheduleError', () => {
      const engine = new ControllableEngine();
      const onlineSpy = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
      const { result } = renderCommit(engine, { projectStartDate: '2026-01-20' });
      act(() => engine.emit('drag-task-end', { id: 't1', left: 5, cancelled: false }));
      act(() => result.current.handleConfirm());
      onlineSpy.mockReturnValue(false);
      act(() => result.current.handleMoveProjectStart());
      expect(patchMock).not.toHaveBeenCalled();
      expect(useScheduleStore.getState().scheduleError).toBe("You're offline — change not saved.");
      expect(result.current.beforeStartPrompt).toBeNull();
      onlineSpy.mockRestore();
    });

    it('Snap keeps the prompt open with the server error message on PATCH failure', async () => {
      const engine = new ControllableEngine();
      patchMock.mockRejectedValueOnce(axiosRefusal(400, { detail: 'Still too early.' }));
      const { result } = renderCommit(engine, { projectStartDate: '2026-01-20' });
      act(() => engine.emit('drag-task-end', { id: 't1', left: 5, cancelled: false }));
      act(() => result.current.handleConfirm());
      act(() => result.current.handleSnapToProjectStart());
      await waitFor(() => expect(result.current.beforeStartPrompt?.error).toBe('Still too early.'));
      // Prompt stays open so the user can retry.
      expect(result.current.beforeStartPrompt).not.toBeNull();
    });

    it('Move-project-start surfaces a permission error when the project PATCH is rejected', async () => {
      const engine = new ControllableEngine();
      // Reject the /projects/ PATCH (Admin+ enforced server-side); the task PATCH
      // must NOT fire because the first step failed.
      patchMock.mockImplementation((url: string) =>
        url.startsWith('/projects/')
          ? Promise.reject(axiosRefusal(403, { detail: 'Only admins may move the start date.' }))
          : Promise.resolve({ data: {} }),
      );
      const { result } = renderCommit(engine, { projectStartDate: '2026-01-20' });
      act(() => engine.emit('drag-task-end', { id: 't1', left: 5, cancelled: false }));
      act(() => result.current.handleConfirm());
      act(() => result.current.handleMoveProjectStart());
      await waitFor(() =>
        expect(result.current.beforeStartPrompt?.error).toBe(
          'Only admins may move the start date.',
        ),
      );
      expect(patchMock).not.toHaveBeenCalledWith('/tasks/t1/', expect.anything());
    });

    it('Move-project-start surfaces the "task save failed" fallback when only the task PATCH fails', async () => {
      const engine = new ControllableEngine();
      // Project PATCH succeeds, task PATCH rejects with no DRF detail → fallback copy.
      patchMock.mockImplementation((url: string) =>
        url.startsWith('/projects/')
          ? Promise.resolve({ data: {} })
          : Promise.reject(axiosRefusal(400, {})),
      );
      const { result } = renderCommit(engine, { projectStartDate: '2026-01-20' });
      act(() => engine.emit('drag-task-end', { id: 't1', left: 5, cancelled: false }));
      act(() => result.current.handleConfirm());
      act(() => result.current.handleMoveProjectStart());
      await waitFor(() =>
        // No "Try again." — a 400 is a decision, and the retry advice now lives
        // on `WriteRefusal.retryable` rather than being baked into every sentence.
        expect(result.current.beforeStartPrompt?.error).toBe(
          'Moved the project start, but saving the task failed.',
        ),
      );
    });

    it('Snap does nothing when there is no active prompt', () => {
      const engine = new ControllableEngine();
      const { result } = renderCommit(engine, { projectStartDate: '2026-01-20' });
      act(() => result.current.handleSnapToProjectStart());
      act(() => result.current.handleMoveProjectStart());
      act(() => result.current.handleCancelBeforeStart());
      expect(patchMock).not.toHaveBeenCalled();
      expect(engine.updateTaskCalls).toHaveLength(0);
    });
  });

  // --- extractValidationMessage variants via the snap onError path ---------
  describe('error-message extraction', () => {
    function snapWithRejection(reason: unknown) {
      const engine = new ControllableEngine();
      patchMock.mockRejectedValueOnce(reason);
      const { result } = renderCommit(engine, { projectStartDate: '2026-01-20' });
      act(() => engine.emit('drag-task-end', { id: 't1', left: 5, cancelled: false }));
      act(() => result.current.handleConfirm());
      act(() => result.current.handleSnapToProjectStart());
      return result;
    }

    it('prefers the DRF `detail` string', async () => {
      const result = snapWithRejection(axiosRefusal(400, { detail: 'A detail message.' }));
      await waitFor(() =>
        expect(result.current.beforeStartPrompt?.error).toBe('A detail message.'),
      );
    });

    it('falls back to the first field error array', async () => {
      const result = snapWithRejection(axiosRefusal(400, { planned_start: ['Date is invalid.'] }));
      await waitFor(() => expect(result.current.beforeStartPrompt?.error).toBe('Date is invalid.'));
    });

    it('falls back to a first field error that is a bare string', async () => {
      const result = snapWithRejection(axiosRefusal(400, { non_field: 'Bare string error.' }));
      await waitFor(() =>
        expect(result.current.beforeStartPrompt?.error).toBe('Bare string error.'),
      );
    });

    it('uses the fallback copy when the payload has no usable shape', async () => {
      const result = snapWithRejection(new Error('network down'));
      await waitFor(() =>
        expect(result.current.beforeStartPrompt?.error).toBe("Couldn't save the change."),
      );
    });
  });

  // --- Confirm PATCH failure keeps the popover open (retry path) ------------
  describe('confirm PATCH failure', () => {
    it('keeps the popover open and shows the server detail on error', async () => {
      const engine = new ControllableEngine();
      patchMock.mockRejectedValueOnce(axiosRefusal(403, { detail: 'Task is locked.' }));
      const { result } = renderCommit(engine);
      act(() => engine.emit('drag-task-end', { id: 't1', left: 30, cancelled: false }));
      act(() => result.current.handleConfirm());
      await waitFor(() =>
        expect(result.current.state?.error).toEqual({
          message: 'Task is locked.',
          detail: null,
          // A 403 is a decision, not a hiccup — the popover keeps its verb (#3332).
          retryable: false,
        }),
      );
      // Popover stays open so the user can Retry or Cancel.
      expect(result.current.state).not.toBeNull();
    });

    it('uses the generic fallback copy when the error has no detail, and stays retryable', async () => {
      const engine = new ControllableEngine();
      patchMock.mockRejectedValueOnce(new Error('boom'));
      const { result } = renderCommit(engine);
      act(() => engine.emit('drag-task-end', { id: 't1', left: 30, cancelled: false }));
      act(() => result.current.handleConfirm());
      await waitFor(() =>
        expect(result.current.state?.error).toEqual({
          message: "Couldn't save the change.",
          detail: null,
          // Nothing came back from a server, so a replay may well land.
          retryable: true,
        }),
      );
    });

    it('a 5xx keeps the Retry affordance the popover offers', async () => {
      const engine = new ControllableEngine();
      patchMock.mockRejectedValueOnce(axiosRefusal(503, {}));
      const { result } = renderCommit(engine);
      act(() => engine.emit('drag-task-end', { id: 't1', left: 30, cancelled: false }));
      act(() => result.current.handleConfirm());
      await waitFor(() => expect(result.current.state?.error?.retryable).toBe(true));
    });

    it('a 429 is a TIMING refusal, so it stays retryable despite being a 4xx', async () => {
      const engine = new ControllableEngine();
      patchMock.mockRejectedValueOnce(axiosRefusal(429, { detail: 'Too many requests.' }));
      const { result } = renderCommit(engine);
      act(() => engine.emit('drag-task-end', { id: 't1', left: 30, cancelled: false }));
      act(() => result.current.handleConfirm());
      await waitFor(() => expect(result.current.state?.error?.retryable).toBe(true));
    });
  });

  // --- Guard clauses & no-op branches --------------------------------------
  describe('guards and no-op branches', () => {
    it('drag-end on an unknown task id opens nothing', () => {
      const engine = new ControllableEngine();
      const { result } = renderCommit(engine);
      act(() => engine.emit('drag-task-end', { id: 'ghost', left: 30, cancelled: false }));
      expect(result.current.state).toBeNull();
      expect(engine.updateTaskCalls).toHaveLength(0);
    });

    it('drag-end whose task is not in the visible rows moves the bar but opens no popover', () => {
      // computeAnchor returns null (rowIndex < 0) → setState is skipped even
      // though the visual preview already moved.
      const engine = new ControllableEngine();
      const { result } = renderCommit(engine, { visibleTasks: [] });
      act(() => engine.emit('drag-task-end', { id: 't1', left: 30, cancelled: false }));
      expect(engine.updateTaskCalls).toHaveLength(1); // preview moved
      expect(result.current.state).toBeNull(); // but no popover
    });

    it('drag-end bails when the container ref is null (no anchor)', () => {
      const engine = new ControllableEngine();
      const { result } = renderCommit(engine, { nullContainer: true });
      act(() => engine.emit('drag-task-end', { id: 't1', left: 30, cancelled: false }));
      expect(result.current.state).toBeNull();
    });

    it('resize-end returns early when the task has no start date', () => {
      const engine = new ControllableEngine();
      const startless: Task = { ...TASK_A, id: 'ns', start: '' };
      const { result } = renderCommit(engine, { tasks: [startless] });
      act(() => engine.emit('resize-task-end', { id: 'ns', right: 30, cancelled: false }));
      expect(result.current.state).toBeNull();
      expect(engine.updateTaskCalls).toHaveLength(0);
    });

    it('resize-end returns early when the dropped finish is before the start', () => {
      // TASK_A start 2026-01-10; drop the edge at day-5 px → finish ~2026-01-04
      // which is before the start → invalid, no popover.
      const engine = new ControllableEngine();
      const { result } = renderCommit(engine);
      act(() => engine.emit('resize-task-end', { id: 't1', right: 5, cancelled: false }));
      expect(result.current.state).toBeNull();
      expect(engine.updateTaskCalls).toHaveLength(0);
    });

    it('handleCancel is a no-op when no popover is open', () => {
      const engine = new ControllableEngine();
      const { result } = renderCommit(engine);
      act(() => result.current.handleCancel());
      expect(engine.updateTaskCalls).toHaveLength(0);
    });

    it('handleDismissByOutsideClick is a no-op when no popover is open', () => {
      const engine = new ControllableEngine();
      const { result } = renderCommit(engine);
      act(() => result.current.handleDismissByOutsideClick());
      expect(useScheduleStore.getState().scheduleActionToast).toBeNull();
    });

    it('handleConfirm is a no-op when no popover is open', () => {
      const engine = new ControllableEngine();
      const { result } = renderCommit(engine);
      act(() => result.current.handleConfirm());
      expect(patchMock).not.toHaveBeenCalled();
    });

    it('a task without a sprint has a null activeSprintName', () => {
      const engine = new ControllableEngine();
      const { result } = renderCommit(engine, { tasks: [TASK_A], sprints: [SPRINT_ACTIVE] });
      act(() => engine.emit('drag-task-end', { id: 't1', left: 30, cancelled: false }));
      expect(result.current.state?.activeSprintName).toBeNull();
    });
  });

  // --- Resize-specific cancel/dismiss copy ---------------------------------
  describe('resize cancel/dismiss announcements', () => {
    it('Cancel on a resize announces "Resize cancelled."', () => {
      const engine = new ControllableEngine();
      const { ariaAssertiveRef, result } = renderCommit(engine);
      act(() => engine.emit('resize-task-end', { id: 't1', right: 19, cancelled: false }));
      act(() => result.current.handleCancel());
      expect(ariaAssertiveRef.current?.textContent).toBe('Resize cancelled.');
    });

    it('click-outside on a resize surfaces the resize-specific toast', () => {
      const engine = new ControllableEngine();
      const { result } = renderCommit(engine);
      act(() => engine.emit('resize-task-end', { id: 't1', right: 19, cancelled: false }));
      act(() => result.current.handleDismissByOutsideClick());
      expect(useScheduleStore.getState().scheduleActionToast?.message).toBe(
        'Resize cancelled — change not saved.',
      );
    });
  });
});

// ---------------------------------------------------------------------------
// Subscription guards — the hook must not react to engine gestures at all when
// it has nothing to commit against (no project) or nothing to measure against
// (no laid-out scales).
// ---------------------------------------------------------------------------

describe('useScheduleCommit — subscription guards', () => {
  it('ignores drag and resize gestures when there is no projectId', () => {
    const engine = new ControllableEngine();
    const { result } = renderCommit(engine, { projectId: null });
    act(() => engine.emit('drag-task-end', { id: 't1', left: 30, cancelled: false }));
    act(() => engine.emit('resize-task-end', { id: 't1', right: 19, cancelled: false }));
    expect(result.current.state).toBeNull();
    expect(engine.updateTaskCalls).toHaveLength(0);
  });

  it('ignores drag and resize gestures before the engine has laid out its scales', () => {
    const engine = new ScalelessEngine();
    const { result } = renderCommit(engine);
    act(() => engine.emit('drag-task-end', { id: 't1', left: 30, cancelled: false }));
    act(() => engine.emit('resize-task-end', { id: 't1', right: 19, cancelled: false }));
    expect(result.current.state).toBeNull();
    expect(engine.updateTaskCalls).toHaveLength(0);
  });

  it('does not open the popover on a cancelled resize-task-end', () => {
    const engine = new ControllableEngine();
    const { result } = renderCommit(engine);
    act(() => engine.emit('resize-task-end', { id: 't1', right: 19, cancelled: true }));
    expect(result.current.state).toBeNull();
    expect(engine.updateTaskCalls).toHaveLength(0);
  });

  it('resize-end whose task is not in the visible rows moves the bar but opens no popover', () => {
    // Mirror of the drag-side case: computeAnchor returns null (rowIndex < 0) so
    // the popover is suppressed even though the preview has already moved.
    const engine = new ControllableEngine();
    const { result } = renderCommit(engine, { visibleTasks: [] });
    act(() => engine.emit('resize-task-end', { id: 't1', right: 19, cancelled: false }));
    expect(engine.updateTaskCalls).toHaveLength(1);
    expect(result.current.state).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Announcements are best-effort — every flow must still work when the host has
// not mounted the aria-live region (ref.current === null).
// ---------------------------------------------------------------------------

describe('useScheduleCommit — missing aria-live region', () => {
  it('drag → cancel still reverts the bar with no live region mounted', () => {
    const engine = new ControllableEngine();
    const { result, ariaAssertiveRef } = renderCommit(engine, { nullAria: true });
    expect(ariaAssertiveRef.current).toBeNull();
    act(() => engine.emit('drag-task-end', { id: 't1', left: 30, cancelled: false }));
    expect(result.current.state).not.toBeNull();
    act(() => result.current.handleCancel());
    expect(result.current.state).toBeNull();
    expect(engine.updateTaskCalls[1]?.patch.start).toBe('2026-01-10');
  });

  it('resize → click-outside still toasts with no live region mounted', () => {
    const engine = new ControllableEngine();
    const { result } = renderCommit(engine, { nullAria: true });
    act(() => engine.emit('resize-task-end', { id: 't1', right: 19, cancelled: false }));
    expect(result.current.state).not.toBeNull();
    act(() => result.current.handleDismissByOutsideClick());
    expect(useScheduleStore.getState().scheduleActionToast?.message).toBe(
      'Resize cancelled — change not saved.',
    );
    expect(result.current.state).toBeNull();
  });

  it('drag → confirm still PATCHes with no live region mounted', async () => {
    const engine = new ControllableEngine();
    const { result } = renderCommit(engine, { nullAria: true });
    act(() => engine.emit('drag-task-end', { id: 't1', left: 30, cancelled: false }));
    act(() => result.current.handleConfirm());
    await waitFor(() =>
      expect(patchMock).toHaveBeenCalledWith(
        '/tasks/t1/',
        { planned_start: '2026-02-02' },
        {
          demoRefusalHandled: true,
        },
      ),
    );
  });

  it('before-start prompt → snap → cancel all work with no live region mounted', async () => {
    const engine = new ControllableEngine();
    const { result } = renderCommit(engine, {
      nullAria: true,
      projectStartDate: '2026-01-20',
    });
    act(() => engine.emit('drag-task-end', { id: 't1', left: 5, cancelled: false }));
    act(() => result.current.handleConfirm());
    expect(result.current.beforeStartPrompt).not.toBeNull();
    act(() => result.current.handleSnapToProjectStart());
    await waitFor(() =>
      expect(patchMock).toHaveBeenCalledWith('/tasks/t1/', { planned_start: '2026-01-20' }),
    );
    await waitFor(() => expect(result.current.beforeStartPrompt).toBeNull());
  });

  it('move-project-start succeeds with no live region mounted', async () => {
    const engine = new ControllableEngine();
    const { result } = renderCommit(engine, {
      nullAria: true,
      projectStartDate: '2026-01-20',
    });
    act(() => engine.emit('drag-task-end', { id: 't1', left: 5, cancelled: false }));
    act(() => result.current.handleConfirm());
    act(() => result.current.handleMoveProjectStart());
    await waitFor(() =>
      expect(patchMock).toHaveBeenCalledWith('/projects/p1/', { start_date: '2026-01-06' }),
    );
    await waitFor(() => expect(result.current.beforeStartPrompt).toBeNull());
  });

  it('cancel-before-start still toasts with no live region mounted', () => {
    const engine = new ControllableEngine();
    const { result } = renderCommit(engine, {
      nullAria: true,
      projectStartDate: '2026-01-20',
    });
    act(() => engine.emit('drag-task-end', { id: 't1', left: 5, cancelled: false }));
    act(() => result.current.handleConfirm());
    act(() => result.current.handleCancelBeforeStart());
    expect(result.current.beforeStartPrompt).toBeNull();
    expect(useScheduleStore.getState().scheduleActionToast?.message).toBe(
      'Reschedule cancelled — change not saved.',
    );
  });
});

// ---------------------------------------------------------------------------
// The engine can be torn down (canvas unmount / re-init) while a popover or
// floor prompt is still open. Every handler must degrade to "state only".
// ---------------------------------------------------------------------------

/** Render with a swappable engine so a test can drop it to null mid-flow. */
function renderCommitWithSwappableEngine(opts: { projectStartDate?: string | null } = {}) {
  const engine = new ControllableEngine();
  const ariaAssertiveRef = makeAriaRef();
  const canvasContainerRef = makeContainerRef();
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });

  function Wrapper({ children }: { children: ReactNode }) {
    return createElement(QueryClientProvider, { client: qc }, children);
  }

  const view = renderHook(
    ({ engine: current }: { engine: GanttEngine | null }) =>
      useScheduleCommit({
        engine: current,
        projectId: 'p1',
        projectStartDate: opts.projectStartDate ?? null,
        effectiveFloorDate: null,
        visibleTasks: [TASK_A],
        allTasks: [TASK_A],
        sprints: [],
        canvasContainerRef,
        ariaAssertiveRef,
      }),
    { wrapper: Wrapper, initialProps: { engine: engine as GanttEngine | null } },
  );

  return { ...view, engine, ariaAssertiveRef };
}

describe('useScheduleCommit — engine torn down mid-flow', () => {
  it('Cancel clears the popover without a revert when the engine is gone', () => {
    const { result, rerender, engine } = renderCommitWithSwappableEngine();
    act(() => engine.emit('drag-task-end', { id: 't1', left: 30, cancelled: false }));
    expect(engine.updateTaskCalls).toHaveLength(1);
    rerender({ engine: null });
    act(() => result.current.handleCancel());
    expect(result.current.state).toBeNull();
    // No second updateTask: there is no engine left to revert.
    expect(engine.updateTaskCalls).toHaveLength(1);
  });

  it('offline Snap clears the prompt without a revert when the engine is gone', () => {
    const onlineSpy = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
    const { result, rerender, engine } = renderCommitWithSwappableEngine({
      projectStartDate: '2026-01-20',
    });
    act(() => engine.emit('drag-task-end', { id: 't1', left: 5, cancelled: false }));
    act(() => result.current.handleConfirm());
    rerender({ engine: null });
    onlineSpy.mockReturnValue(false);
    act(() => result.current.handleSnapToProjectStart());
    expect(result.current.beforeStartPrompt).toBeNull();
    expect(useScheduleStore.getState().scheduleError).toBe("You're offline — change not saved.");
    expect(engine.updateTaskCalls).toHaveLength(1);
    expect(patchMock).not.toHaveBeenCalled();
    onlineSpy.mockRestore();
  });

  it('online Snap still PATCHes when the engine is gone (no preview to move)', async () => {
    const { result, rerender, engine } = renderCommitWithSwappableEngine({
      projectStartDate: '2026-01-20',
    });
    act(() => engine.emit('drag-task-end', { id: 't1', left: 5, cancelled: false }));
    act(() => result.current.handleConfirm());
    rerender({ engine: null });
    act(() => result.current.handleSnapToProjectStart());
    await waitFor(() =>
      expect(patchMock).toHaveBeenCalledWith('/tasks/t1/', { planned_start: '2026-01-20' }),
    );
    expect(engine.updateTaskCalls).toHaveLength(1);
  });

  it('offline move-project-start clears the prompt when the engine is gone', () => {
    const onlineSpy = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
    const { result, rerender, engine } = renderCommitWithSwappableEngine({
      projectStartDate: '2026-01-20',
    });
    act(() => engine.emit('drag-task-end', { id: 't1', left: 5, cancelled: false }));
    act(() => result.current.handleConfirm());
    rerender({ engine: null });
    onlineSpy.mockReturnValue(false);
    act(() => result.current.handleMoveProjectStart());
    expect(result.current.beforeStartPrompt).toBeNull();
    expect(useScheduleStore.getState().scheduleError).toBe("You're offline — change not saved.");
    expect(patchMock).not.toHaveBeenCalled();
    onlineSpy.mockRestore();
  });

  it('Cancel-before-start clears the prompt and toasts when the engine is gone', () => {
    const { result, rerender, engine } = renderCommitWithSwappableEngine({
      projectStartDate: '2026-01-20',
    });
    act(() => engine.emit('drag-task-end', { id: 't1', left: 5, cancelled: false }));
    act(() => result.current.handleConfirm());
    rerender({ engine: null });
    act(() => result.current.handleCancelBeforeStart());
    expect(result.current.beforeStartPrompt).toBeNull();
    expect(useScheduleStore.getState().scheduleActionToast?.message).toBe(
      'Reschedule cancelled — change not saved.',
    );
    expect(engine.updateTaskCalls).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// A user who cancels before an in-flight PATCH settles must not have the
// popover/prompt resurrected by the late failure.
// ---------------------------------------------------------------------------

describe('useScheduleCommit — late failures after the user has moved on', () => {
  it('a confirm rejection after Cancel does not re-open the popover', async () => {
    const engine = new ControllableEngine();
    let rejectPatch: (reason: unknown) => void = () => {};
    patchMock.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectPatch = reject;
        }),
    );
    const { result } = renderCommit(engine);
    act(() => engine.emit('drag-task-end', { id: 't1', left: 30, cancelled: false }));
    act(() => result.current.handleConfirm());
    // onMutate awaits cancelQueries, so the PATCH is issued a microtask later.
    await waitFor(() => expect(patchMock).toHaveBeenCalled());
    act(() => result.current.handleCancel());
    expect(result.current.state).toBeNull();

    await act(async () => {
      rejectPatch({ response: { data: { detail: 'Task is locked.' } } });
      await Promise.resolve();
    });
    await waitFor(() => expect(result.current.isPending).toBe(false));
    expect(result.current.state).toBeNull();
  });

  it('a snap rejection after Cancel does not re-open the floor prompt', async () => {
    const engine = new ControllableEngine();
    let rejectPatch: (reason: unknown) => void = () => {};
    patchMock.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectPatch = reject;
        }),
    );
    const { result } = renderCommit(engine, { projectStartDate: '2026-01-20' });
    act(() => engine.emit('drag-task-end', { id: 't1', left: 5, cancelled: false }));
    act(() => result.current.handleConfirm());
    act(() => result.current.handleSnapToProjectStart());
    await waitFor(() => expect(patchMock).toHaveBeenCalled());
    act(() => result.current.handleCancelBeforeStart());
    expect(result.current.beforeStartPrompt).toBeNull();

    await act(async () => {
      rejectPatch({ response: { data: { detail: 'Still too early.' } } });
      await Promise.resolve();
    });
    await waitFor(() => expect(result.current.beforeStartPending).toBe(false));
    expect(result.current.beforeStartPrompt).toBeNull();
  });

  it('a project-start rejection after Cancel does not re-open the floor prompt', async () => {
    const engine = new ControllableEngine();
    let rejectPatch: (reason: unknown) => void = () => {};
    patchMock.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectPatch = reject;
        }),
    );
    const { result } = renderCommit(engine, { projectStartDate: '2026-01-20' });
    act(() => engine.emit('drag-task-end', { id: 't1', left: 5, cancelled: false }));
    act(() => result.current.handleConfirm());
    act(() => result.current.handleMoveProjectStart());
    await waitFor(() => expect(patchMock).toHaveBeenCalled());
    act(() => result.current.handleCancelBeforeStart());
    expect(result.current.beforeStartPrompt).toBeNull();

    await act(async () => {
      rejectPatch({ response: { data: { detail: 'Admins only.' } } });
      await Promise.resolve();
    });
    await waitFor(() => expect(result.current.beforeStartPending).toBe(false));
    expect(result.current.beforeStartPrompt).toBeNull();
  });

  it('a task rejection after a successful project move does not re-open a cancelled prompt', async () => {
    const engine = new ControllableEngine();
    let rejectTask: (reason: unknown) => void = () => {};
    patchMock.mockImplementation((url: string) =>
      url.startsWith('/projects/')
        ? Promise.resolve({ data: {} })
        : new Promise((_resolve, reject) => {
            rejectTask = reject;
          }),
    );
    const { result } = renderCommit(engine, { projectStartDate: '2026-01-20' });
    act(() => engine.emit('drag-task-end', { id: 't1', left: 5, cancelled: false }));
    act(() => result.current.handleConfirm());
    act(() => result.current.handleMoveProjectStart());
    // Wait for step 1 (project PATCH) to settle and step 2 (task PATCH) to fire.
    await waitFor(() =>
      expect(patchMock).toHaveBeenCalledWith('/tasks/t1/', { planned_start: '2026-01-06' }),
    );
    act(() => result.current.handleCancelBeforeStart());
    expect(result.current.beforeStartPrompt).toBeNull();

    await act(async () => {
      rejectTask({ response: { data: {} } });
      await Promise.resolve();
    });
    await waitFor(() => expect(result.current.beforeStartPending).toBe(false));
    expect(result.current.beforeStartPrompt).toBeNull();
  });
});

describe('useScheduleCommit — read-only demo refusal (ADR-1197 D3/D4, #3926)', () => {
  beforeEach(() => {
    useDemoOverlayStore.getState().clear();
    useReconcileStore.setState({ entries: {} });
    queryClient.setQueryData(['edition'], { edition: 'community', demo_read_only: true });
  });

  afterEach(() => {
    useDemoOverlayStore.getState().clear();
    queryClient.removeQueries({ queryKey: ['edition'] });
  });

  function dragAndConfirm(engine: ControllableEngine) {
    const view = renderCommit(engine);
    act(() => engine.emit('drag-task-end', { id: 't1', left: 20, cancelled: false }));
    act(() => view.result.current.handleConfirm());
    return view;
  }

  it('turns the popover into the terminal notice and leaves `error` null', async () => {
    const engine = new ControllableEngine();
    patchMock.mockRejectedValueOnce(
      axiosRefusal(403, { detail: 'read-only demo', code: 'demo_read_only' }),
    );
    const { result } = dragAndConfirm(engine);
    await waitFor(() => expect(result.current.state?.demoRefusal).toBe(true));
    expect(result.current.state?.error).toBeNull();
  });

  it('writes the attempted dates to the overlay and does NOT open a rejection entry', async () => {
    const engine = new ControllableEngine();
    patchMock.mockRejectedValueOnce(
      axiosRefusal(403, { detail: 'read-only demo', code: 'demo_read_only' }),
    );
    const { result } = dragAndConfirm(engine);
    await waitFor(() => expect(result.current.state?.demoRefusal).toBe(true));
    // left: 20 → Wed 2026-01-21, a 5-day task → 21, 22, 23, 26, 27: finish Tue 01-27.
    expect(useDemoOverlayStore.getState().entries.get('t1')).toEqual({
      start: '2026-01-21',
      finish: '2026-01-27',
      duration: undefined,
    });
    // `onMutate` still opens the preview entries — what must NOT happen is any of
    // them moving to `rejected`, which renders a strip offering a Retry that can
    // never succeed beside a popover saying the change was deliberately not saved.
    const statuses = Object.values(useReconcileStore.getState().entries).map((e) => e.status);
    expect(statuses).not.toContain('rejected');
  });

  it('announces the refusal through the existing assertive region', async () => {
    const engine = new ControllableEngine();
    patchMock.mockRejectedValueOnce(
      axiosRefusal(403, { detail: 'read-only demo', code: 'demo_read_only' }),
    );
    const { result, ariaAssertiveRef } = dragAndConfirm(engine);
    await waitFor(() => expect(result.current.state?.demoRefusal).toBe(true));
    expect(ariaAssertiveRef.current?.textContent).toBe(
      'Not saved. This is a read-only demo — your change was calculated in your browser only.',
    );
  });

  it('dismissal leaves the bar where it was dropped, and raises no cancellation toast', async () => {
    const engine = new ControllableEngine();
    patchMock.mockRejectedValueOnce(
      axiosRefusal(403, { detail: 'read-only demo', code: 'demo_read_only' }),
    );
    const { result } = dragAndConfirm(engine);
    await waitFor(() => expect(result.current.state?.demoRefusal).toBe(true));
    const callsBefore = engine.updateTaskCalls.length;

    act(() => result.current.handleCancel());
    expect(result.current.state).toBeNull();
    expect(engine.updateTaskCalls).toHaveLength(callsBefore);
    expect(useScheduleStore.getState().scheduleActionToast).toBeNull();
  });

  it('click-outside dismissal also leaves the bar alone and stays silent', async () => {
    const engine = new ControllableEngine();
    patchMock.mockRejectedValueOnce(
      axiosRefusal(403, { detail: 'read-only demo', code: 'demo_read_only' }),
    );
    const { result } = dragAndConfirm(engine);
    await waitFor(() => expect(result.current.state?.demoRefusal).toBe(true));
    const callsBefore = engine.updateTaskCalls.length;

    act(() => result.current.handleDismissByOutsideClick());
    expect(result.current.state).toBeNull();
    expect(engine.updateTaskCalls).toHaveLength(callsBefore);
    expect(useScheduleStore.getState().scheduleActionToast).toBeNull();
  });

  it('marks the popover confirm as handling its own refusal, and never sends the flag', async () => {
    const engine = new ControllableEngine();
    const { result } = dragAndConfirm(engine);
    await waitFor(() => expect(patchMock).toHaveBeenCalled());
    const [, body, config] = patchMock.mock.calls[0] as [string, Record<string, unknown>, unknown];
    expect(body).not.toHaveProperty('demoRefusalHandled');
    expect(config).toEqual({ demoRefusalHandled: true });
    expect(result.current.state).toBeNull();
  });

  // NEGATIVE CONTROL — without this the branch above could pass vacuously.
  it('a plain 403 with no code still takes the ordinary rejection path', async () => {
    const engine = new ControllableEngine();
    patchMock.mockRejectedValueOnce(axiosRefusal(403, { detail: 'Not permitted.' }));
    const { result } = dragAndConfirm(engine);
    await waitFor(() => expect(result.current.state?.error).not.toBeNull());
    expect(result.current.state?.demoRefusal).toBe(false);
    expect(result.current.state?.error?.message).toBe('Not permitted.');
    expect(useDemoOverlayStore.getState().entries.size).toBe(0);
    expect(Object.values(useReconcileStore.getState().entries).map((e) => e.status)).toContain(
      'rejected',
    );
  });

  it('a demo-coded 403 on a deployment that is NOT a demo takes the ordinary path', async () => {
    // Both facts are required: a mislabeled 403 on a real install must never be
    // allowed to fabricate a schedule the server does not hold.
    queryClient.setQueryData(['edition'], { edition: 'community', demo_read_only: false });
    const engine = new ControllableEngine();
    patchMock.mockRejectedValueOnce(
      axiosRefusal(403, { detail: 'read-only demo', code: 'demo_read_only' }),
    );
    const { result } = dragAndConfirm(engine);
    await waitFor(() => expect(result.current.state?.error).not.toBeNull());
    // Neither half of the mode's affordance engages: no terminal notice, and no
    // schedule fabricated above the cache.
    expect(result.current.state?.demoRefusal).toBe(false);
    expect(useDemoOverlayStore.getState().entries.size).toBe(0);
    expect(Object.values(useReconcileStore.getState().entries).map((e) => e.status)).toContain(
      'rejected',
    );
  });
});

describe('useScheduleCommit — reschedules land on the composed calendar (#4170)', () => {
  // 1px/day scale: left N → 2026-01-(N+1). TASK_A is a 5-working-day task.
  const HOLIDAY_WED_21 = {
    working_days: 0b0011111,
    exceptions: [{ start: '2026-01-21', end: '2026-01-21' }],
  };
  const SIX_DAY = { working_days: 0b0111111, exceptions: [] };

  it('drag-end onto a holiday proposes the next working day and a working-day finish', () => {
    const engine = new ControllableEngine();
    const { result } = renderCommit(engine, { calendar: HOLIDAY_WED_21 });
    act(() => engine.emit('drag-task-end', { id: 't1', left: 20, cancelled: false }));
    // Wed 01-21 is off → Thu 01-22; 22, 23, 26, 27, 28 → Wed 01-28.
    expect(result.current.state!.action).toMatchObject({ newStartIso: '2026-01-22' });
    expect(result.current.state!.newFinish).toBe('2026-01-28');
    expect(engine.updateTaskCalls.at(-1)?.patch).toMatchObject({
      start: '2026-01-22',
      finish: '2026-01-28',
    });
  });

  it('drag-end on a six-day week counts the working Saturday', () => {
    const engine = new ControllableEngine();
    const { result } = renderCommit(engine, { calendar: SIX_DAY });
    act(() => engine.emit('drag-task-end', { id: 't1', left: 21, cancelled: false }));
    // Thu 01-22: 22, 23, 24 (Sat), 26, 27 → Tue 01-27 (Mon–Fri would say 01-28).
    expect(result.current.state!.newStart).toBe('2026-01-22');
    expect(result.current.state!.newFinish).toBe('2026-01-27');
  });

  it('a keyboard reschedule onto a holiday PATCHes the day the server lands on', async () => {
    const engine = new ControllableEngine();
    const { result } = renderCommit(engine, { calendar: HOLIDAY_WED_21 });
    act(() => result.current.commitKeyboardReschedule('t1', '2026-01-21'));
    await waitFor(() =>
      expect(patchMock).toHaveBeenCalledWith('/tasks/t1/', { planned_start: '2026-01-22' }),
    );
  });

  it('snap-to-floor steps off a holiday floor and draws a working-day finish', async () => {
    const engine = new ControllableEngine();
    const { result } = renderCommit(engine, {
      calendar: {
        working_days: 0b0011111,
        exceptions: [{ start: '2026-01-20', end: '2026-01-20' }],
      },
      projectStartDate: '2026-01-20',
      effectiveFloorDate: '2026-01-20',
    });
    act(() => engine.emit('drag-task-end', { id: 't1', left: 5, cancelled: false }));
    act(() => result.current.handleConfirm());
    expect(result.current.beforeStartPrompt).not.toBeNull();
    act(() => result.current.handleSnapToProjectStart());
    // Tue 01-20 is off → Wed 01-21; 21, 22, 23, 26, 27 → Tue 01-27.
    expect(engine.updateTaskCalls.at(-1)?.patch).toMatchObject({
      start: '2026-01-21',
      finish: '2026-01-27',
    });
    await waitFor(() =>
      expect(patchMock).toHaveBeenCalledWith('/tasks/t1/', { planned_start: '2026-01-21' }),
    );
  });

  it('snap-to-floor on a six-day week keeps a Saturday floor', async () => {
    const engine = new ControllableEngine();
    const { result } = renderCommit(engine, {
      calendar: SIX_DAY,
      projectStartDate: '2026-01-17',
      effectiveFloorDate: '2026-01-17',
    });
    act(() => engine.emit('drag-task-end', { id: 't1', left: 5, cancelled: false }));
    act(() => result.current.handleConfirm());
    act(() => result.current.handleSnapToProjectStart());
    // Sat 01-17 works: 17, 19, 20, 21, 22 → Thu 01-22.
    expect(engine.updateTaskCalls.at(-1)?.patch).toMatchObject({
      start: '2026-01-17',
      finish: '2026-01-22',
    });
    await waitFor(() =>
      expect(patchMock).toHaveBeenCalledWith('/tasks/t1/', { planned_start: '2026-01-17' }),
    );
  });
});
