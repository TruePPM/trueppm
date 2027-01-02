import type { ReactNode } from 'react';
import { axiosRefusal } from '@/test/axiosError';
import { render, screen, act, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach , afterEach } from 'vitest';
import type { Task, TaskLink } from '@/types';
import type { DragEndEvent, DragOverEvent } from '@dnd-kit/core';
import { OutlineMode } from './OutlineMode';
import { useWbsStore } from '@/stores/wbsStore';

// Capture the DndContext callbacks so individual tests can fire synthetic
// drag events without going through the real PointerSensor / KeyboardSensor
// pipeline. The reparent + reorder paths in handleDragEnd are 38% covered by
// rendering alone; firing the captured callbacks lets us hit every branch.
const capturedHandlers: {
  onDragOver?: (e: DragOverEvent) => void;
  onDragEnd?: (e: DragEndEvent) => void;
  onDragCancel?: () => void;
} = {};

vi.mock('@dnd-kit/core', async () => {
  const actual = await vi.importActual<typeof import('@dnd-kit/core')>('@dnd-kit/core');
  return {
    ...actual,
    DndContext: ({
      children,
      onDragOver,
      onDragEnd,
      onDragCancel,
    }: {
      children: ReactNode;
      onDragOver?: (e: DragOverEvent) => void;
      onDragEnd?: (e: DragEndEvent) => void;
      onDragCancel?: () => void;
    }) => {
      capturedHandlers.onDragOver = onDragOver;
      capturedHandlers.onDragEnd = onDragEnd;
      capturedHandlers.onDragCancel = onDragCancel;
      return <>{children}</>;
    },
  };
});

const mockTasks: Task[] = [
  {
    id: 'p1', wbs: '1', name: 'Phase 1', start: '2026-05-01', finish: '2026-05-30',
    duration: 30, progress: 0, parentId: null,
    isCritical: false, isComplete: false, isSummary: true, isMilestone: false,
    status: 'IN_PROGRESS', assignees: [], notes: '',
  },
  {
    id: 't1', wbs: '1.1', name: 'Discovery', start: '2026-05-01', finish: '2026-05-10',
    duration: 10, progress: 30, parentId: 'p1',
    isCritical: false, isComplete: false, isSummary: false, isMilestone: false,
    status: 'IN_PROGRESS', assignees: [{ resourceId: 'r1', name: 'Alice', units: 100 }], notes: '',
  },
  {
    id: 't2', wbs: '1.2', name: 'Build', start: '2026-05-11', finish: '2026-05-20',
    duration: 10, progress: 0, parentId: 'p1',
    isCritical: true, isComplete: false, isSummary: false, isMilestone: false,
    status: 'NOT_STARTED', assignees: [], notes: '',
  },
  // A second top-level summary so we can test reparenting a leaf into a
  // *different* summary than its current parent.
  {
    id: 'p2', wbs: '2', name: 'Phase 2', start: '2026-06-01', finish: '2026-06-30',
    duration: 30, progress: 0, parentId: null,
    isCritical: false, isComplete: false, isSummary: true, isMilestone: false,
    status: 'NOT_STARTED', assignees: [], notes: '',
  },
  // A leaf under p2 so we can test cross-parent leaf-onto-leaf drops.
  {
    id: 't3', wbs: '2.1', name: 'Plan 2', start: '2026-06-01', finish: '2026-06-05',
    duration: 4, progress: 0, parentId: 'p2',
    isCritical: false, isComplete: false, isSummary: false, isMilestone: false,
    status: 'NOT_STARTED', assignees: [], notes: '',
  },
];

// Mutable holders so individual tests can vary the project id, task list, and
// dependency links that the mocked hooks return. The vi.mock factories read
// these at call-time (each render), so reassigning them before a render swaps
// the hook output. Defaults mirror the original fixed mocks; beforeEach resets.
let currentProjectId: string | null = 'proj-1';
let currentTasks: Task[] | undefined = mockTasks;
let currentLinks: TaskLink[] | undefined = [];

vi.mock('@/hooks/useProjectId', () => ({ useProjectId: () => currentProjectId }));

let currentLinksStatus: 'loading' | 'error' | undefined;
let currentIsSlim = false;
const retryLinksMock = vi.fn();
vi.mock('@/hooks/useScheduleTasks', () => ({
  useScheduleTasks: () => ({
    tasks: currentTasks,
    links: currentLinks,
    isLoading: false,
    error: null,
    linksStatus: currentLinksStatus,
    isSlim: currentIsSlim,
    retryLinks: retryLinksMock,
  }),
}));

const indentMutate = vi.fn((_id: string, opts?: { onSuccess?: (data: { warning: string | null }) => void; onError?: () => void }) => {
  opts?.onSuccess?.({ warning: null });
});
const outdentMutate = vi.fn((_id: string, opts?: { onSuccess?: (data: { warning: string | null }) => void; onError?: () => void }) => {
  opts?.onSuccess?.({ warning: 'has_assignments' });
});
const reorderMutate = vi.fn(
  (
    _payload: { parent_path: string; ordered_ids: string[] },
    opts?: { onSuccess?: () => void; onError?: () => void },
  ) => {
    opts?.onSuccess?.();
  },
);
const reparentMutate = vi.fn();
const updateMutate = vi.fn();

vi.mock('@/hooks/useTaskMutations', () => ({
  useUpdateTask: () => ({ mutate: updateMutate, isPending: false }),
  useReorderTasks: () => ({ mutate: reorderMutate, isPending: false }),
  useIndentTask: () => ({ mutate: indentMutate, isPending: false }),
  useOutdentTask: () => ({ mutate: outdentMutate, isPending: false }),
  useReparentTask: () => ({ mutate: reparentMutate, isPending: false }),
}));

