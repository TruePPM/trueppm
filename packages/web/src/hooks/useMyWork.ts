/**
 * Hook for the My Work contributor surface (issue #499, ADR-0065 Gap 2).
 *
 * Fetches GET /api/v1/me/work/ — the user's cross-project task list with
 * cursor pagination, active sprint cards, and a due-today count for the
 * Sidebar badge.
 *
 * Status updates happen via the existing task PATCH endpoint with header
 * ``X-Source: my_work`` (see ``useMyWorkStatusUpdate`` below). Updates
 * are optimistic; rollback on failure with a toast.
 */
import { beginOptimisticWrite, refetchAfterRefusal } from '@/lib/optimisticWrites';
import {
  useMutation,
  useQueryClient,
  type InfiniteData,
  useInfiniteQuery,
  infiniteQueryOptions,
} from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import { toApiRelativePath } from '@/api/pagination';
import type { MetricDefinitions, TaskStatus } from '@/types';
import type { BlockerType } from '@/lib/blocker';
import type { ExternalSyncOutcome } from '@/features/integrations/syncOutcome';
import { TIMESHEET_ASSIGNMENTS_KEY, invalidateMyWork } from '@/hooks/myWorkQueryKeys';
import { browserOffline, queueStatusOffline, shouldQueueAfter } from '@/lib/pwa/offlineWrites';

export type DueSource = 'actual' | 'planned' | 'estimated' | 'sprint' | null;

/** Server-computed My Work section (#484, ADR-0122). */
export type MyWorkGroup = 'today' | 'this_sprint' | 'upcoming';

export interface MyWorkTask {
  id: string;
  /**
   * Raw 8-hex-digit project-scoped sequence (ADR-0016 / issue #50) — the stored
   * identity. **Do not render it**: it reads as an internal identifier
   * (`00000008`, `0000000A`) rather than "the eighth task" (#2430, #2671). Use
   * `qualified_id` (preferred) or `short_id_display`, both server-formatted.
   */
  short_id: string;
  /** Server-formatted compact task reference, e.g. `"T-8"` (#2671). Optional so
   *  a fixture built before #2671 still type-checks; a real API response always
   *  carries it. */
  short_id_display?: string;
  /** Server-formatted project-qualified task reference, e.g. `"ENG-2026-T-8"` —
   *  falls back to the compact form when the project has no code (#2671,
   *  ADR-1237). */
  qualified_id?: string;
  name: string;
  project_id: string;
  project_name: string;
  /**
   * Program identity (#964, follow-up to #963). My Work spans programs, so each
   * row carries its program's accent + name for cross-program wayfinding. All
   * three are null for an orphan project (no program) — the row then renders the
   * neutral unset ProgramIdentitySquare with no name. The square is decorative
   * (`aria-hidden`); `program_name` is the accessible signal.
   */
  program_id: string | null;
  program_name: string | null;
  program_color: string | null;
  sprint_id: string | null;
  sprint_name: string | null;
  status: TaskStatus;
  story_points: number | null;
  remaining_points: number | null;
  due: string | null;
  due_source: DueSource;
  /**
   * The task's schedule SPAN (ADR-0752, #4783): `scheduled_start` is the span start and
   * `scheduled_finish` its end. The span start is the task's stored `scheduled_start`;
   * only when that column is unset does the server substitute `early_start` (equal for a
   * not-started task), so a scheduled task never arrives with a finish and no start. For
   * an in-progress task whose `scheduled_start` is still unset (no CPM run since
   * migration 0132), `early_start` is the remaining-work start, so the span start is
   * approximate — the same `Coalesce("scheduled_start", "early_start")` the server-side
   * span readers use. Both null for a task the engine has not scheduled. Lets a client ask "is this task
   * scheduled during week W?" — `due` cannot, being one end-ish date. Optional so a
   * fixture built before #4783 still type-checks; a real response always carries both.
   */
  scheduled_start?: string | null;
  scheduled_finish?: string | null;
  is_critical: boolean;
  /**
   * Server-computed bucket (#484, ADR-0122): the section this task renders under.
   * Sorted contiguously in the response so the page groups by a simple boundary
   * walk, never re-deriving date math client-side.
   */
  group: MyWorkGroup;
  /**
   * Explicit human blocker (#476/#855). `true` ⇔ a teammate flagged this task as
   * blocked; `blocked_reason` carries why. Distinct from the board card's
   * dependency-readiness signal — on this contributor surface "blocked" means
   * the human flag. Blocked tasks sort first within their group.
   */
  is_blocked: boolean;
  blocked_reason: string;
  /**
   * ADR-0124 (#1135) structured blocker — the team-shareable triage signal.
   * `blocker_type` classifies the impediment (empty string when only free text
   * was recorded); `blocked_age_seconds` is the server-computed age the row's
   * "Xd Yh blocked" badge renders (null when the task is not flagged).
   */
  blocker_type: BlockerType | '';
  blocked_age_seconds: number | null;
  server_version: number;
  url: string;
  /**
   * Sprint scope-injection pending flag (ADR-0102 §6). When `true`, the task
   * was injected into its active sprint and is awaiting team acceptance — the
   * row renders a muted "Pending acceptance" chip and NO accept/reject controls
   * (the decision is team-owned and never surfaces in the contributor me tree).
   * Snake_case wire key (`MeWorkTaskSerializer.sprint_pending`). */
  sprint_pending?: boolean;
  /**
   * Server-computed phase verdict (ADR-0293, #1753) — a phase can never be
   * assigned (`assignee_on_phase`), so in practice this endpoint should never
   * return one; kept as a defense-in-depth exclusion predicate (issue #1754)
   * for a payload from a server that hasn't shipped that guard yet. Absent on
   * a server that hasn't shipped #1753 — treated as "not a phase".
   */
  is_phase: boolean;
}

