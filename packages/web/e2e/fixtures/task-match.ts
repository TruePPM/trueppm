import { matchingIds, type MatchParams } from '../../src/test/fakeTaskMatch';

/** A task row as the API serializes it. */
type ApiTaskRow = Record<string, unknown>;

/** Set `assignments[].resource_id` to this to make a row the signed-in user's. */
export const E2E_ME_RESOURCE = '99999999-9999-4999-8999-999999999999';

const str = (value: unknown): string => (typeof value === 'string' ? value : '');

/**
 * The `{count, ids}` answer to `GET /tasks/?ids_only=1&…` for a set of API rows, or null
 * when the request is an ordinary list read. The page never evaluates a filter itself, so
 * a task mock that ignores `ids_only` leaves a filtered view with a malformed answer.
 */
export function taskMatchBody(
  requestUrl: string,
  rows: readonly ApiTaskRow[],
): { count: number; ids: string[] } | null {
  const search = new URL(requestUrl).searchParams;
  if (search.get('ids_only') !== '1') return null;
  search.delete('project');
  search.delete('ids_only');
  const today = new Date().toISOString().slice(0, 10);
  const ids = matchingIds(
    rows.map((row) => {
      const finish = str(row.early_finish);
      return {
        id: str(row.id),
        name: str(row.name),
        owners: ((row.assignments ?? []) as { resource_id: string }[]).map((a) => a.resource_id),
        status: str(row.status),
        governance: str(row.governance_class) || 'flow',
        labels: ((row.labels ?? []) as { id: string }[]).map((l) => l.id),
        overdue: row.status !== 'COMPLETE' && finish !== '' && finish < today,
        sprint: str(row.sprint) || null,
        epic: null,
        critical: row.is_critical === true,
        blocked: row.is_blocked === true || Boolean(row.blocked_since),
      };
    }),
    Object.fromEntries(search) as MatchParams,
    [E2E_ME_RESOURCE],
  );
  return { count: ids.length, ids };
}
