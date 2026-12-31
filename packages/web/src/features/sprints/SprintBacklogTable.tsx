import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router';
import type { TaskStatus } from '@/types';
import { KindTile } from '@/features/resources/KindTile';
import { tileKind } from '@/features/resources/resourceKind';
import type { SprintBacklogAssignee, SprintBacklogTask } from '@/hooks/useSprintBacklog';
import { useIterationLabel } from '@/hooks/useIterationLabel';
import { CarryoverLane } from './CarryoverLane';
import { sprintPoints } from './sprintMath';
import { ExternalLinkIcon } from '@/components/Icons';

interface Props {
  projectId: string;
  sprintId: string;
  tasks: SprintBacklogTask[];
  /** Called when the user clicks "+ Add task" or presses the `c` shortcut. */
  onAddTask?: () => void;
  /** Called when the user removes a task from this sprint (sets sprint=null). */
  onRemoveTask?: (taskId: string) => void;
  /**
   * Called when the user opens a task to view/edit it (clicks the task name).
   * When omitted, task names render as static text — the read-only fallback
   * (e.g. a unit test that only asserts grouping). The Sprints view wires this
   * to the shared TaskDetailDrawer, the same editor the Board and Schedule use.
   */
  onOpenTask?: (taskId: string) => void;
  /** When true, render the carryover lane above the status groups (PLANNED sprints). */
  showCarryoverLane?: boolean;
  /** True if the requesting user can call Pull-to-sprint (SCHEDULER+). */
  canPullCarryover?: boolean;
  /**
   * When set, render a "Pull from backlog →" button that opens the in-place
   * story picker (issue #2670) — multi-select existing backlog stories into
   * this PLANNED sprint without leaving the Sprints page. Replaces the plain
   * `<Link>` to the Product Backlog grooming page that shipped for issue 1347:
   * that link's round trip (navigate away, click the per-row commit toggle N
   * times, navigate back) is the detour #2670 removes. The Sprints view passes
   * this only on the planned surface — the picker's target is a PLANNED
   * sprint, so it is meaningless on an active/closed one. Without it, the only
   * "add" affordance here creates a brand-new task, leaving no path to commit
   * work that already exists.
   */
  onOpenPicker?: () => void;
}

/**
 * Order matters: the spec lists groups Done → In Review → In Progress →
 * Not Started → Backlog (right-to-left through the board status flow).
 */
const GROUP_ORDER: ReadonlyArray<{ status: TaskStatus; label: string }> = [
  { status: 'COMPLETE', label: 'Done' },
  { status: 'REVIEW', label: 'In Review' },
  { status: 'IN_PROGRESS', label: 'In Progress' },
  { status: 'NOT_STARTED', label: 'Not Started' },
  { status: 'BACKLOG', label: 'Backlog' },
];

const STATUS_CHIP_STYLE: Partial<Record<TaskStatus, string>> = {
  COMPLETE: 'border-semantic-on-track/40 text-semantic-on-track',
  REVIEW: 'border-brand-accent-dark/40 text-brand-accent-dark',
  IN_PROGRESS: 'border-brand-primary/40 text-brand-primary',
  NOT_STARTED: 'border-neutral-border text-neutral-text-secondary',
  BACKLOG: 'border-neutral-border text-neutral-text-secondary',
  ON_HOLD: 'border-neutral-border text-neutral-text-secondary',
};

function persistKey(sprintId: string, status: TaskStatus): string {
  return `trueppm.sprintBacklog.collapsed.${sprintId}.${status}`;
}

/**
 * Bottom panel of the Sprints view (#229) — every task in the active sprint
 * grouped by board status. Each group header shows count + points subtotal
 * and is collapsible (state persists in sessionStorage so a tab swap does
 * not reset the user's view).
 */
