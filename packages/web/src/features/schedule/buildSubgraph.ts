/**
 * Extract the downstream cone of a given task (inclusive) plus its out-of-cone
 * predecessors as fixed inputs.
 *
 * The CPM worker needs only the tasks and links affected by a drag: the
 * downstream cone plus its out-of-cone predecessors as fixed inputs (anchors
 * that constrain the forward pass but are never recomputed). This keeps the
 * worker payload small for large schedules.
 *
 * Summary dependencies are expanded to leaf level first (issue #3535). A
 * summary's children are WBS containment, not link edges, so a BFS over literal
 * `TaskLink` rows could not reach a task gated on a summary from a drag that
 * started inside the phase — the successor was ABSENT from the preview, not
 * miscalculated. See {@link expandSummaryLinks}.
 */

import type { Task, TaskLink } from '@/types';
import type { CpmEdge, CpmTask } from '@/workers/cpmWorker.types';

/**
 * The minimal edge shape the summary-expansion rule reads. `type` and `lag` are
 * optional so a caller that carries only endpoints (the reforecast causal chain)
 * can share the one implementation instead of copying the fan-out rule.
 */
export interface ExpandableLink {
  sourceId: string;
  targetId: string;
  type?: string;
  lag?: number;
}

/**
 * Ceiling on the leaf-level edges a summary expansion may produce — mirrors the
 * server's `MAX_EXPANDED_EDGES` (`trueppm_scheduler/engine/limits.py`), and
 * `test_wasm_conformance.py` asserts the two values agree.
 *
 * The expansion runs synchronously on the main thread (inside the drag-start
 * handler, the dependency-hover memo and the reforecast causal chain), so the
 * cross product needs its own bound rather than relying on the server never
 * handing the client a wider graph: the server's cap can be raised (it was, from
 * 100,000 to 250,000, in #3825) and a client with no guard of its own would then
 * grind through whatever arrived. See {@link expandSummaryLinks} for what happens
 * past it.
 */
export const MAX_EXPANDED_EDGES = 250_000;

/**
 * BFS from `startTaskId` following link edges in the forward direction
 * (sourceId → targetId). Returns the downstream cone plus its out-of-cone
 * predecessors as fixed inputs, as CPM worker types.
 *
 * `externalLinks` are links from a task in another project of the program into one
 * of `tasks` (`useScheduleTasks().externalLinks`, #5462). The server schedules a
 * linked program as one network (ADR-0120 D3), so such a predecessor holds its
 * successor too. It rides along as a fixed input at its stored dates.
 */
export function buildSubgraph(
  startTaskId: string,
  tasks: Task[],
  links: TaskLink[],
  externalLinks: readonly TaskLink[] = [],
): { tasks: CpmTask[]; edges: CpmEdge[] } {
  // Index tasks by id for fast lookup
  const taskIndex = new Map<string, Task>();
  for (const t of tasks) taskIndex.set(t.id, t);

  const childrenByParent = buildChildrenMap(tasks);
  const effectiveLinks = expandSummaryLinks(
    [...links, ...externalLinks],
    childrenByParent,
    startTaskId,
  );

  // Build adjacency list: sourceId → outgoing links
  const outgoing = new Map<string, TaskLink[]>();
  for (const t of tasks) outgoing.set(t.id, []);
  for (const link of effectiveLinks) {
    outgoing.get(link.sourceId)?.push(link);
  }

  const visited = reachableFrom(startTaskId, outgoing);
  const anchors = externalPredecessors(effectiveLinks, visited, taskIndex);
  const external = otherProjectPredecessors(effectiveLinks, visited, taskIndex);
  const inputs = new Set([...visited, ...anchors, ...external.keys()]);
  return {
    tasks: [
      ...toCpmTasks(visited, taskIndex),
      ...toCpmTasks(anchors, taskIndex).map((t) => ({ ...t, fixedInput: true })),
      ...external.values(),
    ],
    edges: internalEdges(effectiveLinks, inputs, anchors),
  };
}

