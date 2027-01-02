/**
 * One `(task, date)` cell of the weekly timesheet grid (#1435, ADR-0224, ADR-1810).
 *
 * An empty or one-entry cell is typed into with the shared `TimeField`: `Enter` or leaving
 * the cell saves, `Esc` reverts, and a bare number over 10 saves only once hours or minutes
 * are picked; left unanswered, the cell says "Not saved" and tells the page, which keeps the
 * value with its day and holds Submit. A cell with two or more entries, or one read from elsewhere, is a button that
 * lists them (`EntryList`), so one number never overwrites several entries.
 *
 * `submitted` is **not** an enforced lock, and nothing here should imply one: the API
 * accepts a change to an entry in a submitted week. Read-only here is a week-level UI
 * convention that keeps the grid's total consistent with what was submitted, and the page
 * says so beside the Submitted chip. Only an approved week is refused by the server.
 */
import { useEffect, useId, useRef } from 'react';
import { TimeField } from '@/features/timeentry/TimeField';
import { jiraShare } from '@/features/timeentry/externalTime';
import { formatMinutesAsHm } from '@/lib/parseHours';
import { useTimeDraft } from './useTimeDraft';

interface TimesheetCellProps {
  minutes: number;
  /** Typed in place. False for a locked week and for a row read from elsewhere. */
  editable: boolean;
  entryCount: number;
  isWeekend: boolean;
  isToday: boolean;
  /** A day that hasn't happened yet — not loggable (the server rejects a future entry_date,
   *  #1926). Rendered inert regardless of `editable`; future cells never hold entries. */
  isFuture?: boolean;
  /** The week is submitted (Withdraw, in the banner) or approved (no withdraw). */
  readOnlyReason?: 'submitted' | 'approved';
  /** Set when the cell lists its entries instead of being typed into. */
  onOpenList?: () => void;
  listOpen?: boolean;
  /** What the one entry was before it was edited: "edited, was 1:05". */
  editedNote?: string;
  /** How much of `minutes` is read from Jira. A cell with any is listed, and marked. */
  jiraMinutes?: number;
  /** Set on the cell's element, so the list can hang from it and hand focus back. */
  cellKey?: string;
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
  /** A value typed here earlier that still waits for hours or minutes. */
  unansweredText?: string;
  /** Told the typed value while it waits for hours or minutes, and null once it doesn't. */
  onUnanswered?: (text: string | null) => void;
}

const CELL_BASE =
  'relative h-9 max-md:h-11 w-full text-right tabular-nums text-sm outline-none transition-colors';

const CELL_FOCUS = 'focus:outline-none focus:ring-2 focus:ring-inset focus:ring-brand-primary';

// `TimeField` is drawn for a form. In a cell its input fills the cell, and its choices and
// its refusal float below, so that a question never stretches a row or a day column.
const FIELD_IN_CELL = [
  '[&>div]:h-full [&_.relative]:h-full [&_.relative]:w-full',
  '[&_input]:h-full [&_input]:w-full [&_input]:rounded-none [&_input]:border-0 [&_input]:px-2',
  '[&_input]:bg-transparent [&_input]:text-right [&_input]:text-sm [&_input]:text-neutral-text-primary',
  '[&_input]:placeholder:text-neutral-text-secondary [&_input:focus]:bg-neutral-surface-raised',
  '[&_input:focus]:ring-2 [&_input:focus]:ring-inset [&_input:focus]:ring-brand-primary',
  '[&_[role=group]]:ml-0 [&_[role=group]]:w-max [&_[role=group]]:rounded-control [&_[role=group]]:border',
  '[&_[role=group]]:border-neutral-border [&_[role=group]]:bg-neutral-surface [&_[role=group]]:p-1',
  '[&_p:not(.sr-only)]:w-max [&_p:not(.sr-only)]:max-w-[14rem]',
  '[&_p:not(.sr-only)]:rounded-control [&_p:not(.sr-only)]:border [&_p:not(.sr-only)]:border-neutral-border',
  '[&_p:not(.sr-only)]:bg-neutral-surface [&_p:not(.sr-only)]:px-2 [&_p:not(.sr-only)]:py-1',
].join(' ');

// One float for the field's question, choices and refusal. In flow, not portaled
// (web rule 260): portaled choices would leave the cell's tab order.
const FIELD_ASIDE = 'absolute right-0 top-full z-30 flex w-max max-w-[14rem] flex-col items-end';

// Opaque, not the translucent tint (web-rule 286): these overhang the neighboring cells,
// whose digits would otherwise read through.
const BELOW_CELL =
  'absolute right-0 top-full z-20 mt-0.5 w-max max-w-[14rem] rounded-control border bg-neutral-surface px-2 py-1 text-left text-xs font-normal leading-tight';

/** Weekend / today tint shared by every cell variant. */
function surfaceClass(isWeekend: boolean, isToday: boolean): string {
  return isWeekend ? 'bg-neutral-surface-sunken' : isToday ? 'bg-brand-primary/5' : '';
}

