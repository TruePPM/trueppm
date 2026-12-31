import { useChartHeaderHeight } from '@/hooks/useChartHeaderHeight';
import { useRef, type PointerEvent, type KeyboardEvent } from 'react';
import { MIN_COL_WIDTHS, type ColumnKey, type ColumnWidths } from '@/hooks/useColumnWidths';
import { Tooltip } from '@/components/Tooltip';
import { ABBREVIATIONS } from '@/lib/abbreviations';
import { ROW_VOCABULARY } from './rowVocabulary';
import { FloatHelp } from './FloatHelp';
import { ChevronDownIcon, ChevronRightIcon } from '@/components/Icons';
import { useRowMetrics } from '@/hooks/useRowHeight';

/** The header's one control that folds or opens the whole outline (#5658). */
export interface FoldAllControl {
  /** Every summary is open, nothing is capped and no series is folded. */
  allOpen: boolean;
  /** True while folds are ignored (the no-committed-start filter). */
  disabled: boolean;
  onToggle: () => void;
}

const FOLDING_OFF_REASON = 'Folding is off while showing items with no committed start';

function FoldAllButton({ allOpen, disabled, onToggle }: FoldAllControl) {
  const { coarse } = useRowMetrics();
  const name = allOpen ? 'Collapse all' : 'Expand all';
  const Chevron = allOpen ? ChevronDownIcon : ChevronRightIcon;
  return (
    <Tooltip content={disabled ? FOLDING_OFF_REASON : name} describe={disabled}>
      <button
        type="button"
        aria-label={name}
        aria-disabled={disabled || undefined}
        onClick={disabled ? undefined : onToggle}
        className={`shrink-0 inline-flex items-center justify-center mr-1 rounded-control
          text-neutral-text-secondary hover:text-neutral-text-primary
          focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset
          focus-visible:ring-brand-primary ${coarse ? 'w-11 h-11 ml-0' : 'w-6 h-6 ml-1'}`}
      >
        <Chevron className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
    </Tooltip>
  );
}

interface ResizeHandleProps {
  colKey: ColumnKey;
  setWidth: ColumnWidths['setWidth'];
  currentWidth: number;
  /**
   * Upper bound for this column, when the host has one (#2960).
   *
   * Only the Task column gets one, and only because it has a **second writer**:
   * `ScheduleView`'s `PanelSplitter` resizes the same persisted value against
   * the room the bar track needs. Before #2960 this handle's pointer path was
   * unbounded and its keyboard path stopped at a local constant, so the
   * splitter's container-aware clamp was defeated by the wider hit zone one row
   * above it — and the two separators announced different `aria-valuemax` for
   * one quantity, which is a WCAG 4.1.2 failure nothing visual catches.
   */
  maxWidth?: number;
}

// Upper bound for a column with no second writer. The store clamps the lower
// bound to MIN_COL_WIDTHS but enforces no max, so this bounds the pointer drag
// as well as Home/End + arrow nudges.
const MAX_COL_WIDTH = 400;

/**
 * What each column is CALLED, as opposed to what its state key is.
 *
 * The resize handle used to build its accessible name from `colKey` — the
 * internal key — which leaked `dur` and `task` to a screen reader and, worse,
 * announced "Resize task column" for the column whose visible heading is
 * "Item" (#3031). One control describing a column by a different noun than the
 * heading above it is the same type claim the vocabulary lock exists to stop,
 * arriving through the accessibility tree where no visual review would find it.
 *
 * Every entry matches the column's own `aria-label` (or its heading, where the
 * heading IS the accessible name), so the two cannot drift.
 */
const COLUMN_DISPLAY_NAME: Record<ColumnKey, string> = {
  wbs: 'Work breakdown structure',
  task: ROW_VOCABULARY.header.rowColumn,
  mode: 'Delivery mode',
  links: 'Dependency links',
  dur: 'Duration',
  start: 'Start date',
  finish: 'Finish date',
  progress: 'Progress',
  owner: 'Owner',
  totalFloat: 'Total float',
  freeFloat: 'Free float',
};