/**
 * Predecessors of cone members that sit OUTSIDE the cone (#5193). A pull-in
 * drag lets a successor move earlier, and the server holds it behind every
 * predecessor — including one the dragged task never touches (a join: A -> C
 * and B -> C, drag A). Without B the preview slid C back before B finished.
 * They ride along as fixed inputs: their own predecessors are not included, so
 * the pass leaves them where the last server run put them, and the result
 * collector omits them. The drag root's own predecessors are included too
 * (#5194): the server treats a drop as a start-no-earlier-than floor, not a
 * placement, so a drop earlier than the root's predecessors allow leaves the
 * root where the network puts it, and the preview needs those predecessors to
 * show that.
 */
function externalPredecessors(
  links: TaskLink[],
  cone: Set<string>,
  taskIndex: Map<string, Task>,
): Set<string> {
  const anchors = new Set<string>();
  for (const link of links) {
    if (cone.has(link.targetId) && !cone.has(link.sourceId) && taskIndex.has(link.sourceId)) {
      anchors.add(link.sourceId);
    }
  }
  return anchors;
}

/**
 * Predecessors of cone members that live in another project (#5462), as fixed
 * inputs built from the dates the link carries. A task reached by several links is
 * sent once. The title is not carried: nothing in the preview names an anchor.
 */
function otherProjectPredecessors(
  links: TaskLink[],
  cone: Set<string>,
  taskIndex: Map<string, Task>,
): Map<string, CpmTask> {
  const external = new Map<string, CpmTask>();
  for (const link of links) {
    const pred = link.externalPredecessor;
    if (!pred || !cone.has(link.targetId) || taskIndex.has(link.sourceId)) continue;
    external.set(link.sourceId, {
      id: link.sourceId,
      earlyStart: pred.start,
      earlyFinish: pred.finish,
      lateFinish: pred.finish,
      // Never laid out: an external input is read from its two dates, so this only
      // tells work from a milestone.
      durationDays: pred.isMilestone ? 0 : 1,
      isMilestone: pred.isMilestone,
      milestoneAtDayEnd: pred.milestoneAtDayEnd,
      name: '',
      fixedInput: true,
      external: true,
    });
  }
  return external;
}

/**
 * Map each parent task's id to its direct children's ids.
 *
 * Mirrors the server's `_build_children_map` (`scheduling/tasks.py`), which
 * keys the same map by WBS parenthood. This does NOT re-derive that
 * relationship: `Task.parentId` IS the server's `parent_id`, a read-only
 * annotation computed from `wbs_path` (`projects/views.py`), so the client and
 * the server are reading one containment fact rather than two implementations
 * of it. A task with at least one entry here is a summary, the same predicate
 * `expand_summary_dependencies` applies.
 */
export function buildChildrenMap(tasks: Task[]): Map<string, string[]> {
  const childrenByParent = new Map<string, string[]>();
  for (const t of tasks) {
    if (!t.parentId) continue;
    const siblings = childrenByParent.get(t.parentId);
    if (siblings) siblings.push(t.id);
    else childrenByParent.set(t.parentId, [t.id]);
  }
  return childrenByParent;
}

/** Every leaf descendant of `id` — or `[id]` itself when it has no children. */
function collectLeaves(id: string, childrenByParent: Map<string, string[]>): string[] {
  const leaves: string[] = [];
  const seen = new Set<string>();
  const stack = [id];
  while (stack.length > 0) {
    const node = stack.pop()!;
    // A malformed tree (a parent cycle, or a node reachable by two paths) must
    // not spin here — the server's `_collect_leaves` guards the same way.
    if (seen.has(node)) continue;
    seen.add(node);
    const children = childrenByParent.get(node);
    if (children === undefined || children.length === 0) leaves.push(node);
    else stack.push(...children);
  }
  return leaves;
}

