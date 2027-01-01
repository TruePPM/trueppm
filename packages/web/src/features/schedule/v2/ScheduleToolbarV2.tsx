import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { useAnchoredPopover } from '@/hooks/useAnchoredPopover';
import { ZoomControl } from '../ZoomControl';
import { QuarterModeControl } from '../QuarterModeControl';
import { useFiscalYearStartMonth } from '@/hooks/useFiscalYearStartMonth';
import type {
  ScheduleDisplayOptionKey,
  ScheduleDisplayOptions,
} from '@/hooks/useScheduleDisplayOptions';
import { useScheduleStore } from '@/stores/scheduleStore';
import { useDemotionAnnounce } from '../toolbar/useDemotionAnnounce';
import { FilterBar } from '@/components/filters/shared/FilterBar';
import type { ViewFilters } from '@/components/filters/shared/useViewFilters';
import type { SavedViews } from '@/features/savedViews/useSavedViews';
import { TOOLBAR_FLEX_ATTR } from '../toolbar/toolbarLadder';
import { ROW_VOCABULARY } from '../rowVocabulary';
import { describeInsertTarget, type InsertTarget } from '../buildMode/insertTarget';
import {
  INSERT_TARGET_STATEMENT_ID,
  ScheduleInsertTargetStatement,
} from '../ScheduleInsertTargetStatement';
import {
  demotedCommands,
  overflowCommandCount,
  overflowLabel,
  resolveV2Composition,
  SCHEDULE_V2_LADDER,
  type ScheduleV2Composition,
} from './scheduleV2Ladder';
import { useLadderFit } from './useLadderFit';

/** One row of a v2 toolbar menu. */
export type V2MenuItem =
  | { kind: 'heading'; label: string }
  | { kind: 'item'; label: string; onSelect: () => void; disabled?: boolean; shortcut?: string }
  | {
      kind: 'checkbox' | 'radio';
      label: string;
      checked: boolean;
      onSelect: () => void;
      disabled?: boolean;
    };

/** One v1 action carried into the v2 overflow (#5106's parity decision). */
export interface V2ActionItem {
  label: string;
  onSelect: () => void;
  disabled?: boolean;
  shortcut?: string;
}

/** A row of an action section: an action, or a setting that belongs beside it. */
export type V2SectionItem = V2ActionItem | Extract<V2MenuItem, { checked: boolean }>;

/**
 * A titled group of those actions. `start` sections sit above Structure (the
 * authoring acts: Add milestone, Add phase); `end` sections follow Export (the
 * project-level acts: baselines, imports, share, recently deleted, mode).
 */
export interface V2ActionSection {
  heading: string;
  position: 'start' | 'end';
  items: V2SectionItem[];
}

/**
 * The 44x44 hit target of rule 5, built per rule 330: a `before:` box SIZED
 * from explicit lengths and centered on the control, never `inset`-ed (an
 * inset box resolves against the padding box and comes out `2×border` short).
 * The control keeps its 32px visual height, so the measured ladder's widths
 * are unchanged; the cushion only adds hit area above and below, and to the
 * sides of a control narrower than 44px (the icon-only Add item).
 */
export const HIT_TARGET =
  "relative before:absolute before:left-1/2 before:top-1/2 before:h-11 before:w-[max(100%,2.75rem)] before:-translate-x-1/2 before:-translate-y-1/2 before:content-['']";

/** Menu panel width; the anchored popover clamps it to the viewport. */
const MENU_WIDTH = 256;

// not a placeholder (rule 122 scope): disabled while the request is pending
const BTN = `${HIT_TARGET} inline-flex h-8 shrink-0 items-center gap-1 rounded-control border border-neutral-border px-3 text-xs font-medium text-neutral-text-primary hover:bg-neutral-surface-raised focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary disabled:opacity-50`;
const BTN_ON = 'bg-brand-primary/10 border-brand-primary';

