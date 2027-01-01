/**
 * localStorage I/O and URL parsing for Grid view mode + group-by selection.
 *
 * Per ADR-0053, mode and group-by are persisted per-project under the
 * `trueppm.grid.<setting>.<projectId>.v1` key convention. A corrupt or
 * out-of-union value falls through to undefined so callers can apply the
 * methodology default.
 */

export type GridMode = 'flat' | 'outline' | 'grouped';
export type GridGroupBy = 'phase' | 'owner' | 'status' | 'sprint' | 'resource';

const MODE_VALUES: ReadonlySet<string> = new Set(['flat', 'outline', 'grouped']);
const GROUP_BY_VALUES: ReadonlySet<string> = new Set([
  'phase', 'owner', 'status', 'sprint', 'resource',
]);

function modeKey(projectId: string): string {
  return `trueppm.grid.mode.${projectId}.v1`;
}
function groupByKey(projectId: string): string {
  return `trueppm.grid.groupBy.${projectId}.v1`;
}

/** A mode from the URL or storage, or undefined when it is not one the Grid has. */
export function parseMode(raw: string | null): GridMode | undefined {
  return raw && MODE_VALUES.has(raw) ? (raw as GridMode) : undefined;
}

export function parseGroupBy(raw: string | null): GridGroupBy | undefined {
  return raw && GROUP_BY_VALUES.has(raw) ? (raw as GridGroupBy) : undefined;
}

export function loadMode(projectId: string): GridMode | undefined {
  try {
    return parseMode(window.localStorage.getItem(modeKey(projectId)));
  } catch {
    return undefined;
  }
}

export function saveMode(projectId: string, mode: GridMode): void {
  try {
    window.localStorage.setItem(modeKey(projectId), mode);
  } catch {
    // Storage unavailable / quota exceeded — silent fallback (in-session state still works).
  }
}

export function loadGroupBy(projectId: string): GridGroupBy | undefined {
  try {
    return parseGroupBy(window.localStorage.getItem(groupByKey(projectId)));
  } catch {
    return undefined;
  }
}

export function saveGroupBy(projectId: string, groupBy: GridGroupBy): void {
  try {
    window.localStorage.setItem(groupByKey(projectId), groupBy);
  } catch {
    // ignore
  }
}