/**
 * Replace every link touching a summary with the leaf-level cross product of
 * its endpoints, mirroring the server's `expand_summary_dependencies`
 * (`packages/scheduler/src/trueppm_scheduler/engine/`).
 *
 * This is a deliberate MIRROR of a server rule, which carries drift risk — if
 * the server's expansion changes, this silently disagrees. It is the shape
 * chosen anyway because the alternative is worse in a way the preview cannot
 * absorb: the expanded edge set is a property of the whole project network, and
 * the drag preview must produce a new answer per animation frame with no
 * network round trip (ADR-0599's offline/preview carve-out). Serving it from
 * the API would put a fetch on the drag path. What bounds the risk is that the
 * rule's INPUT is not mirrored — `parentId` is the server's own annotation (see
 * {@link buildChildrenMap}) — so only the fan-out itself is duplicated, and
 * `cpmEngine.conformance.test.ts` is where a divergence would be caught.
 *
 * A leaf-pair collision between any two resulting edges (direct or expanded) is
 * resolved like the server's `_cross_product_edges` (#4434): same type keeps the
 * larger lag. The one difference is a different-type collision — the server
 * rejects the run, the preview keeps the first-seen edge (see {@link mergeEdge}).
 *
 * Two deviations from the server, both deliberate:
 *
 *  - **SS/SF from a summary is dropped, not expanded.** ADR-0370 /
 *    `_reject_summary_start_links` rejects that link outright, because fanning
 *    a start-side constraint across every leaf turns the successor's `max()`
 *    into "wait for the LAST-starting leaf" and silently over-constrains it
 *    (the #1854 bug). Such a link cannot survive a server CPM run at all, so
 *    the honest preview of one is to show nothing rather than a slip the
 *    server will never produce. FF/SF *into* a summary is dropped for the same
 *    reason (#4437): a summary finishes with its latest leaf, so fanning the
 *    link out would make every leaf finish with the predecessor.
 *  - **A summary that is the drag ROOT keeps its own outgoing links.** The
 *    server drops summary nodes because it recomputes their dates by rollup
 *    (`apply_summary_rollups`); the preview has no rollup pass, so dropping the
 *    node the user is dragging would leave an empty subgraph. Keeping its
 *    literal edges preserves exactly the pre-#3535 behavior for that gesture
 *    rather than regressing it to nothing. Scoped to the root: any OTHER
 *    summary is fully expanded, so a stale summary-anchored constraint can
 *    never block the pull-in that mechanism 1 now performs.
 *
 * **Past {@link MAX_EXPANDED_EDGES} the links come back unexpanded.** The bound is
 * checked from leaf COUNTS before any cross product is built, summing
 * `leaves(source) * leaves(target)` over every surviving link exactly as the
 * server's `_expansion_exceeds_bound` does (an upper bound: two links landing on
 * one leaf pair count twice, the safe direction for a cap). The server refuses to
 * schedule such a network at all (`InvalidScheduleInput`), so no expansion here
 * could match a server result; the cheap, honest stand-in is the literal graph —
 * the pre-#3535 behavior — rather than a main-thread stall the user cannot
 * escape. Throwing is not an option: two of the three callers run inside a
 * render memo or a drag gesture, which cannot fail mid-frame.
 */
type LinkDisposition = 'keep' | 'drop' | 'expand';

/**
 * Which of the three summary-expansion outcomes `link` takes — see the
 * docstring above for why each rule exists.
 */
