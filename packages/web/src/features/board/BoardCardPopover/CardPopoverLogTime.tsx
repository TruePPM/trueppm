import { whenOnline } from '@/lib/offlineUndo';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { toast } from '@/components/Toast';
import { useReportComposerDirty } from '@/features/schedule/ComposerDirtyContext';
import { isOutboxPlaceholderId } from '@/lib/pwa/outbox';
import { parseHoursToMinutes } from '@/lib/parseHours';
import { addDaysIso } from '@/features/timesheet/weekModel';
import { useCreateTimeEntry } from '@/hooks/useCreateTimeEntry';
import { todayIso, useDeleteTimeEntry } from '@/hooks/useTimeEntry';

/**
 * Mirrors the server default backdate window (`TIMETRACKING_BACKDATE_DAYS`, 60) — the
 * same literal the My Work form keeps; the server stays authoritative if an operator
 * changes the setting.
 */
const BACKDATE_DAYS = 60;

export interface CardPopoverLogTimeProps {
  taskId: string;
  taskName: string;
  taskShortId: string;
  projectId: string;
  projectName: string;
  /** Called after a successful log — the popover closes and the toast announces. */
  onLogged: () => void;
  /** Cancel / Escape: collapse the form and hand focus back to the "Log time" button. */
  onCancel: () => void;
}

/** `90` → `1.5`, `60` → `1`, `20` → `0.33`: decimal hours without trailing zeros. */
function formatHours(minutes: number): string {
  return String(Number((minutes / 60).toFixed(2)));
}

/**
 * Inline "Log time" form inside the card popover (#609). Posts through the same
 * `useCreateTimeEntry` mutation the My Work popover uses (offline outbox, optimistic
 * week cache, idempotency key), so there is exactly one write path for time entries.
 * Hours accept `1.5` or `1:30`. The confirmation goes through the toast host, which is
 * an `aria-live="polite"` region that outlives this component — the popover closes on
 * success, so a live region local to it would be torn out before it announced.
 */
