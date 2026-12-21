/**
 * Pure dependency-chain computation (#475), shared by the hover highlight
 * (`useDependencyHover`) and the sprint blast-radius hint (#480).
 */
import type { Task, TaskLink } from '@/types';
import { buildChildrenMap, expandSummaryLinks } from './buildSubgraph';

export interface DependencyChain {
  /** Hovered task id (the chain "origin"). null when nothing is hovered. */
  hoveredId: string | null;
  /** All task ids transitively upstream from the hovered task (predecessors). */
  predecessors: ReadonlySet<string>;
  /** All task ids transitively downstream (successors). */
  successors: ReadonlySet<string>;
  /** Union of predecessors + hoveredId + successors. Used as the focusChainIds
   *  prop on TaskListPanel — non-members get dimmed. */
  chain: ReadonlySet<string>;
}

export interface ChainAdjacency {
  predsByTask: Map<string, string[]>;
  succsByTask: Map<string, string[]>;
}

function toAdjacency(links: readonly TaskLink[]): ChainAdjacency {
  const predsByTask = new Map<string, string[]>();
  const succsByTask = new Map<string, string[]>();
  for (const link of links) {
    const succList = succsByTask.get(link.sourceId);
    if (succList) succList.push(link.targetId);
    else succsByTask.set(link.sourceId, [link.targetId]);

    const predList = predsByTask.get(link.targetId);
    if (predList) predList.push(link.sourceId);
    else predsByTask.set(link.targetId, [link.sourceId]);
  }
  return { predsByTask, succsByTask };
}

/**
 * Index the link graph in both directions.
 *
 * A task gated on a summary has no literal link to the summary's children (they
 * are WBS containment), so literal links alone miss them (#3602). Links without
 * a `type` expand as FS (the SS/SF drop does not apply). The expanded leaf edges
 * are UNIONED with the literal ones so a summary still follows its own links.
 */
export function buildChainAdjacency(
  links: readonly TaskLink[],
  tasks: readonly Task[],
): ChainAdjacency {
  const childrenByParent = buildChildrenMap(tasks as Task[]);
  if (childrenByParent.size === 0) return toAdjacency(links);
  const expanded = expandSummaryLinks(links as TaskLink[], childrenByParent, null);
  return toAdjacency([...links, ...expanded]);
}

function bfs(startId: string, adjacency: Map<string, string[]>): Set<string> {
  const visited = new Set<string>();
  const queue: string[] = [startId];
  while (queue.length > 0) {
    const id = queue.shift()!;
    const neighbours = adjacency.get(id);
    if (!neighbours) continue;
    for (const n of neighbours) {
      if (visited.has(n)) continue;
      visited.add(n);
      queue.push(n);
    }
  }
  return visited;
}

/** The full chain reachable from `originId`, in both directions. */
export function resolveChain(originId: string, adjacency: ChainAdjacency): DependencyChain {
  const predecessors = bfs(originId, adjacency.predsByTask);
  const successors = bfs(originId, adjacency.succsByTask);
  const chain = new Set<string>([originId]);
  for (const p of predecessors) chain.add(p);
  for (const s of successors) chain.add(s);
  return { hoveredId: originId, predecessors, successors, chain };
}
