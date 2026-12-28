import {
  useMutation,
  useQuery,
  useQueryClient,
  type UseMutationResult,
  type UseQueryResult,
} from '@tanstack/react-query';
import { apiClient } from '@/api/client';

/** One program member the program's managers send its weekly email to. */
export interface ProgramDigestRecipient {
  id: string;
  /** User id. */
  user: number;
  name: string;
  added_by_name: string | null;
  created_at: string;
  /** Set when the person opted out. Only they can start a digest again. */
  opted_out_at: string | null;
}

export interface ProgramDigestRecipientList {
  /** False when the server cannot write an unsubscribe link, so nothing can be sent. */
  email_ready: boolean;
  recipients: ProgramDigestRecipient[];
}

const queryKey = (programId: string | undefined) =>
  ['program-digest-recipients', programId] as const;

/**
 * GET /api/v1/programs/:id/digest-recipients/. Program Manager or above only, so pass
 * `canRead` rather than letting everyone else collect a certain 403.
 */
export function useProgramDigestRecipients(
  programId: string | undefined,
  canRead: boolean,
): UseQueryResult<ProgramDigestRecipientList> {
  return useQuery({
    queryKey: queryKey(programId),
    queryFn: async () =>
      (await apiClient.get<ProgramDigestRecipientList>(`/programs/${programId}/digest-recipients/`))
        .data,
    enabled: !!programId && canRead,
  });
}

/** POST a member's user id. The server refuses anyone who is not a reachable member. */
export function useAddProgramDigestRecipient(
  programId: string,
): UseMutationResult<ProgramDigestRecipient, Error, number> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (user: number) =>
      (
        await apiClient.post<ProgramDigestRecipient>(`/programs/${programId}/digest-recipients/`, {
          user,
        })
      ).data,
    // On failure too: a refusal usually means the list changed under this page.
    onSettled: () => queryClient.invalidateQueries({ queryKey: queryKey(programId) }),
  });
}

/** DELETE one recipient by row id. */
export function useRemoveProgramDigestRecipient(
  programId: string,
): UseMutationResult<void, Error, string> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      await apiClient.delete(`/programs/${programId}/digest-recipients/${id}/`);
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: queryKey(programId) }),
  });
}
