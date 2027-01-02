/**
 * Timesheet — weekly cross-project entry + submit surface (#1435, ADR-0224).
 *
 * Route: `/me/timesheet`. The "review + submit my week" companion to the per-task inline
 * quick-log and running timer: a keyboard-fast grid of every project/task the contributor
 * logged against this week — plus a zero row for every task assigned to them (#4766) — with
 * row/day/week totals, an over-8h amber flag (and a ◆ check flag over 10h), weekend
 * shading, a week stepper, an add-task row, and a single `Submit week` action. The review
 * state (draft, submitted, approved, returned — ADR-1495) shows as a three-step track, and a
 * banner in the toolbar row carries the manager's words on a returned week.
 *
 * The read reuses `GET /me/time-entries/?start=&end=`; per-cell writes reuse the entry
 * endpoints (create / PATCH / DELETE). A cell with two or more entries opens them as a list
 * (`EntryList`), and Log time in the header adds one by hand (ADR-1810). No
 * portfolio/governance surface — a contributor reviews and submits *their own* time (OSS).
 */
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { useLocation, useSearchParams } from 'react-router';
import { Button } from '@/components/Button';
import { EmptyState } from '@/components/EmptyState';
import { Banner } from '@/components/page2/Banner';
import { PageFrame } from '@/components/page2/PageFrame';
import { PageTitle } from '@/components/page2/PageTitle';
import { FOCUS_RING, PAGE_BUTTON } from '@/components/page2/classes';
import { TimesheetStateTrack } from './TimesheetStateTrack';
import { EntryList } from '@/features/timeentry/EntryList';
import { ExternalTimeNotice } from '@/features/timeentry/ExternalTimeRow';
import { jiraMinutes, jiraShare, useExternalTimeRefresh } from '@/features/timeentry/externalTime';
import { LogTimeButton } from '@/features/timeentry/LogTimeButton';
import { useTimesheetAssignments } from '@/hooks/useTimesheetAssignments';
import {
  useFetchWeek,
  useSubmitWeek,
  useTimesheetCell,
  useWeekTimesheet,
  type CellTaskMeta,
} from '@/hooks/useWeekTimesheet';
import { toast } from '@/components/Toast';
import { formatMinutesAsHm } from '@/lib/parseHours';
import { extractValidationMessage, isClientRejection } from '@/lib/apiError';
import { TimesheetGrid } from './TimesheetGrid';
import { TimesheetDayList } from './TimesheetDayList';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';
import { assignedTasks, myWorkTaskMeta, zeroRowCandidates } from './assignedTasks';
import {
  addDaysIso,
  buildWeekRows,
  cellAt,
  cellKeyOf,
  isNonProjectRow,
  dailyTotals,
  fillAcrossWrites,
  formatWeekRange,
  localTodayIso,
  mondayOf,
  rowsToCopy,
  rowKeyOf,
  submissionStatus,
  weekDays,
  weekTotalMinutes,
  type TimesheetRow,
} from './weekModel';
import { fmtUtcParts } from '@/lib/formatUtcDate';
import { useUserDateFormat } from '@/hooks/useUserDateFormat';
import { useOutboxStore } from '@/lib/pwa/outbox';
import { useSavedMyWork } from '@/features/pwa/useMyWorkWithOfflineSnapshot';
import {
  queuedInWeek,
  SUBMIT_NEEDS_CONNECTION,
  unsentCellNotes,
  unsentSubmitHold,
} from './queuedTime';

const WEEKDAY_LABELS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

// A held button stays pressable, to say why and to go to the cell, so it takes
// `aria-disabled` and wears what `disabled` would (rule 486).
const HELD_BUTTON =
  'aria-disabled:cursor-default aria-disabled:border-neutral-border/55 aria-disabled:bg-neutral-surface-sunken aria-disabled:text-neutral-text-secondary aria-disabled:hover:bg-neutral-surface-sunken dark:aria-disabled:border-neutral-border/55 dark:aria-disabled:bg-neutral-surface-sunken dark:aria-disabled:text-neutral-text-secondary dark:aria-disabled:hover:bg-neutral-surface-sunken';

