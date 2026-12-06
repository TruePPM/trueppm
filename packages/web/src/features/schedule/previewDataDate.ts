import type { ApiProjectDetail } from '@/hooks/useProject';

/**
 * The data date the Schedule's drag and keyboard preview floors work at (ADR-0132).
 *
 * The server serves the value its next CPM pass will use as `data_date` (#5212):
 * `status_date`, else today in the project's own time zone. Reading it keeps the
 * preview and the commit on one rule. The browser's UTC date is only the last
 * resort, for a cached detail that predates the field — between local evening and
 * UTC midnight it is a day off, which is the snap-back #5212 removed.
 */
export function previewDataDate(
  detail: Pick<ApiProjectDetail, 'status_date' | 'data_date'> | null | undefined,
  now: Date = new Date(),
): string {
  return detail?.data_date ?? detail?.status_date ?? now.toISOString().slice(0, 10);
}
