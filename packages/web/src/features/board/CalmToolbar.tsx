/**
 * CalmToolbar — board toolbar surface refactor (issue #382, epic #361 child B).
 *
 * Collapses the prior 14-control row into:
 *   - Identity block (project name + activity stats)
 *   - Primary chips (Group / Sort / Density popovers)
 *   - Quiet pill toggles (My tasks / At-risk / Cost)
 *   - Layout segmented control (Rail · Drawer · Queue)
 *   - Columns/WIP settings button (opens BoardSettingsPanel — #1960)
 *   - More⋯ overflow popover (Collapse / Expand / WIP / Tints / EVM / ?)
 *
 * No behaviour changes: every control delegates to the same setters previously
 * wired in BoardView.tsx. Sibling MRs #383 (drawer) and #384 (queue) will plug
 * their layout components into the rail/drawer/queue selector wired here.
 */
import {
  useEffect,
  useRef,
  useState,
  type ComponentType,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useMemo,
} from 'react';
import {
  DensityComfortableIcon,
  DensityCompactIcon,
  DensityDetailedIcon,
  DownloadIcon,
  PrinterIcon,
  ExternalLinkIcon,
  SlidersIcon,
  StarIcon,
  ToolsIcon,
  WarningIcon,
} from '@/components/Icons';
import type { BoardSortKey } from '@/hooks/useBoardSavedViews';
import type { BoardDensity, EvmMode } from './BoardCard';
import type {
  BoardLayoutVariant,
  BacklogDensity,
  BoardZoom,
  BoardGroupMode,
} from '@/hooks/useBoardToolbarPrefs';
import { BoardViewDropdown } from './BoardViewDropdown';
import { useCurrentUser } from '@/hooks/useCurrentUser';
import { BoardSprintSwitcher } from './BoardSprintSwitcher';
import { BoardSearchControl } from './BoardSearchControl';
import { BoardZoomControl } from './BoardZoomControl';
import type { BoardViewConfig } from '@/hooks/useBoardSavedViews';
import type { ApiSprint } from '@/types';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { Tooltip } from '@/components/Tooltip';
import { ABBREVIATIONS } from '@/lib/abbreviations';
import {
  ToolbarOverflowMenu,
  type ToolbarOverflowItem,
} from '@/components/toolbar/ToolbarOverflowMenu';
import { useInboxCopy } from './inboxCopy';

// ---------------------------------------------------------------------------
// Reusable atoms
// ---------------------------------------------------------------------------

interface ToolbarChipProps {
  label: string;
  value: string;
  ariaLabel: string;
  isOpen: boolean;
  onToggle: () => void;
  children: ReactNode;
  /** Anchor edge for the popover. 'right' keeps the rightmost chip inside the viewport. */
  align?: 'left' | 'right';
  /** Lets the owner send focus back to the chip when it closes the popover itself. */
  triggerRef?: RefObject<HTMLButtonElement | null>;
}

