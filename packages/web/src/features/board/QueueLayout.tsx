/**
 * QueueLayout — single prioritised list view of every visible task on the
 * board, grouped *Next up · In flight · Backlog · Recently done* (epic #361
 * child D / issue #384, Claude Design `QueueLayout` / `QueueRow`).
 *
 * Replaces the phase grid + backlog rail/drawer when
 * `toolbarPrefs.layout === 'queue'`. Pull-mode IC surface: read-and-sort,
 * no drag affordance from rows. Each row's overflow menu promotes/demotes
 * the task's priority within its group (Next up · In flight) for callers with
 * the backlog-manage capability (issue 1610).
 *
 * Why a queue at all: phase-grid layouts force a contributor to scan four
 * status columns × N phases to find "what should I pick up next." The
 * queue collapses that into a flat priority-ordered list. Sarah and Marcus
 * (IC personas) have flagged this scan cost on every board VoC pass since
 * the rail design.
 */
import { ASSIGNEE_AVATAR_SWATCHES } from '@/lib/identityColors';
import { useMemo, useRef, useState, type ReactElement, type ReactNode } from 'react';
import { BuildModeRowMenu, type RowMenuItem } from '@/features/schedule/buildMode';
import type { Task, TaskReadiness, TaskStatus } from '@/types';
import { KindTile } from '@/features/resources/KindTile';
import { tileKind } from '@/features/resources/resourceKind';
import { ReadinessChip } from './ReadinessChip';
import { Button } from '@/components/Button';
import { EmptyState } from '@/components/EmptyState';
import { emptyReason } from './boardView/emptyReason';
import { BoardIcon, ExternalLinkIcon, MilestoneIcon, WarningIcon } from '@/components/Icons';
import { useInboxCopy } from './inboxCopy';
import { Tooltip } from '@/components/Tooltip';

/**
 * Per-row promote/demote wiring passed down from the board. `null` when the row
 * is not reorderable — either the caller lacks the backlog-manage capability or
 * the row sits in a group the queue does not priority-sort (Backlog · Recently
 * done). When present, `onPromote`/`onDemote` persist a one-slot move via the
 * queue reorder endpoint (issue 1610).
 */
export interface QueueRowReorder {
  canPromote: boolean;
  canDemote: boolean;
  onPromote: () => void;
  onDemote: () => void;
}

const RECENTLY_DONE_WINDOW_DAYS = 14;

export type QueueGroupKey = 'nextUp' | 'inFlight' | 'backlog' | 'recentlyDone';

interface QueueGroup {
  key: QueueGroupKey;
  label: string;
  tasks: Task[];
  /**
   * Empty-state copy. Each group has its own — "nothing here" italic line is
   * the same lexical message but the *meaning* differs by section (no work to
   * pull vs. no in-flight vs. nothing recently shipped). The italic line is
   * deliberately neutral so empty groups do not feel like missing data.
   */
  emptyCopy: string;
}

const GROUP_LABELS: Record<QueueGroupKey, string> = {
  nextUp: 'Next up · ready to pull',
  inFlight: 'In flight',
  backlog: 'Backlog · needs decision',
  recentlyDone: 'Recently done',
};

const EMPTY_COPY: Record<QueueGroupKey, string> = {
  nextUp: 'Nothing ready to pull right now.',
  inFlight: 'No work in flight.',
  backlog: 'Nothing in the backlog.',
  recentlyDone: 'No tasks completed in the last 2 weeks.',
};

function comparePriority(a: Task, b: Task): number {
  // Lower priorityRank = higher priority. Undefined sorts last.
  const ar = a.priorityRank ?? Number.POSITIVE_INFINITY;
  const br = b.priorityRank ?? Number.POSITIVE_INFINITY;
  if (ar !== br) return ar - br;
  const at = a.statusEnteredAt ?? '';
  const bt = b.statusEnteredAt ?? '';
  if (at === bt) return a.name.localeCompare(b.name);
  return at < bt ? 1 : -1;
}

