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
 * access gained or lost, directly or through a group.
 *
 * Call it from those only, including where the server creates or removes the row as a
 * side effect of another action. The facts are existence checks, so
 * an edit (a rename, a drag, a keystroke in a cell) can never change one, and the
 * checklist must not refetch on every edit. A no-op for a caller that never mounted
 * the query (a non-admin): there is nothing cached to invalidate.
 */
export function invalidateGettingStarted(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({ queryKey: GETTING_STARTED_QUERY_KEY });
}