function ResizeHandle({ colKey, setWidth, currentWidth, maxWidth }: ResizeHandleProps) {
  const columnName = COLUMN_DISPLAY_NAME[colKey];
  const startXRef = useRef<number | null>(null);
  const startWidthRef = useRef<number>(currentWidth);
  const min = MIN_COL_WIDTHS[colKey];
  // Never below the width already held: an upper bound is permission to grow,
  // not an instruction to shrink, and a bound that reaches backwards would both
  // announce `valuemax < valuenow` and collapse the column on first contact.
  const max = Math.max(maxWidth ?? MAX_COL_WIDTH, currentWidth, min);
  const clamp = (next: number) => Math.min(max, Math.max(min, next));

  function onPointerDown(e: PointerEvent<HTMLDivElement>) {
    e.preventDefault();
    startXRef.current = e.clientX;
    startWidthRef.current = currentWidth;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  }

  function onPointerMove(e: PointerEvent<HTMLDivElement>) {
    if (startXRef.current === null) return;
    const delta = e.clientX - startXRef.current;
    // Same clamp as the keyboard path below, and — for Task — the same one the
    // panel splitter uses. A pointer path that can reach a width the keyboard
    // refuses is the bound's escape hatch, not its implementation.
    setWidth(colKey, clamp(startWidthRef.current + delta));
  }

  function onPointerUp() {
    startXRef.current = null;
  }

  // Keyboard-operable alternative to pointer drag (WCAG 2.1.1), mirroring the
  // panel splitter in ScheduleView: arrows nudge 16px, Home/End jump to min/max.
  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    let next: number | null = null;
    if (e.key === 'ArrowLeft') next = currentWidth - 16;
    else if (e.key === 'ArrowRight') next = currentWidth + 16;
    else if (e.key === 'Home') next = min;
    else if (e.key === 'End') next = max;
    if (next === null) return;
    e.preventDefault();
    setWidth(colKey, clamp(next));
  }

  // WAI-ARIA window-splitter: a focusable `separator` exposing aria-valuenow is
  // the standard keyboard-operable resize idiom. jsx-a11y models `separator` as
  // static, so its focusability/interaction lints are disabled here with intent
  // (mirrors PanelSplitter in ScheduleView).
  /* eslint-disable jsx-a11y/no-noninteractive-element-interactions, jsx-a11y/no-noninteractive-tabindex */
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={`Resize ${columnName} column`}
      tabIndex={0}
      aria-valuenow={Math.round(currentWidth)}
      aria-valuemin={min}
      aria-valuemax={Math.round(max)}
      aria-valuetext={`${columnName} column ${Math.round(currentWidth)} pixels`}
      className="absolute right-0 top-0 bottom-0 w-3 cursor-col-resize z-10 flex items-center justify-end group focus-visible:outline-none"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onKeyDown={onKeyDown}
    >
      {/* Indicator at right-0 of the hit zone — aligns with border-r on data
          rows. Rests on the neutral divider token (≥3:1, WCAG 1.4.11); brand
          on hover/focus. `bg-white/30` failed non-text contrast (#2205). */}
      <div
        className="w-px h-full bg-neutral-border group-hover:bg-brand-primary group-focus-visible:bg-brand-primary transition-colors"
        aria-hidden="true"
      />
    </div>
  );
  /* eslint-enable jsx-a11y/no-noninteractive-element-interactions, jsx-a11y/no-noninteractive-tabindex */
}

interface Props {
  widths: ColumnWidths['widths'];
  visible: ColumnWidths['visible'];
  setWidth: ColumnWidths['setWidth'];
  /**
   * Width of the ⋮⋮ grip's lane (#2997) — 0 unless the outline is authorable on
   * a coarse pointer. Taken from `TaskListPanel` rather than resolved here, so
   * the header and the rows cannot answer the question differently and leave
   * the columns 44px out of step.
   */
  gripReserve: number;
  /**
   * Width of the ⇤/⇥ structural-nudge lane (#3026) — same source, same reason.
   * The pair no longer lives inside the WBS cell, so the header has to reserve
   * its lane too or every column below sits a lane's width to the left of its
   * own heading.
   */
  nudgeReserve: number;
  /** Shared upper bound for the Task column — see `ResizeHandle` (#2960). */
  maxTaskWidth?: number;
  /** Absent when there is nothing to fold: no summaries, blank project, loading. */
  foldAll?: FoldAllControl;
}

