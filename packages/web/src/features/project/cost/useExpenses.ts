import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import { fetchAllPages } from '@/api/pagination';

/** One non-labor cost on a project (ADR-1462). `amount` is in the workspace currency. */
export interface Expense {
  id: string;
  task: string | null;
  /** An open enum: a server may send a category this client has no word for. */
  category: string;
  kind: 'one_time' | 'recurring';
  /** Left out below project Admin, like `note`. */
  amount?: string;
  /** One-time only. */
  date: string | null;
  /** Recurring only, like `end` and `cadence`. */
  start: string | null;
  end: string | null;
  cadence: string;
  note?: string;
}

/** The writable fields. A PATCH sends only what changed. */
export type ExpenseWrite = Partial<Omit<Expense, 'id'>>;

const listKey = (projectId: string) => ['project-expenses', projectId];

/** Every live expense on the project, oldest entry first. */
export function useExpenses(projectId: string) {
  return useQuery({
    queryKey: listKey(projectId),
    queryFn: () => fetchAllPages<Expense>(`/projects/${projectId}/expenses/`),
  });
}

/**
 * Settles once the list is refetched, so a dialog that closes on success never shows the
 * old row behind it. Cost figures are recomputed on read and catch up on their own.
 */
function refresh(queryClient: QueryClient, projectId: string) {
  void queryClient.invalidateQueries({ queryKey: ['project-cost', projectId] });
  void queryClient.invalidateQueries({ queryKey: ['program-rollup'] });
  return queryClient.invalidateQueries({ queryKey: listKey(projectId) });
}

/** Add an expense (`id` null) or change one. */
export function useSaveExpense(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, body }: { id: string | null; body: ExpenseWrite }) => {
      const base = `/projects/${projectId}/expenses/`;
      if (id === null) await apiClient.post(base, body);
      else await apiClient.patch(`${base}${id}/`, body);
    },
    onSuccess: () => refresh(queryClient, projectId),
  });
}

export function useDeleteExpense(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      await apiClient.delete(`/projects/${projectId}/expenses/${id}/`);
    },
    onSuccess: () => refresh(queryClient, projectId),
  });
}