function compareFinishDesc(a: Task, b: Task): number {
  const af = a.actualFinish ?? a.finish ?? '';
  const bf = b.actualFinish ?? b.finish ?? '';
  if (af === bf) return a.name.localeCompare(b.name);
  return af < bf ? 1 : -1;
}

/**
 * Partition tasks into the four queue groups.
 *
 * Group rules (ADR-0057 + Claude Design handoff):
 *   • NEXT UP — NOT_STARTED, sorted by priorityRank asc.
 *   • IN FLIGHT — IN_PROGRESS + REVIEW, sorted by priorityRank asc.
 *   • BACKLOG — BACKLOG status, sorted by priorityRank asc (recency breaks ties).
 *   • RECENTLY DONE — COMPLETE within RECENTLY_DONE_WINDOW_DAYS, newest first.
 *
 * Summary tasks are always excluded — phases never appear as queue rows.
 * ON_HOLD is treated as inert (legacy; not in any group).
 */
export function groupTasksForQueue(tasks: Task[], now: Date = new Date()): QueueGroup[] {
  const cutoffMs = now.getTime() - RECENTLY_DONE_WINDOW_DAYS * 86_400_000;

  const nextUp: Task[] = [];
  const inFlight: Task[] = [];
  const backlog: Task[] = [];
  const recentlyDone: Task[] = [];

  for (const t of tasks) {
    if (t.isSummary) continue;
    switch (t.status) {
      case 'NOT_STARTED':
        nextUp.push(t);
        break;
      case 'IN_PROGRESS':
      case 'REVIEW':
        inFlight.push(t);
        break;
      case 'BACKLOG':
        backlog.push(t);
        break;
      case 'COMPLETE': {
        const finish = t.actualFinish ?? t.finish;
        const finishMs = finish ? Date.parse(finish) : Number.NaN;
        if (Number.isFinite(finishMs) && finishMs >= cutoffMs) {
          recentlyDone.push(t);
        }
        break;
      }
      default:
        // ON_HOLD intentionally not surfaced.
        break;
    }
  }

  nextUp.sort(comparePriority);
  inFlight.sort(comparePriority);
  backlog.sort(comparePriority);
  recentlyDone.sort(compareFinishDesc);

  return (['nextUp', 'inFlight', 'backlog', 'recentlyDone'] as QueueGroupKey[]).map((k) => ({
    key: k,
    label: GROUP_LABELS[k],
    tasks: { nextUp, inFlight, backlog, recentlyDone }[k],
    emptyCopy: EMPTY_COPY[k],
  }));
}

/**
 * Move the task at `from` to slot `to` within a queue group and emit the group's
 * new display order as reorder entries (issue 1610). A no-op when `to` is out of
 * range (already at an edge). Pure — returns the reordered tasks so callers can
 * unit-test the swap without a mutation.
 */
export function reorderGroupTasks(tasks: Task[], from: number, to: number): Task[] {
  if (to < 0 || to >= tasks.length || from === to) return tasks;
  const next = [...tasks];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  return next;
}

function moveWithinGroup(
  tasks: Task[],
  from: number,
  to: number,
  onReorderGroup: (entries: { id: string; serverVersion: number }[]) => void,
): void {
  if (to < 0 || to >= tasks.length) return;
  const next = reorderGroupTasks(tasks, from, to);
  onReorderGroup(next.map((t) => ({ id: t.id, serverVersion: t.serverVersion ?? 0 })));
}

// ---------------------------------------------------------------------------
// QueueRow — table-style row with priority dot, phase tag, name, readiness or
// status, duration + owner avatar, overflow menu.
// ---------------------------------------------------------------------------

function colorForInitials(initials: string): string {
  let hash = 0;
  for (let i = 0; i < initials.length; i++) hash = Math.trunc(hash * 31 + initials.charCodeAt(i));
  return ASSIGNEE_AVATAR_SWATCHES[Math.abs(hash) % ASSIGNEE_AVATAR_SWATCHES.length];
}

