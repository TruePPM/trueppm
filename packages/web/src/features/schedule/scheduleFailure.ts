/**
 * The chip's `scheduleFailure` from the project detail (ADR-1533, #4831).
 *
 * The server's `schedule_failed_at` decides, unless this session saw a
 * recalculation of THIS project succeed after the cached detail was fetched (both
 * client-clock ms): that success is newer than the cache, so the marker it
 * carries is already cleared on the server and the refetch is in flight. A
 * success on another project never counts — its detail may still be fresh in the
 * cache when the user returns, and it would hide a real failure.
 */
export function deriveScheduleFailure(
  project:
    | { schedule_failed_at?: string | null; schedule_failure_reason?: string | null }
    | undefined,
  projectId: string | undefined,
  succeeded: { projectId: string; at: number } | null,
  projectFetchedAt: number,
): { reason: string | null } | null {
  if (!project?.schedule_failed_at) return null;
  if (succeeded != null && succeeded.projectId === projectId && succeeded.at > projectFetchedAt) {
    return null;
  }
  return { reason: project.schedule_failure_reason ?? null };
}
