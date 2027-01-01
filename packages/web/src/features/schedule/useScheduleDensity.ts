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
 * The density rules' verdict per link: critical links and the selection's chain always
 * draw, the rest only while the chart is not thinned.
 */
export function linkDrawnAt({
  tasks,
  links,
  scales,
  selected,
  showAll,
}: Omit<ScheduleDensityInput, 'chart'>): (link: TaskLink) => boolean {
  if (!scales) return () => false;
  const pxPerDay = scales.pxPerMs * MS_PER_DAY;
  if (!resolveDensity({ rows: tasks.length, pxPerDay, showAll }).linksReduced) return () => true;
  const critical = new Set(tasks.filter((t) => t.isCritical).map((t) => t.id));
  const chain = selectionChainLinkIds(links, selected);
  return (l) => chain.has(l.id) || (critical.has(l.sourceId) && critical.has(l.targetId));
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
    const anchored = new Set(tasks.filter((t) => canAnchorLink(t)).map((t) => t.id));
    const drawn = linkDrawnAt({ tasks, links, scales, selected, showAll });
    for (const l of links) {
      if (anchored.has(l.sourceId) && anchored.has(l.targetId) && !drawn(l)) hiddenLinks++;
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

/** The outline's selection as ids: its multi-row selection, or else the cursor's row. */
function useOutlineIds({ rowId, selectedIds }: OutlineSelection): ReadonlySet<string> {
  return useMemo(
    () => selectedIds ?? (rowId ? new Set([rowId]) : NO_SELECTION),
    [rowId, selectedIds],
  );
}

/**
 * The tasks whose chains stay drawn: the chart's own selection (read from the engine) and
 * the outline's. The store's `selectedTaskId` does not count: it is the task open in the
 * drawer.
 */
export function useCountedSelection(
  engine: GanttEngine | null,
  outline: OutlineSelection,
): ReadonlySet<string> {
  const outlineIds = useOutlineIds(outline);
  const [selected, setSelected] = useState<ReadonlySet<string>>(NO_SELECTION);
  useEffect(() => {
    if (!engine) return undefined;
    setSelected(engine.selectedTaskIds);
    return engine.on('selection-change', ({ taskIds }) => setSelected(new Set(taskIds)));
  }, [engine]);
  return useMemo(() => new Set([...selected, ...outlineIds]), [selected, outlineIds]);
}

/**
 * {@link densityDisclosure} for the live chart; null on shell v1, which has no density
 * rules. Also hands the engine the outline's selection, which it cannot see itself.
 */
export function useScheduleDensity(
  input: Omit<ScheduleDensityInput, 'selected'> & {
    enabled: boolean;
    engine: GanttEngine | null;
    outline: OutlineSelection;
  },
): DensityDisclosure | null {
  const { enabled, engine, tasks, links, scales, showAll, chart, outline } = input;
  const outlineIds = useOutlineIds(outline);
  useEffect(() => {
    if (enabled) engine?.setOutlineSelection(outlineIds);
  }, [enabled, engine, outlineIds]);
  const selected = useCountedSelection(engine, outline);
  return useMemo(
    () =>
      enabled
        ? densityDisclosure({
            tasks,
            links,
            scales,
            selected,
            showAll,
            chart,
          })
        : null,
    [enabled, tasks, links, scales, selected, showAll, chart],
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
