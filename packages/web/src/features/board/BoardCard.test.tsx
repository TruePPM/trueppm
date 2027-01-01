/**
 * BoardCard branch coverage — exercises overlay, drag placeholder, entry-stamp
 * conditionals, priority rank, assignee overflow, "Move to Done?" nudge, and
 * the overflow menu / "Move to" submenu interaction (rule 105).
 */
import { screen, fireEvent } from '@testing-library/react';
import { renderWithProviders as render } from '@/test/utils';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { DndContext } from '@dnd-kit/core';
import { useState, type ComponentProps, type ReactNode } from 'react';
import { BoardCard } from './BoardCard';
import { auditDialogsAfterEach, expectNoAxeViolations } from '@/test/a11y';
import { LaneCrumbProvider } from './LaneCrumbContext';
import { EpicNameProvider } from './EpicNameContext';
import type { Task, TaskStatus } from '@/types';
import { useIterationLabel } from '@/hooks/useIterationLabel';

auditDialogsAfterEach();

// Wrap the real hook in a spy so a test can count how many times BoardCard's
// render body actually runs (useIterationLabel is called unconditionally at the
// top of the component). The spy delegates to the real implementation, so every
// other test in this file sees unchanged behavior.
vi.mock('@/hooks/useIterationLabel', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/useIterationLabel')>();
  return { ...actual, useIterationLabel: vi.fn(actual.useIterationLabel) };
});

// Control title overflow directly (#1947): JSDOM reports scrollWidth/clientWidth
// as 0, so the real ResizeObserver-backed hook can never observe an overflow.
// The mock lets a test assert the title-peek button appears only when the title
// is actually clipped, independent of unmeasurable JSDOM layout.
const overflowState = vi.hoisted(() => ({ value: false }));
vi.mock('@/hooks/useIsOverflowing', () => ({
  useIsOverflowing: () => overflowState.value,
}));

// Control the offline-outbox "pending sync" verdict per test. The real hook
// reads a zustand store whose ops map is empty in the test harness (always
// false); the mock lets a test flip it to true to render the PendingSyncBadge
// without wiring the whole IndexedDB outbox. Defaults to false so every other
// test sees the unchanged (no-badge) behavior.
const pendingSyncState = vi.hoisted(() => ({ value: false }));
vi.mock('./offline/boardOutboxStore', () => ({
  useIsCardPendingSync: () => pendingSyncState.value,
}));

// 5-column model (issue #178). SLA defaults match useBoardConfig (issue #192).
const COLUMNS: { status: TaskStatus; label: string; slaDays?: number }[] = [
  { status: 'BACKLOG', label: 'BACKLOG', slaDays: 14 },
  { status: 'NOT_STARTED', label: 'TO DO', slaDays: 7 },
  { status: 'IN_PROGRESS', label: 'IN PROGRESS', slaDays: 10 },
  { status: 'REVIEW', label: 'REVIEW', slaDays: 4 },
  { status: 'COMPLETE', label: 'DONE' },
];

const baseTask: Task = {
  id: 't1',
  wbs: '1',
  name: 'Backend Implementation',
  start: '2026-01-01',
  // plannedStart matches start so the task counts as scheduled — most tests
  // exercise display behavior on a committed task. Unscheduled cases override
  // plannedStart: null explicitly (issue #332).
  plannedStart: '2026-01-01',
  finish: '2026-01-08',
  duration: 7,
  progress: 60,
  parentId: null,
  isCritical: false,
  isComplete: false,
  isSummary: false,
  isMilestone: false,
  status: 'IN_PROGRESS',
  assignees: [],
  notes: '',
};

function renderCard(props: Partial<ComponentProps<typeof BoardCard>>) {
  function Wrapper({ children }: { children: ReactNode }) {
    return <DndContext>{children}</DndContext>;
  }
  return render(
    <Wrapper>
      <BoardCard
        task={props.task ?? baseTask}
        onMenuMove={props.onMenuMove ?? (() => {})}
        columns={props.columns ?? COLUMNS}
        isOverlay={props.isOverlay}
        isStalled={props.isStalled}
        density={props.density}
        isKeyboardFocused={props.isKeyboardFocused}
        isDimmed={props.isDimmed}
        overallocByResource={props.overallocByResource}
        onShowDeps={props.onShowDeps}
        onShowRisks={props.onShowRisks}
        showEvm={props.showEvm}
        showCost={props.showCost}
        onCardClick={props.onCardClick}
        scopeActions={props.scopeActions}
        showReadiness={props.showReadiness}
      />
    </Wrapper>,
  );
}

