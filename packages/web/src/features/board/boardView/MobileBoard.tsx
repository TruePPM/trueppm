import { useCallback, useEffect, useRef, useState } from 'react';
import type { Task, TaskStatus } from '@/types';
import {
  BoardCard,
  type BoardDensity,
  type EvmMode,
  type BoardCardScopeActions,
} from '../BoardCard';
import { MobileColumnStrip, type MobileColumnStripSegment } from '../MobileColumnStrip';
import { Button } from '@/components/Button';
import { useEmptyStateAnnouncement } from '@/components/emptyStateAnnouncements';
import type { ProjectCustomField } from '@/hooks/useProjectCustomFields';
import { wipState, wipTrend } from '../wip';
import { selectRenderWindow, BOARD_RENDER_CEILING, RENDER_CEILING_STEP } from '../cellCap';
import { WipBreachChip, WipTrendArrow } from './columnHeaderParts';
import {
  iterationName,
  mineEmptyCopy,
  mineOutside,
  type EmptyReason,
  type IterationScope,
} from './emptyReason';
import { useInboxCopy } from '../inboxCopy';

const NO_MATCH = 'No tasks match these filters';

/** Speaks through the shell's one polite region; mounted only while no card is left. */
function BoardEmptyAnnouncement({ title }: { title: string }) {
  useEmptyStateAnnouncement(title);
  return null;
}

/**
 * The phone board's one way out when a filter or "My tasks" left columns empty. It sits
 * above the swiped columns, not in each empty one, so it is reachable from whichever is
 * in view.
 */
function MobileEmptyNotice({
  text,
  announce,
  action,
  onAction,
}: {
  text: string;
  /** What to announce once no card is left; omitted while some column still has one. */
  announce?: string;
  action?: string;
  onAction: () => void;
}) {
  return (
    <div
      data-testid="mobile-filter-notice"
      className="flex flex-shrink-0 items-center justify-between gap-2 border-b border-neutral-border bg-neutral-surface-raised px-4 py-2"
    >
      <p className="m-0 min-w-0 text-xs text-neutral-text-secondary">{text}</p>
      {announce && <BoardEmptyAnnouncement title={announce} />}
      {action && (
        <Button variant="secondary" className="min-h-11 shrink-0" onClick={onAction}>
          {action}
        </Button>
      )}
    </div>
  );
}

const NOTHING_YET: EmptyReason = { kind: 'none' };

/** Copy for one column with no cards, from the reason that column is empty. */
function emptyColumnCopy(
  reason: EmptyReason,
  iteration: IterationScope | null,
  readOnly: boolean,
  canCompose: boolean,
) {
  if (reason.kind === 'filters') return `${NO_MATCH}.`;
  if (reason.kind === 'mine') {
    const outside = mineOutside(reason.places);
    if (!iteration || outside === 0) return 'No tasks in this column are assigned to you.';
    return `Nothing assigned to you in ${iterationName(iteration)} is in this column. ${outside} of your tasks here ${
      outside === 1 ? 'is' : 'are'
    } outside it.`;
  }
  if (reason.kind === 'iteration' && iteration) {
    return `Nothing in ${iterationName(iteration)} is in this column. ${reason.outside} ${
      reason.outside === 1 ? 'task here is' : 'tasks here are'
    } outside it.`;
  }
  if (readOnly) return 'Nothing here yet.';
  return canCompose
    ? 'Nothing here yet — tap Add task, or move a card here from its ··· menu.'
    : 'Nothing here yet — move a card here from its ··· menu.';
}

/**
 * A column with no cards. One emptied by a filter or "My tasks" carries no status role:
 * the notice above or the "My tasks" banner speaks for it once, not once per column. A
 * column with a way out offers it in place, since it is the one the user is looking at;
 * the control sits beside the status text, not inside it, so the live region speaks only
 * the sentence.
 */
function EmptyColumn({
  lensed,
  copy,
  action,
  onAction,
}: {
  lensed: boolean;
  copy: string;
  action?: string;
  onAction?: () => void;
}) {
  // Disabled ink is for inert affordances (rule 169): a sentence that explains where the
  // cards went has to stay readable.
  const tone = lensed || action ? 'text-neutral-text-secondary' : 'text-neutral-text-disabled';
  const role = lensed ? undefined : 'status';
  if (!action) {
    return (
      <div
        className={`flex items-center justify-center py-10 text-center text-sm ${tone}`}
        role={role}
      >
        {copy}
      </div>
    );
  }
  return (
    <div className="flex flex-col items-center justify-center gap-3 py-10 text-center text-sm">
      <p role={role} className={`m-0 ${tone}`}>
        {copy}
      </p>
      <Button variant="secondary" className="min-h-11" onClick={onAction}>
        {action}
      </Button>
    </div>
  );
}

