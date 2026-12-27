/**
 * The one way a task field is committed (web-rule in packages/web/CLAUDE.md, "commit on
 * leave"). `sendFieldWrite` opens an entry in `fieldWriteStore` and fires the PATCH;
 * `useUpdateTask` closes it through `settleFieldWrite`. The two halves are separate
 * because the component that sent the write may be gone when the answer arrives.
 */
import type { UpdateTaskPayload } from '@/hooks/useTaskMutations';
import { asSyncConflict } from '@/api/conflict';
import { describeWriteRefusal } from '@/lib/writeRefusal';
import { fieldWriteKey, failedFieldWrites, useFieldWriteStore } from '@/stores/fieldWriteStore';
import { lastServerAckAt } from '@/stores/syncStatusStore';

/** Marks an `UpdateTaskPayload` as one field's commit. Never sent to the API. */
export interface FieldWriteRef {
  field: string;
  label: string;
  taskName: string;
  /** The value as typed, kept on screen if the write is refused. */
  value: string;
  /** How to write `value` for a reader when it is a code, e.g. "In progress". */
  display?: string;
  /** Sent from a grid cell, so the cell is what announces and opens a refusal. */
  fromCell?: boolean;
  /** Set by `sendFieldWrite`. */
  token?: number;
  idempotencyKey?: string;
}

export type FieldWritePayload = UpdateTaskPayload & { fieldWrite: FieldWriteRef };

export function isFieldWritePayload(payload: UpdateTaskPayload): payload is FieldWritePayload {
  return payload.fieldWrite !== undefined;
}

/**
 * The three-point columns validate as a set (optimistic ≤ most likely ≤ pessimistic),
 * so moving all three up refuses the first one until the others follow. Once a sibling
 * lands, a refused one is worth sending again.
 */
const ESTIMATE_FIELDS = new Set([
  'optimistic_duration',
  'most_likely_duration',
  'pessimistic_duration',
]);

/**
 * Commit one field. A second value for a field already in flight waits for the first to
 * settle, so the two can never land out of order or conflict with each other.
 */
export function sendFieldWrite(
  mutate: (payload: UpdateTaskPayload) => void,
  payload: FieldWritePayload,
  { retrying = false }: { retrying?: boolean } = {},
): void {
  const { fieldWrite: ref } = payload;
  const store = useFieldWriteStore.getState();
  const key = fieldWriteKey(payload.id, ref.field);
  if (store.writes[key]?.status === 'pending') {
    store.queueNext(key, ref.value, () => sendFieldWrite(mutate, payload));
    return;
  }
  const token = store.begin({
    taskId: payload.id,
    projectId: payload.projectId,
    taskName: ref.taskName,
    field: ref.field,
    label: ref.label,
    value: ref.value,
    display: ref.display ?? ref.value,
    fromCell: ref.fromCell ?? false,
    retrying,
  });
  // Our own earlier write of this field moved the row version. Declaring the older base
  // would make the server report a conflict with ourselves.
  const acked = store.ackVersion[key];
  const baseVersion =
    payload.baseVersion !== undefined && acked !== undefined
      ? Math.max(payload.baseVersion, acked)
      : payload.baseVersion;
  mutate({
    ...payload,
    ...(baseVersion !== undefined ? { baseVersion } : {}),
    // One key per attempt: a send repeated after a dropped connection is the same
    // attempt, and the server answers it from the first one instead of applying it twice.
    fieldWrite: { ...ref, token, idempotencyKey: crypto.randomUUID() },
  });
}

export type FieldWriteOutcome =
  | { kind: 'saved'; serverVersion?: number }
  | { kind: 'refused'; error: unknown; mutate: (payload: UpdateTaskPayload) => void }
  /** Handled by another flow (a slip waiting for a decision, the demo's preview). */
  | { kind: 'released' };

/** Close the entry `sendFieldWrite` opened. A payload without a ref is ignored. */
export function settleFieldWrite(payload: UpdateTaskPayload, outcome: FieldWriteOutcome): void {
  const ref = payload.fieldWrite;
  if (!ref || ref.token === undefined) return;
  const store = useFieldWriteStore.getState();
  const key = fieldWriteKey(payload.id, ref.field);
  if (outcome.kind === 'released') {
    store.clear(key, ref.token);
    return;
  }
  if (outcome.kind === 'saved') {
    store.saved(key, ref.token, lastServerAckAt() ?? Date.now(), outcome.serverVersion);
    if (ESTIMATE_FIELDS.has(ref.field)) {
      for (const w of failedFieldWrites(useFieldWriteStore.getState().writes)) {
        if (w.taskId === payload.id && ESTIMATE_FIELDS.has(w.field)) w.retry?.();
      }
    }
    return;
  }
  const { error, mutate } = outcome;
  const refusal = describeWriteRefusal(error, `Couldn't save ${ref.label.toLowerCase()}.`);
  if (!refusal) return;
  // Retrying a conflict means "keep mine", so it is based on the version that beat it.
  const conflict = asSyncConflict(error);
  const again = {
    ...payload,
    ...(conflict ? { baseVersion: conflict.server_version } : {}),
  } as FieldWritePayload;
  store.failed(key, ref.token, refusal, () => sendFieldWrite(mutate, again, { retrying: true }));
}

/** Commit an inline rename from a grid row. Blank text is dropped, not sent. */
export function commitTaskName(
  mutate: (payload: UpdateTaskPayload) => void,
  task: { id: string; name: string },
  projectId: string,
  typed: string,
): void {
  const name = typed.trim();
  if (name === '') return;
  const store = useFieldWriteStore.getState();
  const key = fieldWriteKey(task.id, 'name');
  if (name === task.name && store.writes[key]?.status !== 'pending') {
    // Typed back to the stored name, so there is no refusal left to resolve.
    store.clear(key);
    return;
  }
  sendFieldWrite(mutate, {
    id: task.id,
    projectId,
    name,
    fieldWrite: { field: 'name', label: 'Name', taskName: task.name, value: name, fromCell: true },
  });
}