/** The reason the last save was refused. A popover, so the row and column keep their size. */
function CellError({ id, text }: { id?: string; text: string }) {
  return (
    <span
      id={id}
      role="alert"
      className={`${BELOW_CELL} border-semantic-critical/40 text-semantic-critical`}
    >
      {text}
    </span>
  );
}

/** A cell that can never be typed into: a day to come, or a row read from elsewhere. */
function InertCell({
  ariaLabel,
  title,
  surface,
  cellKey,
}: {
  ariaLabel: string;
  title: string;
  surface: string;
  cellKey?: string;
}) {
  return (
    <div
      role="gridcell"
      data-cell={cellKey}
      aria-readonly="true"
      aria-label={ariaLabel}
      title={title}
      className={`${CELL_BASE} flex items-center justify-end px-2 text-neutral-text-disabled ${surface}`}
    >
      ·
    </div>
  );
}

/**
 * The week carries a submission marker — the remedy is *Withdraw* (in the banner) (#2174).
 * Empty submitted cells are rendered inert and non-focusable (like future cells) so a
 * submitted week doesn't add a tab stop per blank day; a cell that carries time stays
 * focusable so the reopen guidance is reachable in a screen reader's focus mode where it
 * actually matters.
 */
function SubmittedCell({
  minutes,
  ariaLabel,
  surface,
  approved,
  editedNote,
  errorText,
  cellKey,
}: {
  minutes: number;
  ariaLabel: string;
  surface: string;
  /** An approved week has no withdraw: the server refuses every write into it (ADR-1495 §3). */
  approved: boolean;
  editedNote?: string;
  /** A change that stopped can do so after the submit: its reason stays on the cell. */
  errorText?: string;
  cellKey?: string;
}) {
  const errorId = useId();
  const hasValue = minutes > 0;
  const reachable = hasValue || Boolean(errorText);
  const remedy = approved
    ? 'week approved, read-only'
    : 'week submitted, withdraw to edit (Withdraw, in the banner above)';
  const title = approved
    ? 'Week approved · read-only'
    : 'Week submitted · withdraw to edit (Withdraw, in the banner above)';
  return (
    <div
      role="gridcell"
      data-cell={cellKey}
      aria-readonly="true"
      aria-describedby={errorText ? errorId : undefined}
      tabIndex={reachable ? 0 : undefined}
      aria-label={
        hasValue
          ? [`${ariaLabel}, ${formatMinutesAsHm(minutes)} — ${remedy}`, editedNote]
              .filter(Boolean)
              .join(', ')
          : `${ariaLabel} — week ${approved ? 'approved' : 'submitted'}`
      }
      title={[title, editedNote].filter(Boolean).join(' · ')}
      className={`${CELL_BASE} flex items-center justify-end px-2 ${
        reachable ? CELL_FOCUS : ''
      } ${hasValue ? 'text-neutral-text-primary' : 'text-neutral-text-disabled'} ${surface}`}
    >
      {hasValue ? formatMinutesAsHm(minutes) : '·'}
      {errorText && <CellError id={errorId} text={errorText} />}
    </div>
  );
}

/** Several entries, or one from elsewhere: the number opens the list of them. */
function ListCell({
  minutes,
  entryCount,
  ariaLabel,
  surface,
  open,
  readOnlyReason,
  errorText,
  cellKey,
  jiraMinutes,
  onOpen,
}: {
  minutes: number;
  jiraMinutes: number;
  entryCount: number;
  ariaLabel: string;
  surface: string;
  open: boolean;
  readOnlyReason?: 'submitted' | 'approved';
  errorText?: string;
  cellKey?: string;
  onOpen: () => void;
}) {
  const noun = entryCount === 1 ? 'entry' : 'entries';
  const week = readOnlyReason ? `, week ${readOnlyReason}` : '';
  const share = jiraMinutes > 0 ? jiraShare(jiraMinutes, minutes) : null;
  return (
    <div role="gridcell" data-cell={cellKey} className={`${CELL_BASE} ${surface}`}>
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`${ariaLabel}, ${[formatMinutesAsHm(minutes), share].filter(Boolean).join(', ')}, ${entryCount} ${noun}${week} — open the list`}
        title={[`${entryCount} ${noun}`, share].filter(Boolean).join(' · ')}
        onClick={onOpen}
        className={`flex h-full w-full flex-col items-end justify-center px-2 leading-tight tabular-nums text-neutral-text-primary hover:bg-neutral-surface-raised ${CELL_FOCUS}`}
      >
        <span className="flex items-center gap-1">
          {formatMinutesAsHm(minutes)}
          {entryCount > 1 && (
            <span aria-hidden="true" className="text-xs text-neutral-text-secondary">
              · {entryCount}
            </span>
          )}
        </span>
        {share && (
          <span aria-hidden="true" className="text-xs text-neutral-text-secondary">
            in Jira
          </span>
        )}
      </button>
      {errorText && <CellError text={errorText} />}
    </div>
  );
}

/**
 * The editable cell (0 or 1 backing entry). Owns the draft so the other variants above stay
 * pure presentational nodes.
 */
