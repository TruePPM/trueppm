import { useMutation, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import { useEffect } from 'react';
import { apiClient } from '@/api/client';
import { invalidateGettingStarted } from '@/lib/gettingStartedCache';
import type {
  PaginatedResponse,
  ProgramMethodology,
  ProjectTemplatePreview,
  ProjectTemplatePreviewRequest,
} from '@/api/types';

/**
 * A template as the gallery sees it (ADR-0789, #2729).
 *
 * Note what is NOT here: `structure`. The server does not publish the document on
 * the gallery endpoint — a gallery reader is a wider audience than the source
 * project's members, so a whole project's shape (task names included) must not
 * ride the list. `taskCount` is the server's own count off the frozen document,
 * which is why it can never disagree with what apply will write. `methodology`
 * (ADR-0791, #2728) is likewise read off the frozen document server-side — a
 * three-value enum, never the document itself — so the Start sheet can derive its
 * "this project will carry these views" line for a chosen template without a
 * second request.
 */
export interface ProjectTemplate {
  id: string;
  name: string;
  description: string;
  /** Stored provenance tier. Prefer `provenance` for display. */
  source_kind: 'workspace' | 'community' | 'personal';
  /**
   * The chip label the server resolved for *this* reader — "Workspace",
   * "Community", or "Yours". Server-side because only it knows whether a personal
   * template belongs to the person asking; a client deriving it would show "Yours"
   * on somebody else's skeleton.
   */
  provenance: string;
  /** The pool a source filter files this under; server-side, because `source_kind` cannot tell. */
  origin?: 'trueppm' | 'workspace' | 'program';
  /** What this template carries — `structure`, `dependencies`, `durations`, … */
  carries: string[];
  /**
   * The source project's methodology at publish time (ADR-0791). Never null —
   * the server falls back to `HYBRID` for a structure written before this field
   * existed, the same lossless default the rest of the methodology chain uses.
   */
  methodology: ProgramMethodology;
  task_count: number;
  version: number;
  program: string | null;
  published_at: string;
  /**
   * Counts off the frozen structure document (#2909) — server-side because the
   * publish inventory and the gallery's carries summary are both screens whose
   * credibility rests on a number, and a client-side walk of a filtered tree
   * would produce a different one. Absent on a row read before #2909.
   */
  counts?: TemplateCounts;
  /**
   * Projects created from this template, excluding undone applications. The
   * PMO's only evidence that a shape is actually the house standard rather than
   * somebody's experiment.
   */
  usage_count?: number;
  published_by_name?: string;
  source_project?: string | null;
  /** '' once the source project is deleted — the provenance line drops, the template works. */
  source_project_name?: string;
  supersedes?: string | null;
  /** A later version replaced this, so the gallery no longer lists it. It stays
   *  readable by id: projects already created from it are why it must remain legible. */
  is_superseded?: boolean;
  /** Set once withdrawn (ADR-1720): out of the gallery, and closed to new applications. */
  retired_at?: string | null;
  /** May THIS reader retire it now? The server's own rule for the action. */
  can_retire?: boolean;
}

/**
 * One row a template will write, as the detail read reports it (#3084).
 *
 * Read off the same frozen document `apply` materializes, server-side — there is
 * no client-side list of phase or gate names to drift from it. Only the name, a
 * kind and a WBS depth: durations, notes and edges stay on the server.
 */
export interface TemplateOutlineItem {
  name: string;
  /** `phase` has children; `gate` is a gated milestone; `milestone` any other. */
  kind: 'phase' | 'gate' | 'milestone' | 'task';
  /** WBS depth, 0 for a top-level row. */
  depth: number;
  /** Position in the template; for a top-level row, what `exclude_phases` takes. */
  wbs_path: string;
}

/** One top-level row left out of an apply. */
export interface ExcludedPhase {
  wbs_path: string;
  name: string;
}

/** `GET /project-templates/{id}/` — the gallery row plus its outline. */
export interface ProjectTemplateDetail extends ProjectTemplate {
  outline: TemplateOutlineItem[];
}

/** What publishing this shape would carry. */
export interface TemplateCounts {
  task_count: number;
  phase_count: number;
  gate_count: number;
  milestone_count: number;
  dependency_count: number;
  /** Tasks with an optimistic / most likely / pessimistic range; at 0 a preview has no P80. */
  three_point_count?: number;
  methodology: ProgramMethodology | null;
  carries: string[];
}

/** The publish dry run, plus whether the proposed name is already taken. */
export interface PublishPreview extends TemplateCounts {
  name_taken: boolean;
  /** Null when the name belongs to a template this user may not publish a new version of. */
  next_version: number | null;
  existing_template: string | null;
}

export interface TemplateApplication {
  id: string;
  template: string | null;
  template_name: string;
  template_version: number;
  /** The template was retired after this apply, so applying it again is refused. */
  template_retired?: boolean;
  project: string;
  status: 'pending' | 'running' | 'success' | 'failed' | 'undone';
  /** May THIS caller undo it now (#4294)? `true` exactly when `undo_blocked_reason` is `''`. */
  is_undoable: boolean;
  undo_blocked_reason: '' | 'already_undone' | 'not_completed' | 'project_archived' | 'forbidden';
  /** Top-level rows the adopter left out (#3087). Empty for a whole-template apply. */
  excluded_phases: ExcludedPhase[];
  /**
   * `tasks_created`/`milestones_created`/`dependencies_created` are read off what
   * `materialize_structure` already built in memory at apply time (ADR-0799 §2) —
   * the seed banner (#2731) reads these rather than re-deriving them client-side
   * from the full task list, which would be a second, driftable definition of the
   * same counts. Absent on an application applied before #2731 shipped.
   */
  result_summary: {
    tasks_created?: number;
    milestones_created?: number;
    dependencies_created?: number;
    /** Only when phases were left out: rows and links that were not written with them. */
    tasks_excluded?: number;
    dependencies_excluded?: number;
    undo?: { deleted: number; kept: number };
    /** Edges or rows the apply skipped (e.g. a Start-to-Start link out of a summary). */
    warnings?: string[];
  };
  error_detail: string;
  created_at: string;
  completed_at: string | null;
  undone_at: string | null;
}

/**
 * GET /api/v1/project-templates/ — the gallery.
 *
 * Scoped to a program when one is given: the server returns that program's own
 * templates *plus* the workspace-wide ones, because a program gallery that hid
 * the shared skeletons reads as empty and pushes people to republish duplicates.
 */
export function useProjectTemplates(programId?: string | null): UseQueryResult<ProjectTemplate[]> {
  return useQuery({
    queryKey: ['project-templates', programId ?? null],
    queryFn: async () => {
      const res = await apiClient.get<PaginatedResponse<ProjectTemplate> | ProjectTemplate[]>(
        '/project-templates/',
        { params: programId ? { program: programId } : undefined },
      );
      const data = res.data;
      return Array.isArray(data) ? data : data.results;
    },
  });
}

/**
 * GET /api/v1/project-templates/{id}/ — the row names a template will write (#3084).
 *
 * Fetched on demand, when a reader expands a card, rather than riding every gallery
 * row: a template carries up to 2,000 rows and the card shows them collapsed by
 * default, so the list endpoint stays the size of its counts. Keyed per template so
 * collapsing and re-expanding a card is served from cache.
 */
export function useProjectTemplateOutline(
  templateId: string,
  enabled: boolean,
): UseQueryResult<TemplateOutlineItem[]> {
  return useQuery({
    queryKey: ['project-template', templateId, 'outline'],
    enabled,
    // The document is frozen at publish: a template's outline never changes.
    staleTime: Infinity,
    queryFn: async () => {
      const res = await apiClient.get<ProjectTemplateDetail>(`/project-templates/${templateId}/`);
      return res.data.outline ?? [];
    },
  });
}

/**
 * POST /api/v1/project-templates/{id}/preview/ — the schedule a template would give,
 * without creating anything.
 *
 * A query although it is a POST: it writes nothing, so it is cacheable and safe to
 * cancel. It is a server-side CPM and Monte Carlo run behind a per-account throttle,
 * so it never retries or refetches by itself, and callers debounce what they pass.
 * While a new start or calendar is computing, the previous answer for the SAME
 * template stays as placeholder data; another template's dates never do.
 */
export function useTemplatePreview(
  templateId: string | null,
  request: ProjectTemplatePreviewRequest | null,
): UseQueryResult<ProjectTemplatePreview> {
  const start = request?.start ?? null;
  const calendar = request?.calendar ?? null;
  return useQuery<ProjectTemplatePreview>({
    queryKey: ['project-template-preview', templateId, start, calendar],
    enabled: templateId !== null && start !== null,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    staleTime: 5 * 60 * 1000,
    placeholderData: (previous, previousQuery) =>
      previousQuery?.queryKey[1] === templateId ? previous : undefined,
    queryFn: async ({ signal }) => {
      const res = await apiClient.post<ProjectTemplatePreview>(
        `/project-templates/${templateId}/preview/`,
        // Omitted, not null, when inheriting: a workspace that locks calendars refuses
        // a request that names one.
        calendar ? { start, calendar } : { start },
        // A preview saves nothing, and `SchedulePreview` explains a demo refusal inline.
        { signal, demoRefusalHandled: true },
      );
      return res.data;
    },
  });
}

/**
 * POST /api/v1/project-templates/{id}/apply/ — queue a seeding job.
 *
 * Resolves with the **application id**, not a Celery task id. Dispatch is
 * best-effort behind an outbox, so there may be no task id yet — or ever, for the
 * delivery the drain re-dispatches. The application id exists the moment the
 * request commits and is the durable handle to poll.
 */
export function useApplyTemplate() {
  return useMutation({
    mutationFn: async (vars: {
      templateId: string;
      projectId: string;
      /** `wbs_path` of each top-level row to leave out (#3087). */
      excludePhases?: readonly string[];
    }) => {
      const res = await apiClient.post<{ queued: boolean; application: string }>(
        `/project-templates/${vars.templateId}/apply/`,
        {
          project: vars.projectId,
          ...(vars.excludePhases?.length ? { exclude_phases: vars.excludePhases } : {}),
        },
      );
      return res.data;
    },
  });
}

/**
 * POST /api/v1/template-applications/{id}/undo/ — reverse an application.
 *
 * A single step from the user's side. The server keeps any row a person has since
 * edited and reports how many in `undo.kept`, so the UI can say so rather than
 * claiming a clean reversal it did not perform.
 */
export function useUndoTemplateApplication() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (applicationId: string) => {
      const res = await apiClient.post<
        TemplateApplication & { undo: { deleted: number; kept: number } }
      >(`/template-applications/${applicationId}/undo/`, {});
      return res.data;
    },

    onSuccess: () => {
      invalidateGettingStarted(queryClient);
    },
  });
}

