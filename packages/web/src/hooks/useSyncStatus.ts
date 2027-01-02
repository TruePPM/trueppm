import { useEffect } from 'react';
import { useMutationState, useQueryClient } from '@tanstack/react-query';
import type { Mutation, QueryClient } from '@tanstack/react-query';
import { queryClient as appQueryClient } from '@/lib/queryClient';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';
import { useSyncStatusStore } from '@/stores/syncStatusStore';
import { useDemoMode } from '@/hooks/useDemoMode';
import { useWsConnectionStore } from '@/stores/wsConnectionStore';
import { deriveSyncStatus, type SyncStatus } from '@/features/shell/syncStatus';
import { isClientRejection } from '@/lib/apiError';
import {
  failedFieldWrites,
  fieldWriteKey,
  retryAllFieldWrites,
  useFieldWriteStore,
} from '@/stores/fieldWriteStore';
import { isQueued, needsAttention, useOutboxStore, type OutboxEntry } from '@/lib/pwa/outbox';

/** Prefix of a {@link PendingWrite} id that stands for one refused field. */
export const FIELD_WRITE_ID_PREFIX = 'field:';

/** How a pending write is progressing, for the badge modal's list. */
export type PendingWriteState = 'queued' | 'sending' | 'failed';

export interface PendingWrite {
  /** A mutation id, `outbox:<id>` for the persistent outbox, or `field:<key>` for a refused field. */
  id: number | string;
  /** Human label derived from the mutation's meta/key; generic fallback. */
  label: string;
  state: PendingWriteState;
}

/** Minimal, render-stable projection of a mutation for the badge. */
interface MutationSummary {
  id: number;
  status: 'idle' | 'pending' | 'success' | 'error';
  isPaused: boolean;
  label: string;
  error: string | null;
  /** One field's commit: `fieldWriteStore` owns its outcome, refused ones included. */
  isFieldWrite: boolean;
  /**
   * The write was refused by the server with a `4xx` (validation / permission /
   * conflict). Excluded from the offline-pending set: it is not a queued change
   * waiting to drain, and replaying it verbatim would just be rejected again
   * (#1945). The offending surface shows the reason inline instead.
   */
  clientRejected: boolean;
}

function readLabel(mutation: Mutation<unknown, Error, unknown, unknown>): string {
  const meta = mutation.options.meta;
  const metaLabel = meta?.label ?? meta?.description;
  if (typeof metaLabel === 'string' && metaLabel.trim() !== '') return metaLabel;
  const key = mutation.options.mutationKey;
  if (Array.isArray(key) && typeof key[0] === 'string') return key[0];
  return 'Pending change';
}

function readError(mutation: Mutation<unknown, Error, unknown, unknown>): string | null {
  const error = mutation.state.error;
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === 'string' && error) return error;
  return error ? 'Save failed' : null;
}

function isFieldWriteMutation(mutation: Mutation<unknown, Error, unknown, unknown>): boolean {
  const variables = mutation.state.variables;
  return typeof variables === 'object' && variables !== null && 'fieldWrite' in variables;
}

const selectSummary = (mutation: Mutation<unknown, Error, unknown, unknown>): MutationSummary => ({
  id: mutation.mutationId,
  status: mutation.state.status,
  isPaused: mutation.state.isPaused,
  label: readLabel(mutation),
  error: readError(mutation),
  isFieldWrite: isFieldWriteMutation(mutation),
  clientRejected: isClientRejection(mutation.state.error),
});

export interface SyncStatusView {
  status: SyncStatus;
  /** Writes not yet confirmed by the server (in-flight, paused, or failed). */
  pendingWrites: PendingWrite[];
  /** Message of the most recent errored write, if any. */
  lastError: string | null;
  lastSyncAt: number | null;
  /** Highest backlog observed this drain — denominator for drain progress. */
  pendingPeak: number;
  /**
   * Offline changes in the persistent outbox that wait for the user (refused,
   * conflicted, expired; ADR-1523 §6). Not part of `status`: the badge's Retry
   * resumes TanStack mutations and cannot act on them — My Work lists them.
   */
  outboxAttention: number;
}

