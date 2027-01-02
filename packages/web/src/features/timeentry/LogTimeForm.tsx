import {
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type MouseEvent,
  type ReactNode,
} from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { AxiosError } from 'axios';
import { Link } from 'react-router';
import { BanIcon, ClockIcon } from '@/components/Icons';
import { FOCUS_RING } from '@/components/page2/classes';
import { toast } from '@/components/Toast';
import { useReportComposerDirty } from '@/features/schedule/ComposerDirtyContext';
import {
  addDaysIso,
  localTodayIso,
  mondayOf,
  submissionStatus,
} from '@/features/timesheet/weekModel';
import { useActiveTimer, useElapsedSeconds, type ActiveTimer } from '@/hooks/useActiveTimer';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { useCreateTimeEntry } from '@/hooks/useCreateTimeEntry';
import { useCurrentUser } from '@/hooks/useCurrentUser';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';
import { TIME_PRESETS, useDeleteTimeEntry } from '@/hooks/useTimeEntry';
import { useUserDateFormat } from '@/hooks/useUserDateFormat';
import { useWeekTimesheet } from '@/hooks/useWeekTimesheet';
import { formatElapsed } from '@/lib/formatElapsed';
import { fmtUtcParts } from '@/lib/formatUtcDate';
import { clearLastTask } from '@/lib/lastTask';
import { whenOnline } from '@/lib/offlineUndo';
import { formatMinutesAsHm, parseTypedTime } from '@/lib/parseHours';
import { editTime } from '@/lib/pwa/offlineWrites';
import {
  entryIdFromPlaceholder,
  isOutboxPlaceholderId,
  mintIdempotencyKey,
} from '@/lib/pwa/outbox';
import { describeWriteRefusal } from '@/lib/writeRefusal';
import { TaskPicker } from './TaskPicker';
import { TimeField } from './TimeField';
import { useTimeEditStore, type EditableEntry, type LogTimeTask } from './timeEditStore';
import { invalidateTime } from './timeQueryKeys';

/** Why the form is done: time was logged or changed, a timer started, or the person left. */
export type LogTimeCloseReason = 'logged' | 'timer' | 'dismissed' | 'navigate';

export interface LogTimeFormProps {
  /** Log to this task. There is no picker. */
  task?: LogTimeTask;
  /** Show the picker with this task already chosen. */
  initialTask?: LogTimeTask;
  /** The day to log on, `YYYY-MM-DD`. Default today. */
  date?: string;
  /** Change this saved entry instead of adding one. Needs `task`. */
  entry?: EditableEntry;
  onClose: (reason: LogTimeCloseReason) => void;
}

const FIELD = `h-11 w-full rounded-md border border-p1-hairline-strong bg-p1-surface-1 px-3 text-base text-p1-text-1 md:text-sm ${FOCUS_RING}`;

// `aria-disabled`, never `disabled`: the button keeps focus while a request runs, and a
// keyboard or screen reader user can still reach it to hear why it is off (rule 486).
const PRIMARY = `inline-flex h-11 shrink-0 items-center justify-center rounded-md bg-p1-brand px-4 text-sm font-medium text-p1-on-brand hover:bg-p1-brand-hover aria-disabled:cursor-default aria-disabled:bg-p1-surface-3 aria-disabled:text-p1-text-2 ${FOCUS_RING}`;
const SECONDARY = `inline-flex h-11 shrink-0 items-center justify-center gap-2 rounded-md border border-p1-hairline-strong bg-p1-surface-1 px-3 text-sm text-p1-text-1 hover:bg-p1-surface-2 aria-disabled:cursor-default aria-disabled:text-p1-text-3 aria-disabled:hover:bg-p1-surface-1 ${FOCUS_RING}`;

const isApproved = (week: ReturnType<typeof useWeekTimesheet>) =>
  submissionStatus(week.data?.submission) === 'approved';

/** "Tue, Apr 7", with "Today" or "Yesterday" in front where it applies. */
function dayLabel(iso: string, today: string): string {
  const day = fmtUtcParts(new Date(`${iso}T00:00:00Z`), {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  });
  if (iso === today) return `Today · ${day}`;
  return iso === addDaysIso(today, -1) ? `Yesterday · ${day}` : day;
}

