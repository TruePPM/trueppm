/**
 * Inline allocation edit popover for the resource timeline (issue #85, ADR-0031).
 *
 * Opens anchored to the clicked span. Accepts a units % value (1–200),
 * issues PATCH /api/v1/task-resources/:id/ on Save, and optimistically re-renders
 * via query invalidation. Rolls back on error and shows a message.
 *
 * A changed value is checked against the person's load on every project before it can be
 * saved. Over the ceiling, the only way to save is with a reason.
 *
 * Keyboard: Enter = Save, Escape = Cancel. Focus is trapped while open.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import { AssignmentCheckNotice } from '@/features/allocation/AssignmentCheckNotice';
import { useAnchoredPopover } from '@/hooks/useAnchoredPopover';
import { allocationRefusalVerdict, useAssignmentChecks } from '@/hooks/useAllocation';
import { ceilingFields, useCeilingRefusal } from '@/hooks/useAssignmentMutations';
import { extractValidationMessage } from '@/lib/apiError';
import type { AllocationTask } from './resourceUtils';
import { taskSpanStart } from './resourceUtils';
import { getFocusable } from '@/hooks/useFocusTrap';
import { fmtUtcMedium } from '@/lib/formatUtcDate';

interface Props {
  assignmentId: string;
  task: AllocationTask;
  resourceId: string;
  resourceName: string;
  /** Called when the popover should close (cancel or after save) */
  onClose: () => void;
  /** Called after a successful save so parent can re-derive overallocation */
  onSaved: (assignmentId: string, newUnits: number) => void;
  projectId: string | undefined;
}

export function AllocationEditPopover({
  assignmentId,
  task,
  resourceId,
  resourceName,
  onClose,
  onSaved,
  projectId,
}: Props) {
  const inputRef = useRef<HTMLInputElement>(null);
  // Portaled: the timeline clips its rows, and the verdict is taller than a row's room.
  const {
    triggerRef,
    popoverRef: containerRef,
    popoverStyle,
    reposition,
  } = useAnchoredPopover<HTMLSpanElement, HTMLDivElement>({
    open: true,
    width: 288,
    estimatedHeight: 180,
  });
  const currentPct = Math.round(Number.parseFloat(task.units) * 100);
  const [value, setValue] = useState(String(currentPct));
  const queryClient = useQueryClient();

  // Autofocus on mount
  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  // Close on Escape
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') onClose();
    }
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  // Focus trap — keep Tab navigation inside the popover while it is open
  useEffect(() => {
    function trapFocus(e: KeyboardEvent) {
      if (e.key !== 'Tab' || !containerRef.current) return;
      const focusable = getFocusable(containerRef.current);
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (e.shiftKey) {
        if (document.activeElement === first) {
          e.preventDefault();
          last?.focus();
        }
      } else if (document.activeElement === last) {
        e.preventDefault();
        first?.focus();
      }
    }
    document.addEventListener('keydown', trapFocus);
    return () => document.removeEventListener('keydown', trapFocus);
  }, [containerRef]);

  const numericValue = Number.parseInt(value, 10);
  const isValid = !Number.isNaN(numericValue) && numericValue >= 1 && numericValue <= 200;
  const newUnits = isValid ? numericValue / 100 : null;

  const proposal =
    projectId && newUnits !== null && numericValue !== currentPct
      ? { project: projectId, task: task.id, resource: resourceId, units: newUnits }
      : null;
  const [check] = useAssignmentChecks(proposal ? [proposal] : []);
  const cleared = proposal === null || (check?.result && check.result.verdict?.fits !== false);
  const showRefusal = useCeilingRefusal();

  // The notice changes the popover's height, which can change the side it opens to.
  useLayoutEffect(() => reposition(), [check?.result, check?.error, reposition]);

  const mutation = useMutation({
    mutationFn: async ({ units, reason }: { units: number; reason?: string }) => {
      await apiClient.patch(`/task-resources/${assignmentId}/`, {
        units,
        ...ceilingFields(reason),
      });
    },
    onSuccess: (_data, { units }) => {
      onSaved(assignmentId, units);
      void queryClient.invalidateQueries({ queryKey: ['resource-allocation', projectId] });
      onClose();
    },
    onError: (error) => {
      if (proposal) showRefusal(error, proposal);
    },
  });

  function handleSave() {
    if (newUnits === null || !cleared || mutation.isPending) return;
    mutation.mutate({ units: newUnits });
  }

  // ADR-0752 / #2677: display the task's SPAN (scheduled_start..early_finish),
  // not early_start's remaining-work window.
  const spanStart = taskSpanStart(task);
  const dateRange =
    spanStart && task.early_finish ? `${fmtUtcMedium(spanStart)} – ${fmtUtcMedium(task.early_finish)}` : 'Unscheduled';

  const popover = popoverStyle && (
    <div
      ref={containerRef}
      role="dialog"
      aria-modal="false"
      aria-label={`Edit allocation for ${task.name}`}
      className="z-40 overflow-y-auto bg-neutral-surface border border-neutral-border rounded-card p-3"
      style={popoverStyle}
    >
      <div className="text-xs font-semibold text-neutral-text-primary mb-0.5 truncate">
        {task.name}
      </div>
      <div className="text-xs text-neutral-text-secondary mb-2">
        {resourceName} · {dateRange}
      </div>

      {/* A ceiling refusal is not repeated here: its verdict is the notice below. */}
      {mutation.error && !(proposal && allocationRefusalVerdict(mutation.error)) && (
        <div role="alert" className="text-xs text-semantic-critical mb-2">
          {extractValidationMessage(mutation.error, 'Save failed — please try again.')}
        </div>
      )}

      <div className="flex items-center gap-2 mb-3">
        <label
          htmlFor={`alloc-input-${assignmentId}`}
          className="text-xs text-neutral-text-secondary"
        >
          Allocation
        </label>
        <input
          ref={inputRef}
          id={`alloc-input-${assignmentId}`}
          type="number"
          min={1}
          max={200}
          step={5}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') handleSave();
          }}
          className={[
            'w-14 border rounded px-2 py-1 text-sm text-right tppm-mono',
            'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary',
            !isValid && value !== ''
              ? 'border-semantic-critical text-semantic-critical'
              : 'border-neutral-border',
          ].join(' ')}
        />
        <span className="text-xs text-neutral-text-secondary">%</span>
      </div>

      {!isValid && value !== '' && (
        <p className="text-xs text-semantic-critical mb-2">Enter a value between 1 and 200.</p>
      )}

      <div className="mb-2">
        <AssignmentCheckNotice
          check={check}
          personName={resourceName}
          busy={mutation.isPending}
          onAccept={(reason) => newUnits !== null && mutation.mutate({ units: newUnits, reason })}
        />
      </div>

      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={onClose}
          className="text-xs px-2 py-1 rounded border border-neutral-border text-neutral-text-secondary hover:text-neutral-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1"
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={handleSave}
          disabled={!isValid || !cleared || mutation.isPending}
          // not a placeholder (rule 122 scope): disabled while the request is pending, or until the value is valid and clears the capacity check
          className="text-xs px-3 py-1 rounded bg-brand-primary text-neutral-text-inverse font-medium disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white focus-visible:ring-offset-brand-primary focus-visible:ring-offset-1"
        >
          {mutation.isPending ? 'Saving…' : 'Save changes'}
        </button>
      </div>
    </div>
  );

  return (
    <>
      <span ref={triggerRef} aria-hidden="true" className="absolute inset-0 pointer-events-none" />
      {popover && createPortal(popover, document.body)}
    </>
  );
}
