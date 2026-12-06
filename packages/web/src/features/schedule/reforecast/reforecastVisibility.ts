import type { ReconcileEntries, UnitemizedRun } from '../reconcile/reconcileState';

/**
 * Whether the reforecast panel may render, given when it was last dismissed.
 *
 * Dismiss hides the panel; it does not acknowledge anything. Anything the panel
 * explains that arrives AFTER the dismissal re-opens it: a moved row (a cascade or
 * a diverged write, #4947) and a run too large to itemize or a reload (#3158,
 * #4949). A dismissal the planner made about an earlier recalculation must not
 * swallow the next one for the rest of the visit, because the panel is the only
 * place a later cascade is explained.
 *
 * "After" compares each record's `since` with the dismissal time. A row that was
 * already on screen when the planner dismissed keeps its `since` until a later
 * run moves it again (the reducer restamps it then), so dismissing does not
 * bounce straight back, and a row a later run moves again does re-open it.
 *
 * @param dismissedAt `Date.now()` at the last Dismiss, or `null` if never.
 * @param unitemizedRun The latest unitemized run, if any.
 * @param entries The reconcile entries; only `diverged` and `cascade` rows count,
 *   the two statuses the panel lists.
 */
export function reforecastPanelVisible(
  dismissedAt: number | null,
  unitemizedRun: UnitemizedRun | null,
  entries: ReconcileEntries = {},
): boolean {
  if (dismissedAt === null) return true;
  if (unitemizedRun !== null && unitemizedRun.since > dismissedAt) return true;
  return Object.values(entries).some(
    (e) => (e.status === 'diverged' || e.status === 'cascade') && e.since > dismissedAt,
  );
}
