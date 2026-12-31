import type { ReactNode, RefObject } from 'react';
import { useScheduleLegendCollapsed } from '@/hooks/useScheduleLegendCollapsed';
import { CloseIcon, RadioDotIcon } from '@/components/Icons';
import { gutterBackground } from './deliveryModePresentation';

interface ScheduleLegendProps {
  /** The canvas is drawing a baseline's ghost bars (#3821). Gates the
   *  "Baseline" row so the legend only names marks that are on screen. */
  baselineShown?: boolean;
  /** Names a drawn non-active baseline (ADR-1756 U2). */
  baselineLabel?: string;
  /** At least one summary row or milestone is drawing a baseline slip mark
   *  (#5065). Gates the "Baseline slip" row — named only while drawn (rule 460). */
  baselineSlipShown?: boolean;
  /** Lift the card clear of the drawn-baseline chip at the bottom right. */
  aboveChip?: boolean;
  /**
   * Width of the task list panel in pixels. Used to offset the legend horizontally
   * so it floats over the bottom-left of the *canvas* viewport rather than the
   * task list. Comes from useColumnWidths().totalWidth in ScheduleView.
   */
  taskListWidth: number;
  /**
   * Is drag-to-link on offer for this reader? (#3053)
   *
   * The legend names the gesture so it is discoverable without a coachmark — which
   * makes it standing copy about an affordance that is now role-dependent. Since
   * #3053 the engine declines to paint the handle for a reader who may not author
   * dependency edges, so leaving the line up would send them hunting for a dot that
   * does not exist. Withholding an affordance while its instructions stay on screen
   * is louder than the silent no-op it replaced.
   */
  canLink: boolean;
  /**
   * The toolbar "Legend" button (#3614). The close control below moves focus
   * there after it removes this panel from the DOM — the same "own control
   * removed the focused element, so return focus to what reopens it" pattern
   * `displayTriggerRef` follows for the how-to bar (#3134). Optional and safe
   * to omit or leave unmounted: a `null` ref is just not focused.
   */
  closeFocusRef?: RefObject<HTMLButtonElement | null>;
}

/**
 * Floating legend overlay for the Schedule (Gantt) view (#474, ADR-0064;
 * toolbar toggle added #3614, closed by default #5358).
 *
 * Mounted as a sibling of the canvas scroll container with `position: absolute`,
 * inside the timeline wrapper. Suppressed below the `lg` breakpoint (1024px) —
 * narrow viewports risk obscuring the first task row.
 *
 * Visibility (open/closed) is the SAME state `ScheduleLegendToggle` (the
 * toolbar "Legend" button) reads and writes via `useScheduleLegendCollapsed` —
 * one boolean, two entry points, so the toolbar button and this panel's own
 * close control can never disagree. Unmounts entirely when closed (returns
 * `null`) rather than collapsing to a header chip: a 280×300px panel with no
 * dismiss control was occluding most of a ~320px Gantt pane at 1280
 * permanently (#3614), and a chip-only remainder still would have. Closed
 * until the user opens it (#5358, see the hook).
 *
 * The PDF-export question (VoC: Sarah blocks if it appears on client PDFs) is
 * resolved structurally: the legend is a DOM sibling of the canvas, not inside
 * it, so any future canvas export pipeline starts from "explicitly include"
 * rather than "explicitly exclude".
 */
