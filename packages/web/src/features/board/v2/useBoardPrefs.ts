import { useCallback, useState } from 'react';
import type { BoardPrefs } from '@/api/types';
import { useProjectViews, useUpdateProjectViews } from '@/hooks/useProjectViews';

export interface BoardPrefsState {
  prefs: BoardPrefs;
  /** Apply now and save in the background. */
  setPrefs: (patch: BoardPrefs) => void;
}

/**
 * How this person left this project's Board, kept on the server so it follows them
 * between browsers. A change applies at once and stays applied for the visit even if the
 * save fails: losing a remembered layout is not worth an error over the work.
 */
export function useBoardPrefs(projectId: string | undefined): BoardPrefsState {
  const { data } = useProjectViews(projectId);
  const { mutate } = useUpdateProjectViews(projectId);
  // Keyed by project so one project's unsaved choices never paint another's board.
  const [local, setLocal] = useState<{ projectId?: string; prefs: BoardPrefs }>({ prefs: {} });
  const setPrefs = useCallback(
    (patch: BoardPrefs) => {
      setLocal((cur) => ({
        projectId,
        prefs: { ...(cur.projectId === projectId ? cur.prefs : {}), ...patch },
      }));
      mutate({ board_prefs: patch });
    },
    [projectId, mutate],
  );
  const own = local.projectId === projectId ? local.prefs : {};
  return { prefs: { ...data?.board_prefs, ...own }, setPrefs };
}

const seenKey = (sprintId: string) => `trueppm.board.sprintCardSeen.${sprintId}`;

/**
 * Whether the sprint card may still open itself for `sprintId`, and how to record that it
 * did. False until the server has answered, so a slow read never reopens a card somebody
 * already saw. The browser copy is written only when the save is refused (the read-only
 * demo, a dropped connection), so the card does not greet that person on every visit.
 */
export function useSprintCardSeen(projectId: string | undefined, sprintId: string | null) {
  const { data } = useProjectViews(projectId);
  const { mutate } = useUpdateProjectViews(projectId);
  const markSeen = useCallback(() => {
    if (!sprintId) return;
    mutate(
      { sprint_card_seen: sprintId },
      {
        onError: () => {
          try {
            localStorage.setItem(seenKey(sprintId), '1');
          } catch {
            /* best-effort */
          }
        },
      },
    );
  }, [mutate, sprintId]);
  let unseen = data !== undefined && sprintId !== null;
  if (unseen && sprintId) {
    unseen = !(data?.sprint_cards_seen ?? []).includes(sprintId);
    try {
      if (localStorage.getItem(seenKey(sprintId))) unseen = false;
    } catch {
      /* storage blocked: the server's list decides */
    }
  }
  return { unseen, markSeen };
}
