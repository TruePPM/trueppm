/**
 * Live running-timer state for task time entry (issue 1415, ADR-0185 §4).
 *
 * A contributor starts a timer on a task; a header chip shows the running
 * elapsed app-wide; stopping writes a `TimeEntry`. The timer is a **server**
 * singleton (exactly one active timer per user, persisted so it survives
 * reload / navigation / device switch), so the authoritative fact is the
 * server's `started_at` — the client only *derives* elapsed from it, never
 * accumulates locally (no drift, no dual source of truth).
 *
 * That server-authoritative shape is why this uses TanStack Query as the single
 * source of truth (not Zustand): "reconcile against the server on mount" is just
 * a refetch, and `refetchOnWindowFocus` gives multi-device continuity for free
 * (ADR-0185 §4). The live seconds tick is a pure display concern — see
 * `useElapsedSeconds` — kept out of this hook so row consumers that only care
 * *whether* a task is running do not re-render every second.
 *
 * Second-start is delegated to the server: `POST timer/start` on task B while A
 * runs atomically stops+logs A and returns the finalized entry, which we surface
 * as an Undo toast. Stop is optimistic with rollback.
 *
 * Each press sends one `Idempotency-Key`, so a request repeated on the way starts or
 * stops once. Timers need a connection (ADR-1810 §6): offline a press is refused, never
 * paused, because a stop sent hours later would log those hours.
 */
import { refusedOffline, whenOnline } from '@/lib/offlineUndo';
import { useCallback, useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AxiosError } from 'axios';
import { apiClient } from '@/api/client';
import { toast } from '@/components/Toast';
import { formatLoggedMinutes } from '@/lib/formatElapsed';
import { isRetryableConflict } from '@/lib/retryableConflict';
import { extractValidationMessage } from '@/lib/apiError';
import { mintIdempotencyKey } from '@/lib/pwa/outbox';
import { invalidateTime } from '@/features/timeentry/timeQueryKeys';
import { useTimeEditStore } from '@/features/timeentry/timeEditStore';

/** Query key for the caller's active timer (server singleton). */
export const ACTIVE_TIMER_KEY = ['activeTimer'] as const;

/** Every start and stop, from any surface: a second press waits for the first. */
const TIMER_PRESS_KEY = ['activeTimer', 'press'] as const;

/** The running timer as returned by `GET /me/timer/` (active branch). */
export interface ActiveTimer {
  id: string;
  task: string;
  task_short_id: string;
  /** Citable `PLAT-T-10` form (#3888); the chip renders this. */
  task_qualified_id?: string;
  task_name: string;
  project: string;
  started_at: string;
  /** Server-computed at fetch time; the live clock derives from `started_at`. */
  elapsed_seconds: number;
  note: string;
  /** Elapsed exceeded the stale ceiling — the UI nudges rather than logs a weekend. */
  stale: boolean;
}

/** A finalized `TimeEntry` (stop, or the auto-logged prior timer on second-start). */
export interface LoggedEntry {
  id: string;
  task: string;
  minutes: number;
  entry_date: string;
  note: string;
  source: string;
  server_version: number;
  created_at: string;
}

interface TimerGetResponse {
  active: boolean;
  id?: string;
  task?: string;
  task_short_id?: string;
  task_name?: string;
  project?: string;
  started_at?: string;
  elapsed_seconds?: number;
  note?: string;
  stale?: boolean;
}

interface StartResponse {
  active_timer: ActiveTimer;
  finalized_entry: LoggedEntry | null;
}

interface StartVars {
  taskId: string;
  note?: string;
  idempotencyKey: string;
}

async function fetchActiveTimer(): Promise<ActiveTimer | null> {
  const { data } = await apiClient.get<TimerGetResponse>('/me/timer/');
  if (!data.active) return null;
  // The active branch carries every ActiveTimer field alongside `active: true`;
  // the extra flag is inert for consumers (they read named fields only).
  return data as unknown as ActiveTimer;
}

/**
 * Live-ticking elapsed seconds derived from a server `started_at` ISO string.
 *
 * Returns whole seconds since `started_at`, re-computed once per second from the
 * wall clock — so the value is always the true elapsed, immune to a missed tick
 * or a backgrounded tab (unlike a client-accumulated counter). Returns 0 when no
 * timer is running. Clamps a brief future `started_at` (clock skew) to 0.
 */
