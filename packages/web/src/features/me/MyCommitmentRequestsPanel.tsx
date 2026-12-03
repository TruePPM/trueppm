/**
 * My Work: commitment-change requests waiting on me (ADR-1485 D8, #5250).
 *
 * The count and the oldest request's age are the server's (`GET
 * /me/commitment-requests/`), so a request nobody decides cannot age out of
 * sight on the one surface every accept-authority holder lands on. Renders
 * nothing when nothing waits, which is always the case below the bar.
 */
import { CommitmentRequestList, requestAgeLabel } from '@/features/sprints/CommitmentRequestList';
import { useMyCommitmentRequests } from '@/hooks/useMyCommitmentRequests';

export function MyCommitmentRequestsPanel() {
  const { data, isError } = useMyCommitmentRequests();

  if (isError) {
    return (
      <p role="status" className="mx-4 mb-3 text-xs text-neutral-text-secondary md:mx-6">
        Couldn&apos;t load the commitment changes waiting on you.
      </p>
    );
  }
  if (!data || data.pending_count === 0) return null;

  const { pending_count: count } = data;
  return (
    <section
      aria-label="Waiting on your decision"
      className="mx-4 mb-3 rounded-card border border-neutral-border bg-neutral-surface-raised md:mx-6"
    >
      <header className="flex flex-wrap items-baseline justify-between gap-2 border-b border-neutral-border/60 px-4 py-2.5">
        <h2 className="text-xs font-semibold uppercase tracking-widest text-neutral-text-secondary">
          Waiting on your decision
        </h2>
        <span className="text-xs text-neutral-text-secondary">
          <span className="tppm-mono" data-testid="commitment-requests-count">
            {count}
          </span>{' '}
          {count === 1 ? 'commitment change' : 'commitment changes'} · oldest{' '}
          {requestAgeLabel(data.oldest_age_seconds)}
        </span>
      </header>
      <CommitmentRequestList requests={data.requests} showContext />
      {data.truncated && (
        <p className="px-4 py-2 text-xs text-neutral-text-secondary">
          Showing the {data.requests.length} oldest of {count}.
        </p>
      )}
    </section>
  );
}
