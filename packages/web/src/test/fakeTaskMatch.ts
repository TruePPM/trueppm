import type { Task } from '@/types';
import type { SharedFilterKey } from '@/components/filters/shared/sharedFilters';
import type { TaskMatch } from '@/components/filters/shared/useTaskMatch';

/** The facts the match read looks at, under one set of names for both test layers. */
export interface MatchRow {
  id: string;
  name: string;
  owners: string[];
  status: string;
  labels: string[];
  governance?: string;
  overdue: boolean;
  sprint: string | null;
  epic: string | null;
  critical: boolean;
  blocked: boolean;
}

export type MatchParams = Partial<Record<SharedFilterKey, string>>;

/**
 * A stand-in for `GET /tasks/?ids_only=1`: OR within a key, AND across keys. Test-only.
 * The real rules live in the API and are tested there; this only has to be close enough
 * that a view under test receives a plausible id list.
 */
export function matchingIds(
  rows: readonly MatchRow[],
  params: MatchParams,
  me: readonly string[] = [],
): string[] {
  const list = (key: SharedFilterKey) => params[key]?.split(',') ?? null;
  const owners = list('owner')?.flatMap((v) => (v === 'me' ? me : [v])) ?? null;
  const status = list('status');
  const label = list('label');
  const governance = list('governance_class');
  const q = params.q?.toLowerCase();
  return rows
    .filter(
      (r) =>
        (q === undefined || r.name.toLowerCase().includes(q)) &&
        (owners === null || r.owners.some((o) => owners.includes(o))) &&
        (status === null || status.includes(r.status)) &&
        (label === null || r.labels.some((l) => label.includes(l))) &&
        (governance === null || governance.includes(r.governance ?? 'flow')) &&
        (params.due === undefined || r.overdue) &&
        (params.sprint === undefined || (r.sprint ?? 'none') === params.sprint) &&
        (params.epic === undefined || r.epic === params.epic) &&
        (params.critical === undefined || r.critical) &&
        (params.blocked === undefined || r.blocked),
    )
    .map((r) => r.id);
}

/** What a mocked `useTaskMatch` returns for in-memory tasks. */
export function fakeTaskMatch(
  tasks: readonly Task[],
  params: MatchParams,
  me: readonly string[] = [],
): TaskMatch {
  const retry = () => undefined;
  if (Object.keys(params).length === 0) return { status: 'idle', ids: null, retry };
  const today = new Date().toISOString().slice(0, 10);
  const rows = tasks.map(
    (t): MatchRow => ({
      id: t.id,
      name: t.name,
      owners: t.assignees.map((a) => a.resourceId),
      status: t.status,
      labels: (t.labels ?? []).map((l) => l.id),
      governance: t.governanceClass,
      overdue: t.status !== 'COMPLETE' && Boolean(t.finish) && t.finish < today,
      sprint: t.sprintId ?? null,
      epic: null,
      critical: t.isCritical,
      blocked: Boolean(t.isBlocked || t.blockedSince || t.blockedReason),
    }),
  );
  return { status: 'ready', ids: new Set(matchingIds(rows, params, me)), retry };
}
