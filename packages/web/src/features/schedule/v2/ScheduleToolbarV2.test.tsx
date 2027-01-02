import { createRef } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { parseSharedFilters, SCHEDULE_FILTERS } from '@/components/filters/shared/sharedFilters';
import type { ViewFilters } from '@/components/filters/shared/useViewFilters';
import { fireEvent, render, screen } from '@testing-library/react';
import { TOOLBAR_FLEX_ATTR } from '../toolbar/toolbarLadder';
import { DEFAULT_DISPLAY_OPTIONS } from '@/hooks/useScheduleDisplayOptions';
import { useScheduleStore } from '@/stores/scheduleStore';
import {
  HIT_TARGET,
  ladderSignature,
  ScheduleToolbarV2,
  type ScheduleToolbarV2Props,
} from './ScheduleToolbarV2';
import { auditDialogsAfterEach } from '@/test/a11y';

auditDialogsAfterEach();

/** A filter with nothing set; the shared control has its own tests. */
function filterView(over: Partial<ViewFilters> = {}): ViewFilters {
  return {
    capability: SCHEDULE_FILTERS,
    filters: parseSharedFilters(new URLSearchParams()).filters,
    entries: [],
    update: vi.fn(),
    removeEntry: vi.fn(),
    toggleMine: vi.fn(),
    clearAll: vi.fn(),
    status: 'idle',
    ids: null,
    retry: vi.fn(),
    matching: 41,
    total: 41,
    options: { owner: [], label: [], sprint: [], epic: [] },
    statusCounts: new Map(),
    governanceCounts: new Map(),
    panelOpen: false,
    setPanelOpen: vi.fn(),
    chipsHidden: false,
    announcement: '',
    filterButtonRef: createRef<HTMLButtonElement>(),
    ...over,
  };
}
const CRITICAL: ViewFilters['entries'][number] = {
  id: 'critical',
  key: 'critical',
  value: '1',
  inactiveReason: null,
  label: 'Critical',
  shortLabel: 'Critical',
  accessibleName: 'Critical',
};
const filtered = (over: Partial<ViewFilters> = {}) =>
  filterView({ entries: [CRITICAL], status: 'ready', matching: 9, ...over });

vi.mock('../ZoomControl', () => ({
  ZoomControl: ({ collapsed }: { collapsed?: boolean }) => (
    <button type="button">{collapsed ? 'Month ▾' : 'Zoom'}</button>
  ),
}));

// The quarter-mode control reads the workspace fiscal year; these renders have no query client.
const fiscal = vi.hoisted(() => ({ month: 1 }));
vi.mock('@/hooks/useFiscalYearStartMonth', () => ({
  useFiscalYearStartMonth: () => fiscal.month,
}));

function props(over: Partial<ScheduleToolbarV2Props> = {}): ScheduleToolbarV2Props {
  return {
    onFit: vi.fn(),
    canAddTask: true,
    onAddTask: vi.fn(),
    createPending: false,
    onToday: vi.fn(),
    showAllAtAnyDensity: false,
    onToggleShowAll: vi.fn(),
    baselineAvailable: true,
    baselineShown: false,
    baselineBarsDrawn: false,
    onToggleBaseline: vi.fn(),
    filter: filterView(),
    filterViewOnly: <p>Milestones only</p>,
    filterViewOnlyCount: 0,
    canGroup: false,
    onGroup: vi.fn(),
    columns: [{ key: 'owner', label: 'Owner', visible: true }],
    onToggleColumn: vi.fn(),
    onExpandAll: vi.fn(),
    onCollapseAll: vi.fn(),
    dependencyLinesShown: true,
    onToggleDependencyLines: vi.fn(),
    exportItems: [{ label: 'Export PDF…', onSelect: vi.fn() }],
    legend: () => <span>legend</span>,
    onLegendPlacementChange: vi.fn(),
    ...over,
  };
}