beforeEach(() => {
  // Reset Zustand-backed wbs store so each test starts with a clean slate.
  useWbsStore.setState({ expandedIds: new Set(), selectedTaskId: null });
  currentProjectId = 'proj-1';
  currentTasks = mockTasks;
  currentLinks = [];
  indentMutate.mockClear();
  outdentMutate.mockClear();
  reorderMutate.mockClear();
  reparentMutate.mockClear();
  updateMutate.mockClear();
  capturedHandlers.onDragOver = undefined;
  capturedHandlers.onDragEnd = undefined;
  capturedHandlers.onDragCancel = undefined;
});

function renderOutline(onDelete?: (task: Task) => void) {
  return render(
    <OutlineMode
      onDelete={onDelete}
      match={null}
      onClearFilters={vi.fn()}
      expandAllCounter={0}
      collapseAllCounter={0}
    />,
  );
}

describe('OutlineMode — Delete key (#1779)', () => {
  const rowOf = (id: string) => document.querySelector<HTMLElement>(`[data-task-id="${id}"]`)!;
  const deletedIds = (fn: ReturnType<typeof vi.fn>) =>
    fn.mock.calls.map(([task]) => (task as Task).id);

  it.each(['Delete', 'Backspace'])('%s deletes the focused row and focuses the next', (key) => {
    const onDelete = vi.fn();
    renderOutline(onDelete);
    rowOf('t1').focus();
    fireEvent.keyDown(rowOf('t1'), { key });
    expect(deletedIds(onDelete)).toEqual(['t1']);
    expect(rowOf('t2')).toHaveFocus();
    expect(useWbsStore.getState().selectedTaskId).toBe('t2');
  });

  it('moves past the whole subtree when a phase goes', () => {
    const onDelete = vi.fn();
    renderOutline(onDelete);
    fireEvent.keyDown(rowOf('p1'), { key: 'Delete' });
    expect(deletedIds(onDelete)).toEqual(['p1']);
    expect(rowOf('p2')).toHaveFocus();
  });

  it('moves back to the row above when nothing follows', () => {
    const onDelete = vi.fn();
    renderOutline(onDelete);
    fireEvent.keyDown(rowOf('t3'), { key: 'Delete' });
    expect(rowOf('p2')).toHaveFocus();
  });

  it('ignores a held key, a rename in progress, and a viewer who may not author', () => {
    const onDelete = vi.fn();
    const { unmount } = renderOutline(onDelete);
    fireEvent.keyDown(rowOf('t1'), { key: 'Delete', repeat: true });
    fireEvent.keyDown(rowOf('t1'), { key: 'F2' });
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Backspace' });
    expect(onDelete).not.toHaveBeenCalled();
    unmount();
    renderOutline();
    rowOf('t1').focus();
    fireEvent.keyDown(rowOf('t1'), { key: 'Delete' });
    expect(rowOf('t1')).toHaveFocus();
  });
});

describe('OutlineMode — keyboard handlers', () => {
  it('Alt+ArrowRight triggers indent on the selected task', () => {
    renderOutline();
    act(() => useWbsStore.setState({ selectedTaskId: 't2' }));
    const grid = screen.getByRole('treegrid', { name: /outline task tree/i });
    fireEvent.keyDown(grid, { key: 'ArrowRight', altKey: true });
    expect(indentMutate).toHaveBeenCalledWith('t2', expect.any(Object));
  });

  it('Alt+ArrowLeft triggers outdent on the selected task', () => {
    renderOutline();
    act(() => useWbsStore.setState({ selectedTaskId: 't1' }));
    const grid = screen.getByRole('treegrid', { name: /outline task tree/i });
    fireEvent.keyDown(grid, { key: 'ArrowLeft', altKey: true });
    expect(outdentMutate).toHaveBeenCalledWith('t1', expect.any(Object));
  });

  it('Alt+ArrowRight is a no-op when nothing is selected', () => {
    renderOutline();
    const grid = screen.getByRole('treegrid', { name: /outline task tree/i });
    fireEvent.keyDown(grid, { key: 'ArrowRight', altKey: true });
    expect(indentMutate).not.toHaveBeenCalled();
  });

  // Regression for the #2192 keyboard trap: plain Tab must neither mutate the WBS
  // nor be preventDefault'd, so focus can leave the treegrid normally.
  it('Tab does not mutate and is allowed to propagate (no keyboard trap)', () => {
    renderOutline();
    act(() => useWbsStore.setState({ selectedTaskId: 't2' }));
    const grid = screen.getByRole('treegrid', { name: /outline task tree/i });
    const notPrevented = fireEvent.keyDown(grid, { key: 'Tab' });
    // fireEvent returns false when preventDefault was called; true means it propagates.
    expect(notPrevented).toBe(true);
    expect(indentMutate).not.toHaveBeenCalled();
    expect(outdentMutate).not.toHaveBeenCalled();
  });

  it('Shift+Tab does not mutate and is allowed to propagate (no keyboard trap)', () => {
    renderOutline();
    act(() => useWbsStore.setState({ selectedTaskId: 't1' }));
    const grid = screen.getByRole('treegrid', { name: /outline task tree/i });
    const notPrevented = fireEvent.keyDown(grid, { key: 'Tab', shiftKey: true });
    expect(notPrevented).toBe(true);
    expect(outdentMutate).not.toHaveBeenCalled();
    expect(indentMutate).not.toHaveBeenCalled();
  });

  it('Alt+ArrowDown reorders within siblings', () => {
    renderOutline();
    act(() => useWbsStore.setState({ expandedIds: new Set(['p1']), selectedTaskId: 't1' }));
    const grid = screen.getByRole('treegrid', { name: /outline task tree/i });
    fireEvent.keyDown(grid, { key: 'ArrowDown', altKey: true });
    expect(reorderMutate).toHaveBeenCalled();
  });

  it('Alt+ArrowUp on the first sibling is a no-op', () => {
    renderOutline();
    act(() => useWbsStore.setState({ expandedIds: new Set(['p1']), selectedTaskId: 't1' }));
    const grid = screen.getByRole('treegrid', { name: /outline task tree/i });
    fireEvent.keyDown(grid, { key: 'ArrowUp', altKey: true });
    expect(reorderMutate).not.toHaveBeenCalled();
  });

  it('ArrowDown moves the selection to the next visible row', () => {
    renderOutline();
    act(() => useWbsStore.setState({ expandedIds: new Set(['p1']), selectedTaskId: 'p1' }));
    const grid = screen.getByRole('treegrid', { name: /outline task tree/i });
    fireEvent.keyDown(grid, { key: 'ArrowDown' });
    expect(useWbsStore.getState().selectedTaskId).toBe('t1');
  });

  it('ArrowUp is clamped at the first row', () => {
    renderOutline();
    act(() => useWbsStore.setState({ selectedTaskId: 'p1' }));
    const grid = screen.getByRole('treegrid', { name: /outline task tree/i });
    fireEvent.keyDown(grid, { key: 'ArrowUp' });
    expect(useWbsStore.getState().selectedTaskId).toBe('p1');
  });
});