export interface MyWorkActiveSprint {
  id: string;
  name: string;
  project_id: string;
  project_name: string;
  finish_date: string;
  days_remaining: number;
  task_count: number;
}

export interface MyWorkRetroActionItem {
  suggestion_state: 'suggested' | 'owned';
  suggestion_id: string | null;
  task_id: string;
  task_status: TaskStatus;
  task_short_id: string | null;
  /** Citable `PLAT-T-10` form (#3888). */
  task_qualified_id?: string;
  text: string;
  from_retro_id: string;
  from_sprint_id: string;
  from_sprint_short_id: string | null;
  /** Citable `PLAT-SP-4` form (#3888). */
  from_sprint_qualified_id?: string;
  suggested_by_id: number | null;
  suggested_by_username: string | null;
  reason: string;
  age_days: number;
  story_points: number | null;
}

/** One real burndown datapoint for the lead active sprint (#1236). */
export interface MyWorkBurndownPoint {
  date: string;
  remaining_points: number;
}

/**
 * Cross-program focus-card signals (#1236, ADR-0221). Each field is present only
 * when a real server-side computation backs it (rule 120: never fabricated). An
 * absent field means "no data source" — the corresponding card enrichment is
 * honestly omitted rather than approximated. `utilization` (#1912) is the
 * caller's own load-vs-capacity for the lead sprint, scoped to their own
 * resource allocations (single-user, not cross-program leveling).
 */
export interface MyWorkSignals {
  /** Worst-first SPI-proxy schedule-health band across the user's member projects. */
  schedule_health?: {
    band: 'on_track' | 'at_risk' | 'critical';
    /** Projects contributing a real (non-unknown) band. */
    project_count: number;
  };
  /**
   * Latest Monte-Carlo P80 ship-date across the user's forecasted projects. An echo
   * of each project's `monte-carlo/latest/` result (ADR-1314, #4778), so it matches
   * the project's own forecast stamp.
   */
  forecast?: {
    p80_finish: string;
    project_id: string;
    project_name: string;
    /** The driving project's forecast `last_run_at` — freshness of the forecast. */
    as_of: string;
    /** The server's definition of `p80_finish`; render verbatim (ADR-1314). */
    definitions?: MetricDefinitions;
  };
  /** Real per-day burn series for the user's soonest-ending active sprint. */
  sprint_burndown?: {
    sprint_id: string;
    sprint_name: string;
    committed_points: number;
    series: MyWorkBurndownPoint[];
    burn_status: 'ahead' | 'on_track' | 'behind' | 'no_data';
    /** Why `burn_status` is `no_data` (rule 119); null when a pace was computed. */
    burn_status_reason?: 'no_commitment' | 'no_snapshots' | null;
    /** Signed points vs the ideal line; positive = ahead. Null when no baseline. */
    trend_points: number | null;
    projected_finish_date: string | null;
    /** When the server computed the pace (an echo of `/sprints/{id}/burndown/`). */
    as_of?: string;
    /** The server's definitions for the series and pace (ADR-1314). */
    definitions?: MetricDefinitions;
  };
  /**
   * The caller's OWN load vs their OWN capacity for the soonest-ending active
   * sprint (#1912). Load/target come from the sprint capacity source of truth
   * (resource allocations), scoped to the resource `Resource.user` links to this
   * user — a single-user, single-program signal, never cross-program leveling.
   * Absent when the user has no linked resource, is unallocated on the lead
   * sprint, or has neither hours nor capacity in it. Hours assigned against no
   * capacity arrive with `available_hours` 0, `ratio` 0 and `over_capacity`.
   */
  utilization?: {
    sprint_id: string;
    sprint_name: string;
    /** Committed (allocated) work hours in the window — the "load". */
    committed_hours: number;
    /** Available capacity hours in the window — the "target". */
    available_hours: number;
    /** committed / available. 1.0 = exactly at capacity; > 1.0 = over. */
    ratio: number;
    is_over: boolean;
    label: 'on_track' | 'at_risk' | 'over_capacity';
    /** When the server computed it (ADR-1314, #4777). */
    as_of?: string;
    /** Names this as a sprint-scoped figure, not load across projects. */
    definitions?: { ratio: string };
  };
}

