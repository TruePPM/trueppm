import { useMemo } from 'react';
import { useProjectResourcePool } from './useProjectResourcePool';

export interface UseCurrentUserResourceIdResult {
  /** The Resource.id linked to the current user via Resource.user. Null when the user has no resource on this project. */
  resourceId: string | null;
  /** Every Resource.id flagged `is_me` (a user can sit on two roster rows). */
  resourceIds: ReadonlySet<string>;
  isLoading: boolean;
  /** The roster read failed with nothing cached, so the empty ids mean "unknown", not "none". */
  isError: boolean;
}

/**
 * Resolves the current user's Resource id within a project.
 *
 * The server-side `is_me` flag on ResourceSerializer (true when
 * `Resource.user == request.user`) is the source of truth. If multiple resources are flagged
 * (rare — e.g. a user split across two roster rows during cleanup), the
 * first one is returned as `resourceId`; `resourceIds` carries all of them
 * for callers that filter client-side, matching the API's M2M-through filter.
 */
export function useCurrentUserResourceId(
  projectId: string | undefined,
): UseCurrentUserResourceIdResult {
  const { data, isLoading, isError } = useProjectResourcePool(projectId ?? '');
  const resourceId = useMemo(() => {
    if (!data) return null;
    const mine = data.find((pr) => pr.resource.isMe === true);
    return mine ? mine.resourceId : null;
  }, [data]);
  const resourceIds = useMemo(
    () =>
      new Set((data ?? []).filter((pr) => pr.resource.isMe === true).map((pr) => pr.resourceId)),
    [data],
  );
  // A failed background refetch keeps the cached roster, which is still usable.
  return { resourceId, resourceIds, isLoading, isError: isError && data === undefined };
}
