/**
 * Create a manual `TimeEntry` against a task (issue 1416, ADR-0185 §2, ADR-1810).
 *
 * The one "log time" mutation behind every form. The entry's id is made here, before the
 * first attempt, so the same entry is recognized however many times it is sent: the
 * direct request, its replay from the outbox, and the week the server answers with. The
 * entry shows in the cached week at once, and every read of logged time is refetched when
 * the write settles.
 *
 * Offline, or when a request may have landed without an answer, the entry goes to the
 * persistent outbox (rule 482) and the mutation resolves with a placeholder id
 * (`isOutboxPlaceholderId`), so the caller can say it is saved on this device.
 *
 * Kept out of `useActiveTimer` (which owns the *running-timer* lifecycle) because
 * that flow is a server singleton with a distinct start/stop shape.
 */
import { whenOnline } from '@/lib/offlineUndo';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { AxiosError } from 'axios';
import { toast } from '@/components/Toast';
import { formatLoggedMinutes } from '@/lib/formatElapsed';
import {
  isOutboxPlaceholderId,
  mintIdempotencyKey,
  OUTBOX_ENTRY_ID_PREFIX,
  type LogTimePayload,
} from '@/lib/pwa/outbox';
import { createTime } from '@/lib/pwa/offlineWrites';
import { invalidateTime, weekTimesheetKey } from '@/features/timeentry/timeQueryKeys';
import { restoreEntry, writeWeek } from '@/features/timeentry/weekCache';
import { entryFromPayload } from '@/features/timesheet/queuedTime';
import { mondayOf } from '@/features/timesheet/weekModel';
import { useDeleteTimeEntry } from './useTimeEntry';

/** The created entry, or a stand-in under a placeholder id while it is queued. */
export interface LoggedTimeEntry {
  id: string;
  task: string | null;
  minutes: number;
  entry_date: string;
  note: string;
  source: string;
  server_version: number;
  created_at: string;
}

/**
 * Arguments for one log. Pass `taskName`, `taskLabel` or both: the name is what the
 * timesheet shows, the label what the confirmation calls the task.
 */
export interface LogTimeVars {
  taskId: string;
  taskName?: string;
  taskLabel?: string;
  taskShortId?: string;
  projectId?: string;
  projectCode?: string;
  projectName?: string;
  minutes: number;
  /** `YYYY-MM-DD`; the server rejects a future date and over-window backdates. */
  entryDate: string;
  note?: string;
}

/** Pull the first human-readable message out of a DRF 400 validation body
 *  (`{entry_date: ["…"], minutes: ["…"]}`) so the toast tells the user *why* the
 *  log was rejected (future date, over-window backdate) instead of a generic
 *  failure. Returns null when the shape is not a recognizable field-error map. */
function firstValidationMessage(error: unknown): string | null {
  if (!(error instanceof AxiosError) || error.response?.status !== 400) return null;
  const data: unknown = error.response.data;
  if (!data || typeof data !== 'object') return null;
  for (const value of Object.values(data as Record<string, unknown>)) {
    if (typeof value === 'string') return value;
    if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
  }
  return null;
}

type NewTime = LogTimePayload & { entryId: string };

/**
 * The payload of each `mutate` call, by its variables object: `onMutate` draws the entry
 * before `mutationFn` sends it, and both have to use the one id.
 */
const payloads = new WeakMap<LogTimeVars, NewTime>();

function payloadOf(vars: LogTimeVars): NewTime {
  const known = payloads.get(vars);
  if (known) return known;
  const payload: NewTime = {
    entryId: mintIdempotencyKey(),
    idempotencyKey: mintIdempotencyKey(),
    taskId: vars.taskId,
    taskName: vars.taskName ?? vars.taskLabel ?? 'a task',
    labels: {
      taskShortId: vars.taskShortId ?? '',
      projectId: vars.projectId ?? '',
      projectCode: vars.projectCode ?? '',
      projectName: vars.projectName ?? '',
    },
    minutes: vars.minutes,
    entryDate: vars.entryDate,
    note: vars.note ?? '',
  };
  payloads.set(vars, payload);
  return payload;
}

/**
 * Returns the create-time-entry mutation.
 *
 * By default it raises `Logged {duration} on {task} · Undo`, and on error a
 * permission-specific message (403), the server's validation reason (400), or a generic
 * fallback. `toasts: false` leaves all of that to the caller, `toastErrors: false` only
 * the errors.
 */
export function useCreateTimeEntry({
  toasts = true,
  toastErrors = toasts,
}: { toasts?: boolean; toastErrors?: boolean } = {}) {
  const qc = useQueryClient();
  const undo = useDeleteTimeEntry();

  return useMutation<LoggedTimeEntry, unknown, LogTimeVars>({
    // 'always': offline, the entry goes to the persistent PWA outbox (ADR-1523 §6)
    // rather than TanStack's in-memory paused queue, which a reload discards.
    networkMode: 'always',
    mutationFn: async (vars) => {
      const payload = payloadOf(vars);
      const { queued, data } = await createTime(qc, payload);
      const entry = { ...entryFromPayload(payload.entryId, payload), ...data };
      return queued ? { ...entry, id: `${OUTBOX_ENTRY_ID_PREFIX}${payload.entryId}` } : entry;
    },
    onMutate: async (vars) => {
      const payload = payloadOf(vars);
      const monday = mondayOf(payload.entryDate);
      await qc.cancelQueries({ queryKey: weekTimesheetKey(monday) });
      writeWeek(qc, monday, (results) => [...results, entryFromPayload(payload.entryId, payload)]);
    },
    onSuccess: (entry, vars) => {
      const queued = isOutboxPlaceholderId(entry.id);
      // Queued, the outbox is what draws it, and takes it away again if it is discarded.
      if (queued) {
        restoreEntry(qc, mondayOf(vars.entryDate), payloadOf(vars).entryId, undefined);
      }
      if (!toasts) return;
      const logged = formatLoggedMinutes(entry.minutes);
      const label = vars.taskLabel ?? vars.taskName ?? 'a task';
      const offer = (onClick: () => void) =>
        toast.action(
          queued
            ? `Saved ${logged} on this device for ${label}. It syncs when you’re back online.`
            : `Logged ${logged} on ${label}`,
          {
            label: 'Undo',
            ariaLabel: `Undo — remove the ${logged} entry logged on ${label}`,
            onClick,
          },
          { variant: 'success' },
        );
      const remove = () =>
        undo.mutate(
          {
            entryId: entry.id,
            entryDate: vars.entryDate,
            minutes: entry.minutes,
            taskId: vars.taskId,
            taskName: payloadOf(vars).taskName,
          },
          { onSuccess: () => toast.info('Time entry removed.') },
        );
      offer(whenOnline(remove, offer, queued));
    },
    onError: (error, vars) => {
      restoreEntry(qc, mondayOf(vars.entryDate), payloadOf(vars).entryId, undefined);
      // A caller that renders the refusal inline (the ⌘K palette form, #1211) opts
      // out so the same message is not announced twice.
      if (!toastErrors) return;
      if (error instanceof AxiosError && error.response?.status === 403) {
        toast.error("You don't have permission to log time on this project.");
        return;
      }
      toast.error(firstValidationMessage(error) ?? 'Could not log time. Please try again.');
    },
    onSettled: () => invalidateTime(qc),
  });
}
