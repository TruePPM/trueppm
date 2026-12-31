import type { SyncStatus } from '@/features/shell/syncStatus';

/**
 * Inputs the shell's single status slot resolves from. Every field is a fact
 * another surface already owns (the banners the v1 shell stacks); this module
 * only decides which ONE of them the slot shows.
 */
export interface StatusSlotInput {
  online: boolean;
  sessionExpired: boolean;
  sessionReadOnly: boolean;
  /** This tab has waited over a second on a sibling tab's refresh (#4296). */
  waitingOnSiblingTab?: boolean;
  rateLimitDisabled: boolean;
  sync: SyncStatus;
  /**
   * Changes the server did not save, refused fields included. They wait for the user
   * whether or not the browser is online, so they are counted apart from `sync`.
   */
  notSaved?: number;
  /** The last server-acknowledged write, already formatted, e.g. "09:41". */
  syncedAt?: string | null;
  /** Offline changes the server refused, that conflicted, or that expired unsent (ADR-1523 §6). */
  offlineUnsaved?: number;
  /** The server gives this person no live updates on the project on screen (#4375). */
  liveRefused?: boolean;
  /** Background task runs still in progress (`taskRunStore`). */
  backgroundRuns?: number;
}

/** `critical` is only for a write the server did not save: blocked work, not a notice. */
type StatusSlotTone = 'quiet' | 'warn' | 'critical';

export interface StatusSlotModel {
  /** Stable identifier of the winning condition — the thing tests and the "+N" count key on. */
  kind:
    | 'offline'
    | 'session'
    | 'signing-in'
    | 'rate-limit'
    | 'offline-unsaved'
    | 'sync-error'
    | 'sync-stale'
    | 'syncing'
    | 'background'
    | 'no-live'
    | 'synced';
  label: string;
  tone: StatusSlotTone;
  /** How many LOWER-priority conditions are also active and folded behind this one. */
  more: number;
  /** Labels of the folded conditions, for the slot's accessible description. */
  folded: string[];
}

interface Candidate {
  kind: StatusSlotModel['kind'];
  label: string;
  tone: StatusSlotTone;
}

/**
 * Resolve the one pill the shell shows. Priority is fixed and documented in the
 * shell spec: offline › session › signing-in › rate-limit › offline changes not
 * saved, then the sync machine's own error/stale/syncing, then running background
 * operations, then "No live updates" (a standing role fact, not a fault), then a quiet
 * "Synced". The
 * v1 shell's reconnect banner states map here too: "Offline · n changes pending" while
 * offline, "Syncing n…" while the outbox drains, and the outbox's dead letters as
 * "n offline changes not saved". Lower-priority active conditions
 * are counted into `more` rather than stacked as banners.
 *
 * Why offline outranks an expired session: an offline client cannot re-auth
 * anyway, and the pending-write count is the fact the user can act on. The
 * read-only demo is not a candidate: it has its own marker beside the slot
 * (`DemoMarker`, #4502), so it never competes with a sync state for the label.
 */
export function resolveStatusSlot(input: StatusSlotInput): StatusSlotModel {
  const active: Candidate[] = [];

  if (!input.online) {
    const pending = input.sync.kind === 'offline' ? input.sync.pending : 0;
    active.push({
      kind: 'offline',
      label:
        pending > 0
          ? `Offline · ${pending} ${pending === 1 ? 'change' : 'changes'} pending`
          : 'Offline',
      // Neutral: nothing has failed, the changes are waiting.
      tone: 'quiet',
    });
  }
  if (input.sessionExpired) {
    active.push({
      kind: 'session',
      label: input.sessionReadOnly ? 'Session expired · read-only' : 'Session expired',
      tone: 'warn',
    });
  }
  // Below an expired session (which is the fact to act on), above everything else:
  // while a sibling tab's refresh holds the lock, every request here is waiting.
  if (input.waitingOnSiblingTab && !input.sessionExpired) {
    active.push({ kind: 'signing-in', label: 'Signing in…', tone: 'quiet' });
  }
  if (input.rateLimitDisabled) {
    active.push({ kind: 'rate-limit', label: 'Rate limiting off', tone: 'warn' });
  }
  const unsaved = input.offlineUnsaved ?? 0;
  if (unsaved > 0) {
    active.push({
      kind: 'offline-unsaved',
      label: `${unsaved} offline ${unsaved === 1 ? 'change' : 'changes'} not saved`,
      tone: 'warn',
    });
  }
  // The sync machine already folds offline into its own `offline` kind; that
  // case is carried by the `offline` candidate above, so only the states that
  // add information past connectivity are candidates here.
  const notSaved = input.notSaved ?? (input.sync.kind === 'error' ? input.sync.errorCount : 0);
  if (notSaved > 0) {
    active.push({
      kind: 'sync-error',
      label: `${notSaved} ${notSaved === 1 ? 'change' : 'changes'} not saved`,
      tone: 'critical',
    });
  }
  if (input.online) {
    if (input.sync.kind === 'stale') {
      active.push({ kind: 'sync-stale', label: 'Live updates paused', tone: 'warn' });
    } else if (input.sync.kind === 'syncing') {
      active.push({ kind: 'syncing', label: `Syncing ${input.sync.count}…`, tone: 'quiet' });
    }
    const runs = input.backgroundRuns ?? 0;
    if (runs > 0) {
      active.push({
        kind: 'background',
        label: `${runs} background ${runs === 1 ? 'operation' : 'operations'} running`,
        tone: 'quiet',
      });
    }
    // Replaces the resting "Synced": the view is polled, not live, and saying only
    // "Synced" would read as up to date.
    if (input.liveRefused) {
      active.push({ kind: 'no-live', label: 'No live updates', tone: 'quiet' });
    }
  }

  if (active.length === 0) {
    return {
      kind: 'synced',
      label: input.syncedAt ? `Synced · ${input.syncedAt}` : 'Synced',
      tone: 'quiet',
      more: 0,
      folded: [],
    };
  }
  const [head, ...rest] = active;
  return {
    kind: head.kind,
    label: head.label,
    tone: head.tone,
    more: rest.length,
    folded: rest.map((c) => c.label),
  };
}