export function TaskListHeader({
  widths,
  visible,
  setWidth,
  gripReserve,
  nudgeReserve,
  maxTaskWidth,
  foldAll,
}: Props) {
  // The outline header must be exactly as tall as the canvas's header band —
  // the date ruler plus the cadence rail when one is drawn. It was a hardcoded
  // `h-7` (28px), which is the ruler alone; leaving it there once the rail
  // exists puts every outline row a rail-height above the canvas row it names,
  // and **nothing looks broken** — taps simply open the neighbouring task
  // (#3012, web rule 315).
  const chartHeaderHeight = useChartHeaderHeight();
  return (
    <div
      className="flex items-center bg-neutral-surface border-b border-neutral-border
        text-xs font-medium text-neutral-text-secondary select-none sticky top-0 z-10"
      style={{ height: chartHeaderHeight }}
      role="row"
      aria-rowindex={1}
      aria-label={ROW_VOCABULARY.header.columnsRow}
    >
      {gripReserve > 0 && (
        <span aria-hidden="true" className="shrink-0" style={{ width: gripReserve }} />
      )}
      {nudgeReserve > 0 && (
        <span aria-hidden="true" className="shrink-0" style={{ width: nudgeReserve }} />
      )}

      {/* WBS column (#248) — leftmost; right-aligned dot-path numbering */}
      {visible.wbs && (
        <span
          className="relative text-right shrink-0 pr-2 border-r border-neutral-border/20"
          style={{ width: widths.wbs }}
          role="columnheader"
          aria-label="Work breakdown structure"
        >
          WBS
          <ResizeHandle colKey="wbs" setWidth={setWidth} currentWidth={widths.wbs} />
        </span>
      )}

      {/* Name column — always visible; pl-2 keeps text inset from the left edge.
          The noun comes from `rowVocabulary` rather than being written here: the
          header names a row of ANY structure_role, and a phase or milestone under
          a column headed "Task" is a type claim the row does not carry (#3027).
          Reading it from the module is what makes that a mechanism rather than a
          third hand sweep (#3031). */}
      <span
        // With the fold-all button the padding goes: its own margin centers it over a
        // level-1 caret.
        className={`relative truncate shrink-0 ${foldAll ? 'flex items-center' : 'pl-2'}`}
        style={{ width: widths.task }}
        role="columnheader"
        // The only one of the eight columns that had no explicit accessible
        // name, so its name was COMPOSED from its subtree — which includes the
        // resize handle's own label, giving "Item Resize Item column". The other
        // seven carry an `aria-label`, which wins over subtree content and
        // suppresses the handle; this one now matches them (#3031). Same word as
        // the visible heading, so WCAG 2.5.3 (Label in Name) holds by
        // construction rather than by the two happening to agree.
        aria-label={ROW_VOCABULARY.header.rowColumn}
      >
        {foldAll && <FoldAllButton {...foldAll} />}
        {ROW_VOCABULARY.header.rowColumn}
        <ResizeHandle
          colKey="task"
          setWidth={setWidth}
          currentWidth={widths.task}
          maxWidth={maxTaskWidth}
        />
      </span>

      {visible.mode && (
        <span
          className="relative shrink-0 px-1"
          style={{ width: widths.mode }}
          role="columnheader"
          aria-label="Delivery mode"
        >
          Mode
          <ResizeHandle colKey="mode" setWidth={setWidth} currentWidth={widths.mode} />
        </span>
      )}

      {/* Links column (#3023) — immediately right of the name, where the design
          puts it, so the flag and the name a planner is reading are adjacent. */}
      {visible.links && (
        <span
          className="relative pl-2 shrink-0"
          style={{ width: widths.links }}
          role="columnheader"
          aria-label="Dependency links"
        >
          Links
          <ResizeHandle colKey="links" setWidth={setWidth} currentWidth={widths.links} />
        </span>
      )}

      {visible.dur && (
        <span
          className="relative text-right shrink-0 pr-2"
          style={{ width: widths.dur }}
          role="columnheader"
          aria-label="Duration"
        >
          Dur
          <ResizeHandle colKey="dur" setWidth={setWidth} currentWidth={widths.dur} />
        </span>
      )}

      {visible.start && (
        <span
          className="relative text-right shrink-0 pr-2"
          style={{ width: widths.start }}
          role="columnheader"
          aria-label="Start date"
        >
          Start
          <ResizeHandle colKey="start" setWidth={setWidth} currentWidth={widths.start} />
        </span>
      )}

      {visible.finish && (
        <span
          className="relative text-right shrink-0 pr-2"
          style={{ width: widths.finish }}
          role="columnheader"
          aria-label="Finish date"
        >
          Finish
          <ResizeHandle colKey="finish" setWidth={setWidth} currentWidth={widths.finish} />
        </span>
      )}

      {visible.progress && (
        <span
          className="relative text-right shrink-0 pr-2"
          style={{ width: widths.progress }}
          role="columnheader"
          aria-label="Progress"
        >
          %
          <ResizeHandle colKey="progress" setWidth={setWidth} currentWidth={widths.progress} />
        </span>
      )}

      {/* Owner avatar column (#248) — left-aligned for vertical scan */}
      {visible.owner && (
        <span
          className="relative pl-2 shrink-0"
          style={{ width: widths.owner }}
          role="columnheader"
          aria-label="Owner"
        >
          Owner
          <ResizeHandle colKey="owner" setWidth={setWidth} currentWidth={widths.owner} />
        </span>
      )}

      {/* Float columns (#3344) — rightmost, and deliberately so. They are the
          pair a planner consults rather than reads on every row, and rule 370's
          clamp sacrifices the RIGHTMOST columns first, so putting them here
          means a narrow window costs the reader float before it costs them the
          owner or the dates.

          The headings are abbreviated the way `Dur` and `%` are, with the full
          reading in `aria-label` — and each visible word is a substring of its
          own accessible name ("Float" of "Total float", "Free" of "Free float"),
          so WCAG 2.5.3 Label in Name holds by construction.

          These two carry a `title`, which none of their six siblings does, and
          the asymmetry is deliberate: `Dur` and `%` abbreviate a word the reader
          already has, while `Float` and `Free` name a CONCEPT — expanding "Free"
          to "Free float" tells a first-time self-hoster nothing about what free
          float is (rule 287). The definitions come from `ABBREVIATIONS` so this
          header, the drawer's Float cell and the table's headers cannot drift
          into three readings of one term.

          They shipped without the `title` for one run, because both definitions
          said "this task" and the row-vocabulary lock sweeps every string this
          header renders (#3027/#3031). The lock was right and the repair was the
          definition, not the header: the same column heads phases and milestones,
          and the drawer was already explaining a phase's Float cell in terms of a
          "task". See the note in `lib/abbreviations.ts`.

          `title` became `Tooltip` in #2454 (rule 287) — a bare `title` is
          invisible to keyboard focus and unreachable on touch, which is exactly
          the audience least likely to already know what "Float" means. The
          `ResizeHandle` rides inside the same wrapped `<span>`: Tooltip only
          touches the span's own pointer/focus handlers (which this header never
          set), so the handle's own drag listeners are untouched. */}
      {visible.totalFloat && (
        <Tooltip content={ABBREVIATIONS.FLOAT}>
          <span
            className="relative inline-flex items-center justify-end gap-0.5 shrink-0 pr-2"
            style={{ width: widths.totalFloat }}
            role="columnheader"
            aria-label="Total float"
          >
            Float
            <FloatHelp />
            <ResizeHandle
              colKey="totalFloat"
              setWidth={setWidth}
              currentWidth={widths.totalFloat}
            />
          </span>
        </Tooltip>
      )}

      {visible.freeFloat && (
        <Tooltip content={ABBREVIATIONS.FREE_FLOAT}>
          <span
            className="relative inline-flex items-center justify-end gap-0.5 shrink-0 pr-2"
            style={{ width: widths.freeFloat }}
            role="columnheader"
            aria-label="Free float"
          >
            Free
            <FloatHelp />
            <ResizeHandle colKey="freeFloat" setWidth={setWidth} currentWidth={widths.freeFloat} />
          </span>
        </Tooltip>
      )}
    </div>
  );
}
