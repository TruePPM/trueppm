/**
 * One `(task, date)` cell of the weekly timesheet grid (#1435, ADR-0224).
 *
 * Editable cells (0 or 1 backing entry) are a keyboard-fast input: type hours in any
 * shorthand, `Enter` (or blur) saves, `Esc` reverts. A cell backed by ≥2 entries is a
 * read-only sum (ADR-0224) — the grid never lets a single number silently overwrite
 * several entries; a subtle dot + tooltip points the contributor to My Work to edit them.
 *
 * A cell can be read-only for two distinct reasons, and the guidance must name the *right*
 * remedy for each (#2174): `multi-entry` (≥2 entries — a single number can't split them,
 * so editing moves to My Work) vs `submitted` (the week carries a submission marker — the
 * remedy is *Withdraw* in the week banner, not My Work). Reopening never re-opens a
 * multi-entry cell, so a multi-entry cell keeps its My-Work guidance even when the week is
 * also submitted.
 *
 * `submitted` is **not** an enforced lock, and nothing here should imply one: ADR-0224
 * ships "no approver, no lock, no return", and the API accepts a PATCH to an entry in a
 * submitted week. Read-only here is a deliberate week-level UI convention that keeps the
 * grid's week total consistent with what was submitted — the page says so in as many
 * words next to the Submitted chip. Approval and a real server-side lock are #100 at 0.5.
 */
import { useEffect, useId, useRef, useState } from 'react';
import { formatMinutesAsHm, parseHoursToMinutes } from '@/lib/parseHours';

interface TimesheetCellProps {
  minutes: number;
  editable: boolean;
  entryCount: number;
  isWeekend: boolean;
  isToday: boolean;
  /** A day that hasn't happened yet — not loggable (the server rejects a future entry_date,
   *  #1926). Rendered inert regardless of `editable`; future cells never hold entries. */
  isFuture?: boolean;
  /**
   * Why a `!editable` cell is read-only, so the guidance names the correct remedy (#2174).
   * `multi-entry`: ≥2 entries, edit on My Work. `submitted`: the week carries a submission
   * marker, withdraw it (banner) to edit here. Ignored when the cell is editable.
   *
   * Named `readOnlyReason`, not `lockReason`: neither reason is an enforced lock, and the
   * old name is what let "the week is locked" spread into the guidance copy.
   */
  readOnlyReason?: 'multi-entry' | 'submitted' | 'approved';
  /** Announces day + task for screen readers (a11y — the grid builds it). */
  ariaLabel: string;
  /**
   * Server validation reason for the last save on this cell, shown inline (#1945).
   * A 4xx never reaches the global sync badge; the contributor sees why *here* and
   * re-validates by editing the value again.
   */
  errorText?: string;
  /** Commit a new minute value for this cell (0 clears it). Only called for editable cells. */
  onSave: (minutes: number) => void;
}

const CELL_BASE =
  'relative h-9 max-md:h-11 w-full text-right tabular-nums text-sm outline-none transition-colors';

/** Weekend / today tint shared by every cell variant. */
function surfaceClass(isWeekend: boolean, isToday: boolean): string {
  return isWeekend ? 'bg-neutral-surface-sunken' : isToday ? 'bg-brand-primary/5' : '';
}

/**
 * A day that hasn't happened yet is not loggable — the server rejects a future
 * entry_date with 400 (#1926). Rendered inert and non-focusable (future cells never
 * hold entries) rather than an editable input that would POST a doomed request.
 */
function FutureCell({ ariaLabel, surface }: { ariaLabel: string; surface: string }) {
  return (
    <div
      role="gridcell"
      aria-readonly="true"
      aria-label={`${ariaLabel} — future date, not loggable`}
      title="You can't log time for a future date"
      className={`${CELL_BASE} flex items-center justify-end px-2 text-neutral-text-disabled ${surface}`}
    >
      ·
    </div>
  );
}

