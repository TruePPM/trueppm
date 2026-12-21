/**
 * Per-project persistence of the board activity feed's filter set (#1277), following
 * the board facet pattern (`boardFacets.ts`): validated on read, written on change.
 *
 * `scope` is null until the user picks one, so a board opened before any sprint exists
 * does not pin "Whole board" over the "This sprint" default once a sprint starts.
 */

import {
  DEFAULT_FILTERS,
  STATUS_VALUES,
  type ActivityScope,
  type BoardActivityFilterState,
  type TimeRange,
  type TypeGroup,
} from './useBoardActivity';

export type StoredActivityFilters = Omit<BoardActivityFilterState, 'scope'> & {
  scope: ActivityScope | null;
};

const TYPE_GROUPS: readonly TypeGroup[] = ['all', 'cards', 'sprint', 'comments'];
const RANGES: readonly TimeRange[] = ['any', '24h', '7d', '30d'];
const SCOPES: readonly ActivityScope[] = ['sprint', 'board'];

export function activityFiltersStorageKey(projectId: string): string {
  return `trueppm.board.${projectId}.activityPanel.filters`;
}

function oneOf<T extends string>(values: readonly T[], v: unknown): T | null {
  return (values as readonly unknown[]).includes(v) ? (v as T) : null;
}

export function loadActivityFilters(projectId: string): StoredActivityFilters {
  const fallback: StoredActivityFilters = { ...DEFAULT_FILTERS, scope: null };
  try {
    const raw = window.localStorage.getItem(activityFiltersStorageKey(projectId));
    if (!raw) return fallback;
    const p = JSON.parse(raw) as Partial<Record<keyof StoredActivityFilters, unknown>>;
    return {
      typeGroup: oneOf(TYPE_GROUPS, p.typeGroup) ?? fallback.typeGroup,
      range: oneOf(RANGES, p.range) ?? fallback.range,
      scope: oneOf(SCOPES, p.scope),
      actorId: typeof p.actorId === 'string' ? p.actorId : null,
      actorName: typeof p.actorName === 'string' ? p.actorName : null,
      toStatus: oneOf(STATUS_VALUES, p.toStatus),
    };
  } catch {
    // Unavailable or corrupt storage: start unfiltered.
    return fallback;
  }
}

export function saveActivityFilters(projectId: string, filters: StoredActivityFilters): void {
  try {
    window.localStorage.setItem(activityFiltersStorageKey(projectId), JSON.stringify(filters));
  } catch {
    // best-effort persistence
  }
}