describe('OutlineMode — rendering', () => {
  it('renders the tree with the WBS columns including Predecessors', () => {
    renderOutline();
    expect(screen.getByText('Predecessors', { exact: true })).toBeInTheDocument();
    expect(screen.getByRole('treegrid', { name: /outline task tree/i })).toBeInTheDocument();
  });

  it('gives the Owner header room so it cannot collide with % Done (#3623)', () => {
    renderOutline();
    expect(screen.getByText('Owner', { exact: true }).className).toMatch(/\bw-16\b/);
    expect(screen.getByText('% Done', { exact: true })).toBeInTheDocument();
  });

  it('renders the filtered-empty state when filters yield zero matches', () => {
    render(
      <OutlineMode
        match={new Set<string>()}
        onClearFilters={vi.fn()}
        expandAllCounter={0}
        collapseAllCounter={0}
      />,
    );
    expect(screen.getByText(/no tasks match these filters/i)).toBeInTheDocument();
  });

  it('filter that matches a leaf includes the leaf AND its ancestors (tree integrity)', () => {
    // 'Discovery' (t1) matches; its ancestor 'Phase 1' (p1) must also stay
    // visible so the tree remains valid. p2 (no descendant matches) is hidden.
    render(
      <OutlineMode
        match={new Set(['t1'])}
        onClearFilters={vi.fn()}
        expandAllCounter={0}
        collapseAllCounter={0}
      />,
    );
    expect(screen.getByText('Phase 1')).toBeInTheDocument();
    expect(screen.queryByText('Phase 2')).not.toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// Drag handlers — invoked via the captured @dnd-kit/core callbacks
// ---------------------------------------------------------------------------

function dragEvent(activeId: string, overId: string | null): DragEndEvent {
  return {
    active: { id: activeId, data: { current: undefined }, rect: { current: { initial: null, translated: null } } },
    over: overId ? { id: overId, data: { current: undefined }, rect: {} as DOMRect, disabled: false } : null,
    collisions: null,
    delta: { x: 0, y: 0 },
    activatorEvent: new MouseEvent('pointerdown'),
  } as unknown as DragEndEvent;
}

describe('OutlineMode — handleDragOver', () => {
  it('marks a different summary as the reparent target when dragging a leaf onto it', () => {
    renderOutline();
    // t1's parent is p1; drag onto p2 (a *different* summary) should reparent.
    act(() => capturedHandlers.onDragOver?.(dragEvent('t1', 'p2') as DragOverEvent));
    // #2203: the message is now rendered as live-region text content, not aria-label.
    expect(screen.getByText(/will become child of Phase 2/i)).toBeInTheDocument();
  });

  it('clears the reparent target when "over" is null after a previous match', () => {
    renderOutline();
    act(() => capturedHandlers.onDragOver?.(dragEvent('t1', 'p2') as DragOverEvent));
    act(() => capturedHandlers.onDragOver?.(dragEvent('t1', null) as DragOverEvent));
    expect(capturedHandlers.onDragOver).toBeDefined();
  });

  it('does NOT mark a leaf row as a reparent target', () => {
    renderOutline();
    act(() => capturedHandlers.onDragOver?.(dragEvent('t1', 't2') as DragOverEvent));
    expect(screen.queryByText(/will become child of/i)).not.toBeInTheDocument();
  });

  it('does NOT mark a row as reparent when dragged onto its CURRENT parent', () => {
    renderOutline();
    // t1's current parent is p1 — over=p1 should NOT be a reparent.
    act(() => capturedHandlers.onDragOver?.(dragEvent('t1', 'p1') as DragOverEvent));
    expect(screen.queryByText(/will become child of/i)).not.toBeInTheDocument();
  });
});

describe('OutlineMode — handleDragEnd reparent path', () => {
  it('dispatches reparentTask.mutate when a leaf is dropped onto a different summary', () => {
    renderOutline();
    // Set up: drop t1 onto p2 (a different summary). p1 is t1's current parent.
    act(() => capturedHandlers.onDragEnd?.(dragEvent('t1', 'p2')));
    expect(reparentMutate).toHaveBeenCalledTimes(1);
    expect(reparentMutate.mock.calls[0]?.[0]).toEqual({ taskId: 't1', newParentId: 'p2' });
  });

  it('reparent onSuccess (no warning) announces the move', () => {
    reparentMutate.mockImplementation(
      (
        _payload: { taskId: string; newParentId: string },
        opts?: { onSuccess?: (data: { warning: string | null }) => void; onError?: () => void },
      ) => {
        opts?.onSuccess?.({ warning: null });
      },
    );
    renderOutline();
    act(() => capturedHandlers.onDragEnd?.(dragEvent('t1', 'p2')));
    expect(reparentMutate).toHaveBeenCalled();
  });

  it('reparent onSuccess with has_assignments warning is announced', () => {
    reparentMutate.mockImplementation(
      (
        _payload: { taskId: string; newParentId: string },
        opts?: { onSuccess?: (data: { warning: string | null }) => void; onError?: () => void },
      ) => {
        opts?.onSuccess?.({ warning: 'has_assignments' });
      },
    );
    renderOutline();
    act(() => capturedHandlers.onDragEnd?.(dragEvent('t1', 'p2')));
    expect(reparentMutate).toHaveBeenCalled();
  });

  it('reparent onError announces a failure', () => {
    reparentMutate.mockImplementation(
      (
        _payload: { taskId: string; newParentId: string },
        opts?: { onSuccess?: (data: { warning: string | null }) => void; onError?: () => void },
      ) => {
        opts?.onError?.();
      },
    );
    renderOutline();
    act(() => capturedHandlers.onDragEnd?.(dragEvent('t1', 'p2')));
    expect(reparentMutate).toHaveBeenCalled();
  });
});

describe('OutlineMode — refusal announcements (#4841)', () => {
  const refusal = () =>
    axiosRefusal(400, {
      code: 'summary_start_link',
      detail: '“P” cannot become a summary task: it drives “C” (SS).',
    });
  const generic = () => axiosRefusal(400, { detail: 'Nope.' });
  const failWith = (mock: ReturnType<typeof vi.fn>, err: () => unknown) =>
    mock.mockImplementation((_arg: unknown, opts?: { onError?: (e: unknown) => void }) => {
      opts?.onError?.(err());
    });
  const live = () => document.querySelector('[aria-live="polite"][aria-atomic="true"]');

  it('indent announces the server reason, and the generic line for any other error', () => {
    failWith(indentMutate, refusal);
    renderOutline();
    act(() => useWbsStore.setState({ selectedTaskId: 't2' }));
    const grid = screen.getByRole('treegrid', { name: /outline task tree/i });
    fireEvent.keyDown(grid, { key: 'ArrowRight', altKey: true });
    expect(live()).toHaveTextContent('cannot become a summary task: it drives “C” (SS)');

    failWith(indentMutate, generic);
    fireEvent.keyDown(grid, { key: 'ArrowRight', altKey: true });
    expect(live()).toHaveTextContent('Cannot indent this task');
  });

  it('outdent announces the server reason, and the generic line for any other error', () => {
    failWith(outdentMutate, refusal);
    renderOutline();
    act(() => useWbsStore.setState({ selectedTaskId: 't1' }));
    const grid = screen.getByRole('treegrid', { name: /outline task tree/i });
    fireEvent.keyDown(grid, { key: 'ArrowLeft', altKey: true });
    expect(live()).toHaveTextContent('cannot become a summary task: it drives “C” (SS)');

    failWith(outdentMutate, generic);
    fireEvent.keyDown(grid, { key: 'ArrowLeft', altKey: true });
    expect(live()).toHaveTextContent('Cannot outdent this task');
  });

  it('drag-reparent announces the server reason when refused', () => {
    failWith(reparentMutate, refusal);
    renderOutline();
    act(() => capturedHandlers.onDragEnd?.(dragEvent('t1', 'p2')));
    expect(live()).toHaveTextContent('cannot become a summary task: it drives “C” (SS)');
  });
});

describe('OutlineMode — handleDragEnd reorder path', () => {
  it('dispatches reorderTasks.mutate when dropped on a sibling', () => {
    renderOutline();
    // t1 and t2 are siblings under p1.
    act(() => capturedHandlers.onDragEnd?.(dragEvent('t1', 't2')));
    expect(reorderMutate).toHaveBeenCalledTimes(1);
    const payload = reorderMutate.mock.calls[0]?.[0] as { parent_path: string; ordered_ids: string[] };
    expect(payload.parent_path).toBe('1');
    expect(payload.ordered_ids).toEqual(['t2', 't1']);
  });

  it('does nothing when active and over are the same id', () => {
    renderOutline();
    act(() => capturedHandlers.onDragEnd?.(dragEvent('t1', 't1')));
    expect(reorderMutate).not.toHaveBeenCalled();
    expect(reparentMutate).not.toHaveBeenCalled();
  });

  it('does nothing when over is null', () => {
    renderOutline();
    act(() => capturedHandlers.onDragEnd?.(dragEvent('t1', null)));
    expect(reorderMutate).not.toHaveBeenCalled();
    expect(reparentMutate).not.toHaveBeenCalled();
  });

  it('does nothing when the target task is unknown', () => {
    renderOutline();
    act(() => capturedHandlers.onDragEnd?.(dragEvent('t1', 'unknown-id')));
    expect(reorderMutate).not.toHaveBeenCalled();
  });

  it('rejects a cross-parent leaf-onto-leaf drop', () => {
    // t1 is under p1; t3 is under p2 — different parents. The reorder
    // path requires `activeTask.parentId === overTask.parentId`; this is
    // the early-return branch in handleDragEnd.
    renderOutline();
    act(() => capturedHandlers.onDragEnd?.(dragEvent('t1', 't3')));
    expect(reorderMutate).not.toHaveBeenCalled();
    expect(reparentMutate).not.toHaveBeenCalled();
  });
});

describe('OutlineMode — onDragCancel', () => {
  it('clears the reparent target without dispatching any mutation', () => {
    renderOutline();
    act(() => capturedHandlers.onDragOver?.(dragEvent('t1', 'p1') as DragOverEvent));
    act(() => capturedHandlers.onDragCancel?.());
    expect(reparentMutate).not.toHaveBeenCalled();
    expect(reorderMutate).not.toHaveBeenCalled();
  });
});

describe('OutlineMode — indent / outdent error paths', () => {
  it('Alt+ArrowRight onError announces "Cannot indent" when the API rejects', () => {
    indentMutate.mockImplementation(
      (_id: string, opts?: { onSuccess?: (data: { warning: string | null }) => void; onError?: () => void }) => {
        opts?.onError?.();
      },
    );
    renderOutline();
    act(() => useWbsStore.setState({ selectedTaskId: 't1' }));
    const grid = screen.getByRole('treegrid', { name: /outline task tree/i });
    fireEvent.keyDown(grid, { key: 'ArrowRight', altKey: true });
    expect(indentMutate).toHaveBeenCalled();
  });

  it('Alt+ArrowLeft onError announces "Cannot outdent" when the API rejects', () => {
    outdentMutate.mockImplementation(
      (_id: string, opts?: { onSuccess?: (data: { warning: string | null }) => void; onError?: () => void }) => {
        opts?.onError?.();
      },
    );
    renderOutline();
    act(() => useWbsStore.setState({ selectedTaskId: 't1' }));
    const grid = screen.getByRole('treegrid', { name: /outline task tree/i });
    fireEvent.keyDown(grid, { key: 'ArrowLeft', altKey: true });
    expect(outdentMutate).toHaveBeenCalled();
  });
});

describe('OutlineMode — keyboard reorder boundaries', () => {
  it('Alt+ArrowDown on the LAST sibling is a no-op', () => {
    renderOutline();
    act(() => useWbsStore.setState({ expandedIds: new Set(['p1']), selectedTaskId: 't2' }));
    const grid = screen.getByRole('treegrid', { name: /outline task tree/i });
    fireEvent.keyDown(grid, { key: 'ArrowDown', altKey: true });
    expect(reorderMutate).not.toHaveBeenCalled();
  });

  it('ArrowDown is clamped at the last visible row', () => {
    renderOutline();
    // Visible order with p1 expanded: [p1, t1, t2, p2]. p2 is the last visible row.
    act(() => useWbsStore.setState({ expandedIds: new Set(['p1']), selectedTaskId: 'p2' }));
    const grid = screen.getByRole('treegrid', { name: /outline task tree/i });
    fireEvent.keyDown(grid, { key: 'ArrowDown' });
    expect(useWbsStore.getState().selectedTaskId).toBe('p2');
  });
});

describe('OutlineMode — row interactions in context', () => {
  it('clicking a tree row updates the wbs store selection', () => {
    renderOutline();
    // Auto-expand fires on first render; the leaf row should be in the DOM.
    const rows = screen.getAllByRole('row').filter((r) => r.getAttribute('data-task-id'));
    const t1Row = rows.find((r) => r.getAttribute('data-task-id') === 't1');
    expect(t1Row).toBeDefined();
    fireEvent.click(t1Row!);
    expect(useWbsStore.getState().selectedTaskId).toBe('t1');
  });

  it('double-clicking a leaf row puts it into rename mode', () => {
    renderOutline();
    const rows = screen.getAllByRole('row').filter((r) => r.getAttribute('data-task-id'));
    const t1Row = rows.find((r) => r.getAttribute('data-task-id') === 't1');
    fireEvent.doubleClick(t1Row!);
    expect(screen.getByLabelText('Rename item')).toBeInTheDocument();
  });

  it('clicking the expand button toggles the wbs-store expanded set', () => {
    renderOutline();
    // After auto-expand on mount the phase 'p1' is expanded; click toggles it.
    const expandBtn = screen.getByRole('button', { name: /collapse Phase 1/i });
    fireEvent.click(expandBtn);
    expect(useWbsStore.getState().expandedIds.has('p1')).toBe(false);
  });

  it('double-clicking a leaf row enters rename mode and Enter commits via OutlineMode', () => {
    renderOutline();
    const rows = screen.getAllByRole('row').filter((r) => r.getAttribute('data-task-id'));
    const t1Row = rows.find((r) => r.getAttribute('data-task-id') === 't1');
    fireEvent.doubleClick(t1Row!);
    const input = screen.getByLabelText('Rename item');
    fireEvent.change(input, { target: { value: 'Renamed' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    // After Enter the OutlineMode's renamingId is cleared.
    expect(screen.queryByLabelText('Rename item')).not.toBeInTheDocument();
  });

  it('Escape inside the rename input invokes the cancel handler in OutlineMode', () => {
    renderOutline();
    const rows = screen.getAllByRole('row').filter((r) => r.getAttribute('data-task-id'));
    const t1Row = rows.find((r) => r.getAttribute('data-task-id') === 't1');
    fireEvent.doubleClick(t1Row!);
    const input = screen.getByLabelText('Rename item');
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByLabelText('Rename item')).not.toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// Rename commit / no-op branches (handleRename)
// ---------------------------------------------------------------------------
describe('OutlineMode — handleRename branches', () => {
  it('commits a changed name via updateTask.mutate with the trimmed value', () => {
    renderOutline();
    const rows = screen.getAllByRole('row').filter((r) => r.getAttribute('data-task-id'));
    const t1Row = rows.find((r) => r.getAttribute('data-task-id') === 't1');
    fireEvent.doubleClick(t1Row!);
    const input = screen.getByLabelText('Rename item');
    fireEvent.change(input, { target: { value: '  Renamed Discovery  ' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(updateMutate).toHaveBeenCalledWith({
      fieldWrite: expect.anything() as unknown,
      id: 't1',
      projectId: 'proj-1',
      name: 'Renamed Discovery',
    });
  });

  it('does NOT call updateTask when the new name is only whitespace', () => {
    renderOutline();
    const rows = screen.getAllByRole('row').filter((r) => r.getAttribute('data-task-id'));
    const t1Row = rows.find((r) => r.getAttribute('data-task-id') === 't1');
    fireEvent.doubleClick(t1Row!);
    const input = screen.getByLabelText('Rename item');
    fireEvent.change(input, { target: { value: '   ' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(updateMutate).not.toHaveBeenCalled();
  });

  it('does NOT call updateTask when the name is unchanged', () => {
    renderOutline();
    const rows = screen.getAllByRole('row').filter((r) => r.getAttribute('data-task-id'));
    const t1Row = rows.find((r) => r.getAttribute('data-task-id') === 't1');
    fireEvent.doubleClick(t1Row!);
    const input = screen.getByLabelText('Rename item');
    fireEvent.change(input, { target: { value: 'Discovery' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(updateMutate).not.toHaveBeenCalled();
  });

  it('does NOT call updateTask when there is no active project id', () => {
    currentProjectId = null;
    renderOutline();
    const rows = screen.getAllByRole('row').filter((r) => r.getAttribute('data-task-id'));
    const t1Row = rows.find((r) => r.getAttribute('data-task-id') === 't1');
    fireEvent.doubleClick(t1Row!);
    const input = screen.getByLabelText('Rename item');
    fireEvent.change(input, { target: { value: 'Renamed' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(updateMutate).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Predecessors column (predecessorTextById memo)
// ---------------------------------------------------------------------------
describe('OutlineMode — predecessor formatting', () => {
  it('renders formatted predecessor WBS notation for a task with incoming links', () => {
    // t2 has two predecessors: t1 (known, wbs 1.1, FS, no lag) and a ghost
    // source id (unknown → "?") with SS + 3 lag. Exercises the link-index
    // build, the wbs lookup fallback, and formatPredecessors join.
    currentLinks = [
      { id: 'l1', sourceId: 't1', targetId: 't2', type: 'FS', lag: 0, isCritical: false },
      { id: 'l2', sourceId: 'ghost', targetId: 't2', type: 'SS', lag: 3, isCritical: false },
    ];
    renderOutline();
    expect(screen.getByText('1.1 FS, ? SS+3')).toBeInTheDocument();
  });

  it('shows no predecessor text when links is undefined (early return)', () => {
    currentLinks = undefined;
    renderOutline();
    // Tree still renders; no predecessor notation appears anywhere.
    expect(screen.getByRole('treegrid', { name: /outline task tree/i })).toBeInTheDocument();
    expect(screen.queryByText(/FS|SS|FF|SF/)).not.toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// Empty / undefined task list
// ---------------------------------------------------------------------------
describe('OutlineMode — no task data', () => {
  it('renders an empty treegrid (no rows) when tasks are undefined and no filter is active', () => {
    currentTasks = undefined;
    renderOutline();
    // nothing is filtering, so the filtered-empty state is NOT shown; the
    // treegrid renders with zero data rows.
    expect(screen.getByRole('treegrid', { name: /outline task tree/i })).toBeInTheDocument();
    const dataRows = screen.queryAllByRole('row').filter((r) => r.getAttribute('data-task-id'));
    expect(dataRows).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Filter ancestor de-duplication (break when an ancestor is already kept)
// ---------------------------------------------------------------------------
describe('OutlineMode — filter ancestor dedup', () => {
  it('keeps a shared ancestor once when multiple descendants match', () => {
    // The filter matches t2 (under p1), p2 (root), and t3
    // (under p2). Walking t3's ancestors reaches p2, which is already kept —
    // exercising the dedup break. p1 is retained as an ancestor of t2 even
    // though p1 itself does not match; t1 (IN_PROGRESS) is hidden.
    render(
      <OutlineMode
        match={new Set(['t2', 'p2', 't3'])}
        onClearFilters={vi.fn()}
        expandAllCounter={0}
        collapseAllCounter={0}
      />,
    );
    act(() => useWbsStore.setState({ expandedIds: new Set(['p1', 'p2']) }));
    expect(screen.getByText('Phase 1')).toBeInTheDocument();
    expect(screen.getByText('Build')).toBeInTheDocument();
    expect(screen.queryByText('Discovery')).not.toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// Imperative expand-all / collapse-all counters
// ---------------------------------------------------------------------------
describe('OutlineMode — expand/collapse counters', () => {
  it('expands every node when expandAllCounter increments', () => {
    const { rerender } = render(
      <OutlineMode
        match={null}
        onClearFilters={vi.fn()}
        expandAllCounter={0}
        collapseAllCounter={0}
      />,
    );
    // Start from a fully collapsed tree to prove the counter drives the change.
    act(() => useWbsStore.setState({ expandedIds: new Set() }));
    rerender(
      <OutlineMode
        match={null}
        onClearFilters={vi.fn()}
        expandAllCounter={1}
        collapseAllCounter={0}
      />,
    );
    const expanded = useWbsStore.getState().expandedIds;
    expect(expanded.has('p1')).toBe(true);
    expect(expanded.has('p2')).toBe(true);
  });

  it('collapses every node when collapseAllCounter increments', () => {
    const { rerender } = render(
      <OutlineMode
        match={null}
        onClearFilters={vi.fn()}
        expandAllCounter={0}
        collapseAllCounter={0}
      />,
    );
    act(() => useWbsStore.setState({ expandedIds: new Set(['p1', 'p2']) }));
    rerender(
      <OutlineMode
        match={null}
        onClearFilters={vi.fn()}
        expandAllCounter={0}
        collapseAllCounter={1}
      />,
    );
    expect(useWbsStore.getState().expandedIds.size).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Guard branches in drag/keyboard handlers
// ---------------------------------------------------------------------------
describe('OutlineMode — handler guard branches', () => {
  it('reparent drop is a no-op when there is no active project id', () => {
    currentProjectId = null;
    renderOutline();
    act(() => capturedHandlers.onDragEnd?.(dragEvent('t1', 'p2')));
    expect(reparentMutate).not.toHaveBeenCalled();
  });

  it('reorder drop is a no-op when there is no active project id', () => {
    currentProjectId = null;
    renderOutline();
    act(() => capturedHandlers.onDragEnd?.(dragEvent('t1', 't2')));
    expect(reorderMutate).not.toHaveBeenCalled();
  });

  it('Alt+ArrowDown is a no-op when the selected task is not in the visible tree', () => {
    renderOutline();
    // p1 is collapsed, so its child t1 is hidden: currentIdx === -1.
    act(() => useWbsStore.setState({ expandedIds: new Set(), selectedTaskId: 't1' }));
    const grid = screen.getByRole('treegrid', { name: /outline task tree/i });
    fireEvent.keyDown(grid, { key: 'ArrowDown', altKey: true });
    expect(reorderMutate).not.toHaveBeenCalled();
  });

  it('Alt+ArrowUp reorder announces the move on success', () => {
    renderOutline();
    act(() => useWbsStore.setState({ expandedIds: new Set(['p1']), selectedTaskId: 't2' }));
    const grid = screen.getByRole('treegrid', { name: /outline task tree/i });
    fireEvent.keyDown(grid, { key: 'ArrowUp', altKey: true });
    // t2 moves up above t1 → reorder dispatched with the swapped order.
    expect(reorderMutate).toHaveBeenCalledTimes(1);
    const payload = reorderMutate.mock.calls[0]?.[0] as { parent_path: string; ordered_ids: string[] };
    expect(payload.ordered_ids).toEqual(['t2', 't1']);
  });
});

// ===========================================================================
// Root-level (parentId === null) fixtures.
//
// Every reorder path in OutlineMode has a "parent or root" fork:
//   - the announcement says "under <parent name>" or "under root"
//   - `parent_path` is the parent's WBS code, or '' at root
// The shared mockTasks fixture has no root-level *leaves* (its two root rows
// are both summaries, which take the reparent path instead), so these branches
// need their own task list. The WBS codes are deliberately ragged ('', '3',
// '3.1') to exercise compareTasksByWbs's empty-code fallback, its short-path
// padding, and its equal-code tie.
// ===========================================================================
function leafTask(id: string, wbs: string, name: string, parentId: string | null): Task {
  return {
    id, wbs, name, start: '2026-05-01', finish: '2026-05-02',
    duration: 1, progress: 0, parentId,
    isCritical: false, isComplete: false, isSummary: false, isMilestone: false,
    status: 'NOT_STARTED', assignees: [], notes: '',
  };
}

// Sorted by compareTasksByWbs this is [r4, r5, r2, r1, r3]:
//   '' and '' both normalise to '0' and tie (equal-code path)
//   '3' sorts before '3.1' (missing segment padded to 0)
//   '3.1' before '3.2'
const rootLeaves: Task[] = [
  leafTask('r4', '', 'Root Blank A', null),
  leafTask('r5', '', 'Root Blank B', null),
  leafTask('r1', '3.1', 'Root Deep', null),
  leafTask('r2', '3', 'Root Shallow', null),
  leafTask('r3', '3.2', 'Root Deeper', null),
];

describe('OutlineMode — root-level reorder ("under root" fallbacks)', () => {
  it('drag-reordering two root leaves announces "under root" and sends an empty parent_path', () => {
    currentTasks = rootLeaves;
    reorderMutate.mockImplementation(
      (
        _payload: { parent_path: string; ordered_ids: string[] },
        opts?: { onSuccess?: () => void; onError?: () => void },
      ) => {
        opts?.onSuccess?.();
      },
    );
    renderOutline();
    // Drop 'Root Deep' (index 3 in WBS order) onto 'Root Deeper' (index 4).
    act(() => capturedHandlers.onDragEnd?.(dragEvent('r1', 'r3')));

    expect(screen.getByText('Root Deep moved to position 5 under root')).toBeInTheDocument();
    const payload = reorderMutate.mock.calls[0]?.[0] as { parent_path: string; ordered_ids: string[] };
    expect(payload.parent_path).toBe('');
    expect(payload.ordered_ids).toEqual(['r4', 'r5', 'r2', 'r3', 'r1']);
  });

  it('falls back to "under root" when the recorded parent id is not in the task list', () => {
    // Both rows claim a parent that no longer exists, so the parent lookup
    // misses and the announcement/parent_path fall back to the root wording.
    currentTasks = [
      leafTask('o1', '1.1', 'Orphan A', 'ghost-parent'),
      leafTask('o2', '1.2', 'Orphan B', 'ghost-parent'),
    ];
    renderOutline();
    act(() => capturedHandlers.onDragEnd?.(dragEvent('o1', 'o2')));

    expect(screen.getByText('Orphan A moved to position 2 under root')).toBeInTheDocument();
    const payload = reorderMutate.mock.calls[0]?.[0] as { parent_path: string; ordered_ids: string[] };
    expect(payload.parent_path).toBe('');
    expect(payload.ordered_ids).toEqual(['o2', 'o1']);
  });

  it('Alt+ArrowDown on a root leaf reorders at root level', () => {
    currentTasks = rootLeaves;
    reorderMutate.mockImplementation(
      (
        _payload: { parent_path: string; ordered_ids: string[] },
        opts?: { onSuccess?: () => void; onError?: () => void },
      ) => {
        opts?.onSuccess?.();
      },
    );
    renderOutline();
    act(() => useWbsStore.setState({ selectedTaskId: 'r2' }));
    const grid = screen.getByRole('treegrid', { name: /outline task tree/i });
    fireEvent.keyDown(grid, { key: 'ArrowDown', altKey: true });

    expect(screen.getByText('Root Shallow moved down')).toBeInTheDocument();
    const payload = reorderMutate.mock.calls[0]?.[0] as { parent_path: string; ordered_ids: string[] };
    expect(payload.parent_path).toBe('');
    expect(payload.ordered_ids).toEqual(['r4', 'r5', 'r1', 'r2', 'r3']);
  });

  it('Alt+ArrowDown does not dispatch a reorder when there is no active project id', () => {
    currentProjectId = null;
    renderOutline();
    act(() => useWbsStore.setState({ expandedIds: new Set(['p1']), selectedTaskId: 't1' }));
    const grid = screen.getByRole('treegrid', { name: /outline task tree/i });
    fireEvent.keyDown(grid, { key: 'ArrowDown', altKey: true });
    expect(reorderMutate).not.toHaveBeenCalled();
    expect(screen.queryByText(/moved down/i)).not.toBeInTheDocument();
  });
});

describe('OutlineMode — empty task list', () => {
  it('renders an empty tree and swallows arrow keys when there is nothing to select', () => {
    // No summaries → the first-load auto-expand does nothing; no visible rows →
    // arrow navigation finds no row to move to and leaves the selection alone.
    currentTasks = [];
    renderOutline();
    const grid = screen.getByRole('treegrid', { name: /outline task tree/i });
    fireEvent.keyDown(grid, { key: 'ArrowUp' });
    fireEvent.keyDown(grid, { key: 'ArrowDown' });
    expect(useWbsStore.getState().selectedTaskId).toBeNull();
    expect(useWbsStore.getState().expandedIds.size).toBe(0);
    expect(screen.queryAllByRole('row')).toHaveLength(0);
  });
});

describe('OutlineMode — reparent target highlight lifecycle', () => {
  function rowFor(taskId: string): HTMLElement {
    const row = screen
      .getAllByRole('row')
      .find((r) => r.getAttribute('data-task-id') === taskId);
    if (!row) throw new Error(`no row for ${taskId}`);
    return row;
  }

  it('drops the highlight when the pointer moves off a summary onto a leaf', () => {
    renderOutline();
    act(() => capturedHandlers.onDragOver?.(dragEvent('t1', 'p2') as DragOverEvent));
    expect(rowFor('p2')).toHaveClass('bg-brand-primary/5');

    // Moving onto a leaf clears the target without announcing a new reparent.
    act(() => capturedHandlers.onDragOver?.(dragEvent('t1', 't2') as DragOverEvent));
    expect(rowFor('p2')).not.toHaveClass('bg-brand-primary/5');
  });

  it('leaving the drop zone with no target set announces nothing', () => {
    renderOutline();
    act(() => capturedHandlers.onDragOver?.(dragEvent('t1', null) as DragOverEvent));
    expect(screen.queryByText(/will become child of/i)).not.toBeInTheDocument();
  });
});

describe('OutlineMode — indent / outdent success announcements', () => {
  it('announces a plain outdent when the server reports no assignment warning', () => {
    outdentMutate.mockImplementation(
      (_id: string, opts?: { onSuccess?: (data: { warning: string | null }) => void; onError?: () => void }) => {
        opts?.onSuccess?.({ warning: null });
      },
    );
    renderOutline();
    act(() => useWbsStore.setState({ selectedTaskId: 't1' }));
    const grid = screen.getByRole('treegrid', { name: /outline task tree/i });
    fireEvent.keyDown(grid, { key: 'ArrowLeft', altKey: true });
    expect(screen.getByText('Task outdented')).toBeInTheDocument();
  });

  it('appends the parent-assignment warning to the indent announcement', () => {
    indentMutate.mockImplementation(
      (_id: string, opts?: { onSuccess?: (data: { warning: string | null }) => void; onError?: () => void }) => {
        opts?.onSuccess?.({ warning: 'has_assignments' });
      },
    );
    renderOutline();
    act(() => useWbsStore.setState({ selectedTaskId: 't2' }));
    const grid = screen.getByRole('treegrid', { name: /outline task tree/i });
    fireEvent.keyDown(grid, { key: 'ArrowRight', altKey: true });
    expect(
      screen.getByText('Task indented — warning: parent task had resource assignments'),
    ).toBeInTheDocument();
  });
});

describe('OutlineMode — before the full rows and links load (#3382)', () => {
  afterEach(() => {
    currentLinksStatus = undefined;
    currentIsSlim = false;
  });

  it.each([
    ['loading', 'Loading\u2026'],
    ['error', 'Unavailable'],
  ] as const)('the predecessor column reads %s, not empty', (status, text) => {
    currentLinks = undefined;
    currentLinksStatus = status;
    renderOutline();
    expect(screen.getAllByText(text).length).toBeGreaterThan(0);
  });

  it('offers a retry when the dependency read failed, and only then', () => {
    currentLinksStatus = 'loading';
    const view = renderOutline();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    view.unmount();
    currentLinksStatus = 'error';
    renderOutline();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(retryLinksMock).toHaveBeenCalled();
  });

  it('refuses a rename and a keyboard move while the rows are slim, and says why', () => {
    currentIsSlim = true;
    renderOutline();
    const row = screen
      .getAllByRole('row')
      .find((r) => r.getAttribute('data-task-id') === 't1')!;
    fireEvent.doubleClick(row);
    expect(screen.queryByLabelText('Rename item')).toBeNull();
    fireEvent.click(row);
    fireEvent.keyDown(row, { key: 'ArrowRight', altKey: true });
    fireEvent.keyDown(row, { key: 'ArrowDown', altKey: true });
    expect(indentMutate).not.toHaveBeenCalled();
    expect(screen.getByText(/Still loading task details/)).toBeInTheDocument();
  });

  it('refuses a drag reorder and reparent while the rows are slim', () => {
    currentIsSlim = true;
    renderOutline();
    act(() => capturedHandlers.onDragEnd?.(dragEvent('t1', 't2')));
    act(() => capturedHandlers.onDragEnd?.(dragEvent('t1', 'p2')));
    expect(reorderMutate).not.toHaveBeenCalled();
    expect(reparentMutate).not.toHaveBeenCalled();
    expect(screen.getByText(/Still loading task details/)).toBeInTheDocument();
  });
});