export function useElapsedSeconds(startedAt: string | null | undefined): number {
  const compute = useCallback(() => {
    if (!startedAt) return 0;
    const startMs = Date.parse(startedAt);
    if (Number.isNaN(startMs)) return 0;
    return Math.max(0, Math.floor((Date.now() - startMs) / 1000));
  }, [startedAt]);

  const [elapsed, setElapsed] = useState(compute);

  useEffect(() => {
    setElapsed(compute());
    if (!startedAt) return;
    const id = setInterval(() => setElapsed(compute()), 1000);
    return () => clearInterval(id);
  }, [compute, startedAt]);

  return elapsed;
}

/**
 * A 409 meaning "the timer is already stopped". The retryable `conflict` 409 is a
 * deadlock abort that stopped nothing, so it is excluded and handled as a failure.
 */
function isConflict(error: unknown): boolean {
  return (
    error instanceof AxiosError && error.response?.status === 409 && !isRetryableConflict(error)
  );
}

/** Stopping found the timer's week approved: it was discarded and nothing was logged. */
function isWeekLocked(error: unknown): boolean {
  if (!(error instanceof AxiosError)) return false;
  const data: unknown = error.response?.data;
  return (
    typeof data === 'object' &&
    data !== null &&
    (data as { code?: unknown }).code === 'time_week_locked'
  );
}

function isForbidden(error: unknown): boolean {
  return error instanceof AxiosError && error.response?.status === 403;
}

/**
 * Access the running timer and the start/stop actions.
 *
 * Consumers:
 *   - the header `TimerChip` (reads `timer`, calls `stopTimer`),
 *   - the My Work row affordance (reads `isTaskRunning`, calls `startTimer` /
 *     `stopTimer`).
 *
 * Stop clears the cache optimistically and rolls back on error; both stop and a
 * second-start surface a success toast with **Undo** that deletes the freshly
 * logged entry.
 */
