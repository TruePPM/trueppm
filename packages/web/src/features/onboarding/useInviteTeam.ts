import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import { invalidateGettingStarted } from '@/lib/gettingStartedCache';
import type {
  WorkspaceInviteBulkResponse,
  WorkspaceInviteBulkRow,
  WorkspaceInviteLink,
  WorkspaceInviteLinkIssued,
} from '@/api/types';

export const INVITE_LINK_QUERY_KEY = ['workspace-invite-link'] as const;

/** Most rows one request may carry; the server refuses more. */
export const MAX_INVITE_ROWS = 20;

/**
 * Where a shared link points. The token rides in the URL FRAGMENT, which a browser
 * never sends to a server, so it cannot land in a proxy or access log; the join
 * page reads it from `location.hash` and posts it in a request body.
 */
export function joinLinkUrl(token: string, origin: string = window.location.origin): string {
  return `${origin}/join#${token}`;
}

/** `POST /workspace/invites/bulk/`: idempotent per address, so a retry mails nobody twice. */
export function useBulkInvite() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (rows: WorkspaceInviteBulkRow[]) =>
      (
        await apiClient.post<WorkspaceInviteBulkResponse>('/workspace/invites/bulk/', {
          invites: rows,
        })
      ).data,
    onSuccess: () => {
      invalidateGettingStarted(queryClient);
      return queryClient.invalidateQueries({ queryKey: ['workspace-invites'] });
    },
  });
}

/** `GET /workspace/invite-link/`: whether a link is live. Never carries the token. */
export function useInviteLink() {
  return useQuery({
    queryKey: INVITE_LINK_QUERY_KEY,
    queryFn: async () => (await apiClient.get<WorkspaceInviteLink>('/workspace/invite-link/')).data,
    retry: false,
  });
}

/**
 * `POST /workspace/invite-link/`: issues a link and revokes the previous one. The
 * token in the response is the only copy anywhere, so the caller keeps it in
 * component state; the cache gets the token-free metadata.
 */
export function useIssueInviteLink() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async () =>
      (await apiClient.post<WorkspaceInviteLinkIssued>('/workspace/invite-link/')).data,
    onSuccess: ({ token: _token, ...meta }) => {
      queryClient.setQueryData(INVITE_LINK_QUERY_KEY, meta);
    },
  });
}