describe('BoardCard', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-15T12:00:00Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('renders the overlay variant without the menu chrome', () => {
    renderCard({ isOverlay: true });
    expect(screen.getByText('Backend Implementation')).toBeInTheDocument();
    // overlay does not render the ··· menu trigger
    expect(screen.queryByLabelText(/Actions for/)).not.toBeInTheDocument();
  });

  it('renders priority rank chip when priorityRank is set', () => {
    renderCard({ task: { ...baseTask, priorityRank: 7 } });
    expect(screen.getByText('#7')).toBeInTheDocument();
  });

  it('omits priority rank chip when priorityRank is undefined', () => {
    renderCard({ task: baseTask });
    expect(screen.queryByText(/^#\d+$/)).not.toBeInTheDocument();
  });

  it('renders the worst-offender Critical path badge for critical tasks (#1305)', () => {
    // At comfortable density the standalone CP chip is consolidated into the
    // worst-offender badge; critical path is its label when no higher signal wins.
    renderCard({ task: { ...baseTask, isCritical: true } });
    expect(screen.getByText('Critical path')).toBeInTheDocument();
  });

  it('renders up to 3 assignee initials and a +N overflow chip', () => {
    const task: Task = {
      ...baseTask,
      assignees: [
        { resourceId: 'r1', name: 'Alice Chen', units: 1 },
        { resourceId: 'r2', name: 'Bob Martinez', units: 1 },
        { resourceId: 'r3', name: 'Carol Park', units: 1 },
        { resourceId: 'r4', name: 'David Lee', units: 1 },
        { resourceId: 'r5', name: 'Eve Johnson', units: 1 },
      ],
    };
    renderCard({ task });
    expect(screen.getByText('AC')).toBeInTheDocument();
    expect(screen.getByText('BM')).toBeInTheDocument();
    expect(screen.getByText('CP')).toBeInTheDocument(); // Carol Park initials, not the CP pill (no critical here)
    expect(screen.getByText('+2')).toBeInTheDocument();
    // David and Eve are NOT shown directly
    expect(screen.queryByText('DL')).not.toBeInTheDocument();
  });

  it('renders single-name initials as the first letter only', () => {
    const task: Task = {
      ...baseTask,
      assignees: [{ resourceId: 'r1', name: 'Cher', units: 1 }],
    };
    renderCard({ task });
    expect(screen.getByText('C')).toBeInTheDocument();
  });

  it('falls back to "?" initials when the name is empty', () => {
    const task: Task = {
      ...baseTask,
      assignees: [{ resourceId: 'r1', name: '   ', units: 1 }],
    };
    renderCard({ task });
    expect(screen.getByText('?')).toBeInTheDocument();
  });

  it('renders the entry stamp with non-stalled styling at <= 3 days', () => {
    const enteredAt = new Date('2026-01-13T12:00:00Z').toISOString(); // 2 days ago
    renderCard({ task: { ...baseTask, statusEnteredAt: enteredAt } });
    expect(screen.getByText(/2d in this column · 60% done/)).toBeInTheDocument();
    expect(screen.queryByText(/stalled/)).not.toBeInTheDocument();
  });

  it('renders "1d in this column" when entered exactly 1 day ago', () => {
    const enteredAt = new Date('2026-01-14T12:00:00Z').toISOString();
    renderCard({ task: { ...baseTask, statusEnteredAt: enteredAt } });
    expect(screen.getByText(/1d in this column · 60% done/)).toBeInTheDocument();
  });

  it('marks the entry stamp as stalled when > 3 days and progress < 100', () => {
    const enteredAt = new Date('2026-01-10T12:00:00Z').toISOString(); // 5 days ago
    renderCard({ task: { ...baseTask, statusEnteredAt: enteredAt } });
    expect(screen.getByText(/— stalled/)).toBeInTheDocument();
  });

  it('does NOT show the dwell line when statusEnteredAt is undefined', () => {
    renderCard({ task: baseTask });
    expect(screen.queryByText(/in this column/)).not.toBeInTheDocument();
  });

  it('honors the isStalled override prop over the derived value', () => {
    // Only 1 day ago — would NOT be stalled by derivation
    const enteredAt = new Date('2026-01-14T12:00:00Z').toISOString();
    renderCard({ task: { ...baseTask, statusEnteredAt: enteredAt }, isStalled: true });
    // The stamp text itself only includes "— stalled" when the derived value
    // says stalled; the override propagates to the BoardProgressRing visual
    // state. We assert the dwell body still reads "1d in this column" and the
    // override does not crash rendering.
    expect(screen.getByText(/1d in this column · 60% done/)).toBeInTheDocument();
  });

  it('renders stalled from the server is_stalled verdict even when clock dwell is short (#992)', () => {
    // Clock says 1 day in-column, but the server reports the task as stalled — the
    // card renders the server verdict, not a re-derivation of the policy.
    const enteredAt = new Date('2026-01-14T12:00:00Z').toISOString();
    renderCard({
      task: { ...baseTask, statusEnteredAt: enteredAt, isStalled: true, dwellDays: 1 },
    });
    expect(screen.getByText(/— stalled/)).toBeInTheDocument();
  });

  it('uses the server dwell_days for the dwell label (#992)', () => {
    // Clock delta is 1 day, but the server dwell fact is 9 days — the label reads 9d.
    const enteredAt = new Date('2026-01-14T12:00:00Z').toISOString();
    renderCard({
      task: { ...baseTask, statusEnteredAt: enteredAt, isStalled: false, dwellDays: 9 },
    });
    expect(screen.getByText(/9d in this column/)).toBeInTheDocument();
  });

  it('shows the "Move to Done?" nudge when progress is 100% and status is not COMPLETE', () => {
    renderCard({ task: { ...baseTask, progress: 100, status: 'IN_PROGRESS' } });
    expect(screen.getByText('Move to Done?')).toBeInTheDocument();
  });

  it('hides the "Move to Done?" nudge when status is already COMPLETE', () => {
    renderCard({ task: { ...baseTask, progress: 100, status: 'COMPLETE' } });
    expect(screen.queryByText('Move to Done?')).not.toBeInTheDocument();
  });

  it('opens the overflow menu, exposes "Move to…", and fires onMenuMove on selection', () => {
    // fireEvent.click is used here (not userEvent) because the card root binds
    // dnd-kit pointer listeners; userEvent's pointerdown/up flow flips the
    // draggable into its dragging placeholder before the onClick fires.
    const onMenuMove = vi.fn();
    renderCard({ onMenuMove });

    fireEvent.click(screen.getByLabelText(`Actions for ${baseTask.name}`));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Move to…' }));

    // The submenu lists every column except the source status (IN_PROGRESS).
    expect(screen.getByRole('menuitem', { name: 'BACKLOG' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'TO DO' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'REVIEW' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'DONE' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'IN PROGRESS' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('menuitem', { name: 'DONE' }));
    // onMenuMove is now task-aware (issue 1520): the card passes its own task so
    // the parent can share one stable callback across the grid.
    expect(onMenuMove).toHaveBeenCalledWith(baseTask, 'COMPLETE');
  });

  it('reveals the overflow trigger on keyboard focus, not only on hover (rule 417, #3619)', () => {
    // `opacity-0 group-hover:opacity-100` alone leaves the trigger invisible
    // to a keyboard user who Tabs onto it without hovering — a `focus:` (or
    // `focus-within:`/`group-focus-within:`) counterpart is required so the
    // control becomes visible on focus too, not only on :hover.
    renderCard({});
    const trigger = screen.getByLabelText(`Actions for ${baseTask.name}`);
    expect(trigger.className).toContain('opacity-0');
    expect(trigger.className).toContain('group-hover:opacity-100');
    expect(trigger.className).toContain('focus:opacity-100');
  });

  it('clamps the overflow menu to the viewport instead of clipping when the card sits near an edge (#3705)', () => {
    // The old `right-0` CSS anchor never escaped the board column's
    // `overflow-y-auto` ancestor and never accounted for the viewport, so a
    // card near the top or an edge of a narrow column clipped this menu's
    // content instead of flipping/clamping.
    vi.spyOn(HTMLButtonElement.prototype, 'getBoundingClientRect').mockReturnValue({
      x: 10,
      y: 10,
      top: 10,
      bottom: 38,
      left: 10,
      right: 34,
      width: 24,
      height: 28,
      toJSON: () => {},
    } as DOMRect);
    renderCard({});
    fireEvent.click(screen.getByLabelText(`Actions for ${baseTask.name}`));
    const menu = screen.getByRole('menu', { name: `Actions for ${baseTask.name}` });
    const left = Number.parseFloat(menu.style.left);
    // rect.right (34) - width (200) = -166, clamped to the 8px viewport margin.
    expect(left).toBe(8);
    expect(left).toBeGreaterThanOrEqual(0);
  });

  it('supports keyboard navigation in the overflow menu (#838)', () => {
    renderCard({});
    const trigger = screen.getByLabelText(`Actions for ${baseTask.name}`);
    fireEvent.click(trigger);

    // Menu opens with focus on the first menuitem.
    const moveTo = screen.getByRole('menuitem', { name: 'Move to…' });
    expect(document.activeElement).toBe(moveTo);

    // Expand the submenu so there are multiple menuitems to navigate.
    fireEvent.click(moveTo);
    // ArrowDown advances to the first submenu item; focus is NOT stolen back.
    fireEvent.keyDown(moveTo, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'BACKLOG' }));

    // Home jumps to the first menuitem (Move to…), End to the last.
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Home' });
    expect(document.activeElement).toBe(moveTo);
    fireEvent.keyDown(moveTo, { key: 'End' });
    const items = screen.getAllByRole('menuitem');
    expect(document.activeElement).toBe(items[items.length - 1]);

    // Escape closes the menu and restores focus to the trigger.
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Escape' });
    expect(screen.queryByRole('menuitem', { name: 'Move to…' })).not.toBeInTheDocument();
    expect(document.activeElement).toBe(trigger);
  });

  it('closes the overflow menu when a pointer-down lands outside it', () => {
    renderCard({});

    fireEvent.click(screen.getByLabelText(`Actions for ${baseTask.name}`));
    expect(screen.getByRole('menuitem', { name: 'Move to…' })).toBeInTheDocument();

    // Outside-click handler listens on document `pointerdown`.
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole('menuitem', { name: 'Move to…' })).not.toBeInTheDocument();
  });

  // ---------------------------------------------------------------------------
  // Readiness chip (issue #179)
  // ---------------------------------------------------------------------------

  it('renders the idea chip with dashed border for readiness=idea', () => {
    renderCard({ task: { ...baseTask, readiness: 'idea' } });
    expect(screen.getByText('idea')).toBeInTheDocument();
  });

  it('renders the estimated chip for readiness=estimated', () => {
    renderCard({ task: { ...baseTask, readiness: 'estimated' } });
    expect(screen.getByText('estimated')).toBeInTheDocument();
  });

  it('renders the ready chip with chain icon for readiness=ready', () => {
    renderCard({ task: { ...baseTask, readiness: 'ready' } });
    expect(screen.getByText('ready')).toBeInTheDocument();
  });

  it('renders the baselined chip with lock icon for readiness=baselined', () => {
    renderCard({ task: { ...baseTask, readiness: 'baselined' } });
    expect(screen.getByText('baselined')).toBeInTheDocument();
  });

  it('shows ? avatar instead of progress ring for idea cards', () => {
    renderCard({ task: { ...baseTask, readiness: 'idea', assignees: [] } });
    expect(screen.getByLabelText('Unassigned')).toBeInTheDocument();
  });

  it('omits readiness chip when readiness is undefined', () => {
    renderCard({ task: baseTask }); // no readiness field
    expect(screen.queryByText('idea')).not.toBeInTheDocument();
    expect(screen.queryByText('estimated')).not.toBeInTheDocument();
  });

  // #2430 — a chip true of every card on screen conveys nothing. BoardView decides
  // board-wide (readinessIsInformative) and passes the verdict down; the card just
  // honors it, staying unaware of board-view state.
  it('suppresses the readiness chip when the board says it is uninformative', () => {
    renderCard({ task: { ...baseTask, readiness: 'baselined' }, showReadiness: false });
    expect(screen.queryByText('baselined')).not.toBeInTheDocument();
  });

  it('renders the readiness chip when the board says it distinguishes cards', () => {
    renderCard({ task: { ...baseTask, readiness: 'baselined' }, showReadiness: true });
    expect(screen.getByText('baselined')).toBeInTheDocument();
  });

  it('defaults to showing the chip for callers with no board context', () => {
    // The drag overlay and standalone renders pass no verdict; the chip's own
    // task.readiness guard is still the gate there.
    renderCard({ task: { ...baseTask, readiness: 'ready' } });
    expect(screen.getByText('ready')).toBeInTheDocument();
  });

  // ---------------------------------------------------------------------------
  // Card density (issue #193)
  // ---------------------------------------------------------------------------

  it('comfortable: title wraps to a second row (line-clamp-2, not single-line truncate) so long names stay readable (#1924)', () => {
    renderCard({ task: baseTask, density: 'comfortable' });
    const title = screen.getByText('Backend Implementation');
    expect(title.className).toContain('line-clamp-2');
    expect(title.className).not.toContain('truncate');
  });

  it('detailed: title also wraps to a second row (#1924)', () => {
    renderCard({ task: baseTask, density: 'detailed' });
    const title = screen.getByText('Backend Implementation');
    expect(title.className).toContain('line-clamp-2');
  });

  it('comfortable: full task name is exposed via the title attribute when clamped (#1924)', () => {
    renderCard({ task: baseTask, density: 'comfortable' });
    expect(screen.getByText('Backend Implementation')).toHaveAttribute(
      'title',
      'Backend Implementation',
    );
  });

  it('compact: title stays a single-line bar (truncate, not line-clamp-2) (#1924)', () => {
    renderCard({ task: baseTask, density: 'compact' });
    const title = screen.getByText('Backend Implementation');
    expect(title.className).toContain('truncate');
    expect(title.className).not.toContain('line-clamp-2');
  });

  it('compact: renders task name and a glyph-only worst-offender badge for critical task (#1305, #1925)', () => {
    renderCard({ task: { ...baseTask, isCritical: true }, density: 'compact' });
    expect(screen.getByText('Backend Implementation')).toBeInTheDocument();
    // On the compact bar the badge is glyph-only (#1925): the glyph renders, the
    // word does not compete with the title, and the accessible name is preserved.
    // Since #1749 the glyph is a house SVG, not an emoji, so assert on the icon
    // rather than on a character the platform font may not even have.
    expect(screen.getByTestId('card-signal-icon')).toBeInTheDocument();
    expect(screen.getByLabelText('On the critical path')).toBeInTheDocument();
    expect(screen.queryByText('Critical path')).not.toBeInTheDocument();
  });

  it('comfortable: worst-offender badge keeps its visible word (glyph-only is compact-only) (#1925)', () => {
    renderCard({ task: { ...baseTask, isCritical: true }, density: 'comfortable' });
    expect(screen.getByText('Critical path')).toBeInTheDocument();
  });

  it('compact: full task name is exposed via the title attribute (#1925)', () => {
    renderCard({ task: baseTask, density: 'compact' });
    expect(screen.getByText('Backend Implementation')).toHaveAttribute(
      'title',
      'Backend Implementation',
    );
  });

  it('compact: progress strip uses semantic-on-track for 100%-complete non-critical task', () => {
    const { container } = renderCard({ task: { ...baseTask, progress: 100 }, density: 'compact' });
    // The progress fill div gets bg-semantic-on-track when done
    expect(container.querySelector('.bg-semantic-on-track')).toBeInTheDocument();
  });

  it('compact: progress strip uses brand-primary for in-progress non-critical task', () => {
    const { container } = renderCard({ task: { ...baseTask, progress: 50 }, density: 'compact' });
    expect(container.querySelector('.bg-brand-primary')).toBeInTheDocument();
  });

  it('compact: progress strip uses semantic-critical for critical task', () => {
    const { container } = renderCard({
      task: { ...baseTask, isCritical: true, progress: 40 },
      density: 'compact',
    });
    // The progress fill div should be semantic-critical (not brand-primary)
    const criticalEl = container.querySelector('.bg-semantic-critical');
    expect(criticalEl).toBeInTheDocument();
  });

  it('detailed: renders float chip for non-critical task with totalFloat', () => {
    renderCard({ task: { ...baseTask, totalFloat: 5 }, density: 'detailed' });
    expect(screen.getByText('5d float')).toBeInTheDocument();
  });

  it('detailed: float chip is red when totalFloat is 0', () => {
    const { container } = renderCard({ task: { ...baseTask, totalFloat: 0 }, density: 'detailed' });
    expect(screen.getByText('0d float')).toBeInTheDocument();
    expect(container.querySelector('.text-semantic-critical')).toBeInTheDocument();
  });

  it('detailed: float chip is amber when totalFloat is < 3', () => {
    const { container } = renderCard({ task: { ...baseTask, totalFloat: 2 }, density: 'detailed' });
    expect(screen.getByText('2d float')).toBeInTheDocument();
    expect(container.querySelector('.text-brand-accent-dark')).toBeInTheDocument();
  });

  // -------------------------------------------------------------------------
  // Issue #183 — float chip in comfortable mode + CP "0d float" + negative float
  // -------------------------------------------------------------------------

  it('comfortable: shows float chip for non-critical task with totalFloat (issue #183)', () => {
    renderCard({ task: { ...baseTask, totalFloat: 7 }, density: 'comfortable' });
    expect(screen.getByText('7d float')).toBeInTheDocument();
  });

  it('comfortable: CP task shows "0d float" chip in red (issue #183)', () => {
    const { container } = renderCard({
      task: { ...baseTask, isCritical: true },
      density: 'comfortable',
    });
    expect(screen.getByText('0d float')).toBeInTheDocument();
    expect(container.querySelector('.text-semantic-critical')).toBeInTheDocument();
  });

  it('shows how far behind a critical task is, not "0d" (#804)', () => {
    // The server marks every task behind a deadline critical, so this is the only
    // shape negative float arrives in.
    renderCard({
      task: { ...baseTask, isCritical: true, totalFloat: -3 },
      density: 'comfortable',
    });
    expect(screen.getByText('-3d float')).toBeInTheDocument();
    expect(screen.queryByText('0d float')).not.toBeInTheDocument();
    expect(screen.getByText('3d late')).toBeInTheDocument();
  });

  it('comfortable: negative float shows warning icon (issue #183)', () => {
    renderCard({ task: { ...baseTask, totalFloat: -2 }, density: 'comfortable' });
    expect(screen.getByText('-2d float')).toBeInTheDocument();
    // The warning glyph is now the WarningIcon SVG (aria-hidden) in the critical
    // float chip, not the old ⚠ emoji text.
    const chip = screen.getByText('-2d float').closest('.inline-flex');
    expect(chip?.querySelector('svg')).not.toBeNull();
  });

  it('compact: does not show float chip (issue #183)', () => {
    renderCard({ task: { ...baseTask, totalFloat: 5 }, density: 'compact' });
    expect(screen.queryByText(/d float/)).not.toBeInTheDocument();
  });

  it('omits float chip when totalFloat is undefined and task is not critical (issue #183)', () => {
    renderCard({ task: baseTask, density: 'comfortable' }); // no totalFloat
    expect(screen.queryByText(/d float/)).not.toBeInTheDocument();
  });

  // -------------------------------------------------------------------------
  // Issue #186 — baseline vs. forecast date variance hover panel
  // -------------------------------------------------------------------------

  it('baseline variance panel is in DOM for tasks with baselineFinish (issue #186)', () => {
    // finish: Jan 8, baselineFinish: Jan 5 → +3d late (amber, not >5 so not critical)
    renderCard({
      task: { ...baseTask, finish: '2026-01-08', baselineFinish: '2026-01-05' },
      density: 'comfortable',
    });
    // The panel is hidden via CSS (group-hover:block) but exists in the DOM
    expect(screen.getByLabelText('Baseline variance: +3d')).toBeInTheDocument();
    expect(screen.getByText('+3d')).toBeInTheDocument();
  });

  it('baseline variance +Nd uses amber class when 0 < variance ≤ 5 (issue #186)', () => {
    const { container } = renderCard({
      task: { ...baseTask, finish: '2026-01-08', baselineFinish: '2026-01-05' },
      density: 'comfortable',
    });
    expect(container.querySelector('.text-semantic-at-risk')).toBeInTheDocument();
  });

  it('baseline variance +Nd uses red class when variance > 5d (issue #186)', () => {
    const { container } = renderCard({
      task: { ...baseTask, finish: '2026-01-15', baselineFinish: '2026-01-05' },
      density: 'comfortable',
    });
    // 10 days late → semantic-critical
    expect(container.querySelector('.text-semantic-critical')).toBeInTheDocument();
  });

  it('baseline variance is green when forecast is on time (issue #186)', () => {
    const { container } = renderCard({
      task: { ...baseTask, finish: '2026-01-05', baselineFinish: '2026-01-08' },
      density: 'comfortable',
    });
    // 3 days early → semantic-on-track
    expect(container.querySelector('.text-semantic-on-track')).toBeInTheDocument();
  });

  it('omits baseline variance panel when baselineFinish is undefined (issue #186)', () => {
    renderCard({ task: baseTask, density: 'comfortable' }); // no baselineFinish
    expect(screen.queryByLabelText(/Baseline variance/)).not.toBeInTheDocument();
  });

  it('compact: omits baseline variance panel (issue #186)', () => {
    renderCard({
      task: { ...baseTask, finish: '2026-01-08', baselineFinish: '2026-01-05' },
      density: 'compact',
    });
    expect(screen.queryByLabelText(/Baseline variance/)).not.toBeInTheDocument();
  });

  // -------------------------------------------------------------------------
  // Issue #192 — card aging / dwell-time indicator
  // -------------------------------------------------------------------------

  it('shows aging chip when dwell exceeds column SLA (issue #192)', () => {
    // System time: Jan 15. statusEnteredAt: Jan 1 = 14 days ago.
    // IN_PROGRESS SLA is 10d — 14d > 10d → aging chip appears.
    const enteredAt = new Date('2026-01-01T12:00:00Z').toISOString();
    renderCard({ task: { ...baseTask, statusEnteredAt: enteredAt, status: 'IN_PROGRESS' } });
    const chip = screen.getByLabelText(/14 days in this column/);
    expect(chip).toBeInTheDocument();
    expect(screen.getByText('14d')).toBeInTheDocument();
    // The aging affordance is the SVG ClockIcon, not the ⏱ emoji (#1749).
    expect(chip.querySelector('svg')).toBeInTheDocument();
    expect(chip.textContent).not.toContain('⏱');
  });

  it('does not show aging chip when dwell is within SLA (issue #192)', () => {
    // 2 days ago, IN_PROGRESS SLA is 10d — no chip.
    const enteredAt = new Date('2026-01-13T12:00:00Z').toISOString();
    renderCard({ task: { ...baseTask, statusEnteredAt: enteredAt, status: 'IN_PROGRESS' } });
    expect(screen.queryByLabelText(/days in this column/)).not.toBeInTheDocument();
  });

  it('aging chip is red when dwell exceeds 2× SLA (issue #192)', () => {
    // 25 days ago, SLA 10d — 25 > 20 (2×SLA) → red/critical
    const enteredAt = new Date('2025-12-21T12:00:00Z').toISOString();
    const { container } = renderCard({
      task: { ...baseTask, statusEnteredAt: enteredAt, status: 'IN_PROGRESS' },
    });
    expect(container.querySelector('.text-semantic-critical')).toBeInTheDocument();
  });

  it('aging chip is amber when dwell is between 1× and 2× SLA (issue #192)', () => {
    // 14 days ago, SLA 10d — 14 is between 10 and 20 → amber
    const enteredAt = new Date('2026-01-01T12:00:00Z').toISOString();
    const { container } = renderCard({
      task: { ...baseTask, statusEnteredAt: enteredAt, status: 'IN_PROGRESS' },
    });
    expect(container.querySelector('.text-brand-accent-dark')).toBeInTheDocument();
  });

  it('does not show aging chip when statusEnteredAt is absent (issue #192)', () => {
    renderCard({ task: baseTask }); // no statusEnteredAt
    expect(screen.queryByLabelText(/days in this column/)).not.toBeInTheDocument();
  });

  it('does not show aging chip when column has no SLA configured (issue #192)', () => {
    // COMPLETE column has no slaDays in COLUMNS
    const enteredAt = new Date('2026-01-01T12:00:00Z').toISOString();
    renderCard({ task: { ...baseTask, statusEnteredAt: enteredAt, status: 'COMPLETE' } });
    expect(screen.queryByLabelText(/days in this column/)).not.toBeInTheDocument();
  });

  it('detailed: shows all assignees without +N overflow', () => {
    const task: Task = {
      ...baseTask,
      assignees: [
        { resourceId: 'r1', name: 'Alice Chen', units: 1 },
        { resourceId: 'r2', name: 'Bob Martinez', units: 1 },
        { resourceId: 'r3', name: 'Carol Park', units: 1 },
        { resourceId: 'r4', name: 'David Lee', units: 1 },
      ],
    };
    renderCard({ task, density: 'detailed' });
    expect(screen.getByText('AC')).toBeInTheDocument();
    expect(screen.getByText('DL')).toBeInTheDocument();
    expect(screen.queryByText(/^\+/)).not.toBeInTheDocument();
  });

  // ---------------------------------------------------------------------------
  // Board batch 3 PPM signals (#182 deps, #184 overalloc, #188 risks).
  // ---------------------------------------------------------------------------

  it('shows the chain icon when predecessor_count > 0', () => {
    const onShowDeps = vi.fn();
    renderCard({
      task: { ...baseTask, predecessorCount: 2, isBlocked: false },
      onShowDeps,
    });
    const btn = screen.getByLabelText(/2 dependencies\. Press D to view\./);
    expect(btn).toBeInTheDocument();
    fireEvent.click(btn);
    expect(onShowDeps).toHaveBeenCalled();
  });

  it('omits the chain icon when predecessor_count is 0', () => {
    renderCard({ task: { ...baseTask, predecessorCount: 0 } });
    expect(screen.queryByLabelText(/Press D to view/)).not.toBeInTheDocument();
  });

  it('renders the dependency count beside an SVG icon as one in-flow chip, not an emoji (#1735)', () => {
    renderCard({ task: { ...baseTask, predecessorCount: 3, isBlocked: false } });
    const btn = screen.getByLabelText(/3 dependencies\. Press D to view\./);
    // Count renders beside the icon in the chip…
    expect(btn).toHaveTextContent('3');
    // …the glyph is the SVG LinkIcon, not the 🔗 emoji…
    expect(btn.querySelector('svg')).toBeInTheDocument();
    expect(btn.textContent).not.toContain('🔗');
    // …and the chip sits in the flex flow (shrink-0), no longer an absolute
    // top-right cluster overwriting the title. (`before:absolute` is only the
    // invisible touch-target pad on the in-flow, `relative` button.)
    expect(btn.className).toContain('shrink-0');
    expect(btn.className).not.toContain('top-2');
  });

  it('renders the chain icon as red and labels it Blocked when is_blocked', () => {
    renderCard({
      task: { ...baseTask, predecessorCount: 1, isBlocked: true },
    });
    const btn = screen.getByLabelText(/Blocked by 1 dependency\. Press D to view\./);
    expect(btn.className).toContain('text-semantic-critical');
  });

  it('shows the risk icon with severity-aware label when linked_risks_count > 0', () => {
    const onShowRisks = vi.fn();
    renderCard({
      task: { ...baseTask, linkedRisksCount: 3, linkedRisksMaxSeverity: 18 },
      onShowRisks,
    });
    const btn = screen.getByLabelText(/3 linked risks, severity red\. Click to view\./);
    expect(btn).toBeInTheDocument();
    fireEvent.click(btn);
    expect(onShowRisks).toHaveBeenCalled();
  });

  it('omits the risk icon when linked_risks_max_severity is null even if count > 0', () => {
    // Defensive: count > 0 with null max severity (e.g. all risks have null
    // probability/impact) should hide the icon — see ADR-0035 §Durable Execution.
    renderCard({
      task: { ...baseTask, linkedRisksCount: 1, linkedRisksMaxSeverity: null },
    });
    expect(screen.queryByLabelText(/linked risk/)).not.toBeInTheDocument();
  });

  it('renders the overallocation ▲ marker on assignees with peak factor > 1', () => {
    const overallocByResource = new Map([['r1', 1.4]]);
    renderCard({
      task: {
        ...baseTask,
        assignees: [{ resourceId: 'r1', name: 'Pat Chen', units: 1 }],
      },
      overallocByResource,
    });
    expect(
      screen.getByLabelText(
        /^Pat Chen, overallocated\. Bookings made on the Team tab are not counted/,
      ),
    ).toBeInTheDocument();
  });

  it('does not render the overallocation ▲ marker when factor is absent', () => {
    renderCard({
      task: {
        ...baseTask,
        assignees: [{ resourceId: 'r1', name: 'Pat Chen', units: 1 }],
      },
      overallocByResource: new Map(),
    });
    expect(screen.queryByLabelText(/^Pat Chen, overallocated/)).not.toBeInTheDocument();
    expect(screen.getByLabelText('Pat Chen')).toBeInTheDocument();
  });

  it('shows the 1.4× factor inline in detailed density only', () => {
    const overallocByResource = new Map([['r1', 1.4]]);
    const task = {
      ...baseTask,
      assignees: [{ resourceId: 'r1', name: 'Pat Chen', units: 1 }],
    };
    const { rerender } = renderCard({ task, overallocByResource, density: 'comfortable' });
    expect(screen.queryByText('1.4×')).not.toBeInTheDocument();
    rerender(
      <DndContext>
        <BoardCard
          task={task}
          onMenuMove={() => {}}
          columns={COLUMNS}
          density="detailed"
          overallocByResource={overallocByResource}
        />
      </DndContext>,
    );
    expect(screen.getByText('1.4×')).toBeInTheDocument();
  });

  it('says "No capacity" when there is no factor to show (#5113)', () => {
    renderCard({
      task: { ...baseTask, assignees: [{ resourceId: 'r1', name: 'Pat Chen', units: 1 }] },
      overallocByResource: new Map([['r1', Infinity]]),
      density: 'detailed',
    });
    expect(screen.getByText('No capacity')).toBeInTheDocument();
    expect(screen.getByTitle(/Pat Chen — assigned with no capacity during/)).toBeInTheDocument();
    expect(screen.queryByText(/Infinity/)).not.toBeInTheDocument();
  });

  it('applies the keyboard-focused ring when isKeyboardFocused', () => {
    const { container } = renderCard({ isKeyboardFocused: true });
    // `[data-board-card]`, not `[role="button"]`: the card root is a roleless
    // container since #2618 and the only `role="button"` inside it are its own
    // controls (title, ··· menu, chips).
    const card = container.querySelector('[data-board-card]')!;
    expect(card.className).toContain('ring-2');
  });

  it('dims the card when isDimmed is true', () => {
    const { container } = renderCard({ isDimmed: true });
    const card = container.querySelector('[data-board-card]')!;
    expect(card.className).toContain('opacity-40');
  });

  // ---------------------------------------------------------------------------
  // EVM indicators — issue #185
  // ---------------------------------------------------------------------------

  describe('SPI chip (issue #185)', () => {
    // SPI + band are server-owned now (#990): the card renders task.spi/spiBand
    // rather than deriving from baseline dates. progress=60 → server SPI 0.60 (behind).
    const taskWithBaseline: Task = {
      ...baseTask,
      progress: 60,
      baselineStart: '2026-01-01',
      baselineFinish: '2026-01-08',
      spi: 0.6,
      spiBand: 'behind',
    };

    it('shows SPI chip in comfortable density when showEvm=spi and baseline is set', () => {
      renderCard({ task: taskWithBaseline, showEvm: 'spi', density: 'comfortable' });
      expect(screen.getByText(/^SPI 0\.\d\d$/)).toBeInTheDocument();
    });

    it('shows SPI chip in detailed density when showEvm=both', () => {
      renderCard({ task: taskWithBaseline, showEvm: 'both', density: 'detailed' });
      expect(screen.getByText(/^SPI 0\.\d\d$/)).toBeInTheDocument();
    });

    it('behind-schedule SPI chip has behind-schedule aria-label', () => {
      // Server reports SPI 0.10 / band 'behind'.
      const behindTask = {
        ...taskWithBaseline,
        progress: 10,
        spi: 0.1,
        spiBand: 'behind' as const,
      };
      renderCard({ task: behindTask, showEvm: 'spi', density: 'comfortable' });
      // Scope to the SPI chip's own label — the worst-offender badge (#1305) also
      // carries a "Behind schedule…" label for this task, so an unscoped
      // /behind schedule/ match would now be ambiguous.
      expect(screen.getByLabelText(/SPI .*behind schedule/i)).toBeInTheDocument();
    });

    it('hides SPI chip in compact density', () => {
      renderCard({ task: taskWithBaseline, showEvm: 'spi', density: 'compact' });
      expect(screen.queryByText(/SPI/)).not.toBeInTheDocument();
    });

    it('hides SPI chip when showEvm=off (default)', () => {
      renderCard({ task: taskWithBaseline, density: 'comfortable' });
      expect(screen.queryByText(/SPI/)).not.toBeInTheDocument();
    });

    it('hides SPI chip when task has no baseline data', () => {
      const noBaseline = { ...baseTask, baselineStart: undefined, baselineFinish: undefined };
      renderCard({ task: noBaseline, showEvm: 'spi', density: 'comfortable' });
      expect(screen.queryByText(/SPI/)).not.toBeInTheDocument();
    });

    it('hides SPI chip when showEvm=cpi only', () => {
      renderCard({ task: taskWithBaseline, showEvm: 'cpi', density: 'comfortable' });
      expect(screen.queryByText(/SPI/)).not.toBeInTheDocument();
    });

    it('shows SPI chip when the server provides a value for a 1-day baseline (#400)', () => {
      // The server floors a same-day baseline at 1 day so SPI is defined (#990); the
      // card just renders whatever spi/spiBand the server returns.
      const oneDay: Task = {
        ...baseTask,
        progress: 50,
        baselineStart: '2026-01-08',
        baselineFinish: '2026-01-08', // same day — 1-day baseline
        spi: 0.5,
        spiBand: 'behind',
      };
      renderCard({ task: oneDay, showEvm: 'spi', density: 'comfortable' });
      expect(screen.getByText(/^SPI 0\.\d\d$/)).toBeInTheDocument();
    });
  });

  describe('CPI chip (issue #185)', () => {
    const taskWithCpi: Task = { ...baseTask, cpi: 0.87 };

    it('shows amber CPI chip when showEvm=cpi and 0.85 ≤ CPI < 0.95', () => {
      renderCard({ task: taskWithCpi, showEvm: 'cpi', density: 'comfortable' });
      expect(screen.getByText(/CPI 0\.87/)).toBeInTheDocument();
      expect(screen.getByLabelText(/CPI 0\.87 — over budget/)).toBeInTheDocument();
    });

    it('shows red CPI chip when CPI < 0.85', () => {
      const task = { ...baseTask, cpi: 0.72 };
      renderCard({ task, showEvm: 'cpi', density: 'comfortable' });
      expect(screen.getByText(/CPI 0\.72/)).toBeInTheDocument();
      expect(screen.getByLabelText(/significantly over budget/)).toBeInTheDocument();
    });

    it('hides CPI chip when showEvm=off', () => {
      renderCard({ task: taskWithCpi, density: 'comfortable' });
      expect(screen.queryByText(/CPI/)).not.toBeInTheDocument();
    });

    it('hides CPI chip when task.cpi is null', () => {
      const task = { ...baseTask, cpi: null };
      renderCard({ task, showEvm: 'cpi', density: 'comfortable' });
      expect(screen.queryByText(/CPI/)).not.toBeInTheDocument();
    });

    it('hides CPI chip in compact density', () => {
      renderCard({ task: taskWithCpi, showEvm: 'cpi', density: 'compact' });
      expect(screen.queryByText(/CPI/)).not.toBeInTheDocument();
    });
  });

  // ---------------------------------------------------------------------------
  // Cost chip — issue #189
  // ---------------------------------------------------------------------------

  describe('cost chip (issue #189)', () => {
    const taskWithCost: Task = {
      ...baseTask,
      budgetAtCompletion: 50_000,
      actualCost: 30_000,
    };

    it('shows cost chip in comfortable density when showCost=true and BAC is set', () => {
      renderCard({ task: taskWithCost, showCost: true, density: 'comfortable' });
      expect(screen.getByText(/\$30K.*\/.*\$50K/)).toBeInTheDocument();
    });

    it('shows cost chip with over-budget aria-label when actualCost > budgetAtCompletion', () => {
      const task = { ...taskWithCost, actualCost: 60_000 };
      renderCard({ task, showCost: true, density: 'comfortable' });
      // aria-label: "Cost: $60K of $50K budget"
      expect(screen.getByLabelText(/Cost:.*\$60K.*\$50K/i)).toBeInTheDocument();
    });

    it('shows — for actual cost when actualCost is null', () => {
      const task = { ...taskWithCost, actualCost: undefined };
      renderCard({ task, showCost: true, density: 'comfortable' });
      expect(screen.getByText(/—.*\/.*\$50K/)).toBeInTheDocument();
    });

    it('hides cost chip when showCost=false (default)', () => {
      renderCard({ task: taskWithCost, density: 'comfortable' });
      expect(screen.queryByText(/\$50K/)).not.toBeInTheDocument();
    });

    it('hides cost chip when budgetAtCompletion is null', () => {
      const task = { ...baseTask, budgetAtCompletion: undefined };
      renderCard({ task, showCost: true, density: 'comfortable' });
      expect(screen.queryByText(/\$50K/)).not.toBeInTheDocument();
    });

    it('hides cost chip in compact density', () => {
      renderCard({ task: taskWithCost, showCost: true, density: 'compact' });
      expect(screen.queryByText(/\$50K/)).not.toBeInTheDocument();
    });
  });

  // -------------------------------------------------------------------------
  // Issue #332 — uncommitted (backlog) cards must not display scheduled-state
  // signals. CPM marks every dated task as critical and computes totalFloat;
  // without a plannedStart/sprint gate, backlog ideas falsely render with CP
  // pills, 0d-float chips, and red borders.
  // -------------------------------------------------------------------------

  describe('uncommitted-task suppression (issue #332)', () => {
    // These fixtures put isCritical/totalFloat on BACKLOG cards. After #3578 the API
    // never sends that, so the "renders once committed" cases below are reachable
    // only from optimistic, pre-refetch local state. Kept deliberately.
    it('hides the CP pill on a backlog card with no plannedStart', () => {
      const task: Task = {
        ...baseTask,
        status: 'BACKLOG',
        isCritical: true,
        plannedStart: null,
      };
      renderCard({ task });
      // No scheduled-state signal at all: neither the legacy CP chip nor the
      // worst-offender Critical path badge (#1305) should appear.
      expect(screen.queryByText('CP')).not.toBeInTheDocument();
      expect(screen.queryByText('Critical path')).not.toBeInTheDocument();
    });

    it('renders the Critical path badge on a backlog card once plannedStart is set', () => {
      // A PM committing a backlog idea (without yet promoting it) should
      // unlock the scheduled-state styling — plannedStart is enough on its
      // own, whatever the status.
      const task: Task = {
        ...baseTask,
        status: 'BACKLOG',
        isCritical: true,
        plannedStart: '2026-01-01',
      };
      renderCard({ task });
      expect(screen.getByText('Critical path')).toBeInTheDocument();
    });

    it('hides the CP pill on a sprint-targeted backlog card (#2985)', () => {
      // A BACKLOG row is outside CPM even when it targets a sprint (ADR-1152),
      // so sprint membership alone does not unlock the signal.
      const task: Task = {
        ...baseTask,
        status: 'BACKLOG',
        isCritical: true,
        plannedStart: null,
        sprintId: 'sprint-uuid',
      };
      renderCard({ task });
      expect(screen.queryByText('CP')).not.toBeInTheDocument();
      expect(screen.queryByText('Critical path')).not.toBeInTheDocument();
    });

    it('renders the Critical path badge on a non-backlog card committed via sprint membership', () => {
      const task: Task = {
        ...baseTask,
        status: 'NOT_STARTED',
        isCritical: true,
        plannedStart: null,
        sprintId: 'sprint-uuid',
      };
      renderCard({ task });
      expect(screen.getByText('Critical path')).toBeInTheDocument();
    });

    it('hides the float chip on an uncommitted task even when CPM has computed totalFloat', () => {
      const task: Task = {
        ...baseTask,
        status: 'BACKLOG',
        plannedStart: null,
        totalFloat: 0,
        isCritical: true,
      };
      renderCard({ task, density: 'comfortable' });
      expect(screen.queryByText(/d float/)).not.toBeInTheDocument();
    });

    it('renders the float chip on an uncommitted task once plannedStart is set', () => {
      const task: Task = {
        ...baseTask,
        status: 'BACKLOG',
        plannedStart: '2026-01-01',
        totalFloat: 5,
      };
      renderCard({ task, density: 'comfortable' });
      expect(screen.getByText('5d float')).toBeInTheDocument();
    });
  });

  describe('onCardClick (issue #304)', () => {
    it('fires onCardClick on root click with the task and the card root as anchor', () => {
      const onCardClick = vi.fn();
      const { container } = renderCard({ onCardClick });
      const card = container.querySelector<HTMLElement>('[data-board-card]')!;
      fireEvent.click(card);
      expect(onCardClick).toHaveBeenCalledTimes(1);
      expect(onCardClick).toHaveBeenCalledWith(baseTask, card);
    });

    // The card's keyboard route is its title button (#2618): activating it fires
    // a click that bubbles to the root's handler, with the ROOT still the anchor
    // the popover positions against. Before #2618 the root faked this with a
    // hand-rolled Enter/Space keydown handler, which is what made it
    // `role="button"` around real controls in the first place.
    it('fires onCardClick when the title button is activated, anchored on the card root', () => {
      const onCardClick = vi.fn();
      const { container } = renderCard({ onCardClick });
      const card = container.querySelector<HTMLElement>('[data-board-card]')!;
      fireEvent.click(container.querySelector<HTMLElement>('[data-card-title]')!);
      expect(onCardClick).toHaveBeenCalledTimes(1);
      expect(onCardClick).toHaveBeenCalledWith(baseTask, card);
    });

    it('fires onCardClick on the comfortable density variant as well', () => {
      const onCardClick = vi.fn();
      const { container } = renderCard({ onCardClick, density: 'comfortable' });
      fireEvent.click(container.querySelector<HTMLElement>('[data-board-card]')!);
      expect(onCardClick).toHaveBeenCalledTimes(1);
    });
  });

  describe('keyboard focus & drag a11y (#2194)', () => {
    it('does not announce the dead dnd-kit keyboard-pickup instruction', () => {
      const { container } = renderCard({});
      const card = container.querySelector<HTMLElement>('[data-board-card]')!;
      const title = container.querySelector<HTMLElement>('[data-card-title]')!;
      // Pointer/touch drag is real, so the card stays "draggable" — announced on
      // the title button, because a roleless root is `generic` and may not carry
      // `aria-roledescription` (#2618).
      expect(title).toHaveAttribute('aria-roledescription', 'draggable');
      expect(card).not.toHaveAttribute('aria-roledescription');
      // …but the "press space or enter to pick up" describedby is stripped: that
      // keyboard path is dead (Enter/Space open the card detail instead).
      expect(card).not.toHaveAttribute('aria-describedby');
      expect(title).not.toHaveAttribute('aria-describedby');
      // And the root is no longer a widget: that is the whole fix — its
      // focusable descendants were `nested-interactive` under `role="button"`.
      expect(card).not.toHaveAttribute('role');
      expect(card).not.toHaveAttribute('tabindex');
    });

    // #2211: the KeyboardSensor's activator used to sit on the card root, so it
    // cancelled Enter/Space on every button inside the card (··· → Move to…).
    it.each(['Enter', ' '])('leaves a "%s" press on an in-card button alone', (key) => {
      renderCard({ onMenuMove: vi.fn() });
      const code = key === ' ' ? 'Space' : key;
      const notCancelled = fireEvent.keyDown(
        screen.getByLabelText(`Actions for ${baseTask.name}`),
        { key, code },
      );
      expect(notCancelled).toBe(true);
    });

    it('pulls real DOM focus onto the card title when keyboard-focused', () => {
      const { container } = renderCard({ isKeyboardFocused: true });
      expect(container.querySelector('[data-card-title]')).toHaveFocus();
    });

    it('does not steal focus when not keyboard-focused', () => {
      const { container } = renderCard({ isKeyboardFocused: false });
      expect(container.querySelector('[data-card-title]')).not.toHaveFocus();
    });
  });

  describe('sprint scope-injection pending state (ADR-0102)', () => {
    const pendingTask: Task = {
      ...baseTask,
      sprintPending: true,
      isCritical: true,
      sprintScopeChanges: [
        {
          id: 'sc-1',
          subtaskName: 'Backend Implementation',
          itemName: 'Backend Implementation',
          addedByName: 'PM',
          addedAt: '2026-01-10',
          goalImpact: false,
          status: 'pending',
        },
      ],
    };

    const scopeActions = {
      canManage: true,
      offline: false,
      onAccept: vi.fn(),
      onReject: vi.fn(),
    };

    beforeEach(() => {
      scopeActions.onAccept.mockClear();
      scopeActions.onReject.mockClear();
    });

    it('renders the pending chip and suppresses the CP badge while pending', () => {
      renderCard({ task: pendingTask, scopeActions });
      // #1472: the board chip is now a tap-to-explain disclosure trigger — its
      // accessible name gained the "What does this mean?" affordance hint.
      expect(
        screen.getByRole('button', { name: /Pending acceptance\. What does this mean\?/ }),
      ).toBeInTheDocument();
      // CP is suppressed for pending injections (not yet committed).
      expect(screen.queryByText('CP')).not.toBeInTheDocument();
    });

    it('single-tap ✓ accept fires onAccept (additive, no confirm)', () => {
      renderCard({ task: pendingTask, scopeActions });
      fireEvent.click(
        screen.getByRole('button', { name: /Accept Backend Implementation into the sprint/ }),
      );
      expect(scopeActions.onAccept).toHaveBeenCalledTimes(1);
    });

    it('default density: the title row and menu pad make room only when the ✓ renders (#4966)', () => {
      const rowClasses = () =>
        screen.getByRole('button', { name: /^Backend Implementation, / }).parentElement?.className;
      const menuClasses = () =>
        screen.getByRole('button', { name: 'Actions for Backend Implementation' }).className;
      const { unmount } = renderCard({ task: pendingTask, scopeActions });
      expect(rowClasses()).toContain('pr-[60px]');
      expect(menuClasses()).toContain('before:!left-0');
      unmount();
      renderCard({ task: pendingTask, scopeActions: { ...scopeActions, offline: true } });
      expect(rowClasses()).toContain('pr-6');
      expect(menuClasses()).not.toContain('before:!left-0');
    });

    it('default density: hides the rank label while the ✓ renders (#4966)', () => {
      const ranked = { ...pendingTask, priorityRank: 7 };
      const { unmount } = renderCard({ task: ranked, scopeActions });
      expect(screen.queryByText('#7')).not.toBeInTheDocument();
      unmount();
      renderCard({ task: ranked, scopeActions: { ...scopeActions, offline: true } });
      expect(screen.getByText('#7')).toBeInTheDocument();
    });

    it('default density: the lane crumb ends before the ✓ only when it renders (#4966)', () => {
      const renderWithCrumb = (offline: boolean) =>
        render(
          <DndContext>
            <LaneCrumbProvider value={new Map([['t1', 'Phase A']])}>
              <BoardCard
                task={pendingTask}
                onMenuMove={() => {}}
                columns={COLUMNS}
                scopeActions={{ ...scopeActions, offline }}
              />
            </LaneCrumbProvider>
          </DndContext>,
        );
      const { unmount } = renderWithCrumb(false);
      expect(screen.getByTitle('In Phase A').className).toContain('pr-[60px]');
      unmount();
      renderWithCrumb(true);
      expect(screen.getByTitle('In Phase A').className).not.toContain('pr-[60px]');
    });

    it('compact: the chip row reserves the accept slot only when the ✓ renders (#4966)', () => {
      const rowClasses = () =>
        screen.getByRole('button', { name: /^Backend Implementation, / }).parentElement?.className;
      const { unmount } = renderCard({ task: pendingTask, scopeActions, density: 'compact' });
      expect(rowClasses()).toContain('pr-[68px]');
      unmount();
      renderCard({
        task: pendingTask,
        scopeActions: { ...scopeActions, offline: true },
        density: 'compact',
      });
      expect(rowClasses()).not.toContain('pr-[68px]');
    });

    it('hides the accept ✓ and reject menu item when the user cannot manage scope', () => {
      renderCard({ task: pendingTask, scopeActions: { ...scopeActions, canManage: false } });
      expect(
        screen.queryByRole('button', { name: /Accept Backend Implementation into the sprint/ }),
      ).not.toBeInTheDocument();
      // Open the overflow menu — no "Reject from sprint" item for a non-manager.
      fireEvent.click(screen.getByRole('button', { name: /Actions for/ }));
      expect(
        screen.queryByRole('menuitem', { name: /Reject from sprint/ }),
      ).not.toBeInTheDocument();
    });

    it('offline hides the accept ✓ and reject item (never queue a stale decision)', () => {
      renderCard({ task: pendingTask, scopeActions: { ...scopeActions, offline: true } });
      expect(
        screen.queryByRole('button', { name: /Accept Backend Implementation into the sprint/ }),
      ).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: /Actions for/ }));
      expect(
        screen.queryByRole('menuitem', { name: /Reject from sprint/ }),
      ).not.toBeInTheDocument();
    });

    it('reject is in the overflow menu and fires onReject', () => {
      renderCard({ task: pendingTask, scopeActions });
      fireEvent.click(screen.getByRole('button', { name: /Actions for/ }));
      fireEvent.click(screen.getByRole('menuitem', { name: /Reject from sprint/ }));
      expect(scopeActions.onReject).toHaveBeenCalledTimes(1);
    });
  });

  describe('hover-lift (rule 181)', () => {
    it('lifts via a motion-safe transform and never uses a drop shadow (rule 1)', () => {
      const { container } = renderCard({});
      const root = container.firstElementChild as HTMLElement;
      expect(root.className).toContain('motion-safe:hover:-translate-y-px');
      expect(root.className).toContain('ease-brand');
      // the dim/opacity states and the lift share one multi-prop transition
      expect(root.className).toContain('transition-[opacity,transform]');
      // no shadow — the card's own border carries the edge (rule 1)
      expect(root.className).not.toMatch(/(^|\s)shadow-/);
    });
  });

  // -------------------------------------------------------------------------
  // Worst-offender badge + health-chip peek (#1305, ADR-0191 §4)
  // -------------------------------------------------------------------------
  describe('worst-offender badge (#1305)', () => {
    it('shows a blocked badge with a non-lossy dependency count', () => {
      renderCard({ task: { ...baseTask, isBlocked: true, predecessorCount: 2 } });
      expect(screen.getByText('Blocked · 2 deps')).toBeInTheDocument();
    });

    it('surfaces the highest-severity signal: blocked outranks critical path', () => {
      renderCard({ task: { ...baseTask, isBlocked: true, predecessorCount: 1, isCritical: true } });
      expect(screen.getByText('Blocked · 1 dep')).toBeInTheDocument();
      expect(screen.queryByText('Critical path')).not.toBeInTheDocument();
    });

    it('on-track card shows no badge (calm card)', () => {
      renderCard({ task: baseTask });
      expect(
        screen.queryByRole('button', { name: /show health details/i }),
      ).not.toBeInTheDocument();
    });

    it('hand-rolled bordered chips pad by -13px (44px hit area)', () => {
      renderCard({
        task: { ...baseTask, isCritical: true, linkedRisksCount: 3, linkedRisksMaxSeverity: 18 },
      });
      for (const el of [
        screen.getByRole('button', { name: /show health details/i }),
        screen.getByLabelText(/3 linked risks/),
      ]) {
        expect(el.className).toContain('before:inset-[-13px]');
        expect(el.className).not.toContain('before:inset-[-12px]');
      }
    });

    it('the badge toggles the health-chip peek and reflects aria-expanded', () => {
      renderCard({ task: { ...baseTask, isCritical: true } });
      const badge = screen.getByRole('button', { name: /show health details/i });
      expect(badge).toHaveAttribute('aria-expanded', 'false');
      const peek = document.getElementById(badge.getAttribute('aria-controls')!)!;
      expect(peek.className).toContain('hidden');

      fireEvent.click(badge);
      expect(badge).toHaveAttribute('aria-expanded', 'true');
      expect(peek.className).toContain('block');
      expect(peek.className).not.toContain('hidden');
    });

    it('Escape collapses an opened peek and returns focus to the badge', () => {
      renderCard({ task: { ...baseTask, isCritical: true } });
      const badge = screen.getByRole('button', { name: /show health details/i });
      fireEvent.click(badge);
      expect(badge).toHaveAttribute('aria-expanded', 'true');

      fireEvent.keyDown(document, { key: 'Escape' });
      expect(badge).toHaveAttribute('aria-expanded', 'false');
      expect(badge).toHaveFocus();
    });

    it('detailed density renders no badge and keeps the CP chip inline', () => {
      renderCard({ task: { ...baseTask, isCritical: true }, density: 'detailed' });
      expect(
        screen.queryByRole('button', { name: /show health details/i }),
      ).not.toBeInTheDocument();
      expect(screen.getByText('CP')).toBeInTheDocument();
    });
  });

  // ---------------------------------------------------------------------------
  // React.memo — the whole point of issue 1520: an unrelated board re-render
  // (drag-over, another card's focus, a search keystroke) must not re-render a
  // card whose own props are unchanged.
  // ---------------------------------------------------------------------------
  describe('memoization (issue 1520)', () => {
    const renderSpy = vi.mocked(useIterationLabel);

    // Stable references live outside the harness so every parent render passes
    // BoardCard the *same* task, callback, and columns — the condition under
    // which React.memo is allowed to bail out.
    const stableProps: ComponentProps<typeof BoardCard> = {
      task: baseTask,
      onMenuMove: () => {},
      columns: COLUMNS,
    };

    it('skips re-render when unrelated parent state changes but its props are stable', () => {
      function Harness() {
        const [n, setN] = useState(0);
        return (
          <DndContext>
            <button type="button" onClick={() => setN((v) => v + 1)}>
              bump {n}
            </button>
            <BoardCard {...stableProps} />
          </DndContext>
        );
      }
      render(<Harness />);
      // Clear the mount call(s); count only renders triggered by the bump below.
      renderSpy.mockClear();
      fireEvent.click(screen.getByRole('button', { name: /bump/ }));
      expect(screen.getByRole('button', { name: 'bump 1' })).toBeInTheDocument();
      // The memoized card bailed out — its render body (and thus the hook) never ran.
      expect(renderSpy).not.toHaveBeenCalled();
    });

    it('does re-render when a primitive prop it reads actually changes', () => {
      function Harness() {
        const [dimmed, setDimmed] = useState(false);
        return (
          <DndContext>
            <button type="button" onClick={() => setDimmed(true)}>
              dim
            </button>
            <BoardCard {...stableProps} isDimmed={dimmed} />
          </DndContext>
        );
      }
      render(<Harness />);
      renderSpy.mockClear();
      fireEvent.click(screen.getByRole('button', { name: 'dim' }));
      // isDimmed flipped false → true, so the card must re-render (guards against
      // an over-eager comparator swallowing a real change).
      expect(renderSpy).toHaveBeenCalled();
    });
  });
});

