import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import { isAxiosError } from 'axios';
import { apiClient } from '@/api/client';

/**
 * Client types for `GET /api/v1/programs/{id}/schedule/` (ADR-0120 §D3 read
 * side, consumed by the issue 1118 program schedule view per ADR-0182).
 *
 * The endpoint is serialized inline (no named OpenAPI component), so these
 * types are hand-written to mirror the verified server contract. They are the
 * render-don't-derive source (ADR-0115): the browser never recomputes the
 * cross-project CPM — it draws what the server returns.
 */

/** One project lane in the merged program schedule. */
export interface ProgramScheduleLane {
  id: string;
  name: string;
  /** Whether the requester may read this member project's tasks in full. */
  accessible: boolean;
  /**
   * Whether this member project's live-update WebSocket will accept the requester
   * (#4375) — the server's `role_can_subscribe_live`, the consumer's own gate. The
   * program page opens no socket for a lane where this is `false` (it would be
   * refused with 4003). Optional: an absent value is "unknown — subscribe", the
   * pre-#4375 behavior, safe because the server enforces and 4003 is now terminal.
   * Distinct from `accessible`: a Viewer can read a project but gets no socket.
   */
  can_subscribe_live?: boolean;
  /**
   * Working days across the lane's own rolled-up span (`[min early_start, max
   * early_finish]` of every task in the project), per that project's composed
   * calendar (#3597) — matches `_apply_cpm_results`'/`summary_working_day_durations`'
   * (#3530) working-day convention. 0 when the project has no scheduled task.
   */
  duration: number;
}

/** A task the requester can read in full. Discriminated by `is_external: false`. */
export interface ProgramScheduleFullTask {
  id: string;
  name: string;
  hex_id: string;
  project_id: string;
  is_milestone: boolean;
  is_external: false;
  wbs_path: string | null;
  early_start: string | null;
  early_finish: string | null;
  late_start: string | null;
  late_finish: string | null;
  total_float_days: number | null;
  is_critical: boolean | null;
  /**
   * Working days (#3597) — the task's own estimate, read straight off the row
   * rather than derived from `early_start`/`early_finish`, so it equals what the
   * project schedule shows for the same task (render-don't-derive, ADR-0115).
   */
  duration: number;
  /**
   * #4079: the milestone sits at the END of its early_start day (it follows
   * work). Optional so a server predating it reads as the start of the day.
   */
  milestone_at_day_end?: boolean;
}

/**
 * A task in a member project the requester cannot access, redacted to the
 * ADR-0120 D5 ExternalTaskCard shape. Discriminated by `is_external: true`.
 * Note the text key is `title` (not `name`) — that is the D5 contract.
 */
export interface ProgramScheduleExternalTask {
  id: string;
  title: string;
  hex_id: string;
  project_id: string;
  project_name: string;
  is_milestone: boolean;
  is_external: true;
  early_start: string | null;
  early_finish: string | null;
  is_critical: boolean | null;
  /** #4079: as on the full row — which edge of its shown day a milestone is on. */
  milestone_at_day_end?: boolean;
}

export type ProgramScheduleTask = ProgramScheduleFullTask | ProgramScheduleExternalTask;

/** A leaf-level dependency edge in the merged graph. */
export interface ProgramScheduleLink {
  predecessor_id: string;
  successor_id: string;
  dep_type: 'FS' | 'SS' | 'FF' | 'SF';
  lag_days: number;
  /** True when the edge connects two different member projects. */
  is_cross_project: boolean;
}

/** The full `GET /programs/{id}/schedule/` response. */
export interface ProgramSchedule {
  program_id: string;
  start_date: string | null;
  finish_date: string | null;
  projects: ProgramScheduleLane[];
  tasks: ProgramScheduleTask[];
  links: ProgramScheduleLink[];
  critical_path: string[];
  cross_project_edge_count: number;
}

/**
 * Classification of a failed program-schedule fetch, so the page can render the
 * right state without re-parsing the axios error in the component.
 *
 * - `too-large` (422, `program_schedule_too_large`): exceeds `MAX_PROGRAM_TASKS`
 *   — render the informational too-large panel (an expected limit, not a failure).
 * - `invalid-input` (422, `program_schedule_invalid_input`): a task in one member
 *   project has data the CPM engine cannot compute (e.g. an out-of-order
 *   three-point estimate). Compute-on-read means one bad task would otherwise 500
 *   the whole view (#1981); the endpoint now returns a structured 422 naming the
 *   offending project so the page can point the user at it instead of a dead
 *   retry loop. Discriminated from `too-large` by the response body `code`.
 * - `forbidden` (403): the requester is not a program member.
 * - `not-computed` (409): handled defensively only. The endpoint does NOT emit a
 *   409 — when nothing is scheduled yet it returns `200` with an empty payload,
 *   which the page renders as the empty state from `tasks.length === 0`. This
 *   mapping exists so that if a 409 is ever introduced it degrades to the empty
 *   state rather than a hard error.
 * - `throttled` (429): the per-account `program_schedule` rate limit. Each read
 *   runs a merged CPM pass on the server, so it is bounded (#2839). Transient: the
 *   page keeps the last schedule it loaded and the next live update (or a manual
 *   refresh) retries. Not auto-retried, since an immediate retry would hit the
 *   same full bucket. A 503 `schedule_busy` — every CPM slot in the API process
 *   is taken (#4657) — is handled the same way.
 * - `unknown`: network / 5xx — render a retryable inline error.
 */
