import { useEffect, useMemo, useState } from 'react';
import type { Task, TaskLink } from '@/types';
import type { ChartRenderOptions, GanttEngine, GanttScaleData } from './engine';
import { canAnchorLink } from './engine/GanttRenderer';
import { resolveDensity, selectionChainLinkIds } from './engine/ganttLayers';

const MS_PER_DAY = 86_400_000;
const NO_SELECTION: ReadonlySet<string> = new Set();

/** What the chart is not drawing at this row count and zoom. */
export interface DensityDisclosure {
  /** Links between two listed rows that are not drawn. */
  hiddenLinks: number;
  /** On-bar names or progress labels the reader has on, and the chart has dropped. */
  labelsOff: boolean;
}

export interface ScheduleDensityInput {
  tasks: readonly Task[];
  links: readonly TaskLink[];
  scales: GanttScaleData | null;
  /** The chart's selection, whose chain the engine keeps drawing. */
  selected: ReadonlySet<string>;
  showAll: boolean;
  /** The reader's label choices: a dropped label is news only if it was switched on. */
  chart: Pick<ChartRenderOptions, 'taskNamePlacement' | 'showProgressPills'>;
}

/**
 * Resolve the same density rules the engine draws by, as words for the legend.
 *
 * Returns null while nothing is suppressed, so the legend entry exists only when it
 * has something to say. Links hidden for another reason (an end folded away, links
 * switched off) are not counted: this answers for density alone.
 */
export function densityDisclosure({
  tasks,
  links,
  scales,
  selected,
  showAll,
  chart,
}: ScheduleDensityInput): DensityDisclosure | null {
  if (!scales) return null;
  const rules = resolveDensity({
    rows: tasks.length,
    pxPerDay: scales.pxPerMs * MS_PER_DAY,
    showAll,
  });
  let hiddenLinks = 0;
  if (rules.linksReduced && links.length > 0) {
    const critical = new Map<string, boolean>();
    for (const t of tasks) if (canAnchorLink(t)) critical.set(t.id, t.isCritical);
    const chain = selectionChainLinkIds(links, selected);
    for (const l of links) {
      const from = critical.get(l.sourceId);
      const to = critical.get(l.targetId);
      if (from === undefined || to === undefined) continue;
      if (!(from && to) && !chain.has(l.id)) hiddenLinks++;
    }
  }
  const labelsWanted = chart.showProgressPills || chart.taskNamePlacement !== 'hidden';
  const labelsOff = rules.labelsOff && labelsWanted;
  return hiddenLinks > 0 || labelsOff ? { hiddenLinks, labelsOff } : null;
}

/** The outline cursor's row, or the rows of its multi-row selection. */
export interface OutlineSelection {
  rowId: string | null;
  selectedIds: ReadonlySet<string> | null;
}

/**
 * {@link densityDisclosure} for the live chart; null on shell v1, which has no density
 * rules.
 *
 * Two selections count, the chart's own (read from the engine) and the outline's (handed
 * to it here). The store's `selectedTaskId` does not: it is the task open in the drawer.
 */
export function useScheduleDensity(
  input: Omit<ScheduleDensityInput, 'selected'> & {
    enabled: boolean;
    engine: GanttEngine | null;
    outline: OutlineSelection;
  },
): DensityDisclosure | null {
  const { enabled, engine, tasks, links, scales, showAll, chart, outline } = input;
  const { rowId, selectedIds } = outline;
  const outlineIds = useMemo(
    () => selectedIds ?? (rowId ? new Set([rowId]) : NO_SELECTION),
    [rowId, selectedIds],
  );
  useEffect(() => {
    if (enabled) engine?.setOutlineSelection(outlineIds);
  }, [enabled, engine, outlineIds]);
  const [selected, setSelected] = useState<ReadonlySet<string>>(NO_SELECTION);
  useEffect(() => {
    if (!engine) return undefined;
    setSelected(engine.selectedTaskIds);
    return engine.on('selection-change', ({ taskIds }) => setSelected(new Set(taskIds)));
  }, [engine]);
  return useMemo(
    () =>
      enabled
        ? densityDisclosure({
            tasks,
            links,
            scales,
            selected: new Set([...selected, ...outlineIds]),
            showAll,
            chart,
          })
        : null,
    [enabled, tasks, links, scales, selected, outlineIds, showAll, chart],
  );
}

/** The legend's words for a disclosure; empty when nothing is suppressed. */
export function densityPhrase(disclosure: DensityDisclosure | null): string {
  if (!disclosure) return '';
  const { hiddenLinks, labelsOff } = disclosure;
  const links =
    hiddenLinks > 0
      ? `${hiddenLinks.toLocaleString('en-US')} ${hiddenLinks === 1 ? 'link' : 'links'} not drawn`
      : null;
  return [links, labelsOff ? 'Bar labels off' : null].filter(Boolean).join(' · ');
}

/**
 * What a screen reader hears when suppression starts. No count, so that selecting a task,
 * which moves the count, is not read out as news.
 */
export function densityAnnouncement(disclosure: DensityDisclosure | null): string {
  if (!disclosure) return '';
  return [
    disclosure.hiddenLinks > 0 &&
      'The chart now draws only critical links and the links of the selected task.',
    disclosure.labelsOff && 'Bar labels are off.',
  ]
    .filter(Boolean)
    .join(' ');
}