/**
 * GET /api/v1/template-applications/{id}/ — poll a running application.
 *
 * `enabled` is the caller's gate; polling stops once the status is terminal so a
 * finished apply does not keep a timer alive for the life of the page.
 */
export function useTemplateApplication(
  applicationId: string | null,
): UseQueryResult<TemplateApplication> {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ['template-application', applicationId],
    enabled: Boolean(applicationId),
    refetchInterval: (query) => {
      const status = query.state.data?.status;
      return status === 'pending' || status === 'running' ? 2000 : false;
    },
    queryFn: async () => {
      const res = await apiClient.get<TemplateApplication>(
        `/template-applications/${applicationId}/`,
      );
      return res.data;
    },
  });
  // The worker writes the template's tasks after the apply POST returned, so the
  // checklist's "add work" fact only changes once the job reports it finished.
  const status = query.data?.status;
  useEffect(() => {
    if (status === 'success') invalidateGettingStarted(queryClient);
  }, [status, queryClient]);
  return query;
}

/**
 * POST /api/v1/tasks/delete-untouched-seeded/ — "Delete untouched rows (N)" (#2731,
 * ADR-0799 §3).
 *
 * Carries only the project id. The server recomputes the untouched-seeded set from
 * provenance (`seeded_at`/`edited_at`, #2730) rather than accepting an id list —
 * ADR-0773 §4 forbids the client-supplied-list shape outright, since the
 * affordance's safety is entirely "the server asserts these were never touched."
 */