export function ScheduleLegend({
  taskListWidth,
  canLink,
  closeFocusRef,
  baselineShown = false,
  baselineLabel = 'Baseline (planned)',
  baselineSlipShown = false,
  aboveChip = false,
}: ScheduleLegendProps) {
  const { collapsed, setCollapsed } = useScheduleLegendCollapsed();

  if (collapsed) return null;

  return (
    <div
      data-testid="schedule-legend"
      style={{ left: taskListWidth + 16 }}
      className={`absolute ${aboveChip ? 'bottom-14' : 'bottom-4'} z-20 hidden lg:block
                 bg-neutral-surface-raised border border-neutral-border rounded-card
                 text-xs text-neutral-text-primary`}
    >
      <div
        className="flex items-center gap-2 pl-3 pr-1.5 min-h-[44px]
                   font-semibold tracking-widest uppercase
                   text-neutral-text-secondary"
      >
        <span className="flex-1">Legend</span>
        <button
          type="button"
          data-testid="schedule-legend-close"
          aria-label="Close legend"
          onClick={() => {
            setCollapsed(true);
            // This click's own target is about to unmount — hand focus to
            // the control that can reopen it rather than letting it fall to
            // <body> (#3614).
            closeFocusRef?.current?.focus();
          }}
          className="shrink-0 p-1.5 rounded-control normal-case tracking-normal font-normal
                     text-neutral-text-secondary hover:bg-neutral-surface hover:text-neutral-text-primary
                     focus-visible:outline-none focus-visible:ring-2
                     focus-visible:ring-brand-primary focus-visible:ring-offset-1"
        >
          <CloseIcon className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>

      <section
        data-testid="schedule-legend-body"
        aria-label="Legend"
        className="px-3 pb-3 pt-1 border-t border-neutral-border"
      >
        <LegendGroup title="Bars">
          <LegendRow label="Summary rollup">
            <SummarySwatch />
          </LegendRow>
          <LegendRow label="Task (progress)">
            <TaskSwatch />
          </LegendRow>
          <LegendRow label="Complete">
            <CompleteSwatch />
          </LegendRow>
          <LegendRow label="Critical path">
            <CriticalSwatch />
          </LegendRow>
          {/* Only while the canvas draws it (#3821): a legend names marks that are
              on screen, which is why the stray "Planned baseline" swatch was
              removed in #2696 and why this one is gated on the toggle. */}
          {baselineShown && (
            <LegendRow label={baselineLabel}>
              <BaselineSwatch />
            </LegendRow>
          )}
          {baselineShown && baselineSlipShown && (
            <LegendRow label="Baseline slip">
              <BaselineSlipSwatch />
            </LegendRow>
          )}
          <LegendRow label="Milestone">
            <MilestoneSwatch />
          </LegendRow>
          {/* Delivery mode (#2727 pt.7, WCAG 1.4.1): gutter + texture, never color
              alone. Waterfall (the default) draws neither, so it has no swatch here
              — the same "omission is the baseline" reading GanttRenderer.ts's
              drawDeliveryModeMark uses. Milestone-mode-on-a-bar is a rare edge
              case, deliberately left out to keep this list to the two
              methodologies a user actually chooses. */}
          <LegendRow label="Scrum">
            <ScrumSwatch />
          </LegendRow>
          <LegendRow label="Kanban">
            <KanbanSwatch />
          </LegendRow>
          {/* MIXED (#2737): a phase whose subtree holds more than one delivery
              mode. Outline-only — the canvas draws no summary-bar mark, so this
              names what the split gutter beside a phase row means. */}
          <LegendRow label="Mixed subtree">
            <MixedSwatch />
          </LegendRow>
          {/* Sprint window (#2738): the band behind the bars of a sprint-driven
              subtree. It stays in THIS legend, beside Scrum and Kanban — the band
              and the hatched bars inside it are one statement about one plan. */}
          <LegendRow label="Sprint window">
            <SprintBandSwatch />
          </LegendRow>
        </LegendGroup>
        <LegendGroup title="Lines">
          <LegendRow label="Today">
            <TodaySwatch />
          </LegendRow>
          <LegendRow label="Finish-to-start">
            <ArrowFsSwatch />
          </LegendRow>
          <LegendRow label="Merged trunk">
            <MergedTrunkSwatch />
          </LegendRow>
        </LegendGroup>
        {/* Gestures (#4067): the legend is the established "what do these
            affordances mean" surface (#491, rule 131), so the pan / open-details /
            drag-to-link hints live here as text rather than as a transient toast or
            coach bar. Each is text-only — there is no swatch to label. */}
        <div
          role="group"
          aria-labelledby="schedule-legend-gestures"
          className="mt-2 pt-2 border-t border-neutral-border"
        >
          <h3
            id="schedule-legend-gestures"
            className="m-0 mb-1 text-xs font-semibold tracking-widest uppercase text-neutral-text-secondary"
          >
            Gestures
          </h3>
          <p className="m-0 text-xs text-neutral-text-secondary">
            Hold Space + drag, or middle-drag, to pan
          </p>
          <p className="mt-1 mb-0 text-xs text-neutral-text-secondary">
            Double-click a task to open its details
          </p>
          {/* Absent, not disabled, for a reader who may not author dependency
              edges (#3053) — the same rule the handle itself follows. Naming a
              gesture that has been withheld is worse than saying nothing: the dot
              is genuinely not painted, so the reader concludes the canvas failed to
              render rather than that they lack a permission. */}
          {canLink && (
            <p className="mt-1 mb-0 text-xs text-neutral-text-secondary">
              Drag the{' '}
              <RadioDotIcon
                aria-hidden="true"
                filled={false}
                className="inline-block h-2.5 w-2.5 align-[-0.125em]"
              />{' '}
              handle at a bar’s right edge onto another task to link them
            </p>
          )}
        </div>
      </section>
    </div>
  );
}

