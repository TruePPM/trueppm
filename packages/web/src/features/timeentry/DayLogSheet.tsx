import { useEffect, useId, useMemo, useRef, useState, type MouseEvent } from 'react';
import { Link } from 'react-router';
import { SearchIcon, XMarkIcon } from '@/components/Icons';
import { FOCUS_RING } from '@/components/page2/classes';
import { toast } from '@/components/Toast';
import { BottomSheet } from '@/components/ui/BottomSheet';
import { useSavedMyWork } from '@/features/pwa/useMyWorkWithOfflineSnapshot';
import { SUBMIT_NEEDS_CONNECTION, unsentSubmitHold } from '@/features/timesheet/queuedTime';
import { mondayOf, submissionStatus } from '@/features/timesheet/weekModel';
import { useCreateTimeEntry, type LoggedTimeEntry } from '@/hooks/useCreateTimeEntry';
import { useMyWork, type MyWorkTask } from '@/hooks/useMyWork';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';
import { useRecentTasks } from '@/hooks/useRecentTasks';
import { useDeleteTimeEntry, type DeleteTimeEntryVars } from '@/hooks/useTimeEntry';
import { useTimesheetAssignments } from '@/hooks/useTimesheetAssignments';
import { useSubmitWeek, useWeekTimesheet } from '@/hooks/useWeekTimesheet';
import { fmtUtcParts } from '@/lib/formatUtcDate';
import { localTodayIso, localYesterdayIso } from '@/lib/localDate';
import { whenOnline } from '@/lib/offlineUndo';
import { formatMinutesAsHm } from '@/lib/parseHours';
import { entryIdFromPlaceholder, isOutboxPlaceholderId, useOutboxStore } from '@/lib/pwa/outbox';
import { isNetworkFailure } from '@/lib/pwa/pwaStore';
import { describeWriteRefusal } from '@/lib/writeRefusal';
import {
  buildEntries,
  firstUnreadable,
  lastWorkingDayReached,
  loggableTasks,
  stepMinutes,
  waitingTaskIds,
  whyListed,
  type DayChoice,
} from './dayLogModel';
import type { LogTimeCloseReason } from './LogTimeForm';
import { EntryList } from './EntryList';
import { ExternalTimeLines, ExternalTimeNotice } from './ExternalTimeRow';
import {
  inBothPlaces,
  jiraLines,
  jiraMinutes,
  jiraShare,
  useExternalTimeRefresh,
} from './externalTime';
import { LogTimePopover } from './LogTimePopover';
import { TimeField } from './TimeField';
import { useTimeEditStore, type LogTimeTask } from './timeEditStore';

/** How far back "Last 1:30" can reach: the most recent tasks the server will list. */
const RECENT_LIMIT = 50;

/** Where focus returns after the form opened by "Another task…". Task ids are UUIDs. */
const ANOTHER = 'another';

const STEP = `inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-lg border border-p1-hairline bg-p1-surface-1 text-lg text-p1-text-1 hover:bg-p1-surface-2 aria-disabled:cursor-default aria-disabled:text-p1-text-3 aria-disabled:hover:bg-p1-surface-1 ${FOCUS_RING}`;
// `aria-disabled`, never `disabled`: the button keeps focus while a request runs (rule 486).
const PRIMARY = `h-11 w-full shrink-0 rounded-md bg-p1-brand px-4 text-sm font-medium text-p1-on-brand hover:bg-p1-brand-hover aria-disabled:cursor-default aria-disabled:bg-p1-surface-3 aria-disabled:text-p1-text-2 ${FOCUS_RING}`;
const SECONDARY = `h-11 w-full shrink-0 rounded-md border border-p1-hairline-strong bg-p1-surface-1 px-3 text-sm text-p1-text-1 hover:bg-p1-surface-2 aria-disabled:cursor-default aria-disabled:text-p1-text-3 aria-disabled:hover:bg-p1-surface-1 ${FOCUS_RING}`;

