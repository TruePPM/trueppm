import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import type { Methodology, Project } from '@/types';

/**
 * One row of `GET /programs/{id}/projects/`.
 *
 * This route serves `ProgramProjectRowSerializer`, NOT the full project object
 * (#3439) — it is reachable by a program Viewer over projects they hold no membership
 * on, so it carries identity, dates, methodology and rollup counts and nothing about
 * how a project is configured or who leads it. `description` used to be declared here
 * and is no longer returned. Read project settings from `GET /projects/{id}/` instead;
 * this file is hand-maintained with no drift gate (#2609/#2633), so a field added here
 * that the roster does not send will typecheck and then be `undefined` at runtime.
 */
interface ApiProject {
  id: string;
  name: string;
  start_date: string;
  methodology?: Methodology;
  program?: string | null;
  // Inheritance reads (ProjectSerializer, ADR-0107/0116) — used by the bulk-edit
  // matrix (issue 1233) to display effective values and the set-vs-inherited distinction.
  effective_methodology?: Methodology;
  inherited_methodology?: Methodology;
  iteration_label?: string | null;
  effective_iteration_label?: string | null;
  /** Per-project rollup counts annotated by this endpoint (issue 560). */
  overdue_count?: number | null;
  at_risk_count?: number | null;
  /**
   * What a methodology flip would hide (#3296) — used by the bulk-edit
   * matrix's impact preview. `undefined`/missing means "unknown", never zero.
   */
  sprint_count?: number | null;
  backlog_story_count?: number | null;
  baseline_count?: number | null;
  dependency_count?: number | null;
  /** The requesting user's own pin (#2390); annotated per-caller (#2553). */
  is_pinned?: boolean;
  /**
   * The requesting user's own role ordinal on THIS project, or null when they
   * hold no membership; annotated per-caller (#3357). This roster is
   * program-scoped while `GET /projects/{id}/` is membership-scoped, so this is
   * the field that says whether a row is openable at all (#3469).
   */
  my_role?: number | null;
}

/**
 * GET /api/v1/programs/{id}/projects/ — projects belonging to this program.
 *
 * Mirrors the shape returned by useProjects so the program-projects-tab table
 * can render identical rows. `colorDot` is omitted here — the program tab does
 * not use the 8-px sidebar dot.
 */
export function useProgramProjects(programId: string | undefined): UseQueryResult<Project[]> {
  return useQuery({
    queryKey: ['programs', programId, 'projects'],
    queryFn: async () => {
      const res = await apiClient.get<ApiProject[]>(`/programs/${programId}/projects/`);
      return res.data.map<Project>((p) => ({
        id: p.id,
        name: p.name,
        healthState: 'unknown',
        colorDot: '#6B6965', // neutral until the projects list assigns a palette color
        methodology: p.methodology ?? 'HYBRID',
        programId: p.program ?? programId ?? null,
        openTaskCount: null, // not annotated on the program-projects endpoint
        iterationLabel: p.iteration_label ?? null,
        effectiveIterationLabel: p.effective_iteration_label ?? null,
        effectiveMethodology: p.effective_methodology ?? p.methodology ?? 'HYBRID',
        inheritedMethodology: p.inherited_methodology,
        overdueCount: p.overdue_count ?? null,
        atRiskCount: p.at_risk_count ?? null,
        sprintCount: p.sprint_count ?? undefined,
        backlogStoryCount: p.backlog_story_count ?? undefined,
        baselineCount: p.baseline_count ?? undefined,
        dependencyCount: p.dependency_count ?? undefined,
        // Dropping this rendered every pinned project on the Projects tab as
        // unpinned (#2553) — and because the toggle is hover-revealed until it
        // is pinned, as nothing at all at rest. `useTogglePin` patches the
        // camelCase `isPinned` flag on cached rows, so the domain object has to
        // carry it for the optimistic flip to land here too.
        isPinned: p.is_pinned ?? false,
        // Presence-tested, not `?? null`. The server always emits this key, so a
        // real `null` means "no membership" and the roster marks the row as
        // unopenable (#3469). A payload MISSING the key is an older cached response
        // or a fixture that predates the field — unknown, not denied — so it maps to
        // `undefined` and the row keeps its link rather than being marked on a guess.
        myRole: 'my_role' in p ? (p.my_role ?? null) : undefined,
      }));
    },
    enabled: !!programId,
  });
}

/** Drafts a program split covers, which the roster above leaves out. */
export interface ProgramSplitDrafts {
  /** Drafts the caller is a member of, so may be named and assigned. */
  projects: { id: string; name: string }[];
  /** Drafts not named: the caller is not a member (or, for an agent token, MCP is off). */
  hidden_count: number;
}

/** GET /api/v1/programs/{id}/split-drafts/ (Program Admin only). */
export function useProgramSplitDrafts(
  programId: string | undefined,
): UseQueryResult<ProgramSplitDrafts> {
  return useQuery({
    queryKey: ['programs', programId, 'split-drafts'],
    queryFn: async () =>
      (await apiClient.get<ProgramSplitDrafts>(`/programs/${programId}/split-drafts/`)).data,
    enabled: !!programId,
    // The review precedes an action with no undo, so never open on a cached answer.
    refetchOnMount: 'always',
  });
}
