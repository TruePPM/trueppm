/**
 * Single-row splice for a remote `task_updated` frame (#2341).
 *
 * The frame carries `changed_fields` / `version` but never the values (they are
 * role-gated, ADR-0104, and a project-group broadcast cannot be gated per user).
 * Instead of invalidating `['tasks', projectId]` — which re-downloads every page
 * of a 1,000+ task project — we read the one task back through the serializer
 * (so per-user gating still applies) and patch that row into the cached list.
 *
 * The same splice serves the other rows a change is known to move: ancestor
 * summaries, a status change's dependency successors, and the successor of a
 * remote dependency edit (#4950). Rows that only share a person's load (an owner
 * edit, a task closed or reopened) can be hundreds, so they are read back in
 * `?id__in=` batches of the task list rather than one GET each.
 *
 * Anything this cannot do safely falls back to the full coalesced invalidate:
 * structural fields (WBS numbering is array-index based), a row that is not
 * cached, a failed GET (a 404 for a deleted/moved task included), or a read
 * older than the frame that announced it.
 */
import type { QueryClient } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import { isSlimScheduleCache, mapTask, type ApiTask } from '@/hooks/useScheduleTasks';
import { mapWithConcurrency } from '@/utils/mapWithConcurrency';
import type { Task, TaskLink } from '@/types';

/** Frames for the same task inside this window share one GET. */
export const TASK_SPLICE_COALESCE_MS = 100;
/** Max single-row GETs in flight at once. */
export const TASK_SPLICE_CONCURRENCY = 3;
/**
 * More distinct tasks than this in one window is a bulk edit, where one list
 * refetch is cheaper than N row reads — and keeps total requests bounded.
 */
export const TASK_SPLICE_MAX_BURST = 20;
/** Load peers per `?id__in=` read: ~37 URL characters each, well under proxy limits. */
export const TASK_SPLICE_PEER_BATCH = 100;
/** Beyond this many load peers the batched reads cost as much as a list load. */
export const TASK_SPLICE_MAX_PEERS = 1000;

// Allow-list, not a deny-list: only fields whose change is local to the edited row
// may be spliced. Anything unknown takes the full refetch. Excluded on purpose:
//  - structural fields (parent, wbs_path, order/rank, structure_role,
//    auto_container, deleted_at): `computeWbsCodes` numbers siblings by array index;
//  - rollup inputs (percent_complete, status, duration, actual_*, is_milestone,
//    sprint, story_points): the serializer overwrites an ANCESTOR summary's (and a
//    milestone's) percent_complete from its children, but only the edited child is
//    broadcast, so splicing one row would leave ancestors stale;
//  - load fields (assignee, owners): they move `assignee_is_overallocated` on other
//    rows, so they go through LOAD_FIELDS below instead.
// Rollup inputs (ROLLUP_FIELDS below) are spliced together with their ancestor
// chain and, for a status change, their dependency successors (#4950).
// Still full-refetch by design: sprint and structural fields (parent, wbs_path,
// order/rank, structure_role). Overload flags on other rows can also lag a duration
// or date change until the next full load. A status change that closes or reopens a
// task moves them too; `readOne` queues those rows as load peers.
const SPLICEABLE_FIELDS: ReadonlySet<string> = new Set([
  'name',
  'description',
  'notes',
  'labels',
  'label_ids',
  'priority',
  // Per-row values the server derives on a status write: remaining effort goes to
  // zero on completion and back on reopening, and a board move may set the lane.
  'remaining_points',
  'board_lane',
  'custom_fields',
  'custom_field_values',
  // The human blocker flag (ADR-0124) is local to the flagged row: `is_blocked`, the
  // only blocked state another row carries, is computed from dependency predecessor
  // status alone, and `blocking_task` is a soft link no other row is derived from.
  'blocked_reason',
  'blocker_type',
  'blocking_task',
  'blocked_since',
  'blocked_by',
]);

// Who carries a task's load. Changing either can flip `assignee_is_overallocated`
// (and the estimate / capacity fields beside it) on the person's OTHER rows.
const LOAD_FIELDS: ReadonlySet<string> = new Set(['assignee', 'owners']);

// Fields whose change moves the edited row and (via the serializer's rollup) every
// ancestor summary above it, and nothing else. `sprint`, `is_milestone` and
// `story_points` are NOT here: a milestone's sprint rollup is derived from children
// the client cannot identify from the cached parent chain, so they take the full refetch.
const ROLLUP_FIELDS: ReadonlySet<string> = new Set([
  'percent_complete',
  'status',
  'duration',
  'duration_unit',
  'actual_start',
  'actual_finish',
]);