/** Coarse status bucket shared by external sources (mirrors the API DISPLAY_BUCKETS). */
export type ExternalStatusCategory = 'todo' | 'in_progress' | 'done';

/**
 * One read-only external work item (a connected Jira issue, etc.) surfaced in
 * My Work alongside native tasks (#1422, ADR-0097 §4). It is a personal cache
 * row, never a Task — it carries no schedule/board fields and no write actions.
 */
export interface MyWorkExternalItem {
  id: string;
  /** Cross-source discriminator: 'jira', 'github', … */
  source_type: string;
  /** Provider-side human key, e.g. 'RIV-482'. */
  key: string;
  title: string;
  /** Raw provider status for display, e.g. 'In Review'. */
  external_status: string;
  status_category: ExternalStatusCategory;
  /** ISO date (YYYY-MM-DD) or null when the item has no due date. */
  due_date: string | null;
  /** Deep link into the provider. Opens in a new tab. */
  url: string;
  synced_at: string | null;
}

/** Connection freshness/status for one external source (#1422). */
export interface MyWorkExternalSource {
  source_type: string;
  /** Human label, e.g. 'Jira'. */
  label: string;
  /** Bare host, e.g. 'truescope.atlassian.net'. */
  site_url: string;
  status: 'connected' | 'auth_failed' | 'invalid_filter' | 'not_connected';
  last_synced_at: string | null;
  /**
   * Last pull's outcome (#2925) — counts plus whether a cap truncated the feed.
   * Optional because a payload from before the field, or a row that has never
   * completed a pull, carries no outcome.
   */
  last_sync?: ExternalSyncOutcome | null;
}

export interface MyWorkPage {
  results: MyWorkTask[];
  next: string | null;
  previous: string | null;
  active_sprints: MyWorkActiveSprint[];
  due_today_count: number;
  /** Retro action items relevant to the requesting user (ADR-0071 §4c). */
  retro_action_items: MyWorkRetroActionItem[];
  /**
   * Cross-program focus-card aggregates (#1236). Present on the first page only;
   * `undefined` on subsequent pages and when the payload predates this field.
   */
  signals?: MyWorkSignals;
  /**
   * Read-only external work items (Jira etc.) and per-source freshness (#1422).
   * First page only, like `signals`; `undefined` on later pages. Both are always
   * present (possibly empty) on page 1, so an empty `external_sources` means "no
   * source connected" while a source with an empty item list means "connected,
   * nothing assigned".
   */
  external_items?: MyWorkExternalItem[];
  external_sources?: MyWorkExternalSource[];
}

/**
 * The read behind {@link useMyWork}.
 * Shared by the page's hook and the intent prefetch so the key and params cannot
 * drift apart: a prefetch under another key adds a request and saves nothing.
 */
export function myWorkQueryOptions() {
  return infiniteQueryOptions({
    queryKey: ['me', 'work'],
    initialPageParam: null as string | null,
    queryFn: async ({ pageParam }): Promise<MyWorkPage> => {
      const url = pageParam ?? '/me/work/';
      const res = await apiClient.get<MyWorkPage>(url);
      return res.data;
    },
    // DRF returns `next` as a fully-qualified URL. Axios does NOT prepend its
    // baseURL to an absolute URL, so passing it through sends the request to
    // whichever host the server put in the link rather than to the page origin
    // — which breaks behind the dev proxy's `changeOrigin`. Normalize it to a
    // baseURL-relative path, the same transform `fetchAllPages` uses (#3467).
    getNextPageParam: (lastPage) => (lastPage.next ? toApiRelativePath(lastPage.next) : undefined),
    refetchOnWindowFocus: true,
    staleTime: 30_000,
  });
}

