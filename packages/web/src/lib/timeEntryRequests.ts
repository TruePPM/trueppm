/**
 * The three requests that write a time entry (ADR-1810 §5). Both the direct write and the
 * outbox replay send through here, because the server compares a repeated entry id with
 * the body it was first saved with: two builders that differed by one field would turn a
 * safe repeat into a refusal.
 */
import type { AxiosRequestConfig } from 'axios';
import { apiClient } from '@/api/client';
import type {
  DeleteTimePayload,
  EditTimePayload,
  LogTimePayload,
  TimeEntryOnServer,
} from '@/lib/pwa/outbox';

/** A time entry as the write endpoints return it. */
export interface TimeEntryResponse extends TimeEntryOnServer {
  id: string;
  task: string | null;
  source: string;
  created_at: string;
}

/** Create an entry. Time with no task goes to the caller's own collection. */
export async function postTimeEntry(
  p: LogTimePayload,
  config: AxiosRequestConfig = {},
): Promise<TimeEntryResponse | undefined> {
  const nonProject = p.category !== undefined && p.category !== 'task';
  const url = p.taskId === '' ? '/me/time-entries/' : `/tasks/${p.taskId}/time-entries/`;
  const body = {
    ...(p.entryId !== undefined ? { id: p.entryId } : {}),
    minutes: p.minutes,
    entry_date: p.entryDate,
    note: p.note,
    ...(nonProject ? { category: p.category } : {}),
  };
  const { data } = await apiClient.post<TimeEntryResponse | undefined>(url, body, {
    headers: { 'Idempotency-Key': p.idempotencyKey },
    ...config,
  });
  return data;
}

/** Change an entry; refused with 409 `entry_changed` when it moved past `baseVersion`. */
export async function patchTimeEntry(
  p: EditTimePayload,
  config: AxiosRequestConfig = {},
): Promise<TimeEntryResponse | undefined> {
  const { data } = await apiClient.patch<TimeEntryResponse | undefined>(
    `/me/time-entries/${p.entryId}/`,
    p.changes,
    {
      ...(p.baseVersion !== null ? { headers: { 'X-Base-Version': String(p.baseVersion) } } : {}),
      ...config,
    },
  );
  return data;
}

export async function deleteTimeEntryRequest(
  p: Pick<DeleteTimePayload, 'entryId'>,
  config: AxiosRequestConfig = {},
): Promise<void> {
  await apiClient.delete(`/me/time-entries/${p.entryId}/`, config);
}
