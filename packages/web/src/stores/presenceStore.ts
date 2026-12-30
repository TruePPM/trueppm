/**
 * Tracks which users are currently connected to a project's WebSocket.
 * State is populated by useProjectWebSocket on presence_join / presence_leave events
 * and by the initial REST fetch in useProjectPresence.
 */
import { create } from 'zustand';

export interface PresenceUser {
  user_id: string;
  display_name: string;
}

interface PresenceState {
  /**
   * The project `users` belongs to. One project's list is held at a time, and it is
   * only ever read for that project: without the tag the next project's header
   * showed these names until its own list arrived.
   */
  projectId: string | null;
  /** Users currently online, keyed by user_id for O(1) join/leave. */
  users: Record<string, PresenceUser>;
  /** Replace the entire presence set (called on initial REST fetch). */
  setUsers: (projectId: string, users: PresenceUser[]) => void;
  /** Add or refresh a user (called on presence_join). */
  addUser: (projectId: string, user: PresenceUser) => void;
  /** Remove a user (called on presence_leave). */
  removeUser: (projectId: string, userId: string) => void;
  /** Forget everyone: the session ended or changed user. */
  reset: () => void;
}

const NOBODY: Record<string, PresenceUser> = {};

/** The users online in `projectId`, or nobody when the list held is another project's. */
export function selectProjectUsers(projectId: string | null | undefined) {
  return (s: PresenceState) => (projectId && s.projectId === projectId ? s.users : NOBODY);
}

export const usePresenceStore = create<PresenceState>()((set) => ({
  projectId: null,
  users: {},

  setUsers: (projectId, users) => {
    const byId = Object.fromEntries(users.map((u) => [u.user_id, u]));
    set({ projectId, users: byId });
  },

  addUser: (projectId, user) =>
    set((state) => ({
      projectId,
      users: { ...(state.projectId === projectId ? state.users : NOBODY), [user.user_id]: user },
    })),

  removeUser: (projectId, userId) =>
    set((state) => {
      if (state.projectId !== projectId) return state;
      const next = { ...state.users };
      delete next[userId];
      return { users: next };
    }),

  reset: () => set({ projectId: null, users: {} }),
}));
