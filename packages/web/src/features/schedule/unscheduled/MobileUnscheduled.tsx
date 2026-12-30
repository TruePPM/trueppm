import { Link } from 'react-router';
import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { Button } from '@/components/Button';
import { BottomSheet } from '@/components/ui/BottomSheet';
import { toast } from '@/components/Toast/toast';
import { useCurrentUser } from '@/hooks/useCurrentUser';
import { useDemoMode } from '@/hooks/useDemoMode';
import { useIterationLabel } from '@/hooks/useIterationLabel';
import { useProject } from '@/hooks/useProject';
import { useUserDateFormat } from '@/hooks/useUserDateFormat';
import type { ApiSprint, Task, TaskLink } from '@/types';
import { PlaceByDependenciesSection } from '../buildMode/bulkEdit/PlaceByDependenciesSection';
import { compareWbs } from '../mobile/mobileScheduleGeometry';
import { BulkForm, type BulkFormKind } from './BulkForms';
import { useUnscheduled, type Unscheduled } from './useUnscheduled';
import { useUnscheduledActions } from './useUnscheduledActions';
import { useTraySelection } from './useTraySelection';
import {
  PLACEABLE,
  UNLINKED,
  dateSpan,
  drivenBy,
  engineRunLabel,
  leftOut,
  notComputable,
  taskCount,
} from './wording';

interface MobileUnscheduledProps {
  projectId: string;
  tasks: Task[];
  sprints: ApiSprint[];
  /** The project's dependencies: which tasks the placement has to ask about. */
  links: TaskLink[];
  canEdit: boolean;
  canLink: boolean;
  onOpenTask: (taskId: string) => void;
}

type Bucket = 'placeable' | 'unlinked';

/** `tasks/bulk`'s operation cap (`TASK_BULK_MAX_OPERATIONS`): one placement names no more. */
const PLACEMENT_MAX = 500;

const RING =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand-primary';

/**
 * The two diagnoses on a phone (5C): a card each, opening a full-screen list.
 *
 * In the read-only demo the cards start behind one 48px line (#4069, #4050 design
 * section 7): a visitor cannot act on them, and the phone list is what they came
 * to see. Opening it is component state only, because the demo login is shared.
 */
