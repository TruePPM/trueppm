/**
 * The outbox's dead-letter view on My Work (ADR-1523 §6, Durable Execution 8).
 *
 * Lists the offline changes that wait for the user: refused by the server
 * (`failed`, e.g. a 403 for a role lost while offline), overtaken by someone
 * else's edit (`conflict`, the server's value stands), or a time entry older than
 * the server's 24 h idempotency window (`expired`, never sent automatically,
 * because a blind replay could log the same hours twice). Each can be discarded;
 * a failed or expired one can be sent again on the user's say-so. Renders nothing
 * when there is nothing to act on.
 */
import { formatMinutesAsHm } from '@/lib/parseHours';
import {
  discardOutboxEntry,
  needsAttention,
  retryOutboxEntry,
  useOutboxStore,
  type OutboxEntry,
} from '@/lib/pwa/outbox';

function describe(entry: OutboxEntry): string {
  const name = entry.payload.taskName || 'a task';
  if (entry.kind === 'log_time') {
    return `${formatMinutesAsHm(entry.payload.minutes)} logged to ${name} on ${entry.payload.entryDate}`;
  }
  return `${name} set to ${entry.payload.status.replace(/_/g, ' ').toLowerCase()}`;
}

function reason(entry: OutboxEntry): string {
  if (entry.state === 'conflict') return 'Someone changed this task first. Their change stands.';
  if (entry.state === 'expired') {
    return 'Not sent: saved more than a day ago, so sending it now could log the time twice.';
  }
  return entry.error ?? 'The server refused this change.';
}

export function OfflineChangesPanel() {
  const entries = useOutboxStore((s) => s.entries).filter(needsAttention);
  if (entries.length === 0) return null;
  return (
    <section
      aria-labelledby="offline-changes-title"
      className="mx-4 mb-3 rounded-card border border-semantic-at-risk/40 bg-semantic-at-risk-bg p-3 md:mx-6"
      data-testid="offline-changes-panel"
    >
      <h2 id="offline-changes-title" className="text-sm font-semibold text-semantic-at-risk">
        Offline changes that weren&rsquo;t saved
      </h2>
      <ul className="mt-2 flex flex-col gap-2">
        {entries.map((e) => (
          <li key={e.id} className="flex flex-col gap-1 md:flex-row md:items-center md:gap-3">
            <div className="min-w-0 flex-1 text-sm">
              <p className="text-neutral-text-primary">{describe(e)}</p>
              <p className="text-xs text-neutral-text-secondary">{reason(e)}</p>
            </div>
            <div className="flex gap-2">
              {e.state !== 'conflict' && (
                <button
                  type="button"
                  onClick={() => void retryOutboxEntry(e.id)}
                  className="h-11 rounded-control border border-neutral-border bg-neutral-surface px-3 text-sm
                    text-neutral-text-primary focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary [@media(pointer:fine)]:md:h-8"
                >
                  {e.state === 'expired' ? 'Send anyway' : 'Try again'}
                </button>
              )}
              <button
                type="button"
                onClick={() => void discardOutboxEntry(e.id)}
                className="h-11 rounded-control px-3 text-sm text-neutral-text-secondary
                  focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary [@media(pointer:fine)]:md:h-8"
              >
                Discard
              </button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
