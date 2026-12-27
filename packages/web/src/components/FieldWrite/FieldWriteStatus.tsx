import { useEffect, useRef, useState } from 'react';
import { RefusalAlert } from '@/components/dialog';
import { CheckIcon, XMarkIcon } from '@/components/Icons';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';
import { getActiveDateFormat } from '@/lib/formatUtcDate';
import {
  formatInstantTime,
  getActiveTimeZone,
  resolveUserDatePrefs,
} from '@/lib/formatUserDateTime';
import { fieldWriteKey, useFieldWriteStore, type FieldWrite } from '@/stores/fieldWriteStore';

/** A save that lands faster than this never shows "saving…". */
export const SLOW_SAVE_MS = 300;

/** Server acknowledgment time as the user's own clock would write it, e.g. "09:41". */
export function formatAckTime(at: number): string {
  return formatInstantTime(
    new Date(at).toISOString(),
    resolveUserDatePrefs(getActiveTimeZone(), getActiveDateFormat()),
  );
}

/** True once `active` has held for {@link SLOW_SAVE_MS}. */
export function useSlow(active: boolean): boolean {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!active) {
      setSlow(false);
      return undefined;
    }
    const id = setTimeout(() => setSlow(true), SLOW_SAVE_MS);
    return () => clearTimeout(id);
  }, [active]);
  return active && slow;
}

/** Classes for the input itself: a red ring on a refusal, a dotted line while saving. */
export function fieldWriteClass(write: FieldWrite | undefined): string {
  if (write?.status === 'failed') return 'ring-2 ring-semantic-critical';
  if (write?.status === 'pending')
    return 'underline decoration-dotted decoration-neutral-text-secondary underline-offset-4';
  return '';
}

/** Restore the last server value. The cache was rolled back when the write was refused. */
export function revertFieldWrite(write: FieldWrite): void {
  useFieldWriteStore.getState().clear(fieldWriteKey(write.taskId, write.field));
}

const ACTION_CLASS =
  'inline-flex min-h-11 items-center rounded-control px-1 text-xs font-semibold text-neutral-text-primary underline md:min-h-6 ' +
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1';

export interface FieldWriteActionsProps {
  write: FieldWrite;
  /** Where focus goes once the buttons are gone. */
  onDone?: () => void;
}

/** Retry and Revert for one refused write. Each button's name says which field it acts on. */
export function FieldWriteActions({ write, onDone }: FieldWriteActionsProps) {
  const subject = `${write.label} of ${write.taskName}`;
  return (
    <div className="flex items-center gap-3">
      <button
        type="button"
        className={ACTION_CLASS}
        aria-label={`Retry ${subject}`}
        onClick={() => {
          write.retry?.();
          onDone?.();
        }}
      >
        Retry
      </button>
      <button
        type="button"
        className={ACTION_CLASS}
        aria-label={`Revert ${subject}`}
        onClick={() => {
          revertFieldWrite(write);
          onDone?.();
        }}
      >
        Revert
      </button>
    </div>
  );
}

export interface FieldWriteStatusProps {
  write: FieldWrite | undefined;
  /**
   * Id of the input, which takes focus back when Retry or Revert removes itself. Without
   * one, focus stays here, so render this component unconditionally.
   */
  inputId?: string;
  /** For the input's `aria-describedby`. */
  id?: string;
  className?: string;
}

/**
 * What happened to a field's last write, shown under the field. Silent while the user is
 * typing and for saves that land at once; a refusal stays until it is retried or reverted.
 */
export function FieldWriteStatus({ write, inputId, id, className = '' }: FieldWriteStatusProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const online = useOnlineStatus();
  const pending = write?.status === 'pending';
  const slow = useSlow(pending && online);
  const failed = write?.status === 'failed';
  return (
    <div
      ref={rootRef}
      id={id}
      tabIndex={-1}
      className={`text-xs focus:outline-none ${className}`.trim()}
    >
      {slow && <span className="text-neutral-text-secondary">◌ saving…</span>}
      {pending && !online && (
        <span className="text-neutral-text-secondary">◌ waiting for a connection</span>
      )}
      {write?.status === 'saved' && (
        <span className="inline-flex items-center gap-1 text-semantic-on-track">
          <CheckIcon aria-hidden="true" className="h-3 w-3" /> saved
        </span>
      )}
      <div className={failed ? 'mt-1 flex items-start gap-1.5' : ''}>
        {failed && (
          <XMarkIcon
            aria-hidden="true"
            className="mt-0.5 h-3 w-3 shrink-0 text-semantic-critical"
          />
        )}
        <div className="min-w-0">
          {/* The cell that sent it already announced it. */}
          {failed && write.fromCell && (
            <p className="break-words text-semantic-critical">
              Not saved. {write.refusal?.message}
            </p>
          )}
          <RefusalAlert
            testId={write ? `field-write-error-${write.field}` : undefined}
            refusal={
              failed && !write.fromCell && write.refusal
                ? { ...write.refusal, message: `Not saved. ${write.refusal.message}` }
                : null
            }
          />
          {failed && (
            <FieldWriteActions
              write={write}
              onDone={() => {
                const input = inputId ? document.getElementById(inputId) : null;
                (input ?? rootRef.current)?.focus();
              }}
            />
          )}
        </div>
      </div>
    </div>
  );
}