/**
 * True when the frame is made only of row-local fields plus ancestor-rollup inputs,
 * with at least one rollup input — i.e. the edited row AND its ancestor summaries
 * must be re-read, but no other row can change.
 */
export function isRollupChange(changedFields: unknown): boolean {
  if (!Array.isArray(changedFields) || changedFields.length === 0) return false;
  return (
    changedFields.every(
      (f) => typeof f === 'string' && (SPLICEABLE_FIELDS.has(f) || ROLLUP_FIELDS.has(f)),
    ) && changedFields.some((f) => ROLLUP_FIELDS.has(f as string))
  );
}

/**
 * True when the frame changes who carries the task's load, with every other field
 * row-local or a rollup input: the other loaded rows must be re-read as well.
 */
export function isLoadChange(changedFields: unknown): boolean {
  if (!Array.isArray(changedFields) || changedFields.length === 0) return false;
  return (
    changedFields.every(
      (f) =>
        typeof f === 'string' &&
        (SPLICEABLE_FIELDS.has(f) || ROLLUP_FIELDS.has(f) || LOAD_FIELDS.has(f)),
    ) && changedFields.some((f) => LOAD_FIELDS.has(f as string))
  );
}

/**
 * Rows other than `taskId` whose overload fields a load change could move. A
 * deliberate superset: rows carry resource ids and an assignee id but no
 * resource-to-user map (`Resource.user` is workspace-Admin only), so the client
 * cannot tell which rows belong to the person who gained or lost the load.
 * When load can only fall (an assignment removed) only a flagged row can change;
 * otherwise any row with an owner can.
 */
export function cachedLoadPeerIds(
  rows: readonly Task[],
  taskId: string,
  mayIncrease: boolean,
): string[] {
  return rows
    .filter(
      (t) =>
        t.id !== taskId &&
        (t.assigneeIsOverallocated ||
          (mayIncrease && (t.assignees.length > 0 || t.assigneeId != null))),
    )
    .map((t) => t.id);
}

/** Ancestor ids of `taskId` (nearest first) from the cached list's `parentId` links. */
export function cachedAncestorIds(rows: readonly Task[], taskId: string): string[] {
  const byId = new Map(rows.map((t) => [t.id, t]));
  const out: string[] = [];
  const seen = new Set<string>([taskId]);
  let parent = byId.get(taskId)?.parentId ?? null;
  while (parent !== null && !seen.has(parent)) {
    const row = byId.get(parent);
    if (!row) break;
    out.push(parent);
    seen.add(parent);
    parent = row.parentId ?? null;
  }
  return out;
}

/**
 * Tasks whose `is_blocked` depends on the status of one of `ids`: their direct
 * dependency successors that are cached rows. Null when that cannot be known
 * (dependencies not loaded although some row has a predecessor).
 */
export function cachedSuccessorIds(
  rows: readonly Task[],
  links: readonly TaskLink[] | undefined,
  ids: readonly string[],
): string[] | null {
  if (!links) return rows.some((t) => (t.predecessorCount ?? 0) > 0) ? null : [];
  const sources = new Set(ids);
  const cached = new Set(rows.map((t) => t.id));
  return links
    .filter((l) => sources.has(l.sourceId) && cached.has(l.targetId))
    .map((l) => l.targetId);
}

/**
 * True when the frame names a concrete set of changed fields that are ALL known
 * row-local ones. A missing/empty list (legacy emitters, `{"id"}`-only frames)
 * means "unknown", which must take the full-refetch path.
 */
export function isSpliceableChange(changedFields: unknown): boolean {
  if (!Array.isArray(changedFields) || changedFields.length === 0) return false;
  return changedFields.every((f) => typeof f === 'string' && SPLICEABLE_FIELDS.has(f));
}

/** Mirrors the statuses the server's overload annotation leaves out (`_open_load_q`). */
function isOpenStatus(status: Task['status'] | undefined): boolean {
  return status !== 'BACKLOG' && status !== 'COMPLETE';
}

