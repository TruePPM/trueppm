/**
 * Per-task offline-write state on My Work (ADR-1523 §6, design "Offline shell").
 *
 * A row whose time entry or status change is waiting in the outbox shows
 * **Pending**; once the replay lands it flips to **Synced** for a moment before
 * the entry is pruned. Entries that need the user (refused, conflicted, expired)
 * are listed in `OfflineChangesPanel`; the row says so in one word.
 */
import { useMemo } from 'react';
import type { TaskStatus } from '@/types';
import { isQueued, needsAttention, useOutboxStore, type OutboxEntry } from '@/lib/pwa/outbox';

export interface TaskOutboxView {
  /** The row's badge state, or null when nothing is queued for this task. */
  badge: 'pending' | 'synced' | 'attention' | null;
  /** A status change still waiting to send — what the row should show as its status. */
  queuedStatus: TaskStatus | null;
}

export function taskOutboxView(entries: OutboxEntry[], taskId: string): TaskOutboxView {
  const mine = entries.filter((e) => e.payload.taskId === taskId);
  let queuedStatus: TaskStatus | null = null;
  for (const e of mine) {
    if (e.kind === 'set_status' && isQueued(e)) queuedStatus = e.payload.status;
  }
  const badge = mine.some(isQueued)
    ? 'pending'
    : mine.some(needsAttention)
      ? 'attention'
      : mine.some((e) => e.state === 'synced')
        ? 'synced'
        : null;
  return { badge, queuedStatus };
}

export function useTaskOutbox(taskId: string): TaskOutboxView {
  const entries = useOutboxStore((s) => s.entries);
  return useMemo(() => taskOutboxView(entries, taskId), [entries, taskId]);
}

const BADGE: Record<
  NonNullable<TaskOutboxView['badge']>,
  { text: string; sr: string; className: string }
> = {
  pending: {
    text: 'Pending',
    sr: 'saved on this device, syncs when you are back online',
    className: 'border-semantic-at-risk/40 bg-semantic-at-risk-bg text-semantic-at-risk',
  },
  synced: {
    text: 'Synced',
    sr: 'offline changes saved to the server',
    className: 'border-semantic-on-track/40 bg-semantic-on-track-bg text-semantic-on-track',
  },
  attention: {
    text: 'Not saved',
    sr: 'an offline change was not saved, see Offline changes',
    className: 'border-semantic-critical/40 bg-semantic-critical-bg text-semantic-critical',
  },
};

export function OutboxBadge({ state }: { state: TaskOutboxView['badge'] }) {
  if (!state) return null;
  const b = BADGE[state];
  return (
    <span
      data-testid={`outbox-badge-${state}`}
      className={`inline-flex shrink-0 items-center rounded-chip border px-1.5 py-0.5 text-xs font-medium ${b.className}`}
    >
      {b.text}
      <span className="sr-only">: {b.sr}</span>
    </span>
  );
}