function ownerInitials(task: Task): string | null {
  const first = task.assignees[0];
  if (!first) return null;
  const parts = first.name.trim().split(/\s+/);
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts.at(-1)![0]).toUpperCase();
}

function PriorityBars({ rank }: { rank: number | undefined }) {
  // Mirrors BacklogBand's PriorityDot histogram so the queue and rail share a
  // visual vocabulary when both layouts are sampled side-by-side.
  const r = rank ?? 0;
  const litColor =
    r >= 5
      ? 'bg-semantic-critical'
      : r >= 4
        ? 'bg-brand-accent-dark'
        : r >= 3
          ? 'bg-neutral-text-secondary'
          : 'bg-neutral-text-disabled';
  return (
    <span
      title={rank ? `Priority ${rank}` : 'No priority'}
      className="inline-flex items-end gap-[1.5px]"
      style={{ height: 10, flexShrink: 0 }}
      aria-hidden="true"
    >
      {[1, 2, 3].map((b) => (
        <span
          key={b}
          className={r >= b * 2 ? litColor : 'bg-neutral-border'}
          style={{ width: 2, height: 4 + (b - 1) * 2, borderRadius: 0.5 }}
        />
      ))}
    </span>
  );
}

function PhaseTag({
  name,
  color,
  className = '',
}: {
  name: string;
  color: string;
  className?: string;
}) {
  return (
    <span
      className={`inline-flex min-w-0 items-center gap-1 rounded-chip bg-neutral-surface-sunken px-1.5 py-0.5 text-xs font-medium text-neutral-text-secondary max-w-[120px] ${className}`}
      title={name}
    >
      <span
        aria-hidden="true"
        style={{
          width: 6,
          height: 6,
          borderRadius: 999,
          backgroundColor: color,
          flexShrink: 0,
        }}
      />
      <span className="truncate">{name}</span>
    </span>
  );
}

const STATUS_DOT_COLOR: Record<TaskStatus, string> = {
  BACKLOG: 'bg-neutral-text-disabled',
  NOT_STARTED: 'bg-neutral-text-secondary',
  IN_PROGRESS: 'bg-semantic-on-track',
  REVIEW: 'bg-semantic-at-risk',
  ON_HOLD: 'bg-neutral-text-disabled',
  COMPLETE: 'bg-semantic-on-track',
};

const STATUS_LABEL: Record<TaskStatus, string> = {
  BACKLOG: 'Backlog',
  NOT_STARTED: 'To do',
  IN_PROGRESS: 'In progress',
  REVIEW: 'Review',
  ON_HOLD: 'On hold',
  COMPLETE: 'Done',
};

function StatusBadge({ status, progress }: { status: TaskStatus; progress: number }) {
  return (
    <span className="inline-flex items-center gap-1.5 text-xs text-neutral-text-secondary">
      <span
        aria-hidden="true"
        className={`inline-block rounded-full ${STATUS_DOT_COLOR[status]}`}
        style={{ width: 8, height: 8, flexShrink: 0 }}
      />
      <span className="truncate">{STATUS_LABEL[status]}</span>
      {status !== 'NOT_STARTED' && status !== 'BACKLOG' && (
        <span className="tppm-mono text-neutral-text-disabled">{progress}%</span>
      )}
    </span>
  );
}

function Avatar({ initials }: { initials: string | null }) {
  if (!initials) {
    // A word, not a glyph (#4238): the former dashed "?" circle beside an empty
    // duration slot read as a loading skeleton, not as "nobody owns this".
    return (
      <span
        data-testid="queue-row-unassigned"
        className="shrink-0 text-xs text-neutral-text-secondary"
      >
        Unassigned
      </span>
    );
  }
  return (
    <span
      aria-hidden="true"
      className="inline-flex items-center justify-center rounded-full font-semibold text-xs text-white"
      style={{
        width: 24,
        height: 24,
        backgroundColor: colorForInitials(initials),
        letterSpacing: '0.02em',
        flexShrink: 0,
      }}
    >
      {initials.slice(0, 2)}
    </span>
  );
}

