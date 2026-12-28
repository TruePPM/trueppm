import { useQuery, queryOptions } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import type { HealthState, Methodology, Project } from '@/types';
import type { PaginatedResponse } from '@/api/types';

/** Server health enum (projects.models.Health) values that map to a colored dot.
 *  AUTO (the default, "defer to rollup") and any unknown value stay hollow. */
type ApiHealth = 'AUTO' | 'ON_TRACK' | 'AT_RISK' | 'CRITICAL';

const HEALTH_STATE: Record<ApiHealth, HealthState> = {
  AUTO: 'unknown',
  ON_TRACK: 'on-track',
  AT_RISK: 'at-risk',
  CRITICAL: 'critical',
};

function toHealthState(health: string | undefined): HealthState {
  return HEALTH_STATE[health as ApiHealth] ?? 'unknown';
}

export interface UseProjectsResult {
  data: Project[] | undefined;
  /**
   * Total server-side project count. Exceeds `data.length` only when the account
   * has more projects than the page ceiling (ADR-0401), letting nav surfaces show
   * an honest "showing N of M" cue instead of silently truncating.
   *
   * Optional so existing `{ data, isLoading, error }` mocks stay valid; the real
   * hook always populates it once the query resolves.
   */
  count?: number;
  isLoading: boolean;
  error: Error | null;
}

interface ApiProject {
  id: string;
  name: string;
  /** The project key (ADR-1237). Absent on older fixtures. */
  code?: string;
  description: string;
  start_date: string;
  calendar: string;
  methodology?: Methodology;
  /** Server-resolved iteration term (workspace → program → project, ADR-0116). */
  effective_iteration_label?: string;
  /** Optional program FK (ADR-0070). Null for standalone projects. */
  program?: string | null;
  /** Null when standalone or withheld; `can_open_program` says whether to link it (#558). */
  program_name?: string | null;
  can_open_program?: boolean;
  /** The requesting user's own pin (#2390). Absent on pre-0.4 fixtures. */
  is_pinned?: boolean;
  /** PM/rollup health enum — mapped to the row's health dot. */
  health?: string;
  /** Count of non-deleted, not-yet-complete tasks (annotated on the list). */
  open_task_count?: number | null;
  /** Committed-vs-draft (#2962). Absent on pre-0.4 fixtures — treat as 'active'. */
  lifecycle?: 'draft' | 'active';
  /** Caller's role, or null for a WORKSPACE-visible project they are not a member of (ADR-1434). */
  my_role?: number | null;
}

// Deterministic palette cycled by index — no server-side color assignment yet.
// Values are Design System hex literals kept here as the canonical definition
// (components must not reference this array directly — they consume Project.colorDot).
const COLOR_PALETTE: ReadonlyArray<string> = [
  '#3E8C6D',
  '#E8A020',
  '#B91C1C',
  '#6B6965',
  '#316F57',
  '#1D4ED8',
  '#7C3AED',
  '#0E7490',
];

function mapProject(p: ApiProject, index: number): Project {
  return {
    id: p.id,
    name: p.name,
    // Carried so list-built links can use the key URL (ADR-1237); '' → undefined.
    code: p.code || undefined,
    // Server health enum → dot state; AUTO/unset stays hollow ('unknown').
    healthState: toHealthState(p.health),
    openTaskCount: p.open_task_count ?? null,
    // #3233: this was dropped, so every list, sidebar row and card rendered a draft
    // identically to a committed project. Passed through rather than defaulted here —
    // consumers treat absent as 'active', and collapsing the two at the boundary would
    // erase the distinction between "the server says active" and "this fixture predates
    // the field".
    lifecycle: p.lifecycle,
    // The modulo guarantees index is in bounds; fallback keeps TS happy on the readonly array type
    colorDot: COLOR_PALETTE[index % COLOR_PALETTE.length] ?? '#3E8C6D',
    // Default to HYBRID for projects created before ADR-0041 landed (preserves
    // pre-methodology behavior — all tabs visible).
    methodology: p.methodology ?? 'HYBRID',
    programId: p.program ?? null,
    programName: p.program_name ?? null,
    canOpenProgram: p.can_open_program ?? false,
    isPinned: p.is_pinned ?? false,
    // `GET /projects/` also returns WORKSPACE-visible projects the caller is not a
    // member of (ADR-1434), with `my_role: null`. Carried so callers that mean
    // "projects I belong to" can say so (`isMemberProject` in `@/lib/projectMembership`).
    myRole: 'my_role' in p ? (p.my_role ?? null) : undefined,
    // Lets list-only surfaces (the ⌘K cross-project view fallback) name the
    // sprints view with the project's own term without a per-project fetch.
    effectiveIterationLabel: p.effective_iteration_label,
  };
}

/**
 * The read behind {@link useProjects}.
 * Shared by the page's hook and the intent prefetch so the key and params cannot
 * drift apart: a prefetch under another key adds a request and saves nothing.
 */
export function projectsQueryOptions() {
  return queryOptions({
    queryKey: ['projects'],
    queryFn: async () => {
      // The server list defaults to page_size=200 (DirectoryPagination, ADR-0401),
      // so the sidebar/palette no longer truncate at the DRF-default 50 without the
      // client sending any param (which would break the `/projects/` route mocks).
      const res = await apiClient.get<PaginatedResponse<ApiProject>>('/projects/');
      return { items: res.data.results.map((p, i) => mapProject(p, i)), count: res.data.count };
    },
  });
}

/**
 * GET /api/v1/projects/ — the projects the user belongs to, plus WORKSPACE-visible
 * projects in the workspace they are not a member of (ADR-1434, `myRole: null`).
 *
 * Suppresses error state during the 401→token-refresh→retry cycle to prevent
 * a "Failed to load" flash while the interceptor silently retries the request.
 * colorDot is assigned client-side from a deterministic palette (no server color);
 * healthState and openTaskCount are mapped from the server's annotated list row.
 */
export function useProjects(): UseProjectsResult {
  const query = useQuery(projectsQueryOptions());

  return {
    data: query.data?.items,
    count: query.data?.count,
    isLoading: query.isLoading,
    // Suppress transient errors during the 401→token-refresh→retry cycle:
    // the axios interceptor retries transparently, so query.isFetching is true
    // while the retry is in flight. Showing an error during that window causes
    // a visible "Failed to load projects" flash even though the retry succeeds.
    error: query.isError && !query.isFetching ? query.error : null,
  };
}