function Notice({ id, children }: { id?: string; children: ReactNode }) {
  return (
    <div
      id={id}
      className="mt-3 flex gap-2.5 rounded-md bg-p1-surface-2 px-3 py-3 text-sm text-p1-text-1"
    >
      <BanIcon aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-p1-text-2" />
      <p className="min-w-0">{children}</p>
    </div>
  );
}

/** What stopping `timer` now would log. The server rounds to the minute, one at least. */
function useTimerMinutes(timer: ActiveTimer | null): number {
  return Math.max(1, Math.round(useElapsedSeconds(timer?.started_at) / 60));
}

/**
 * The one form that logs time (ADR-1810 §1): a task, a typed time and a date, or a
 * running timer. `LogTimePopover` gives it its surface.
 *
 * A refusal shows the server's own message and leaves everything typed in place. Anything
 * already known to be refused, such as an approved week, is blocked before it is sent.
 */
export function LogTimeForm({
  task: fixedTask,
  initialTask,
  date,
  entry,
  onClose,
}: LogTimeFormProps) {
  const id = useId();
  const queryClient = useQueryClient();
  const online = useOnlineStatus();
  const phone = useBreakpoint() === 'sm';
  const { user } = useCurrentUser();
  const { formatInstantTime } = useUserDateFormat();
  const create = useCreateTimeEntry({ toasts: false });
  const remove = useDeleteTimeEntry();
  const { timer, startTimer, stopTimer } = useActiveTimer();

  const today = localTodayIso();
  const [picked, setPicked] = useState<LogTimeTask | null>(initialTask ?? null);
  const [text, setText] = useState(entry ? formatMinutesAsHm(entry.minutes) : '');
  const [entryDate, setEntryDate] = useState(entry?.date ?? date ?? today);
  const [note, setNote] = useState(entry?.note ?? '');
  const [refusal, setRefusal] = useState<string | null>(null);
  const [busy, setBusy] = useState<'log' | 'timer' | null>(null);
  // Held through the stop: the cache drops the timer at once, and the form must not turn
  // back into an entry form while the answer is on its way.
  const [stopping, setStopping] = useState<ActiveTimer | null>(null);

  const busyRef = useRef(false);
  const mounted = useRef(true);
  const rootRef = useRef<HTMLFormElement>(null);
  const pickerRef = useRef<HTMLInputElement>(null);
  const presetRef = useRef<HTMLButtonElement>(null);
  const timeRef = useRef<HTMLInputElement>(null);
  const dateRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // Not on a phone, where focusing a field raises the keyboard over the presets.
  useEffect(() => {
    if (!phone) (pickerRef.current ?? timeRef.current)?.focus();
    // Once, on opening.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Typed text holds up a close or task swap in the task drawer, and "Back to schedule"
  // in the focus view (#2153). A no-op anywhere without that guard.
  useReportComposerDirty(!entry && (text.trim() !== '' || note.trim() !== ''));

  const task = fixedTask ?? picked;
  const typed = parseTypedTime(text);
  const minutes = typed.kind === 'minutes' && typed.minutes > 0 ? typed.minutes : null;
  const monday = mondayOf(entryDate || today);
  const thisMonday = mondayOf(today);
  // Time that was refused or never sent is not logged, so it is not in the totals.
  const week = useWeekTimesheet(monday, { unsent: false });
  const thisWeek = useWeekTimesheet(thisMonday, { unsent: false });
  const weekApproved = isApproved(week);
  const thisWeekApproved = isApproved(thisWeek);
  const future = entryDate > today;

  const shownTimer = stopping ?? timer;
  const running =
    !entry && task !== null && busy !== 'timer' && shownTimer?.task === task.id ? shownTimer : null;
  const otherTimer = !entry && task !== null && timer && timer.task !== task.id ? timer : null;
  const elapsed = useElapsedSeconds(running?.started_at);
  const otherMinutes = formatMinutesAsHm(useTimerMinutes(otherTimer));

  // The form turned into the timer view or back, from here or from another device: the
  // field that had focus is gone, so put focus back inside.
  const view = running ? 'timer' : 'entry';
  const lastView = useRef(view);
  useEffect(() => {
    if (lastView.current === view) return;
    lastView.current = view;
    if (document.activeElement === document.body) {
      rootRef.current?.querySelector<HTMLElement>('button, input')?.focus();
    }
  }, [view]);

  const pick = (next: LogTimeTask) => {
    setPicked(next);
    setRefusal(null);
  };
  // The picker and the task line replace each other, so focus moves with them. On a phone
  // a pick lands on the first preset: focusing the field would raise the keyboard over them.
  const pickedId = picked?.id;
  const lastPicked = useRef(pickedId);
  useEffect(() => {
    if (lastPicked.current === pickedId) return;
    lastPicked.current = pickedId;
    (pickedId ? (phone ? presetRef : timeRef) : pickerRef).current?.focus();
  }, [pickedId, phone]);

  const logged = (target: LogTimeTask, saved: EditableEntry, queued: boolean, savedId: string) => {
    const hm = formatMinutesAsHm(saved.minutes);
    const undo = () =>
      void remove
        .mutateAsync({
          entryId: savedId,
          entryDate: saved.date,
          minutes: saved.minutes,
          taskId: target.id,
          taskName: target.name,
        })
        .then(
          () => toast.info('Time entry removed.'),
          // The hook has said so.
          () => undefined,
        );
    const offer = (onClick: () => void) =>
      toast.action(
        queued
          ? `Saved ${hm} on this device for ${target.name}. It syncs when you’re back online.`
          : `Logged ${hm} to ${target.name}`,
        { label: 'Undo', ariaLabel: `Undo logging ${hm} to ${target.name}`, onClick },
        {
          variant: 'success',
          link: {
            label: 'Edit',
            onClick: () => useTimeEditStore.getState().open({ task: target, entry: saved }),
          },
        },
      );
    offer(whenOnline(undo, offer, queued));
  };

  const add = async (target: LogTimeTask, total: number) => {
    const created = await create.mutateAsync({
      taskId: target.id,
      taskName: target.name,
      taskShortId: target.ref ?? undefined,
      projectId: target.projectId ?? undefined,
      projectName: target.projectName ?? undefined,
      minutes: total,
      entryDate,
      note: note.trim(),
    });
    const queued = isOutboxPlaceholderId(created.id);
    const saved: EditableEntry = {
      id: entryIdFromPlaceholder(created.id),
      minutes: created.minutes,
      date: created.entry_date,
      note: created.note,
      baseVersion: queued ? null : created.server_version,
    };
    logged(target, saved, queued, created.id);
  };

  const change = async (target: LogTimeTask, before: EditableEntry, total: number) => {
    const nextNote = note.trim();
    const changes = {
      ...(total !== before.minutes ? { minutes: total } : {}),
      ...(entryDate !== before.date ? { entry_date: entryDate } : {}),
      ...(nextNote !== before.note ? { note: nextNote } : {}),
    };
    if (Object.keys(changes).length === 0) return;
    try {
      const { queued } = await editTime(
        queryClient,
        {
          entryId: before.id,
          taskId: target.id,
          taskName: target.name,
          labels: {
            taskShortId: target.ref ?? '',
            projectId: target.projectId ?? '',
            projectCode: '',
            projectName: target.projectName ?? '',
          },
          minutes: total,
          entryDate,
          note: nextNote,
          changes,
          baseVersion: before.baseVersion,
          ...(entryDate !== before.date ? { fromDate: before.date } : {}),
        },
        mintIdempotencyKey(),
      );
      const hm = formatMinutesAsHm(total);
      toast.success(
        queued
          ? `Saved ${hm} on this device for ${target.name}. It syncs when you’re back online.`
          : `Changed to ${hm} on ${target.name}`,
      );
    } finally {
      invalidateTime(queryClient);
    }
  };

  const submit = async () => {
    if (busyRef.current) return;
    if (!task) {
      pickerRef.current?.focus();
      return;
    }
    if (minutes === null) {
      timeRef.current?.focus();
      return;
    }
    if (!entryDate || future || weekApproved) {
      dateRef.current?.focus();
      return;
    }
    busyRef.current = true;
    setBusy('log');
    setRefusal(null);
    try {
      await (entry ? change(task, entry, minutes) : add(task, minutes));
      if (mounted.current) onClose('logged');
    } catch (error) {
      // A remembered task that is gone must not be offered again.
      if (user?.id && error instanceof AxiosError && error.response?.status === 404) {
        clearLastTask(user.id, task.id);
      }
      const message =
        describeWriteRefusal(error, 'Your time wasn’t saved. Please try again.')?.message ?? '';
      // Closed while the request ran: the form can no longer say it.
      if (mounted.current) setRefusal(message);
      else toast.error(message);
    } finally {
      busyRef.current = false;
      setBusy(null);
    }
  };

  const timerBlocked = !task || !online || thisWeekApproved;
  const start = async () => {
    if (busyRef.current || !task || timerBlocked) return;
    busyRef.current = true;
    setBusy('timer');
    const started = await startTimer(task.id, note.trim() || undefined);
    busyRef.current = false;
    if (started && mounted.current) onClose('timer');
    else setBusy(null);
  };

  const stop = async () => {
    if (busyRef.current || !online || !running) return;
    busyRef.current = true;
    setStopping(running);
    const wasLogged = await stopTimer();
    busyRef.current = false;
    if (wasLogged && mounted.current) onClose('logged');
    else setStopping(null);
  };

  const openTimesheet = (event: MouseEvent) => {
    // A new tab leaves this page, and the form, where they are.
    if (event.metaKey || event.ctrlKey || event.shiftKey) return;
    onClose('navigate');
  };

  const weekName = (iso: string) =>
    fmtUtcParts(new Date(`${iso}T00:00:00Z`), { month: 'short', day: 'numeric' });
  const verb = entry || !online ? 'Save' : 'Log';
  const cannotLog =
    !task || minutes === null || !entryDate || future || weekApproved || busy !== null;
  // The timer's reason to be off: what the button points at with aria-describedby.
  const timerReason = !online
    ? `${id}-offline`
    : thisWeekApproved
      ? `${id}-approved-now`
      : otherTimer
        ? `${id}-other-timer`
        : undefined;

  const taskLine = task && (
    <div className="flex items-start justify-between gap-2">
      <div className="min-w-0">
        <p
          className="line-clamp-2 break-words text-sm font-semibold text-p1-text-1"
          title={task.name}
        >
          {task.name}
        </p>
        <p className="truncate text-xs text-p1-text-2">
          {[task.projectName, task.ref].filter(Boolean).join(' · ')}
        </p>
      </div>
      {!fixedTask && (
        <button
          type="button"
          onClick={() => setPicked(null)}
          className={`-my-1 h-11 shrink-0 rounded-md px-3 text-sm text-p1-brand hover:bg-p1-surface-2 ${FOCUS_RING}`}
        >
          Change<span className="sr-only"> task</span>
        </button>
      )}
    </div>
  );

  const totals = (
    <div className="mt-3 flex items-center justify-between gap-3 border-t border-p1-hairline text-xs text-p1-text-2">
      <span>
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
  );

  return (
    <form
      ref={rootRef}
      noValidate
      onSubmit={(event: FormEvent) => {
        event.preventDefault();
        if (!running) void submit();
      }}
    >
      {task ? taskLine : <TaskPicker onPick={pick} inputRef={pickerRef} />}

      {running ? (
        <>
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm text-p1-text-2">
              <span className="mr-2 font-mono text-xl font-semibold tabular-nums text-p1-text-1">
                {formatElapsed(elapsed)}
              </span>
              since {formatInstantTime(running.started_at)}
            </p>
            <button
              type="button"
              onClick={() => void stop()}
              aria-disabled={!online || stopping !== null}
              aria-describedby={online ? undefined : `${id}-offline`}
              className={PRIMARY}
            >
              Stop and log
            </button>
          </div>
          <p className="mt-3 text-sm text-p1-text-2">You can change the time after it stops.</p>
        </>
      ) : (
        <>
          <div role="group" aria-label="Common times" className="mt-3 flex gap-2">
            {TIME_PRESETS.map((preset, index) => (
              <button
                key={preset.minutes}
                ref={index === 0 ? presetRef : undefined}
                type="button"
                aria-pressed={minutes === preset.minutes}
                onClick={() => {
                  setText(formatMinutesAsHm(preset.minutes));
                  setRefusal(null);
                }}
                className={`h-11 min-w-[44px] flex-1 rounded-md border font-mono text-sm text-p1-text-1 hover:bg-p1-surface-2 ${
                  minutes === preset.minutes
                    ? 'border-p1-brand bg-p1-brand-tint'
                    : 'border-p1-hairline-strong bg-p1-surface-1'
                } ${FOCUS_RING}`}
              >
                {preset.label}
              </button>
            ))}
          </div>
          <div className="mt-3">
            <TimeField
              ref={timeRef}
              value={text}
              onFocus={(event) => event.currentTarget.select()}
              onChange={(next) => {
                setText(next);
                setRefusal(null);
              }}
              aria-describedby={
                typed.kind === 'minutes' && minutes === null ? `${id}-zero` : undefined
              }
            />
            {typed.kind === 'minutes' && minutes === null && (
              <p id={`${id}-zero`} role="status" className="mt-2 text-sm text-p1-risk-text">
                Type more than 0:00 to log it.
              </p>
            )}
          </div>
          <div className="mt-3">
            <div className="mb-1 flex justify-between gap-3 text-xs text-p1-text-2">
              <label htmlFor={`${id}-date`}>Date</label>
              <span id={`${id}-day`}>{entryDate ? dayLabel(entryDate, today) : ''}</span>
            </div>
            <input
              ref={dateRef}
              id={`${id}-date`}
              type="date"
              max={today}
              value={entryDate}
              onChange={(event) => {
                setEntryDate(event.target.value);
                setRefusal(null);
              }}
              aria-invalid={!entryDate || future || undefined}
              aria-describedby={`${id}-day ${id}-notices`}
              className={FIELD}
            />
          </div>
          <div className="mt-3">
            <label htmlFor={`${id}-note`} className="mb-1 block text-xs text-p1-text-2">
              Note, optional
            </label>
            <input
              id={`${id}-note`}
              type="text"
              maxLength={500}
              autoComplete="off"
              value={note}
              onChange={(event) => setNote(event.target.value)}
              className={FIELD}
            />
          </div>
          {otherTimer && (
            // Outside the live region below: its time moves every minute.
            <div
              id={`${id}-other-timer`}
              className="mt-3 rounded-md border border-p1-hairline-strong bg-p1-surface-0 px-3 py-3 text-sm text-p1-text-2"
            >
              <p className="font-semibold text-p1-text-1">
                {otherTimer.task_name} is running ·{' '}
                <span className="font-mono tabular-nums">{otherMinutes}</span>
              </p>
              <p className="mt-1">
                {otherTimer.stale
                  ? 'Starting this timer stops that one. It has run past the limit, so only the time up to the limit is logged.'
                  : `Starting this timer stops that one and logs its ${otherMinutes}.`}
              </p>
            </div>
          )}
        </>
      )}

      {/* Always mounted: a live region inserted with its text is not reliably announced. */}
      <div id={`${id}-notices`} aria-live="polite">
        {!online && (
          <Notice id={`${id}-offline`}>
            {running
              ? 'You’re offline. Stopping a timer needs a connection.'
              : 'You’re offline. Time saves on this device and syncs when you reconnect, for up to 7 days. Timers need a connection.'}
          </Notice>
        )}
        {!running && weekApproved && !refusal && (
          <Notice id={monday === thisMonday ? `${id}-approved-now` : undefined}>
            The week of {weekName(monday)} is approved, so time can’t be{' '}
            {entry ? 'changed in' : 'added to'} it.
          </Notice>
        )}
        {!running && !entry && thisWeekApproved && (monday !== thisMonday || refusal) && (
          <Notice id={`${id}-approved-now`}>
            This week is approved, so a timer’s time can’t be added to it.
          </Notice>
        )}
        {!running && future && <Notice>Time can’t be logged on a day that hasn’t come yet.</Notice>}
      </div>
      {refusal && (
        <p
          role="alert"
          className="mt-3 rounded-md bg-p1-risk-tint px-3 py-3 text-sm text-p1-risk-text"
        >
          {refusal}
        </p>
      )}

      {totals}

      {!running && (
        <div className="mt-1 flex items-center justify-between gap-2">
          {entry ? (
            <span />
          ) : (
            <button
              type="button"
              onClick={() => void start()}
              aria-disabled={timerBlocked || busy !== null}
              aria-describedby={timerReason}
              className={SECONDARY}
            >
              <ClockIcon aria-hidden="true" className="h-4 w-4 shrink-0" />
              {otherTimer ? 'Switch timer' : 'Start timer'}
            </button>
          )}
          <button type="submit" aria-disabled={cannotLog} className={PRIMARY}>
            {verb}
            {minutes !== null && ` ${formatMinutesAsHm(minutes)}`}
          </button>
        </div>
      )}
    </form>
  );
}