function classifyLink(
  link: ExpandableLink,
  isSummary: (id: string) => boolean,
  startTaskId: string | null,
): LinkDisposition {
  const sourceIsSummary = isSummary(link.sourceId);
  const targetIsSummary = isSummary(link.targetId);

  if (!sourceIsSummary && !targetIsSummary) return 'keep';
  if (sourceIsSummary && link.sourceId === startTaskId) {
    // The drag root is ITSELF the summary — see the docstring's second
    // deviation. Deliberately not "the root is this link's source": a leaf
    // root linked INTO a phase (`A -> S`) must still expand, or the drag
    // reaches the summary node and stops, which is the very absence #3535 is
    // about.
    return 'keep';
  }
  if (sourceIsSummary && (link.type === 'SS' || link.type === 'SF')) {
    return 'drop'; // ADR-0370: the server refuses to schedule this link at all.
  }
  if (targetIsSummary && (link.type === 'FF' || link.type === 'SF')) {
    return 'drop'; // #4437: the successor-side twin, refused by the server too.
  }
  return 'expand';
}

/** The leaf-level cross product of `link`'s endpoints, self-pairs removed. */
function crossProductEdges<L extends ExpandableLink>(
  link: L,
  leaves: (id: string) => string[],
): L[] {
  const edges: L[] = [];
  for (const source of leaves(link.sourceId)) {
    for (const target of leaves(link.targetId)) {
      // A summary→summary link inside one phase expands onto pairs of its own
      // leaves; a self-edge is not a dependency and would deadlock the sort.
      if (source === target) continue;
      edges.push({ ...link, sourceId: source, targetId: target });
    }
  }
  return edges;
}

/**
 * Fold `edge` into `chosen`, resolving a leaf-pair collision by MEANING rather
 * than list order, exactly as the server's `_cross_product_edges` does (#4434).
 *
 * - Same type: both read `succ >= pred + lag` on the same anchors, so the larger
 *   lag implies the smaller — keep the larger.
 * - Different types: neither implies the other. The server refuses the whole run
 *   (`InvalidScheduleInput`); a preview cannot throw mid-drag, so it keeps the
 *   first-seen edge and ignores the later one. The commit will be rejected by
 *   the server either way, so the preview shows a stand-in, never a result.
 *
 * Collisions are checked against direct leaf→leaf links too, since the server
 * resolves every edge — direct or expanded — through the same pair map. A Map
 * keeps a replaced key's original insertion slot, matching the server's stable
 * output order.
 */
function mergeEdge<L extends ExpandableLink>(chosen: Map<string, L>, edge: L): void {
  const key = `${edge.sourceId}\u0000${edge.targetId}`;
  const prior = chosen.get(key);
  if (prior !== undefined) {
    if (prior.type !== edge.type) return;
    if ((edge.lag ?? 0) <= (prior.lag ?? 0)) return;
  }
  chosen.set(key, edge);
}

export function expandSummaryLinks<L extends ExpandableLink>(
  links: readonly L[],
  childrenByParent: Map<string, string[]>,
  startTaskId: string | null,
): L[] {
  if (childrenByParent.size === 0) return [...links];

  const leavesOf = new Map<string, string[]>();
  const leaves = (id: string): string[] => {
    let cached = leavesOf.get(id);
    if (cached === undefined) {
      cached = collectLeaves(id, childrenByParent);
      leavesOf.set(id, cached);
    }
    return cached;
  };
  const isSummary = (id: string): boolean => (childrenByParent.get(id)?.length ?? 0) > 0;

  // Classify first and bound the cross product from leaf counts, so nothing is
  // materialized for a network past the cap (see the docstring above).
  const kept: { link: L; expand: boolean }[] = [];
  let estimated = 0;
  for (const link of links) {
    const disposition = classifyLink(link, isSummary, startTaskId);
    if (disposition === 'drop') continue;
    const expand = disposition === 'expand';
    estimated += expand ? leaves(link.sourceId).length * leaves(link.targetId).length : 1;
    if (estimated > MAX_EXPANDED_EDGES) return [...links];
    kept.push({ link, expand });
  }

  // One edge per endpoint pair — see {@link mergeEdge}.
  const chosen = new Map<string, L>();
  for (const { link, expand } of kept) {
    if (!expand) {
      mergeEdge(chosen, link);
      continue;
    }
    for (const edge of crossProductEdges(link, leaves)) mergeEdge(chosen, edge);
  }
  return [...chosen.values()];
}

