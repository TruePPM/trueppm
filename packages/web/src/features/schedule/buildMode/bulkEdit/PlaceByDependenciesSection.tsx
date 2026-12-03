import { useId, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/Button';
import { usePlaceTasks, type PlacementUnlinkedChoice } from '@/hooks/useTaskMutations';
import { describeWriteRefusal } from '@/lib/writeRefusal';
import type { Task, TaskLink } from '@/types';
import {
  PLACEMENT_CHOICES,
  placementPreferenceKey,
  placementResultLine,
  readPlacementPreference,
  suggestedChoice,
  unlinkedTasks,
  writePlacementPreference,
} from './placeByDependencies';

export interface PlaceByDependenciesSectionProps {
  projectId: string | null;
  /** The sheet's selection, in list order — the order a chain follows. */
  tasks: Task[];
  links: TaskLink[];
  userId: string | number | null | undefined;
  /** A shared-credential deployment (rule 431): no stored preference read or written. */
  sharedLogin: boolean;
  disabled?: boolean;
}

function todayIso(): string {
  const d = new Date();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${mm}-${dd}`;
}

/**
 * "Place by dependencies" inside the bulk-edit sheet (ADR-1485 D5, #5132).
 *
 * Writes one start floor for the selection and lets the server place each task
 * after its predecessors. Tasks with no dependency are named, because the floor
 * alone does not say where they go; the planner picks what happens to them. The
 * last pick is remembered per person and project, never on a shared login.
 */
export function PlaceByDependenciesSection({
  projectId,
  tasks,
  links,
  userId,
  sharedLogin,
  disabled = false,
}: PlaceByDependenciesSectionProps) {
  const uid = useId();
  const unlinked = useMemo(() => unlinkedTasks(tasks, links), [tasks, links]);
  const prefKey = placementPreferenceKey(userId, projectId, sharedLogin);
  const [choice, setChoice] = useState<PlacementUnlinkedChoice>(
    () => readPlacementPreference(prefKey) ?? suggestedChoice(unlinked),
  );
  const [floorDate, setFloorDate] = useState(todayIso);
  const [line, setLine] = useState('');
  // One key per placement attempt: a network retry of the same click is replayed
  // by the server, a new click is a new placement.
  const keyRef = useRef<string | null>(null);
  const place = usePlaceTasks(projectId);

  const submit = () => {
    if (!floorDate || tasks.length === 0) return;
    keyRef.current ??= crypto.randomUUID();
    writePlacementPreference(prefKey, choice);
    place.mutate(
      {
        taskIds: tasks.map((t) => t.id),
        floorDate,
        unlinked: choice,
        idempotencyKey: keyRef.current,
      },
      {
        onSuccess: (data) => {
          keyRef.current = null;
          setLine(data.placement ? placementResultLine(data.placement) : '');
        },
        onError: (err) => {
          keyRef.current = null;
          setLine(
            describeWriteRefusal(err, 'The placement was not saved.')?.message ??
              'The placement was not saved.',
          );
        },
      },
    );
  };

  const n = tasks.length;
  return (
    <section
      aria-labelledby={`${uid}-title`}
      className="rounded-control border border-neutral-border p-3 space-y-3"
    >
      <h3 id={`${uid}-title`} className="text-sm font-semibold text-neutral-text-primary">
        Place by dependencies
      </h3>
      <p className="text-xs text-neutral-text-secondary">
        Each task starts after its predecessors, and never before this date.
      </p>
      <label htmlFor={`${uid}-floor`} className="block text-sm text-neutral-text-primary">
        Start no earlier than
        <input
          id={`${uid}-floor`}
          type="date"
          value={floorDate}
          onChange={(e) => setFloorDate(e.target.value)}
          className="mt-1 block min-h-11 w-full rounded-control border border-neutral-border px-2"
        />
      </label>
      {unlinked.length > 0 && (
        <fieldset className="space-y-1">
          <legend className="text-sm text-neutral-text-primary">
            {unlinked.length === 1
              ? '1 task has no dependencies:'
              : `${unlinked.length} tasks have no dependencies:`}
          </legend>
          <ul className="text-xs text-neutral-text-secondary list-disc pl-5">
            {unlinked.map((t) => (
              <li key={t.id}>{t.name}</li>
            ))}
          </ul>
          {PLACEMENT_CHOICES.map((c) => (
            <label key={c.value} className="flex min-h-11 items-center gap-2 text-sm">
              <input
                type="radio"
                name={`${uid}-unlinked`}
                value={c.value}
                checked={choice === c.value}
                onChange={() => setChoice(c.value)}
              />
              {c.label}
            </label>
          ))}
        </fieldset>
      )}
      <Button
        variant="secondary"
        size="sm"
        className="min-h-11"
        onClick={submit}
        disabled={disabled || place.isPending || !floorDate || n === 0}
      >
        {place.isPending ? 'Placing…' : `Place ${n} ${n === 1 ? 'task' : 'tasks'}`}
      </Button>
      <p role="status" aria-live="polite" className="text-sm text-neutral-text-primary">
        {line}
      </p>
    </section>
  );
}
