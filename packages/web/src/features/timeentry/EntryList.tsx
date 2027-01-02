import { useCallback, useEffect, useId, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { PlusIcon, XMarkIcon } from '@/components/Icons';
import { FOCUS_RING } from '@/components/page2/classes';
import { toast } from '@/components/Toast';
import { BottomSheet } from '@/components/ui/BottomSheet';
import { entryDayLabel, provenanceLine } from '@/features/timesheet/entryProvenance';
import { stoppedReason } from '@/features/timesheet/queuedTime';
import { useTimeDraft } from '@/features/timesheet/useTimeDraft';
import { mondayOf, type WeeklyEntry } from '@/features/timesheet/weekModel';
import { useAnchoredPopover } from '@/hooks/useAnchoredPopover';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { useFocusTrap } from '@/hooks/useFocusTrap';
import { useUserDateFormat } from '@/hooks/useUserDateFormat';
import { useTimesheetCell, type CellTaskMeta } from '@/hooks/useWeekTimesheet';
import { extractValidationMessage, isClientRejection } from '@/lib/apiError';
import { formatMinutesAsHm } from '@/lib/parseHours';
import { needsAttention, useOutboxStore, type OutboxEntry } from '@/lib/pwa/outbox';
import { entryIdOf } from '@/lib/pwa/timeQueue';
import { inBothPlaces } from './externalTime';
import { LogTimePopover } from './LogTimePopover';
import { TimeField } from './TimeField';

interface EntryListProps {
  /** The cell's task (or kind of time), for a change and for a new entry. */
  meta: CellTaskMeta;
  date: string;
  /** The cell's entries as the week holds them now. */
  entries: WeeklyEntry[];
  /** The week is submitted or approved, so nothing here can be changed. */
  locked?: 'submitted' | 'approved';
  /** Whether the log time form can add to this cell: project work on a task. */
  canAdd: boolean;
  /** The week's `timer_max_minutes`, without which no clock times are shown. */
  timerLimit: number | undefined;
  /** The cell. The list hangs from it and hands focus back to it. */
  anchorRef: RefObject<HTMLElement | null>;
  /** `navigate` when the form's timesheet link is leaving the page. */
  onClose: (reason?: 'navigate') => void;
}

const WIDTH = 360;

const ICON_BUTTON = `inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-p1-text-2 hover:bg-p1-surface-2 ${FOCUS_RING}`;

/** What is still on this device for one entry: why it stopped, or that it waits. */
function queuedState(rows: OutboxEntry[], entryId: string): string | null {
  const mine = rows.filter((row) => entryIdOf(row) === entryId && row.state !== 'synced');
  const stopped = mine.find(needsAttention);
  if (stopped) return stoppedReason(stopped);
  return mine.length > 0 ? 'Waiting to sync' : null;
}

/** One entry's time, typed in place. 0 deletes it; a blank field goes back to what it was. */
function EntryTime({
  label,
  minutes,
  onSave,
}: {
  label: string;
  minutes: number;
  onSave: (minutes: number) => void;
}) {
  const field = useTimeDraft({ minutes, blankClears: false, onSave });
  const rootRef = useRef<HTMLDivElement>(null);
  // Closing the list drops a number still waiting for its unit, so say it was not saved.
  const unsaved = useRef<string | null>(null);
  unsaved.current = field.pending ? label : null;
  useEffect(
    () => () => {
      if (unsaved.current) {
        toast.info(`${unsaved.current} wasn’t saved: hours or minutes weren’t chosen.`);
      }
    },
    [],
  );
  return (
    <div
      ref={rootRef}
      role="presentation"
      {...field.wrapper}
      // Escape takes back what was typed; with nothing typed it closes the list (rule 489).
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || !field.dirty) return;
        event.preventDefault();
        event.stopPropagation();
        field.revert();
        rootRef.current?.querySelector('input')?.focus();
      }}
    >
      <TimeField
        compact
        hideLabel
        label={label}
        value={field.draft}
        onChange={field.change}
        onChoose={field.choose}
        onFocus={(event) => event.target.select()}
        onKeyDown={(event) => {
          if (event.key !== 'Enter') return;
          event.preventDefault();
          field.commit();
        }}
      />
    </div>
  );
}

/**
 * The entries of one timesheet cell, each to be changed or deleted (ADR-1810 §1). Anchored
 * from the `md` breakpoint and a bottom sheet below it, like the log time form, which it
 * becomes to add time or to change a note or a date.
 */