const shortDate = (iso: string) =>
  fmtUtcParts(new Date(`${iso}T00:00:00Z`), { month: 'short', day: 'numeric' });

const logTaskOf = (task: MyWorkTask): LogTimeTask => ({
  id: task.id,
  name: task.name,
  ref: task.qualified_id ?? task.short_id_display ?? null,
  projectId: task.project_id,
  projectName: task.project_name,
});

/** `record` without `keys`. */
function without<T>(record: Record<string, T>, keys: string[]): Record<string, T> {
  return Object.fromEntries(Object.entries(record).filter(([key]) => !keys.includes(key)));
}

interface Saved {
  task: LogTimeTask;
  entry: LoggedTimeEntry;
}

interface Refusal {
  message: string;
  retryable: boolean;
}

/** The one confirmation for a Save, with an Undo that takes back all of it. */
function confirmSaved(saved: Saved[], remove: (vars: DeleteTimeEntryVars) => Promise<void>) {
  const hm = formatMinutesAsHm(saved.reduce((sum, s) => sum + s.entry.minutes, 0));
  const only = saved.length === 1 ? saved[0] : null;
  const what = only ? only.task.name : `${saved.length} tasks`;
  const onDevice = saved.map((s) => isOutboxPlaceholderId(s.entry.id));
  const message = onDevice.some(Boolean)
    ? `Saved ${hm} on this device for ${what}. It syncs when you’re back online.`
    : `Logged ${hm} ${only ? 'to' : 'on'} ${what}`;
  const undo = () =>
    void Promise.all(
      saved.map((s) =>
        remove({
          entryId: s.entry.id,
          entryDate: s.entry.entry_date,
          minutes: s.entry.minutes,
          taskId: s.task.id,
          taskName: s.task.name,
        }),
      ),
    ).then(
      () => toast.info(only ? 'Time entry removed.' : `${saved.length} time entries removed.`),
      // The hook has said so.
      () => undefined,
    );
  const edit = only && {
    label: 'Edit',
    onClick: () =>
      useTimeEditStore.getState().open({
        task: only.task,
        entry: {
          id: entryIdFromPlaceholder(only.entry.id),
          minutes: only.entry.minutes,
          date: only.entry.entry_date,
          note: only.entry.note,
          baseVersion: onDevice[0] ? null : only.entry.server_version,
        },
      }),
  };
  const offer = (onClick: () => void) =>
    toast.action(
      message,
      { label: 'Undo', ariaLabel: `Undo logging ${hm} ${only ? 'to' : 'on'} ${what}`, onClick },
      { variant: 'success', link: edit ?? undefined },
    );
  offer(whenOnline(undo, offer, onDevice.every(Boolean)));
}

interface DayRowProps {
  task: MyWorkTask;
  /** Name the project too, for a list that spans more than one. */
  showProject: boolean;
  why: string;
  day: DayChoice;
  /** Minutes already logged on the chosen day, timers included; null while not known. */
  logged: number | null;
  /** The time last logged on this task. */
  lastMinutes: number | undefined;
  /** Some of `logged` is on this device and still to be sent. */
  waiting: boolean;
  /** How much of `logged` is read from Jira. */
  jira: number;
  /** Time on this task and day both here and in Jira, and the way to the entries. */
  both: { here: number; jira: number } | null;
  onReview: () => void;
  text: string;
  refusal: string | undefined;
  onText: (value: string) => void;
  onOpen: () => void;
  openRef: (node: HTMLButtonElement | null) => void;
  fieldRef: (node: HTMLInputElement | null) => void;
}