export function CardPopoverLogTime({
  taskId,
  taskName,
  taskShortId,
  projectId,
  projectName,
  onLogged,
  onCancel,
}: CardPopoverLogTimeProps) {
  const create = useCreateTimeEntry({ toasts: false });
  const del = useDeleteTimeEntry();
  const hoursRef = useRef<HTMLInputElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const [hours, setHours] = useState('');
  const [entryDate, setEntryDate] = useState(() => todayIso());
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    hoursRef.current?.focus();
  }, []);

  // Typed text holds up a close or task swap in the task drawer, and "Back to
  // schedule" in the focus view (#2153). A no-op in the board popover, which has
  // no provider.
  useReportComposerDirty(hours.trim() !== '' || note.trim() !== '');

  const today = todayIso();
  const minDate = addDaysIso(today, -BACKDATE_DAYS);
  const minutes = parseHoursToMinutes(hours);
  const hoursInvalid = hours.trim() !== '' && (minutes === null || minutes === 0);
  const dateInvalid = entryDate === '' || entryDate < minDate || entryDate > today;
  const canSubmit = minutes !== null && minutes > 0 && !dateInvalid && !create.isPending;

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!canSubmit || minutes === null) return;
    setError(null);
    // mutateAsync, not per-call mutate callbacks: TanStack drops those when this component
    // unmounts mid-request (outside click / Escape closes the popover), and the entry is
    // still logged — so the announcement must not depend on this component being alive.
    const hoursLabel = formatHours(minutes);
    create
      .mutateAsync({
        taskId,
        taskShortId,
        taskName,
        projectId,
        projectName,
        minutes,
        entryDate,
        note: note.trim(),
      })
      .then(
        (created) => {
          // Undo mirrors My Work's popover (same hook). `del` outlives this component: the
          // mutation runs at cache level, so it still fires after the popover has closed.
          const offer = (onClick: () => void) =>
            toast.action(
              isOutboxPlaceholderId(created.id)
                ? `${hoursLabel}h queued on ${taskName} — will sync when you're back online`
                : `${hoursLabel}h logged on ${taskName}`,
              {
                label: 'Undo',
                ariaLabel: `Undo logging ${hoursLabel}h on ${taskName}`,
                onClick,
              },
              { variant: 'success' },
            );
          offer(
            whenOnline(
              () => del.mutate({ entryId: created.id, entryDate }),
              offer,
              isOutboxPlaceholderId(created.id),
            ),
          );
          if (mountedRef.current) onLogged();
        },
        // Keep the form open with what the user typed so they can retry or adjust.
        () => {
          if (mountedRef.current) setError("Couldn't log time — try again.");
        },
      );
  }

  // A native listener, not a JSX handler: the form is not an interactive element, and
  // native stopPropagation is what keeps the shell's document-level Escape from also
  // closing the popover. Escape collapses the form first; a second Escape closes the popover.
  useEffect(() => {
    const form = formRef.current;
    if (!form) return undefined;
    function onKeyDown(e: globalThis.KeyboardEvent) {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onCancel();
      }
    }
    form.addEventListener('keydown', onKeyDown);
    return () => form.removeEventListener('keydown', onKeyDown);
  }, [onCancel]);

  const fieldClass =
    'h-9 min-h-11 md:min-h-0 rounded-control border bg-neutral-surface px-2 text-[13px] text-neutral-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1';

  return (
    <form
      ref={formRef}
      onSubmit={handleSubmit}
      aria-label={`Log time on ${taskName}`}
      className="flex flex-col gap-2 px-4 py-2.5 border-t border-neutral-border bg-neutral-surface-raised"
    >
      <div className="flex gap-2">
        <label className="flex flex-1 flex-col gap-1 text-xs text-neutral-text-secondary">
          Hours
          <input
            ref={hoursRef}
            type="text"
            inputMode="decimal"
            value={hours}
            onChange={(e) => setHours(e.target.value)}
            placeholder="1.5 or 1:30"
            aria-invalid={hoursInvalid}
            aria-describedby={hoursInvalid ? 'card-log-hours-error' : undefined}
            className={`${fieldClass} ${hoursInvalid ? 'border-semantic-critical' : 'border-neutral-border'}`}
          />
        </label>
        <label className="flex flex-1 flex-col gap-1 text-xs text-neutral-text-secondary">
          Date
          <input
            type="date"
            value={entryDate}
            min={minDate}
            max={today}
            onChange={(e) => setEntryDate(e.target.value)}
            aria-invalid={dateInvalid}
            aria-describedby={dateInvalid ? 'card-log-date-error' : undefined}
            className={`${fieldClass} ${dateInvalid ? 'border-semantic-critical' : 'border-neutral-border'}`}
          />
        </label>
      </div>
      {hoursInvalid && (
        <span id="card-log-hours-error" className="text-xs text-semantic-critical">
          Enter hours like 1.5 or 1:30.
        </span>
      )}
      {dateInvalid && (
        <span id="card-log-date-error" className="text-xs text-semantic-critical">
          Pick a date within the last {BACKDATE_DAYS} days, no later than today.
        </span>
      )}
      <label className="flex flex-col gap-1 text-xs text-neutral-text-secondary">
        Note (optional)
        <input
          type="text"
          value={note}
          maxLength={500}
          onChange={(e) => setNote(e.target.value)}
          className={`${fieldClass} border-neutral-border`}
        />
      </label>
      {error && (
        <p role="alert" className="text-xs text-semantic-critical">
          {error}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <button
          type="button"
          onClick={onCancel}
          className="h-8 min-h-11 md:min-h-0 px-3 rounded-control text-[13px] text-neutral-text-secondary hover:text-neutral-text-primary focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1 focus-visible:outline-none"
        >
          Cancel
        </button>
        <button
          type="submit"
          disabled={!canSubmit}
          // not a placeholder (rule 122 scope): disabled while the request is pending, or until the required input is provided
          className="h-8 min-h-11 md:min-h-0 px-3.5 rounded-control bg-brand-primary text-neutral-text-inverse text-[13px] font-medium hover:bg-brand-primary-dark focus-visible:ring-2 focus-visible:ring-white focus-visible:ring-offset-1 focus-visible:ring-offset-brand-primary focus-visible:outline-none disabled:opacity-40"
        >
          {create.isPending ? 'Logging…' : 'Log time'}
        </button>
      </div>
    </form>
  );
}