/**
 * A menu button whose popover is a `role="menu"`. Opening moves focus to the
 * first item; Arrow keys move; Escape closes and hands focus back to the
 * trigger, and Tab closes and continues from the trigger, so the toolbar's
 * single tab stop is never lost inside a popover.
 *
 * The panel is portaled to `document.body` and positioned by
 * `useAnchoredPopover` (web-rule 253): rendered inside the 44px bar it was
 * clipped by the bar's overflow, so its items were present and "visible" to
 * Playwright but not hittable by a pointer.
 */
function V2Menu({
  label,
  accessibleName,
  items,
  testId,
  align,
}: {
  label: ReactNode;
  accessibleName: string;
  items: V2MenuItem[];
  testId: string;
  align: 'left' | 'right';
}) {
  const [open, setOpen] = useState(false);
  // Roving tabindex inside the menu: the item holding focus is the one with
  // tabIndex 0. It also keeps the scrollable panel keyboard-reachable for axe's
  // scrollable-region-focusable, which does not count tabIndex -1 descendants.
  const firstEnabled = items.find((it) => it.kind !== 'heading' && !it.disabled)?.label ?? null;
  const [activeItem, setActiveItem] = useState<string | null>(null);
  const rovingLabel = activeItem ?? firstEnabled;
  const dismiss = useCallback(() => setOpen(false), []);
  const { triggerRef, popoverRef, popoverStyle } = useAnchoredPopover<
    HTMLButtonElement,
    HTMLDivElement
  >({ open, width: MENU_WIDTH, estimatedHeight: 320, align, onDismiss: dismiss });

  const focusables = () =>
    Array.from(
      popoverRef.current?.querySelectorAll<HTMLElement>(
        '[role^="menuitem"]:not([aria-disabled="true"])',
      ) ?? [],
    );

  useEffect(() => {
    if (!open) setActiveItem(null);
    if (open) focusables()[0]?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const close = (refocus: boolean) => {
    setOpen(false);
    if (refocus) triggerRef.current?.focus();
  };

  const onMenuKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const list = focusables();
    const i = list.indexOf(document.activeElement as HTMLElement);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      e.stopPropagation();
      const d = e.key === 'ArrowDown' ? 1 : -1;
      list[(i + d + list.length) % list.length]?.focus();
    } else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      e.stopPropagation();
      (e.key === 'Home' ? list[0] : list.at(-1))?.focus();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close(true);
    } else if (e.key === 'Tab') {
      // The portaled panel sits at the end of <body>, so the browser's own Tab
      // would leave the page. Hand focus to the trigger first; the default
      // action then moves on from there.
      e.stopPropagation();
      close(true);
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      // React events bubble through the portal: keep the toolbar's roving
      // handler from stealing focus out of the menu.
      e.stopPropagation();
    }
  };

  const sectionOf: string[] = [];
  let currentSection = '';
  for (const it of items) {
    if (it.kind === 'heading') currentSection = it.label;
    sectionOf.push(currentSection);
  }

  // The hook's maxHeight is the real gap to the viewport edge (web-rule 351);
  // the design's own cap still applies on a tall window.
  const panelStyle =
    popoverStyle &&
    ({
      ...popoverStyle,
      maxHeight:
        typeof popoverStyle.maxHeight === 'number'
          ? `min(${popoverStyle.maxHeight}px, 70vh, 28rem)`
          : 'min(70vh, 28rem)',
    } as const);

  return (
    <div className="shrink-0">
      <button
        ref={triggerRef}
        type="button"
        className={BTN}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={accessibleName}
        data-testid={testId}
        onClick={() => setOpen((o) => !o)}
      >
        {label}
      </button>
      {panelStyle &&
        createPortal(
          <div
            ref={popoverRef}
            role="menu"
            tabIndex={-1}
            aria-label={accessibleName}
            data-testid={`${testId}-menu`}
            onKeyDown={onMenuKey}
            style={panelStyle}
            className="z-50 max-h-[min(70vh,28rem)] overflow-y-auto rounded-control border border-neutral-border bg-neutral-surface py-1 shadow-pop"
          >
            {items.map((it, idx) => {
              // The heading a row sits under, stamped on the row so a reader of
              // the DOM (and the count's e2e check) can tell a Columns checkbox
              // from a command.
              const section = sectionOf[idx];
              if (it.kind === 'heading') {
                return (
                  <div
                    key={`h-${idx}`}
                    role="presentation"
                    className="px-3 pb-1 pt-2 text-xs font-semibold uppercase tracking-wide text-neutral-text-secondary"
                  >
                    {it.label}
                  </div>
                );
              }
              const select = () => {
                if (it.disabled) return;
                it.onSelect();
                close(true);
              };
              return (
                <div
                  key={it.label}
                  role={it.kind === 'item' ? 'menuitem' : `menuitem${it.kind}`}
                  aria-checked={it.kind === 'item' ? undefined : it.checked}
                  aria-disabled={it.disabled ? true : undefined}
                  aria-keyshortcuts={it.kind === 'item' ? it.shortcut : undefined}
                  data-section={section || undefined}
                  tabIndex={it.label === rovingLabel ? 0 : -1}
                  onFocus={() => setActiveItem(it.label)}
                  onClick={select}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      select();
                    }
                  }}
                  // Rows are 44px tall (rule 5), not 32px with a cushion:
                  // stacked rows' cushions would overlap one another, so each
                  // row would still own only a 32px band of the pointer.
                  // not a placeholder (rule 122 scope): disabled when the toolbar item is unavailable (boundary)
                  className="flex min-h-11 cursor-pointer items-center gap-2 px-3 text-sm text-neutral-text-primary hover:bg-neutral-surface-raised focus:bg-neutral-surface-raised focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand-primary aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                >
                  {it.kind !== 'item' && (
                    <span aria-hidden="true" className="w-3">
                      {it.checked ? '✓' : ''}
                    </span>
                  )}
                  {it.label}
                </div>
              );
            })}
          </div>,
          document.body,
        )}
    </div>
  );
}