function LegendGroup({ title, children }: { title: string; children: ReactNode }) {
  const id = `schedule-legend-${title.toLowerCase()}`;
  return (
    <div role="group" aria-labelledby={id} className="mt-2 first:mt-0">
      <h3
        id={id}
        className="m-0 mb-1 text-xs font-semibold tracking-widest uppercase text-neutral-text-secondary"
      >
        {title}
      </h3>
      <ul className="grid grid-cols-3 gap-x-4 gap-y-2 list-none m-0 p-0 text-neutral-text-secondary">
        {children}
      </ul>
    </div>
  );
}

function LegendRow({ children, label }: { children: ReactNode; label: string }) {
  return (
    <li className="flex items-center gap-2 min-h-5">
      <span aria-hidden="true" className="inline-flex items-center justify-center w-8 h-4 shrink-0">
        {children}
      </span>
      <span className="leading-tight">{label}</span>
    </li>
  );
}

function SummarySwatch() {
  // Summary rollup renders as a thin bar with diamond endcaps matching the
  // milestone-diamond geometry — see drawSummaryBar() in GanttRenderer.ts.
  return (
    <span className="relative block w-full h-full">
      <span className="absolute left-0 right-0 top-1/2 -translate-y-1/2 h-[3px] bg-neutral-text-secondary" />
      <span className="absolute left-0 top-1/2 -translate-y-1/2 -translate-x-1/2 w-2 h-2 bg-neutral-text-secondary rotate-45" />
      <span className="absolute right-0 top-1/2 -translate-y-1/2 translate-x-1/2 w-2 h-2 bg-neutral-text-secondary rotate-45" />
    </span>
  );
}

function MilestoneSwatch() {
  return <span className="block w-2 h-2 bg-brand-accent rotate-45" />;
}

function TaskSwatch() {
  // The normal in-progress bar is the brand `info` blue on the canvas
  // (barNormal = --info; #1700 / #1740 reconciliation — the swatch previously
  // showed sage, which never matched the blue bars it described). Mode-aware:
  // --info flips light/dark in globals.css, matching COLOR/COLOR_DARK. Applied via
  // the CSS var in `style` (rule 10 — CSS custom property) since there is no
  // `bg-info` Tailwind token.
  return (
    <span className="relative block w-full h-2 border border-neutral-border bg-neutral-surface rounded-[2px] overflow-hidden">
      <span
        className="absolute inset-y-0 left-0 w-3/5"
        style={{ backgroundColor: 'var(--info)' }}
      />
    </span>
  );
}