describe('BoardCard v2 identity meta (issue 1230)', () => {
  // #2430 — the card used to render the raw zero-padded hex `shortId`
  // ("00000008", "0000000A"), an internal identifier leaking into the UI. It now
  // renders the server-formatted reference, preferring the project-qualified form
  // that honors the code Settings → General promises prefixes task IDs.
  it('renders the project-qualified task reference on the card face', () => {
    renderCard({
      task: {
        ...baseTask,
        shortId: '00000008',
        shortIdDisplay: 'T-8',
        qualifiedId: 'ENG-2026-T-8',
      },
    });
    expect(screen.getByText('ENG-2026-T-8')).toBeInTheDocument();
    expect(screen.getByLabelText('Task reference ENG-2026-T-8')).toBeInTheDocument();
  });

  it('falls back to the compact reference when the project has no code', () => {
    renderCard({ task: { ...baseTask, shortId: '0000000A', shortIdDisplay: 'T-10' } });
    expect(screen.getByText('T-10')).toBeInTheDocument();
  });

  it('never renders the raw zero-padded hex short id', () => {
    renderCard({
      task: {
        ...baseTask,
        shortId: '0000000A',
        shortIdDisplay: 'T-10',
        qualifiedId: 'ENG-2026-T-10',
      },
    });
    expect(screen.queryByText('0000000A')).not.toBeInTheDocument();
  });

  it('omits the reference entirely when the server sent no display form', () => {
    // A pre-#2430 payload carries only the raw hex — better to show nothing than
    // to show an internal identifier.
    renderCard({ task: { ...baseTask, shortId: '0000000A' } });
    expect(screen.queryByText('0000000A')).not.toBeInTheDocument();
    expect(screen.queryByText(/^T-/)).not.toBeInTheDocument();
  });

  it('renders a story-points pill with an accessible label', () => {
    renderCard({ task: { ...baseTask, storyPoints: 8 } });
    expect(screen.getByText('8 pts')).toBeInTheDocument();
    expect(screen.getByLabelText('8 story points')).toBeInTheDocument();
  });

  it('singularizes the points pill label at one point', () => {
    renderCard({ task: { ...baseTask, storyPoints: 1 } });
    expect(screen.getByLabelText('1 story point')).toBeInTheDocument();
  });

  it('renders a stream color tag keyed to the epic when present', () => {
    const { container } = renderCard({
      task: { ...baseTask, parentEpic: 'epic-1', shortIdDisplay: 'T-42' },
    });
    // The stream dot is a decorative colored node with a "Stream" title.
    const dot = container.querySelector('span[title="Stream"]');
    expect(dot).not.toBeNull();
    expect((dot as HTMLElement).style.backgroundColor).not.toBe('');
  });

  it('names the parent epic in a chip when the board supplies the name (#1951)', () => {
    render(
      <EpicNameProvider value={new Map([['epic-1', 'Checkout revamp']])}>
        <DndContext>
          <BoardCard
            task={{ ...baseTask, parentEpic: 'epic-1' }}
            columns={COLUMNS}
            onMenuMove={() => {}}
          />
        </DndContext>
      </EpicNameProvider>,
    );
    const chip = screen.getByTestId('card-epic-chip');
    expect(chip).toHaveTextContent('Epic:Checkout revamp');
    expect(chip).toHaveAttribute('title', 'Epic: Checkout revamp');
    expect(document.querySelector('span[title="Stream"]')).toBeNull();
  });

  it('omits the identity meta row when the card has none of the data', () => {
    const { container } = renderCard({ task: baseTask });
    expect(container.querySelector('span[title="Stream"]')).toBeNull();
    expect(screen.queryByText(/pts$/)).not.toBeInTheDocument();
  });
});