describe('ScheduleToolbarV2 (#4796)', () => {
  it('renders the primary and inline controls and an overflow named with its count', () => {
    render(<ScheduleToolbarV2 {...props()} />);
    expect(screen.getByRole('button', { name: 'Filter' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Add item/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Today' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Baseline' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    // Critical is a filter key now, not a second control beside the filter.
    expect(screen.queryByRole('button', { name: 'Critical only' })).toBeNull();
    expect(screen.getByRole('button', { name: 'More schedule actions, 7 items' })).toHaveAttribute(
      'aria-haspopup',
      'menu',
    );
  });

  it('omits Baseline and Add item when they have nothing to act on', () => {
    render(<ScheduleToolbarV2 {...props({ baselineAvailable: false, canAddTask: false })} />);
    expect(screen.queryByRole('button', { name: 'Baseline' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Add item/ })).toBeNull();
  });

  it('is a single tab stop with roving focus', () => {
    render(<ScheduleToolbarV2 {...props()} />);
    const toolbar = screen.getByRole('toolbar', { name: 'Schedule toolbar' });
    const stops = () => toolbar.querySelectorAll('[tabindex="0"]');
    expect(stops()).toHaveLength(1);
    const filter = screen.getByRole('button', { name: 'Filter' });
    expect(filter).toHaveAttribute('tabindex', '0');
    filter.focus();
    fireEvent.keyDown(filter, { key: 'ArrowRight' });
    expect(document.activeElement).toHaveTextContent('Zoom');
    expect(stops()).toHaveLength(1);
    fireEvent.keyDown(document.activeElement!, { key: 'End' });
    expect(document.activeElement).toHaveAccessibleName('More schedule actions, 7 items');
    fireEvent.keyDown(document.activeElement!, { key: 'Home' });
    expect(document.activeElement).toBe(filter);
  });

  it('opens the overflow menu, moves focus into it, and Escape returns focus', () => {
    const p = props();
    render(<ScheduleToolbarV2 {...p} />);
    const trigger = screen.getByRole('button', { name: 'More schedule actions, 7 items' });
    fireEvent.click(trigger);
    const menu = screen.getByRole('menu', { name: 'More schedule actions, 7 items' });
    expect(menu).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Group' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(screen.getByRole('menuitemcheckbox', { name: 'Dependency links' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    fireEvent.keyDown(menu, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('runs a menu item and closes', () => {
    const p = props();
    render(<ScheduleToolbarV2 {...p} />);
    fireEvent.click(screen.getByRole('button', { name: 'More schedule actions, 7 items' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Expand all' }));
    expect(p.onExpandAll).toHaveBeenCalledOnce();
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('offers Collapse all, and disables both fold rows when there is nothing to fold', () => {
    const p = props();
    const { rerender } = render(<ScheduleToolbarV2 {...p} />);
    fireEvent.click(screen.getByRole('button', { name: /^More schedule actions/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Collapse all' }));
    expect(p.onCollapseAll).toHaveBeenCalledOnce();
    rerender(<ScheduleToolbarV2 {...p} foldDisabled />);
    fireEvent.click(screen.getByRole('button', { name: /^More schedule actions/ }));
    for (const name of ['Expand all', 'Collapse all']) {
      expect(screen.getByRole('menuitem', { name })).toHaveAttribute('aria-disabled', 'true');
    }
  });

  it('reports the legend placement at rest (unmeasurable bar = roomy, rule 343)', () => {
    const p = props();
    render(<ScheduleToolbarV2 {...p} />);
    expect(p.onLegendPlacementChange).toHaveBeenCalledWith('bar');
    expect(screen.getByText('legend')).toBeInTheDocument();
  });

  it('counts only the commands it renders: no Group for a reader without edit rights', () => {
    render(<ScheduleToolbarV2 {...props({ onGroup: undefined, canAddTask: false })} />);
    const trigger = screen.getByRole('button', { name: 'More schedule actions, 6 items' });
    fireEvent.click(trigger);
    const menu = screen.getByRole('menu', { name: 'More schedule actions, 6 items' });
    expect(menu).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Group' })).toBeNull();
    // The six it names: Columns, Expand all, Collapse all, Dependency links,
    // All links and labels, Export.
    expect(screen.getByRole('menuitemcheckbox', { name: 'Owner' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Expand all' })).toBeInTheDocument();
    expect(screen.getByRole('menuitemcheckbox', { name: 'Dependency links' })).toBeInTheDocument();
    expect(
      screen.getByRole('menuitemcheckbox', { name: 'All links and labels' }),
    ).not.toBeChecked();
    expect(screen.getByRole('menuitem', { name: 'Export PDF…' })).toBeInTheDocument();
  });

  it('portals its menus out of the 44px bar so nothing clips them (web-rule 253)', () => {
    render(<ScheduleToolbarV2 {...props()} />);
    fireEvent.click(screen.getByRole('button', { name: /^More schedule actions/ }));
    const menu = screen.getByRole('menu');
    const toolbar = screen.getByRole('toolbar', { name: 'Schedule toolbar' });
    expect(toolbar.contains(menu)).toBe(false);
    expect(menu.parentElement).toBe(document.body);
    expect(menu.style.position).toBe('fixed');
    expect(toolbar.className).not.toMatch(/\boverflow-hidden\b/);
  });

  it('gives every bar control a sized 44px before: hit target, never an inset one (rules 5, 330)', () => {
    // jsdom draws no pseudo-element, so this pins the mechanism; the e2e spec
    // measures the box (rule 330 (c)).
    expect(HIT_TARGET).toContain('before:h-11');
    expect(HIT_TARGET).toContain('before:w-[max(100%,2.75rem)]');
    expect(HIT_TARGET).not.toMatch(/before:-?inset/);
    render(<ScheduleToolbarV2 {...props()} />);
    for (const name of ['Filter', 'Add item', 'Today', 'Baseline']) {
      const btn = screen.getByRole('button', { name: new RegExp(`^${name}`) });
      expect(btn.className, name).toContain('before:h-11');
      expect(btn.className, name).toContain('h-8');
    }
    fireEvent.click(screen.getByRole('button', { name: /^More schedule actions/ }));
    for (const row of screen.getAllByRole('menuitem')) expect(row.className).toContain('min-h-11');
  });
});

describe('the filter inside the toolbar', () => {
  it('comes first, says "9 / 41", and stays one tab stop with a chip in the bar', () => {
    render(<ScheduleToolbarV2 {...props({ filter: filtered() })} />);
    const bar = screen.getByRole('toolbar', { name: 'Schedule toolbar' });
    expect(bar.querySelector('button')).toHaveAccessibleName('Filter, 1 active');
    expect(screen.getByTestId('filter-result')).toHaveTextContent('9 / 41');
    expect(screen.getByRole('button', { name: 'Remove Critical filter' })).toBeInTheDocument();
    expect(bar.querySelectorAll('[tabindex="0"]')).toHaveLength(1);
  });

  it('is charged as the flexible zone on a desktop bar, and as nothing on its own phone row', () => {
    const { rerender } = render(<ScheduleToolbarV2 {...props({ filter: filtered() })} />);
    const bar = screen.getByRole('toolbar');
    const zone = () => bar.querySelector(`[${TOOLBAR_FLEX_ATTR}]`);
    expect(zone()).toHaveAttribute(TOOLBAR_FLEX_ATTR, '');
    expect(bar.className).toContain('h-11');
    rerender(<ScheduleToolbarV2 {...props({ phone: true, filter: filtered() })} />);
    expect(zone()).toHaveAttribute(TOOLBAR_FLEX_ATTR, 'own-row');
    expect(bar.className).toContain('flex-wrap');
    rerender(<ScheduleToolbarV2 {...props({ phone: true })} />);
    expect(zone()).toHaveAttribute(TOOLBAR_FLEX_ATTR, '');
  });
});

describe('ladderSignature (#4796)', () => {
  const base = {
    baselineAvailable: true,
    canAddTask: true,
    baselineShown: true,
    baselineBarsDrawn: true,
    filter: filterView(),
    filterViewOnlyCount: 0,
  };
  const sig = (o: Partial<typeof base> = {}, zoom = 'week') =>
    ladderSignature({ ...base, ...o }, zoom);

  it.each([
    ['baselineAvailable', { baselineAvailable: false }],
    ['canAddTask', { canAddTask: false }],
    ['baselineShown', { baselineShown: false }],
    ['baselineBarsDrawn', { baselineBarsDrawn: false }],
    ['a view-only toggle', { filterViewOnlyCount: 1 }],
    ['a chip', { filter: filtered() }],
  ])('changes when %s changes', (_n, over) => {
    expect(sig(over)).not.toBe(sig());
  });

  it.each([
    ['the result', { matching: 12 }],
    ['the answer state', { status: 'filtering' as const }],
    ['chip visibility', { chipsHidden: true }],
  ])('changes when %s of an active filter changes', (_n, over) => {
    expect(sig({ filter: filtered(over) })).not.toBe(sig({ filter: filtered() }));
  });

  it('changes when the zoom level changes', () => {
    expect(sig({}, 'month')).not.toBe(sig());
  });
});

describe('ScheduleToolbarV2 v1 action parity and phone (#5106)', () => {
  const open = () =>
    fireEvent.click(screen.getByRole('button', { name: /^More schedule actions/ }));

  it('puts the carried-over v1 acts in the overflow, counted in its name', () => {
    const onImport = vi.fn();
    render(
      <ScheduleToolbarV2
        {...props({
          structureExtras: [
            { label: 'Ungroup', onSelect: vi.fn(), disabled: true },
            { label: 'Undo last change', onSelect: vi.fn(), disabled: true },
          ],
          actionSections: [
            {
              heading: 'Add',
              position: 'start',
              items: [{ label: 'Add milestone', onSelect: vi.fn() }],
            },
            {
              heading: 'Bring work in',
              position: 'end',
              items: [{ label: 'Import from MS Project…', onSelect: onImport }],
            },
            { heading: 'Empty', position: 'end', items: [] },
          ],
        })}
      />,
    );
    // 6 base commands + 2 structure extras + 2 section items.
    expect(
      screen.getByRole('button', { name: 'More schedule actions, 11 items' }),
    ).toBeInTheDocument();
    open();
    const names = screen.getAllByRole('menuitem').map((el) => el.textContent);
    expect(names.indexOf('Add milestone')).toBeLessThan(names.indexOf('Group'));
    expect(names.indexOf('Import from MS Project…')).toBeGreaterThan(names.indexOf('Export PDF…'));
    expect(screen.getByRole('menuitem', { name: 'Ungroup' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    // An empty section draws no orphan heading.
    expect(screen.queryByText('Empty')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Import from MS Project…' }));
    expect(onImport).toHaveBeenCalledTimes(1);
  });

  it('on a phone offers no control the list cannot act on', () => {
    render(<ScheduleToolbarV2 {...props({ phone: true })} />);
    // Export only: no Group, Expand all, Collapse all, Dependency links or Columns.
    expect(
      screen.getByRole('button', { name: 'More schedule actions, 1 item' }),
    ).toBeInTheDocument();
    open();
    for (const gone of ['Group', 'Expand all', 'Collapse all']) {
      expect(screen.queryByRole('menuitem', { name: gone })).not.toBeInTheDocument();
    }
    expect(screen.queryByRole('menuitemcheckbox', { name: 'Owner' })).not.toBeInTheDocument();
    expect(screen.queryByText('Columns')).not.toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    expect(screen.queryByRole('button', { name: 'Zoom' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Baseline' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Today' })).toBeInTheDocument();
    expect(screen.getByRole('toolbar')).toHaveAttribute('data-phone', 'true');
  });
});

describe('ScheduleToolbarV2 view settings (#4758)', () => {
  const view = () =>
    props({ displayOptions: DEFAULT_DISPLAY_OPTIONS, onToggleDisplayOption: vi.fn() });
  const openMore = () => fireEvent.click(screen.getByTestId('schedule-v2-overflow'));

  it('offers the layout switch and applies it to the stored layout', () => {
    useScheduleStore.getState().setViewMode('timeline');
    render(<ScheduleToolbarV2 {...view()} />);
    openMore();
    expect(screen.getByRole('menuitemradio', { name: 'Timeline' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Grid' }));
    expect(useScheduleStore.getState().viewMode).toBe('grid');
  });

  it('toggles the outline settings the v1 Display menu held, the how-to bar included', () => {
    const p = view();
    render(<ScheduleToolbarV2 {...p} />);
    const rows: [string, string, string][] = [
      ['Comfortable rows', 'comfortableRows', 'false'],
      ['Enter creates a new row', 'enterCreatesRow', 'true'],
      ['How-to bar', 'coach', 'true'],
    ];
    for (const [name, key, checked] of rows) {
      openMore();
      const row = screen.getByRole('menuitemcheckbox', { name });
      expect(row).toHaveAttribute('aria-checked', checked);
      fireEvent.click(row);
      expect(p.onToggleDisplayOption).toHaveBeenLastCalledWith(key);
    }
  });

  it('offers none of them on a phone, whose list draws no layout or outline rows', () => {
    render(<ScheduleToolbarV2 {...view()} phone />);
    openMore();
    expect(screen.queryByRole('menuitemradio')).toBeNull();
    expect(screen.queryByRole('menuitemcheckbox', { name: 'How-to bar' })).toBeNull();
  });

  it('offers the fiscal/calendar quarter switch at quarter zoom for an off-January year', () => {
    fiscal.month = 4;
    useScheduleStore.setState({ zoomLevel: 'quarter' });
    const { unmount } = render(<ScheduleToolbarV2 {...view()} />);
    // The same sized 44px box as the other bar controls (rules 5, 330).
    expect(screen.getByRole('button', { name: /quarter/i }).className).toContain(HIT_TARGET);
    unmount();
    fiscal.month = 1;
    useScheduleStore.setState({ zoomLevel: 'week' });
  });
});

describe('what the bar states beside its controls (#4758)', () => {
  const after = { kind: 'after', taskId: 't1', wbs: '1.1', landsAfterWbs: '1.1' } as const;
  const unnamed = { kind: 'unnamed', taskId: 't1', wbs: '1.2' } as const;

  it('describes Add item with where the row will go', () => {
    render(<ScheduleToolbarV2 {...props({ insertTarget: after })} />);
    expect(screen.getByRole('button', { name: /Add item/ })).toHaveAccessibleDescription(
      /adds a row after 1\.1/,
    );
  });

  it('blocks Add item while the new row has no name, and stays a tab stop', () => {
    const onAddTask = vi.fn();
    render(<ScheduleToolbarV2 {...props({ insertTarget: unnamed, onAddTask })} />);
    const add = screen.getByRole('button', { name: /Add item/ });
    expect(add).toHaveAttribute('aria-disabled', 'true');
    expect(add).toBeEnabled();
    fireEvent.click(add);
    expect(onAddTask).not.toHaveBeenCalled();
  });

  it('draws the access and trail readouts, and hands out the More button', () => {
    const moreButtonRef = createRef<HTMLButtonElement>();
    render(
      <ScheduleToolbarV2
        {...props({ moreButtonRef, readouts: (part, compact) => <i>{`${part}:${compact}`}</i> })}
      />,
    );
    expect(screen.getByText('access:false')).toBeInTheDocument();
    expect(screen.getByText('trail:false')).toBeInTheDocument();
    expect(moreButtonRef.current).toBe(screen.getByRole('button', { name: /^More schedule/ }));
  });

  it('switches sprint windows from View, only when there are some', () => {
    const onToggle = vi.fn();
    const view = { displayOptions: DEFAULT_DISPLAY_OPTIONS, onToggleDisplayOption: vi.fn() };
    const { rerender } = render(<ScheduleToolbarV2 {...props(view)} />);
    const more = () => screen.getByRole('button', { name: /^More schedule/ });
    fireEvent.click(more());
    expect(screen.queryByRole('menuitemcheckbox', { name: 'Sprint windows' })).toBeNull();
    fireEvent.click(more());
    rerender(
      <ScheduleToolbarV2
        {...props({ ...view, sprintWindows: { label: 'Sprint windows', shown: false, onToggle } })}
      />,
    );
    fireEvent.click(more());
    const item = screen.getByRole('menuitemcheckbox', { name: 'Sprint windows' });
    expect(item).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(item);
    expect(onToggle).toHaveBeenCalledOnce();
  });
});