/** Every task id reachable downstream of `startTaskId`, including itself. */
function reachableFrom(startTaskId: string, outgoing: Map<string, TaskLink[]>): Set<string> {
  const visited = new Set<string>();
  const queue: string[] = [startTaskId];

  while (queue.length > 0) {
    const id = queue.shift()!;
    if (visited.has(id)) continue;
    visited.add(id);
    for (const link of outgoing.get(id) ?? []) {
      if (!visited.has(link.targetId)) queue.push(link.targetId);
    }
  }
  return visited;
}

/**
 * Links with both endpoints inside the subgraph (cone plus fixed anchors). A
 * link that leaves the subgraph imposes nothing on the preview, since its
 * target is not recomputed.
 */
function internalEdges(links: TaskLink[], inputs: Set<string>, anchors: Set<string>): CpmEdge[] {
  const edges: CpmEdge[] = [];
  for (const link of links) {
    // An anchor contributes only its OUTGOING edges into the cone; an edge into
    // an anchor would make it derived rather than fixed.
    if (anchors.has(link.targetId)) continue;
    if (inputs.has(link.sourceId) && inputs.has(link.targetId)) {
      edges.push({
        sourceId: link.sourceId,
        targetId: link.targetId,
        type: link.type,
        lag: link.lag,
      });
    }
  }
  return edges;
}

/** Project the visited tasks into the shape the preview engine consumes. */
function toCpmTasks(visited: Set<string>, taskIndex: Map<string, Task>): CpmTask[] {
  const cpmTasks: CpmTask[] = [];
  for (const id of visited) {
    const t = taskIndex.get(id);
    if (!t) continue;
    // lateFinish: the real CPM late_finish from the last server run (issue
    // #1493). `baselineFinish` is a *baseline plan snapshot* — a semantically
    // different field — and using it (or `finish`) as a late_finish stand-in
    // made the CP-flip badge mis-fire (any slip past the baseline/current
    // finish read as "critical" regardless of actual float). Falls back to
    // `finish` only when the server hasn't populated late_finish yet (e.g.
    // before the first CPM run) — a conservative "assume zero float" default
    // that never falsely announces a slip as critical from an unset field.
    const lateFinish = t.lateFinish ?? t.finish;
    cpmTasks.push({
      id: t.id,
      earlyStart: t.start,
      earlyFinish: t.finish,
      lateFinish,
      // FULL working-day duration. The engine derives the remaining portion
      // itself from `remainingDuration` (issue #2813) — feeding it the full
      // duration for an in-progress task was what made the preview lay 10 days
      // of already-80%-burned work in front of every successor.
      durationDays: t.duration,
      isMilestone: t.isMilestone,
      milestoneAtDayEnd: t.milestoneAtDayEnd,
      name: t.name,
      // ADR-0132 progress facts. All four already exist on the web Task; the
      // preview simply never carried them across the worker boundary.
      isComplete: t.isComplete,
      actualStart: t.actualStart ?? null,
      actualFinish: t.actualFinish ?? null,
      remainingDuration: t.remainingDuration ?? null,
      // The SNET lower bound (#3535). Inert while the preview only pushed
      // tasks forward — a task's current start already satisfied its own
      // `planned_start` — and load-bearing now that a drag can pull its
      // successors earlier, which is precisely the move that would otherwise
      // slide a task through a date its PM pinned.
      plannedStart: t.plannedStart ?? null,
      // The server's own floor (#5460). `plannedStart` first: an optimistic or
      // spliced `planned_start` is newer than the floor the last read carried.
      startFloor: t.plannedStart ?? t.effectiveStartFloor ?? null,
    });
  }
  return cpmTasks;
}