export interface QueueRowProps {
  task: Task;
  phaseName: string;
  phaseColor: string;
  isFocused: boolean;
  onFocus: () => void;
  onClick: (anchor: HTMLElement) => void;
  /** Promote/demote wiring; `null` when the row is not reorderable. */
  reorder?: QueueRowReorder | null;
}

/**
 * Overflow menu affordance for a queue row.
 *
 * Replaces the former inert `aria-hidden` ⋯ span (issue 1610) with a real,
 * keyboard-accessible menu button. The trigger is a sibling of the row's open
 * button — not nested inside it — because a `<button>` may not contain another
 * interactive element. Opening anchors {@link BuildModeRowMenu} to the trigger's
 * bounding box; the menu handles arrow-key roving, Escape, and click-outside
 * dismissal, and focus returns to the trigger on close.
 */
function QueueRowOverflow({
  task,
  reorder,
  onOpenDetails,
}: {
  task: Task;
  reorder: QueueRowReorder | null | undefined;
  onOpenDetails: () => void;
}) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [anchor, setAnchor] = useState<{ x: number; y: number } | null>(null);

  const items: RowMenuItem[] = [];
  if (reorder) {
    items.push({
      key: 'promote',
      label: 'Promote',
      icon: '↑',
      disabled: !reorder.canPromote,
      onSelect: reorder.onPromote,
    });
    items.push({
      key: 'demote',
      label: 'Demote',
      icon: '↓',
      disabled: !reorder.canDemote,
      onSelect: reorder.onDemote,
    });
  }
  items.push({
    key: 'open',
    label: 'Open details',
    icon: <ExternalLinkIcon className="h-4 w-4" aria-hidden="true" />,
    startsGroup: items.length > 0,
    onSelect: onOpenDetails,
  });

  function open() {
    const rect = triggerRef.current?.getBoundingClientRect();
    if (rect) setAnchor({ x: rect.right, y: rect.bottom });
  }

  function close() {
    setAnchor(null);
    // Return focus to the trigger so keyboard users are not dropped to page top.
    triggerRef.current?.focus();
  }

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        aria-label={`Actions for ${task.name}`}
        aria-haspopup="menu"
        aria-expanded={anchor !== null}
        data-testid={`queue-row-menu-${task.id}`}
        onClick={(e) => {
          // The trigger overlays the row's open button; stop the click reaching it.
          e.stopPropagation();
          if (anchor) close();
          else open();
        }}
        // 44×44 hit target (rule 5 / WCAG 2.5.5) parked over the row's right-edge
        // spacer column + padding so it never overlaps content; the visible chip stays
        // 24×24 (rule 204 — extend the hit area, not the glyph).
        className="group absolute right-0 top-1/2 -translate-y-1/2 inline-flex items-center justify-center
          rounded-control
          focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-inset"
        style={{ width: 44, height: 44 }}
      >
        <span
          aria-hidden="true"
          className="inline-flex items-center justify-center rounded-control text-neutral-text-secondary
            [@media(hover:hover)]:group-hover:bg-neutral-surface-sunken
            [@media(hover:hover)]:group-hover:text-neutral-text-primary"
          style={{ width: 24, height: 24, fontSize: 14, lineHeight: 1 }}
        >
          ⋯
        </span>
      </button>
      <BuildModeRowMenu anchor={anchor} items={items} onClose={close} />
    </>
  );
}

