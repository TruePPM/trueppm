import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { create } from 'zustand';

import { apiClient } from '@/api/client';
import { announcePolite } from '@/components/emptyStateAnnouncements';
import { toast } from '@/components/Toast';
import { useCurrentUser, type CurrentUser } from '@/hooks/useCurrentUser';
import { useIsWorkspaceAdmin } from '@/hooks/useIsWorkspaceAdmin';
import { GETTING_STARTED_QUERY_KEY } from '@/lib/gettingStartedCache';

import {
  deriveChecklistItems,
  eligibleForChecklist,
  remainingCount,
  showChecklist,
  type ChecklistItem,
  type GettingStartedFacts,
} from './gettingStartedModel';

export { GETTING_STARTED_QUERY_KEY };

export interface GettingStartedState {
  /** The audience gate plus `projectCount > 0` (#3272, #3134 `T7`). */
  eligible: boolean;
  /** Eligible and not dismissed — the panel mounts. */
  visible: boolean;
  dismissed: boolean;
  items: ChecklistItem[];
  remaining: number;
}

/**
 * The checklist's composed state, read by the panel and by the user menu's
 * re-open row so both gate on the same predicate (#3272: a non-admin has
 * nothing to dismiss and no row that restores a panel that will not render).
 *
 * The facts query only runs for a workspace admin, so a contributor's shell
 * never issues it.
 */
export function useGettingStarted(): GettingStartedState {
  const isWorkspaceAdmin = useIsWorkspaceAdmin();
  const { user } = useCurrentUser();
  const { data: facts } = useQuery({
    queryKey: GETTING_STARTED_QUERY_KEY,
    queryFn: async () => {
      const res = await apiClient.get<GettingStartedFacts>('/auth/me/getting-started/');
      return res.data;
    },
    enabled: isWorkspaceAdmin === true,
    staleTime: 30_000,
  });
  const dismissed = user?.getting_started_dismissed === true;
  const projectCount = facts?.project_count ?? 0;
  const items = facts ? deriveChecklistItems(facts) : [];
  return {
    eligible: eligibleForChecklist({ isWorkspaceAdmin, projectCount }),
    visible: showChecklist({ isWorkspaceAdmin, dismissed, projectCount }),
    dismissed,
    items,
    remaining: remainingCount(items),
  };
}

/**
 * PATCH `getting_started_dismissed` on the caller's profile (#1413 `D6`).
 * Optimistic on `['current-user']` so the panel leaves (or returns) in the same
 * frame as the click; rolled back if the server refuses.
 */
export function useSetGettingStartedDismissed() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (dismissed: boolean) => {
      await apiClient.patch('/auth/me/profile/', { getting_started_dismissed: dismissed });
    },
    onMutate: async (dismissed: boolean) => {
      await queryClient.cancelQueries({ queryKey: ['current-user'] });
      const previous = queryClient.getQueryData<CurrentUser>(['current-user']);
      if (previous) {
        queryClient.setQueryData<CurrentUser>(['current-user'], {
          ...previous,
          getting_started_dismissed: dismissed,
        });
      }
      return { previous };
    },
    onError: (_err, _dismissed, context) => {
      if (context?.previous) queryClient.setQueryData(['current-user'], context.previous);
      // Without this the panel silently comes back after "dismissed" was spoken.
      toast.error("Couldn't save your getting-started choice. Try again.");
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['current-user'] });
    },
  });
}

/**
 * Dismiss from either venue: persist, announce through the app's one polite
 * region, and land focus on the control that restores the surface (#3134 `T10`)
 * before the focused Dismiss button unmounts.
 */
export function useDismissGettingStarted(): () => void {
  const { mutate } = useSetGettingStartedDismissed();
  return () => {
    mutate(true);
    announcePolite('Getting started dismissed. Reopen it from the account menu.');
    focusAccountMenuTrigger();
  };
}

interface FocusRequestState {
  /** Set by the user menu's re-open row; cleared by the panel that takes focus. */
  focusRequested: boolean;
  requestFocus: () => void;
  clearFocusRequest: () => void;
  /**
   * Mounted surfaces that can show the checklist, never more than one: the v1 rail
   * from `md` up and the My Work summary row below it, or, in shell v2, `/home` at
   * every width. Every other route and the phone drawer host nothing, so the menu
   * row stays hidden there rather than restoring a panel that will not render.
   */
  hosts: number;
  addHost: () => () => void;
}

/**
 * Cross-column focus hand-off for `D6`: the re-open row lives in the account
 * menu, the panel in the rail or on `/home`, and neither imports the other.
 */
export const useGettingStartedFocusStore = create<FocusRequestState>((set) => ({
  focusRequested: false,
  requestFocus: () => set({ focusRequested: true }),
  clearFocusRequest: () => set({ focusRequested: false }),
  hosts: 0,
  addHost: () => {
    set((s) => ({ hosts: s.hosts + 1 }));
    return () => set((s) => ({ hosts: s.hosts - 1 }));
  },
}));

/**
 * Run `take` once per re-open request, as soon as the checklist is visible.
 *
 * The request is consumed: a later mount (expanding the rail, returning to My
 * Work) is an appearance, and an appearance never takes focus (#3134 `T11`).
 */
export function useGettingStartedFocusRequest(visible: boolean, take: () => void): void {
  const requested = useGettingStartedFocusStore((s) => s.focusRequested);
  const clear = useGettingStartedFocusStore((s) => s.clearFocusRequest);
  useEffect(() => {
    if (!requested || !visible) return;
    clear();
    take();
  }, [requested, visible, clear, take]);
}

/** Declare that this surface can host the checklist (see `hosts`). */
export function useGettingStartedHost(enabled: boolean): void {
  const addHost = useGettingStartedFocusStore((s) => s.addHost);
  useEffect(() => (enabled ? addHost() : undefined), [enabled, addHost]);
}

/**
 * Move focus to the visible account-menu trigger (#3134 `T10`): dismissal lands
 * on the control that restores the surface, never on `<body>`. Both shells and
 * both breakpoints mark their trigger; the first one with a layout box wins.
 */
export function focusAccountMenuTrigger(): void {
  const triggers = document.querySelectorAll<HTMLElement>('[data-account-menu-trigger]');
  for (const el of triggers) {
    if (el.getClientRects().length > 0) {
      el.focus();
      return;
    }
  }
  triggers[0]?.focus();
}
