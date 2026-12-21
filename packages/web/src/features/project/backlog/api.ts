/**
 * API boundary for the product backlog (ADR-0105). Maps the grooming endpoint's
 * snake_case payload into the UI {@link ProductBacklog} shape, reusing the shared
 * `mapTask` so stories/epics carry the full canonical Task surface.
 */

import { apiClient } from '@/api/client';
import type { QuickAddType } from './quickAddTypes';
import { mapTask, type ApiTask } from '@/hooks/useScheduleTasks';
import type { AcceptanceCriterion, DorState, PrioritizationModel, TaskType } from '@/types';
import type { Task } from '@/types';
import type { EpicGroup, GroomingHealth, ProductBacklog } from './types';

interface ApiEpicGroup {
  epic: ApiTask;
  stories: ApiTask[];
  rollup: { story_count: number; points_total: number; points_done: number };
}

interface ApiProductBacklog {
  epics: ApiEpicGroup[];
  ungrouped: ApiTask[];
  health: {
    dor_pct: number;
    ready_count: number;
    ready_points: number;
    capacity_points: number | null;
    unestimated: number;
    ac_met: number;
    ac_total: number;
    story_count: number;
  };
  scoring: { model: PrioritizationModel };
  truncated?: boolean;
  limit?: number;
  offset?: number;
}

function mapHealth(h: ApiProductBacklog['health']): GroomingHealth {
  return {
    dorPct: h.dor_pct,
    readyCount: h.ready_count,
    readyPoints: h.ready_points,
    capacityPoints: h.capacity_points,
    unestimated: h.unestimated,
    acMet: h.ac_met,
    acTotal: h.ac_total,
    storyCount: h.story_count,
  };
}

function mapEpicGroup(g: ApiEpicGroup): EpicGroup {
  return {
    epic: mapTask(g.epic),
    stories: g.stories.map(mapTask),
    rollup: {
      storyCount: g.rollup.story_count,
      pointsTotal: g.rollup.points_total,
      pointsDone: g.rollup.points_done,
    },
  };
}

export function fromApiProductBacklog(raw: ApiProductBacklog): ProductBacklog {
  return {
    epics: raw.epics.map(mapEpicGroup),
    ungrouped: raw.ungrouped.map(mapTask),
    health: mapHealth(raw.health),
    scoring: { model: raw.scoring.model },
    truncated: raw.truncated ?? false,
    limit: raw.limit ?? 0,
    offset: raw.offset ?? 0,
  };
}

/** Fetch one rank-ordered page of the grooming view; `offset` 0 is today's first page. */
export async function fetchProductBacklog(projectId: string, offset = 0): Promise<ProductBacklog> {
  const qs = offset > 0 ? `?offset=${offset}` : '';
  const res = await apiClient.get<ApiProductBacklog>(
    `/projects/${projectId}/product-backlog/${qs}`,
  );
  return fromApiProductBacklog(res.data);
}

/** Stories (not epics) present in a possibly multi-page backlog. */
export function loadedStoryCount(backlog: ProductBacklog | undefined): number {
  if (!backlog) return 0;
  return backlog.epics.reduce((n, g) => n + g.stories.length, 0) + backlog.ungrouped.length;
}

/**
 * Append a later page (#2344) onto an already-loaded backlog. Every page carries the
 * whole epic list, whole-backlog health and rollups, so those come from the newer
 * page; only the story rows accumulate. Stories already present (a page boundary that
 * shifted under a concurrent rerank) are dropped rather than duplicated.
 */
export function mergeBacklogPage(base: ProductBacklog, page: ProductBacklog): ProductBacklog {
  const seen = new Set<string>([
    ...base.epics.flatMap((g) => g.stories.map((s) => s.id)),
    ...base.ungrouped.map((s) => s.id),
  ]);
  const fresh = (rows: Task[]) => rows.filter((s) => !seen.has(s.id));
  const pageByEpic = new Map(page.epics.map((g) => [g.epic.id, g]));
  const baseEpicIds = new Set(base.epics.map((g) => g.epic.id));
  const epics: EpicGroup[] = base.epics.map((g) => {
    const p = pageByEpic.get(g.epic.id);
    return p ? { ...p, stories: [...g.stories, ...fresh(p.stories)] } : g;
  });
  for (const g of page.epics) {
    if (!baseEpicIds.has(g.epic.id)) epics.push({ ...g, stories: fresh(g.stories) });
  }
  return {
    ...page,
    offset: base.offset,
    epics,
    ungrouped: [...base.ungrouped, ...fresh(page.ungrouped)],
  };
}

