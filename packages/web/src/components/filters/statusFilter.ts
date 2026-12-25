/**
 * The fixed option order and display names for filtering by status (ADR-0624).
 *
 * Status is a closed enum, which drives two rules the design is explicit about:
 * every value is always listed (a missing option reads as a bug, not as "none
 * of those exist"), and the order is the **pipeline order**, never re-sorted by
 * count — the sequence is the user's mental model of how work moves.
 */

import type { TaskStatus } from '@/types';
import { STATUS_LABEL } from '@/features/grid/ui';

/**
 * Fixed pipeline order for the facet. Backlog → Not started → In progress →
 * Review → On hold → Done. This is the order the panel renders in regardless of
 * counts or selection.
 */
export const STATUS_FACET_ORDER: TaskStatus[] = [
  'BACKLOG',
  'NOT_STARTED',
  'IN_PROGRESS',
  'REVIEW',
  'ON_HOLD',
  'COMPLETE',
];

/** Human label for a status, shared with the pill and the filter chips. */
export function statusDisplayName(status: TaskStatus): string {
  return STATUS_LABEL[status] ?? status;
}
