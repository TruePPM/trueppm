import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useLocation } from 'react-router';
import { create } from 'zustand';

import { apiClient } from '@/api/client';
import { toast } from '@/components/Toast';
import { useCurrentUser, type CurrentUser } from '@/hooks/useCurrentUser';

import { WHAT_MOVED } from './whatMovedCopy';

/**
 * Who has closed the notice in this tab. It closes for the visit whether or not the save
 * lands, and a `/auth/me/` answer already in flight cannot bring it back. Keyed by user,
 * so signing in as someone else in the same tab starts fresh. Never persisted: the server
 * holds the lasting answer.
 */
export const useWhatMovedStore = create<{
  closedFor: string | null;
  closeFor: (userId: string) => void;
}>((set) => ({
  closedFor: null,
  closeFor: (closedFor) => set({ closedFor }),
}));

/**
 * Whether the notice shows. The server decides who used the previous shell; the client
 * only reads the flag. It gives way to the sample-data callout, which answers something
 * the person just did, and the getting-started checklist gives way to it.
 */
export function useWhatMovedVisible(): boolean {
  const { user } = useCurrentUser();
  const closedFor = useWhatMovedStore((s) => s.closedFor);
  const state = useLocation().state as { startExploringSample?: string } | null;
  return (
    user?.shell_change_notice_pending === true &&
    closedFor !== user.id &&
    !state?.startExploringSample
  );
}

/** Close the notice now and clear the caller's flag on the server, for every browser. */
export function useCloseWhatMoved(): () => void {
  const queryClient = useQueryClient();
  const { user } = useCurrentUser();
  const closeFor = useWhatMovedStore((s) => s.closeFor);
  const { mutate } = useMutation({
    mutationFn: async () => {
      await apiClient.patch('/auth/me/profile/', { shell_change_notice_pending: false });
    },
    onSuccess: () => {
      queryClient.setQueryData<CurrentUser>(
        ['current-user'],
        (prev) => prev && { ...prev, shell_change_notice_pending: false },
      );
    },
    onError: () => toast.error(WHAT_MOVED.saveFailed),
  });
  return () => {
    if (user) closeFor(user.id);
    mutate();
  };
}
