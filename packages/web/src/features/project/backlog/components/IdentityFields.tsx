import { useId } from 'react';
import { FieldWriteStatus, fieldWriteClass } from '@/components/FieldWrite/FieldWriteStatus';
import type { UpdateTaskPayload } from '@/hooks/useTaskMutations';
import { IDLE_COMMIT_MS, useTaskField } from '@/hooks/useTaskField';
import type { Task } from '@/types';
import { fieldKeys } from './useBacklogDrawer';

const INPUT =
  'rounded-control border border-neutral-border bg-neutral-surface px-2 text-sm text-neutral-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1';

/** Name and description of a story or an epic, each saved when the user leaves it. */
export function IdentityFields({
  task,
  projectId,
  mutate,
  nameLabel,
  noun,
  rows,
  placeholder,
}: {
  task: Task;
  projectId: string;
  mutate: (payload: UpdateTaskPayload) => void;
  /** The visible label: a story has a title, an epic a name. */
  nameLabel: 'Title' | 'Name';
  noun: 'Story' | 'Epic';
  rows: number;
  placeholder?: string;
}) {
  const ids = useId();
  const name = useTaskField({
    task,
    projectId,
    field: 'name',
    label: nameLabel,
    serverValue: task.name,
    toPatch: (v) => (v.trim() === '' ? null : { name: v.trim() }),
    mutate,
  });
  const notes = useTaskField({
    task,
    projectId,
    field: 'notes',
    label: 'Description',
    serverValue: task.notes ?? '',
    toPatch: (v) => ({ notes: v }),
    mutate,
    idleMs: IDLE_COMMIT_MS,
  });
  const blank = name.dirty && name.value.trim() === '';
  return (
    <>
      <div className="flex flex-col gap-1">
        <label htmlFor={`${ids}-name`} className="text-xs font-medium text-neutral-text-secondary">
          {nameLabel}
        </label>
        <input
          id={`${ids}-name`}
          type="text"
          value={name.value}
          onChange={(e) => name.onChange(e.target.value)}
          onBlur={name.commit}
          onKeyDown={fieldKeys(name)}
          aria-label={`${noun} ${nameLabel.toLowerCase()}`}
          aria-invalid={blank || name.write?.status === 'failed' || undefined}
          className={`h-9 ${INPUT} ${fieldWriteClass(name.write)}`}
        />
        {blank && (
          <p className="text-xs text-neutral-text-secondary">
            {nameLabel} can’t be blank. Leaving it blank keeps the saved one.
          </p>
        )}
        <FieldWriteStatus write={name.write} inputId={`${ids}-name`} />
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor={`${ids}-notes`} className="text-xs font-medium text-neutral-text-secondary">
          Description
        </label>
        <textarea
          id={`${ids}-notes`}
          value={notes.value}
          onChange={(e) => notes.onChange(e.target.value)}
          onBlur={notes.commit}
          onKeyDown={fieldKeys(notes, { multiline: true })}
          rows={rows}
          placeholder={placeholder}
          aria-label={`${noun} description`}
          aria-invalid={notes.write?.status === 'failed' || undefined}
          className={`resize-y py-1.5 ${INPUT} ${fieldWriteClass(notes.write)}`}
        />
        <FieldWriteStatus write={notes.write} inputId={`${ids}-notes`} />
      </div>
    </>
  );
}
