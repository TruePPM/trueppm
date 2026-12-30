import { useId, useMemo, useRef, useState, useContext } from 'react';
import { LinksStateContext, linksRefusal } from '../../linksState';
import { Button } from '@/components/Button';
import { usePlaceTasks, type PlacementUnlinkedChoice } from '@/hooks/useTaskMutations';
import { describeWriteRefusal } from '@/lib/writeRefusal';
import type { Task, TaskLink } from '@/types';
import {
  PLACEMENT_CHOICES,
  needsSlipReason,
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
 * When the server refuses committed work for want of a slip reason (the caller
 * holds the accept authority), a reason field appears and the next click sends it.
 */
export function PlaceByDependenciesSection(props: PlaceByDependenciesSectionProps) {
  const linksState = useContext(LinksStateContext);
  // "N tasks have no dependencies" is a claim only a loaded list can make (#3382).
  // Say why instead of drawing nothing: the phone sheet holds only this section.
  if (linksState !== 'ready') {
    return (
      <p role="status" className="text-sm text-neutral-text-secondary">
        Place by dependencies: {linksRefusal(linksState)}
      </p>
    );
  }
  return <PlaceByDependenciesForm {...props} />;
}

/**
 * Mounted only once the links are known: the preselected choice is latched on
 * first render, so it must not be suggested from a still-empty link list (#3382).
 */
function PlaceByDependenciesForm({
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
  const [reasonNeeded, setReasonNeeded] = useState(false);
  const [slipReason, setSlipReason] = useState('');
  // A fresh Idempotency-Key per click. It is cleared once the request settles and
  // this mutation never retries, so the client does not resend a key: a second
  // click is a second placement. The key only lets the server replay a request
  // that reaches it twice.
  const keyRef = useRef<string | null>(null);
  const place = usePlaceTasks(projectId);

  const submit = () => {
    if (!floorDate || tasks.length === 0) return;
    // Checked at press time: a mutation fired offline waits and writes later, unseen.
    if (!navigator.onLine) {
      setLine('You’re offline — nothing was placed.');
      return;
    }
    keyRef.current ??= crypto.randomUUID();
    writePlacementPreference(prefKey, choice);
    place.mutate(
      {
        taskIds: tasks.map((t) => t.id),
        floorDate,
        unlinked: choice,
        idempotencyKey: keyRef.current,
        ...(reasonNeeded && slipReason.trim() ? { slipReason: slipReason.trim() } : {}),
      },
      {
        onSuccess: (data) => {
          keyRef.current = null;
          setLine(data.placement ? placementResultLine(data.placement) : '');
          const again = data.placement ? needsSlipReason(data.placement) : false;
          setReasonNeeded(again);
          if (!again) setSlipReason('');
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
          {/* Scrolls rather than pushing the choices off a phone screen. */}
          <ul
            // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scroll region must be reachable by keyboard
            tabIndex={0}
            aria-label="Tasks with no dependencies"
            className="max-h-40 overflow-y-auto text-xs text-neutral-text-secondary list-disc pl-5
              focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary"
          >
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
      {reasonNeeded && (
        <label htmlFor={`${uid}-reason`} className="block text-sm text-neutral-text-primary">
          Reason for moving committed work later
          <input
            id={`${uid}-reason`}
            type="text"
            required
            value={slipReason}
            onChange={(e) => setSlipReason(e.target.value)}
            className="mt-1 block min-h-11 w-full rounded-control border border-neutral-border px-2"
          />
        </label>
      )}
      <Button
        variant="secondary"
        size="sm"
        className="min-h-11"
        onClick={submit}
        disabled={disabled || place.isPending || !floorDate || n === 0}
      >
        {place.isPending
          ? 'Placing…'
          : n === 0
            ? 'Nothing left to place'
            : `Place ${n} ${n === 1 ? 'task' : 'tasks'}`}
      </Button>
      <p role="status" aria-live="polite" className="text-sm text-neutral-text-primary">
        {line}
      </p>
    </section>
  );
}