/** One task of the day: what is on it already, and the time to add. */
function DayRow({
  task,
  showProject,
  why,
  day,
  logged,
  lastMinutes,
  waiting,
  jira,
  both,
  onReview,
  text,
  refusal,
  onText,
  onOpen,
  openRef,
  fieldRef,
}: DayRowProps) {
  const refusalId = useId();
  const down = stepMinutes(text, -1);
  const up = stepMinutes(text, 1);
  const last = !logged && lastMinutes ? formatMinutesAsHm(lastMinutes) : null;
  const nothing = logged === 0 ? `Nothing ${day}` : null;

  const stepper = (next: number | null, verb: string, glyph: string, gap: string) => (
    <button
      type="button"
      aria-label={`${verb} hours on ${task.name}`}
      aria-disabled={next === null || undefined}
      onClick={() => next !== null && onText(formatMinutesAsHm(next))}
      className={`${STEP} ${gap}`}
    >
      <span aria-hidden="true">{glyph}</span>
    </button>
  );

  return (
    <li className="py-2" data-testid={`daylog-row-${task.id}`}>
      <div className="flex items-start gap-3">
        {/* The name opens the single form, which is also where the timer is. */}
        <button
          ref={openRef}
          type="button"
          aria-haspopup="dialog"
          onClick={onOpen}
          className={`flex min-h-[44px] min-w-0 flex-1 flex-col justify-center rounded-md text-left ${FOCUS_RING}`}
        >
          <span
            className="line-clamp-2 w-full break-words text-sm text-p1-text-1"
            title={task.name}
          >
            {task.name}
          </span>
          {showProject && (
            <span className="w-full truncate text-xs text-p1-text-2" title={task.project_name}>
              {task.project_name}
            </span>
          )}
        </button>
        <div className="max-w-[12.5rem] shrink-0">
          <TimeField
            ref={fieldRef}
            compact
            hideLabel
            label={`Time on ${task.name}`}
            placeholder="0:00"
            value={text}
            onChange={onText}
            onFocus={(event) => event.currentTarget.select()}
            aria-describedby={refusal ? refusalId : undefined}
            before={stepper(down, 'Decrease', '−', 'mr-1')}
            after={stepper(up, 'Increase', '+', 'ml-1')}
          />
        </div>
      </div>
      {last ? (
        <button
          type="button"
          onClick={() => onText(last)}
          className={`flex min-h-[44px] items-start rounded-md text-left text-xs text-p1-text-2 ${FOCUS_RING}`}
        >
          <span>
            {nothing ?? why} ·{' '}
            <span className={text === last ? 'font-semibold text-p1-text-1' : 'underline'}>
              Last {last}
            </span>
            <span className="sr-only">, fill it in for {task.name}</span>
          </span>
        </button>
      ) : (
        <p className="text-xs text-p1-text-2">
          {logged ? (
            <>
              <strong className="font-semibold">
                {formatMinutesAsHm(logged)} logged {day}
                {jira > 0 && `, ${jiraShare(jira, logged)}`}
              </strong>{' '}
              · {why}
            </>
          ) : nothing ? (
            `${nothing} · ${why}`
          ) : (
            why
          )}
          {waiting && ' · Waiting to sync'}
        </p>
      )}
      {both && (
        <button
          type="button"
          aria-haspopup="dialog"
          onClick={onReview}
          className={`flex min-h-[44px] items-center rounded-md text-left text-xs text-p1-risk-text underline underline-offset-2 ${FOCUS_RING}`}
        >
          <span aria-hidden="true">◆&nbsp;</span>
          {formatMinutesAsHm(both.here)} here and {formatMinutesAsHm(both.jira)} in Jira
          <span className="sr-only">. Review {task.name}</span>
        </button>
      )}
      {refusal && (
        <p id={refusalId} role="alert" className="mt-1 text-sm text-p1-risk-text">
          {task.name}: {refusal}
        </p>
      )}
    </li>
  );
}

export interface DayLogSheetProps {
  /** `restoreFocus` is false when the close navigates away (the timesheet link). */
  onClose: (restoreFocus: boolean) => void;
}

