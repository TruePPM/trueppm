import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import type { UpdateTaskPayload } from '@/hooks/useTaskMutations';
import { sendFieldWrite } from '@/lib/fieldWrites';
import {
  fieldWriteKey,
  useFieldWrite,
  useFieldWriteStore,
  type FieldWrite,
} from '@/stores/fieldWriteStore';

/** Long text also commits after this long without a keystroke. */
export const IDLE_COMMIT_MS = 5000;

/**
 * A host's reason not to commit right now, e.g. the Schedule's Read mode. `announce`
 * tells the user; it runs when they leave the field, not when the surface unmounts.
 */
export interface CommitGate {
  refused: boolean;
  announce: () => void;
}

const OPEN_GATE: CommitGate = { refused: false, announce: () => {} };

const CommitGateContext = createContext<CommitGate>(OPEN_GATE);

/** Applies a host's gate to every field below it, registered sections included. */
export const CommitGateProvider = CommitGateContext.Provider;

export interface UseTaskFieldOptions {
  /** `null` while the host shows no task. */
  task: { id: string; name: string; serverVersion?: number } | null;
  projectId: string;
  /** Payload field name; also the identity the write is tracked under. */
  field: string;
  /** What the person calls the field. */
  label: string;
  /** The stored value, in the input's own string form. */
  serverValue: string;
  /** The PATCH for a typed value, or `null` when it cannot be sent (a blank name). */
  toPatch: (value: string) => Partial<UpdateTaskPayload> | null;
  mutate: (payload: UpdateTaskPayload) => void;
  /** Commit after this long without typing. For long text only. */
  idleMs?: number;
  /** Overrides the gate from context, for a field rendered by the gate's own host. */
  gate?: CommitGate;
}

export interface TaskField {
  value: string;
  /** Typed but not committed yet. */
  dirty: boolean;
  /** The stored value changed under an edit in progress. */
  changedElsewhere: boolean;
  onChange: (value: string) => void;
  /** Leaving the field: send what was typed, if it differs. */
  commit: () => void;
  /** Drop what was typed. Returns whether there was anything to drop. */
  cancel: () => boolean;
  write: FieldWrite | undefined;
}

/** Uncommitted text, with the task it was typed for and what the field held then. */
interface Edit {
  options: UseTaskFieldOptions;
  value: string;
  startValue: string;
  startVersion: number | undefined;
}

/**
 * One text field of a task that commits when the user leaves it: on blur, when the
 * field unmounts, and when its host moves to another task.
 *
 * The input is never seeded. Until the user types, it shows the stored value itself,
 * so a value that arrives late (a row that gains its notes after the first paint) is
 * simply shown, and leaving an untouched field can never write anything back.
 */
export function useTaskField(options: UseTaskFieldOptions): TaskField {
  const { task, field, serverValue, idleMs } = options;
  const taskId = task?.id ?? null;
  const write = useFieldWrite(taskId, field);
  const contextGate = useContext(CommitGateContext);
  const [draft, setDraft] = useState<{ taskId: string; value: string } | null>(null);
  const edit = useRef<Edit | null>(null);
  const idleSent = useRef<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const latest = useRef(options);
  latest.current = options;
  const gate = useRef(contextGate);
  gate.current = options.gate ?? contextGate;

  const drop = useCallback(() => {
    clearTimeout(timer.current);
    edit.current = null;
    idleSent.current = null;
    setDraft(null);
  }, []);

  const send = useCallback(
    (from: 'leave' | 'idle' | 'unmount') => {
      clearTimeout(timer.current);
      const e = edit.current;
      if (!e?.options.task) return;
      const { options: at, value } = e;
      const id = e.options.task.id;
      if (gate.current.refused) {
        // The text stays in the field. Only the write is refused.
        if (from === 'leave') gate.current.announce();
        return;
      }
      const finish = () => (from === 'idle' ? undefined : drop());
      if (value === idleSent.current) return finish();
      const patch = at.toPatch(value);
      // Never drop half-typed text on the idle timer: the user is still in the field.
      if (patch === null) return finish();
      const now = latest.current.task?.id === id ? latest.current : at;
      const key = fieldWriteKey(id, at.field);
      const open = useFieldWriteStore.getState().writes[key];
      if (open?.status !== 'pending' && value === now.serverValue) {
        // Typed back to the stored value: nothing to send, and any refusal is moot.
        useFieldWriteStore.getState().clear(key);
        return finish();
      }
      // If the stored value moved while the user was typing, declare the version the edit
      // started from, so the server can refuse the overlap instead of overwriting it.
      const baseVersion =
        now.serverValue === e.startValue ? now.task?.serverVersion : e.startVersion;
      sendFieldWrite(at.mutate, {
        ...patch,
        id,
        projectId: at.projectId,
        baseVersion,
        fieldWrite: { field: at.field, label: at.label, taskName: at.task?.name ?? '', value },
      });
      if (from === 'idle') {
        idleSent.current = value;
        // The next stretch of typing starts from what was just sent.
        e.startValue = value;
      } else drop();
    },
    [drop],
  );

  // Moving to another task, or unmounting, is leaving the field. `edit` still holds the
  // old task, so the write goes to the row it was typed for.
  useEffect(() => () => send('unmount'), [taskId, send]);

  const onChange = useCallback(
    (value: string) => {
      const current = latest.current;
      if (!current.task) return;
      const id = current.task.id;
      if (edit.current?.options.task?.id === id) {
        edit.current.value = value;
        edit.current.options = current;
      } else {
        edit.current = {
          options: current,
          value,
          startValue: current.serverValue,
          startVersion: current.task.serverVersion,
        };
      }
      setDraft({ taskId: id, value });
      clearTimeout(timer.current);
      if (idleMs !== undefined) timer.current = setTimeout(() => send('idle'), idleMs);
    },
    [idleMs, send],
  );

  const commit = useCallback(() => send('leave'), [send]);
  const cancel = useCallback(() => {
    if (edit.current === null) return false;
    drop();
    return true;
  }, [drop]);

  const own = draft !== null && draft.taskId === taskId ? draft.value : null;
  const startValue = edit.current?.startValue;
  return {
    value: own ?? write?.value ?? serverValue,
    dirty: own !== null && own !== serverValue && own !== idleSent.current,
    changedElsewhere:
      own !== null && startValue !== undefined && serverValue !== startValue && serverValue !== own,
    onChange,
    commit,
    cancel,
    // A refusal describes the value that was sent, so it shows while that is still the text.
    // Once the user types over it, it is stale;
    // the count in the header and the shell still says the change has not landed.
    write:
      own !== null && own !== idleSent.current && write?.status === 'failed' ? undefined : write,
  };
}