export function MobileUnscheduled(given: MobileUnscheduledProps) {
  // A slim row carries no `can_edit`, so the tray writes nothing until the full rows (#3382).
  const props = { ...given, canEdit: given.canEdit && !given.tasks.some((t) => t.isSlim) };
  const itl = useIterationLabel();
  const { projectId, tasks } = props;
  const { data, isPending, isError, refetch } = useUnscheduled(projectId);
  const [open, setOpen] = useState<Bucket | null>(null);
  const [placing, setPlacing] = useState(false);
  const { isDemoReadOnly } = useDemoMode();
  const [expanded, setExpanded] = useState(false);
  const bodyId = useId();
  const byId = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks]);
  const remaining = open && data ? data.counts[open] : 0;
  // The last act empties the list: close it rather than leave a blank screen.
  useEffect(() => {
    if (open && data && remaining === 0) setOpen(null);
  }, [open, data, remaining]);
  // Both diagnoses, in list order (the order a chain follows). Backlog and targeted
  // rows are unscheduled by design, so the server puts neither in these two.
  const datable = useMemo(() => {
    if (!data) return [];
    const ids = [...data.placeable.map((row) => row.id), ...data.unlinked_ids];
    return ids
      .flatMap((id) => byId.get(id) ?? [])
      .sort((a, b) => compareWbs(a.wbs ?? '', b.wbs ?? ''));
  }, [data, byId]);

  const startPlacing = () => {
    if (!navigator.onLine) {
      toast.info('You’re offline — nothing was placed.');
      return;
    }
    setPlacing(true);
  };

  if (isPending) {
    return (
      <div
        role="status"
        aria-label="Loading unscheduled counts"
        className="flex flex-col gap-2 p-3"
      >
        {[0, 1].map((card) => (
          <span
            key={card}
            className="h-14 rounded-card bg-neutral-border/50 motion-safe:animate-pulse"
          />
        ))}
      </div>
    );
  }
  if (!data) {
    if (!isError) return null;
    return (
      <div
        role="alert"
        className="flex items-center gap-3 px-4 py-2 text-sm text-neutral-text-primary"
      >
        Counts couldn&apos;t load. Dated rows are unaffected.
        <Button variant="secondary" size="md" className="min-h-11" onClick={() => void refetch()}>
          Retry
        </Button>
      </div>
    );
  }
  const cards = [
    {
      bucket: 'placeable' as const,
      ...PLACEABLE,
      text: notComputable(data, byId) ?? 'Linked. Accept the engine’s dates.',
    },
    {
      bucket: 'unlinked' as const,
      ...UNLINKED,
      text: `No dependencies. Link, date or assign to a ${itl.lower}.`,
    },
  ].filter((card) => data.counts[card.bucket] > 0);
  const named = props.sprints.filter((s) => s.id in data.targeted);
  // As on the desktop strip, the left-out line goes with the two counts (#2986).
  // The sheet outlives an emptied tray: its result line says what was not placed.
  if (cards.length === 0 && !placing) return null;
  const line = leftOut(data.counts, named, itl);
  const collapsible = isDemoReadOnly && cards.length > 0;
  const shown = !collapsible || expanded;
  const total = data.counts.placeable + data.counts.unlinked;

  return (
    <div className="flex shrink-0 flex-col border-b border-neutral-border">
      {collapsible && (
        <button
          type="button"
          aria-label={`Unscheduled, ${taskCount(total)}`}
          aria-expanded={expanded}
          aria-controls={bodyId}
          onClick={() => setExpanded((v) => !v)}
          className={`flex h-12 w-full items-center gap-2 px-4 text-left text-sm font-semibold text-neutral-text-primary active:bg-neutral-surface ${RING}`}
        >
          <span aria-hidden="true" className="text-neutral-text-secondary">
            {expanded ? '▾' : '▸'}
          </span>
          <span>Unscheduled</span>
          <span className="tppm-mono rounded-chip bg-neutral-surface px-1.5 text-xs text-neutral-text-secondary">
            {total}
          </span>
        </button>
      )}
      <div id={bodyId} hidden={!shown} className={shown ? 'flex flex-col gap-2 p-3' : undefined}>
        {cards.map(({ bucket, glyph, word, text }) => (
          <button
            key={bucket}
            type="button"
            aria-label={`${word}, ${taskCount(data.counts[bucket])}`}
            onClick={() => setOpen(bucket)}
            className={`flex min-h-14 w-full items-center gap-3 rounded-card border border-neutral-border bg-neutral-surface px-3 py-2 text-left active:bg-neutral-surface-sunken ${RING}`}
          >
            <span aria-hidden="true" className="text-neutral-text-secondary">
              {glyph}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-semibold text-neutral-text-primary">
                {word} · <span className="tppm-mono">{data.counts[bucket]}</span>
              </span>
              <span className="block text-xs text-neutral-text-secondary">{text}</span>
            </span>
            <span aria-hidden="true" className="text-neutral-text-secondary">
              ›
            </span>
          </button>
        ))}
        {props.canEdit && datable.length > 0 && (
          <Button variant="secondary" size="lg" className="min-h-11" onClick={startPlacing}>
            Place {taskCount(Math.min(datable.length, PLACEMENT_MAX))} by dependencies…
          </Button>
        )}
        {line && (
          <p className="text-xs text-neutral-text-secondary">
            {line}{' '}
            <Link
              className={`inline-flex min-h-11 items-center rounded-control text-brand-primary underline underline-offset-2 ${RING}`}
              to={`/projects/${projectId}/product-backlog`}
            >
              Open Backlog
            </Link>
          </p>
        )}
      </div>
      {open && remaining > 0 && (
        <UnscheduledSheet
          {...props}
          key={open}
          bucket={open}
          data={data}
          byId={byId}
          onClose={() => setOpen(null)}
        />
      )}
      {placing && (
        <PlacementSheet
          projectId={projectId}
          datable={datable}
          links={props.links}
          onClose={() => setPlacing(false)}
        />
      )}
    </div>
  );
}