export interface TaskRowSplicer {
  /** Queue a read-back of `taskId`; `version` is the frame's server_version. */
  request(taskId: string, version: number | null): void;
  /**
   * Like `request`, plus a read-back of every cached ancestor summary, whose
   * rolled-up values move with the edited row (#4950). Ancestors have no frame
   * version, so they are only protected by the newer-write race check. With
   * `statusChanged`, also reads the dependency successors, whose `is_blocked`
   * follows their predecessor's status.
   */
  requestWithAncestors(taskId: string, version: number | null, statusChanged?: boolean): void;
  /**
   * Queue the OTHER rows a load change on `taskId` can move (see
   * `cachedLoadPeerIds`), read back in batches. The caller queues `taskId` itself
   * only on true. False means the full refetch was scheduled instead: the row is
   * not cached, the list is partial or loading, or the rows outnumber
   * `TASK_SPLICE_MAX_PEERS`.
   */
  requestLoadPeers(taskId: string, mayIncrease: boolean): boolean;
  /**
   * A remote single-edge dependency event: read back the successor row(s), whose
   * `is_blocked` / `predecessor_count` moved. A deleted edge is resolved from the
   * cached dependencies; a created or updated one is also read from the API.
   */
  requestDependency(dependencyId: string, deleted: boolean): void;
  /** Cancel pending work; in-flight results are discarded. */
  dispose(): void;
}