export function SprintBacklogTable({
  projectId,
  sprintId,
  tasks,
  onAddTask,
  onRemoveTask,
  onOpenTask,
  showCarryoverLane = false,
  canPullCarryover = false,
  onOpenPicker,
}: Props) {
  const itl = useIterationLabel(projectId);
  const groups = useMemo(() => {
    const byStatus = new Map<TaskStatus, SprintBacklogTask[]>();
    for (const t of tasks) {
      const list = byStatus.get(t.status) ?? [];
      list.push(t);
      byStatus.set(t.status, list);
    }
    return GROUP_ORDER.map((g) => ({
      ...g,
      rows: byStatus.get(g.status) ?? [],
    }));
  }, [tasks]);

  const totalPts = useMemo(() => tasks.reduce((sum, t) => sum + sprintPoints(t), 0), [tasks]);

  return (
    <section
      aria-labelledby="sprint-backlog-heading"
      className="border-t border-neutral-border bg-neutral-surface px-6 py-4 flex flex-col gap-3"
    >
      <header className="flex items-baseline justify-between gap-3">
        <div className="flex flex-col gap-0.5">
          <h2
            id="sprint-backlog-heading"
            className="text-xs font-semibold tracking-widest uppercase text-neutral-text-secondary"
          >
            {itl.singular} Backlog
          </h2>
          <p className="text-xs text-neutral-text-secondary">
            <span className="tppm-mono text-neutral-text-primary">{tasks.length}</span> task
            {tasks.length === 1 ? '' : 's'} · grouped by board status ·{' '}
            <span className="tppm-mono text-neutral-text-primary">{totalPts}</span> pts committed
          </p>
        </div>
        <div className="flex items-center gap-3 shrink-0">
          {onAddTask && (
            <button
              type="button"
              onClick={onAddTask}
              className="border border-neutral-border rounded h-7 px-3 text-xs font-medium text-neutral-text-primary
                hover:bg-neutral-surface-raised
                focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1"
            >
              + Add task
            </button>
          )}
          {onOpenPicker && (
            <button
              type="button"
              onClick={onOpenPicker}
              className="text-xs font-medium text-brand-primary hover:text-brand-primary-dark
                focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1 rounded"
            >
              Pull from backlog →
            </button>
          )}
          <Link
            to={`/projects/${projectId}/board?sprint=${sprintId}`}
            className="text-xs font-medium text-brand-primary hover:text-brand-primary-dark
              focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1 rounded"
          >
            Open in board{' '}
            <ExternalLinkIcon
              aria-hidden="true"
              className="inline-block h-3 w-3 align-[-0.125em]"
            />
          </Link>
        </div>
      </header>

      {showCarryoverLane && (
        <CarryoverLane projectId={projectId} sprintId={sprintId} canPull={canPullCarryover} />
      )}

      {tasks.length === 0 ? (
        <div
          role="status"
          className="rounded-card border border-dashed border-neutral-border bg-neutral-surface-raised p-6 text-center flex flex-col items-center gap-3"
        >
          <p className="text-sm font-medium text-neutral-text-primary">
            No tasks committed to this {itl.lower} yet
          </p>
          {onOpenPicker && (
            <p className="text-xs text-neutral-text-secondary max-w-xs">
              Pull existing stories from the backlog, or add a new task.
            </p>
          )}
          <div className="flex items-center gap-2">
            {onOpenPicker && (
              <button
                type="button"
                onClick={onOpenPicker}
                className="border border-neutral-border rounded h-7 px-3 text-xs font-medium text-neutral-text-primary
                  hover:bg-neutral-surface-raised
                  focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1"
              >
                Pull from backlog
              </button>
            )}
            {onAddTask && (
              <button
                type="button"
                onClick={onAddTask}
                className="border border-neutral-border rounded h-7 px-3 text-xs font-medium text-neutral-text-primary
                  hover:bg-neutral-surface-raised
                  focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1"
              >
                + Add task
              </button>
            )}
          </div>
          {!onAddTask && !onOpenPicker && (
            <p className="text-xs text-neutral-text-secondary">
              Plan the next {itl.lower} or add tasks from the board.
            </p>
          )}
        </div>
      ) : (
        // overflow-x-auto + min-w-max keeps the columns aligned and scrolls the
        // table within its own wrapper on a phone instead of cramming/clipping at
        // 375px (rule 102a); no page-level horizontal overflow.
        <div className="overflow-x-auto">
          <table className="w-full min-w-max text-sm">
            <thead className="sr-only">
              <tr>
                <th>ID</th>
                <th>Task</th>
                <th>Points</th>
                <th>Flags</th>
                <th>Owner</th>
                <th>Status</th>
                {onRemoveTask && <th>Remove</th>}
              </tr>
            </thead>
            {groups.map((g) => (
              <BacklogGroup
                key={g.status}
                sprintId={sprintId}
                group={g}
                onRemoveTask={onRemoveTask}
                onOpenTask={onOpenTask}
                iterationLower={itl.lower}
              />
            ))}
          </table>
        </div>
      )}
    </section>
  );
}