export type ProgramScheduleErrorKind =
  | 'not-computed'
  | 'too-large'
  | 'invalid-input'
  | 'forbidden'
  | 'throttled'
  | 'unknown';

/**
 * True for a 429, or the 503 the server sends when every CPM slot (`schedule_busy`,
 * #4657) or Monte Carlo slot (`simulation_busy`, #2839) in the API process is taken.
 * All mean "wait `Retry-After`, then retry", so every engine-backed read treats them
 * alike.
 */
export function isThrottledResponse(status: number | undefined, data: unknown): boolean {
  if (status === 429) return true;
  const code = (data as { code?: string } | undefined)?.code;
  return status === 503 && (code === 'schedule_busy' || code === 'simulation_busy');
}

/** Machine-readable body shape of a `program_schedule_invalid_input` 422 (#1981). */
export interface ProgramScheduleInvalidInputDetail {
  code: 'program_schedule_invalid_input';
  detail: string;
  /**
   * Raw engine reason. Absent when the offending task sits in a member project the
   * requester cannot read — it embeds estimate values ADR-0120 D5 withholds. Also
   * absent (with `project`/`task`) when the failure can't be attributed to a task.
   */
  reason?: string;
  project?: { id: string; name: string };
  task?: { id: string; name: string };
}

/** Map a TanStack Query error from {@link useProgramSchedule} to its kind. */
export function classifyProgramScheduleError(error: unknown): ProgramScheduleErrorKind {
  if (isAxiosError(error)) {
    if (isThrottledResponse(error.response?.status, error.response?.data)) return 'throttled';
    switch (error.response?.status) {
      case 409:
        return 'not-computed';
      case 422:
        // Both the too-large and invalid-input states are 422; discriminate by
        // the response body `code` (#1981). An unrecognized/absent code keeps the
        // historical mapping to too-large, so older servers still degrade sanely.
        return (error.response?.data as { code?: string } | undefined)?.code ===
          'program_schedule_invalid_input'
          ? 'invalid-input'
          : 'too-large';
      case 403:
        return 'forbidden';
      default:
        return 'unknown';
    }
  }
  return 'unknown';
}

/**
 * Extract the structured invalid-input body (offending project/task) from an
 * axios error, or `null` if it is not a `program_schedule_invalid_input` 422.
 */
/** Longest wait before the automatic refetch after a 429 (also the default). */
export const THROTTLED_REFETCH_MAX_MS = 60_000;

/**
 * Milliseconds to wait before the one automatic refetch after a throttled (429 or
 * busy 503) read (#2839, #4657), or `null` when `error` is neither.
 *
 * A 429 is not retried by the query (an immediate retry hits the same full
 * bucket), and DRF's sliding window does not count refused requests, so once a
 * burst of edits ends nothing else would ever refresh a chart left showing
 * "live updates paused". Honors the server's `Retry-After` (seconds), capped at
 * {@link THROTTLED_REFETCH_MAX_MS}; an absent or unparseable header waits the cap.
 */
export function throttledRefetchDelayMs(error: unknown): number | null {
  if (!isAxiosError(error) || !isThrottledResponse(error.response?.status, error.response?.data)) {
    return null;
  }
  const headers = error.response?.headers as Record<string, unknown> | undefined;
  const raw = headers?.['retry-after'];
  const seconds = typeof raw === 'string' || typeof raw === 'number' ? Number(raw) : Number.NaN;
  if (!Number.isFinite(seconds) || seconds < 0) return THROTTLED_REFETCH_MAX_MS;
  return Math.min(Math.ceil(seconds * 1000), THROTTLED_REFETCH_MAX_MS);
}

export function getProgramScheduleInvalidInput(
  error: unknown,
): ProgramScheduleInvalidInputDetail | null {
  if (isAxiosError(error) && error.response?.status === 422) {
    const data = error.response.data as ProgramScheduleInvalidInputDetail | undefined;
    if (data?.code === 'program_schedule_invalid_input') {
      return data;
    }
  }
  return null;
}

/**
 * GET /api/v1/programs/{id}/schedule/ — the merged, program-true cross-project
 * schedule (ADR-0120 D3 read side). Compute-on-read, so live updates invalidate
 * this query whenever any member project's CPM changes (see the page's
 * per-project WebSocket subscribers).
 *
 * 409/422/403 are surfaced via {@link classifyProgramScheduleError}; the query
 * does not retry on those (they are stable states, not transient failures).
 */
export function useProgramSchedule(programId: string | undefined): UseQueryResult<ProgramSchedule> {
  return useQuery({
    queryKey: ['programs', programId, 'schedule'],
    queryFn: async () => {
      const res = await apiClient.get<ProgramSchedule>(`/programs/${programId}/schedule/`);
      return res.data;
    },
    enabled: !!programId,
    // 409 (not computed), 422 (too large), and 403 (forbidden) are terminal
    // states the page renders directly — retrying them only delays the message.
    retry: (failureCount, error) =>
      classifyProgramScheduleError(error) === 'unknown' && failureCount < 2,
  });
}