export function createTaskRowSplicer(opts: {
  queryClient: QueryClient;
  getProjectId: () => string | null | undefined;
  /** Full-list fallback (the coalesced `scheduleInvalidate('tasks')`). */
  fallback: () => void;
}): TaskRowSplicer {
  const { queryClient, getProjectId, fallback } = opts;
  const pending = new Map<string, number | null>();
  const pendingEdges = new Set<string>();
  // Load peers, read in batches and not counted toward the per-row burst cap.
  const pendingPeers = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;
  // One flush at a time: a new 100 ms window must not start more GETs while a slow
  // batch is still running, or the in-flight count would be unbounded. An id in
  // flight is not re-fetched concurrently; a newer frame for it waits in `pending`.
  let flushing = false;
  // Ids whose row reads belong to the running flush. Their results are not in the
  // cache yet, so the cache alone cannot say which of them a newer frame affects.
  const inFlight = new Set<string>();
  // Overload flags do not bump server_version, so the version check in `readOne`
  // cannot tell that a list load has superseded a row read: count them instead.
  let listLoads = 0;
  const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
    if (event.type !== 'updated' || event.action.type !== 'success' || event.action.manual) return;
    const key = event.query.queryKey as readonly unknown[];
    if (key.length === 2 && key[0] === 'tasks' && key[1] === getProjectId()) listLoads += 1;
  });
  const abort = new AbortController();

  async function readOne(
    projectId: string,
    taskId: string,
    frameVersion: number | null,
  ): Promise<boolean> {
    // Returns true when the row was handled (spliced, re-queued or intentionally dropped).
    const loadsAtStart = listLoads;
    try {
      // `project` is what the server keys the active-baseline annotation on; without
      // it baseline_start/finish come back null and the splice would blank the overlay.
      const { data } = await apiClient.get<ApiTask>(`/tasks/${taskId}/`, {
        params: { project: projectId },
        signal: abort.signal,
      });
      if (disposed || getProjectId() !== projectId) return true;
      // A list load landed while this read was out: it may be newer than the
      // read, so read the row again instead of splicing over it.
      if (listLoads !== loadsAtStart) {
        enqueue(taskId, frameVersion);
        return true;
      }
      const fresh = mapTask(data);
      const key = ['tasks', projectId];
      const cached = queryClient.getQueryData<Task[]>(key);
      const idx = cached?.findIndex((t) => t.id === taskId) ?? -1;
      if (!cached || idx < 0) return false;
      const current = cached[idx];
      // A newer write already landed in the cache; this read lost the race.
      if (
        current.serverVersion !== undefined &&
        fresh.serverVersion !== undefined &&
        fresh.serverVersion < current.serverVersion
      ) {
        return true;
      }
      // The read is older than the frame that announced it (lagging replica):
      // splicing it in would show pre-edit values, so take the full path.
      if (
        frameVersion !== null &&
        fresh.serverVersion !== undefined &&
        fresh.serverVersion < frameVersion
      ) {
        return false;
      }
      // The server's overload count covers open tasks only, so crossing that line
      // moves `assignee_is_overallocated` on the same person's OTHER rows. The
      // cache cannot tell which those are, so every row that could move is read.
      if (isOpenStatus(current.status) !== isOpenStatus(fresh.status)) {
        const reopened = isOpenStatus(fresh.status);
        const couldMove = reopened
          ? data.assignee != null || (data.assignments?.length ?? 0) > 0
          : cached.some((t) => t.id !== taskId && t.assigneeIsOverallocated);
        if (couldMove) {
          // A slim first paint carries no owners or flags to choose rows from.
          if (isSlimScheduleCache(projectId)) return false;
          const peers = cachedLoadPeerIds(cached, taskId, reopened);
          if (peers.length > TASK_SPLICE_MAX_PEERS) return false;
          for (const id of peers) pendingPeers.add(id);
        }
      }
      queryClient.setQueryData<Task[]>(key, (old) =>
        // `wbs` is derived client-side from tree position, not by mapTask.
        old?.map((t) => (t.id === taskId ? { ...fresh, wbs: t.wbs } : t)),
      );
      return true;
    } catch {
      return false;
    }
  }

  async function readPeers(projectId: string, ids: readonly string[]): Promise<boolean> {
    const loadsAtStart = listLoads;
    try {
      // The task list narrowed to these rows; `project` keys the baseline
      // annotation exactly as the single-row read does.
      const { data } = await apiClient.get<{ results: ApiTask[] }>('/tasks/', {
        params: { project: projectId, id__in: ids.join(','), page_size: ids.length },
        signal: abort.signal,
      });
      if (disposed || getProjectId() !== projectId) return true;
      if (listLoads !== loadsAtStart) {
        for (const id of ids) pendingPeers.add(id);
        arm();
        return true;
      }
      const fresh = new Map(data.results.map((t) => [t.id, mapTask(t)]));
      // A row the server no longer lists was deleted or moved: the cache is wrong.
      if (ids.some((id) => !fresh.has(id))) return false;
      queryClient.setQueryData<Task[]>(['tasks', projectId], (old) =>
        old?.map((t) => {
          const next = fresh.get(t.id);
          if (!next) return t;
          // A newer write already landed in the cache; keep it.
          if (
            t.serverVersion !== undefined &&
            next.serverVersion !== undefined &&
            next.serverVersion < t.serverVersion
          ) {
            return t;
          }
          return { ...next, wbs: t.wbs };
        }),
      );
      return true;
    } catch {
      return false;
    }
  }

  async function readEdge(projectId: string, dependencyId: string): Promise<boolean> {
    try {
      const { data } = await apiClient.get<{ predecessor: string; successor: string }>(
        `/dependencies/${dependencyId}/`,
        { signal: abort.signal },
      );
      if (disposed || getProjectId() !== projectId) return true;
      const rows = queryClient.getQueryData<Task[]>(['tasks', projectId]) ?? [];
      const has = (id: string) => rows.some((t) => t.id === id);
      if (has(data.successor)) enqueue(data.successor, null);
      // A cross-project edge whose successor lives elsewhere moves no row here;
      // an edge with neither end cached is something this cache cannot explain.
      return has(data.successor) || has(data.predecessor);
    } catch {
      return false;
    }
  }

  async function flush(): Promise<void> {
    timer = null;
    if (flushing) return; // the running flush re-arms the timer when it ends
    const projectId = getProjectId();
    const edges = [...pendingEdges];
    pendingEdges.clear();
    if (!projectId) {
      pending.clear();
      pendingPeers.clear();
      return;
    }
    if (pending.size + edges.length > TASK_SPLICE_MAX_BURST) {
      pending.clear();
      pendingPeers.clear();
      fallback();
      return;
    }
    flushing = true;
    try {
      // Edges first: each adds its successor to `pending` for the row reads below.
      const resolved = await mapWithConcurrency(edges, TASK_SPLICE_CONCURRENCY, (id) =>
        readEdge(projectId, id),
      );
      if (disposed) return;
      const batch = [...pending];
      pending.clear();
      if (resolved.some((ok) => !ok) || batch.length > TASK_SPLICE_MAX_BURST) {
        pendingPeers.clear();
        fallback();
        return;
      }
      // A peer also queued as a row is read below; one queued again after that read
      // starts stays queued.
      for (const [id] of batch) {
        pendingPeers.delete(id);
        inFlight.add(id);
      }
      const results = await mapWithConcurrency(batch, TASK_SPLICE_CONCURRENCY, ([id, v]) =>
        readOne(projectId, id, v),
      );
      if (disposed) return;
      if (results.some((ok) => !ok)) {
        pendingPeers.clear();
        fallback();
        return;
      }
      // Taken after the row reads, which queue the peers of a closed or reopened
      // task.
      const peers = [...pendingPeers];
      pendingPeers.clear();
      for (const id of peers) inFlight.add(id);
      const chunks: string[][] = [];
      for (let i = 0; i < peers.length; i += TASK_SPLICE_PEER_BATCH) {
        chunks.push(peers.slice(i, i + TASK_SPLICE_PEER_BATCH));
      }
      const peerResults = await mapWithConcurrency(chunks, TASK_SPLICE_CONCURRENCY, (ids) =>
        readPeers(projectId, ids),
      );
      if (!disposed && peerResults.some((ok) => !ok)) fallback();
    } finally {
      inFlight.clear();
      flushing = false;
      if (!disposed && (pending.size > 0 || pendingEdges.size > 0 || pendingPeers.size > 0)) arm();
    }
  }

  function arm(): void {
    timer ??= setTimeout(() => void flush(), TASK_SPLICE_COALESCE_MS);
  }

  function enqueue(taskId: string, version: number | null): void {
    const prev = pending.get(taskId);
    // A versionless request (ancestor, successor) must not erase a queued frame version.
    const next = prev == null ? version : version === null ? prev : Math.max(prev, version);
    pending.set(taskId, next);
    arm();
  }

  return {
    request(taskId, version) {
      if (disposed) return;
      enqueue(taskId, version);
    },
    requestWithAncestors(taskId, version, statusChanged = false) {
      if (disposed) return;
      const projectId = getProjectId();
      const rows = queryClient.getQueryData<Task[]>(['tasks', projectId]) ?? [];
      const chain = [taskId, ...cachedAncestorIds(rows, taskId)];
      const successors = statusChanged
        ? cachedSuccessorIds(
            rows,
            queryClient.getQueryData<TaskLink[]>(['dependencies', projectId]),
            chain,
          )
        : [];
      if (successors === null) {
        fallback();
        return;
      }
      enqueue(taskId, version);
      for (const id of [...chain.slice(1), ...successors]) enqueue(id, null);
    },
    requestLoadPeers(taskId, mayIncrease) {
      if (disposed) return false;
      const projectId = getProjectId();
      const rows = queryClient.getQueryData<Task[]>(['tasks', projectId]);
      // A slim first paint carries no owners or flags, and a load in flight would
      // overwrite a splice: neither can name the affected rows.
      if (
        !rows?.some((t) => t.id === taskId) ||
        isSlimScheduleCache(projectId ?? undefined) ||
        queryClient.isFetching({ queryKey: ['tasks', projectId] }) > 0
      ) {
        fallback();
        return false;
      }
      // A row being read may come back flagged from before this change, so it is
      // read again after the running flush, whatever the cache says about it now.
      const peers = new Set([...cachedLoadPeerIds(rows, taskId, mayIncrease), ...inFlight]);
      peers.delete(taskId);
      if (peers.size > TASK_SPLICE_MAX_PEERS) {
        fallback();
        return false;
      }
      for (const id of peers) pendingPeers.add(id);
      arm();
      return true;
    },
    requestDependency(dependencyId, deleted) {
      if (disposed) return;
      const projectId = getProjectId();
      const rows = queryClient.getQueryData<Task[]>(['tasks', projectId]);
      const link = queryClient
        .getQueryData<TaskLink[]>(['dependencies', projectId])
        ?.find((l) => l.id === dependencyId);
      // A list load in flight may predate this edit and would overwrite a splice,
      // so queue the follow-up load instead. An unknown deleted edge names no row.
      if (!rows || queryClient.isFetching({ queryKey: ['tasks', projectId] }) > 0) {
        fallback();
        return;
      }
      if (deleted && !link) {
        fallback();
        return;
      }
      // The cached (old) successor covers a deletion or a re-pointed edge.
      if (link && rows.some((t) => t.id === link.targetId)) enqueue(link.targetId, null);
      if (!deleted) {
        pendingEdges.add(dependencyId);
        arm();
      }
    },
    dispose() {
      disposed = true;
      unsubscribe();
      abort.abort();
      if (timer !== null) clearTimeout(timer);
      timer = null;
      pending.clear();
      pendingEdges.clear();
      pendingPeers.clear();
    },
  };
}