interface GroupProps {
  sprintId: string;
  group: {
    status: TaskStatus;
    label: string;
    rows: SprintBacklogTask[];
  };
  onRemoveTask?: (taskId: string) => void;
  onOpenTask?: (taskId: string) => void;
  /** Lowercase container-noun form (ADR-0111) for the "Remove … from {x}" aria. */
  iterationLower: string;
}

function BacklogGroup({ sprintId, group, onRemoveTask, onOpenTask, iterationLower }: GroupProps) {
  const key = persistKey(sprintId, group.status);
  const [collapsed, setCollapsed] = useState<boolean>(false);

  // Hydrate from sessionStorage on mount.
  useEffect(() => {
    try {
      const raw = sessionStorage.getItem(key);
      if (raw === '1') setCollapsed(true);
    } catch {
      /* sessionStorage unavailable — default to expanded */
    }
  }, [key]);

  function toggle() {
    setCollapsed((c) => {
      const next = !c;
      try {
        sessionStorage.setItem(key, next ? '1' : '0');
      } catch {
        /* ignore quota errors */
      }
      return next;
    });
  }

  const subtotalPts = group.rows.reduce((sum, t) => sum + sprintPoints(t), 0);

  // Single, unique id for the collapsible region the disclosure button controls.
  // Previously every data <tr> repeated `id="backlog-group-{status}"`, so the
  // button's `aria-controls` resolved to a non-unique id — invalid HTML and a
  // broken disclosure link (#2204). Scoped by sprintId too, so two backlog
  // tables never collide. The region is a dedicated <tbody> (a valid,
  // id-addressable table section) that always renders — its rows are what
  // collapse — so `aria-controls` always resolves.
  const groupId = `backlog-group-${sprintId}-${group.status}`;
  // Header spans the full row: 6 base columns (ID, Task, Points, Flags, Owner,
  // Status) plus the Remove column when it renders. The old colSpan={6} left the
  // Remove column uncovered whenever onRemoveTask was wired (#2204).
  const colCount = onRemoveTask ? 7 : 6;

  return (
    <>
      <tbody>
        <tr className="bg-neutral-surface-raised border-y border-neutral-border">
          <td colSpan={colCount} className="px-3 py-1.5">
            <button
              type="button"
              onClick={toggle}
              aria-expanded={!collapsed}
              aria-controls={groupId}
              className="w-full flex items-baseline justify-between gap-2 text-left
                focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1 rounded"
            >
              <span className="text-xs font-semibold tracking-widest uppercase text-neutral-text-secondary flex items-center gap-2">
                <Chevron expanded={!collapsed} />
                {group.label}
                <span className="tppm-mono text-neutral-text-disabled">{group.rows.length}</span>
              </span>
              <span className="tppm-mono text-xs text-neutral-text-secondary">
                {subtotalPts} pts
              </span>
            </button>
          </td>
        </tr>
      </tbody>
      <tbody id={groupId}>
        {!collapsed &&
          group.rows.map((t) => (
            <tr
              key={t.id}
              className="border-b border-neutral-border/60 hover:bg-neutral-surface-raised group/row"
            >
              <td className="px-3 py-2 align-top w-20 whitespace-nowrap text-xs tppm-mono text-neutral-text-secondary">
                {t.qualified_id ?? t.short_id}
              </td>
              <td className="px-3 py-2 align-top">
                {onOpenTask ? (
                  <button
                    type="button"
                    onClick={() => onOpenTask(t.id)}
                    title={t.name}
                    aria-label={`Open ${t.name}`}
                    className="block w-full text-left text-sm text-neutral-text-primary truncate
                    hover:text-brand-primary hover:underline rounded
                    focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1"
                  >
                    {t.name}
                  </button>
                ) : (
                  <p className="text-sm text-neutral-text-primary truncate" title={t.name}>
                    {t.name}
                  </p>
                )}
              </td>
              <td className="px-3 py-2 align-top w-12 text-right text-xs tppm-mono text-neutral-text-primary">
                {t.story_points ?? '—'}
              </td>
              <td className="px-3 py-2 align-top w-12">
                {t.is_critical && (
                  <span
                    className="tppm-mono text-xs border border-semantic-critical/40 text-semantic-critical bg-transparent rounded px-1 py-0.5"
                    title="This task is on the critical path — delays here delay the project end date or miss a deadline"
                    role="img"
                    aria-label="Critical path task"
                  >
                    CP
                  </span>
                )}
              </td>
              <td className="px-3 py-2 align-top w-20">
                <OwnerAvatars assignments={t.assignments} />
              </td>
              <td className="px-3 py-2 align-top w-32">
                <span
                  className={`inline-flex items-center text-xs font-medium uppercase tracking-wide bg-transparent border ${STATUS_CHIP_STYLE[t.status] ?? 'border-neutral-border text-neutral-text-secondary'} rounded px-1.5 py-0.5`}
                >
                  {prettyStatus(t.status)}
                </span>
              </td>
              {onRemoveTask && (
                // `max-md:h-11` keeps rows >=44px apart: on a shorter row the next row's
                // pad paints over the bottom of this one (web-rule 481, #4966).
                <td className="px-2 max-md:pr-[14px] max-md:h-11 py-2 align-top w-8 text-right">
                  <button
                    type="button"
                    onClick={() => onRemoveTask(t.id)}
                    title={`Remove from ${iterationLower}`}
                    aria-label={`Remove ${t.name} from ${iterationLower}`}
                    // Always visible below `md` (touch has no hover — rule 247); the
                    // glyph can't resize, so a mobile-scoped transparent pseudo-element
                    // gives it a 44px hit zone (rule 247b). The fixed 16px width keeps
                    // that centered pad's overhang at exactly the cell's 14px padding;
                    // left to the glyph's width it overflows the table (#3519).
                    className="relative max-md:w-4 opacity-0 max-md:opacity-100 group-hover/row:opacity-100 text-neutral-text-disabled hover:text-semantic-critical
                    max-md:before:absolute max-md:before:content-[''] max-md:before:left-1/2 max-md:before:top-1/2 max-md:before:h-11 max-md:before:w-11 max-md:before:-translate-x-1/2 max-md:before:-translate-y-1/2
                    focus:opacity-100 focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1 rounded"
                  >
                    ×
                  </button>
                </td>
              )}
            </tr>
          ))}
      </tbody>
    </>
  );
}

