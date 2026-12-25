import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { create } from 'zustand';

import { apiClient } from '@/api/client';
import { useCurrentUser, type CurrentUser } from '@/hooks/useCurrentUser';
import { useIsWorkspaceAdmin } from '@/hooks/useIsWorkspaceAdmin';

import {
  deriveChecklistItems,
  eligibleForChecklist,
  remainingCount,
  showChecklist,
  type ChecklistItem,
  type GettingStartedFacts,
} from './gettingStartedModel';

export const GETTING_STARTED_QUERY_KEY = ['getting-started'] as const;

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
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['current-user'] });
    },
  });
}

interface FocusRequestState {
  /** Bumped by the user menu's re-open row; the panel focuses its heading on change. */
  request: number;
  requestFocus: () => void;
  /**
   * Mounted rails that can host the panel. Only the v1 desktop rail does; the
   * shell-v2 rail and the phone drawer do not, so the menu row stays hidden there
   * rather than restoring a panel that will not render.
   */
  hosts: number;
  addHost: () => () => void;
}

/**
 * Cross-column focus hand-off for `D6`: the re-open row lives in the account
 * menu, the panel in the rail, and neither imports the other.
 */
export const useGettingStartedFocusStore = create<FocusRequestState>((set) => ({
  request: 0,
  requestFocus: () => set((s) => ({ request: s.request + 1 })),
  hosts: 0,
  addHost: () => {
    set((s) => ({ hosts: s.hosts + 1 }));
    return () => set((s) => ({ hosts: s.hosts - 1 }));
  },
}));

/** Declare that this rail can host the checklist (see `hosts`). */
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