const OUTBOX_VERB: Record<OutboxEntry['kind'], string> = {
  log_time: 'Log time',
  edit_time: 'Change time',
  delete_time: 'Delete time',
  set_status: 'Status',
};

function outboxLabel(entry: OutboxEntry): string {
  const name = entry.payload.taskName || 'a task';
  return `${OUTBOX_VERB[entry.kind]} · ${name}`;
}

/**
 * Derive the SyncStatusBadge view from live client state (ADR-0205): browser
 * connectivity, the TanStack Query mutation cache, the persistent PWA outbox
 * (ADR-1523 §6) and the session sync store. No backend call — the pending-write
 * queue is inherently client-side.
 *
 * The outbox matters here because its writes resolve their mutation as soon as
 * they are queued: counting mutations alone would read "Synced" while time entries
 * logged offline are still waiting to be sent. A queued entry counts as paused
 * while offline and in flight once online (the replayer is draining it).
 */
export function useSyncStatus(): SyncStatusView {
  const online = useOnlineStatus();
  // The live-update socket being prolonged-down (`stale`) or terminal (`failed`)
  // is a degraded read state the badge must surface — otherwise a mobile user
  // (StatusBar is `hidden md:flex`) sees "Synced" over a silently frozen board
  // (#2053). `connecting`/`reconnecting` are transient and deliberately excluded
  // so brief blips don't alarm; only the prolonged/terminal states count.
  const wsState = useWsConnectionStore((s) => s.state);
  // The read-only demo has no socket by design (ADR-1197 D1: nginx 404s `/ws/`), so a
  // down socket there is the mode, not a fault — never paint "Not live" on it (#4048).
  const { isDemoReadOnly } = useDemoMode();
  const liveUpdatesDegraded = !isDemoReadOnly && (wsState === 'stale' || wsState === 'failed');
  const lastSyncAt = useSyncStatusStore((s) => s.lastSyncAt);
  const pendingPeak = useSyncStatusStore((s) => s.pendingPeak);
  const reportPending = useSyncStatusStore((s) => s.reportPending);

  // Re-renders whenever the mutation cache changes (add/settle/pause/error).
  const mutations = useMutationState({ select: selectSummary });
  const outboxEntries = useOutboxStore((s) => s.entries);
  const fieldWrites = useFieldWriteStore((s) => s.writes);

  let inFlightCount = 0;
  let pausedCount = 0;
  let errorCount = 0;
  let lastError: string | null = null;
  const pendingWrites: PendingWrite[] = [];

  for (const m of mutations) {
    // A 4xx client rejection is surfaced inline on the offending surface, never
    // through the global sync badge — skip it entirely (#1945).
    if (m.clientRejected) continue;
    // A refused field is counted once, from the entry that Retry and Revert act on.
    if (m.status === 'error' && m.isFieldWrite) continue;
    if (m.status === 'error') {
      errorCount += 1;
      lastError = m.error;
      pendingWrites.push({ id: m.id, label: m.label, state: 'failed' });
    } else if (m.status === 'pending') {
      if (m.isPaused) {
        pausedCount += 1;
        pendingWrites.push({ id: m.id, label: m.label, state: 'queued' });
      } else {
        inFlightCount += 1;
        pendingWrites.push({ id: m.id, label: m.label, state: 'sending' });
      }
    }
  }

  for (const w of failedFieldWrites(fieldWrites)) {
    errorCount += 1;
    lastError = w.refusal?.message ?? lastError;
    pendingWrites.push({
      id: `${FIELD_WRITE_ID_PREFIX}${fieldWriteKey(w.taskId, w.field)}`,
      label: `${w.label} · ${w.taskName}`,
      state: 'failed',
    });
  }

  for (const entry of outboxEntries) {
    if (!isQueued(entry)) continue;
    const id = `outbox:${entry.id}`;
    if (online) {
      // Still outstanding work, so the summary never reads "Synced" over it. But an
      // entry backing off after a transient failure (`attempts` > 0, not `syncing`)
      // is not on the wire: list it as queued, not as sending.
      inFlightCount += 1;
      const backingOff = entry.state === 'pending' && entry.attempts > 0;
      pendingWrites.push({
        id,
        label: outboxLabel(entry),
        state: backingOff ? 'queued' : 'sending',
      });
    } else {
      pausedCount += 1;
      pendingWrites.push({ id, label: outboxLabel(entry), state: 'queued' });
    }
  }
  const outboxAttention = outboxEntries.filter(needsAttention).length;

  const outstanding = inFlightCount + pausedCount + errorCount;
  // Track the drain peak so the modal can render determinate progress. Kept in an
  // effect (not during render) so the store update never fires mid-render.
  useEffect(() => {
    reportPending(outstanding);
  }, [outstanding, reportPending]);

  const status = deriveSyncStatus({
    online,
    inFlightCount,
    pausedCount,
    errorCount,
    lastError,
    lastSyncAt,
    liveUpdatesDegraded,
  });

  return { status, pendingWrites, lastError, lastSyncAt, pendingPeak, outboxAttention };
}