/**
 * Paginated fetch of the user's tasks across all projects.
 *
 * Returns a flat task list plus minimal active-sprint cards (for group
 * headers) and a `due_today_count` used by the Sidebar badge. Subsequent
 * pages are fetched via TanStack Query's `useInfiniteQuery` cursor model.
 *
 * `refetchOnWindowFocus` is on so a user returning from another tab — where
 * they may have changed task state — sees fresh data without a manual reload.
 */
export function useMyWork({ enabled = true }: { enabled?: boolean } = {}) {
  return useInfiniteQuery({ ...myWorkQueryOptions(), enabled });
}

interface StatusUpdateArgs {
  taskId: string;
  next: TaskStatus;
  /** Previous status — used to roll back optimistically on error. */
  previous: TaskStatus;
  /** Task name, shown on the entry if the change has to wait in the offline outbox. */
  taskName?: string;
  /** The task's `server_version` when changed; sent as `X-Base-Version` on an offline replay. */
  baseVersion?: number;
}

/**
 * Optimistic cache edit: set task `taskId`'s status to `next` across every cached
 * My Work page, leaving all other rows untouched. Extracted from the mutation
 * `onMutate` so the `setQueryData` updater stays flat (avoids >4-deep nesting).
 */
function applyStatusToPages(
  data: InfiniteData<MyWorkPage> | undefined,
  taskId: string,
  next: TaskStatus,
): InfiniteData<MyWorkPage> | undefined {
  if (!data) return data;
  return {
    ...data,
    pages: data.pages.map((page) => ({
      ...page,
      results: page.results.map((t) => (t.id === taskId ? { ...t, status: next } : t)),
    })),
  };
}

/**
 * Status update from the /me/work surface.
 *
 * Fires `PATCH /api/v1/tasks/{id}/` with `X-Source: my_work` so the backend
 * webhook payload carries the originating surface. Optimistically updates
 * the cached `useMyWork` pages and rolls back on error.
 */
export function useMyWorkStatusUpdate() {
  const queryClient = useQueryClient();

  return useMutation({
    // 'always': offline, the change goes to the persistent outbox (ADR-1523 §6)
    // rather than TanStack's in-memory paused queue, so it survives a reload.
    networkMode: 'always',
    mutationFn: async ({ taskId, next, taskName, baseVersion }: StatusUpdateArgs) => {
      const queue = async () => {
        await queueStatusOffline(queryClient, {
          taskId,
          taskName: taskName ?? '',
          status: next,
          baseVersion: baseVersion ?? null,
        });
        return { queued: true as const };
      };
      if (browserOffline()) return queue();
      try {
        const res = await apiClient.patch<unknown>(
          `/tasks/${taskId}/`,
          { status: next },
          { headers: { 'X-Source': 'my_work' } },
        );
        return res.data;
      } catch (error) {
        if (shouldQueueAfter(error)) return queue();
        throw error;
      }
    },
    onMutate: async ({ taskId, next }) => {
      await queryClient.cancelQueries({ queryKey: ['me', 'work'] });
      const write = beginOptimisticWrite<{ status: TaskStatus }>(
        queryClient,
        {
          queryKey: ['me', 'work'],
          rowId: taskId,
          read: () =>
            queryClient
              .getQueryData<InfiniteData<MyWorkPage>>(['me', 'work'])
              ?.pages.flatMap((page) => page.results)
              .find((t) => t.id === taskId),
          write: ({ status }) =>
            queryClient.setQueryData<InfiniteData<MyWorkPage>>(['me', 'work'], (old) =>
              status === undefined ? old : applyStatusToPages(old, taskId, status),
            ),
        },
        { status: next },
      );
      return { write };
    },
    onSuccess: (_data, _vars, ctx) => {
      ctx?.write.commit();
      // Refresh once the server confirms — keeps due_today_count and
      // active_sprints in sync (the patch may have closed a sprint task etc.).
      invalidateMyWork(queryClient);
    },
    // A toast layer surfaces the failure to the user.
    onError: (_err, _vars, ctx) => {
      // Asked before the rollback, so that the two share one refetch; the rollback alone
      // asks for none when the entry was not loaded.
      refetchAfterRefusal(queryClient, ['me', 'work']);
      ctx?.write.rollback();
      // The timesheet's copy of the feed is its own entry.
      void queryClient.invalidateQueries({ queryKey: TIMESHEET_ASSIGNMENTS_KEY });
    },
  });
}
