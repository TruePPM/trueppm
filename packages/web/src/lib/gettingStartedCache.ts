import type { QueryClient } from '@tanstack/react-query';

/**
 * Cache key of `GET /auth/me/getting-started/` (#1413). Lives in a leaf module so
 * the mutation hooks that change a checklist fact can invalidate it without
 * importing the shell feature (and its store, toast and menu code) into every hook.
 */
export const GETTING_STARTED_QUERY_KEY = ['getting-started'] as const;

/**
 * Refetch the checklist's facts after a mutation that can change one: a project
 * created, archived, restored or deleted; a task or dependency created or removed;
 * a workspace invite sent or revoked; a teammate removed or deactivated; project
 * access gained or lost, directly or through a group; or a commitment gained or lost
 * ("Set a commitment"), for which call {@link invalidateCommitmentHealth} instead.
 *
 * Call it from those only, including where the server creates or removes the row as a
 * side effect of another action. The facts are existence checks, so an ordinary edit
 * (a rename, a drag, a keystroke in a cell) can't change one, and the checklist must
 * not refetch on every edit. The edits that can are the ones that give a project a
 * commitment or take it away: its own date, its program, and its program's target
 * date. A no-op for a caller that never mounted the query (a non-admin): there is
 * nothing cached to invalidate.
 */
export function invalidateGettingStarted(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({ queryKey: GETTING_STARTED_QUERY_KEY });
}

/**
 * Refetch the health figures that depend on WHICH projects are live and past draft: the
 * project and program badges (`projectsHealthSummary` covers both) and the program
 * overview's rollup. A program's band is its worst project's, so call this after any
 * write that adds a project to that set or takes one out: create, import, delete,
 * restore, or a new program. Call it after archive and unarchive too: they change
 * no band, only which projects have a badge row.
 */
export function invalidateProgramHealth(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({ queryKey: ['projectsHealthSummary'] });
  void queryClient.invalidateQueries({ queryKey: ['program-rollup'] });
}

/**
 * Refetch everything that reads a project's commitment, after a write that can move it
 * (ADR-1464): committing a plan, activating or deleting a baseline, taking a new one, a
 * commitment date, a program's target date, or a project changing program.
 *
 * Health is measured against the commitment, so the shell badge, My Work's summary, the
 * program rollup (each row's band and commitment), the forecast's own "against the
 * commitment" figures and the checklist's "Set a commitment" item all go stale together.
 * Leave `projectId` out when the write reaches every project of a program: which cached
 * projects belong to it is not knowable here. The rollup is refetched for every program
 * for the same reason.
 */
export function invalidateCommitmentHealth(
  queryClient: QueryClient,
  projectId?: string | null,
): void {
  void queryClient.invalidateQueries({
    queryKey: projectId ? ['shellStats', projectId] : ['shellStats'],
  });
  invalidateProgramHealth(queryClient);
  void queryClient.invalidateQueries({
    queryKey: projectId ? ['monte-carlo-latest', projectId] : ['monte-carlo-latest'],
  });
  invalidateGettingStarted(queryClient);
}