/** "Place by dependencies" (ADR-1485 D5) for every datable row, with no selecting. */
function PlacementSheet({
  projectId,
  datable,
  links,
  onClose,
}: {
  projectId: string;
  datable: Task[];
  links: TaskLink[];
  onClose: () => void;
}) {
  const titleId = useId();
  const { user } = useCurrentUser();
  const { isDemoReadOnly } = useDemoMode();
  const tasks = useMemo(() => datable.slice(0, PLACEMENT_MAX), [datable]);
  return (
    <BottomSheet isOpen onClose={onClose} titleId={titleId} size="full" hasDragHandle={false}>
      <div className="flex h-full min-h-0 flex-col">
        <div className="flex min-h-12 shrink-0 items-center gap-2 border-b border-neutral-border px-3">
          <button
            type="button"
            onClick={onClose}
            className={`min-h-11 rounded-control px-2 text-sm text-brand-primary ${RING}`}
          >
            <span aria-hidden="true">‹ </span>Plan
          </button>
          <h2 id={titleId} className="flex-1 text-sm font-semibold text-neutral-text-primary">
            Unscheduled · {datable.length}
          </h2>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          {datable.length > PLACEMENT_MAX && (
            <p className="pb-2 text-xs text-neutral-text-secondary">
              One placement takes {PLACEMENT_MAX} tasks. Tasks left undated or not placed still
              count toward the next {PLACEMENT_MAX}. To reach the rest, choose Chain them in list
              order or Start them on the floor date.
            </p>
          )}
          <PlaceByDependenciesSection
            projectId={projectId}
            tasks={tasks}
            links={links}
            userId={user?.id}
            sharedLogin={isDemoReadOnly}
            disabled={isDemoReadOnly}
          />
        </div>
      </div>
    </BottomSheet>
  );
}

