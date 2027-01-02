import { useEffect, useRef } from 'react';
import { LogTimeForm, type LogTimeCloseReason } from './LogTimeForm';
import type { LogTimeTask } from './timeEditStore';

/**
 * The log time form inside a surface that is already a popover or a panel: the board
 * card's popover and the task drawer (ADR-1810 §1). A second floating surface over either
 * would dismiss it on the first click, and on a phone would stack two sheets.
 *
 * Escape collapses the form only. The listener is native so it stops before the
 * document-level handlers that would also close the surface around it.
 */
export function InlineLogTimeForm({
  task,
  onClose,
  onCancel,
}: {
  task: LogTimeTask;
  onClose: (reason: LogTimeCloseReason) => void;
  /** Escape: collapse the form and hand focus back to the button that opened it. */
  onCancel: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = ref.current;
    if (!element) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      onCancel();
    };
    element.addEventListener('keydown', onKeyDown);
    return () => element.removeEventListener('keydown', onKeyDown);
  }, [onCancel]);
  return (
    <div ref={ref} role="group" aria-label={`Log time on ${task.name}`} className="font-display">
      <LogTimeForm task={task} onClose={onClose} />
    </div>
  );
}