export function QueueRow({
  task,
  phaseName,
  phaseColor,
  isFocused,
  onFocus,
  onClick,
  reorder,
}: QueueRowProps) {
  const isIdeaTone = task.status === 'BACKLOG';
  const readiness: TaskReadiness = task.readiness ?? 'idea';
  const initials = ownerInitials(task);
  const focusRing = isFocused ? 'ring-2 ring-brand-primary ring-inset' : '';

  // CP / risk / milestone affordances render inline next to the task name. CP
  // appears as a "CP" badge (rule 26 — colour alone is insufficient); risk as
  // a ⚠ glyph with title fallback; milestone as a ◆ diamond.
  const isCp = task.isCritical && !task.isComplete;
  const riskCount = task.linkedRisksCount ?? 0;
  const isMilestone = task.isMilestone;

  const rowRef = useRef<HTMLButtonElement>(null);

  return (
    <div role="listitem" className="relative">
      <button
        ref={rowRef}
        type="button"
        aria-label={`${task.name}, ${STATUS_LABEL[task.status]}, in ${phaseName}${
          task.priorityRank ? `, priority ${task.priorityRank}` : ''
        }`}
        onFocus={onFocus}
        onClick={(e) => onClick(e.currentTarget)}
        data-testid={`queue-row-${task.id}`}
        // Two layouts, one DOM (#4238). The six-track desktop grid's minimum widths
        // sum past a phone viewport, so below md the 1fr name track got nothing:
        // three "Cutover" rows were indistinguishable, the badges spilled over the
        // status column, and the page scrolled sideways. Below md the row is two
        // lines — the name as primary text, then a meta line (phase, status,
        // duration, owner) that clips rather than pushes. At md+ the meta wrapper
        // is `display: contents`, so its children are grid items again and each
        // is placed into its original track explicitly.
        //
        // `hover:` is gated to `(hover: hover)`: on touch the tapped row otherwise
        // keeps its hover fill after release and reads as a selection.
        className={`grid w-full items-center gap-x-3 gap-y-0.5 px-4 py-2 text-left md:gap-3
        grid-cols-[auto_minmax(0,1fr)_28px]
        md:grid-cols-[minmax(14px,auto)_minmax(80px,130px)_minmax(0,1fr)_minmax(120px,160px)_minmax(110px,auto)_28px]
        border-b border-neutral-border/40 [@media(hover:hover)]:hover:bg-neutral-surface-sunken
        focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-inset
        ${focusRing}`}
      >
        <span className="col-start-1 row-span-2 row-start-1 flex items-center md:row-span-1">
          <PriorityBars rank={task.priorityRank} />
        </span>

        {/* Name + inline affordances. `overflow-hidden` so a squeezed cluster clips
            its fixed-size badges instead of painting them over the next track. */}
        <span
          data-testid="queue-row-name"
          className="col-start-2 row-start-1 flex min-w-0 items-center gap-1.5 overflow-hidden md:col-start-3"
        >
          <span
            className={`flex-1 min-w-0 truncate text-sm md:text-xs font-medium ${
              isIdeaTone ? 'italic text-neutral-text-secondary' : 'text-neutral-text-primary'
            }`}
            // Rule 255: names truncate routinely at phone width; the full value
            // stays reachable on hover (the button's aria-label carries it for AT).
            title={task.name}
          >
            {task.name}
          </span>
          {isMilestone && (
            <span
              role="img"
              aria-label="Milestone"
              title="Milestone"
              className="text-xs text-brand-accent-dark"
              style={{ lineHeight: 1, flexShrink: 0 }}
            >
              <MilestoneIcon aria-hidden="true" className="h-2.5 w-2.5" />
            </span>
          )}
          {riskCount > 0 && (
            <span
              role="img"
              aria-label={`${riskCount} linked risk${riskCount === 1 ? '' : 's'}`}
              title={`${riskCount} linked risk${riskCount === 1 ? '' : 's'}`}
              className="text-xs text-semantic-at-risk"
              style={{ lineHeight: 1, flexShrink: 0 }}
            >
              <WarningIcon aria-hidden="true" className="h-3 w-3" />
            </span>
          )}
          {isCp && (
            <span
              role="img"
              aria-label="On the critical path"
              title="On the critical path — a delay here delays the project end date or misses a deadline"
              className="inline-flex items-center rounded-chip border border-semantic-critical/40 px-1 text-xs font-bold uppercase tracking-wider text-semantic-critical"
              style={{ height: 16, lineHeight: 1, flexShrink: 0 }}
            >
              CP
            </span>
          )}
        </span>

        {/* Meta line on a phone; dissolved into the desktop tracks at md+. */}
        <span
          data-testid="queue-row-meta"
          className="col-start-2 row-start-2 flex min-w-0 items-center gap-2 overflow-hidden md:contents"
        >
          <PhaseTag
            name={phaseName}
            color={phaseColor}
            className="shrink md:col-start-2 md:row-start-1"
          />

          {/* Status / readiness column */}
          <span className="flex min-w-0 shrink-0 items-center md:col-start-4 md:row-start-1">
            {task.status === 'BACKLOG' ? (
              <ReadinessChip readiness={readiness} variant="compact" />
            ) : (
              <StatusBadge status={task.status} progress={task.progress} />
            )}
          </span>

          {/* Duration + owner. A zero-duration non-milestone row (an unestimated
              idea) shows an em dash so the slot never reads as still loading; a
              milestone's ◆ beside the name already says why it has no span. */}
          <span className="ml-auto flex shrink-0 items-center justify-end gap-2 text-xs text-neutral-text-secondary md:col-start-5 md:row-start-1 md:ml-0">
            {task.duration > 0 ? (
              <span className="tppm-mono">{task.duration}d</span>
            ) : (
              !isMilestone && (
                <span aria-hidden="true" data-testid="queue-row-no-duration">
                  —
                </span>
              )
            )}
            {tileKind(task.assignees[0]?.kind) ? (
              <KindTile kind={task.assignees[0].kind} name={task.assignees[0].name} size={22} />
            ) : (
              <Avatar initials={initials} />
            )}
          </span>
        </span>

        {/* The last track (28px, at both widths) is a spacer — the overflow trigger
          overlays it as an absolutely-positioned sibling of this button (a button
          cannot nest an interactive control). */}
      </button>
      <QueueRowOverflow
        task={task}
        reorder={reorder}
        onOpenDetails={() => {
          if (rowRef.current) onClick(rowRef.current);
        }}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// QueueLayout — sticky group headers, four sections, replaces the body.
// ---------------------------------------------------------------------------

interface QueueEmptyProps {
  /** The project's tasks before any lens. */
  allTasks: Task[];
  now?: Date;
  lensActive: boolean;
  onClearFilters?: () => void;
  onShowAllTasks?: () => void;
}

/** 44px on a phone, where the queue is the default layout; the normal size above it. */
const QUEUE_EMPTY_BUTTON = 'min-h-11 md:min-h-0';

/**
 * Why the queue has no rows, from the same `emptyReason()` as the board. The queue lists by
 * its own rules, so "drawn" here means listed by `groupTasksForQueue`; it ignores the
 * board's sprint scope, so a sprint is never the reason. With no other lens on, "My tasks"
 * is the only thing left that can hide a listed task.
 */
function QueueEmpty({
  allTasks,
  now,
  lensActive,
  onClearFilters,
  onShowAllTasks,
}: QueueEmptyProps) {
  const listed = new Set(
    groupTasksForQueue(allTasks, now).flatMap((g) => g.tasks.map((t) => t.id)),
  );
  const reason = emptyReason({
    tasks: allTasks,
    isDrawn: (t) => listed.has(t.id),
    selectedIterationId: null,
    filtersOn: lensActive,
    mineOn: true,
    myResourceId: null,
  });
  if (reason.kind === 'filters') {
    return (
      <EmptyState
        icon={BoardIcon}
        title="No tasks match these filters"
        description="The queue has tasks, but the filters you have on hide all of them."
        action={
          <Button variant="secondary" className={QUEUE_EMPTY_BUTTON} onClick={onClearFilters}>
            Clear filters
          </Button>
        }
      />
    );
  }
  if (reason.kind === 'mine') {
    return (
      <EmptyState
        icon={BoardIcon}
        title="None of your tasks are in the queue"
        description="My tasks is on, so the queue hides tasks assigned to other people or to nobody."
        action={
          <Button variant="secondary" className={QUEUE_EMPTY_BUTTON} onClick={onShowAllTasks}>
            Show all tasks
          </Button>
        }
      />
    );
  }
  if (reason.kind === 'notDrawn') {
    return (
      <EmptyState
        icon={BoardIcon}
        title="Nothing in the queue right now"
        description="This project has tasks, but the queue leaves out tasks on hold and tasks completed more than 2 weeks ago."
      />
    );
  }
  return (
    <EmptyState
      icon={BoardIcon}
      title="No tasks yet"
      description="Create tasks to see them in the queue."
    />
  );
}

export interface QueueLayoutProps {
  tasks: Task[];
  /** The project's tasks before any lens; defaults to `tasks` (nothing is hidden). */
  allTasks?: Task[];
  /** A board lens other than "My tasks" is on. */
  lensActive?: boolean;
  onClearFilters?: () => void;
  onShowAllTasks?: () => void;
  /** Resolves a phase summary task ID (or 'root') to a display name. */
  phaseNameFor: (parentId: string | null) => string;
  /** Resolves a phase summary task ID (or 'root') to a deterministic color. */
  phaseColorFor: (parentId: string | null) => string;
  focusedCardId: string | null;
  onCardFocus: (taskId: string, status: TaskStatus, phaseId: string) => void;
  onCardClick: (task: Task, anchor: HTMLElement) => void;
  /** Override "now" — used in tests to fix the recently-done window. */
  now?: Date;
  /** Optional content rendered inside the scroll container, above the group
      list. Used to host the active-sprint summary so its charts scroll with
      the queue rather than permanently consuming vertical space. */
  header?: ReactNode;
  /** Whether the caller may reorder priority (Admin+ or Product Owner facet).
      When false, the overflow menu omits Promote/Demote and keeps only Open
      details. */
  canReorder?: boolean;
  /** Persist a one-slot promote/demote: receives the affected group in its new
      display order as {id, serverVersion} entries (issue 1610). */
  onReorderGroup?: (entries: { id: string; serverVersion: number }[]) => void;
}

/** A group count, with its filter on hover and focus where the group has one to state. */
function QueueCount({
  filter,
  children,
}: {
  filter?: string;
  children: ReactElement<Record<string, unknown>>;
}) {
  return filter ? <Tooltip content={filter}>{children}</Tooltip> : children;
}

/** Groups the queue priority-sorts and therefore lets the user promote/demote
    within. Backlog is priority-sorted too but is not reorderable here (it has no
    queue-reorder slot); Recently done is immutable order. */
const REORDERABLE_GROUPS = new Set<QueueGroupKey>(['nextUp', 'inFlight']);

export function QueueLayout({
  tasks,
  allTasks = tasks,
  lensActive = false,
  onClearFilters,
  onShowAllTasks,
  phaseNameFor,
  phaseColorFor,
  focusedCardId,
  onCardFocus,
  onCardClick,
  now,
  header,
  canReorder = false,
  onReorderGroup,
}: QueueLayoutProps) {
  const copy = useInboxCopy();
  const groups = useMemo(() => groupTasksForQueue(tasks, now), [tasks, now]);
  // A group that is empty only because a lens hid its tasks must not read as an empty
  // group: "Nothing in the backlog." is false while My tasks hides the backlog.
  const hiddenByGroup = useMemo(() => {
    const hidden = new Map<QueueGroupKey, number>();
    if (allTasks === tasks) return hidden;
    const shown = new Map(groups.map((g) => [g.key, g.tasks.length]));
    for (const g of groupTasksForQueue(allTasks, now)) {
      hidden.set(g.key, g.tasks.length - (shown.get(g.key) ?? 0));
    }
    return hidden;
  }, [allTasks, tasks, groups, now]);
  const totalVisible = groups.reduce((sum, g) => sum + g.tasks.length, 0);

  if (totalVisible === 0) {
    return (
      <div
        className="flex-1 overflow-auto min-h-0 bg-neutral-surface"
        data-testid="queue-empty-scroll"
      >
        {header}
        <div data-testid="queue-empty">
          <QueueEmpty
            allTasks={allTasks}
            now={now}
            lensActive={lensActive}
            onClearFilters={onClearFilters}
            onShowAllTasks={onShowAllTasks}
          />
        </div>
      </div>
    );
  }

  return (
    // Below md the board's floating "Add task" button (`MobileComposeControls`, 56px,
    // 8px above the 56px bottom nav) sits over this scroller's last rows; the bottom
    // padding lets the final row scroll clear of it (#4238).
    <div
      className="flex-1 overflow-auto min-h-0 bg-neutral-surface pb-[calc(4.5rem+env(safe-area-inset-bottom))] md:pb-0"
      data-testid="queue-layout"
    >
      {header}
      {groups.map((group) => (
        <section
          key={group.key}
          aria-labelledby={`queue-group-${group.key}`}
          data-testid={`queue-group-${group.key}`}
          className="border-b border-neutral-border/60"
        >
          <header
            className="sticky top-0 z-10 flex items-center gap-2 px-4 py-1.5
              border-b border-neutral-border bg-neutral-surface-raised"
          >
            <h2
              id={`queue-group-${group.key}`}
              className="text-xs font-semibold uppercase tracking-widest text-neutral-text-secondary"
            >
              {group.key === 'backlog' ? copy.queueHeading : group.label}
            </h2>
            <QueueCount
              filter={
                group.key === 'nextUp'
                  ? copy.nextUpFilter
                  : group.key === 'backlog'
                    ? copy.countFilter
                    : undefined
              }
            >
              <span
                className="inline-flex items-center justify-center rounded-full bg-neutral-surface-sunken
                text-xs font-semibold text-neutral-text-secondary tppm-mono"
                style={{ minWidth: 18, height: 16, padding: '0 6px' }}
                role="img"
                aria-label={`${group.tasks.length} ${group.tasks.length === 1 ? 'task' : 'tasks'}`}
                data-testid={`queue-group-count-${group.key}`}
              >
                {group.tasks.length}
              </span>
            </QueueCount>
          </header>
          {group.tasks.length === 0 ? (
            <div
              role="status"
              className="px-4 py-3 text-xs italic text-neutral-text-secondary"
              data-testid={`queue-group-empty-${group.key}`}
            >
              {(hiddenByGroup.get(group.key) ?? 0) > 0
                ? `${hiddenByGroup.get(group.key)} ${
                    hiddenByGroup.get(group.key) === 1 ? 'task is' : 'tasks are'
                  } hidden by your filters.`
                : group.key === 'backlog'
                  ? copy.queueEmpty
                  : group.emptyCopy}
            </div>
          ) : (
            <div role="list" aria-label={group.key === 'backlog' ? copy.queueHeading : group.label}>
              {group.tasks.map((task, index) => {
                const phaseId = task.parentId ?? 'root';
                const canReorderGroup =
                  canReorder && onReorderGroup !== undefined && REORDERABLE_GROUPS.has(group.key);
                const reorder: QueueRowReorder | null = canReorderGroup
                  ? {
                      canPromote: index > 0,
                      canDemote: index < group.tasks.length - 1,
                      onPromote: () =>
                        moveWithinGroup(group.tasks, index, index - 1, onReorderGroup),
                      onDemote: () =>
                        moveWithinGroup(group.tasks, index, index + 1, onReorderGroup),
                    }
                  : null;
                return (
                  <QueueRow
                    key={task.id}
                    task={task}
                    phaseName={phaseNameFor(task.parentId)}
                    phaseColor={phaseColorFor(task.parentId)}
                    isFocused={focusedCardId === task.id}
                    onFocus={() => onCardFocus(task.id, task.status, phaseId)}
                    onClick={(anchor) => onCardClick(task, anchor)}
                    reorder={reorder}
                  />
                );
              })}
            </div>
          )}
        </section>
      ))}
    </div>
  );
}
