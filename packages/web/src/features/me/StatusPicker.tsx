/**
 * Status picker — popover anchored to a status chip in /me/work (issue #499).
 *
 * Renders 4 selectable status options. On mobile (<md) the popover floats
 * over the row; on desktop it anchors below-left of the trigger chip. Both
 * dismiss on Escape or pointer-down outside.
 *
 * Optimistic updates and request lifecycle are owned by the parent — this
 * component is purely presentational, invoking ``onSelect(next)`` and
 * ``onClose()`` callbacks.
 */
import { useEffect, useRef } from 'react';
import type { TaskStatus } from '@/types';
import { RadioDotIcon } from '@/components/Icons';
import { useFocusTrap } from '@/hooks/useFocusTrap';

const OPTIONS: { value: TaskStatus; label: string }[] = [
  { value: 'NOT_STARTED', label: 'Not started' },
  { value: 'IN_PROGRESS', label: 'In progress' },
  { value: 'REVIEW', label: 'In review' },
  { value: 'COMPLETE', label: 'Complete' },
];

interface Props {
  taskName: string;
  current: TaskStatus;
  onSelect: (next: TaskStatus) => void;
  onClose: () => void;
}

export function StatusPicker({ taskName, current, onSelect, onClose }: Props) {
  const firstOptionRef = useRef<HTMLButtonElement | null>(null);
  // Move keyboard focus into the picker on open so arrow keys work
  // immediately (the trap seats the first option, which is also the first
  // focusable in DOM order) and trap Tab inside it. Esc closes.
  const containerRef = useFocusTrap<HTMLDivElement>(true, onClose);

  // Pointer-down outside closes — distinct from the trap's Tab/Escape
  // containment, which says nothing about pointer events.
  useEffect(() => {
    const handlePointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (containerRef.current && target && !containerRef.current.contains(target)) {
        onClose();
      }
    };
    document.addEventListener('pointerdown', handlePointerDown);
    return () => document.removeEventListener('pointerdown', handlePointerDown);
  }, [containerRef, onClose]);

  return (
    <div
      ref={containerRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby="status-picker-title"
      tabIndex={-1}
      className="absolute z-30 mt-1 w-56 rounded-card border border-neutral-border bg-neutral-surface
                 focus-within:ring-2 focus-within:ring-brand-primary focus:outline-none"
    >
      <div
        id="status-picker-title"
        className="px-3 py-2 text-xs font-semibold tracking-widest uppercase
                   text-neutral-text-secondary border-b border-neutral-border/50"
      >
        Move &ldquo;{taskName}&rdquo; to
      </div>
      <ul
        role="listbox" // dropdown-scroll-ok: fixed short status enum
        aria-label="Status options"
        className="py-1"
      >
        {OPTIONS.map((opt, idx) => {
          const selected = opt.value === current;
          return (
            <li key={opt.value} role="presentation">
              <button
                type="button"
                role="option"
                aria-selected={selected}
                ref={idx === 0 ? firstOptionRef : null}
                onClick={() => onSelect(opt.value)}
                disabled={selected}
                className="flex min-h-11 w-full items-center justify-between gap-2 px-3 py-2 text-sm text-left md:min-h-0
                  text-neutral-text-primary hover:bg-neutral-surface-raised
                  disabled:cursor-default disabled:text-neutral-text-secondary
                  focus:outline-none focus:bg-brand-primary/10
                  focus:ring-2 focus:ring-inset focus:ring-brand-primary"
              >
                <span>{opt.label}</span>
                {selected && (
                  <RadioDotIcon aria-hidden="true" className="h-2.5 w-2.5 text-brand-primary" />
                )}
              </button>
            </li>
          );
        })}
      </ul>
      <div className="border-t border-neutral-border/50 px-3 py-2 text-right">
        <button
          type="button"
          onClick={onClose}
          className="text-xs text-neutral-text-secondary hover:text-neutral-text-primary
            focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1
            rounded-control px-1 min-h-11 min-w-11 md:min-h-0 md:min-w-0"
        >
          Cancel
        </button>
      </div>
    </div>
  );
}
