import { Link } from 'react-router';
import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { Button } from '@/components/Button';
import { BottomSheet } from '@/components/ui/BottomSheet';
import { useIterationLabel } from '@/hooks/useIterationLabel';
import { useProject } from '@/hooks/useProject';
import { useUserDateFormat } from '@/hooks/useUserDateFormat';
import type { ApiSprint, Task } from '@/types';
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
  canEdit: boolean;
  canLink: boolean;
  onOpenTask: (taskId: string) => void;
}

type Bucket = 'placeable' | 'unlinked';

const RING =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand-primary';

/** The two diagnoses on a phone (5C): a card each, opening a full-screen list. */
export function MobileUnscheduled(props: MobileUnscheduledProps) {
  const itl = useIterationLabel();
  const { projectId, tasks } = props;
  const { data, isPending, isError, refetch } = useUnscheduled(projectId);
  const [open, setOpen] = useState<Bucket | null>(null);
  const byId = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks]);
  const remaining = open && data ? data.counts[open] : 0;
  // The last act empties the list: close it rather than leave a blank screen.
  useEffect(() => {
    if (open && data && remaining === 0) setOpen(null);
  }, [open, data, remaining]);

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
        <Button variant="secondary" size="md" onClick={() => void refetch()}>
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
  // Said here even with no card: this list leaves those rows out, so nothing else would.
  const line = leftOut(data.counts, named, itl);
  if (cards.length === 0 && line === null) return null;

  return (
    <div className="flex shrink-0 flex-col gap-2 border-b border-neutral-border p-3">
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
    </div>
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
                      disabled={n === 0}
                      onClick={() => pick('start')}
                    >
                      Set start for {n}…
                    </Button>
                    <Button
                      variant="secondary"
                      size="lg"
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
                      className="flex-1"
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
                        className="flex-1"
                        disabled={n === 0}
                        onClick={() => pick(canLink ? 'link' : 'start')}
                      >
                        {canLink ? `Link ${n} after…` : `Set start for ${n}…`}
                      </Button>
                      <Button
                        variant="secondary"
                        size="lg"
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
