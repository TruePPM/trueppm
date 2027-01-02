/**
 * The outbox's dead-letter view on My Work (ADR-1523 §6, ADR-1810 §6).
 *
 * Lists the offline changes that wait for the user: refused by the server (`failed`, e.g.
 * a 403 for a role lost while offline, or a week approved meanwhile), overtaken by another
 * change (`conflict`: for a status the server's value stands, for a time entry the user
 * picks one), or time that waited too long to be sent on its own (`expired`). Each can be
 * discarded, and each time entry says what is already logged for that task and day (time read
 * from Jira apart), so the user can tell whether it went through. Renders nothing when there is nothing to act on.
 */
import { jiraMinutes } from '@/features/timeentry/externalTime';
import { useWeekTimesheet } from '@/hooks/useWeekTimesheet';
import { mondayOf } from '@/features/timesheet/weekModel';
import { fmtUtcParts } from '@/lib/formatUtcDate';
import { formatMinutesAsHm } from '@/lib/parseHours';
import {
  discardOutboxEntry,
  logAsNewEntry,
  needsAttention,
  retryOutboxEntry,
  useOutboxStore,
  type OutboxEntry,
} from '@/lib/pwa/outbox';
import { ENTRY_GONE, ENTRY_ID_CONFLICT, entryIdOf, isTimeRow } from '@/lib/pwa/timeQueue';

function dayLabel(iso: string): string {
  return fmtUtcParts(new Date(`${iso}T00:00:00Z`), {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  });
}

/** The last value typed over a stopped create, which waits behind it. */
function latestMinutes(entry: OutboxEntry, all: OutboxEntry[]): number | null {
  const id = entry.kind === 'log_time' ? entryIdOf(entry) : undefined;
  const last = all.filter((e) => e.kind === 'edit_time' && e.held && entryIdOf(e) === id).at(-1);
  return id !== undefined && last?.kind === 'edit_time' ? last.payload.minutes : null;
}

function describe(entry: OutboxEntry, all: OutboxEntry[]): string {
  const name = entry.payload.taskName || 'a task';
  if (entry.kind === 'set_status') {
    return `${name} set to ${entry.payload.status.replace(/_/g, ' ').toLowerCase()}`;
  }
  const time = formatMinutesAsHm(entry.payload.minutes);
  const where = `${name} · ${dayLabel(entry.payload.entryDate)}`;
  if (entry.kind === 'delete_time') return `Delete ${time} on ${where}`;
  if (entry.kind === 'edit_time') return `Change to ${time} on ${where}`;
  const latest = latestMinutes(entry, all);
  const then = latest === null ? '' : `, then changed to ${formatMinutesAsHm(latest)}`;
  return `Log ${time} on ${where}${then}`;
}

function reason(entry: OutboxEntry): string {
  if (entry.state === 'conflict') {
    return entry.kind === 'edit_time' && entry.current
      ? `This entry was changed somewhere else first. It is now ${formatMinutesAsHm(entry.current.minutes)}.`
      : 'Someone changed this task first. Their change stands.';
  }
  if (entry.state === 'expired') {
    return entryIdOf(entry) === undefined
      ? 'Not sent: saved more than a day ago, so sending it now could log the time twice.'
      : 'Not sent: it waited on this device for more than 7 days.';
  }
  if (entry.code === ENTRY_ID_CONFLICT) {
    return 'Not saved: another entry already has this one’s id. Log it as a new entry, or discard it.';
  }
  return entry.error ?? 'The server refused this change.';
}

/** What the server holds for the row's task and day, so a repeat is easy to spot. */
function AlreadyLogged({ entry }: { entry: Extract<OutboxEntry, { kind: 'log_time' }> }) {
  const { taskId, entryDate, category = 'task' } = entry.payload;
  const { data, savedAt, offlineWithoutCopy } = useWeekTimesheet(mondayOf(entryDate), {
    queued: false,
  });
  if (!data || offlineWithoutCopy) return null;
  const held = data.results.filter(
    (e) =>
      (e.task ?? '') === taskId &&
      e.entry_date === entryDate &&
      (e.category ?? 'task') === category,
  );
  // Time read from Jira was never sent from here, so it must not make an unsent row look sent.
  const jira = jiraMinutes(held);
  const minutes = held.reduce((sum, e) => sum + e.minutes, 0) - jira;
  const when = savedAt === null ? '' : ' when this device last connected';
  return (
    <p className="text-xs text-neutral-text-secondary" data-testid="offline-already-logged">
      Already logged for that {taskId ? 'task' : 'kind of time'} on {dayLabel(entryDate)}
      {when}: {minutes === 0 ? 'nothing' : formatMinutesAsHm(minutes)}.
      {jira > 0 && ` Jira also has ${formatMinutesAsHm(jira)}, which isn’t counted here.`}
    </p>
  );
}

const SECONDARY = `h-11 rounded-control border border-neutral-border bg-neutral-surface px-3 text-sm
  text-neutral-text-primary focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary [@media(pointer:fine)]:md:h-8`;

/** The button that keeps the user's change, or null when the server's value stands. */
function KeepButton({ entry }: { entry: OutboxEntry }) {
  if (entry.code === ENTRY_ID_CONFLICT || entry.code === ENTRY_GONE) {
    return (
      <button type="button" className={SECONDARY} onClick={() => void logAsNewEntry(entry.id)}>
        Log as a new entry
      </button>
    );
  }
  if (entry.state === 'conflict' && entry.kind !== 'edit_time') return null;
  return (
    <button type="button" className={SECONDARY} onClick={() => void retryOutboxEntry(entry.id)}>
      {entry.state === 'conflict'
        ? 'Use mine'
        : entry.state === 'expired'
          ? 'Send anyway'
          : 'Try again'}
    </button>
  );
}

export function OfflineChangesPanel() {
  const all = useOutboxStore((s) => s.entries);
  const entries = all.filter(needsAttention);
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
              <p className="text-neutral-text-primary">{describe(e, all)}</p>
              <p className="text-xs text-neutral-text-secondary">{reason(e)}</p>
              {e.kind === 'log_time' && <AlreadyLogged entry={e} />}
            </div>
            <div className="flex gap-2">
              <KeepButton entry={e} />
              <button
                type="button"
                onClick={() => void discardOutboxEntry(e.id)}
                className="h-11 rounded-control px-3 text-sm text-neutral-text-secondary
                  focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary [@media(pointer:fine)]:md:h-8"
              >
                {e.state === 'conflict' && isTimeRow(e) ? 'Keep theirs' : 'Discard'}
              </button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