export async function postAutoRank(projectId: string): Promise<{ reranked: number }> {
  const res = await apiClient.post<{ reranked: number; model: PrioritizationModel }>(
    `/projects/${projectId}/product-backlog/auto-rank/`,
  );
  return { reranked: res.data.reranked };
}

export async function patchTaskDor(taskId: string, dor: DorState): Promise<void> {
  await apiClient.patch(`/tasks/${taskId}/`, { dor });
}

/**
 * The scalar story fields the grooming drawer (#1043) edits as one batched PATCH.
 * camelCase here; mapped to the serializer's snake_case in {@link patchStory}.
 * `parentEpic: null` clears the epic link (ungroups the story).
 */
export interface StoryScalarPatch {
  name?: string;
  /** Long-form description — maps to the API's `notes` field. */
  notes?: string;
  type?: TaskType;
  parentEpic?: string | null;
  storyPoints?: number | null;
  dor?: DorState;
  businessValue?: number | null;
  timeCriticality?: number | null;
  riskReduction?: number | null;
  jobSize?: number | null;
  reach?: number | null;
  impact?: number | null;
  confidence?: number | null;
  effort?: number | null;
  value?: number | null;
  effortEstimate?: number | null;
}

const STORY_FIELD_TO_WIRE: Record<keyof StoryScalarPatch, string> = {
  name: 'name',
  notes: 'notes',
  type: 'type',
  parentEpic: 'parent_epic',
  storyPoints: 'story_points',
  dor: 'dor',
  businessValue: 'business_value',
  timeCriticality: 'time_criticality',
  riskReduction: 'risk_reduction',
  jobSize: 'job_size',
  reach: 'reach',
  impact: 'impact',
  confidence: 'confidence',
  effort: 'effort',
  value: 'value',
  effortEstimate: 'effort_estimate',
};

/**
 * Batch-PATCH the editable scalar fields of a backlog story (#1043). Only the
 * keys present on `patch` are sent, so a partial edit never clobbers untouched
 * fields. Structural fields (type, parent_epic, scoring inputs) are server-gated
 * to backlog managers (Admin+ or PO facet) — a 403 propagates to the caller.
 */
export async function patchStory(taskId: string, patch: StoryScalarPatch): Promise<void> {
  const body: Record<string, unknown> = {};
  for (const key of Object.keys(patch) as (keyof StoryScalarPatch)[]) {
    if (patch[key] !== undefined) body[STORY_FIELD_TO_WIRE[key]] = patch[key];
  }
  await apiClient.patch(`/tasks/${taskId}/`, body);
}

/**
 * Reparent a backlog story into an epic — or out of all epics with
 * `parentEpicId: null` (ADR-0183). A single `parent_epic` PATCH: the story
 * lands in the target epic ordered by its existing priority_rank (no re-rank). The
 * write is server-gated to backlog managers (Admin+/PO) by `_validate_product_backlog`;
 * a 403/400 propagates so the caller can roll back the optimistic move.
 */
export async function reparentStory(taskId: string, parentEpicId: string | null): Promise<void> {
  await patchStory(taskId, { parentEpic: parentEpicId });
}

// ── Acceptance-criteria CRUD (ADR-0105 §2, flat collection) ────────────────────
// The criteria live nested-read inside each task, but mutate through their own
// flat endpoint with a `task` foreign key. Member+ writes (the team ticks the
// checklist during review), distinct from the Admin+/PO structural gate above.

interface ApiAcceptanceCriterion {
  id: string;
  text: string;
  given?: string;
  when?: string;
  then?: string;
  met: boolean;
  position: number;
  met_by_name?: string | null;
  met_at?: string | null;
}

function mapCriterion(c: ApiAcceptanceCriterion): AcceptanceCriterion {
  return {
    id: c.id,
    text: c.text,
    given: c.given,
    when: c.when,
    thenClause: c.then,
    met: c.met,
    position: c.position,
    metByName: c.met_by_name ?? null,
    metAt: c.met_at ?? null,
  };
}