/** Every input that changes the bar's content width without changing its box (rule 343). */
export function ladderSignature(
  p: Pick<
    ScheduleToolbarV2Props,
    | 'baselineAvailable'
    | 'planStateKey'
    | 'canAddTask'
    | 'baselineShown'
    | 'baselineBarsDrawn'
    | 'baselineLabel'
    | 'filter'
    | 'filterViewOnlyCount'
    | 'insertTarget'
    | 'readoutsKey'
    | 'sprintWindowsDrawn'
  >,
  zoomLevel: string,
): string {
  return [
    p.baselineAvailable,
    p.planStateKey,
    p.canAddTask,
    p.baselineShown,
    p.baselineBarsDrawn,
    p.baselineLabel,
    // What the Filter zone's rigid parts say: button count, result line, chips or none.
    p.filter.entries.map((e) => e.label).join(','),
    p.filter.chipsHidden,
    p.filter.status,
    `${p.filter.matching}/${p.filter.total}`,
    p.filterViewOnlyCount,
    p.insertTarget && describeInsertTarget(p.insertTarget),
    p.readoutsKey,
    p.sprintWindowsDrawn,
    zoomLevel,
  ].join('|');
}

export interface ScheduleToolbarV2Props {
  onFit: () => void;
  canAddTask: boolean;
  onAddTask: () => void;
  createPending: boolean;
  onToday: () => void;
  /** The plan-state readout (#3260); `compact` once the ladder has conceded anything. */
  planState?: (compact: boolean) => ReactNode;
  /** Changes when the readout's own width can change. */
  planStateKey?: string;
  /** Whether this reader may edit, and in which mode (`access`), and the changes made so far (`trail`). */
  readouts?: (part: 'access' | 'trail', compact: boolean) => ReactNode;
  /** Changes when the width of either readout can change. */
  readoutsKey?: string;
  /** The row Add item acts after. Absent on a phone, where it opens the form. */
  insertTarget?: InsertTarget;
  /** Set to the More button, which outlives everything that hands focus back to it. */
  moreButtonRef?: RefObject<HTMLButtonElement | null>;
  /** False when there is no baseline to draw: the toggle is then absent. */
  baselineAvailable: boolean;
  baselineShown: boolean;
  /** True once baseline bars are actually drawable (detail resolved); the legend's Baseline entry keys on it, so it changes the bar's content width. */
  baselineBarsDrawn: boolean;
  /** The legend's name for a drawn non-active baseline; also a width input. */
  baselineLabel?: string;
  onToggleBaseline: () => void;
  /** The project's saved views, listed in the filter panel. */
  savedViews?: SavedViews;
  /** The shared filter, which this bar mounts as its flexible zone. */
  filter: ViewFilters;
  /** The Schedule's own rows for the filter panel, and how many of them are on. */
  filterViewOnly: ReactNode;
  filterViewOnlyCount: number;
  /** Is there a selection to group? Disabled, with the act still named, when not. */
  canGroup: boolean;
  /** Absent for a reader without edit rights: the act is then not offered at all. */
  onGroup?: () => void;
  columns: { key: string; label: string; visible: boolean }[];
  onToggleColumn: (key: string) => void;
  onExpandAll: () => void;
  onCollapseAll: () => void;
  /** Nothing to fold, or folds are ignored: both rows are listed but disabled (#5658). */
  foldDisabled?: boolean;
  dependencyLinesShown: boolean;
  onToggleDependencyLines: () => void;
  /** Draw every link and on-bar label however crowded the chart is. */
  showAllAtAnyDensity: boolean;
  onToggleShowAll: () => void;
  exportItems: { label: string; onSelect: () => void; disabled?: boolean }[];
  /** Rendered in the bar while the ladder keeps it there. */
  legend: (placement: 'bar') => ReactNode;
  /** Told when the legend relocates, so the timeline header can host it. */
  onLegendPlacementChange: (placement: ScheduleV2Composition['legend']) => void;
  /**
   * The v1 acts that have no control of their own in the v2 bar (#5106): one
   * overflow menu holds them, so none is unreachable under the flag.
   */
  actionSections?: V2ActionSection[];
  /** Extra Structure rows (Ungroup, Undo), listed after Group. */
  structureExtras?: V2ActionItem[];
  /**
   * Phone layout (<768px, #5106): the list beneath draws no zoomable canvas,
   * no baseline bars, no dependency arrows, no columns and no folding outline,
   * so Zoom, Baseline, Group, Expand all, Collapse all, Dependency links and Columns are not
   * offered there — a control that does nothing is worse than an absent one.
   */
  phone?: boolean;
  /**
   * The Schedule's stored view settings. With both, the overflow gains a View
   * section: the Grid/Timeline layout and the Display menu's outline rows.
   */
  displayOptions?: ScheduleDisplayOptions;
  onToggleDisplayOption?: (key: ScheduleDisplayOptionKey) => void;
  /** The sprint window switch. Absent when the project has no window to paint. */
  sprintWindows?: { label: string; shown: boolean; onToggle: () => void };
  /** The legend is carrying its Sprint window entry; a width input. */
  sprintWindowsDrawn?: boolean;
}

