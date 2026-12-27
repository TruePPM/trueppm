/**
 * Where every task-field write stands, keyed by task and field.
 *
 * A mutation's own `error` cannot carry this. One `useUpdateTask()` serves many tasks
 * and many fields, so its last error says nothing about which one it belongs to, and
 * it dies with the component: a refused edit has to stay counted in the top bar after
 * the drawer that sent it is closed. Entries here are owned by the field, not by the
 * surface, so the drawer, the task page, the outline and the Grid all read the same one.
 *
 * In memory only. A value the server refused is never described as queued or saved.
 */
import { create } from 'zustand';
import type { WriteRefusal } from '@/lib/writeRefusal';

/** How long "✓ saved" stays beside a cell. */
export const SAVED_FLASH_MS = 2000;

export interface FieldWrite {
  taskId: string;
  projectId: string;
  taskName: string;
  /** Payload field name, e.g. `name`, `optimistic_duration`. */
  field: string;
  /** What the person calls the field, e.g. "Name". */
  label: string;
  /** The value as typed. A refused write keeps showing this. */
  value: string;
  /** `value` as a reader would write it; Review lists this one. */
  display: string;
  /** Sent from a grid cell. Every surface shows a refusal; only the one that sent it speaks. */
  fromCell: boolean;
  status: 'pending' | 'saved' | 'failed';
  /** Identifies one attempt, so a late answer to an older one is ignored. */
  token: number;
  /** The attempt was started from a failure, so Review keeps the row until it lands. */
  retrying: boolean;
  refusal: WriteRefusal | null;
  retry: (() => void) | null;
  /** A newer value typed while this attempt was in flight; sent when it settles. */
  next: (() => void) | null;
}

export type FieldWriteStart = Pick<
  FieldWrite,
  'taskId' | 'projectId' | 'taskName' | 'field' | 'label' | 'value' | 'display' | 'fromCell' | 'retrying'
>;

interface FieldWriteStoreState {
  writes: Record<string, FieldWrite>;
  /** Server time of the last write the server acknowledged, per task. */
  savedAt: Record<string, number>;
  /** The row version the server returned for our own last write of a field. */
  ackVersion: Record<string, number>;
  begin: (start: FieldWriteStart) => number;
  queueNext: (key: string, value: string, next: () => void) => void;
  saved: (key: string, token: number, at: number, serverVersion?: number) => void;
  failed: (key: string, token: number, refusal: WriteRefusal, retry: () => void) => void;
  /** Forget an entry: a revert, or an attempt that ended in neither a save nor a refusal. */
  clear: (key: string, token?: number) => void;
  reset: () => void;
}

let lastToken = 0;

export const fieldWriteKey = (taskId: string, field: string): string => `${taskId}:${field}`;

const without = <T>(map: Record<string, T>, key: string): Record<string, T> => {
  const rest = { ...map };
  delete rest[key];
  return rest;
};

export const useFieldWriteStore = create<FieldWriteStoreState>()((set, get) => ({
  writes: {},
  savedAt: {},
  ackVersion: {},

  begin: (start) => {
    const token = ++lastToken;
    const key = fieldWriteKey(start.taskId, start.field);
    set((s) => ({
      writes: {
        ...s.writes,
        [key]: { ...start, status: 'pending', token, refusal: null, retry: null, next: null },
      },
    }));
    return token;
  },

  queueNext: (key, value, next) =>
    set((s) => {
      const entry = s.writes[key];
      return entry ? { writes: { ...s.writes, [key]: { ...entry, value, next } } } : s;
    }),

  saved: (key, token, at, serverVersion) => {
    const entry = get().writes[key];
    if (!entry || entry.token !== token) return;
    set((s) => ({
      savedAt: { ...s.savedAt, [entry.taskId]: Math.max(at, s.savedAt[entry.taskId] ?? 0) },
      ackVersion:
        serverVersion === undefined ? s.ackVersion : { ...s.ackVersion, [key]: serverVersion },
    }));
    if (entry.next) {
      get().clear(key, token);
      entry.next();
      return;
    }
    set((s) => ({
      writes: { ...s.writes, [key]: { ...entry, status: 'saved', retrying: false } },
    }));
    setTimeout(() => {
      if (get().writes[key]?.status === 'saved') get().clear(key, token);
    }, SAVED_FLASH_MS);
  },

  failed: (key, token, refusal, retry) => {
    const entry = get().writes[key];
    if (!entry || entry.token !== token) return;
    // The refused value has already been replaced, so its refusal has no subject.
    if (entry.next) {
      get().clear(key, token);
      entry.next();
      return;
    }
    set((s) => ({
      writes: {
        ...s.writes,
        [key]: { ...entry, status: 'failed', retrying: false, refusal, retry },
      },
    }));
  },

  clear: (key, token) =>
    set((s) => {
      const entry = s.writes[key];
      if (!entry || (token !== undefined && entry.token !== token)) return s;
      return { writes: without(s.writes, key) };
    }),

  reset: () => set({ writes: {}, savedAt: {}, ackVersion: {} }),
}));

/** The write of one field, or `undefined` when nothing is outstanding. */
export function useFieldWrite(
  taskId: string | null | undefined,
  field: string,
): FieldWrite | undefined {
  return useFieldWriteStore((s) => (taskId ? s.writes[fieldWriteKey(taskId, field)] : undefined));
}

/** Every refused write, oldest attempt first. */
export function failedFieldWrites(writes: Record<string, FieldWrite>): FieldWrite[] {
  return Object.values(writes)
    .filter((w) => w.status === 'failed')
    .sort((a, b) => a.token - b.token);
}

/** Retry every refused write. */
export function retryAllFieldWrites(): void {
  for (const w of failedFieldWrites(useFieldWriteStore.getState().writes)) w.retry?.();
}

/** Revert every refused write. The cache already holds the server's values again. */
export function revertAllFieldWrites(): void {
  const { writes, clear } = useFieldWriteStore.getState();
  for (const w of failedFieldWrites(writes)) clear(fieldWriteKey(w.taskId, w.field));
}
