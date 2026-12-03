/**
 * Sprint band: pending date slips, counted and decided in place (ADR-1485 D8, #5250).
 *
 * The count comes from the sprint payload (`pending_slip_count`) and shows to
 * every member, since a pending slip is a fact about the commitment. The list
 * with Accept / Decline is fetched only for someone who may decide it
 * (`useCanManageScope`, the render-gate; the server's role gate is the real one),
 * so nobody else pays for the read or sees buttons that would be refused.
 */
import { useState } from 'react';
import { CommitmentRequestList } from '@/features/sprints/CommitmentRequestList';
import { useCanManageScope } from '@/hooks/useCanManageScope';
import { useMyCommitmentRequests } from '@/hooks/useMyCommitmentRequests';

/** "2 date slips pending a decision"; null when there are none. */
export function slipCountCaption(count: number): string | null {
  if (count <= 0) return null;
  return `${count} ${count === 1 ? 'date slip' : 'date slips'} pending a decision`;
}

interface Props {
  projectId: string;
  sprintId: string;
  slipCount: number;
}

export function SprintSlipRequests({ projectId, sprintId, slipCount }: Props) {
  const canDecide = useCanManageScope(projectId);
  const [open, setOpen] = useState(false);
  const { data, isError } = useMyCommitmentRequests(
    { sprintId, kind: 'slip' },
    canDecide && open && slipCount > 0,
  );
  const caption = slipCountCaption(slipCount);
  if (!caption) return null;

  return (
    <div className="mt-0.5">
      <p className="text-xs text-neutral-text-secondary">
        <span data-testid="sprint-slip-count">{caption}</span>
        {canDecide && (
          <>
            {' · '}
            <button
              type="button"
              aria-expanded={open}
              aria-label={open ? 'Hide pending date slips' : 'Review pending date slips'}
              onClick={() => setOpen((v) => !v)}
              className="inline-flex min-h-11 items-center font-medium text-brand-primary hover:underline focus:outline-none
                focus:ring-2 focus:ring-brand-primary focus:ring-offset-1"
            >
              {open ? 'Hide' : 'Review'}
            </button>
          </>
        )}
      </p>
      {canDecide && open && (
        <div className="mt-1 rounded-card border border-neutral-border bg-neutral-surface-raised">
          {isError ? (
            <p role="status" className="px-4 py-2 text-xs text-neutral-text-secondary">
              Couldn&apos;t load the pending date slips.
            </p>
          ) : data ? (
            <CommitmentRequestList requests={data.requests} />
          ) : (
            <p className="px-4 py-2 text-xs text-neutral-text-secondary">Loading…</p>
          )}
        </div>
      )}
    </div>
  );
}