/** A typed value still waiting for hours or minutes, and the row that must stay to hold it. */
interface Unanswered {
  text: string;
  date: string;
  meta: CellTaskMeta;
}

/** The grid's or the day list's element for a cell, by `cellKeyOf`. */
function cellElement(cellKey: string | undefined): HTMLElement | undefined {
  return Array.from(document.querySelectorAll<HTMLElement>('[data-cell]')).find(
    (element) => element.dataset.cell === cellKey,
  );
}

/** "Today · Fri, Nov 27" / "Thu, Nov 26" — the phone day stepper's label. */
function formatDayLabel(iso: string, isToday: boolean): string {
  const text = fmtUtcParts(new Date(`${iso}T00:00:00Z`), {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  });
  return isToday ? `Today · ${text}` : text;
}

function rowMeta(row: TimesheetRow): CellTaskMeta {
  return {
    taskId: row.taskId,
    taskShortId: row.taskShortId,
    taskName: row.taskName,
    projectId: row.projectId,
    projectCode: row.projectCode,
    projectName: row.projectName,
    ...(row.category !== undefined ? { category: row.category } : {}),
  };
}

function emptyRow(meta: CellTaskMeta): TimesheetRow {
  return { ...meta, cells: {} };
}

/** What the grid is showing while the server is out of reach. */
function OfflineCopyNote({ savedAt }: { savedAt: number | null }) {
  const { formatInstantTime } = useUserDateFormat();
  return (
    <p
      data-testid="timesheet-offline-copy"
      className="mb-3 rounded-card border border-semantic-at-risk/40 bg-semantic-at-risk-bg px-3 py-2 text-sm text-semantic-at-risk"
    >
      {savedAt !== null
        ? `Showing this week as saved on this device at ${formatInstantTime(new Date(savedAt).toISOString())}. It updates when you reconnect.`
        : 'This week isn’t saved on this device, so time you already logged isn’t shown. Hours you add are saved here and sent when you reconnect.'}
    </p>
  );
}

/** The Monday of `?week=YYYY-MM-DD` (an Inbox row names one), unless it is not a past date. */
function requestedMonday(raw: string | null, today: string): string | null {
  if (!raw || !/^\d{4}-\d{2}-\d{2}$/.test(raw) || Number.isNaN(Date.parse(raw))) return null;
  return raw <= today ? mondayOf(raw) : null;
}

