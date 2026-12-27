/**
 * Where the reader was on the program schedule when they opened a task, so browser Back
 * puts them there again.
 *
 * Keyed by history entry (`location.key`), not by program: a fresh visit to the same
 * program is a new entry and opens framed to the whole program, as always. Held in
 * memory, so a reload starts fresh too.
 */
export interface ProgramScheduleView {
  scrollLeft: number;
  scrollTop: number;
  pxPerDay: number | null;
  selectedTaskId: string | null;
  /** The bar that had keyboard focus, or null when a pointer opened the task. */
  focusedTaskId: string | null;
}

/** Enough for any real chain of drill-downs; the oldest entry goes first. */
const MAX_ENTRIES = 20;
const views = new Map<string, ProgramScheduleView>();

/** Remember the view for one history entry. */
export function rememberProgramScheduleView(locationKey: string, view: ProgramScheduleView): void {
  views.delete(locationKey);
  views.set(locationKey, view);
  const [oldest] = views.keys();
  if (views.size > MAX_ENTRIES && oldest !== undefined) views.delete(oldest);
}

/** Read and forget the view for one history entry. */
export function takeProgramScheduleView(locationKey: string): ProgramScheduleView | undefined {
  const view = views.get(locationKey);
  views.delete(locationKey);
  return view;
}
