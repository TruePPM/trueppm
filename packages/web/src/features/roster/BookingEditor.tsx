import { useId, type RefObject } from 'react';
import type { AllocationVerdict } from '@/api/types';
import { Button } from '@/components/Button';
import { FOCUS_RING, PAGE_BUTTON } from '@/components/page2/classes';
import { AllocationVerdictPanel } from '@/features/allocation/AllocationVerdictPanel';
import { allocationRefusalVerdict, type AllocationCheckState } from '@/hooks/useAllocation';
import { extractValidationMessage, isClientRejection } from '@/lib/apiError';
import { fmtUtcMedium } from '@/lib/formatUtcDate';

/** An unsaved booking: what the stepper and the two dates currently say. */
export interface BookingDraft {
  share: number;
  start: string;
  end: string;
}

/** Why a draft's dates cannot be checked yet, or null when they can. */
export function draftDateError(draft: BookingDraft): string | null {
  if (!draft.start || !draft.end) return 'Enter both dates.';
  if (draft.end < draft.start) return 'The end date must be on or after the start date.';
  return null;
}

interface BookingEditorProps {
  personName: string;
  draft: BookingDraft;
  /** False when the draft equals the saved booking. */
  changed: boolean;
  check: AllocationCheckState;
  saving: boolean;
  saveError: Error | null;
  saveRef: RefObject<HTMLButtonElement | null>;
  onChange: (patch: Partial<BookingDraft>) => void;
  onSave: (overageReason?: string) => void;
  onCancel: () => void;
}

/** One sentence on a booking that breaks nothing. */
function fitsText(verdict: AllocationVerdict, removing: boolean): string {
  const stillOver = verdict.weeks.find((w) => w.over);
  if (removing) return 'This removes the booking.';
  if (stillOver) {
    return `This adds nothing over the ceiling, but the person is already over it in the week of ${fmtUtcMedium(stillOver.week_start)}.`;
  }
  if (verdict.peak_pct === null) {
    return `Fits under a ceiling of ${verdict.ceiling_pct}%. The peak is withheld because it includes work on projects whose load you can't read.`;
  }
  return `Fits. Peak ${verdict.peak_pct}% against a ceiling of ${verdict.ceiling_pct}%.`;
}

/**
 * The unsaved half of a roster row: the booking's dates, the server's verdict on it, and
 * Save. Nothing is written until Save, Save waits for the verdict, and a booking that
 * breaks the ceiling can only be saved through the panel, with a reason.
 */
export function BookingEditor({
  personName,
  draft,
  changed,
  check,
  saving,
  saveError,
  saveRef,
  onChange,
  onSave,
  onCancel,
}: BookingEditorProps) {
  const id = useId();
  const dateError = draftDateError(draft);
  const { verdict } = check;
  const breaks = verdict !== undefined && !verdict.fits;
  const removing = draft.share === 0;
  const canSave = changed && !dateError && !saving && verdict !== undefined && verdict.fits;

  let status = '';
  if (saving) status = 'Saving…';
  else if (!changed) status = 'No change to save.';
  else if (dateError || check.error || breaks) status = '';
  else if (check.isChecking) status = 'Checking…';
  else if (verdict) status = fitsText(verdict, removing);

  const inputClass = `h-11 rounded-md border border-p1-hairline-strong bg-p1-surface-1 px-3 text-sm text-p1-text-1 max-md:text-base ${FOCUS_RING}`;

  return (
    <div
      role="group"
      aria-label={`Booking for ${personName}, not saved yet`}
      className="flex flex-col gap-3 rounded-md border border-p1-hairline bg-p1-surface-2 p-3"
    >
      <div className="flex flex-wrap items-end gap-3">
        {(['start', 'end'] as const).map((field) => (
          <div key={field} className="flex flex-col gap-1">
            <label htmlFor={`${id}-${field}`} className="text-xs text-p1-text-2">
              {field === 'start' ? 'First day' : 'Last day'}
            </label>
            <input
              id={`${id}-${field}`}
              type="date"
              value={draft[field]}
              disabled={saving}
              aria-invalid={dateError ? true : undefined}
              aria-describedby={dateError ? `${id}-date-error` : undefined}
              onChange={(e) => onChange({ [field]: e.target.value })}
              className={inputClass}
            />
          </div>
        ))}
      </div>
      {dateError && (
        <p id={`${id}-date-error`} role="alert" className="text-sm text-semantic-critical">
          {dateError}
        </p>
      )}

      {/* Always mounted so its changes are announced; the panel below takes over on a break. */}
      <p role="status" className={breaks ? 'sr-only' : 'min-h-5 text-sm text-p1-text-1'}>
        {status}
      </p>

      {check.error && !dateError && (
        <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-semantic-critical">
          <span>
            {extractValidationMessage(
              check.error,
              "Couldn't check this booking. Nothing was saved, and your change is still here.",
            )}
          </span>
          {/* A refusal would be refused again; only a failure is worth repeating. */}
          {!isClientRejection(check.error) && (
            <Button variant="secondary" className={PAGE_BUTTON} onClick={check.retry}>
              Check again
            </Button>
          )}
        </div>
      )}
      {/* A ceiling refusal is not repeated here: its verdict is the panel below. */}
      {saveError && !allocationRefusalVerdict(saveError) && (
        <p role="alert" className="text-sm text-semantic-critical">
          {extractValidationMessage(
            saveError,
            "Couldn't confirm the save. Your change is still here; try again.",
          )}
        </p>
      )}

      {breaks && changed && (
        <AllocationVerdictPanel
          verdict={verdict}
          personName={personName}
          change="booking"
          busy={saving}
          onShorten={(start, end) => onChange({ start, end })}
          onMove={(start, end) => onChange({ start, end })}
          onAccept={onSave}
        />
      )}

      <div className="flex flex-wrap items-center gap-2">
        {/* aria-disabled, not disabled: taking new dates moves focus here while the new
            check runs, and a disabled button cannot hold it. */}
        <Button
          ref={saveRef}
          className={`${PAGE_BUTTON} aria-disabled:cursor-default aria-disabled:opacity-50`}
          aria-disabled={!canSave || undefined}
          onClick={() => canSave && onSave()}
        >
          {removing ? 'Remove booking' : 'Save booking'}
        </Button>
        <Button variant="secondary" className={PAGE_BUTTON} disabled={saving} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}