function EditableCell({
  minutes,
  ariaLabel,
  errorText,
  surface,
  editedNote,
  cellKey,
  onSave,
  unansweredText,
  onUnanswered,
}: {
  minutes: number;
  ariaLabel: string;
  errorText?: string;
  surface: string;
  editedNote?: string;
  cellKey?: string;
  onSave: (minutes: number) => void;
  unansweredText?: string;
  onUnanswered?: (text: string | null) => void;
}) {
  const field = useTimeDraft({
    minutes,
    blankClears: true,
    onSave,
    initialDraft: unansweredText,
  });
  const rootRef = useRef<HTMLDivElement>(null);
  const errorId = useId();
  const noteId = useId();
  const unsavedId = useId();
  const hasError = Boolean(errorText);
  // Reported on change only, and never on unmount: a day step must not lose it.
  const question = field.pending ? field.draft : null;
  const report = useRef(onUnanswered);
  report.current = onUnanswered;
  useEffect(() => {
    report.current?.(question);
  }, [question]);
  // Left with the question still open: say so in the cell, and put the choices away.
  const unanswered = field.pending && !field.editing;
  const showNote = Boolean(editedNote) && field.editing && !field.pending && !hasError;

  return (
    <div
      ref={rootRef}
      role="gridcell"
      tabIndex={-1}
      data-cell={cellKey}
      {...field.wrapper}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        field.revert();
        field.leave(rootRef.current, true);
      }}
      title={unanswered ? 'Not saved: choose hours or minutes' : editedNote}
      className={`${CELL_BASE} ${FIELD_IN_CELL} ${surface} ${
        unanswered
          ? '[&_[role=group]]:hidden [&_input]:ring-2 [&_input]:ring-inset [&_input]:ring-semantic-at-risk'
          : ''
      } ${hasError ? '[&_input]:bg-semantic-critical-bg [&_input]:ring-2 [&_input]:ring-inset [&_input]:ring-semantic-critical' : ''}`}
    >
      <TimeField
        compact
        hideLabel
        asideClassName={FIELD_ASIDE}
        label=""
        value={field.draft}
        onChange={field.change}
        onChoose={field.choose}
        aria-label={ariaLabel}
        aria-invalid={hasError || undefined}
        aria-describedby={
          [hasError && errorId, editedNote && noteId, unanswered && !hasError && unsavedId]
            .filter(Boolean)
            .join(' ') || undefined
        }
        placeholder="·"
        onFocus={(event) => event.target.select()}
        onKeyDown={(event) => {
          if (event.key !== 'Enter') return;
          event.preventDefault();
          if (field.pending) return; // The question stays in the field until it is answered.
          field.commit();
          field.leave(rootRef.current, true);
        }}
      />
      {editedNote && (
        <span
          id={noteId}
          className={
            showNote
              ? `${BELOW_CELL} pointer-events-none border-neutral-border text-neutral-text-secondary`
              : 'sr-only'
          }
        >
          {editedNote}
        </span>
      )}
      {errorText && <CellError id={errorId} text={errorText} />}
      {/* A ring alone reads as saved once focus has gone. The server's refusal says it too. */}
      {unanswered && !hasError && (
        <span
          id={unsavedId}
          className={`${BELOW_CELL} pointer-events-none border-semantic-at-risk/40 text-semantic-at-risk`}
        >
          <span aria-hidden="true">◆ </span>Not saved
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
  readOnlyReason,
  onOpenList,
  listOpen = false,
  editedNote,
  jiraMinutes = 0,
  cellKey,
  ariaLabel,
  errorText,
  onSave,
  unansweredText,
  onUnanswered,
}: TimesheetCellProps) {
  const surface = surfaceClass(isWeekend, isToday);

  if (isFuture) {
    return (
      <InertCell
        cellKey={cellKey}
        surface={surface}
        ariaLabel={`${ariaLabel} — future date, not loggable`}
        title="You can't log time for a future date"
      />
    );
  }
  if (onOpenList) {
    return (
      <ListCell
        minutes={minutes}
        jiraMinutes={jiraMinutes}
        entryCount={entryCount}
        ariaLabel={ariaLabel}
        surface={surface}
        open={listOpen}
        readOnlyReason={readOnlyReason}
        errorText={errorText}
        cellKey={cellKey}
        onOpen={onOpenList}
      />
    );
  }
  if (readOnlyReason) {
    return (
      <SubmittedCell
        minutes={minutes}
        ariaLabel={ariaLabel}
        surface={surface}
        approved={readOnlyReason === 'approved'}
        editedNote={editedNote}
        errorText={errorText}
        cellKey={cellKey}
      />
    );
  }
  if (!editable) {
    return (
      <InertCell
        cellKey={cellKey}
        surface={surface}
        ariaLabel={`${ariaLabel} — read-only`}
        title="Read-only"
      />
    );
  }
  return (
    <EditableCell
      minutes={minutes}
      ariaLabel={ariaLabel}
      errorText={errorText}
      surface={surface}
      editedNote={editedNote}
      cellKey={cellKey}
      onSave={onSave}
      unansweredText={unansweredText}
      onUnanswered={onUnanswered}
    />
  );
}
