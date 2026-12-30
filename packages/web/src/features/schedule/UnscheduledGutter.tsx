import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router';
import { Button } from '@/components/Button';
import { useIterationLabel } from '@/hooks/useIterationLabel';
import { useProject } from '@/hooks/useProject';
import { usePromoteTask } from '@/hooks/useTaskMutations';
import { useScheduleStore } from '@/stores/scheduleStore';
import type { ApiSprint, Task } from '@/types';
import type { GanttScaleData } from './engine';
import { leftToDate } from './engine';
import { formatShortDate } from './scheduleUtils';
import { UnscheduledDragPreview } from './UnscheduledDragPreview';
import { UnscheduledDropIndicator } from './UnscheduledDropIndicator';
import { TargetedGroups } from './unscheduled/TargetedGroups';
import { PlaceableTray, UnlinkedTray, type TrayProps } from './unscheduled/UnscheduledTrays';
import { useUnscheduled, type Unscheduled } from './unscheduled/useUnscheduled';
import { useUnscheduledActions } from './unscheduled/useUnscheduledActions';
import { PLACEABLE, UNLINKED, leftOut, notComputable, taskCount } from './unscheduled/wording';

interface UnscheduledGutterProps {
  tasks: Task[];
  projectId: string;
  /** Converts a pointer's X to a date. */
  scaleData: GanttScaleData | null;
  canvasScrollRef: RefObject<HTMLDivElement | null>;
  sprints?: ApiSprint[];
  /** False for a viewer: the counts and rows read, and nothing offers to change them. */
  canEdit: boolean;
  canLink: boolean;
  /** Select the tasks of a dependency loop in the outline. */
  onShowTasks: (taskIds: string[]) => void;
}

interface DragState {
  task: Task;
  x: number;
  y: number;
  dropDate: string | null;
}

type Bucket = 'placeable' | 'unlinked';

const LINK =
  'rounded-control text-brand-primary underline underline-offset-2 focus-visible:outline-none ' +
  'focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1';

/** One half of the strip: what is wrong, how many, and the button that opens its tray. */
function StripHalf({
  bucket,
  count,
  diagnosis,
  verb,
  open,
  trayId,
  onToggle,
  extra,
}: {
  bucket: { glyph: string; word: string };
  count: number;
  diagnosis: string;
  verb: string;
  open: boolean;
  trayId: string;
  onToggle: () => void;
  extra?: ReactNode;
}) {
  const name = `${bucket.word}, ${taskCount(count)}`;
  return (
    <div
      role="group"
      aria-label={name}
      className="flex min-w-0 flex-1 items-center gap-2 px-4 [&+&]:border-l [&+&]:border-neutral-border"
    >
      <span aria-hidden="true" className="text-neutral-text-secondary">
        {bucket.glyph}
      </span>
      <span className="shrink-0 text-sm font-semibold text-neutral-text-primary">
        {bucket.word}
      </span>
      <span className="tppm-mono shrink-0 text-sm text-neutral-text-primary">{count}</span>
      <span
        className="min-w-0 flex-1 truncate text-sm text-neutral-text-secondary"
        title={diagnosis}
      >
        {diagnosis}
      </span>
      {extra}
      <Button
        variant="secondary"
        size="sm"
        aria-expanded={open}
        aria-controls={open ? trayId : undefined}
        aria-label={`${verb}. ${name}`}
        onClick={onToggle}
      >
        {verb} <span aria-hidden="true">{open ? '▴' : '▾'}</span>
      </Button>
    </div>
  );
}

/**
 * Unscheduled work, docked under the Schedule: two diagnoses, each with its own act
 * (#2986). The server decides which tasks are in which half; this renders its answer.
 *
 * Nothing renders when both halves are empty. The live region, the drag portals and the
 * trays' toasts are siblings of that gate, not children: the act that empties the strip is
 * the one whose outcome most needs saying (#3131).
 */