export function useDeleteUntouchedSeededTasks() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (projectId: string) => {
      const res = await apiClient.post<{ deleted: number }>('/tasks/delete-untouched-seeded/', {
        project: projectId,
      });
      return res.data;
    },

    onSuccess: () => {
      invalidateGettingStarted(queryClient);
    },
  });
}

/**
 * `GET /project-templates/publish-preview/` — the six counts, before the form.
 *
 * Runs the same extraction `publish` runs, so the numbers on the confirm screen
 * are the numbers that will be written. Passing `name` also reports whether it
 * is taken, so the form can offer "publish as v3 instead" up front rather than
 * after a 409.
 */
export function usePublishPreview(
  projectId: string | null,
  name?: string,
): UseQueryResult<PublishPreview> {
  return useQuery({
    queryKey: ['template-publish-preview', projectId, name ?? ''],
    enabled: Boolean(projectId),
    queryFn: async () => {
      const res = await apiClient.get<PublishPreview>('/project-templates/publish-preview/', {
        params: { project: projectId, ...(name ? { name } : {}) },
      });
      return res.data;
    },
  });
}

/** A 409 from publish: the name exists. `next_version` is the offer to replace it. */
export interface TemplateNameTaken {
  code: 'name_taken';
  detail: string;
  /** Absent, with `version`, when that template is in a program the caller cannot see. */
  template?: string;
  version?: number;
  /** Absent when the caller may not publish a new version of that template. */
  next_version?: number;
}

