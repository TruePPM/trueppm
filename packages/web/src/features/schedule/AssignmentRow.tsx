import { KindTile } from '@/features/resources/KindTile';
import { useState, type KeyboardEvent } from 'react';
import type { TaskAssignment } from '@/types';
import { useReportComposerDirty } from './ComposerDirtyContext';

export interface AssignmentRowProps {
  assignment: TaskAssignment;
  onUnitsChange: (decimal: number) => void;
  /** The entered allocation while it is held for a capacity check, not saved yet. */
  heldUnits?: number;
  onRemove: () => void;
  /** Open or close the picker that hands this assignment to someone else (#5513). */
  onReplace?: () => void;
  isReplaceOpen?: boolean;
  /** Freeze Replace alone: a held allocation on this row stays editable. */
  isReplaceDisabled?: boolean;
  /** The user is typing an allocation: anything that would overwrite it steps aside. */
  onDraftChange?: () => void;
  isUpdating: boolean;
  isRemoving: boolean;
  /** ADR-0133/1142: non-editors see the assignment read-only — the allocation
   *  as static text and no remove control — instead of inputs that 403 on blur. */
  readOnly?: boolean;
}

export function AssignmentRow({
  assignment,
  onUnitsChange,
  heldUnits,
  onRemove,
  onReplace,
  isReplaceOpen = false,
  isReplaceDisabled = false,
  onDraftChange,
  isUpdating,
  isRemoving,
  readOnly = false,
}: AssignmentRowProps) {
  // Draft state: integer percent shown in the input
  const [draft, setDraft] = useState<string>(String(Math.round(assignment.units * 100)));

  // Sync draft when the server value changes (e.g. after optimistic rollback)
  const serverPct = Math.round(assignment.units * 100);
  // Unsaved from the first keystroke, not from blur: clicking the drawer's close button
  // blurs and clicks in one gesture, and a report made on blur arrives after the click
  // has already been handled. `edited` keeps a remote change to an untouched row clean.
  const [edited, setEdited] = useState(false);
  useReportComposerDirty(edited && draft !== String(serverPct));

  function commitDraft() {
    const parsed = Number.parseInt(draft, 10);
    if (Number.isNaN(parsed) || parsed < 1 || parsed > 200) {
      // Revert to current server value
      setDraft(String(serverPct));
      if (heldUnits !== undefined) onUnitsChange(assignment.units);
      return;
    }
    const decimal = parsed / 100;
    if (decimal !== (heldUnits ?? assignment.units)) {
      onUnitsChange(decimal);
    }
  }

  function handleKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'Enter') {
      commitDraft();
      (e.target as HTMLInputElement).blur();
    }
  }

  const isDisabled = isUpdating || isRemoving;
  const replaceInert = isDisabled || isReplaceDisabled;

  return (
    <div className="flex items-center gap-2 py-1.5 border-b border-neutral-border/40 last:border-b-0">
      <KindTile kind={assignment.resourceKind} size={22} />
      {/* Resource name */}
      <span
        className="flex-1 min-w-0 text-sm text-neutral-text-primary truncate"
        title={assignment.resourceName}
      >
        {assignment.resourceName}
      </span>

      {readOnly ? (
        /* Read-only: static allocation, no input or remove control. */
        <span
          role="img"
          className="text-xs tabular-nums text-neutral-text-secondary shrink-0"
          aria-label={`Allocation ${serverPct} percent for ${assignment.resourceName}`}
        >
          {serverPct}%
        </span>
      ) : (
        <>
          {onReplace && (
            <button
              type="button"
              data-assignment-replace={assignment.id}
              // aria-disabled: focus lands here after a pick, while the change is checked.
              aria-disabled={replaceInert || undefined}
              aria-expanded={isReplaceOpen}
              aria-label={`Replace ${assignment.resourceName}`}
              onClick={() => {
                if (!replaceInert) onReplace();
              }}
              // not a placeholder (rule 122 scope): inert while a request is pending or a
              // change is held for its check
              className="h-7 max-md:h-11 shrink-0 px-2 rounded-control text-xs border border-neutral-border
                text-neutral-text-secondary hover:text-neutral-text-primary hover:border-brand-primary
                aria-disabled:opacity-40 aria-disabled:cursor-not-allowed
                focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1"
            >
              Replace
            </button>
          )}

          {/* Units input — integer percent */}
          <input
            type="number"
            data-assignment-units={assignment.id}
            min={1}
            max={200}
            value={draft}
            disabled={isDisabled}
            aria-label={`Allocation percent for ${assignment.resourceName}`}
            onChange={(e) => {
              setDraft(e.target.value);
              setEdited(true);
              onDraftChange?.();
            }}
            onBlur={commitDraft}
            onKeyDown={handleKeyDown}
            // not a placeholder (rule 122 scope): disabled while the request is pending
            className="w-14 text-xs text-center border border-neutral-border rounded-control px-1.5 py-1
              bg-neutral-surface text-neutral-text-primary
              disabled:opacity-40 disabled:cursor-not-allowed
              focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1"
          />

          {/* Percent label */}
          <span className="text-xs text-neutral-text-disabled shrink-0" aria-hidden="true">
            %
          </span>

          {/* Remove button */}
          <button
            type="button"
            onClick={onRemove}
            disabled={isDisabled}
            aria-label={`Remove ${assignment.resourceName} from task`}
            // not a placeholder (rule 122 scope): disabled while the request is pending
            className="w-6 h-6 flex items-center justify-center rounded-control text-neutral-text-disabled
              hover:text-semantic-critical
              disabled:opacity-40 disabled:cursor-not-allowed
              focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1
              p-3 -mx-1 md:mx-0 md:p-0"
          >
            ×
          </button>
        </>
      )}
    </div>
  );
}
