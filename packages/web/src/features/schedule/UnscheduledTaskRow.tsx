import {
  useCallback,
  useEffect,
  useRef,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import type { Task } from '@/types';

interface UnscheduledTaskRowProps {
  task: Task;
  /**
   * Starts dragging the row onto the timeline. Omitted for a row that cannot be dated
   * from here: a viewer's, or work a sprint already dates (#1790).
   */
  onDragStart?: (task: Task, x: number, y: number) => void;
  /** The checkbox, before the WBS number. */
  leading?: ReactNode;
  /** Said after the name, in the same line. */
  note?: string;
  /** The row's own columns and actions. */
  children?: ReactNode;
}

const DRAG_THRESHOLD_PX = 4;

/**
 * One task in the Unscheduled trays: WBS, name, and whatever the tray adds.
 *
 * Dragging starts after 4px of movement (rules 64/66), and never from a control in the
 * row: capturing the pointer there would swallow the control's click. Every tray also has
 * a button that does what the drag does, so the drag is a shortcut, not the only way.
 */
export function UnscheduledTaskRow({
  task,
  onDragStart,
  leading,
  note,
  children,
}: UnscheduledTaskRowProps) {
  const stopWatching = useRef<(() => void) | null>(null);
  useEffect(() => () => stopWatching.current?.(), []);

  const handlePointerDown = useCallback(
    (e: ReactPointerEvent) => {
      if (!onDragStart || e.button !== 0) return;
      if ((e.target as Element).closest('button, input, a, label, select')) return;
      const { clientX, clientY } = e;
      const onMove = (move: PointerEvent) => {
        if (Math.hypot(move.clientX - clientX, move.clientY - clientY) < DRAG_THRESHOLD_PX) return;
        stopWatching.current?.();
        onDragStart(task, move.clientX, move.clientY);
      };
      const stop = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', stop);
        stopWatching.current = null;
      };
      stopWatching.current?.();
      stopWatching.current = stop;
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', stop);
    },
    [task, onDragStart],
  );

  return (
    <div
      role="listitem"
      data-unscheduled-row={task.id}
      onPointerDown={handlePointerDown}
      className={`flex min-h-9 select-none items-center gap-3 border-b border-neutral-border/40 px-4 ${
        onDragStart ? 'cursor-grab touch-pan-y hover:bg-neutral-surface' : ''
      }`}
    >
      {leading}
      <span className="tppm-mono w-14 shrink-0 truncate text-xs text-neutral-text-secondary">
        {task.wbs || '—'}
      </span>
      <span className="flex min-w-0 flex-1 items-baseline gap-2">
        <span className="truncate text-sm text-neutral-text-primary" title={task.name}>
          {task.name}
        </span>
        {note && <span className="shrink-0 text-xs text-neutral-text-secondary">{note}</span>}
      </span>
      {children}
    </div>
  );
}