export async function createCriterion(
  taskId: string,
  text: string,
  position: number,
): Promise<AcceptanceCriterion> {
  const res = await apiClient.post<ApiAcceptanceCriterion>('/acceptance-criteria/', {
    task: taskId,
    text,
    position,
  });
  return mapCriterion(res.data);
}

export async function updateCriterion(
  criterionId: string,
  patch: { text?: string; met?: boolean; position?: number },
): Promise<AcceptanceCriterion> {
  const res = await apiClient.patch<ApiAcceptanceCriterion>(
    `/acceptance-criteria/${criterionId}/`,
    patch,
  );
  return mapCriterion(res.data);
}

export async function deleteCriterion(criterionId: string): Promise<void> {
  await apiClient.delete(`/acceptance-criteria/${criterionId}/`);
}

export async function postSplitStory(taskId: string, name?: string): Promise<void> {
  await apiClient.post(`/tasks/${taskId}/split/`, name ? { name } : {});
}

/** One {id, server_version} entry of a reorder payload (ADR-0110). */
export interface ReorderEntry {
  id: string;
  server_version: number;
}

/**
 * Persist a manual drag reorder of the backlog (ADR-0110, #494). `stories` is the
 * COMPLETE current backlog in target priority order; the server writes dense
 * priority_rank 1..N and returns the count of rows whose rank changed. A 409 (stale
 * snapshot — another PO changed the backlog) propagates as an axios error for the caller
 * to handle by refetching and replaying the drag.
 */
export async function postReorderBacklog(
  projectId: string,
  stories: ReorderEntry[],
): Promise<{ updated: number }> {
  const res = await apiClient.post<{ updated: number }>(
    `/projects/${projectId}/product-backlog/reorder/`,
    { stories },
  );
  return { updated: res.data.updated };
}

/**
 * Quick-add a title-only backlog item (#921). Posts status=BACKLOG with the chosen
 * type (#2917); the server leaves priority_rank null so the item sorts to the bottom
 * of the backlog. Returns the new id so the caller can open its drawer.
 */
export async function createBacklogStory(
  projectId: string,
  name: string,
  type: QuickAddType = 'story',
): Promise<string> {
  const res = await apiClient.post<{ id: string }>('/tasks/', {
    project: projectId,
    name,
    status: 'BACKLOG',
    type,
  });
  return res.data.id;
}

/**
 * Create an epic. An epic is a Task with type=epic — a grouping node
 * excluded from CPM and committed-delivery aggregates, never schedulable. status=BACKLOG
 * keeps it in the backlog domain alongside its sibling stories; the server defaults
 * parent_epic and sprint to null (epics never nest). Server-gated to backlog managers
 * (Admin+ or PO facet) by `_validate_product_backlog` — a 403 propagates to the caller.
 */
export async function createEpic(projectId: string, name: string): Promise<void> {
  await apiClient.post('/tasks/', {
    project: projectId,
    name,
    status: 'BACKLOG',
    type: 'epic',
  });
}

/**
 * The scalar epic fields the {@link import('./components/EpicDetailDrawer')} edits as
 * one batched PATCH. An epic is a grouping Task excluded from scheduling, so only its
 * identity fields are editable: `name` and the long-form `notes` (description). Both are
 * normal task edits that do NOT trip the `_validate_product_backlog` structural gate, so
 * the server permits Admin+/PO-facet — matching the epic's own `canEdit` render-gate.
 */
export interface EpicScalarPatch {
  name?: string;
  /** Long-form description — maps to the API's `notes` field. */
  notes?: string;
}

/**
 * Batch-PATCH an epic's editable scalar fields. Only the keys present on `patch` are
 * sent, so a description-only edit never clobbers the name and vice-versa.
 */
export async function patchEpic(epicId: string, patch: EpicScalarPatch): Promise<void> {
  const body: Record<string, unknown> = {};
  if (patch.name !== undefined) body.name = patch.name;
  if (patch.notes !== undefined) body.notes = patch.notes;
  await apiClient.patch(`/tasks/${epicId}/`, body);
}

/**
 * Delete an epic. `parent_epic` is `on_delete=SET_NULL`, so the epic's child
 * stories survive and re-appear under "Ungrouped" — never a cascade delete. Server
 * permission is Admin+/Owner (the PO facet is deliberately excluded for DELETE), which
 * the epic's `canDelete` verdict already reflects.
 */
export async function deleteEpic(epicId: string): Promise<void> {
  await apiClient.delete(`/tasks/${epicId}/`);
}
