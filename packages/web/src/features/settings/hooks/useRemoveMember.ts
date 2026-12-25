import { useMutation, useQueryClient } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import { invalidateGettingStarted } from '@/lib/gettingStartedCache';

export function useRemoveMember(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (membershipId: string) => {
      await apiClient.delete(`/projects/${projectId}/members/${membershipId}/`);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['members', projectId] });
      // Removing yourself drops the project from the caller's own project count.
      invalidateGettingStarted(queryClient);
    },
  });
}