interface MobileBoardProps {
  columns: {
    status: TaskStatus;
    label: string;
    wipLimit: number | null;
    color: string | null;
    slaDays?: number;
  }[];
  /** Flat per-status task lists — phase grouping collapses on mobile. */
  tasksByStatus: Record<TaskStatus, Task[]>;
  /** Why the whole board is empty; read only when no column has a card. */
  boardReason: EmptyReason;
  /** Why each column is empty; read only for a column with no cards. */
  columnReasons: Partial<Record<TaskStatus, EmptyReason>>;
  /** The selected iteration, or null when the board shows the whole project. */
  iteration: IterationScope | null;
  onClearFilters: () => void;
  /** Shows the whole project: clears "My tasks", the iteration and every filter. */
  onShowAllTasks: () => void;
  /** Clears the iteration and every filter, and keeps "My tasks" on. */
  onShowAllMine: () => void;
  density: BoardDensity;
  onMenuMove: (task: Task, newStatus: TaskStatus) => void;
  focusedCardId: string | null;
  onCardFocus: (taskId: string, status: TaskStatus, phaseId: string) => void;
  onShowDeps: (task: Task) => void;
  onShowRisks: (task: Task) => void;
  onCardClick: (task: Task, anchor: HTMLElement) => void;
  showEvm: EvmMode;
  showCost: boolean;
  customFieldDefs: ProjectCustomField[];
  /** Board-wide readiness-chip gate (#2430). */
  showReadiness: boolean;
  scopeActions: BoardCardScopeActions;
  readOnly: boolean;
  /** Whether "Add task" is offered; false in the read-only demo, where moves still work. */
  canCompose: boolean;
  /** Facet-filter match set (issue 1091) — null when no facet active. */
  facetMatchIds: Set<string> | null;
  /** Per-status CFD daily-count series for the WIP-creep trend arrow (issue 1213). */
  wipTrendSeriesByStatus: Partial<Record<TaskStatus, number[]>>;
  /** Reports the status column currently snapped into view (issue 605, FAB target). */
  onActiveStatusChange?: (status: TaskStatus) => void;
}

/**
 * Mobile board: each status column is a full-width snap-scroll page, with a
 * dot-strip nav above (v3 design case 8).
 *
 * Phase grouping is intentionally **collapsed** on mobile — a phase × status
 * grid is unreadable on a 375px screen, so each column shows a flat list of
 * its cards across every phase. The phase a card belongs to is still legible
 * from the card itself; the column's job here is the status axis.
 *
 * Snap-scroll is native CSS (`snap-x snap-mandatory` on the scroller, each
 * column `min-w-full snap-start`) — no JS scroll animation, so it is inherently
 * `prefers-reduced-motion` safe. An IntersectionObserver tracks which column is
 * snapped into view to drive the strip's active segment; tapping a strip
 * segment scrolls that column into view (`scrollIntoView({ inline: 'start' })`,
 * gated to `smooth` only under `motion-safe`).
 *
 * Card anatomy, the WIP pill, critical (red left-border) / blocked treatment,
 * and the status vocabulary are unchanged from desktop — `BoardCard` is reused
 * as-is; only the layout reflows.
 */
