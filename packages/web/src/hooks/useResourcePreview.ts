import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import type {
  ResourcePreviewResult,
  ResourceTaskKind,
  ReviewLimit,
  TaskKindReview,
} from '@/api/types';
import { createBody, type CreateResourcePayload } from './useResources';
import { useOnlineStatus } from './useOnlineStatus';

/** Long enough that typing a number asks once, short enough to feel immediate. */
const PREVIEW_DELAY_MS = 350;

export interface ResourcePreviewState {
  /** The server's last verdict for this kind; undefined while there is none to show. */
  review: ReviewLimit | null | undefined;
  /** One verdict for each kind of task sent; empty whenever `review` is undefined. */
  taskKinds: TaskKindReview[];
  /** `review` answers an earlier version of the form, and a newer answer is on its way. */
  isStale: boolean;
  error: Error | null;
  isOffline: boolean;
  retry: () => void;
}

/**
 * The create body without the kinds of task still being filled in (no name, or neither
 * figure). The server refuses those, which would put a refusal in place of the whole
 * verdict while the row is typed; the create still sends them and answers on the row.
 */
function previewBody(payload: CreateResourcePayload): Record<string, unknown> {
  // The name and job role change nothing here, so typing them must not ask again.
  const body = createBody({ ...payload, name: '', jobRole: '' });
  const rows = body.task_kinds as Omit<ResourceTaskKind, 'review'>[] | undefined;
  if (rows) {
    const complete = rows.filter(
      (row) => row.name && (row.throughput ?? row.review_minutes_per_unit) != null,
    );
    body.task_kinds = complete.length > 0 ? complete : undefined;
  }
  return body;
}

/**
 * The review verdict for a resource that is not saved (`POST /resources/preview/`, which
 * writes nothing), asked for once the form stops changing.
 *
 * The key is the whole body, so an answer can never be shown as current for other
 * numbers. The previous answer stays up, marked stale, while the next one loads; it is
 * dropped on an error, offline, and on a change of kind, when it says nothing true.
 */
export function useResourcePreview(payload: CreateResourcePayload): ResourcePreviewState {
  const kind = payload.kind ?? 'person';
  const body = JSON.stringify(previewBody(payload));
  const [settled, setSettled] = useState(body);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(body), PREVIEW_DELAY_MS);
    return () => clearTimeout(timer);
  }, [body]);
  const isOffline = !useOnlineStatus();
  const isSettled = settled === body;

  const query = useQuery({
    queryKey: ['resource-preview', kind, body],
    queryFn: async ({ signal }) => {
      const res = await apiClient.post<ResourcePreviewResult>(
        '/resources/preview/',
        JSON.parse(body),
        { signal },
      );
      return res.data;
    },
    enabled: isSettled && !isOffline,
    retry: false,
    gcTime: 0,
    placeholderData: (previous, previousQuery) =>
      previousQuery?.queryKey[1] === kind ? previous : undefined,
  });

  const answer = isOffline || query.isError ? undefined : query.data;
  const failed = query.isError && !query.isFetching && isSettled;
  return {
    review: answer?.review,
    taskKinds: answer?.task_kinds ?? [],
    isStale: query.isPlaceholderData || !isSettled,
    error: failed && !isOffline ? query.error : null,
    isOffline,
    retry: () => void query.refetch(),
  };
}