function CompleteSwatch() {
  return <span className="block w-full h-2 bg-semantic-on-track rounded-[2px]" />;
}

function CriticalSwatch() {
  // Critical path now reads as a red BORDER frame around a state-colored bar, not a
  // red fill (#1699, ADR-0277): a completed critical task stays visible as a green
  // bar in a red frame instead of losing its criticality to completion. The swatch
  // mirrors that — a 2px DASHED red frame over a neutral bar body. The dash is the
  // non-hue cue that separates it from the solid selection ring (WCAG 1.4.1, #4397).
  return (
    <span className="block w-full h-2 border-2 border-dashed border-semantic-critical bg-neutral-surface rounded-[2px]" />
  );
}

function BaselineSwatch() {
  // Mirrors drawBaselineGhostBar in GanttRenderer.ts: a hollow outline using the
  // ghost-border token, with the live bar sitting inside it.
  return (
    <span
      className="relative block w-full h-3 border rounded-[3px]"
      style={{
        borderColor: 'rgb(var(--ghost-border) / 0.85)',
        backgroundColor: 'rgb(var(--ghost-fill) / 0.14)',
      }}
    />
  );
}

function BaselineSlipSwatch() {
  // Mirrors drawBaselineMilestoneGhost / drawBaselineSummarySlip: a hollow diamond
  // joined by a whisker to where the work now sits.
  return (
    <span className="relative flex w-full items-center h-3">
      <span
        className="block w-2 h-2 rotate-45 border"
        style={{ borderColor: 'rgb(var(--ghost-border) / 0.85)' }}
      />
      <span
        className="block h-px flex-1"
        style={{ backgroundColor: 'rgb(var(--ghost-border) / 0.85)' }}
      />
    </span>
  );
}

function TodaySwatch() {
  // Vertical sage line — matches the canvas today-line (sage-600 light /
  // sage-400 dark) in GanttRenderer.ts. brand-primary reverses itself by mode.
  return <span className="block h-full w-[2px] mx-auto bg-brand-primary" />;
}

function ScrumSwatch() {
  // Matches GanttRenderer.ts's drawDeliveryModeMark: a left-edge gutter (here,
  // the left third of the swatch) plus a diagonal-stripe texture across the
  // body — the redundant non-color cue, not just the violet hue. Uses the
  // existing --violet/--agile token (globals.css) — already this codebase's
  // agile-methodology accent (BurnChart's "Completed" line).
  return (
    <span className="relative block w-full h-2 border border-neutral-border bg-neutral-surface rounded-[2px] overflow-hidden">
      <span
        className="absolute inset-y-0 left-0 w-1/3"
        style={{ backgroundColor: 'var(--violet)' }}
      />
      <svg className="absolute inset-0 w-full h-full" aria-hidden="true">
        <pattern
          id="scrum-swatch-stripes"
          width="4"
          height="4"
          patternUnits="userSpaceOnUse"
          patternTransform="rotate(45)"
        >
          <line
            x1="0"
            y1="0"
            x2="0"
            y2="4"
            stroke="currentColor"
            strokeWidth="1"
            className="text-neutral-text-secondary"
          />
        </pattern>
        <rect width="100%" height="100%" fill="url(#scrum-swatch-stripes)" opacity="0.4" />
      </svg>
    </span>
  );
}

function KanbanSwatch() {
  // Same gutter+texture composition as ScrumSwatch. Uses the new --teal/
  // --kanban token (globals.css) — added alongside this branch specifically
  // so this swatch and GanttRenderer.ts's COLOR.deliveryKanban share one
  // source of truth instead of "kept in sync by eye".
  return (
    <span className="relative block w-full h-2 border border-neutral-border bg-neutral-surface rounded-[2px] overflow-hidden">
      <span
        className="absolute inset-y-0 left-0 w-1/3"
        style={{ backgroundColor: 'var(--kanban)' }}
      />
      <svg className="absolute inset-0 w-full h-full" aria-hidden="true">
        <pattern id="kanban-swatch-dots" width="4" height="4" patternUnits="userSpaceOnUse">
          <circle
            cx="2"
            cy="2"
            r="0.75"
            fill="currentColor"
            className="text-neutral-text-secondary"
          />
        </pattern>
        <rect width="100%" height="100%" fill="url(#kanban-swatch-dots)" opacity="0.4" />
      </svg>
    </span>
  );
}