export function EntryList({
  meta,
  date,
  entries,
  locked,
  canAdd,
  timerLimit,
  anchorRef,
  onClose,
}: EntryListProps) {
  const titleId = useId();
  const phone = useBreakpoint() === 'sm';
  const { formatInstantTime } = useUserDateFormat();
  const write = useTimesheetCell(mondayOf(date));
  const outbox = useOutboxStore((state) => state.entries);
  /** Why a change to an entry was refused, by entry id. */
  const [refusals, setRefusals] = useState<Record<string, string>>({});
  /** The log time form, in place of the list: a new entry, or a change to one. */
  const [form, setForm] = useState<{ entry?: WeeklyEntry } | null>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // Leaving the field first, so what was typed in it is saved rather than dropped.
  const dismiss = useCallback(() => {
    const focused = document.activeElement as HTMLElement | null;
    if (contentRef.current?.contains(focused)) focused?.blur();
    onClose();
  }, [onClose]);
  const returnFocusTo = useCallback(
    () => anchorRef.current ?? document.getElementById('main-content'),
    [anchorRef],
  );

  const panelRef = useFocusTrap<HTMLDivElement>(!phone && !form, dismiss, undefined, returnFocusTo);
  const { popoverRef, popoverStyle } = useAnchoredPopover<HTMLElement, HTMLDivElement>({
    open: !phone && !form,
    width: WIDTH,
    estimatedHeight: 320,
    align: 'right',
    onDismiss: dismiss,
    anchorRef,
  });

  if (form) {
    const saved = form.entry;
    return (
      <LogTimePopover
        task={{
          id: meta.taskId,
          name: meta.taskName,
          ref: meta.taskShortId || null,
          projectId: meta.projectId || null,
          projectName: meta.projectName || null,
        }}
        date={date}
        entry={
          saved && {
            id: saved.id,
            minutes: saved.minutes,
            date: saved.entry_date,
            note: saved.note,
            baseVersion: saved.server_version || null,
          }
        }
        anchorRef={anchorRef}
        onClose={(reason) => (reason === 'navigate' ? onClose(reason) : setForm(null))}
      />
    );
  }

  const save = async (entry: WeeklyEntry, minutes: number) => {
    setRefusals(({ [entry.id]: _cleared, ...rest }) => rest);
    try {
      await write.mutateAsync({
        meta,
        date,
        minutes,
        entryId: entry.id,
        previousMinutes: entry.minutes,
        baseVersion: entry.server_version || null,
      });
    } catch (error) {
      // Anything else has had its toast from the hook.
      if (!isClientRejection(error)) return;
      const message = extractValidationMessage(error, 'That time entry was rejected.');
      if (mounted.current) setRefusals((current) => ({ ...current, [entry.id]: message }));
      else toast.error(message);
    }
  };

  const remove = (entry: WeeklyEntry) => {
    // The row goes, and whatever has focus in it: move to the next row first (rule 368).
    // Not when focus has already left it, as on a `0` saved by tabbing away.
    const rows = [...(contentRef.current?.querySelectorAll<HTMLElement>('[data-entry]') ?? [])];
    const at = rows.findIndex((row) => row.dataset.entry === entry.id);
    if (rows[at]?.contains(document.activeElement)) {
      const neighbor = rows[at + 1] ?? rows[at - 1];
      (
        neighbor?.querySelector<HTMLElement>('input, button') ??
        contentRef.current?.querySelector<HTMLElement>('[data-add], [data-close]')
      )?.focus();
    }
    void save(entry, 0);
  };

  const total = entries.reduce((sum, entry) => sum + entry.minutes, 0);
  const projectTime = meta.category === undefined || meta.category === 'task';
  const both = projectTime ? inBothPlaces(entries) : null;

  const content = (
    // The portal leaves the shell, which sets this typeface on its root.
    <div
      ref={contentRef}
      className="p-4 font-display max-md:pb-[max(1rem,env(safe-area-inset-bottom))]"
    >
      <div className="-mr-2 -mt-2 flex items-center justify-between gap-2">
        <h2
          id={titleId}
          className="line-clamp-2 min-w-0 break-words text-base font-semibold text-p1-text-1"
          title={meta.taskName}
        >
          {meta.taskName}
        </h2>
        <button
          type="button"
          data-close
          onClick={dismiss}
          aria-label="Close"
          className={ICON_BUTTON}
        >
          <XMarkIcon aria-hidden="true" className="h-4 w-4" />
        </button>
      </div>
      <p role="status" className="text-sm text-p1-text-2">
        {entryDayLabel(date)} · {entries.length} {entries.length === 1 ? 'entry' : 'entries'} ·{' '}
        <span className="font-mono tabular-nums">{formatMinutesAsHm(total)}</span>
      </p>
      {locked && (
        <p className="mt-2 text-sm text-p1-text-2">
          {locked === 'approved'
            ? 'This week is approved and read-only.'
            : 'This week is submitted. Withdraw it to change these.'}
        </p>
      )}

      {both && (
        <p className="mt-2 rounded-md bg-p1-risk-tint px-3 py-2 text-sm text-p1-risk-text">
          <span aria-hidden="true">◆ </span>
          {formatMinutesAsHm(both.here)} entered here and {formatMinutesAsHm(both.jira)} in Jira on
          this day. Both are counted.
          {!locked && ' If it is the same work, delete the entry made here.'}
        </p>
      )}

      <ul className="mt-2">
        {entries.map((entry, index) => {
          const n = index + 1;
          const readOnly = locked !== undefined || entry.read_only === true;
          const issue = entry.external;
          const text = issue ? [issue.key, issue.title].filter(Boolean).join(' ') : entry.note;
          const line = provenanceLine(entry, formatInstantTime, timerLimit);
          const waiting = queuedState(outbox, entry.id);
          const words = (
            <>
              <span className="block break-words text-sm text-p1-text-1">{text || 'No note'}</span>
              <span className="block text-xs text-p1-text-2">
                {[line, waiting].filter(Boolean).join(' · ')}
              </span>
            </>
          );
          return (
            <li key={entry.id} data-entry={entry.id} className="border-t border-p1-hairline py-2">
              <div className="flex flex-wrap items-center gap-2">
                {readOnly ? (
                  <>
                    <span className="w-20 shrink-0 px-3 font-mono text-base tabular-nums text-p1-text-1">
                      {formatMinutesAsHm(entry.minutes)}
                    </span>
                    <div className="min-w-0 flex-1">{words}</div>
                  </>
                ) : (
                  <>
                    <EntryTime
                      label={`Time of entry ${n}`}
                      minutes={entry.minutes}
                      onSave={(minutes) =>
                        minutes === 0 ? remove(entry) : void save(entry, minutes)
                      }
                    />
                    <button
                      type="button"
                      title="Edit note or date"
                      onClick={() => setForm({ entry })}
                      className={`min-h-[44px] min-w-0 flex-1 rounded-md px-1 text-left hover:bg-p1-surface-2 ${FOCUS_RING}`}
                    >
                      <span className="sr-only">Edit note or date of entry {n}: </span>
                      {words}
                    </button>
                    <button
                      type="button"
                      onClick={() => remove(entry)}
                      aria-label={`Delete entry ${n}, ${formatMinutesAsHm(entry.minutes)}`}
                      className={ICON_BUTTON}
                    >
                      <XMarkIcon aria-hidden="true" className="h-4 w-4" />
                    </button>
                  </>
                )}
              </div>
              {refusals[entry.id] && (
                <p
                  role="alert"
                  className="mt-2 rounded-md bg-p1-risk-tint px-3 py-2 text-sm text-p1-risk-text"
                >
                  {refusals[entry.id]}
                </p>
              )}
            </li>
          );
        })}
      </ul>

      {canAdd && !locked && (
        <button
          type="button"
          data-add
          onClick={() => setForm({})}
          className={`mt-2 inline-flex h-11 w-full items-center justify-center gap-2 rounded-md border border-p1-hairline-strong bg-p1-surface-1 text-sm text-p1-text-1 hover:bg-p1-surface-2 ${FOCUS_RING}`}
        >
          <PlusIcon aria-hidden="true" className="h-4 w-4 shrink-0" />
          Add time to this day
        </button>
      )}
    </div>
  );

  // Portaled either way: the grid scrolls sideways and would clip it.
  if (phone) {
    return createPortal(
      <BottomSheet isOpen onClose={dismiss} titleId={titleId} returnFocusTo={returnFocusTo}>
        {content}
      </BottomSheet>,
      document.body,
    );
  }
  return createPortal(
    <div
      ref={(node) => {
        panelRef.current = node;
        popoverRef.current = node;
      }}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      tabIndex={-1}
      style={popoverStyle ?? undefined}
      className="z-[70] overflow-y-auto rounded-xl border border-p1-hairline-strong bg-p1-surface-1 focus:outline-none"
    >
      {content}
    </div>,
    document.body,
  );
}