/**
 * The week carries a submission marker — the remedy is *Withdraw* (in the banner), NOT My
 * Work (#2174). The marker is not an enforced lock (ADR-0224); read-only here is a UI
 * convention, and the page states that next to the Submitted chip so the inert grid is
 * not read as the server refusing the edit. Empty submitted cells are rendered inert and
 * non-focusable (like future cells) so a submitted week doesn't add a tab stop per
 * blank day; a cell that carries time stays focusable so the reopen guidance is
 * reachable in a screen reader's focus mode where it actually matters.
 */
function SubmittedCell({
  minutes,
  ariaLabel,
  surface,
  approved = false,
}: {
  minutes: number;
  ariaLabel: string;
  surface: string;
  /** An approved week has no withdraw: the server refuses every write into it (ADR-1495 §3). */
  approved?: boolean;
}) {
  const hasValue = minutes > 0;
  return (
    <div
      role="gridcell"
      aria-readonly="true"
      tabIndex={hasValue ? 0 : undefined}
      aria-label={
        hasValue
          ? approved
            ? `${ariaLabel}, ${formatMinutesAsHm(minutes)} — week approved, read-only`
            : `${ariaLabel}, ${formatMinutesAsHm(minutes)} — week submitted, withdraw to edit (Withdraw, in the banner above)`
          : `${ariaLabel} — week ${approved ? 'approved' : 'submitted'}`
      }
      title={
        approved
          ? 'Week approved · read-only'
          : 'Week submitted · withdraw to edit (Withdraw, in the banner above)'
      }
      className={`${CELL_BASE} flex items-center justify-end px-2 ${
        hasValue
          ? 'text-neutral-text-primary focus:outline-none focus:ring-2 focus:ring-inset focus:ring-brand-primary'
          : 'text-neutral-text-disabled'
      } ${surface}`}
    >
      {hasValue ? formatMinutesAsHm(minutes) : '·'}
    </div>
  );
}

/**
 * Read-only summed cell (≥2 entries) — ADR-0224. Reopening the week would not unlock
 * this cell (a single number can't split N entries), so the remedy is always My Work.
 */
function MultiEntryCell({
  minutes,
  entryCount,
  ariaLabel,
  surface,
}: {
  minutes: number;
  entryCount: number;
  ariaLabel: string;
  surface: string;
}) {
  const entryNoun = entryCount === 1 ? 'entry' : 'entries';
  return (
    <div
      role="gridcell"
      aria-readonly="true"
      // Focusable so the "why can't I edit this" guidance in the aria-label is reachable
      // in a screen reader's focus mode (the grid navigates by Tab, not roving tabindex),
      // not only via the mouse-only title tooltip (web-rule).
      tabIndex={0}
      aria-label={`${ariaLabel}, ${formatMinutesAsHm(minutes)}, ${entryCount} ${entryNoun} — edit on My Work`}
      title={`${entryCount} ${entryNoun} · edit on My Work`}
      className={`${CELL_BASE} flex items-center justify-end gap-1 px-2 text-neutral-text-primary focus:outline-none focus:ring-2 focus:ring-inset focus:ring-brand-primary ${surface}`}
    >
      <span
        aria-hidden="true"
        className="inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-neutral-text-secondary"
      />
      {formatMinutesAsHm(minutes)}
    </div>
  );
}

/**
 * The editable cell (0 or 1 backing entry): type hours in any shorthand, `Enter`
 * (or blur) saves, `Esc` reverts. Owns the input draft state so the read-only
 * variants above stay pure presentational nodes.
 */