export function UnscheduledGutter({
  tasks,
  projectId,
  scaleData,
  canvasScrollRef,
  sprints = [],
  canEdit: mayEdit,
  canLink,
  onShowTasks,
}: UnscheduledGutterProps) {
  // A slim row carries no `can_edit`, so the tray writes nothing until the full rows (#3382).
  const canEdit = mayEdit && !tasks.some((t) => t.isSlim);
  const uid = useId();
  const itl = useIterationLabel();
  const { data: project } = useProject(projectId);
  const { data, isError, isPending, refetch } = useUnscheduled(projectId);
  const actions = useUnscheduledActions(projectId);
  const byId = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks]);
  const [open, setOpen] = useState<Bucket | null>(null);
  const [targetedOpen, setTargetedOpen] = useState(false);

  const placeable = data?.counts.placeable ?? 0;
  const unlinked = data?.counts.unlinked ?? 0;
  const total = placeable + unlinked;
  const shown: Bucket | null =
    (open === 'placeable' && placeable > 0) || (open === 'unlinked' && unlinked > 0) ? open : null;

  const groups = useMemo(() => {
    const sprintById = new Map(sprints.map((s) => [s.id, s]));
    return Object.entries(data?.targeted ?? {})
      .map(([sprintId, taskIds]) => ({
        sprintId,
        taskIds,
        sprint: sprintById.get(sprintId) ?? null,
      }))
      .sort((a, b) =>
        (a.sprint?.start_date ?? '\uffff').localeCompare(b.sprint?.start_date ?? '\uffff'),
      );
  }, [data?.targeted, sprints]);

  // Reveal bridge (#1798): the "N planned" badge on a phase row opens the sprint groups
  // and scrolls one into view. The store's `nonce` makes a repeat click fire again.
  const revealRequest = useScheduleStore((s) => s.revealGutterSprint);
  useEffect(() => {
    if (!revealRequest) return;
    setTargetedOpen(true);
    const { sprintId } = revealRequest;
    if (!sprintId) return;
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const timer = setTimeout(() => {
      document
        .querySelector(`[data-sprint-group="${sprintId}"]`)
        ?.scrollIntoView({ block: 'nearest', behavior: reduce ? 'auto' : 'smooth' });
    }, 50);
    return () => clearTimeout(timer);
  }, [revealRequest]);

  // When the strip empties under the user's focus, hand it to the outline rather than let
  // the browser drop it to the page (#3131, WCAG 2.4.3). A removed node fires no blur, so
  // the flag is still true exactly when focus was lost.
  const focusInside = useRef(false);
  useEffect(() => {
    if (total > 0 || !focusInside.current) return;
    focusInside.current = false;
    if (document.activeElement !== null && document.activeElement !== document.body) return;
    document.querySelector<HTMLElement>('[data-row-id][tabindex="0"]')?.focus();
  }, [total]);

  // --------------------------------------------------------------- drag to schedule
  const [drag, setDrag] = useState<DragState | null>(null);
  const liveRef = useRef<HTMLDivElement>(null);
  const { mutate: promote } = usePromoteTask();
  const announce = (sentence: string) => {
    if (liveRef.current) liveRef.current.textContent = sentence;
  };
  const drop = useCallback(
    (task: Task, date: string) => {
      if (!navigator.onLine) {
        announce('You are offline. Reconnect to schedule this task.');
        return;
      }
      promote(
        { id: task.id, projectId, planned_start: date },
        {
          onSuccess: () => announce(`Scheduled ${task.name} to start ${formatShortDate(date)}.`),
          onError: () => announce(`Could not schedule ${task.name}.`),
        },
      );
    },
    [promote, projectId],
  );
  const dragging = drag !== null;
  const dragRef = useRef(drag);
  dragRef.current = drag;
  useEffect(() => {
    if (!dragging) return;
    const onMove = (e: PointerEvent) => {
      const canvas = canvasScrollRef.current;
      let dropDate: string | null = null;
      if (canvas && scaleData) {
        const r = canvas.getBoundingClientRect();
        const over =
          e.clientX >= r.left &&
          e.clientX <= r.right &&
          e.clientY >= r.top &&
          e.clientY <= r.bottom;
        // Viewport X to canvas X: the canvas scrolls under the pointer (rule 57).
        if (over) {
          const x = e.clientX - r.left + canvas.scrollLeft;
          dropDate = leftToDate(x, scaleData).toISOString().slice(0, 10);
        }
      }
      setDrag((d) => d && { ...d, x: e.clientX, y: e.clientY, dropDate });
    };
    const onUp = () => {
      const now = dragRef.current;
      setDrag(null);
      if (now?.dropDate) drop(now.task, now.dropDate);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setDrag(null);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('keydown', onKey);
    };
  }, [dragging, canvasScrollRef, scaleData, drop]);
  const startDrag = useCallback(
    (task: Task, x: number, y: number) => setDrag({ task, x, y, dropDate: null }),
    [],
  );
  const canvasRect = drag?.dropDate ? canvasScrollRef.current?.getBoundingClientRect() : undefined;
  const dropX =
    drag?.dropDate && scaleData
      ? (new Date(`${drag.dropDate}T00:00:00Z`).getTime() - scaleData.start.getTime()) *
          scaleData.pxPerMs -
        (canvasScrollRef.current?.scrollLeft ?? 0)
      : null;

  // ------------------------------------------------------------------------- render
  const trayId = `${uid}-tray`;
  const targetedId = `${uid}-targeted`;
  const tray = (answer: Unscheduled): TrayProps => ({
    id: trayId,
    projectId,
    data: answer,
    allTasks: tasks,
    byId,
    sprints,
    today: project?.server_date,
    actions,
    canEdit,
    canLink,
    onDragStart: startDrag,
  });
  const blocked = data ? notComputable(data, byId) : null;
  const named = groups.flatMap((g) => g.sprint ?? []);
  const line = data ? leftOut(data.counts, named, itl) : null;

  return (
    <>
      {(isPending || isError || total > 0) && (
        <section
          aria-label="Unscheduled tasks"
          onFocus={() => {
            focusInside.current = true;
          }}
          onBlur={() => {
            focusInside.current = false;
          }}
          className="flex min-h-12 shrink flex-col border-t-2 border-neutral-border bg-neutral-surface-sunken"
        >
          {data && shown === 'placeable' && <PlaceableTray {...tray(data)} />}
          {data && shown === 'unlinked' && <UnlinkedTray {...tray(data)} />}
          <div className="flex h-12 shrink-0 items-stretch border-t border-neutral-border">
            {isPending && (
              <div
                role="status"
                aria-label="Loading unscheduled counts"
                className="flex flex-1 gap-4 px-4"
              >
                {[0, 1].map((half) => (
                  <span
                    key={half}
                    className="my-3 flex-1 rounded-control bg-neutral-border/50 motion-safe:animate-pulse"
                  />
                ))}
              </div>
            )}
            {!data && isError && (
              <div
                role="alert"
                className="flex flex-1 items-center gap-3 px-4 text-sm text-neutral-text-primary"
              >
                Counts couldn&apos;t load. Dated rows are unaffected.
                <Button variant="secondary" size="sm" onClick={() => void refetch()}>
                  Retry
                </Button>
              </div>
            )}
            {data && placeable > 0 && (
              <StripHalf
                bucket={blocked ? { ...PLACEABLE, glyph: '⊘' } : PLACEABLE}
                count={placeable}
                diagnosis={blocked ?? 'linked · the engine has a start'}
                verb="Review dates"
                open={shown === 'placeable'}
                trayId={trayId}
                onToggle={() => setOpen(shown === 'placeable' ? null : 'placeable')}
                extra={
                  data.cycle && (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => onShowTasks([...new Set(data.cycle)])}
                    >
                      Show cycle
                    </Button>
                  )
                }
              />
            )}
            {data && unlinked > 0 && (
              <StripHalf
                bucket={UNLINKED}
                count={unlinked}
                diagnosis="no dependencies · nothing to place them from"
                verb={canEdit ? 'Link or date' : 'Review'}
                open={shown === 'unlinked'}
                trayId={trayId}
                onToggle={() => setOpen(shown === 'unlinked' ? null : 'unlinked')}
              />
            )}
          </div>
          {line && (
            <p className="shrink-0 border-t border-neutral-border px-4 py-1.5 text-xs text-neutral-text-secondary">
              {line}
              {(data?.counts.backlog ?? 0) > 0 && (
                <>
                  {' '}
                  <Link className={LINK} to={`/projects/${projectId}/product-backlog`}>
                    Open Backlog
                  </Link>
                </>
              )}
              {groups.length > 0 && (
                <>
                  {' · '}
                  <button
                    type="button"
                    className={LINK}
                    aria-expanded={targetedOpen}
                    aria-controls={targetedOpen ? targetedId : undefined}
                    onClick={() => setTargetedOpen((v) => !v)}
                  >
                    {named.length === 1 ? named[0].name : itl.plural}
                  </button>
                </>
              )}
            </p>
          )}
        </section>
      )}
      {/* Outside the gate: a phase's "N planned" badge opens these with no strip showing. */}
      {targetedOpen && groups.length > 0 && (
        <TargetedGroups id={targetedId} groups={groups} byId={byId} />
      )}
      <div ref={liveRef} aria-live="polite" aria-atomic="true" className="sr-only" />
      {drag &&
        createPortal(
          <UnscheduledDragPreview task={drag.task} x={drag.x} y={drag.y} />,
          document.body,
        )}
      {drag?.dropDate &&
        canvasRect &&
        dropX !== null &&
        createPortal(
          <UnscheduledDropIndicator
            x={dropX}
            canvasRect={canvasRect}
            dateLabel={formatShortDate(drag.dropDate)}
          />,
          document.body,
        )}
    </>
  );
}
