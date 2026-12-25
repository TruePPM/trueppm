/**
 * Boundary mapping between the `BacklogItem` REST serializer (#737, snake_case,
 * lowercase status enum) and the camelCase UI types. Isolated here so the rest
 * of the feature never sees the wire shape.
 */

import type { Methodology } from '@/types';
import type { BacklogItem, BacklogItemStatus, BacklogItemType, MemberProject } from './types';

/** Raw `BacklogItemSerializer` payload. */
export interface ApiBacklogItem {
  id: string;
  server_version: number;
  program: string;
  title: string;
  description: string;
  item_type: BacklogItemType;
  status: 'proposed' | 'pulled' | 'archived';
  tags: string[];
  /** Nullable server-side — `PositiveIntegerField(null=True)`; an unranked pool is valid. */
  priority_rank: number | null;
  story_points: number | null;
  pulled_task: string | null;
  // Where a PULLED item landed (#1994) — carried by the serializer so the
  // "Pulled" destination + a deep-link to the created task survive a reload,
  // not just the optimistic in-memory pull. Null for a not-yet-pulled item.
  pulled_task_project_id: string | null;
  pulled_task_project_name: string | null;
  pulled_at: string | null;
  pulled_by: string | null;
  created_by: number | null;
  created_at: string;
  updated_at: string;
}

const STATUS_TO_UI: Record<ApiBacklogItem['status'], BacklogItemStatus> = {
  proposed: 'PROPOSED',
  pulled: 'PULLED',
  archived: 'ARCHIVED',
};

const STATUS_TO_API: Record<BacklogItemStatus, ApiBacklogItem['status']> = {
  PROPOSED: 'proposed',
  PULLED: 'pulled',
  ARCHIVED: 'archived',
};

export function fromApiItem(raw: ApiBacklogItem): BacklogItem {
  return {
    id: raw.id,
    programId: raw.program,
    title: raw.title,
    description: raw.description || undefined,
    itemType: raw.item_type,
    status: STATUS_TO_UI[raw.status],
    tags: raw.tags ?? [],
    priorityRank: raw.priority_rank,
    storyPoints: raw.story_points,
    serverVersion: raw.server_version,
    createdAt: raw.created_at,
    updatedAt: raw.updated_at,
    // The status says an item was pulled; the task fields are null when the
    // caller has no access to the project it landed in.
    pulledTo:
      raw.pulled_task || raw.status === 'pulled'
        ? {
            taskId: raw.pulled_task ?? undefined,
            at: raw.pulled_at ?? raw.updated_at,
            // Reconstructed from the server on every read (#1994), so the
            // destination + deep-link no longer vanish after a refetch.
            projectId: raw.pulled_task_project_id ?? undefined,
            projectName: raw.pulled_task_project_name ?? undefined,
          }
        : undefined,
  };
}

/** PATCH body — only the writable fields the UI can edit, in API shape. */
export function toPatchPayload(patch: Partial<BacklogItem>): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (patch.title !== undefined) body.title = patch.title;
  if (patch.description !== undefined) body.description = patch.description ?? '';
  if (patch.itemType !== undefined) body.item_type = patch.itemType;
  if (patch.status !== undefined) body.status = STATUS_TO_API[patch.status];
  if (patch.tags !== undefined) body.tags = patch.tags;
  if (patch.priorityRank !== undefined) body.priority_rank = patch.priorityRank;
  // story_points is nullable server-side; a cleared field sends null, not omitted.
  if (patch.storyPoints !== undefined) body.story_points = patch.storyPoints ?? null;
  return body;
}

/**
 * Map a program project (from `useProgramProjects`) into a pull target.
 *
 * `effectiveMethodology` is the resolved value (web-rule 196), never the raw
 * per-project override — a project that never set its own preset inherits one,
 * and the picker must show what the project actually behaves as (#3644).
 */
export function toMemberProject(project: {
  id: string;
  name: string;
  colorDot?: string;
  effectiveMethodology?: Methodology;
  methodology?: Methodology;
}): MemberProject {
  return {
    id: project.id,
    name: project.name,
    color: project.colorDot,
    methodology: project.effectiveMethodology ?? project.methodology,
  };
}
