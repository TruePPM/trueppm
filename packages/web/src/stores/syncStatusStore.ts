/**
 * Session-scoped sync-status state that the TanStack Query mutation cache can't
 * express on its own (ADR-0205): the last time a write successfully reached the
 * server, and the peak size of the current drain so the SyncStatusBadge modal can
 * show determinate "X of Y" progress.
 *
 * TruePPM is offline-default, so a truthful write-sync signal — not a permanently
 * "saved" claim — is the point. This store is deliberately in-memory: `lastSyncAt`
 * is a session trust signal, not durable state, so it resets on reload (a fresh
 * session has genuinely not synced yet).
 */
import { create } from 'zustand';

interface SyncStatusStoreState {
  /**
   * Epoch ms of the last write the server acknowledged, by the server's own clock, or
   * null if none this session.
   */
  lastSyncAt: number | null;
  /**
   * Highest pending-write count observed during the current drain. Reset to 0
   * when the queue empties, so drain progress is measured from the peak backlog
   * to zero rather than from an arbitrary mid-drain snapshot.
   */
  pendingPeak: number;
  /** Move `lastSyncAt` forward — called from the global MutationCache `onSuccess`. */
  markSynced: (at: number) => void;
  /**
   * Report the current pending-write count. Grows `pendingPeak` monotonically
   * while writes are outstanding and resets it once the queue drains to empty.
   */
  reportPending: (count: number) => void;
}

export const useSyncStatusStore = create<SyncStatusStoreState>()((set) => ({
  lastSyncAt: null,
  pendingPeak: 0,

  markSynced: (at) => set((s) => ({ lastSyncAt: Math.max(at, s.lastSyncAt ?? 0) })),

  reportPending: (count) =>
    set((s) => ({
      pendingPeak: count === 0 ? 0 : Math.max(s.pendingPeak, count),
    })),
}));

let ackAt: number | null = null;

/**
 * Record that the server answered a write. `date` is the response's `Date` header; the
 * client clock is used only when it is missing or unreadable.
 */
export function recordServerAck(date: unknown): void {
  const parsed = typeof date === 'string' ? Date.parse(date) : Number.NaN;
  ackAt = Number.isNaN(parsed) ? Date.now() : parsed;
}

/** When the server last answered a write, or null if it has not this session. */
export function lastServerAckAt(): number | null {
  return ackAt;
}
