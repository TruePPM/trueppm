/**
 * Three-layer canvas Gantt timeline component.
 *
 * Renders three stacked <canvas> elements (bg / bars / interaction) plus two
 * transparent DOM overlays: ScheduleAriaOverlay for accessibility (rule 67) and
 * PreviewOverlay for drag/keyboard-reschedule preview bars (#2819).
 *
 * The host div is `position: relative; width: 100%; height: 100%` so canvases
 * fill the available space. The aria overlay is z-index 3 and the preview
 * overlay z-index 4 (both pointer-events: none).
 *
 * Design rules enforced:
 * - Rule 59: three-layer canvas stack, one responsibility each
 * - Rule 62: DPR scaling managed by GanttEngineImpl via useGanttEngine
 * - Rule 66: touch-action: none on all canvas elements
 * - Rule 67: ScheduleAriaOverlay mandatory; canvas elements aria-hidden
 */

import { useRef, useEffect, useMemo, type CSSProperties, type RefObject } from 'react';
import type { Task, TaskLink } from '@/types';
import type { ChartRenderOptions, GanttEngine, ZoomLevel } from './engine';
import type { CadenceSegment, EmptySprintWindow, SprintBand } from './sprintBands';
import type { RowMode } from './deliveryModePresentation';
import type { BuildModeApi } from './buildMode/BuildModeContext';
import { useGanttEngine } from '@/hooks/useGanttEngine';
import { useIsDark } from '@/hooks/useIsDark';
import { useProjectId } from '@/hooks/useProjectId';
import { useActiveBaselineDates } from '@/hooks/useBaselines';
import { useFiscalYearStartMonth } from '@/hooks/useFiscalYearStartMonth';
import { useScheduleWorkingTime } from './useScheduleWorkingTime';
import { useScheduleStore } from '@/stores/scheduleStore';
import { filterHighlight, type ScheduleFilterClassification } from './scheduleRowFilter';
import { ScheduleAriaOverlay } from './ScheduleAriaOverlay';
import { PreviewOverlay } from './PreviewOverlay';

interface CanvasScheduleTimelineProps {
  tasks: Task[];
  /** Full task set (incl. rows in collapsed phases) for screen-reader dependency names (#4507). */
  allTasks?: Task[];
  /** Expanded summary ids, so the dependency summary only says "collapsed phase" for a folded one. */
  expandedIds?: ReadonlySet<string>;
  links: TaskLink[];
  /**
   * Sprint windows to band behind the bars (#2738), row-indexed against `tasks`.
   * Defaults to none for hosts with no sprint context (the read-only program
   * schedule view), which simply draws no bands.
   */
  sprintBands?: SprintBand[];
  /**
   * Cells of the sprint cadence rail (#3012) — the named sprint windows drawn on
   * the time axis under the date ruler.
   *
   * NOT the same list as `sprintBands`, and not derivable from it: a band is a
   * row range and a segment is a stretch of the axis, so a sprint with no
   * committed work has a segment and no band. Defaults to none for hosts with no
   * sprint context, which draws no rail.
   */
  cadenceSegments?: CadenceSegment[];
  /**
   * Sprint windows the rail draws that no band covers (#3060). Passed straight
   * through to the ARIA overlay — the canvas already paints these as rail cells;
   * this is the text channel for them.
   */
  emptySprints?: EmptySprintWindow[];
  /**
   * Rolled-up delivery mode per task id (#3040) — the SAME map the outline's
   * gutter and chip are built from, so the two panes cannot disagree about one
   * row. Defaults to none for hosts with no rollup (the read-only program
   * schedule), where each bar falls back to its own stored field.
   */
  rowModes?: ReadonlyMap<string, RowMode>;
  /** The shared filter's verdict per row. Changes contrast only, never geometry. */
  rowFilter?: ScheduleFilterClassification;
  /**
   * Build-mode API and the per-row edit predicate, for the Enter-creates-a-row
   * trio on a focused bar (#2784). Both omitted on the read-only program
   * schedule, where the trio simply does not exist.
   */
  authoring?: BuildModeApi | null;
  canEditRow?: (task: Task) => boolean;
  /** Nothing here can be rescheduled, so the keyboard help must not offer it. */
  readOnly?: boolean;
  zoomLevel: ZoomLevel;
  /** Chart menu toggles — on-bar name placement + progress-pill visibility (#2097).
   *  Defaults to everything-visible for hosts without a Display menu (e.g. the
   *  read-only program schedule view). */
  chartOptions?: ChartRenderOptions;
  containerRef: RefObject<HTMLDivElement | null>;
  onEngineReady: (engine: GanttEngine) => void;
}