function Chevron({ expanded }: { expanded: boolean }) {
  return (
    <svg
      width="10"
      height="10"
      viewBox="0 0 10 10"
      aria-hidden="true"
      className={`text-neutral-text-disabled transition-transform ${expanded ? 'rotate-90' : ''}`}
    >
      <path d="M3 1.5 L7 5 L3 8.5" stroke="currentColor" fill="none" strokeWidth="1.5" />
    </svg>
  );
}

function OwnerAvatars({ assignments }: { assignments: SprintBacklogAssignee[] }) {
  if (assignments.length === 0) {
    return (
      <span
        aria-hidden="true"
        className="inline-flex items-center justify-center w-6 h-6 rounded-full text-xs tppm-mono bg-neutral-surface-sunken text-neutral-text-disabled"
      >
        ?
      </span>
    );
  }
  return (
    <div className="flex -space-x-1">
      {assignments.slice(0, 3).map((a, idx) =>
        tileKind(a.resource_kind) ? (
          <KindTile
            key={`${a.resource_name}-${idx}`}
            kind={a.resource_kind}
            name={a.resource_name}
            size={22}
          />
        ) : (
          <span
            key={`${a.resource_name}-${idx}`}
            role="img"
            aria-label={a.resource_name}
            title={a.resource_name}
            className="inline-flex items-center justify-center w-6 h-6 rounded-full text-xs font-medium tppm-mono bg-neutral-surface-sunken text-neutral-text-secondary border border-neutral-surface"
          >
            {initials(a.resource_name)}
          </span>
        ),
      )}
      {assignments.length > 3 && (
        <span
          className="tppm-mono text-xs text-neutral-text-disabled pl-2"
          role="img"
          aria-label={`${assignments.length - 3} more owners`}
        >
          +{assignments.length - 3}
        </span>
      )}
    </div>
  );
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts.at(-1)![0]).toUpperCase();
}

function prettyStatus(s: TaskStatus): string {
  switch (s) {
    case 'COMPLETE':
      return 'Done';
    case 'REVIEW':
      return 'In review';
    case 'IN_PROGRESS':
      return 'In progress';
    case 'NOT_STARTED':
      return 'Not started';
    case 'BACKLOG':
      return 'Backlog';
    case 'ON_HOLD':
      return 'On hold';
    default:
      return s;
  }
}