/**
 * The phone's whole-day list (ADR-1810 §1, #3358), opened by the bottom bar's Log button
 * and mounted only while open: the tasks due today or overdue and those in progress, a
 * typed or stepped time on each, and one Save. From the last working day of a week it also
 * offers to submit that week. A task's name, or "Another task…", opens the single form over
 * it; what was typed in the list is kept meanwhile.
 *
 * The list is read with the timesheet's bounded `?open=1` page walk: My Work is ordered by
 * group, so an in-progress task due later can sit past the first page. "Due today" is the
 * server's `group === 'today'` bucket, not a client date comparison. Offline with no walked
 * list, the My Work pages already loaded are used, and after an offline restart the copy My
 * Work saved on this device.
 *
 * Writes go through `useCreateTimeEntry`, so offline every row lands in the device's queue.
 * A refused row stays with the server's reason, and its retry keeps the refused date.
 */
export function DayLogSheet({ onClose }: DayLogSheetProps) {
  const headingId = useId();
  const online = useOnlineStatus();
  const open = useTimesheetAssignments();
  // Never fetches: only what My Work has already loaded, for when the walk cannot run.
  const myWork = useMyWork({ enabled: false });
  const recent = useRecentTasks({ limit: RECENT_LIMIT });
  const create = useCreateTimeEntry({ toasts: false });
  const remove = useDeleteTimeEntry();
  const outbox = useOutboxStore((s) => s.entries);

  const [day, setDay] = useState<DayChoice>('today');
  // The date of a refused write, so its retry lands on that day even after midnight.
  const [retryDate, setRetryDate] = useState<string | null>(null);
  const [texts, setTexts] = useState<Record<string, string>>({});
  const [refusals, setRefusals] = useState<Record<string, Refusal>>({});
  // Save was pressed while a field could not be read.
  const [hinted, setHinted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [announcement, setAnnouncement] = useState('');
  const [single, setSingle] = useState<{ key: string; task?: LogTimeTask } | null>(null);
  /** The task whose entries are listed, to delete one also in Jira. */
  const [reviewing, setReviewing] = useState<string | null>(null);
  const noAnchor = useRef<HTMLElement>(null);

  const [opener] = useState(() => document.activeElement as HTMLElement | null);
  const mounted = useRef(true);
  const savingRef = useRef(false);
  // Set while the sheet goes away for a reason that must not pull focus back to the opener.
  const leaving = useRef(false);
  const returnTo = useRef<string | null>(null);
  const openers = useRef(new Map<string, HTMLButtonElement>());
  const fields = useRef(new Map<string, HTMLInputElement>());

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // Back from the single form or the entry list: focus the row it was opened from.
  useEffect(() => {
    if (single || reviewing || returnTo.current === null) return;
    openers.current.get(returnTo.current)?.focus();
    returnTo.current = null;
  }, [single, reviewing]);

  const walked = open.data?.tasks;
  const unreachable = open.fetchStatus === 'paused' || open.isError;
  // Tolerate an unexpected payload (`p?.results`): the sheet opens from every phone route.
  const cached = useMemo(
    () => (myWork.data?.pages ?? []).flatMap((p) => p?.results ?? []),
    [myWork.data],
  );
  const usingCache = walked === undefined && unreachable && cached.length > 0;
  // After an offline restart memory is empty; the device copy My Work saved is not.
  const wantsSaved =
    walked === undefined &&
    cached.length === 0 &&
    (!online || open.fetchStatus === 'paused' || isNetworkFailure(open.error));
  const saved = useSavedMyWork(wantsSaved);
  const savedRows = useMemo(
    () => (saved.snapshot?.data.pages ?? []).flatMap((p) => p?.results ?? []),
    [saved.snapshot],
  );
  const usingSaved = wantsSaved && savedRows.length > 0;
  const source = walked ?? (usingCache ? cached : usingSaved ? savedRows : undefined);
  // Not yet known: the read is in flight, or the device copy has not answered.
  const pending = source === undefined && (!unreachable || (wantsSaved && !saved.checked));
  const tasks = useMemo(() => loggableTasks(source ?? []), [source]);
  const incomplete = usingCache || usingSaved || open.data?.partial === true;
  const showProject = new Set(tasks.map((t) => t.project_id)).size > 1;

  const today = localTodayIso();
  const date = retryDate ?? (day === 'today' ? today : localYesterdayIso());
  const monday = mondayOf(date);
  // Time that was refused or never sent is not logged, so it is not in these figures.
  const week = useWeekTimesheet(monday, { unsent: false });
  const thisWeek = useWeekTimesheet(mondayOf(today), { unsent: false });
  const submitWeek = useSubmitWeek(monday);
  const status = submissionStatus(week.data?.submission);
  const approved = status === 'approved';
  useExternalTimeRefresh(thisWeek.data?.external);
  const weekResults = week.data?.results ?? [];
  /** The project time on one task on the chosen day, from both places. */
  const entriesOn = (taskId: string) =>
    weekResults.filter(
      (e) => e.task === taskId && e.entry_date === date && (e.category ?? 'task') === 'task',
    );

  const lastMinutes = useMemo(
    () => new Map((recent.data ?? []).map((t) => [t.task, t.last_minutes])),
    [recent.data],
  );
  const waiting = useMemo(() => waitingTaskIds(outbox, date), [outbox, date]);
  const loggedOn = (taskId: string): number | null => {
    if (!week.data) return null;
    const minutes = week.data.totals?.by_cell[`${taskId}|${date}`] ?? 0;
    // Out of reach with no copy here, only what is queued is known: none is not "nothing".
    return minutes === 0 && week.offlineWithoutCopy ? null : minutes;
  };

  const taskIds = tasks.map((t) => t.id);
  const entries = buildEntries(taskIds, texts);
  const blockedId = firstUnreadable(taskIds, texts);
  const blockedTask = tasks.find((t) => t.id === blockedId);
  const total = formatMinutesAsHm(entries.reduce((sum, e) => sum + e.minutes, 0));

  const weekMinutes = week.data?.totals?.week_minutes ?? 0;
  const weekJira = jiraMinutes(weekResults);
  const offerSubmit =
    (status === 'draft' || status === 'returned') &&
    !week.offlineWithoutCopy &&
    weekMinutes > 0 &&
    lastWorkingDayReached(monday, today);
  // Submitting now would leave out anything not on the server yet.
  const submitHeld = !online
    ? SUBMIT_NEEDS_CONNECTION
    : entries.length > 0 || blockedId !== undefined
      ? 'Save what you typed before submitting.'
      : unsentSubmitHold(outbox, monday);

  // The Submit button goes once the week is submitted, so focus follows the press to the
  // line that replaces it, and back to the button if the server refuses.
  const submitPressed = useRef(false);
  const submitRef = useRef<HTMLButtonElement>(null);
  const submittedRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (!submitPressed.current) return;
    if (submitWeek.isError) submitRef.current?.focus();
    else if (status === 'submitted') submittedRef.current?.focus();
    if (submitWeek.isError || submitWeek.isSuccess) submitPressed.current = false;
  }, [status, submitWeek.isError, submitWeek.isSuccess]);

  function close(restoreFocus: boolean) {
    leaving.current = !restoreFocus;
    onClose(restoreFocus);
  }

  function openForm(key: string, task?: LogTimeTask) {
    // A Save that finishes closes the sheet, and would take the form with it.
    if (savingRef.current) return;
    leaving.current = true;
    setSingle({ key, task });
  }

  function openReview(taskId: string) {
    if (savingRef.current) return;
    leaving.current = true;
    setReviewing(taskId);
  }

  function finishReview(reason?: 'navigate') {
    if (reason === 'navigate') {
      close(false);
      return;
    }
    leaving.current = false;
    returnTo.current = reviewing;
    setReviewing(null);
  }

  function finishForm(reason: LogTimeCloseReason) {
    if (reason === 'timer') close(true);
    else if (reason === 'navigate') close(false);
    else {
      leaving.current = false;
      returnTo.current = single?.key ?? null;
      setSingle(null);
    }
  }

  function setText(taskId: string, value: string) {
    setTexts((current) => ({ ...current, [taskId]: value }));
    setRefusals((current) => without(current, [taskId]));
    setHinted(false);
  }

  function chooseDay(next: DayChoice) {
    setDay(next);
    setRetryDate(null);
    setRefusals({});
    // Typed time is kept; Save names the day, and so does this.
    setAnnouncement(`Logging for ${next}.`);
  }

  async function save() {
    if (savingRef.current || approved) return;
    if (blockedId !== undefined) {
      setHinted(true);
      fields.current.get(blockedId)?.focus();
      return;
    }
    const sending = entries.flatMap(({ taskId, minutes }) => {
      const task = tasks.find((t) => t.id === taskId);
      return task ? [{ task: logTaskOf(task), minutes }] : [];
    });
    if (sending.length === 0) return;
    const entryDate = date;
    savingRef.current = true;
    setSaving(true);
    setRefusals({});
    const results = await Promise.allSettled(
      sending.map(({ task, minutes }) =>
        create.mutateAsync({
          taskId: task.id,
          taskName: task.name,
          taskShortId: task.ref ?? undefined,
          projectId: task.projectId ?? undefined,
          projectName: task.projectName ?? undefined,
          minutes,
          entryDate,
        }),
      ),
    );
    savingRef.current = false;
    setSaving(false);
    const done: Saved[] = [];
    const failed: (Refusal & { task: LogTimeTask; minutes: number })[] = [];
    results.forEach((result, i) => {
      if (result.status === 'fulfilled') {
        done.push({ task: sending[i].task, entry: result.value });
        return;
      }
      const refusal = describeWriteRefusal(result.reason, 'Could not log time.');
      failed.push({
        ...sending[i],
        message: refusal?.message ?? 'Could not log time.',
        retryable: refusal?.retryable ?? true,
      });
    });
    if (done.length > 0) confirmSaved(done, remove.mutateAsync);
    if (!mounted.current) {
      // Closed while the writes ran: nothing is left to show a refusal beside.
      failed.forEach((f) => toast.error(`${f.task.name}: ${f.message}`));
      return;
    }
    if (failed.length === 0) {
      close(true);
      return;
    }
    // The saved rows empty, so Save again sends only the refused ones.
    setTexts((current) =>
      without(
        current,
        done.map((d) => d.task.id),
      ),
    );
    setRefusals(Object.fromEntries(failed.map((f) => [f.task.id, f])));
    setRetryDate(entryDate);
    fields.current.get(failed[0].task.id)?.focus();
  }

  const openTimesheet = (event: MouseEvent) => {
    // A new tab leaves this page, and the list, where they are.
    if (event.metaKey || event.ctrlKey || event.shiftKey) return;
    close(false);
  };

  // One sheet at a time. Typed time stays here, and the list comes back when the form goes.
  if (single) return <LogTimePopover task={single.task} date={date} onClose={finishForm} />;
  const reviewed = tasks.find((t) => t.id === reviewing);
  if (reviewed) {
    return (
      <EntryList
        meta={{
          taskId: reviewed.id,
          taskShortId: logTaskOf(reviewed).ref ?? '',
          taskName: reviewed.name,
          projectId: reviewed.project_id,
          projectCode: '',
          projectName: reviewed.project_name,
        }}
        date={date}
        entries={entriesOn(reviewed.id)}
        locked={approved ? 'approved' : status === 'submitted' ? 'submitted' : undefined}
        canAdd
        timerLimit={week.data?.timer_max_minutes}
        anchorRef={noAnchor}
        onClose={finishReview}
      />
    );
  }

  return (
    <BottomSheet
      isOpen
      onClose={() => close(true)}
      titleId={headingId}
      mobileOnly={false}
      returnFocusTo={() => (leaving.current ? null : opener)}
    >
      <div className="flex flex-col gap-3 px-4 pb-[max(16px,env(safe-area-inset-bottom))]">
        <div className="-mr-2 flex items-center justify-between gap-3">
          <h2 id={headingId} className="text-base font-semibold text-p1-text-1">
            Log time
          </h2>
          <button
            type="button"
            onClick={() => close(true)}
            aria-label="Close"
            className={`inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-p1-text-2 hover:bg-p1-surface-2 ${FOCUS_RING}`}
          >
            <XMarkIcon aria-hidden="true" className="h-4 w-4" />
          </button>
        </div>

        <fieldset>
          <legend className="sr-only">Day to log</legend>
          <div className="inline-flex overflow-hidden rounded-md border border-p1-hairline-strong">
            {(['today', 'yesterday'] as const).map((value) => (
              <label
                key={value}
                className="relative flex h-11 cursor-pointer items-center px-4 text-sm text-p1-text-1 has-[:checked]:bg-p1-surface-3 has-[:checked]:font-semibold has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-inset has-[:focus-visible]:ring-p1-focus"
              >
                <input
                  type="radio"
                  name={`${headingId}-day`}
                  value={value}
                  checked={day === value}
                  onChange={() => chooseDay(value)}
                  className="sr-only"
                />
                {value === 'today' ? 'Today' : 'Yesterday'}
              </label>
            ))}
          </div>
        </fieldset>

        <div>
          {pending ? (
            <div role="status" className="flex flex-col gap-2" data-testid="daylog-loading">
              <span className="sr-only">Loading your tasks…</span>
              {[0, 1, 2].map((i) => (
                <div
                  key={i}
                  aria-hidden="true"
                  className="h-11 rounded-md bg-p1-surface-2 motion-safe:animate-pulse"
                />
              ))}
            </div>
          ) : source === undefined ? (
            <p className="text-sm text-p1-text-2">Could not load your tasks.</p>
          ) : tasks.length === 0 ? (
            <p className="text-sm text-p1-text-2" data-testid="daylog-empty">
              {incomplete
                ? 'No task due today or in progress is in the part of your list that loaded.'
                : 'Nothing is due today or in progress.'}
            </p>
          ) : (
            <ul className="divide-y divide-p1-hairline border-y border-p1-hairline">
              {tasks.map((t) => (
                <DayRow
                  key={t.id}
                  task={t}
                  showProject={showProject}
                  why={whyListed(t, today)}
                  day={day}
                  logged={loggedOn(t.id)}
                  lastMinutes={lastMinutes.get(t.id)}
                  waiting={waiting.has(t.id)}
                  jira={jiraMinutes(entriesOn(t.id))}
                  both={inBothPlaces(entriesOn(t.id))}
                  onReview={() => openReview(t.id)}
                  text={texts[t.id] ?? ''}
                  refusal={refusals[t.id]?.message}
                  onText={(value) => setText(t.id, value)}
                  onOpen={() => openForm(t.id, logTaskOf(t))}
                  openRef={(node) => {
                    if (node) openers.current.set(t.id, node);
                    else openers.current.delete(t.id);
                  }}
                  fieldRef={(node) => {
                    if (node) fields.current.set(t.id, node);
                    else fields.current.delete(t.id);
                  }}
                />
              ))}
            </ul>
          )}

          {!pending && <ExternalTimeLines lines={jiraLines(weekResults, date, new Set(taskIds))} />}

          {!pending && (
            <button
              ref={(node) => {
                if (node) openers.current.set(ANOTHER, node);
                else openers.current.delete(ANOTHER);
              }}
              type="button"
              aria-haspopup="dialog"
              onClick={() => openForm(ANOTHER)}
              className={`flex h-11 w-full items-center gap-2 rounded-md text-left text-sm text-p1-text-1 hover:bg-p1-surface-2 ${FOCUS_RING}`}
            >
              <SearchIcon aria-hidden="true" className="h-4 w-4 shrink-0" />
              Another task…
            </button>
          )}
        </div>

        {incomplete && tasks.length > 0 && (
          <p className="text-xs text-p1-text-2" data-testid="daylog-partial">
            Some tasks may be missing from this list. The full timesheet has every task.
          </p>
        )}

        <ExternalTimeNotice external={week.data?.external} weekStatus={status} />

        <div className="flex items-center justify-between gap-3 border-t border-p1-hairline text-xs text-p1-text-2">
          <span data-testid="daylog-totals">
            {thisWeek.data?.totals && !thisWeek.offlineWithoutCopy && (
              <>
                Today{' '}
                <span className="font-mono tabular-nums">
                  {formatMinutesAsHm(thisWeek.data.totals.today_minutes)}
                </span>{' '}
                · week{' '}
                <span className="font-mono tabular-nums">
                  {formatMinutesAsHm(thisWeek.data.totals.week_minutes)}
                </span>
              </>
            )}
          </span>
          <Link
            to="/me/timesheet"
            onClick={openTimesheet}
            className={`inline-flex min-h-[44px] items-center rounded-md text-p1-brand hover:underline ${FOCUS_RING}`}
          >
            Open timesheet
          </Link>
        </div>

        {/* Transition announcements, apart from each row's own refusal (rule 372). */}
        <p role="status" className="sr-only">
          {announcement}
        </p>
        {/* Always mounted: a live region inserted with its text is not reliably announced. */}
        <div
          aria-live="polite"
          className="flex flex-col gap-2 text-sm text-p1-text-1 empty:sr-only"
        >
          {!online && (
            <p className="rounded-md bg-p1-surface-2 px-3 py-2" data-testid="daylog-offline">
              You’re offline. Time saves on this device and syncs when you reconnect, for up to 7
              days.
            </p>
          )}
          {approved && (
            <p id={`${headingId}-approved`} className="rounded-md bg-p1-surface-2 px-3 py-2">
              The week of {shortDate(monday)} is approved, so time can’t be added to it.
            </p>
          )}
          {hinted && blockedTask && (
            <p id={`${headingId}-blocked`} className="text-p1-risk-text">
              Check the time on {blockedTask.name} first.
            </p>
          )}
        </div>

        {tasks.length > 0 && (
          <>
            {Object.values(refusals).some((r) => r.retryable) && (
              <p className="text-sm text-p1-text-2">Save again to retry.</p>
            )}
            <button
              type="button"
              onClick={() => void save()}
              aria-disabled={saving || approved || blockedId !== undefined || entries.length === 0}
              aria-describedby={
                approved
                  ? `${headingId}-approved`
                  : hinted && blockedTask
                    ? `${headingId}-blocked`
                    : undefined
              }
              className={PRIMARY}
            >
              {saving
                ? 'Saving…'
                : entries.length === 0
                  ? 'Save'
                  : `Save ${entries.length} ${entries.length === 1 ? 'entry' : 'entries'} · ${total}${day === 'yesterday' ? ' for yesterday' : ''}`}
            </button>
          </>
        )}

        {offerSubmit && (
          <>
            <button
              ref={submitRef}
              type="button"
              onClick={() => {
                if (submitHeld !== null || submitWeek.isPending) return;
                submitPressed.current = true;
                submitWeek.mutate(true);
              }}
              aria-disabled={submitHeld !== null || submitWeek.isPending}
              aria-describedby={submitHeld ? `${headingId}-held` : undefined}
              className={SECONDARY}
            >
              {status === 'returned' ? 'Resubmit' : 'Submit'}{' '}
              {monday === mondayOf(today) ? 'week' : 'last week'} · {formatMinutesAsHm(weekMinutes)}
              {weekJira > 0 && `, ${jiraShare(weekJira, weekMinutes)}`}
            </button>
            {submitHeld && (
              <p id={`${headingId}-held`} className="text-xs text-p1-text-2">
                {submitHeld}
              </p>
            )}
          </>
        )}
        {status === 'submitted' && (
          <p
            ref={submittedRef}
            tabIndex={-1}
            className={`rounded-md text-xs text-p1-text-2 ${FOCUS_RING}`}
            data-testid="daylog-submitted"
          >
            The week of {shortDate(monday)} is submitted, waiting for approval.
          </p>
        )}
      </div>
    </BottomSheet>
  );
}