const DEFAULT_CHART_OPTIONS: ChartRenderOptions = {
  taskNamePlacement: 'next',
  showProgressPills: true,
  showSprintBands: true,
  showBaselineBars: false,
};

/** Stable identity for the "no bands" case — a fresh `[]` default would re-push
 *  on every render and defeat the engine's reference comparison. */
const NO_SPRINT_BANDS: SprintBand[] = [];

/** Same, for the cadence rail. */
const NO_CADENCE_SEGMENTS: CadenceSegment[] = [];

/** Same, for the delivery-mode rollup. */
const NO_ROW_MODES: ReadonlyMap<string, RowMode> = new Map();

export function CanvasScheduleTimeline({
  tasks,
  allTasks,
  expandedIds,
  links,
  sprintBands = NO_SPRINT_BANDS,
  cadenceSegments = NO_CADENCE_SEGMENTS,
  emptySprints,
  rowModes = NO_ROW_MODES,
  rowFilter,
  authoring = null,
  canEditRow,
  readOnly = false,
  zoomLevel,
  chartOptions = DEFAULT_CHART_OPTIONS,
  containerRef,
  onEngineReady,
}: CanvasScheduleTimelineProps) {
  const bgCanvasRef = useRef<HTMLCanvasElement>(null);
  const barsCanvasRef = useRef<HTMLCanvasElement>(null);
  const ixCanvasRef = useRef<HTMLCanvasElement>(null);

  const isDark = useIsDark();
  const fiscalStartMonth = useFiscalYearStartMonth();
  const workingTime = useScheduleWorkingTime();
  const quarterMode = useScheduleStore((s) => s.quarterMode);
  // Continuous zoom (#351). pxPerDay is the source of truth; the engine derives
  // the tier. setPxPerDay closes the loop for imperative zoom (wheel / pinch /
  // toolbar): the engine's scales-change pushes the resulting pxPerDay back into
  // the store so the toolbar readout and +/- disabled states stay in sync.
  const pxPerDay = useScheduleStore((s) => s.pxPerDay);
  const setPxPerDay = useScheduleStore((s) => s.setPxPerDay);
  // Memoized so the engine's setFiscalConfig effect only fires on real changes.
  const fiscalConfig = useMemo(
    () => ({ startMonth: fiscalStartMonth, mode: quarterMode }),
    [fiscalStartMonth, quarterMode],
  );

  const engine = useGanttEngine(
    containerRef,
    bgCanvasRef,
    barsCanvasRef,
    ixCanvasRef,
    zoomLevel,
    isDark,
    fiscalConfig,
    pxPerDay,
    workingTime,
  );

  // Push the engine's continuous zoom back into the store after imperative
  // zoom (Ctrl+wheel, pinch, ⌘0 fit). The engine fires scales-change with the
  // new scale; read its pxPerDay and sync the store so the controlled effect in
  // useGanttEngine stays a no-op (setPxPerDay there early-returns on a match)
  // and the toolbar reflects the live tier (#351).
  useEffect(() => {
    if (!engine) return;
    return engine.on('scales-change', () => {
      const next = engine.pxPerDay;
      if (next !== null) setPxPerDay(next);
    });
  }, [engine, setPxPerDay]);

  // Feed tasks to engine (rule 55: setTasks/setLinks are not subscriptions)
  useEffect(() => {
    if (!engine) return;
    engine.setTasks(tasks);
  }, [engine, tasks]);

  useEffect(() => {
    if (!engine) return;
    engine.setLinks(links);
  }, [engine, links]);

  // Sprint-window bands (#2738). Pushed after setTasks in effect order so the
  // engine never holds bands whose row indices outrun the task array it has.
  useEffect(() => {
    if (!engine) return;
    engine.setSprintBands(sprintBands);
  }, [engine, sprintBands]);

  // Cadence rail cells (#3012). Independent of the bands — an empty sprint has a
  // rail cell and no band — so it gets its own push rather than being derived
  // from `sprintBands` here.
  useEffect(() => {
    if (!engine) return;
    engine.setCadenceSegments(cadenceSegments);
  }, [engine, cadenceSegments]);

  // Rolled-up delivery mode per row (#3040). Same reference-comparison contract
  // as the two above — ScheduleView memoizes `computeRowModes(allTasks)`.
  useEffect(() => {
    if (!engine) return;
    engine.setRowModes(rowModes);
  }, [engine, rowModes]);

  // Classified once per filter change, not per frame: the engine receives id sets.
  const highlight = useMemo(() => (rowFilter ? filterHighlight(rowFilter) : null), [rowFilter]);
  useEffect(() => {
    if (!engine) return;
    engine.setFilterHighlight(highlight);
  }, [engine, highlight]);

  // Active baseline's ghost-bar dates (#3821). Fetched here rather than drilled
  // through ScheduleView's prop chain; react-query dedupes it with the host's
  // own read. No project route (program view) -> disabled -> nothing drawn.
  const baselineProjectId = useProjectId();
  const { dates: baselineDates } = useActiveBaselineDates(baselineProjectId);
  useEffect(() => {
    if (!engine) return;
    engine.setBaselineDates(baselineDates);
  }, [engine, baselineDates]);

  // Push Chart menu toggles (name placement / progress pills) to the engine (#2097).
  useEffect(() => {
    if (!engine) return;
    engine.setChartOptions(chartOptions);
  }, [engine, chartOptions]);

  // Notify parent when engine becomes available (rule 55: no on() here)
  useEffect(() => {
    if (!engine) return;
    onEngineReady(engine);
  }, [engine, onEngineReady]);

  const canvasStyle: CSSProperties = {
    position: 'absolute',
    inset: 0,
    touchAction: 'none',
    pointerEvents: 'none', // bg and bars layers are display-only
  };

  return (
    <div style={{ position: 'relative', width: '100%', height: '100%' }}>
      {/* Layers are decorative (Rule 67) — the accessible representation is the
          ScheduleAriaOverlay below. `tabIndex={-1}` keeps them out of the tab
          order so `aria-hidden` never hides a focusable element (Sonar a11y). */}
      {/* Layer 0: row bands, grid lines, today line */}
      <canvas
        ref={bgCanvasRef}
        data-layer="bg"
        aria-hidden="true"
        tabIndex={-1}
        style={{ ...canvasStyle, zIndex: 0 }}
      />
      {/* Layer 1: task bars, dependency arrows */}
      <canvas
        ref={barsCanvasRef}
        data-layer="bars"
        aria-hidden="true"
        tabIndex={-1}
        style={{ ...canvasStyle, zIndex: 1 }}
      />
      {/* Layer 2: drag shadow, resize indicator — must receive pointer events */}
      <canvas
        ref={ixCanvasRef}
        data-layer="interaction"
        aria-hidden="true"
        tabIndex={-1}
        style={{ ...canvasStyle, zIndex: 2, pointerEvents: 'auto' }}
      />
      {/* Layer 3: accessible ARIA grid overlay (pointer-events: none) */}
      <ScheduleAriaOverlay
        engine={engine}
        tasks={tasks}
        allTasks={allTasks}
        expandedIds={expandedIds}
        links={links}
        sprintBands={sprintBands}
        emptySprints={emptySprints}
        rowModes={rowModes}
        rowFilter={rowFilter}
        authoring={authoring}
        canEditRow={canEditRow}
        readOnly={readOnly}
        containerRef={containerRef}
      />
      {/* Layer 4: drag/keyboard-reschedule preview bars (pointer-events: none).
          Above the ARIA overlay so a ghost bar is never occluded by it; both are
          transparent to pointer events, so stacking order is purely visual. This
          is the render site the CPM worker's per-task results had been computed
          for since #19 and never reached (#2819). */}
      <PreviewOverlay engine={engine} tasks={tasks} containerRef={containerRef} />
    </div>
  );
}