function UnscheduledSheet({
  projectId,
  tasks,
  sprints,
  canEdit,
  canLink,
  onOpenTask,
  bucket,
  data,
  byId,
  onClose,
}: MobileUnscheduledProps & {
  bucket: Bucket;
  data: Unscheduled;
  byId: ReadonlyMap<string, Task>;
  onClose: () => void;
}) {
  const titleId = useId();
  const itl = useIterationLabel();
  const { formatInstant } = useUserDateFormat();
  const { data: project } = useProject(projectId);
  const actions = useUnscheduledActions(projectId);
  const [form, setForm] = useState<BulkFormKind | null>(null);
  const [more, setMore] = useState(false);
  const placeable = bucket === 'placeable';
  const { word } = placeable ? PLACEABLE : UNLINKED;
  const { stale, computed_at: computedAt } = data._provenance;
  const blocked = notComputable(data, byId);
  const ready = !stale && blocked === null;

  const rows = useMemo(() => {
    const line = new Map(data.placeable.map((row) => [row.id, row]));
    const ids = placeable ? data.placeable.map((row) => row.id) : data.unlinked_ids;
    return ids.flatMap((id) => {
      const task = byId.get(id);
      return task ? [{ task, row: line.get(id) }] : [];
    });
  }, [data, placeable, byId]);
  const successorOnly = useMemo(() => new Set(data.successor_only_ids), [data.successor_only_ids]);
  // "Can be placed" opens with every row chosen: accepting them all is the job (S5-Phone 5C-2).
  const selection = useTraySelection(
    useMemo(() => rows.map((r) => r.task.id), [rows]),
    placeable && canEdit,
  );
  const n = selection.checked.length;
  const closeForm = useCallback(() => setForm(null), []);
  const pick = (kind: BulkFormKind) => {
    setMore(false);
    setForm(kind);
  };

  return (
    <BottomSheet isOpen onClose={onClose} titleId={titleId} size="full" hasDragHandle={false}>
      <div className="flex h-full min-h-0 flex-col">
        <div className="flex min-h-12 shrink-0 items-center gap-2 border-b border-neutral-border px-3">
          <button
            type="button"
            onClick={onClose}
            className={`min-h-11 rounded-control px-2 text-sm text-brand-primary ${RING}`}
          >
            <span aria-hidden="true">‹ </span>Plan
          </button>
          <h2 id={titleId} className="flex-1 text-sm font-semibold text-neutral-text-primary">
            {word} · {data.counts[bucket]}
          </h2>
          {canEdit && rows.length > 0 && !form && (
            <button
              type="button"
              onClick={selection.toggleAll}
              className={`min-h-11 rounded-control px-2 text-sm text-brand-primary ${RING}`}
            >
              {n === rows.length ? 'Clear' : 'Select all'}
            </button>
          )}
        </div>
        {form ? (
          <div className="min-h-0 flex-1 overflow-y-auto p-4">
            <BulkForm
              kind={form}
              projectId={projectId}
              taskIds={selection.checked}
              allTasks={tasks}
              sprints={sprints}
              today={project?.server_date}
              actions={actions}
              onClose={closeForm}
              touch
            />
          </div>
        ) : (
          <>
            <p className="shrink-0 px-4 py-2 text-xs text-neutral-text-secondary">
              {placeable
                ? (blocked ?? (stale ? 'recomputing…' : engineRunLabel(computedAt, formatInstant)))
                : 'The engine has nothing to place these from.'}
            </p>
            <ul className="min-h-0 flex-1 divide-y divide-neutral-border overflow-y-auto">
              {rows.map(({ task, row }) => (
                <li key={task.id} className="flex items-stretch">
                  {canEdit && (
                    <label className="flex min-h-11 w-11 shrink-0 items-center justify-center">
                      <input
                        type="checkbox"
                        className="h-5 w-5 focus-visible:ring-2 focus-visible:ring-brand-primary"
                        checked={selection.isChecked(task.id)}
                        onChange={() => selection.toggle(task.id)}
                        aria-label={`Select ${task.name}`}
                      />
                    </label>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      // The sheet sits above the drawer, so it goes first.
                      onClose();
                      onOpenTask(task.id);
                    }}
                    className={`min-h-11 min-w-0 flex-1 px-2 py-2 text-left ${RING}`}
                  >
                    <span className="block truncate text-sm text-neutral-text-primary">
                      {task.name}
                    </span>
                    {row && (
                      <span className="block text-xs text-neutral-text-secondary">
                        {drivenBy(row, byId)}
                      </span>
                    )}
                    {successorOnly.has(task.id) && (
                      <span className="block text-xs text-neutral-text-secondary">
                        has successors only · still needs a start
                      </span>
                    )}
                    {row && (
                      <span className="tppm-mono block text-xs text-neutral-text-primary">
                        {ready ? dateSpan(row) : stale ? 'recomputing…' : 'not computable'}
                      </span>
                    )}
                  </button>
                </li>
              ))}
            </ul>
            {canEdit && (
              <div className="flex shrink-0 flex-col gap-2 border-t border-neutral-border p-3">
                {more && (
                  <div className="flex gap-2">
                    <Button
                      variant="secondary"
                      size="lg"
                      className="min-h-11"
                      disabled={n === 0}
                      onClick={() => pick('start')}
                    >
                      Set start for {n}…
                    </Button>
                    <Button
                      variant="secondary"
                      size="lg"
                      className="min-h-11"
                      disabled={n === 0}
                      onClick={() => pick('sprint')}
                    >
                      Assign {n} to {itl.lower}…
                    </Button>
                  </div>
                )}
                <div className="flex gap-2">
                  {placeable ? (
                    <Button
                      variant="primary"
                      size="lg"
                      className="min-h-11 flex-1"
                      aria-disabled={!ready || n === 0 || actions.isPending || undefined}
                      onClick={() => {
                        if (ready && n > 0) {
                          void actions.acceptDates(selection.checked, data._provenance);
                        }
                      }}
                    >
                      Accept {n} engine {n === 1 ? 'date' : 'dates'}
                    </Button>
                  ) : (
                    <>
                      <Button
                        variant="primary"
                        size="lg"
                        className="min-h-11 flex-1"
                        disabled={n === 0}
                        onClick={() => pick(canLink ? 'link' : 'start')}
                      >
                        {canLink ? `Link ${n} after…` : `Set start for ${n}…`}
                      </Button>
                      <Button
                        variant="secondary"
                        size="lg"
                        className="min-h-11 min-w-11"
                        aria-expanded={more}
                        aria-label="More actions"
                        onClick={() => setMore((v) => !v)}
                      >
                        <span aria-hidden="true">⋯</span>
                      </Button>
                    </>
                  )}
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </BottomSheet>
  );
}