export function TimesheetPage() {
  const today = localTodayIso();
  const [params] = useSearchParams();
  const { key: visit } = useLocation();
  const requested = requestedMonday(params.get('week'), today);
  const [monday, setMonday] = useState(() => requested ?? mondayOf(today));
  // Tasks the user added via the add-row that have no entries yet this week.
  const [extraTasks, setExtraTasks] = useState<CellTaskMeta[]>([]);
  // Server validation reasons for cells whose last save was rejected with a 4xx,
  // keyed by `cellKeyOf(row, date)`. Shown inline on the cell — never routed through
  // the global sync badge (#1945).
  const [cellErrors, setCellErrors] = useState<Record<string, string>>({});
  // The cell whose entries are listed.
  const [openCell, setOpenCell] = useState<{ rowKey: string; date: string } | null>(null);
  // Typed values that still wait for hours or minutes, by cell. Held here, not in the cell,
  // so that stepping the day or the week and coming back finds them where they were typed.
  const [unanswered, setUnanswered] = useState<Record<string, Unanswered>>({});
  // Submit was pressed while one of them was open, so the reason is on show.
  const [hinted, setHinted] = useState(false);
  // A cell to focus once its day is on screen.
  const [focusKey, setFocusKey] = useState<string | null>(null);
  const holdId = useId();
  const openCellKey = openCell ? `${openCell.rowKey}|${openCell.date}` : undefined;
  // Looked up on every read: the cell is a new element once it changes from a list to a field.
  const openCellRef = useMemo(
    () => ({
      get current() {
        const cell = cellElement(openCellKey);
        return cell?.querySelector<HTMLElement>('button, input') ?? cell ?? null;
      },
    }),
    [openCellKey],
  );

  // Phone: collapse the seven-column grid to one day at a time (#1949). `dayIdx` is the
  // Monday-based index of the day shown; it defaults to today in the current week.
  const phone = useBreakpoint() === 'sm';
  const online = useOnlineStatus();
  const [dayIdx, setDayIdx] = useState(() => {
    const i = Math.round(
      (Date.parse(`${today}T00:00:00Z`) - Date.parse(`${mondayOf(today)}T00:00:00Z`)) / 86_400_000,
    );
    return Math.min(6, Math.max(0, i));
  });
  const { data, isLoading, isError, refetch, savedAt, offlineWithoutCopy } =
    useWeekTimesheet(monday);
  useExternalTimeRefresh(data?.external);
  const cellMutation = useTimesheetCell(monday);
  const submitMutation = useSubmitWeek(monday);
  const fetchWeek = useFetchWeek();
  // Rows with a fill-across loop in flight. The ref is the synchronous re-entry guard (a
  // double-click lands before React re-renders); the state only drives the disabled button.
  const fillingRef = useRef<Set<string>>(new Set());
  const [fillingTaskIds, setFillingTaskIds] = useState<ReadonlySet<string>>(new Set());
  // The week currently displayed, so a loop that outlives a week change can tell.
  const mondayRef = useRef(monday);
  mondayRef.current = monday;
  const [copying, setCopying] = useState(false);
  const [copyNote, setCopyNote] = useState('');

  // Rows come from the same assignment source My Work renders (`GET /me/work/`), so a
  // contributor with open assigned tasks scheduled this week and no entries yet gets rows
  // of zeros to log into, not an empty grid (#4766, #4783). The read is bounded and stops
  // at a failed page (`useTimesheetAssignments`); a partial read is flagged below.
  const assignments = useTimesheetAssignments();
  // Out of reach after an offline start: the rows come from the copy My Work saved.
  const savedWork = useSavedMyWork(!online && !assignments.data).snapshot;
  const openTasks = useMemo(
    () => assignments.data?.tasks ?? savedWork?.data.pages.flatMap((p) => p?.results ?? []),
    [assignments.data, savedWork],
  );

  // Offline the read keeps retrying, so "still loading" would hide the saved week for good.
  const assignmentsIncomplete =
    assignments.isError ||
    assignments.data?.partial === true ||
    (!online && assignments.data === undefined);

  // What is still on this device for the week: waiting to send, or stopped with a reason
  // that the cell shows until the person settles it on My Work.
  const outbox = useOutboxStore((s) => s.entries);
  const waiting = useMemo(() => queuedInWeek(outbox, monday), [outbox, monday]);
  const shownErrors = useMemo(
    () => ({ ...unsentCellNotes(outbox, monday), ...cellErrors }),
    [outbox, monday, cellErrors],
  );

  const days = useMemo(() => weekDays(monday, today), [monday, today]);

  const rows = useMemo(() => {
    const open = zeroRowCandidates(assignedTasks(openTasks), monday, today).map(myWorkTaskMeta);
    const base = buildWeekRows(data?.results ?? [], open);
    const present = new Set(base.map(rowKeyOf));
    // A row with an unanswered value stays in its week, an added row included.
    const kept = Object.values(unanswered)
      .filter((u) => mondayOf(u.date) === monday)
      .map((u) => u.meta);
    const extras = [...extraTasks, ...kept]
      .filter((t) => {
        const key = rowKeyOf(t);
        if (present.has(key)) return false;
        present.add(key);
        return true;
      })
      .map(emptyRow);
    return [...base, ...extras];
  }, [data, openTasks, extraTasks, unanswered, monday, today]);

  const isCurrentWeek = monday === mondayOf(today);
  const emptyTitle = isCurrentWeek
    ? 'Nothing assigned to you this week'
    : `Nothing assigned to you for the week of ${formatWeekRange(monday)}`;

  // Project rows only: a task whose only row is PTO can still be added as project work.
  const existingTaskIds = useMemo(
    () => new Set(rows.filter((r) => !isNonProjectRow(r)).map((r) => r.taskId)),
    [rows],
  );
  const dayTotals = useMemo(() => dailyTotals(rows, days), [rows, days]);
  const weekTotal = useMemo(() => weekTotalMinutes(rows), [rows]);
  const weekJira = jiraMinutes(data?.results ?? []);

  const submitted = data?.submission.submitted ?? false;
  const status = submissionStatus(data?.submission);
  const returned = status === 'returned';
  const approved = status === 'approved';
  const returnReason = data?.submission.return_reason ?? '';
  // A refused submit (not a refused withdraw) leaves the week as it was: say so in the
  // toolbar row, where the banner stands, rather than only in a toast that fades.
  const submitFailed = submitMutation.isError && submitMutation.variables === true;

  // The first cell of this week that waits for hours or minutes and can still be answered.
  const question = useMemo(() => {
    if (submitted) return null;
    for (const row of rows) {
      if (row.external) continue;
      for (const [index, d] of days.entries()) {
        const key = cellKeyOf(row, d.date);
        if (!(key in unanswered) || d.isFuture || !cellAt(row, d.date).editable) continue;
        const day = `${WEEKDAY_LABELS[index]} ${Number(d.date.slice(8, 10))}`;
        return { key, dayIdx: index, label: `${row.taskName}, ${day}` };
      }
    }
    return null;
  }, [rows, days, unanswered, submitted]);
  // Submitting now would leave out what is typed and unanswered, or not yet sent.
  const questionHold = question ? `Choose hours or minutes for ${question.label} first.` : null;
  const syncHold = !online ? SUBMIT_NEEDS_CONNECTION : unsentSubmitHold(outbox, monday);
  const offersSubmit =
    returned || submitFailed || (!submitted && (weekTotal > 0 || question !== null));
  const held = offersSubmit && (questionHold !== null || syncHold !== null);
  const holdNote = (hinted && questionHold) || syncHold;

  // Submit's button goes once the week is submitted, so focus follows the press to what took
  // its place (or to the button that offers another go), never to the page.
  const submitPressed = useRef(false);
  const submittedRef = useRef<HTMLSpanElement>(null);
  const bannerActionRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!submitPressed.current) return;
    if (submitMutation.isError) bannerActionRef.current?.focus();
    else if (status === 'submitted') submittedRef.current?.focus();
    if (submitMutation.isError || submitMutation.isSuccess) submitPressed.current = false;
  }, [status, submitMutation.isError, submitMutation.isSuccess]);

  useEffect(() => {
    if (focusKey === null) return;
    cellElement(focusKey)?.querySelector('input')?.focus();
    setFocusKey(null);
  }, [focusKey]);

  function pressSubmit() {
    if (submitMutation.isPending) return;
    if (question) {
      setHinted(true);
      setOpenCell(null);
      setDayIdx(question.dayIdx);
      setFocusKey(question.key);
      return;
    }
    if (syncHold) return;
    submitPressed.current = true;
    submitMutation.mutate(true);
  }

  // Shared by Submit week, Resubmit and Retry.
  const submitProps = {
    onClick: pressSubmit,
    'aria-disabled': held || submitMutation.isPending || undefined,
    'aria-describedby': held ? holdId : undefined,
  };

  function noteUnanswered(row: TimesheetRow, date: string, text: string | null) {
    const cellKey = cellKeyOf(row, date);
    setUnanswered((prev) => {
      if ((prev[cellKey]?.text ?? null) === text) return prev;
      const next = { ...prev };
      if (text === null) delete next[cellKey];
      else next[cellKey] = { text, date, meta: rowMeta(row) };
      return next;
    });
  }

  function showWeek(next: string) {
    mondayRef.current = next;
    setMonday(next);
    setExtraTasks([]); // add-row context is per-week
    setCellErrors({}); // inline validation errors are per-week too
    setOpenCell(null);
    setCopyNote('');
    setHinted(false);
    // A failed submit belongs to the week it failed on: it must not follow you to the next.
    submitMutation.reset();
  }

  const stepWeek = (deltaWeeks: number) => showWeek(addDaysIso(mondayRef.current, deltaWeeks * 7));

  // An Inbox row pressed while this page is open changes only the link.
  const seenVisit = useRef(visit);
  useEffect(() => {
    if (seenVisit.current === visit) return;
    seenVisit.current = visit;
    if (requested) showWeek(requested);
  });

  // Day stepper (phone). Stepping past either end of the week moves to the adjacent week.
  function stepDay(delta: -1 | 1) {
    setOpenCell(null);
    const next = dayIdx + delta;
    if (next < 0) {
      stepWeek(-1);
      setDayIdx(6);
    } else if (next > 6) {
      stepWeek(1);
      setDayIdx(0);
    } else {
      setDayIdx(next);
    }
  }

  function toggleCell(row: TimesheetRow, date: string) {
    const rowKey = rowKeyOf(row);
    setOpenCell((open) =>
      open?.rowKey === rowKey && open.date === date ? null : { rowKey, date },
    );
  }

  const openRow = openCell ? rows.find((r) => rowKeyOf(r) === openCell.rowKey) : undefined;

  function rejectionMessage(err: unknown): string {
    return extractValidationMessage(err, 'That time entry was rejected.');
  }

  function handleCellSave(row: TimesheetRow, date: string, minutes: number) {
    const cell = cellAt(row, date);
    const cellKey = cellKeyOf(row, date);
    // Editing the cell IS the re-validation: clear any prior inline error first, then
    // route a fresh rejection back to this cell rather than the global sync badge (#1945).
    clearCellError(cellKey);
    cellMutation.mutate(
      {
        meta: rowMeta(row),
        date,
        minutes,
        entryId: cell.entryId,
        previousMinutes: cell.minutes,
        baseVersion: cell.entries[0]?.server_version ?? null,
      },
      {
        onError: (err) => {
          if (isClientRejection(err)) {
            setCellErrors((prev) => ({
              ...prev,
              [cellKey]: rejectionMessage(err),
            }));
          }
        },
      },
    );
  }

  function clearCellError(cellKey: string) {
    setCellErrors((prev) => {
      if (!(cellKey in prev)) return prev;
      const rest = { ...prev };
      delete rest[cellKey];
      return rest;
    });
  }

  // Seed this week with last week's task rows at zero hours (#1950). Never copies minutes,
  // never writes an entry and never submits — the user keys the hours (seed-then-correct).
  async function handleCopyLastWeek() {
    setCopying(true);
    // Clear first so an identical result message is a fresh insertion the live region announces.
    setCopyNote('');
    try {
      const prev = await fetchWeek(addDaysIso(monday, -7));
      const toAdd = rowsToCopy(prev.results, new Set(rows.map(rowKeyOf)));
      if (toAdd.length === 0) {
        setCopyNote(
          prev.results.length === 0
            ? 'No rows last week to copy.'
            : 'This week already has all of last week\u2019s rows.',
        );
        return;
      }
      setExtraTasks((cur) => [
        ...cur,
        ...toAdd.filter((t) => !cur.some((c) => rowKeyOf(c) === rowKeyOf(t))),
      ]);
      setCopyNote(
        `Added ${toAdd.length} ${toAdd.length === 1 ? 'row' : 'rows'} from last week, with no hours.`,
      );
    } catch {
      toast.error('Could not load last week. Please try again.');
    } finally {
      setCopying(false);
    }
  }

  // Fill-across issues several writes on one shared mutation. Per-`mutate` callbacks only fire
  // for the latest call, so earlier rejections would revert silently; and concurrent calls
  // snapshot each other's optimistic state, so one failure's rollback could undo a sibling's
  // success. Awaiting each write in turn via `mutateAsync` keeps every call's own error and
  // rollback scoped to its own cell.
  //
  // The loop stops at the first non-client failure (network / 5xx): the hook already toasted
  // once, and the remaining writes would only fail and toast again. A 4xx is per-cell, so the
  // loop carries on. Results are dropped once the displayed week changes, so a stale loop can
  // never repaint old-week errors that reappear when the user steps back.
  async function handleFillAcross(row: TimesheetRow) {
    if (fillingRef.current.has(rowKeyOf(row))) return;
    fillingRef.current.add(rowKeyOf(row));
    setFillingTaskIds(new Set(fillingRef.current));
    const loopMonday = monday;
    try {
      for (const w of fillAcrossWrites(row, days)) {
        if (mondayRef.current !== loopMonday) return;
        const cellKey = cellKeyOf(row, w.date);
        clearCellError(cellKey);
        try {
          await cellMutation.mutateAsync({
            meta: rowMeta(row),
            date: w.date,
            minutes: w.minutes,
            entryId: cellAt(row, w.date).entryId,
            previousMinutes: cellAt(row, w.date).minutes,
          });
        } catch (err) {
          if (mondayRef.current !== loopMonday) return;
          if (!isClientRejection(err)) return;
          setCellErrors((prev) => ({ ...prev, [cellKey]: rejectionMessage(err) }));
        }
      }
    } finally {
      fillingRef.current.delete(rowKeyOf(row));
      setFillingTaskIds(new Set(fillingRef.current));
    }
  }

  // Every open assigned task as a row, for a week the scheduled-this-week filter left empty.
  function handleFillFromAssignments() {
    const metas = assignedTasks(openTasks).map(myWorkTaskMeta);
    const toAdd = metas.filter((m) => !existingTaskIds.has(m.taskId));
    setCopyNote(
      toAdd.length === 0
        ? 'Nothing is assigned to you to fill from.'
        : `Added ${toAdd.length} ${toAdd.length === 1 ? 'row' : 'rows'} from your assignments, with no hours.`,
    );
    setExtraTasks((cur) => [
      ...cur,
      ...toAdd.filter((t) => !cur.some((c) => rowKeyOf(c) === rowKeyOf(t))),
    ]);
  }

  function handleAddTask(meta: CellTaskMeta) {
    setExtraTasks((prev) =>
      prev.some((t) => rowKeyOf(t) === rowKeyOf(meta)) ? prev : [...prev, meta],
    );
  }

  // The banner takes the toolbar row, so chrome stays at three rows (Pass 3).
  const bannerButton = `inline-flex min-h-[44px] items-center rounded-lg border border-current px-3 text-sm font-medium hover:bg-p1-surface-2 aria-disabled:cursor-default aria-disabled:text-p1-text-2 aria-disabled:hover:bg-transparent max-md:min-h-[52px] ${FOCUS_RING}`;
  let banner: ReactNode = null;
  if (returned) {
    banner = (
      <Banner
        tone="info"
        row="toolbar"
        data-testid="timesheet-banner-returned"
        action={
          <button
            key="resubmit"
            ref={bannerActionRef}
            type="button"
            className={bannerButton}
            {...submitProps}
          >
            Resubmit
          </button>
        }
      >
        <strong className="font-semibold">Returned by your manager.</strong>{' '}
        {returnReason ? <>&ldquo;{returnReason}&rdquo; </> : null}
        Correct your hours, then resubmit.
        {submitFailed && (
          <>
            {' '}
            <strong className="font-semibold" data-testid="timesheet-resubmit-failed">
              <span aria-hidden="true">◆ </span>Not resubmitted.
            </strong>{' '}
            Your hours are saved; try again.
          </>
        )}
      </Banner>
    );
  } else if (submitFailed) {
    banner = (
      <Banner
        tone="risk"
        row="toolbar"
        data-testid="timesheet-banner-error"
        action={
          <button
            key="retry"
            ref={bannerActionRef}
            type="button"
            className={bannerButton}
            {...submitProps}
          >
            Retry
          </button>
        }
      >
        Week wasn&rsquo;t submitted. Your hours are saved; try again.
      </Banner>
    );
  } else if (status === 'submitted') {
    banner = (
      <Banner
        tone="info"
        row="toolbar"
        data-testid="timesheet-banner-submitted"
        action={
          // Its own key: Resubmit must not turn into Withdraw under a second Enter.
          <button
            key="withdraw"
            type="button"
            className={bannerButton}
            disabled={submitMutation.isPending}
            onClick={() => submitMutation.mutate(false)}
          >
            Withdraw
          </button>
        }
      >
        <span ref={submittedRef} tabIndex={-1} className={`rounded-sm ${FOCUS_RING}`}>
          Submitted, waiting for your manager. Submitting doesn&rsquo;t lock your time until it is
          approved: withdraw to correct it.
        </span>
      </Banner>
    );
  }

  const toolbar = !submitted ? (
    <Button
      variant="secondary"
      size="sm"
      className={PAGE_BUTTON}
      onClick={() => void handleCopyLastWeek()}
      disabled={copying || isLoading || data === undefined}
    >
      Copy last week&rsquo;s rows
    </Button>
  ) : undefined;

  const header = (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <PageTitle description="Review and submit your logged time across every project.">
          Timesheet
        </PageTitle>
        <div className="flex items-center gap-3">
          <div className="text-right">
            <div className="text-xs uppercase tracking-wide text-p1-text-2">Week total</div>
            <div className="font-semibold tabular-nums text-p1-text-1">
              {formatMinutesAsHm(weekTotal)}
            </div>
            {weekJira > 0 && (
              <div className="text-xs text-p1-text-2" data-testid="timesheet-week-jira">
                {jiraShare(weekJira, weekTotal)}
              </div>
            )}
          </div>
          <LogTimeButton />
          {!submitted && !returned && (
            <Button
              variant="primary"
              className={`${PAGE_BUTTON} ${HELD_BUTTON}`}
              // With only an unanswered cell typed, it stays pressable to go to that cell.
              disabled={weekTotal === 0 && !question}
              {...submitProps}
            >
              Submit week
            </Button>
          )}
        </div>
      </div>
      {held && (
        <p
          id={holdId}
          data-testid="timesheet-submit-hold"
          className={holdNote ? 'text-right text-xs text-p1-text-2' : 'sr-only'}
        >
          {holdNote || questionHold}
        </p>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        {/* The stepper is the sole week-navigation affordance, so the glyph buttons meet
            the ≥44px touch target even though the surface is desktop-dense (web-rule). */}
        <div className="inline-flex items-center rounded-control border border-neutral-border bg-neutral-surface">
          <button
            type="button"
            aria-label={phone ? 'Previous day' : 'Previous week'}
            onClick={() => (phone ? stepDay(-1) : stepWeek(-1))}
            className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center text-neutral-text-secondary hover:text-neutral-text-primary focus:outline-none focus:ring-2 focus:ring-inset focus:ring-brand-primary"
          >
            ‹
          </button>
          <span className="min-w-[10rem] px-2 text-center text-sm font-medium tabular-nums text-neutral-text-primary">
            {phone
              ? formatDayLabel(days[dayIdx].date, days[dayIdx].isToday)
              : formatWeekRange(monday)}
          </span>
          <button
            type="button"
            aria-label={phone ? 'Next day' : 'Next week'}
            onClick={() => (phone ? stepDay(1) : stepWeek(1))}
            className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center text-neutral-text-secondary hover:text-neutral-text-primary focus:outline-none focus:ring-2 focus:ring-inset focus:ring-brand-primary"
          >
            ›
          </button>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {/* Hours keyed offline wait in this device's outbox and send on reconnect, a reload
              or a closed tab included. A pill only: no banner, no extra chrome row. */}
          {(!online || waiting > 0) && (
            <span
              role="status"
              data-testid="timesheet-offline-pill"
              className="inline-flex h-[22px] items-center gap-1.5 rounded-full border border-p1-hairline bg-p1-surface-2 px-2 text-xs font-medium text-p1-text-2"
            >
              <span aria-hidden="true">●</span>
              {online ? 'Waiting to sync' : 'Offline: hours saved on this device'}
              {waiting > 0 && ` · ${waiting}`}
            </span>
          )}
          <TimesheetStateTrack status={status} />
        </div>
      </div>
    </div>
  );

  return (
    <PageFrame
      width="contained"
      header={header}
      toolbar={toolbar}
      toolbarOverride={banner ?? undefined}
    >
      {/* Always rendered: a live region that goes display:none -> visible is often not
          announced, so it stays in the layout (visually hidden while empty). */}
      <p
        role="status"
        aria-live="polite"
        data-testid="timesheet-copy-note"
        className={copyNote ? 'mb-3 text-xs text-neutral-text-secondary' : 'sr-only'}
      >
        {copyNote}
      </p>

      {(savedAt != null || offlineWithoutCopy) && <OfflineCopyNote savedAt={savedAt ?? null} />}

      {approved && (
        <p className="mb-3 text-xs text-neutral-text-secondary">
          This week is approved and read-only. A correction goes to your manager.
        </p>
      )}

      <ExternalTimeNotice external={data?.external} weekStatus={status} />

      {/* Body */}
      {isLoading || (online && assignments.isLoading) ? (
        <div
          role="status"
          className="h-64 motion-safe:animate-pulse rounded-card border border-neutral-border bg-neutral-surface-raised"
          aria-label="Loading timesheet"
        />
      ) : isError ||
        // No rows + an incomplete assignment list is NOT "nothing assigned": the tasks may
        // be in the part that failed to load, so show the error, never the empty state.
        (rows.length === 0 && assignmentsIncomplete) ? (
        <div className="rounded-card border border-semantic-critical/30 bg-semantic-critical-bg p-4 text-sm">
          <p className="mb-2 text-neutral-text-primary">Couldn&rsquo;t load your timesheet.</p>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => {
              void refetch();
              if (assignments.isError || assignments.data?.partial) void assignments.refetch();
            }}
          >
            Retry
          </Button>
        </div>
      ) : rows.length === 0 ? (
        // Reserved for the one case it is true (#4766): nothing assigned and nothing logged
        // this week. Assigned tasks with no entries are rows of zeros above, never this.
        <EmptyState
          variant="page"
          title={emptyTitle}
          description="Your open tasks scheduled this week appear here as rows, ready for your hours. Fill from assignments adds every open task assigned to you, or copy last week's rows."
          actions={[
            <Button
              key="fill"
              variant="primary"
              className={PAGE_BUTTON}
              onClick={handleFillFromAssignments}
            >
              Fill from assignments
            </Button>,
            <Button
              key="copy"
              variant="secondary"
              className={PAGE_BUTTON}
              onClick={() => void handleCopyLastWeek()}
              disabled={copying || data === undefined}
            >
              Copy last week
            </Button>,
          ]}
          className="rounded-card border border-neutral-border bg-neutral-surface"
        />
      ) : (
        <>
          {/* The assignment list is incomplete (a later page failed, or the page cap was
              hit): say so, so a missing row is never read as "not assigned" (#4766). */}
          {(assignments.data?.partial || (assignments.isError && rows.length > 0)) && (
            <p
              data-testid="timesheet-partial-assignments"
              className="mb-3 rounded-card border border-semantic-at-risk/30 bg-semantic-at-risk-bg px-3 py-2 text-xs text-neutral-text-primary"
            >
              Some of your assigned tasks couldn&rsquo;t be loaded, so they may be missing from this
              grid. Time you&rsquo;ve logged is all shown.
            </p>
          )}
          {phone ? (
            <TimesheetDayList
              rows={rows}
              day={days[dayIdx]}
              dayTotal={dayTotals[days[dayIdx].date] ?? 0}
              existingTaskIds={existingTaskIds}
              submitted={submitted}
              approved={approved}
              cellErrors={shownErrors}
              unanswered={unanswered}
              onUnanswered={noteUnanswered}
              onCellSave={handleCellSave}
              onOpenCell={toggleCell}
              openCell={openCellKey}
              onAddTask={handleAddTask}
            />
          ) : (
            <TimesheetGrid
              rows={rows}
              days={days}
              dayTotals={dayTotals}
              weekTotal={weekTotal}
              existingTaskIds={existingTaskIds}
              submitted={submitted}
              approved={approved}
              cellErrors={shownErrors}
              unanswered={unanswered}
              onUnanswered={noteUnanswered}
              fillingTaskIds={fillingTaskIds}
              onCellSave={handleCellSave}
              onOpenCell={toggleCell}
              openCell={openCellKey}
              onAddTask={handleAddTask}
              onFillAcross={(row) => void handleFillAcross(row)}
            />
          )}
        </>
      )}
      {openCell && openRow && (
        <EntryList
          key={openCellKey}
          meta={rowMeta(openRow)}
          date={openCell.date}
          entries={cellAt(openRow, openCell.date).entries}
          locked={approved ? 'approved' : submitted ? 'submitted' : undefined}
          canAdd={!openRow.external && !isNonProjectRow(openRow)}
          timerLimit={data?.timer_max_minutes}
          anchorRef={openCellRef}
          onClose={() => setOpenCell(null)}
        />
      )}
    </PageFrame>
  );
}