/** Primary toolbar chip — rounded-full pill that opens a popover. */
export function ToolbarChip({
  label,
  value,
  ariaLabel,
  isOpen,
  onToggle,
  children,
  align = 'left',
  triggerRef,
}: ToolbarChipProps) {
  const popoverRef = useRef<HTMLDivElement>(null);
  const ownRef = useRef<HTMLButtonElement>(null);
  const buttonRef = triggerRef ?? ownRef;

  // Click outside or Escape closes the popover. Pointerdown on the button is excluded so
  // the toggle flow (open → click button again) works without a double-fire.
  useEffect(() => {
    if (!isOpen) return;
    function onPointer(e: PointerEvent) {
      const target = e.target as Node;
      if (popoverRef.current?.contains(target)) return;
      if (buttonRef.current?.contains(target)) return;
      onToggle();
    }
    function onKey(e: globalThis.KeyboardEvent) {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      onToggle();
      buttonRef.current?.focus();
    }
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [isOpen, onToggle, buttonRef]);

  return (
    <div className="relative">
      <button
        ref={buttonRef}
        type="button"
        onClick={onToggle}
        aria-haspopup="dialog"
        aria-expanded={isOpen}
        aria-label={ariaLabel}
        className={[
          'inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs',
          'border border-neutral-border text-neutral-text-primary',
          'hover:bg-neutral-surface-raised',
          'focus:ring-2 focus:ring-brand-primary focus:ring-offset-1',
          'focus:outline-none',
          isOpen ? 'bg-neutral-surface-raised' : 'bg-neutral-surface',
        ].join(' ')}
      >
        <span className="text-neutral-text-secondary">{label}:</span>
        <span className="font-medium">{value}</span>
        <span aria-hidden="true" className="text-neutral-text-disabled">
          ▾
        </span>
      </button>
      {isOpen && (
        <div
          ref={popoverRef}
          role="dialog"
          aria-label={ariaLabel}
          className={[
            'absolute top-full z-20 mt-1 min-w-[220px] rounded-card border border-neutral-border bg-neutral-surface p-2',
            align === 'right' ? 'right-0' : 'left-0',
          ].join(' ')}
        >
          {children}
        </div>
      )}
    </div>
  );
}

interface ToolbarToggleProps {
  /** House SVG, never a glyph (rule 242) — `label`/`ariaLabel` carry the meaning. */
  icon: ReactNode;
  label: string;
  ariaLabel?: string;
  pressed: boolean;
  onToggle: () => void;
  disabled?: boolean;
  title?: string;
  /** Per #568 rule 114 — render icon-only when `true`; keep the full label
   *  text on `aria-label`/`title`. Used by the `md:` tier (rule 111). */
  hideLabel?: boolean;
}

/** Quiet pill toggle — borderless at rest, sunken-fill when active. */
export function ToolbarToggle({
  icon,
  label,
  ariaLabel,
  pressed,
  onToggle,
  disabled,
  title,
  hideLabel = false,
}: ToolbarToggleProps) {
  const effectiveAriaLabel = ariaLabel ?? label;
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-pressed={pressed}
      aria-label={effectiveAriaLabel}
      disabled={disabled}
      title={hideLabel ? effectiveAriaLabel : title}
      className={[
        'relative inline-flex items-center rounded-full text-xs',
        // Icon-only toggles are 28px; expand the hit area to the 44px touch
        // target (rule 5) with an invisible before:inset pad rather than a
        // min-width floor — a min-width floor overrides the flex item's implicit
        // `min-width:auto` and collapses the button to zero width in this
        // crowded flex-nowrap toolbar. The labeled variant keeps a height-only
        // floor (its px padding already supplies the width).
        hideLabel
          ? "justify-center w-7 h-7 before:absolute before:inset-[-8px] before:content-['']"
          : 'gap-1 px-2.5 py-1 min-h-11 md:min-h-0',
        'focus:ring-2 focus:ring-brand-primary focus:ring-offset-1',
        'focus:outline-none',
        // not a placeholder (rule 122 scope): disabled while the read behind it is pending
        'disabled:opacity-50 disabled:cursor-wait',
        pressed
          ? 'bg-brand-primary/10 text-brand-primary'
          : 'text-neutral-text-primary hover:bg-neutral-surface-raised',
      ].join(' ')}
    >
      {icon}
      {!hideLabel && label}
    </button>
  );
}

// ---------------------------------------------------------------------------
// Layout segmented control
// ---------------------------------------------------------------------------

interface LayoutSwitcherProps {
  layout: BoardLayoutVariant;
  onChange: (layout: BoardLayoutVariant) => void;
}

const LAYOUTS: ReadonlyArray<{ id: BoardLayoutVariant; label: string }> = [
  { id: 'rail', label: 'Rail' },
  { id: 'drawer', label: 'Drawer' },
  { id: 'queue', label: 'Queue' },
];

/** Three-way segmented control for backlog layout variants.
 *  All three persist; rail is the only rendered variant until #383/#384 land. */