/**
 * Count of un-drained writes that a tab close / reload would lose (#2028):
 * paused (offline-queued) and in-flight mutations. Excludes 4xx client
 * rejections — those are surfaced inline and never retried, so they're not
 * pending work at risk. Drives the {@link PendingWritesGuard} beforeunload
 * prompt. Cheap projection so it re-renders only on cache add/settle/pause.
 */
export function usePendingWriteCount(): number {
  const mutations = useMutationState({
    select: (m) => ({
      status: m.state.status,
      isPaused: m.state.isPaused,
      clientRejected: isClientRejection(m.state.error),
    }),
  });
  let count = 0;
  for (const m of mutations) {
    if (m.clientRejected) continue;
    // `pending` covers both paused (offline-queued) and in-flight writes.
    if (m.status === 'pending') count += 1;
  }
  return count;
}

/**
 * Non-reactive read of the same at-risk write set {@link usePendingWriteCount}
 * exposes, for callers that cannot use a hook (#2834).
 *
 * `RouteErrorBoundary` needs this count to decide whether its Reload / Go-to-home
 * actions would silently discard queued work — and it can render *outside* the
 * `QueryClientProvider`, because that provider is mounted by `AppShell` and the
 * root-level boundary fires precisely when AppShell did not mount (or has just
 * been torn down). A hook would throw there, so read the app's module-level
 * client directly. The `client` parameter exists for tests; production callers
 * pass nothing.
 */
export function getPendingWriteCount(client: QueryClient = appQueryClient): number {
  let count = 0;
  for (const mutation of client.getMutationCache().getAll()) {
    // Mirror usePendingWriteCount exactly: a 4xx client rejection is surfaced
    // inline and never retried, so it is not work a reload would lose (#1945).
    if (isClientRejection(mutation.state.error)) continue;
    if (mutation.state.status === 'pending') count += 1;
  }
  return count;
}

/**
 * Manually drain the write queue: resume any offline-paused mutations and re-run
 * any that errored. Idempotent — resuming with nothing paused is a no-op and an
 * already-running mutation is not re-enqueued (ADR-0205).
 */
export function useRetrySync(): () => Promise<void> {
  const queryClient = useQueryClient();
  return async () => {
    // Unlike the replay below this includes 4xx refusals: the user asked for these by
    // name, and a field's refusal can depend on another row that has changed since.
    retryAllFieldWrites();
    await queryClient.resumePausedMutations();
    const errored = queryClient
      .getMutationCache()
      .getAll()
      // Never blindly replay a 4xx client rejection — the server already
      // refused it and would refuse it again; it re-validates when the user
      // edits and re-submits the offending value instead (#1945).
      .filter(
        (m) =>
          m.state.status === 'error' &&
          !isClientRejection(m.state.error) &&
          !isFieldWriteMutation(m),
      );
    await Promise.allSettled(errored.map((m) => m.continue()));
  };
}
