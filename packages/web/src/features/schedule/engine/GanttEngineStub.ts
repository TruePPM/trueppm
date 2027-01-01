/**
 * No-op stub implementation of GanttEngine.
 *
 * Two purposes:
 *
 * 1. **Compile-time verification** — if GanttEngine gains a new required
 *    method, this file will fail to compile, surfacing the gap immediately.
 *    Do not add `// @ts-ignore` or make any method optional here.
 *
 * 2. **Test double** — components that accept a `GanttEngine | null` prop
 *    can be rendered in unit tests with `new GanttEngineStub()` instead of
 *    a real canvas implementation. All events no-op; scales return null.
 *
 * Not used in production code — only imported in test files and Storybook.
 */

import type { Task, TaskLink } from '@/types';
import type { CadenceSegment, SprintBand } from '../sprintBands';
import type { RowMode } from '../deliveryModePresentation';
import type { FilterHighlight, GanttEngine, GanttEngineEventMap, HoverChain } from './GanttEngine';
import type { FiscalConfig, GanttScaleData, WorkingTimeConfig, ZoomLevel } from './GanttScaleData';
import type { BaselineDates, BaselineMoves, ChartRenderOptions } from './GanttRenderer';
import type { LinkStubMarks } from './ganttLayers';

export class GanttEngineStub implements GanttEngine {
  // ── Data ──────────────────────────────────────────────────────────────────

  setTasks(_tasks: Task[]): void {}

  setLinks(_links: TaskLink[]): void {}

  rowMetricsChanged(): void {}

  updateTask(_taskId: string, _patch: Partial<Task>): void {}

  // ── Coordinate system ─────────────────────────────────────────────────────

  readonly scales: GanttScaleData | null = null;

  // ── Viewport ──────────────────────────────────────────────────────────────

  readonly scrollLeft: number = 0;

  setZoom(_level: ZoomLevel): void {}

  setPxPerDay(_px: number, _anchor?: { clientX: number }): void {}

  readonly pxPerDay: number | null = null;

  fitToProject(): void {}

  scrollToDate(_isoDate: string, _behavior?: ScrollBehavior): void {}

  // ── Selection ─────────────────────────────────────────────────────────────

  selectTask(_taskId: string | null): void {}

  selectTasks(_taskIds: string[]): void {}

  setOutlineSelection(_taskIds: ReadonlySet<string>): void {}

  openTask(_taskId: string): void {
    // no-op: the stub has no detail drawer to open (test double / Storybook only)
  }

  readonly selectedTaskIds: ReadonlySet<string> = new Set();

  // ── Hover chain ───────────────────────────────────────────────────────────

  setHoverChain(_chain: HoverChain | null): void {}

  // ── Filter highlight (#2384) ──────────────────────────────────────────────

  setFilterHighlight(_highlight: FilterHighlight | null): void {}

  // ── Sprint-window bands (#2738) ───────────────────────────────────────────

  setSprintBands(_bands: SprintBand[]): void {}
  setBaselineDates(_dates: ReadonlyMap<string, BaselineDates> | null): void {}

  setBaselineMoves(_moves: BaselineMoves | null): void {}

  setLinkStubs(_stubs: LinkStubMarks | null): void {}
  setCadenceSegments(_segments: CadenceSegment[]): void {}
  setRowModes(_modes: ReadonlyMap<string, RowMode>): void {}

  // ── Event emitter ─────────────────────────────────────────────────────────

  on<K extends keyof GanttEngineEventMap>(
    _event: K,
    _handler: (payload: GanttEngineEventMap[K]) => void,
  ): () => void {
    // Return a no-op unsubscribe so callers never have to null-check
    return () => {};
  }

  // ── Color mode ────────────────────────────────────────────────────────────

  setDark(_dark: boolean): void {}

  // ── Fiscal quarters ───────────────────────────────────────────────────────

  setFiscalConfig(_config: FiscalConfig): void {}
  setWorkingTime(_config: WorkingTimeConfig): void {}
  setChartOptions(_options: ChartRenderOptions): void {
    // no-op: the stub renders nothing, so chart display options are ignored
  }

  // ── Drag-to-link authority (#3053) ────────────────────────────────────────

  setLinkAuthoring(_enabled: boolean): void {}
  setBarEditing(_enabled: boolean): void {}

  // ── Imperative drag control ───────────────────────────────────────────────

  cancelDrag(): void {}

  // ── Lifecycle ─────────────────────────────────────────────────────────────

  destroy(): void {}
}