/**
 * `POST /project-templates/publish/` — freeze a project's shape.
 *
 * A taken name comes back as a **409**, not a silent overwrite: republishing
 * writes a new row and leaves the old one readable, because the projects
 * already created from v1 are the only audit trail a PMO has for why they look
 * the way they do. Pass `newVersion` to take that branch deliberately.
 */
export function usePublishTemplate() {
  return useMutation({
    mutationFn: async (vars: {
      projectId: string;
      name: string;
      description?: string;
      sourceKind?: ProjectTemplate['source_kind'];
      newVersion?: boolean;
    }) => {
      const res = await apiClient.post<ProjectTemplate>('/project-templates/publish/', {
        project: vars.projectId,
        name: vars.name,
        description: vars.description ?? '',
        ...(vars.sourceKind ? { source_kind: vars.sourceKind } : {}),
        ...(vars.newVersion ? { new_version: true } : {}),
      });
      return res.data;
    },
  });
}

/**
 * How this project has diverged from the template it was created from (#2971).
 *
 * Every field is server-computed. Nothing here is derived client-side, and that is
 * the point rather than a convention: the whole feature is a report about a team's
 * own decisions, and a browser that re-counted the rows would be a second definition
 * of "untouched" competing with the one the server deletes rows by (ADR-0786 §3).
 */
export interface TemplateDivergence {
  project: string;
  /** False when this project was not created from a template — an answer, not an error. */
  adopted: boolean;
  application: string | null;
  /** Adoptions that seeded rows here, excluding undone ones. Usually 1. */
  application_count: number;
  /** Null once the template row itself is deleted; `template_name` survives it. */
  template: string | null;
  template_name: string;
  template_version: number;
  /** False means the template is gone, not that the adoption is in doubt. */
  template_available: boolean;
  applied_at: string | null;
  /** '' once the adopter's account is deleted — never a fabricated placeholder. */
  applied_by_name: string;
  /** Left out when the template was applied (#3087). Never part of the counts below. */
  excluded_phases: ExcludedPhase[];
  seeded_row_count: number;
  /** Seeded, still here, nobody has touched it. */
  unchanged: number;
  /** Seeded and since edited. The number this whole feature exists to keep neutral. */
  adapted: number;
  /**
   * A template row that has since been soft-deleted. A row hard-deleted by the
   * tombstone reap is not counted — nothing can count it.
   */
  removed: number;
  /** Live rows no adoption wrote — including any that predate the template. */
  added: number;
}

/**
 * `GET /projects/{id}/template-divergence/` — the digest, for anyone on the project.
 *
 * There is no audience parameter and no second endpoint. A PMO reading one project's
 * divergence and that project's team reading their own fire the identical request and
 * receive the identical body, which is how the symmetry requirement in epic #2743 is
 * kept true by construction rather than by two surfaces agreeing to stay in step.
 */
export function useTemplateDivergence(
  projectId: string | null,
): UseQueryResult<TemplateDivergence> {
  return useQuery({
    queryKey: ['template-divergence', projectId],
    enabled: Boolean(projectId),
    queryFn: async () => {
      const res = await apiClient.get<TemplateDivergence>(
        `/projects/${projectId}/template-divergence/`,
      );
      return res.data;
    },
  });
}

/**
 * `POST /project-templates/{id}/retire/` — withdraw a template from the gallery.
 *
 * Every earlier version goes with it, so no older one takes its place. Nothing is
 * deleted: a project created from it keeps its record, its divergence summary and undo.
 */
export function useRetireTemplate() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (templateId: string) => {
      const res = await apiClient.post<ProjectTemplate>(
        `/project-templates/${templateId}/retire/`,
      );
      return res.data;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['project-templates'] });
      void queryClient.invalidateQueries({ queryKey: ['project-templates-from'] });
    },
  });
}

/** Templates published from one project — the Settings page's version list. */
export function useTemplatesFromProject(
  projectId: string | null,
): UseQueryResult<ProjectTemplate[]> {
  return useQuery({
    queryKey: ['project-templates-from', projectId],
    enabled: Boolean(projectId),
    queryFn: async () => {
      // Filtered by the server (#3316). The old client-side filter ran over page 1
      // of the whole workspace gallery, so once that passed one page a project's own
      // published versions silently dropped off its own Settings page.
      // `all_versions`: this is the publishing history, so it shows the superseded and
      // retired rows the gallery leaves out.
      const res = await apiClient.get<PaginatedResponse<ProjectTemplate> | ProjectTemplate[]>(
        '/project-templates/',
        { params: { source_project: projectId, all_versions: true } },
      );
      const data = res.data;
      return Array.isArray(data) ? data : data.results;
    },
  });
}