function MixedSwatch() {
  // The outline gutter as it renders on a phase whose descendants disagree: a
  // vertical 3px strip split evenly between the modes present, beside a muted
  // row standing in for the task line. Drawn from the same `gutterBackground`
  // recipe RowModeIndicators uses, so the legend and the row cannot diverge — a
  // two-part gated+scrum split is the canonical example. Graphical only: the
  // `MIXED` token is the row's own label, and repeating it here at a size below
  // the rule-50 floor would be both redundant and a WCAG 1.4.3 failure.
  return (
    <span className="relative block w-full h-3">
      <span
        className="absolute left-0 top-0 bottom-0 w-[3px]"
        style={{ background: gutterBackground(['var(--ink-2)', 'var(--agile)']) }}
      />
      <span className="absolute left-[6px] right-0 top-1/2 -translate-y-1/2 h-[3px] bg-neutral-border" />
    </span>
  );
}

/** Exported for the shell v2 legend, so both keys draw the band the same way. */
export function SprintBandSwatch() {
  // Mirrors drawSprintBands in GanttRenderer.ts: a low-alpha violet wash, the
  // same 45° diagonal hatch the scrum bar texture uses (at the band's wider
  // pitch), bounded left and right by the full-strength violet window rules.
  // Uses the --agile token so the swatch, the canvas band, the scrum bar gutter
  // and the outline chip all resolve to one hue in both light and dark.
  return (
    <span className="relative block w-full h-3.5 overflow-hidden">
      <span
        className="absolute inset-0"
        style={{ backgroundColor: 'color-mix(in srgb, var(--agile) 8%, transparent)' }}
      />
      <svg className="absolute inset-0 w-full h-full" aria-hidden="true">
        <pattern
          id="sprint-band-swatch-stripes"
          width="5"
          height="5"
          patternUnits="userSpaceOnUse"
          patternTransform="rotate(45)"
        >
          <line x1="0" y1="0" x2="0" y2="5" stroke="var(--agile)" strokeWidth="1" />
        </pattern>
        <rect width="100%" height="100%" fill="url(#sprint-band-swatch-stripes)" opacity="0.3" />
      </svg>
      <span
        className="absolute left-0 top-0 bottom-0 w-[2px]"
        style={{ backgroundColor: 'var(--agile)' }}
      />
      <span
        className="absolute right-0 top-0 bottom-0 w-[2px]"
        style={{ backgroundColor: 'var(--agile)' }}
      />
    </span>
  );
}

function ArrowFsSwatch() {
  return (
    <svg viewBox="0 0 28 8" className="w-full h-2 text-neutral-text-secondary" aria-hidden="true">
      <line x1="0" y1="4" x2="22" y2="4" stroke="currentColor" strokeWidth="1.25" />
      <polygon points="22,1 28,4 22,7" fill="currentColor" />
    </svg>
  );
}

function MergedTrunkSwatch() {
  return (
    <svg viewBox="0 0 28 8" className="w-full h-2 text-neutral-text-secondary" aria-hidden="true">
      <line
        x1="0"
        y1="4"
        x2="22"
        y2="4"
        stroke="currentColor"
        strokeWidth="1.25"
        strokeDasharray="2 2"
      />
      <circle cx="14" cy="4" r="1.5" fill="currentColor" />
      <polygon points="22,1 28,4 22,7" fill="currentColor" />
    </svg>
  );
}