export function MobileBoard({
  columns,
  tasksByStatus,
  boardReason,
  columnReasons,
  iteration,
  onClearFilters,
  onShowAllTasks,
  onShowAllMine,
  density,
  onMenuMove,
  focusedCardId,
  onCardFocus,
  onShowDeps,
  onShowRisks,
  onCardClick,
  showEvm,
  showCost,
  customFieldDefs,
  showReadiness,
  scopeActions,
  readOnly,
  canCompose,
  wipTrendSeriesByStatus,
  onActiveStatusChange,
  facetMatchIds,
}: MobileBoardProps) {
  const copy = useInboxCopy();
  const scrollerRef = useRef<HTMLDivElement>(null);
  const columnRefs = useRef<(HTMLElement | null)[]>([]);
  const [activeIndex, setActiveIndex] = useState(0);
  // Per-status render limit (#1538, #2340): a status column never mounts more
  // than this many cards until the user asks for another step.
  const [limits, setLimits] = useState<Partial<Record<TaskStatus, number>>>({});

  // Keep the parent's FAB target in sync with the column in view (issue 605).
  // Reports on mount and on every swipe / tap-jump so a create always lands in
  // the visible group. Effect (not inline) so the render stays a pure function.
  useEffect(() => {
    const status = columns[activeIndex]?.status;
    if (status) onActiveStatusChange?.(status);
  }, [activeIndex, columns, onActiveStatusChange]);

  const segments: MobileColumnStripSegment[] = columns.map((col) => ({
    status: col.status,
    label: col.label,
    count: tasksByStatus[col.status]?.length ?? 0,
  }));

  // Track the snapped-to column via IntersectionObserver: whichever column page
  // is most in view drives the strip's active segment. Re-observes when the
  // column set changes (e.g. a column toggled visible in board settings).
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    // Guard for environments without IntersectionObserver (jsdom/unit tests,
    // very old browsers): the strip simply stays on its initial active index
    // and tap-to-jump still works — only the swipe-driven active sync is lost.
    if (typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting && entry.intersectionRatio >= 0.6) {
            const idx = columnRefs.current.indexOf(entry.target as HTMLElement);
            if (idx !== -1) setActiveIndex(idx);
          }
        }
      },
      { root: scroller, threshold: [0.6] },
    );
    for (const el of columnRefs.current) {
      if (el) observer.observe(el);
    }
    return () => observer.disconnect();
  }, [columns.length]);

  const reasonFor = (status: TaskStatus) => columnReasons[status] ?? NOTHING_YET;
  const allEmpty = segments.every((s) => s.count === 0);
  const showFilterNotice = segments.some(
    (s) => s.count === 0 && reasonFor(s.status).kind === 'filters',
  );
  // With "My tasks" on and no card in any column, say once where the user's tasks are.
  // When they have none at all, each column already says so.
  const minePlaces =
    allEmpty && !showFilterNotice && boardReason.kind === 'mine' ? boardReason.places : null;
  const mineNotice =
    minePlaces && mineOutside(minePlaces) + minePlaces.parkedHere + minePlaces.parkedElsewhere > 0
      ? mineEmptyCopy(minePlaces, iteration, copy.inSentence)
      : null;

  /** The way out a column offers in place, unless the notice above already offers one. */
  const columnAction = (reason: EmptyReason) => {
    if (reason.kind === 'iteration') return { action: 'Show all tasks', onAction: onShowAllTasks };
    if (reason.kind === 'mine' && !mineNotice && mineOutside(reason.places) > 0) {
      return { action: 'Show all my tasks', onAction: onShowAllMine };
    }
    return {};
  };

  const renderCards = (status: TaskStatus, cards: Task[]) =>
    selectRenderWindow(cards, {
      limit: limits[status] ?? BOARD_RENDER_CEILING,
      myResourceId: null,
      pinnedId: focusedCardId,
    });

  const jumpToColumn = useCallback((index: number) => {
    const el = columnRefs.current[index];
    if (!el) return;
    const reduceMotion =
      typeof window !== 'undefined' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    el.scrollIntoView({
      behavior: reduceMotion ? 'auto' : 'smooth',
      inline: 'start',
      block: 'nearest',
    });
    setActiveIndex(index);
  }, []);

  return (
    <div className="flex-1 flex flex-col min-h-0 bg-neutral-surface-sunken">
      <div className="flex-shrink-0 bg-neutral-surface border-b border-neutral-border">
        <MobileColumnStrip segments={segments} activeIndex={activeIndex} onJump={jumpToColumn} />
      </div>
      {showFilterNotice && (
        <MobileEmptyNotice
          text={allEmpty ? `${NO_MATCH}.` : 'Filters are hiding every task in some columns.'}
          announce={allEmpty ? NO_MATCH : undefined}
          action="Clear filters"
          onAction={onClearFilters}
        />
      )}
      {mineNotice && minePlaces && (
        <MobileEmptyNotice
          text={mineNotice}
          announce={mineNotice}
          action={mineOutside(minePlaces) > 0 ? 'Show all my tasks' : undefined}
          onAction={onShowAllMine}
        />
      )}
      <div
        ref={scrollerRef}
        data-testid="mobile-board-scroller"
        className="flex-1 flex min-h-0 overflow-x-auto overflow-y-hidden snap-x snap-mandatory"
        style={{ scrollbarWidth: 'none' }}
      >
        {columns.map((col, i) => {
          const cards = tasksByStatus[col.status] ?? [];
          // Shared wipState() so the mobile column header shows the at-limit
          // breach chip too, not only over-limit (issue 1358 F6).
          const wipBand = col.wipLimit != null ? wipState(cards.length, col.wipLimit) : 'none';
          const win = renderCards(col.status, cards);
          const reason = reasonFor(col.status);
          return (
            <section
              key={col.status}
              ref={(el) => {
                columnRefs.current[i] = el;
              }}
              data-status={col.status}
              data-mobile-column="true"
              aria-label={`${col.label}, ${cards.length} task${cards.length !== 1 ? 's' : ''}`}
              // Each column is its own vertical scroller, and the board's floating
              // "Add task" button (`MobileComposeControls`, 56px, 8px above the
              // bottom nav) is `position: fixed` over all of them — same overlap
              // QueueLayout's scroller had before #4238 fixed it there. The bottom
              // padding lets the last card in every column scroll clear of the FAB
              // (#4243). `md:pb-3` keeps the original `py-3` bottom spacing above
              // md even though this component only mounts under the `isMobile`
              // JS gate, so it is never actually reached at that width.
              className="min-w-full snap-start overflow-y-auto px-4 pt-3 flex flex-col gap-2.5 pb-[calc(4.5rem+env(safe-area-inset-bottom))] md:pb-3"
            >
              <div className="flex items-center gap-2 pb-1">
                <h2 className="text-xs font-semibold tracking-widest uppercase text-neutral-text-secondary">
                  {col.label}
                </h2>
                <span className="text-xs text-neutral-text-secondary tppm-mono">
                  {cards.length}
                </span>
                {(() => {
                  // WIP-creep arrow (issue 1213) + breach chip share the trailing
                  // cluster on mobile, same left-to-right order as desktop.
                  const trend = wipTrend(wipTrendSeriesByStatus[col.status] ?? [], col.wipLimit);
                  const breached = wipBand === 'over' || wipBand === 'at';
                  if (!trend && !breached) return null;
                  return (
                    <span className="ml-auto flex items-center gap-1.5">
                      {trend && <WipTrendArrow trend={trend} />}
                      {(wipBand === 'over' || wipBand === 'at') && (
                        <WipBreachChip state={wipBand} />
                      )}
                    </span>
                  );
                })()}
              </div>
              {cards.length === 0 ? (
                <EmptyColumn
                  lensed={reason.kind === 'filters' || reason.kind === 'mine'}
                  copy={emptyColumnCopy(reason, iteration, readOnly, canCompose)}
                  {...columnAction(reason)}
                />
              ) : (
                win.visible.map((task) => (
                  <div
                    key={task.id}
                    onPointerDown={() => onCardFocus(task.id, col.status, task.parentId ?? 'root')}
                    onFocusCapture={() => onCardFocus(task.id, col.status, task.parentId ?? 'root')}
                  >
                    <BoardCard
                      task={task}
                      density={density}
                      onMenuMove={onMenuMove}
                      columns={columns}
                      isKeyboardFocused={focusedCardId === task.id}
                      isFilteredOut={facetMatchIds !== null && !facetMatchIds.has(task.id)}
                      onShowDeps={onShowDeps}
                      onShowRisks={onShowRisks}
                      onCardClick={onCardClick}
                      showEvm={showEvm}
                      showCost={showCost}
                      customFieldDefs={customFieldDefs}
                      showReadiness={showReadiness}
                      scopeActions={scopeActions}
                      readOnly={readOnly}
                    />
                  </div>
                ))
              )}
              {win.hiddenCount > 0 && (
                <button
                  type="button"
                  data-testid="mobile-column-more"
                  onClick={() =>
                    setLimits((l) => ({
                      ...l,
                      [col.status]: (l[col.status] ?? BOARD_RENDER_CEILING) + RENDER_CEILING_STEP,
                    }))
                  }
                  className="w-full min-h-[44px] rounded-card border border-neutral-border bg-neutral-surface text-xs text-neutral-text-secondary"
                >
                  {cards.length - win.hiddenCount} of {cards.length} shown · show{' '}
                  {Math.min(RENDER_CEILING_STEP, win.hiddenCount)} more
                </button>
              )}
            </section>
          );
        })}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// BoardView
// ---------------------------------------------------------------------------
