/**
 * Commitment-change requests with in-place Accept / Decline (ADR-1485 D8, #5250).
 *
 * Shared by the sprint band (one sprint's date slips) and My Work (everything
 * waiting on the caller). Only a date slip is decided here: declining added scope
 * removes the item from the sprint, which the board's review panel handles with
 * its undo, so an added-scope row links to the board instead.
 *
 * Offline, both buttons are soft-disabled (`aria-disabled`, still focusable so the
 * reason can be read) and point at the visible reason through `aria-describedby`:
 * a decision replays or discards dates on the server and cannot be queued.
 */
import { useId } from 'react';
import { Link } from 'react-router';
import { Button } from '@/components/Button';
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

/** 44px touch floor (rule 5); soft-disabled reads as inert but stays legible (rule 387). */
const BUTTON_CLASS =
  'h-auto min-h-11 min-w-11 aria-disabled:cursor-not-allowed aria-disabled:bg-neutral-surface-sunken ' +
  'aria-disabled:text-neutral-text-secondary aria-disabled:border-neutral-border/55 ' +
  'aria-disabled:hover:bg-neutral-surface-sunken';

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
  const reasonId = useId();

  return (
    <div>
      {!online && (
        <p id={reasonId} role="status" className="px-4 pt-2 text-xs text-neutral-text-secondary">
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
                  <Button
                    variant="primary"
                    size="sm"
                    aria-disabled={disabled}
                    aria-describedby={!online ? reasonId : undefined}
                    aria-label={`Accept date change for ${r.task_name}`}
                    onClick={() => {
                      if (!disabled) decide.mutate({ id: r.id, accept: true });
                    }}
                    className={BUTTON_CLASS}
                  >
                    {busy && decide.variables?.accept ? 'Accepting…' : 'Accept'}
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    aria-disabled={disabled}
                    aria-describedby={!online ? reasonId : undefined}
                    aria-label={`Decline date change for ${r.task_name}`}
                    onClick={() => {
                      if (!disabled) decide.mutate({ id: r.id, accept: false });
                    }}
                    className={BUTTON_CLASS}
                  >
                    {busy && !decide.variables?.accept ? 'Declining…' : 'Decline'}
                  </Button>
                </div>
              ) : (
                <Link
                  to={`/projects/${r.project_id}/board`}
                  className="inline-flex min-h-11 items-center text-xs font-medium text-brand-primary hover:underline
                    focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1 focus-visible:outline-none"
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