/** v1's Display → Outline rows, under the names it gives them. */
const OUTLINE_OPTIONS = [
  ['comfortableRows', 'Comfortable rows'],
  ['enterCreatesRow', 'Enter creates a new row'],
  ['coach', 'How-to bar'],
] as const;

/**
 * The shell v2 Schedule toolbar (#4796): three primary controls that never
 * fold, three inline ones that demote by the measured ladder of rule 343, and
 * a labeled overflow whose accessible name carries its count.
 *
 * Keyboard: a single tab stop with roving focus (WAI-ARIA toolbar pattern) —
 * Arrow Left/Right/Home/End move between controls; a popover's own keys stay
 * inside it.
 */
export function ScheduleToolbarV2(props: ScheduleToolbarV2Props) {
  const ref = useRef<HTMLDivElement>(null);
  const zoomLevel = useScheduleStore((s) => s.zoomLevel);
  // Everything that changes the bar's CONTENT width without changing its box
  // (rule 343): the legend gains/loses its Baseline entry, the filter gains a
  // count, a result line or its first chip, and the collapsed Zoom trigger shows the tier name.
  // The quarter-mode button appears by zoom and fiscal year, so both are width inputs.
  const quarterMode = useScheduleStore((s) => s.quarterMode);
  const fiscalStartMonth = useFiscalYearStartMonth();
  const viewMode = useScheduleStore((s) => s.viewMode);
  const setViewMode = useScheduleStore((s) => s.setViewMode);
  const signature = `${ladderSignature(props, zoomLevel)}|${quarterMode}|${fiscalStartMonth}`;
  const step = useLadderFit(ref, SCHEDULE_V2_LADDER, signature);
  const liveRef = useRef<HTMLSpanElement>(null);
  const overflowTriggerRef = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    overflowTriggerRef.current =
      ref.current?.querySelector<HTMLElement>('[data-testid="schedule-v2-overflow"]') ?? null;
    if (props.moreButtonRef) {
      props.moreButtonRef.current = overflowTriggerRef.current as HTMLButtonElement | null;
    }
  });
  useDemotionAnnounce({
    toolbarRef: ref,
    overflowTriggerRef,
    liveRegionRef: liveRef,
    step,
    overflowLabel: 'More',
  });
  const c = resolveV2Composition(step);
  const { onLegendPlacementChange } = props;

  useEffect(() => {
    onLegendPlacementChange(c.legend);
  }, [c.legend, onLegendPlacementChange]);

  const rovingItems = useCallback(
    () =>
      Array.from(
        ref.current?.querySelectorAll<HTMLElement>('a[href], button, select, [role="combobox"]') ??
          [],
      ).filter((el) => !el.closest('[role="menu"], [role="dialog"], [role="listbox"]')),
    [],
  );
  const current = useRef(0);

  // Re-applied after every render: the ladder changes which controls exist,
  // and a demoted control that held the stop would otherwise leave none.
  useLayoutEffect(() => {
    const items = rovingItems();
    if (items.length === 0) return;
    if (current.current >= items.length) current.current = 0;
    items.forEach((el, i) => el.setAttribute('tabindex', i === current.current ? '0' : '-1'));
  });

  // The filter's chips come and go without this component rendering (a resize refits
  // them), and a new chip would arrive as a second tab stop.
  useEffect(() => {
    const bar = ref.current;
    if (!bar) return undefined;
    const observer = new MutationObserver(() => {
      const items = rovingItems();
      const held = items.findIndex((el) => el.getAttribute('tabindex') === '0');
      current.current = held >= 0 ? held : 0;
      items.forEach((el, i) => el.setAttribute('tabindex', i === current.current ? '0' : '-1'));
    });
    observer.observe(bar, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [rovingItems]);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
    const items = rovingItems();
    const i = items.indexOf(document.activeElement as HTMLElement);
    if (i < 0) return;
    e.preventDefault();
    let next: number;
    if (e.key === 'ArrowRight') next = (i + 1) % items.length;
    else if (e.key === 'ArrowLeft') next = (i - 1 + items.length) % items.length;
    else if (e.key === 'Home') next = 0;
    else next = items.length - 1;
    items[i].setAttribute('tabindex', '-1');
    items[next].setAttribute('tabindex', '0');
    current.current = next;
    items[next].focus();
  };

  const onFocus = () => {
    const i = rovingItems().indexOf(document.activeElement as HTMLElement);
    if (i >= 0) current.current = i;
  };

  // On a phone the list has no baseline bars to toggle (see `phone`).
  const baselineOffered = props.baselineAvailable && !props.phone;
  const demoted = demotedCommands(c, baselineOffered);
  const demotedItems: V2MenuItem[] = demoted.map((d) => {
    if (d === 'today') return { kind: 'item', label: 'Today', onSelect: props.onToday };
    return {
      kind: 'checkbox',
      label: 'Baseline',
      checked: props.baselineShown,
      onSelect: props.onToggleBaseline,
    };
  });

  // The phone list has no outline to fold, no arrows and no columns, so the rows
  // that act on those are not offered there (see `phone`).
  const outlineRows: V2MenuItem[] = [
    {
      kind: 'item',
      label: 'Expand all',
      onSelect: props.onExpandAll,
      disabled: props.foldDisabled,
    },
    {
      kind: 'item',
      label: 'Collapse all',
      onSelect: props.onCollapseAll,
      disabled: props.foldDisabled,
    },
    {
      kind: 'checkbox',
      label: 'Dependency links',
      checked: props.dependencyLinesShown,
      onSelect: props.onToggleDependencyLines,
    },
    {
      kind: 'checkbox',
      label: 'All links and labels',
      checked: props.showAllAtAnyDensity,
      onSelect: props.onToggleShowAll,
    },
  ];
  const columns = props.phone ? [] : props.columns;
  // A heading with no rows under it is never drawn.
  const structureRows: V2MenuItem[] = [
    ...(props.onGroup && !props.phone
      ? [
          {
            kind: 'item',
            label: 'Group',
            onSelect: props.onGroup,
            disabled: !props.canGroup,
          } as V2MenuItem,
        ]
      : []),
    ...(props.structureExtras ?? []).map<V2MenuItem>((x) => ({ kind: 'item', ...x })),
    ...(props.phone ? [] : outlineRows),
  ];
  const { displayOptions, onToggleDisplayOption } = props;
  const viewRows: V2MenuItem[] =
    displayOptions && onToggleDisplayOption && !props.phone
      ? [
          ...(['grid', 'timeline'] as const).map<V2MenuItem>((mode) => ({
            kind: 'radio',
            label: mode === 'grid' ? 'Grid' : 'Timeline',
            checked: viewMode === mode,
            onSelect: () => setViewMode(mode),
          })),
          ...OUTLINE_OPTIONS.map<V2MenuItem>(([key, label]) => ({
            kind: 'checkbox',
            label,
            checked: displayOptions[key],
            onSelect: () => onToggleDisplayOption(key),
          })),
          ...(props.sprintWindows
            ? [
                {
                  kind: 'checkbox',
                  label: props.sprintWindows.label,
                  checked: props.sprintWindows.shown,
                  onSelect: props.sprintWindows.onToggle,
                } as V2MenuItem,
              ]
            : []),
        ]
      : [];
  const sectionRows = (position: V2ActionSection['position']): V2MenuItem[] =>
    (props.actionSections ?? [])
      .filter((sec) => sec.position === position && sec.items.length > 0)
      .flatMap<V2MenuItem>((sec) => [
        { kind: 'heading', label: sec.heading },
        ...sec.items.map<V2MenuItem>((x) => ('kind' in x ? x : { kind: 'item', ...x })),
      ]);

  const overflowItems: V2MenuItem[] = [
    ...(demotedItems.length > 0
      ? [
          { kind: 'heading', label: 'Moved here: no room at this width' } as V2MenuItem,
          ...demotedItems,
        ]
      : []),
    ...sectionRows('start'),
    ...(structureRows.length > 0
      ? [{ kind: 'heading', label: 'Structure' } as V2MenuItem, ...structureRows]
      : []),
    ...(columns.length > 0 ? [{ kind: 'heading', label: 'Columns' } as V2MenuItem] : []),
    ...columns.map<V2MenuItem>((col) => ({
      kind: 'checkbox',
      label: col.label,
      checked: col.visible,
      onSelect: () => props.onToggleColumn(col.key),
    })),
    ...(viewRows.length > 0 ? [{ kind: 'heading', label: 'View' } as V2MenuItem, ...viewRows] : []),
    ...(props.exportItems.length > 0 ? [{ kind: 'heading', label: 'Export' } as V2MenuItem] : []),
    ...props.exportItems.map<V2MenuItem>((x) => ({ kind: 'item', ...x })),
    ...sectionRows('end'),
  ];
  // The count names commands, not menu rows, and only the commands this menu
  // actually renders: Group is absent for a reader without edit rights, and a
  // count that included it would name an item the reader cannot find.
  const overflowCount = overflowCommandCount({
    group: props.onGroup !== undefined && !props.phone,
    columns: columns.length > 0,
    outlineControls: !props.phone,
    exportItems: props.exportItems.length > 0,
    demoted: demoted.length,
    actions:
      viewRows.length +
      (props.structureExtras?.length ?? 0) +
      (props.actionSections ?? []).reduce((n, sec) => n + sec.items.length, 0),
  });
  // A phone gives active chips a row of their own; there is no room beside the actions.
  const filterOwnRow = props.phone === true && props.filter.entries.length > 0;
  const { insertTarget } = props;
  const insertSentence = insertTarget ? describeInsertTarget(insertTarget) : null;
  // Enter SAVES a row that has no name yet, so Add item has nothing to add after it.
  // `aria-disabled`, not `disabled`: this bar has one tab stop, and it may be on this button.
  const addBlocked = insertTarget?.kind === 'unnamed';
  const shortReadouts = c.readouts === 'short';

  return (
    <div
      ref={ref}
      role="toolbar"
      aria-label="Schedule toolbar"
      data-testid="schedule-toolbar-v2"
      data-fit-step={step}
      data-phone={props.phone ? 'true' : undefined}
      onKeyDown={onKeyDown}
      onFocus={onFocus}
      // `overflow-x-clip`, not `overflow-hidden`: the bar must never spill
      // sideways, but `hidden` also clipped the controls' 44px hit cushions
      // (rule 330) at the bar's top and bottom edge. Menus are portaled.
      className={`flex shrink-0 items-center gap-2 overflow-x-clip border-b border-neutral-border bg-neutral-surface px-3 ${
        filterOwnRow ? 'min-h-11 flex-wrap py-1' : 'h-11'
      }`}
    >
      <div
        {...{ [TOOLBAR_FLEX_ATTR]: filterOwnRow ? 'own-row' : '' }}
        className={`flex min-w-0 ${filterOwnRow ? 'basis-full' : 'flex-1'}`}
      >
        <FilterBar
          view={props.filter}
          viewOnly={props.filterViewOnly}
          viewOnlyCount={props.filterViewOnlyCount}
          savedViews={props.savedViews}
          compact={!props.phone}
        />
      </div>
      {!props.phone && (
        <div className="flex shrink-0 items-center gap-2">
          <ZoomControl onFit={props.onFit} collapsed={c.zoom === 'select'} />
          <QuarterModeControl className={HIT_TARGET} />
        </div>
      )}
      {props.planState?.(shortReadouts || props.phone === true)}
      {props.readouts?.('access', shortReadouts)}
      {props.canAddTask && (
        <button
          type="button"
          // not a placeholder (rule 122 scope): blocked while the new row has no name (boundary)
          className={`${BTN} border-brand-primary bg-brand-primary text-white dark:text-navy-900 hover:bg-brand-primary/90 aria-disabled:cursor-not-allowed aria-disabled:opacity-50`}
          onClick={addBlocked ? undefined : props.onAddTask}
          disabled={props.createPending}
          aria-disabled={addBlocked || undefined}
          aria-describedby={insertSentence ? INSERT_TARGET_STATEMENT_ID : undefined}
          title={insertSentence ?? undefined}
          aria-label={ROW_VOCABULARY.create.toolbarLabel}
          data-testid="schedule-v2-add-task"
        >
          {c.addTask === 'labeled' ? ROW_VOCABULARY.create.toolbarButton : '+'}
        </button>
      )}
      {insertTarget && (
        <ScheduleInsertTargetStatement
          target={insertTarget}
          hasEditRights={props.canAddTask}
          density={c.insertTarget}
        />
      )}
      {props.readouts?.('trail', shortReadouts)}
      {c.today === 'bar' && (
        <button
          type="button"
          className={BTN}
          onClick={props.onToday}
          data-testid="schedule-v2-today"
        >
          Today
        </button>
      )}
      {baselineOffered && c.baseline === 'bar' && (
        <button
          type="button"
          className={`${BTN} ${props.baselineShown ? BTN_ON : ''}`}
          aria-pressed={props.baselineShown}
          onClick={props.onToggleBaseline}
          data-testid="schedule-v2-baseline"
        >
          Baseline
        </button>
      )}
      {c.legend === 'bar' && props.legend('bar')}
      <V2Menu
        testId="schedule-v2-overflow"
        align="right"
        label={
          <>
            More <span aria-hidden="true">· {overflowCount}</span>
          </>
        }
        accessibleName={overflowLabel(overflowCount)}
        items={overflowItems}
      />
      {/* Polite, mounted unconditionally, written to only on a demotion. */}
      <span
        ref={liveRef}
        role="status"
        aria-live="polite"
        data-testid="v2-demotion-live"
        className="sr-only"
      />
    </div>
  );
}