function EditableCell({
  minutes,
  ariaLabel,
  errorText,
  surface,
  onSave,
}: {
  minutes: number;
  ariaLabel: string;
  errorText?: string;
  surface: string;
  onSave: (minutes: number) => void;
}) {
  const committed = minutes > 0 ? formatMinutesAsHm(minutes) : '';
  const [draft, setDraft] = useState(committed);
  const [focused, setFocused] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const errorId = useId();
  const hasError = Boolean(errorText);
  // Enter / Esc blur the input to finish editing; this flag stops the blur handler from
  // committing a second time (Enter already committed; Esc must not save at all).
  const skipBlurCommit = useRef(false);

  // Keep the draft in sync with the committed value when the cell is not being edited
  // (e.g. an optimistic update or a refetch changed `minutes` under us).
  useEffect(() => {
    if (!focused) setDraft(committed);
  }, [committed, focused]);

  function commit() {
    const parsed = parseHoursToMinutes(draft);
    if (parsed === null) {
      // Unparseable — revert to the committed value, do not write.
      setDraft(committed);
      return;
    }
    if (parsed !== minutes) onSave(parsed);
  }

  return (
    <div role="gridcell" className={`${CELL_BASE} ${surface}`}>
      <input
        ref={inputRef}
        type="text"
        inputMode="decimal"
        aria-label={ariaLabel}
        aria-invalid={hasError || undefined}
        aria-describedby={hasError ? errorId : undefined}
        value={draft}
        placeholder="·"
        onChange={(e) => setDraft(e.target.value)}
        onFocus={(e) => {
          setFocused(true);
          e.target.select();
        }}
        onBlur={() => {
          if (skipBlurCommit.current) {
            skipBlurCommit.current = false;
          } else {
            commit();
          }
          setFocused(false);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            commit();
            skipBlurCommit.current = true; // Enter already saved — don't re-commit on blur.
            inputRef.current?.blur();
          } else if (e.key === 'Escape') {
            e.preventDefault();
            setDraft(committed);
            skipBlurCommit.current = true; // Esc discards — never save.
            inputRef.current?.blur();
          }
        }}
        className={`h-full w-full rounded-none border-0 bg-transparent px-2 text-right tabular-nums text-neutral-text-primary placeholder:text-neutral-text-secondary focus:bg-neutral-surface-raised focus:ring-2 focus:ring-inset focus:ring-brand-primary ${
          hasError ? 'bg-semantic-critical-bg ring-2 ring-inset ring-semantic-critical' : ''
        }`}
      />
      {hasError && (
        // Popover, not in-flow, so the reason reads at a legible width without
        // stretching the narrow day column or the row height. A 4xx validation
        // error is shown here — never through the global sync badge (#1945).
        // Opaque `bg-neutral-surface`, not the translucent `bg-semantic-critical-bg`
        // (web-rule 286): it overhangs the neighbouring day cells, whose digits
        // would otherwise read through the message.
        <span
          id={errorId}
          role="alert"
          className="absolute right-0 top-full z-20 mt-0.5 w-max max-w-[14rem] rounded-control border border-semantic-critical/40 bg-neutral-surface px-2 py-1 text-left text-xs font-normal leading-tight text-semantic-critical shadow-pop"
        >
          {errorText}
        </span>
      )}
    </div>
  );
}

export function TimesheetCell({
  minutes,
  editable,
  entryCount,
  isWeekend,
  isToday,
  isFuture = false,
  readOnlyReason = 'multi-entry',
  ariaLabel,
  errorText,
  onSave,
}: TimesheetCellProps) {
  const surface = surfaceClass(isWeekend, isToday);

  if (isFuture) return <FutureCell ariaLabel={ariaLabel} surface={surface} />;
  if (!editable && (readOnlyReason === 'submitted' || readOnlyReason === 'approved')) {
    return (
      <SubmittedCell
        minutes={minutes}
        ariaLabel={ariaLabel}
        surface={surface}
        approved={readOnlyReason === 'approved'}
      />
    );
  }
  if (!editable) {
    return (
      <MultiEntryCell
        minutes={minutes}
        entryCount={entryCount}
        ariaLabel={ariaLabel}
        surface={surface}
      />
    );
  }

  return (
    <EditableCell
      minutes={minutes}
      ariaLabel={ariaLabel}
      errorText={errorText}
      surface={surface}
      onSave={onSave}
    />
  );
}