export function LayoutSwitcher({ layout, onChange }: LayoutSwitcherProps) {
  const copy = useInboxCopy();
  return (
    <div
      role="group"
      aria-label={copy.layoutLabel}
      className="inline-flex rounded-full border border-neutral-border bg-neutral-surface p-0.5"
    >
      {LAYOUTS.map(({ id, label }) => {
        const active = layout === id;
        return (
          <button
            key={id}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(id)}
            className={[
              // ~22px segments; floor to 44px tall on touch (rule 5), relax at md.
              'inline-flex items-center justify-center rounded-full px-2.5 py-0.5 text-xs min-h-11 md:min-h-0',
              'focus:ring-2 focus:ring-brand-primary focus:ring-offset-1',
              'focus:outline-none',
              active
                ? 'bg-brand-primary/10 text-brand-primary'
                : 'text-neutral-text-secondary hover:text-neutral-text-primary',
            ].join(' ')}
          >
            {label}
          </button>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------------------
// CalmToolbar
// ---------------------------------------------------------------------------

export interface CalmToolbarProps {
  // Identity
  projectId: string;
  projectName?: string;
  activeCount: number;
  backlogCount: number;
  // Card search (issue 323) — query is mirrored to ?q= by BoardView; the dim set is
  // applied there. The control is keyboard-focused via `/` (searchInputRef).
  searchQuery: string;
  onSearchQueryChange: (q: string) => void;
  searchMatchCount: number;
  isSearching: boolean;
  searchInputRef: RefObject<HTMLInputElement | null>;
  // Saved views
  currentViewConfig: BoardViewConfig;
  activeViewId: string | null;
  onApplyView: (cfg: Partial<BoardViewConfig>, viewId: string | null) => void;
  // Sprint view (#429) — scope the phase columns to a single sprint vs the
  // whole project. Distinct axis from saved views.
  sprints: ApiSprint[];
  selectedSprintId: string | null;
  onSelectSprint: (id: string | null) => void;
  // Group swimlanes by phase or assignee (issue 324). Persisted via
  // useBoardToolbarPrefs; team grouping is a deferred follow-up.
  groupBy: BoardGroupMode;
  onGroupByChange: (g: BoardGroupMode) => void;
  /**
   * The project's lowercase iteration noun. Offers "By sprint" grouping when set;
   * absent where the methodology hides sprints.
   */
  sprintGroupNoun?: string;
  // Sort
  sort: BoardSortKey;
  onSortChange: (s: BoardSortKey) => void;
  // Board card density (existing)
  density: BoardDensity;
  onDensityChange: (d: BoardDensity) => void;
  // Board-local zoom (issue 379) — independent spacing axis from Density.
  zoom: BoardZoom;
  onZoomChange: (z: BoardZoom) => void;
  // Backlog density (new — persisted via useBoardToolbarPrefs)
  backlogDensity: BacklogDensity;
  onBacklogDensityChange: (d: BacklogDensity) => void;
  // Layout switcher (new)
  layout: BoardLayoutVariant;
  onLayoutChange: (l: BoardLayoutVariant) => void;
  // Toggles
  myTasksEnabled: boolean;
  myTasksLoading: boolean;
  onMyTasksToggle: () => void;
  riskLinkedOnly: boolean;
  onRiskLinkedToggle: () => void;
  debtOnly: boolean;
  onDebtOnlyToggle: () => void;
  showCost: boolean;
  onShowCostToggle: () => void;
  /**
   * Board facet-filter control (issue 1091) — the trigger pill + its popover.
   * Rendered as an opaque slot in the quiet-toggle cluster so the toolbar stays a
   * dumb layout host and the facet state stays in BoardView.
   */
  filterControl?: ReactNode;
  // Activity feed panel toggle (ADR-0160, issue 1261)
  activityOpen: boolean;
  onToggleActivity: () => void;
  // More⋯ controls
  onCollapseAll: () => void;
  onExpandAll: () => void;
  showWip: boolean;
  onShowWipToggle: () => void;
  showColTints: boolean;
  onShowColTintsToggle: () => void;
  /** Per-cell card cap on/off (issue 1967, ADR-0420). */
  capCellsOn: boolean;
  onCapCellsToggle: () => void;
  evmMode: EvmMode;
  onEvmChange: (m: EvmMode) => void;
  onOpenColumns: () => void;
  onOpenCheatsheet: () => void;
  /** Open the "Recently deleted" task Trash (#2494). Absent when there is no project. */
  onOpenTrash?: () => void;
  // Public board share (#1486). Undefined for non-Admins → the item is hidden.
  onShare?: () => void;
  // Export PDF (issue 326) — rasterizes the off-screen print layout BoardView
  // mounts. Hidden at sm (a deck export is a desktop action) and disabled while
  // a generation is in flight to prevent re-entrant rasterize calls.
  onExportPdf: (destination?: 'download' | 'print') => void;
  exportingPdf: boolean;
}

const SORT_LABELS: Record<BoardSortKey, string> = {
  priority: 'Priority',
  start_date: 'Start date',
  percent_complete: '% complete',
};

const DENSITY_LABELS: Record<BoardDensity, string> = {
  compact: 'Compact',
  comfortable: 'Comfortable',
  detailed: 'Detailed',
};

const EVM_LABELS: Record<EvmMode, string> = {
  off: 'Off',
  spi: 'SPI',
  cpi: 'CPI',
  both: 'Both',
};

const GROUP_LABELS: Record<Exclude<BoardGroupMode, 'sprint'>, string> = {
  phase: 'Phase',
  assignee: 'By assignee',
  epic: 'By epic',
};

// ---------------------------------------------------------------------------
// ChipRadioGroup — roving-tabindex radiogroup for toolbar chip popovers
// ---------------------------------------------------------------------------

/**
 * Roving-tabindex radiogroup for toolbar chip popovers (web rule 167).
 *
 * Arrow keys (Up/Down/Left/Right) move focus without committing; selection
 * commits via click, Enter, or Space (native button behaviour). The tab stop
 * tracks the current selection so the group is reachable in a single Tab press
 * when the popover opens.
 *
 * The canonical pattern is ScheduleViewModeToggle (immediate-commit) and
 * PulseRadioGroup (deferred-commit). This helper uses deferred-commit so the
 * user can scan options before selecting — appropriate for these multi-option
 * chip popovers.
 */
function ChipRadioGroup<K extends string>({
  ariaLabel,
  options,
  selected,
  onChange,
  className = 'flex flex-col gap-0.5',
}: {
  ariaLabel: string;
  options: ReadonlyArray<{
    value: K;
    label: string;
    ariaLabel?: string;
    icon?: ComponentType<{ className?: string; 'aria-hidden'?: boolean | 'true' | 'false' }>;
  }>;
  selected: K;
  onChange: (value: K) => void;
  className?: string;
}) {
  const selectedIdx = options.findIndex((o) => o.value === selected);
  // focusIdx tracks which button holds tabIndex=0. Starts on the current
  // selection so the first Tab into the open popover lands on the active option.
  const [focusIdx, setFocusIdx] = useState(Math.max(0, selectedIdx));
  const refs = useRef<Array<HTMLButtonElement | null>>([]);

  // Sync the roving tab stop when the external selection changes.
  useEffect(() => {
    const idx = options.findIndex((o) => o.value === selected);
    if (idx >= 0) setFocusIdx(idx);
  }, [selected, options]);

  function onKeyDown(e: KeyboardEvent<HTMLButtonElement>, idx: number) {
    let next: number;
    if (e.key === 'ArrowDown' || e.key === 'ArrowRight') {
      next = (idx + 1) % options.length;
    } else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') {
      next = (idx - 1 + options.length) % options.length;
    } else if (e.key === 'Home') {
      next = 0;
    } else if (e.key === 'End') {
      next = options.length - 1;
    } else {
      return;
    }
    e.preventDefault();
    setFocusIdx(next);
    refs.current[next]?.focus();
  }

  return (
    <div role="radiogroup" aria-label={ariaLabel} className={className}>
      {options.map((opt, i) => {
        const isSelected = opt.value === selected;
        return (
          <button
            key={opt.value}
            ref={(el) => {
              refs.current[i] = el;
            }}
            type="button"
            role="radio"
            aria-checked={isSelected}
            aria-label={opt.ariaLabel}
            tabIndex={i === focusIdx ? 0 : -1}
            onClick={() => onChange(opt.value)}
            onKeyDown={(e) => onKeyDown(e, i)}
            className={[
              'inline-flex items-center gap-2 rounded-control px-2 py-1 text-left text-xs',
              'focus:ring-2 focus:ring-brand-primary focus:outline-none',
              isSelected
                ? 'bg-brand-primary/10 text-brand-primary'
                : 'text-neutral-text-primary hover:bg-neutral-surface-raised',
            ].join(' ')}
          >
            {opt.icon && <opt.icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

// Option arrays for each chip ------------------------------------------------

function groupOptions(sprintNoun: string | undefined) {
  return [
    { value: 'phase' as BoardGroupMode, label: GROUP_LABELS.phase },
    ...(sprintNoun ? [{ value: 'sprint' as BoardGroupMode, label: `By ${sprintNoun}` }] : []),
    { value: 'assignee' as BoardGroupMode, label: GROUP_LABELS.assignee },
    { value: 'epic' as BoardGroupMode, label: GROUP_LABELS.epic },
  ];
}

const SORT_OPTIONS = [
  { value: 'priority' as BoardSortKey, label: 'Priority' },
  { value: 'start_date' as BoardSortKey, label: 'Start date' },
  { value: 'percent_complete' as BoardSortKey, label: '% complete' },
] as const;

// Each density option carries a small layout-preview icon (issue #1925) so the
// menu shows that Compact is the single-line "bar" view, not just its name.
const DENSITY_OPTIONS = [
  {
    value: 'compact' as BoardDensity,
    label: 'Compact',
    ariaLabel: 'Board card density: Compact',
    icon: DensityCompactIcon,
  },
  {
    value: 'comfortable' as BoardDensity,
    label: 'Comfortable',
    ariaLabel: 'Board card density: Comfortable',
    icon: DensityComfortableIcon,
  },
  {
    value: 'detailed' as BoardDensity,
    label: 'Detailed',
    ariaLabel: 'Board card density: Detailed',
    icon: DensityDetailedIcon,
  },
] as const;

const BACKLOG_DENSITY_OPTIONS = [
  {
    value: 'compact' as BacklogDensity,
    label: 'Compact',
    ariaLabel: 'Compact',
    icon: DensityCompactIcon,
  },
  {
    value: 'comfortable' as BacklogDensity,
    label: 'Comfortable',
    ariaLabel: 'Comfortable',
    icon: DensityComfortableIcon,
  },
  {
    // Stored value stays `full` so saved preferences survive; the label matches
    // the board's third tier.
    value: 'full' as BacklogDensity,
    label: 'Detailed',
    ariaLabel: 'Detailed',
    icon: DensityDetailedIcon,
  },
] as const;

export function CalmToolbar(props: CalmToolbarProps) {
  const copy = useInboxCopy();
  const [openChip, setOpenChip] = useState<'group' | 'sort' | 'density' | 'more' | null>(null);
  const toggle = (chip: typeof openChip) => setOpenChip((prev) => (prev === chip ? null : chip));
  // Memoized: ChipRadioGroup re-seats its roving tab stop when `options` changes.
  const sprintAwareGroupOptions = useMemo(
    () => groupOptions(props.sprintGroupNoun),
    [props.sprintGroupNoun],
  );
  const moreRef = useRef<HTMLButtonElement>(null);
  // An overlay opened from More must not leave the popover's Escape listener live
  // under it. Focus the chip first so the overlay records a mounted opener.
  const closeMoreThen = (open: () => void) => () => {
    moreRef.current?.focus();
    setOpenChip(null);
    open();
  };

  // #568 rules 110–112: My tasks / At-risk / Cost are secondary. Icon-only at
  // md, collapse into ToolbarOverflowMenu at sm. Group / Sort / Density and
  // LayoutSwitcher remain visible at every width.
  const breakpoint = useBreakpoint();
  const hideQuietToggleLabels = breakpoint === 'md';
  const showQuietTogglesInline = breakpoint !== 'sm';
  const { user: currentUser } = useCurrentUser();

  return (
    <div
      role="toolbar"
      aria-label="Board toolbar"
      // The bar grows to 44px on touch-reachable breakpoints so the 44px-floored
      // controls (rule 5) sit centered instead of overhanging a fixed 40px row;
      // relaxes to the dense 40px height at md where the controls relax too.
      className="flex-shrink-0 border-b border-neutral-border bg-neutral-surface px-4 h-11 md:h-10 flex flex-nowrap items-center gap-3 text-xs"
    >
      {/* Identity block — project name truncates and activity stats hide
          below lg to keep the toolbar inside its h-10 row at md (#568 rule 113).
          Block is flex-shrink-0 so the name never collapses to zero width when
          the toolbar is crowded; secondary controls (toggles, overflow) absorb
          the space pressure instead. */}
      <div className="flex flex-shrink-0 items-center gap-2">
        <BoardViewDropdown
          projectId={props.projectId}
          currentConfig={props.currentViewConfig}
          activeViewId={props.activeViewId}
          onApply={props.onApplyView}
          currentUserId={currentUser?.id}
        />
        <BoardSprintSwitcher
          sprints={props.sprints}
          selectedSprintId={props.selectedSprintId}
          onSelectSprint={props.onSelectSprint}
        />
        {props.projectName && (
          <span className="text-neutral-text-primary font-medium truncate max-w-[160px]">
            {props.projectName}
          </span>
        )}
        <span className="hidden lg:inline text-neutral-text-secondary tppm-mono whitespace-nowrap">
          {props.activeCount} active ·{' '}
          <Tooltip content={copy.countFilter}>
            <span>{copy.toolbarCount(props.backlogCount)}</span>
          </Tooltip>
        </span>
      </div>

      <span aria-hidden="true" className="h-4 w-px bg-neutral-border" />

      {/* Card search (issue 323) — leads the primary controls. */}
      <BoardSearchControl
        value={props.searchQuery}
        onChange={props.onSearchQueryChange}
        matchCount={props.searchMatchCount}
        isSearching={props.isSearching}
        inputRef={props.searchInputRef}
      />

      <span aria-hidden="true" className="h-4 w-px bg-neutral-border" />

      {/* Primary chips */}
      <ToolbarChip
        label="Group"
        value={
          props.groupBy === 'sprint'
            ? `By ${props.sprintGroupNoun ?? 'sprint'}`
            : GROUP_LABELS[props.groupBy]
        }
        ariaLabel="Group lanes by"
        isOpen={openChip === 'group'}
        onToggle={() => toggle('group')}
      >
        <ChipRadioGroup
          ariaLabel="Group lanes by"
          options={sprintAwareGroupOptions}
          selected={props.groupBy}
          onChange={(key) => {
            props.onGroupByChange(key);
            setOpenChip(null);
          }}
        />
        <p className="px-2 pt-1 text-xs text-neutral-text-secondary">
          Team grouping is coming in a later release.
        </p>
      </ToolbarChip>

      <ToolbarChip
        label="Sort"
        value={SORT_LABELS[props.sort]}
        ariaLabel="Sort tasks by"
        isOpen={openChip === 'sort'}
        onToggle={() => toggle('sort')}
      >
        <ChipRadioGroup
          ariaLabel="Sort tasks by"
          options={SORT_OPTIONS}
          selected={props.sort}
          onChange={(key) => {
            props.onSortChange(key);
            setOpenChip(null);
          }}
        />
      </ToolbarChip>

      <ToolbarChip
        label="Density"
        value={DENSITY_LABELS[props.density]}
        ariaLabel="Card density"
        isOpen={openChip === 'density'}
        onToggle={() => toggle('density')}
      >
        <div className="flex flex-col gap-2">
          <fieldset className="flex flex-col gap-0.5">
            <legend className="px-2 py-1 text-xs font-semibold text-neutral-text-secondary uppercase tracking-wide">
              Board cards
            </legend>
            <ChipRadioGroup
              ariaLabel="Board card density"
              options={DENSITY_OPTIONS}
              selected={props.density}
              onChange={props.onDensityChange}
            />
          </fieldset>
          <fieldset className="flex flex-col gap-0.5 border-t border-neutral-border pt-2">
            <legend className="px-2 py-1 text-xs font-semibold text-neutral-text-secondary uppercase tracking-wide">
              {copy.densityHeading}
            </legend>
            <ChipRadioGroup
              ariaLabel={copy.densityLabel}
              options={BACKLOG_DENSITY_OPTIONS.map((o) => ({
                ...o,
                ariaLabel: `${copy.densityLabel}: ${o.ariaLabel}`,
              }))}
              selected={props.backlogDensity}
              onChange={props.onBacklogDensityChange}
            />
          </fieldset>
        </div>
      </ToolbarChip>

      {/* Board zoom (issue 379) — desk task, hidden on mobile; independent of Density. */}
      {breakpoint !== 'sm' && (
        <BoardZoomControl zoom={props.zoom} onZoomChange={props.onZoomChange} />
      )}

      <span aria-hidden="true" className="h-4 w-px bg-neutral-border" />

      {/* Activity feed panel toggle — a first-class board surface (ADR-0160), so it
          stays visible rather than folding into the quiet-toggle group. */}
      <ToolbarToggle
        icon="≡"
        label="Activity"
        ariaLabel="Board activity feed"
        pressed={props.activityOpen}
        onToggle={props.onToggleActivity}
        title="Show the board activity feed"
        hideLabel={hideQuietToggleLabels}
      />

      <span aria-hidden="true" className="h-4 w-px bg-neutral-border" />

      {/* Facet filter control (issue 1091) — always visible; owns its own popover.
          Sits with the filter-lens cluster (My tasks / At-risk). */}
      {props.filterControl}

      {showQuietTogglesInline && (
        <>
          {/* Quiet pill toggles — secondary controls (#568 rule 110) */}
          <ToolbarToggle
            icon={<StarIcon className="h-3.5 w-3.5" aria-hidden="true" />}
            label="My tasks"
            pressed={props.myTasksEnabled}
            onToggle={props.onMyTasksToggle}
            disabled={props.myTasksLoading}
            title="Show only tasks assigned to you"
            hideLabel={hideQuietToggleLabels}
          />
          <ToolbarToggle
            icon={<WarningIcon className="h-3.5 w-3.5" aria-hidden="true" />}
            label="At-risk"
            ariaLabel="Risk-linked only"
            pressed={props.riskLinkedOnly}
            onToggle={props.onRiskLinkedToggle}
            title="Only show tasks linked to a risk"
            hideLabel={hideQuietToggleLabels}
          />
          <ToolbarToggle
            icon={<ToolsIcon className="h-3.5 w-3.5" aria-hidden="true" />}
            label="Tech debt"
            ariaLabel="Tech-debt only"
            pressed={props.debtOnly}
            onToggle={props.onDebtOnlyToggle}
            title="Only show tech-debt tasks"
            hideLabel={hideQuietToggleLabels}
          />
          <ToolbarToggle
            icon="$"
            label="Cost"
            ariaLabel="Show cost"
            pressed={props.showCost}
            onToggle={props.onShowCostToggle}
            title="Show planned vs. actual cost on cards"
            hideLabel={hideQuietToggleLabels}
          />

          <span aria-hidden="true" className="h-4 w-px bg-neutral-border" />
        </>
      )}

      {breakpoint === 'sm' && (
        <ToolbarOverflowMenu
          triggerAriaLabel="Board secondary controls"
          align="left"
          items={
            [
              {
                kind: 'checkbox',
                id: 'my-tasks',
                label: 'My tasks',
                checked: props.myTasksEnabled,
                onChange: props.onMyTasksToggle,
                disabled: props.myTasksLoading,
                icon: <StarIcon className="h-3.5 w-3.5" aria-hidden="true" />,
              },
              {
                kind: 'checkbox',
                id: 'at-risk',
                label: 'Risk-linked only',
                checked: props.riskLinkedOnly,
                onChange: props.onRiskLinkedToggle,
                icon: <WarningIcon className="h-3.5 w-3.5" aria-hidden="true" />,
              },
              {
                kind: 'checkbox',
                id: 'tech-debt',
                label: 'Tech-debt only',
                checked: props.debtOnly,
                onChange: props.onDebtOnlyToggle,
                icon: <ToolsIcon className="h-3.5 w-3.5" aria-hidden="true" />,
              },
              {
                kind: 'checkbox',
                id: 'cost',
                label: 'Show cost',
                checked: props.showCost,
                onChange: props.onShowCostToggle,
                icon: '$',
              },
            ] as ToolbarOverflowItem[]
          }
        />
      )}

      <LayoutSwitcher layout={props.layout} onChange={props.onLayoutChange} />

      <span aria-hidden="true" className="h-4 w-px bg-neutral-border" />

      {/* Columns & WIP limits (#1960) — a primary, always-visible affordance that
          opens BoardSettingsPanel. Previously the only entry point was the
          "⚙ Columns…" item buried in the ⋯ More overflow, so schedulers could not
          find where to set a column's WIP limit. The panel self-handles readOnly
          for non-schedulers, so the button stays visible to everyone. */}
      <button
        type="button"
        onClick={props.onOpenColumns}
        aria-label="Board columns & WIP limits"
        title="Board columns & WIP limits"
        className={[
          // 28px icon button; expand the hit area to the 44px touch target
          // (rule 5) with an invisible before:inset pad instead of a min-w/min-h
          // floor. A min-width floor overrides the flex item's implicit
          // `min-width:auto` and lets the button collapse to zero width in this
          // crowded flex-nowrap toolbar; the pseudo-element pad is layout-neutral.
          'relative inline-flex items-center justify-center w-7 h-7 rounded-full',
          "before:absolute before:inset-[-8px] before:content-['']",
          'text-neutral-text-primary hover:bg-neutral-surface-raised',
          'focus:ring-2 focus:ring-brand-primary focus:ring-offset-1',
          'focus:outline-none',
        ].join(' ')}
      >
        <SlidersIcon className="h-4 w-4" aria-hidden="true" />
      </button>

      <div className="ml-auto">
        <ToolbarChip
          label="More"
          value="⋯"
          ariaLabel="More board controls"
          isOpen={openChip === 'more'}
          onToggle={() => toggle('more')}
          align="right"
          triggerRef={moreRef}
        >
          <div className="flex flex-col gap-1 min-w-[240px]">
            <MoreItem onClick={props.onCollapseAll}>Collapse all lanes</MoreItem>
            <MoreItem onClick={props.onExpandAll}>Expand all lanes</MoreItem>
            <MoreCheckbox
              checked={props.showWip}
              onChange={props.onShowWipToggle}
              label="Show WIP limits"
            />
            <MoreCheckbox
              checked={props.showColTints}
              onChange={props.onShowColTintsToggle}
              label="Column tints"
              ariaLabel="Show column tints"
            />
            <MoreCheckbox
              checked={props.capCellsOn}
              onChange={props.onCapCellsToggle}
              label="Cap tall cells"
              ariaLabel="Cap tall cells — collapse calm overflow past six cards per cell"
            />
            <label className="flex items-center justify-between gap-2 px-2 py-1 text-xs text-neutral-text-primary">
              {/* A bare "EVM" in a display menu is the hardest kind of token to
                  decode — there is no value beside it to infer meaning from
                  (#2389, rule 287). */}
              <Tooltip content={ABBREVIATIONS.EVM}>
                <span className="focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1">
                  EVM
                </span>
              </Tooltip>
              <select
                value={props.evmMode}
                onChange={(e) => props.onEvmChange(e.target.value as EvmMode)}
                aria-label="EVM indicators"
                className="border border-neutral-border rounded-control px-1.5 py-0.5 focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:outline-none"
              >
                {(Object.keys(EVM_LABELS) as EvmMode[]).map((m) => (
                  <option key={m} value={m}>
                    {EVM_LABELS[m]}
                  </option>
                ))}
              </select>
            </label>
            {props.onShare && (
              <MoreItem
                onClick={closeMoreThen(props.onShare)}
                ariaLabel="Share this board with a public link"
              >
                <ExternalLinkIcon
                  aria-hidden="true"
                  className="mr-1 inline-block h-3 w-3 align-[-0.125em]"
                />
                Share this board…
              </MoreItem>
            )}
            {props.onOpenTrash && (
              <MoreItem
                onClick={closeMoreThen(props.onOpenTrash)}
                ariaLabel="Recently deleted tasks — restore a task deleted from this project"
              >
                🗑 Recently deleted…
              </MoreItem>
            )}
            <MoreItem onClick={closeMoreThen(props.onOpenCheatsheet)}>
              ? Keyboard shortcuts
            </MoreItem>
            {showQuietTogglesInline && (
              <MoreItem
                onClick={() => props.onExportPdf('download')}
                disabled={props.exportingPdf}
                ariaBusy={props.exportingPdf}
                ariaLabel="Export the board as a PDF"
              >
                {/* The icon is constant and the label carries the state — the busy
                    hourglass was a second, redundant channel that `ariaBusy` already
                    covers, and no house SVG means "waiting". */}
                <DownloadIcon
                  aria-hidden="true"
                  className="mr-1 inline-block h-3 w-3 align-[-0.125em]"
                />
                {props.exportingPdf ? 'Generating PDF…' : 'Export PDF'}
              </MoreItem>
            )}
            {showQuietTogglesInline && (
              <MoreItem
                onClick={() => props.onExportPdf('print')}
                disabled={props.exportingPdf}
                ariaBusy={props.exportingPdf}
                ariaLabel="Print the board"
              >
                <PrinterIcon
                  aria-hidden="true"
                  className="mr-1 inline-block h-3 w-3 align-[-0.125em]"
                />
                Print board
              </MoreItem>
            )}
          </div>
        </ToolbarChip>
      </div>
    </div>
  );
}

function MoreItem({
  onClick,
  ariaLabel,
  disabled,
  ariaBusy,
  children,
}: {
  onClick: () => void;
  ariaLabel?: string;
  disabled?: boolean;
  ariaBusy?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-busy={ariaBusy}
      aria-label={ariaLabel}
      // not a placeholder (rule 122 scope): disabled while the export is pending
      className="rounded-control px-2 py-1 text-left text-xs text-neutral-text-primary hover:bg-neutral-surface-raised focus:ring-2 focus:ring-brand-primary focus:outline-none disabled:opacity-50"
    >
      {children}
    </button>
  );
}

function MoreCheckbox({
  checked,
  onChange,
  label,
  ariaLabel,
}: {
  checked: boolean;
  onChange: () => void;
  label: string;
  ariaLabel?: string;
}) {
  return (
    <label className="flex items-center gap-2 px-2 py-1 text-xs text-neutral-text-primary cursor-pointer select-none">
      <input
        type="checkbox"
        checked={checked}
        onChange={onChange}
        className="accent-brand-primary"
        aria-label={ariaLabel ?? label}
      />
      {label}
    </label>
  );
}