// Coarse-pointer tap-to-peek promotion on the compact bar (#1947, web-rule 256).
// The mobile board forces compact density (rule 193); on touch the hover-only
// health badge and the truncated title strand meaning the user cannot recover,
// so each promotes to a CardPeekButton. Fine pointer must stay byte-identical.
describe('BoardCard compact bar touch affordances (#1947)', () => {
  // Stub matchMedia so `(pointer: coarse)` reports touch while `min-width`
  // queries keep reporting the reference `lg` layout the other specs assume.
  function stubPointer(coarse: boolean) {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: /^\(min-width:/.test(query) || (coarse && /pointer:\s*coarse/.test(query)),
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }));
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-15T12:00:00Z'));
    overflowState.value = false;
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    overflowState.value = false;
  });

  it('(a) coarse + overflowing title → title-peek button opens/closes the full name', () => {
    stubPointer(true);
    overflowState.value = true;
    renderCard({ task: baseTask, density: 'compact' });

    const trigger = screen.getByRole('button', {
      name: /show full title: backend implementation/i,
    });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('note')).not.toBeInTheDocument();

    fireEvent.click(trigger);
    const note = screen.getByRole('note');
    expect(note).toHaveTextContent('Backend Implementation');
    expect(trigger).toHaveAttribute('aria-expanded', 'true');

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('note')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('(b) coarse + title that fits → no title-peek button (rule 122)', () => {
    stubPointer(true);
    overflowState.value = false; // scrollWidth === clientWidth (title fits)
    renderCard({ task: baseTask, density: 'compact' });
    expect(screen.queryByRole('button', { name: /show full title/i })).not.toBeInTheDocument();
  });

  it('(c) coarse + signal → health badge is a tap-to-peek button showing srText', () => {
    stubPointer(true);
    renderCard({ task: { ...baseTask, isCritical: true }, density: 'compact' });

    const trigger = screen.getByRole('button', { name: /what does this mean/i });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(trigger);
    expect(screen.getByRole('note')).toHaveTextContent('On the critical path');
    expect(trigger).toHaveAttribute('aria-expanded', 'true');

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('note')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('(c2) coarse trigger hit pads reach 44px: short signal chip and the title glyph', () => {
    stubPointer(true);
    overflowState.value = true;
    renderCard({ task: { ...baseTask, isCritical: true }, density: 'compact' });
    // 12px icon + 2px padding box: icon-only chip uses the short (-16px vertical) pad.
    const chip = screen.getByRole('button', { name: /what does this mean/i });
    expect(chip.className).toContain('before:inset-y-[-16px]');
    // 14px unbordered glyph + p-1 (22px box) + -12px = 46px.
    const glyph = screen.getByRole('button', { name: /show full title/i });
    expect(glyph.className).toMatch(/(^|\s)p-1(\s|$)/);
    expect(glyph.className).toContain('before:inset-[-12px]');
  });

  it('(d) fine pointer → no peek buttons; health badge stays a display-only span', () => {
    // No stub → default matchMedia reports a fine pointer (coarse=false).
    overflowState.value = true; // even if it would overflow, fine pointer adds nothing
    renderCard({ task: { ...baseTask, isCritical: true }, density: 'compact' });

    expect(screen.queryByRole('button', { name: /what does this mean/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /show full title/i })).not.toBeInTheDocument();

    // The badge is a plain span carrying its meaning in title + aria-label.
    const badge = screen.getByLabelText('On the critical path');
    expect(badge.tagName).toBe('SPAN');
    expect(badge).toHaveAttribute('title', 'On the critical path');
  });

  it('(e) coarse + closed → no popover in the document until opened', () => {
    stubPointer(true);
    renderCard({ task: { ...baseTask, isCritical: true }, density: 'compact' });
    expect(screen.queryByRole('note')).not.toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// Additional branch coverage — direct-prop render for props renderCard doesn't
// forward (readOnly, isFilteredOut, onChainHover, isPendingSync via mock), plus
// currency/severity/EVM-band branches the earlier suite left uncovered.
// ---------------------------------------------------------------------------
function renderCardFull(props: Partial<ComponentProps<typeof BoardCard>>) {
  return render(
    <DndContext>
      <BoardCard
        task={props.task ?? baseTask}
        onMenuMove={props.onMenuMove ?? (() => {})}
        columns={props.columns ?? COLUMNS}
        density={props.density}
        onCardClick={props.onCardClick}
        onChainHover={props.onChainHover}
        scopeActions={props.scopeActions}
        showEvm={props.showEvm}
        showCost={props.showCost}
        isFilteredOut={props.isFilteredOut}
        readOnly={props.readOnly}
      />
    </DndContext>,
  );
}

// The card root is a roleless container since #2618, so a role query cannot
// reach it — and a filtered-out card is `aria-hidden`, which puts it outside the
// accessibility tree entirely. `data-board-card` is the stable handle in both
// states; `data-card-title` is its single tab stop.
function cardRoot(): HTMLElement {
  return document.querySelector<HTMLElement>('[data-board-card]')!;
}

function cardTitle(): HTMLElement {
  return document.querySelector<HTMLElement>('[data-card-title]')!;
}

describe('BoardCard additional branch coverage', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-15T12:00:00Z'));
    overflowState.value = false;
    pendingSyncState.value = false;
  });
  afterEach(() => {
    vi.useRealTimers();
    pendingSyncState.value = false;
  });

  // fmtCurrency millions + sub-thousand branches (issue #189)
  it('formats a budget in the millions with an "M" suffix', () => {
    renderCard({
      task: { ...baseTask, budgetAtCompletion: 2_000_000, actualCost: 1_500_000 },
      showCost: true,
      density: 'comfortable',
    });
    expect(screen.getByText(/\$1\.5M.*\/.*\$2\.0M/)).toBeInTheDocument();
  });

  it('formats a sub-thousand budget as whole dollars (no K/M suffix)', () => {
    renderCard({
      task: { ...baseTask, budgetAtCompletion: 500, actualCost: 250 },
      showCost: true,
      density: 'comfortable',
    });
    expect(screen.getByText(/\$250.*\/.*\$500/)).toBeInTheDocument();
  });

  // riskChipToneClass amber / green bands (ADR-0035)
  it('renders an amber-band risk chip for a mid severity (6–14)', () => {
    renderCard({ task: { ...baseTask, linkedRisksCount: 2, linkedRisksMaxSeverity: 10 } });
    expect(
      screen.getByLabelText(/2 linked risks, severity amber\. Click to view\./),
    ).toBeInTheDocument();
  });

  it('renders a green-band risk chip for a low severity (1–5) and singularizes one risk', () => {
    renderCard({ task: { ...baseTask, linkedRisksCount: 1, linkedRisksMaxSeverity: 3 } });
    // singular "risk" (not "risks") + green band
    expect(
      screen.getByLabelText(/1 linked risk, severity green\. Click to view\./),
    ).toBeInTheDocument();
  });

  // non-blocked singular dependency aria-label (L488)
  it('labels a single non-blocked predecessor with the singular "dependency"', () => {
    renderCard({ task: { ...baseTask, predecessorCount: 1, isBlocked: false } });
    expect(screen.getByLabelText(/^1 dependency\. Press D to view\.$/)).toBeInTheDocument();
  });

  // onChainHover enter/leave/focus/blur (L246, L247)
  it('drives board dep-highlight hover via onChainHover on the chain chip', () => {
    const onChainHover = vi.fn();
    renderCardFull({ task: { ...baseTask, predecessorCount: 2 }, onChainHover });
    const chip = screen.getByLabelText(/2 dependencies\. Press D to view\./);

    fireEvent.pointerEnter(chip);
    expect(onChainHover).toHaveBeenLastCalledWith(baseTask.id);
    fireEvent.pointerLeave(chip);
    expect(onChainHover).toHaveBeenLastCalledWith(null);

    // focus / blur mirror pointer enter / leave for keyboard users.
    fireEvent.focus(chip);
    expect(onChainHover).toHaveBeenLastCalledWith(baseTask.id);
    fireEvent.blur(chip);
    expect(onChainHover).toHaveBeenLastCalledWith(null);
    expect(onChainHover).toHaveBeenCalledTimes(4);
  });

  // onMenuKeyDown ArrowUp wrap + non-navigation key early return (L290, L301)
  it('ArrowUp from the first menuitem wraps focus to the last', () => {
    renderCard({});
    fireEvent.click(screen.getByLabelText(`Actions for ${baseTask.name}`));
    const moveTo = screen.getByRole('menuitem', { name: 'Move to…' });
    expect(document.activeElement).toBe(moveTo);
    // current index 0 → ArrowUp wraps to the last item.
    fireEvent.keyDown(moveTo, { key: 'ArrowUp' });
    const items = screen.getAllByRole('menuitem');
    expect(document.activeElement).toBe(items[items.length - 1]);
  });

  it('ignores a non-navigation key inside the menu without moving focus', () => {
    renderCard({});
    fireEvent.click(screen.getByLabelText(`Actions for ${baseTask.name}`));
    const moveTo = screen.getByRole('menuitem', { name: 'Move to…' });
    expect(document.activeElement).toBe(moveTo);
    fireEvent.keyDown(moveTo, { key: 'a' });
    // focus unchanged; menu still open.
    expect(document.activeElement).toBe(moveTo);
    expect(screen.getByRole('menuitem', { name: 'Move to…' })).toBeInTheDocument();
  });

  // readOnly closed-sprint card drops the grab cursor (L646)
  it('read-only card uses the default cursor and stays draggable-disabled', () => {
    renderCardFull({ readOnly: true });
    const card = cardRoot();
    expect(card.className).toContain('cursor-default');
    expect(card.className).not.toContain('cursor-grab');
    // A read-only card must stay operable: click-to-open detail is the use case,
    // so it is never marked aria-disabled (dnd-kit would otherwise set it) and it
    // keeps its focusable title button (#2146). The button reports no
    // `aria-roledescription` here — the card genuinely is not draggable, and
    // promising a gesture that does nothing is worse than saying nothing (#2618).
    expect(card).not.toHaveAttribute('aria-disabled', 'true');
    expect(cardTitle()).not.toBeDisabled();
    expect(cardTitle()).not.toHaveAttribute('aria-roledescription');
  });

  it('a non-read-only card keeps the grab cursor', () => {
    renderCardFull({ readOnly: false });
    const card = cardRoot();
    expect(card.className).toContain('cursor-grab');
    expect(card.className).not.toContain('cursor-default');
  });

  // isFilteredOut hard-dim + removal from tab order / a11y tree (#2204). `inert`
  // (React 19 boolean prop) is the fix: it removes the card AND its inner buttons
  // (title, ··· menu, signal chips) from the tab order — the old aria-hidden left
  // those focusable (aria-hidden ≠ non-focusable). aria-hidden is retained
  // alongside it. Since #2618 `inert` is the WHOLE tab-order mechanism: the root
  // no longer carries a `tabindex` of its own to set to -1.
  it('comfortable: a filtered-out card is hard-dimmed, inert, and aria-hidden', () => {
    renderCardFull({ isFilteredOut: true, density: 'comfortable' });
    const card = cardRoot();
    expect(card.className).toContain('opacity-30');
    expect(card.className).toContain('pointer-events-none');
    expect(card).toHaveAttribute('inert');
    expect(card).toHaveAttribute('aria-hidden', 'true');
    // The card's own tab stop is inside that inert subtree, which is what takes
    // it — and every control on the card — out of the tab order.
    expect(card.contains(cardTitle())).toBe(true);
  });

  it('compact: a filtered-out card is also inert and aria-hidden', () => {
    renderCardFull({ isFilteredOut: true, density: 'compact' });
    const card = cardRoot();
    expect(card).toHaveAttribute('inert');
    expect(card).toHaveAttribute('aria-hidden', 'true');
    expect(card.contains(cardTitle())).toBe(true);
  });

  // Column/status context in the card's accessible name (#2204) — a screen-reader
  // user tabbing card-to-card can tell which column each card sits in. baseTask is
  // IN_PROGRESS; COLUMNS labels that column "IN PROGRESS". The name moved from the
  // root onto the title button in #2618; the string itself did not change.
  it('comfortable: the card name carries its column label', () => {
    renderCardFull({ density: 'comfortable' });
    expect(cardTitle().getAttribute('aria-label')).toMatch(/, in IN PROGRESS$/);
    expect(cardRoot()).not.toHaveAttribute('aria-label');
  });

  it('compact: the card name carries its column label', () => {
    renderCardFull({ density: 'compact' });
    expect(cardTitle().getAttribute('aria-label')).toMatch(/, in IN PROGRESS$/);
    expect(cardRoot()).not.toHaveAttribute('aria-label');
  });

  // compact click open (L711)
  it('compact: a root click fires onCardClick with the task and card anchor', () => {
    const onCardClick = vi.fn();
    renderCard({ onCardClick, density: 'compact' });
    const card = cardRoot();
    fireEvent.click(card);
    expect(onCardClick).toHaveBeenCalledTimes(1);
    expect(onCardClick).toHaveBeenCalledWith(baseTask, card);
  });

  // compact keyboard open (L713)
  it('compact: activating the title button fires onCardClick with the card anchor', () => {
    const onCardClick = vi.fn();
    renderCard({ onCardClick, density: 'compact' });
    fireEvent.click(cardTitle());
    expect(onCardClick).toHaveBeenCalledTimes(1);
    expect(onCardClick).toHaveBeenCalledWith(baseTask, cardRoot());
  });

  // Compact density stops Enter/Space at the card so the window-level board
  // keyboard registry does not ALSO claim them (#2194). That guard moved onto
  // the title button with the tab stop (#2618) — and it must not preventDefault,
  // or it would suppress the native activation the open now depends on.
  it('compact: Enter/Space on the title do not reach the window keyboard registry', () => {
    renderCard({ density: 'compact' });
    const seen: string[] = [];
    const onWindowKey = (e: KeyboardEvent) => seen.push(e.key);
    window.addEventListener('keydown', onWindowKey);
    try {
      fireEvent.keyDown(cardTitle(), { key: 'Enter' });
      fireEvent.keyDown(cardTitle(), { key: ' ' });
      expect(seen).toEqual([]);
      // A non-activating key still reaches the board's shortcut registry.
      fireEvent.keyDown(cardTitle(), { key: 'x' });
      expect(seen).toEqual(['x']);
    } finally {
      window.removeEventListener('keydown', onWindowKey);
    }
  });

  it('comfortable: Enter is left to propagate to the window keyboard registry', () => {
    renderCard({ density: 'comfortable' });
    const seen: string[] = [];
    const onWindowKey = (e: KeyboardEvent) => seen.push(e.key);
    window.addEventListener('keydown', onWindowKey);
    try {
      fireEvent.keyDown(cardTitle(), { key: 'Enter' });
      expect(seen).toEqual(['Enter']);
    } finally {
      window.removeEventListener('keydown', onWindowKey);
    }
  });

  // compact idea title styling (L736)
  it('compact: an idea card renders its title in disabled italic', () => {
    renderCard({ task: { ...baseTask, readiness: 'idea' }, density: 'compact' });
    const title = screen.getByText('Backend Implementation');
    expect(title.className).toContain('italic');
    expect(title.className).toContain('text-neutral-text-disabled');
  });

  // compact labels dot row (L810, L811)
  it('compact: renders label dots when the task carries labels', () => {
    const task: Task = {
      ...baseTask,
      labels: [{ id: 'l1', name: 'frontend', color: '#3366ff' }],
    };
    renderCard({ task, density: 'compact' });
    expect(screen.getByLabelText('Label: frontend')).toBeInTheDocument();
  });

  // tech-debt badge (L887)
  it('surfaces a tech-debt badge on the card face for a tech_debt task', () => {
    renderCard({ task: { ...baseTask, taskType: 'tech_debt' }, density: 'comfortable' });
    expect(screen.getByText(/tech debt/i)).toBeInTheDocument();
  });

  it('omits the tech-debt badge for a non-tech_debt task', () => {
    renderCard({ task: { ...baseTask, taskType: 'story' }, density: 'comfortable' });
    expect(screen.queryByText(/tech debt/i)).not.toBeInTheDocument();
  });

  // notes freshness stamp (L1087)
  it('shows a notes-freshness stamp when the task has a latest note (comfortable)', () => {
    renderCard({
      task: { ...baseTask, latestNoteAt: '2026-01-14T12:00:00Z' },
      density: 'comfortable',
    });
    const stamp = screen.getByLabelText(/Last note/);
    expect(stamp).toBeInTheDocument();
    // The stamp's mark is a house SVG, not the 📝 emoji it replaced.
    expect(stamp.querySelector('svg')).toBeTruthy();
    expect(stamp.textContent).not.toContain('📝');
  });

  it('omits the notes-freshness stamp in compact density even with a latest note', () => {
    renderCard({
      task: { ...baseTask, latestNoteAt: '2026-01-14T12:00:00Z' },
      density: 'compact',
    });
    expect(screen.queryByLabelText(/Last note/)).not.toBeInTheDocument();
  });

  // pending-sync badge — compact (L767) and comfortable (L977)
  it('compact: renders the pending-sync badge when a status move is queued offline', () => {
    pendingSyncState.value = true;
    renderCard({ task: baseTask, density: 'compact' });
    expect(
      screen.getByLabelText(/Sync pending — this move will save when you reconnect\./),
    ).toBeInTheDocument();
  });

  it('comfortable: renders the pending-sync badge when a status move is queued offline', () => {
    pendingSyncState.value = true;
    renderCard({ task: baseTask, density: 'comfortable' });
    expect(
      screen.getByLabelText(/Sync pending — this move will save when you reconnect\./),
    ).toBeInTheDocument();
  });

  it('renders no pending-sync badge when nothing is queued', () => {
    pendingSyncState.value = false;
    renderCard({ task: baseTask, density: 'comfortable' });
    expect(screen.queryByLabelText(/Sync pending/)).not.toBeInTheDocument();
  });

  // compact pending chip (L765)
  it('compact: a pending scope-injection renders the pending-acceptance chip', () => {
    const task: Task = { ...baseTask, sprintPending: true };
    const scopeActions = {
      canManage: true,
      offline: false,
      onAccept: vi.fn(),
      onReject: vi.fn(),
    };
    renderCardFull({ task, scopeActions, density: 'compact' });
    expect(
      screen.getByRole('button', { name: /Pending acceptance\. What does this mean\?/ }),
    ).toBeInTheDocument();
  });

  // SPI band branches: on_track (green) + at_risk (amber) (L1160, L1162, L1166)
  it('renders an on-track SPI chip with the on-track aria-label', () => {
    renderCard({
      task: { ...baseTask, spi: 1.05, spiBand: 'on_track' },
      showEvm: 'spi',
      density: 'comfortable',
    });
    expect(screen.getByText('SPI 1.05')).toBeInTheDocument();
    expect(screen.getByLabelText(/SPI 1\.05 — on track/)).toBeInTheDocument();
  });

  it('renders an at-risk SPI chip with the at-risk aria-label', () => {
    renderCard({
      task: { ...baseTask, spi: 0.9, spiBand: 'at_risk' },
      showEvm: 'spi',
      density: 'comfortable',
    });
    expect(screen.getByText('SPI 0.90')).toBeInTheDocument();
    expect(screen.getByLabelText(/SPI 0\.90 — at risk/)).toBeInTheDocument();
  });

  // CPI on-budget branch (L1180, L1186)
  it('renders an on-budget CPI chip when CPI ≥ 0.95', () => {
    renderCard({ task: { ...baseTask, cpi: 0.98 }, showEvm: 'cpi', density: 'comfortable' });
    expect(screen.getByText('CPI 0.98')).toBeInTheDocument();
    expect(screen.getByLabelText(/CPI 0\.98 — on budget/)).toBeInTheDocument();
  });
});

describe('BoardCard assignee names (#2209)', () => {
  it('names each chip and enumerates the ones behind +N', () => {
    renderCard({
      task: {
        ...baseTask,
        assignees: ['Alice Chen', 'Bob Martinez', 'Carol Park', 'David Lee', 'Eve Ng'].map(
          (name, i) => ({ resourceId: `r${i}`, name, units: 1 }),
        ),
      },
    });
    expect(screen.getByRole('img', { name: 'Alice Chen' })).toBeInTheDocument();
    expect(screen.getByText('2 more: David Lee, Eve Ng')).toHaveClass('sr-only');
  });

  it('names the unassigned placeholder on an idea card', () => {
    renderCard({ task: { ...baseTask, readiness: 'idea', assignees: [] } });
    expect(screen.getByRole('img', { name: 'Unassigned' })).toBeInTheDocument();
  });
});

describe('BoardCard overflow menu — axe (#2211)', () => {
  it('has no violations with the "Move to…" submenu open', async () => {
    renderCard({ onMenuMove: vi.fn() });
    fireEvent.click(screen.getByLabelText(`Actions for ${baseTask.name}`));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Move to…' }));
    await expectNoAxeViolations();
  });
});
