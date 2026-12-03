/**
 * Commitment-change requests with in-place Accept / Decline (ADR-1485 D8, #5250).
 *
 * Shared by the sprint band (one sprint's date slips) and My Work (everything
 * waiting on the caller). Only a date slip is decided here: declining added scope
 * removes the item from the sprint, which the board's review panel handles with
 * its undo, so an added-scope row links to the board instead.
 *
 * Offline, both buttons are disabled with the reason stated: a decision replays
 * or discards dates on the server and cannot be queued.
 */
import { Link } from 'react-router';
import type { MyCommitmentRequest } from '@/api/types';
import { useDecideCommitmentRequest } from '@/hooks/useMyCommitmentRequests';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';

/** "waited 3 days" / "requested today" from a request's age in seconds. */
export function requestAgeLabel(ageSeconds: number | null | undefined): string {
  if (ageSeconds == null) return '';
  const days = Math.floor(Math.max(0, ageSeconds) / 86_400);
  if (days === 0) return 'requested today';
  return `waited ${days} ${days === 1 ? 'day' : 'days'}`;
}

const OFFLINE_REASON = 'Deciding needs a connection. Reconnect to accept or decline.';

interface Props {
  requests: MyCommitmentRequest[];
  /** Show the project and sprint on each row (My Work spans projects). */
  showContext?: boolean;
}

export function CommitmentRequestList({ requests, showContext = false }: Props) {
  const online = useOnlineStatus();
  const decide = useDecideCommitmentRequest();
  const pendingId = decide.isPending ? decide.variables?.id : undefined;

  return (
    <div>
      {!online && (
        <p role="status" className="px-4 pt-2 text-xs text-neutral-text-secondary">
          {OFFLINE_REASON}
        </p>
      )}
      <ul className="divide-y divide-neutral-border/60">
        {requests.map((r) => {
          const busy = pendingId === r.id;
          const disabled = !online || decide.isPending;
          return (
            <li key={r.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2">
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm text-neutral-text-primary">{r.task_name}</p>
                <p className="text-xs text-neutral-text-secondary">
                  {r.kind === 'slip'
                    ? `Date slip to ${r.proposed_finish ?? 'a later date'}`
                    : 'Added scope'}
                  {r.requested_by_name ? ` · ${r.requested_by_name}` : ''} ·{' '}
                  {requestAgeLabel(r.age_seconds)}
                  {showContext ? ` · ${r.project_name} / ${r.sprint_name}` : ''}
                </p>
              </div>
              {r.kind === 'slip' ? (
                <div className="flex gap-2">
                  <button
                    type="button"
                    disabled={disabled}
                    title={!online ? OFFLINE_REASON : undefined}
                    aria-label={`Accept date change for ${r.task_name}`}
                    onClick={() => decide.mutate({ id: r.id, accept: true })}
                    className="rounded-control bg-brand-primary px-2.5 py-1 text-xs font-medium text-neutral-text-inverse
                      hover:bg-brand-primary-dark disabled:cursor-not-allowed disabled:opacity-50
                      focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1 focus-visible:outline-none"
                  >
                    {busy && decide.variables?.accept ? 'Accepting…' : 'Accept'}
                  </button>
                  <button
                    type="button"
                    disabled={disabled}
                    title={!online ? OFFLINE_REASON : undefined}
                    aria-label={`Decline date change for ${r.task_name}`}
                    onClick={() => decide.mutate({ id: r.id, accept: false })}
                    className="rounded-control border border-neutral-border px-2.5 py-1 text-xs font-medium text-neutral-text-primary
                      hover:bg-chrome-row-hover disabled:cursor-not-allowed disabled:opacity-50
                      focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1 focus-visible:outline-none"
                  >
                    {busy && !decide.variables?.accept ? 'Declining…' : 'Decline'}
                  </button>
                </div>
              ) : (
                <Link
                  to={`/projects/${r.project_id}/board`}
                  className="text-xs font-medium text-brand-primary hover:underline"
                >
                  Review on the board
                </Link>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