export function useActiveTimer() {
  const qc = useQueryClient();

  // A stopped/finalized/undone timer writes or removes a `TimeEntry`, so the
  // weekly grid and My Work reads are now stale. The TimerChip lives in
  // the global TopBar, so stopping it while the timesheet is already focused
  // gets no focus-refetch; without this, the just-confirmed entry stays
  // invisible and week/day totals don't move (issue 2152).
  const invalidateReads = useCallback(() => {
    invalidateTime(qc);
  }, [qc]);

  const { data: timer = null, isLoading } = useQuery({
    queryKey: ACTIVE_TIMER_KEY,
    queryFn: fetchActiveTimer,
    // The timer is a cross-device fact; refetch on focus reconciles a timer
    // started on another device (ADR-0185 §4). Always considered stale so a
    // remount re-reads the authoritative clock.
    refetchOnWindowFocus: true,
    staleTime: 0,
  });

  const undo = useMutation({
    mutationFn: async (entryId: string) => {
      await apiClient.delete(`/me/time-entries/${entryId}/`);
    },
    onSuccess: () => {
      invalidateReads();
      toast.info('Time entry removed.');
    },
    onError: () => toast.error('Could not remove the entry. Please try again.'),
  });

  /** Success toast for a freshly logged entry, with Edit and Undo (delete). */
  const logToast = useCallback(
    (entry: LoggedEntry, stopped: ActiveTimer) => {
      const ref = stopped.task_qualified_id || stopped.task_short_id;
      const taskLabel = `${ref} · ${stopped.task_name}`;
      const edit = () =>
        useTimeEditStore.getState().open({
          task: { id: stopped.task, name: stopped.task_name, ref, projectId: stopped.project },
          entry: {
            id: entry.id,
            minutes: entry.minutes,
            date: entry.entry_date,
            note: entry.note,
            baseVersion: entry.server_version,
          },
        });
      const logged = formatLoggedMinutes(entry.minutes);
      const offer = (onClick: () => void) =>
        toast.action(
          `Logged ${logged} on ${taskLabel}`,
          {
            label: 'Undo',
            ariaLabel: `Undo — remove the ${logged} entry logged on ${taskLabel}`,
            onClick,
          },
          { variant: 'success', link: { label: 'Edit', onClick: edit } },
        );
      offer(whenOnline(() => undo.mutate(entry.id), offer));
    },
    [undo],
  );

  const start = useMutation({
    mutationKey: TIMER_PRESS_KEY,
    mutationFn: async ({ taskId, note, idempotencyKey }: StartVars): Promise<StartResponse> => {
      const { data } = await apiClient.post<StartResponse>(
        '/me/timer/start/',
        { task: taskId, ...(note ? { note } : {}) },
        { headers: { 'Idempotency-Key': idempotencyKey } },
      );
      return data;
    },
    onSuccess: (data) => {
      // The cache still holds the *prior* timer (if any) — read its name for the
      // second-start Undo toast before overwriting with the new one.
      const prior = qc.getQueryData<ActiveTimer | null>(ACTIVE_TIMER_KEY);
      qc.setQueryData(ACTIVE_TIMER_KEY, data.active_timer);
      if (data.finalized_entry && prior) {
        // Second-start atomically logged the prior timer — refresh the entry reads.
        invalidateReads();
        logToast(data.finalized_entry, prior);
      }
    },
    onError: (error) => {
      if (isForbidden(error)) {
        toast.error("You don't have permission to log time on this project.");
        return;
      }
      toast.error('Could not start the timer. Please try again.');
    },
  });

  const stop = useMutation({
    mutationKey: TIMER_PRESS_KEY,
    mutationFn: async (idempotencyKey: string): Promise<LoggedEntry> => {
      const { data } = await apiClient.post<LoggedEntry>('/me/timer/stop/', undefined, {
        headers: { 'Idempotency-Key': idempotencyKey },
      });
      return data;
    },
    onMutate: async () => {
      await qc.cancelQueries({ queryKey: ACTIVE_TIMER_KEY });
      const prior = qc.getQueryData<ActiveTimer | null>(ACTIVE_TIMER_KEY);
      // Optimistic: the chip/row drop out of the running state immediately.
      qc.setQueryData(ACTIVE_TIMER_KEY, null);
      return { prior };
    },
    onSuccess: (entry, _vars, ctx) => {
      invalidateReads();
      if (ctx?.prior) {
        logToast(entry, ctx.prior);
      }
    },
    onError: (error, _vars, ctx) => {
      // 409 = the timer was already stopped (e.g. another device / a double
      // click): the optimistic clear is already correct, so keep it, no error. The one
      // that has to be said: the server threw the time away.
      if (isConflict(error)) {
        if (isWeekLocked(error)) {
          toast.error(extractValidationMessage(error, 'The timer’s week is approved.'));
        }
        void qc.invalidateQueries({ queryKey: ACTIVE_TIMER_KEY });
        return;
      }
      if (ctx?.prior !== undefined) qc.setQueryData(ACTIVE_TIMER_KEY, ctx.prior);
      toast.error('Could not stop the timer. Please try again.');
    },
  });

  // Read from the mutation cache, not `isPending`: two presses in one frame both see the
  // render before the first, and a second start would log a one-minute entry.
  const blocked = useCallback(
    () => qc.isMutating({ mutationKey: TIMER_PRESS_KEY }) > 0 || refusedOffline(),
    [qc],
  );
  /** Start a timer. Resolves to whether it started; a failure has already been said. */
  const startTimer = useCallback(
    async (taskId: string, note?: string): Promise<boolean> => {
      if (blocked()) return false;
      const press = start.mutateAsync({ taskId, note, idempotencyKey: mintIdempotencyKey() });
      return press.then(
        () => true,
        () => false,
      );
    },
    [blocked, start],
  );
  /** Stop the timer. Resolves to whether its time was logged. */
  const stopTimer = useCallback(async (): Promise<boolean> => {
    if (blocked()) return false;
    return stop.mutateAsync(mintIdempotencyKey()).then(
      () => true,
      () => false,
    );
  }, [blocked, stop]);
  const isTaskRunning = useCallback((taskId: string) => timer?.task === taskId, [timer]);

  return {
    timer,
    isRunning: timer != null,
    isLoading,
    startTimer,
    stopTimer,
    isTaskRunning,
    isStarting: start.isPending,
    isStopping: stop.isPending,
  };
}
