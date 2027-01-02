import { useEffect, useState } from 'react';
import { Button } from '@/components/Button';
import { WarningIcon } from '@/components/Icons';
import { toast } from '@/components/Toast/toast';
import { useCanManageScope } from '@/hooks/useCanManageScope';
import { useFocusTrap } from '@/hooks/useFocusTrap';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';
import {
  useAcknowledgeSlipConflict,
  useOpenSlipConflicts,
  type CrossProjectSlipConflict,
  type SlipConflictScope,
} from '@/hooks/useSlipConflicts';
import { describeDependencyWriteError } from '@/hooks/useTaskMutations';
import { fmtUtcShort } from '@/lib/formatUtcDate';

interface Props {
  scope: SlipConflictScope;
  /** Project id → name, where the surface spans several projects. */
  projectNames?: ReadonlyMap<string, string>;
  className?: string;
}

/**
 * "A cross-project link pushed work past its sprint" badge and acknowledge panel
 * (ADR-0120 D4). Renders no control when nothing is open. A failed read says so
 * and offers Retry, so it never passes as "no conflicts".
 */
export function SlipConflictBadge({ scope, projectNames, className = '' }: Props) {
  const { data, error, refetch } = useOpenSlipConflicts(scope);
  const [open, setOpen] = useState(false);
  const conflicts = data ?? [];
  const count = conflicts.length;
  const label = `${count} cross-project ${count === 1 ? 'slip' : 'slips'}`;
  const failed = error != null && data === undefined;

  // The panel has nothing left to show once the last conflict clears.
  useEffect(() => {
    if (count === 0) setOpen(false);
  }, [count]);

  return (
    <>
      {/* Mounted before it has text, so a conflict arriving live is announced. */}
      <span role="status" className="sr-only">
        {count > 0 ? `${label} awaiting acknowledgment.` : ''}
      </span>
      {failed && (
        <span className={`inline-flex items-center gap-2 ${className}`}>
          <span className="text-xs text-semantic-critical">
            Couldn&rsquo;t check for cross-project slips.
          </span>
          <Button variant="secondary" className="min-h-[44px]" onClick={() => void refetch()}>
            Retry
          </Button>
        </span>
      )}
      {count > 0 && (
        <button
          type="button"
          onClick={() => setOpen(true)}
          aria-haspopup="dialog"
          className={`inline-flex min-h-[44px] shrink-0 items-center gap-1.5 rounded-control border border-semantic-at-risk/40
            px-3 text-xs font-medium text-semantic-at-risk hover:bg-semantic-at-risk-bg
            focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1 ${className}`}
        >
          <WarningIcon className="h-4 w-4 shrink-0" aria-hidden="true" />
          {label}
        </button>
      )}
      {open && count > 0 && (
        <SlipConflictPanel
          conflicts={conflicts}
          projectNames={projectNames}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

function SlipConflictPanel({
  conflicts,
  projectNames,
  onClose,
}: {
  conflicts: CrossProjectSlipConflict[];
  projectNames?: ReadonlyMap<string, string>;
  onClose: () => void;
}) {
  // The list length re-seats focus when an acknowledged row leaves with its button.
  const dialogRef = useFocusTrap<HTMLDivElement>(true, onClose, conflicts.length);
  return (
    <div className="fixed inset-0 z-50 flex justify-end">
      <div
        className="absolute inset-0 bg-neutral-text-primary/40"
        aria-hidden="true"
        onClick={onClose}
      />
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="slip-conflicts-title"
        tabIndex={-1}
        className="relative flex h-full w-full max-w-full flex-col border-l border-neutral-border bg-neutral-surface
          focus-visible:outline-none sm:w-[420px]"
      >
        <header className="flex items-start justify-between gap-2 border-b border-neutral-border px-4 py-3">
          <div>
            <h2
              id="slip-conflicts-title"
              className="text-sm font-semibold text-neutral-text-primary"
            >
              Cross-project slips
            </h2>
            <p className="mt-0.5 text-xs text-neutral-text-secondary">
              Acknowledging records that you have seen a slip. It does not move any task or date.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close cross-project slips"
            className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-control
              text-neutral-text-secondary hover:bg-neutral-surface-raised
              focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1"
          >
            ×
          </button>
        </header>
        <ul className="flex-1 divide-y divide-neutral-border/60 overflow-y-auto">
          {conflicts.map((conflict) => (
            <SlipConflictRow
              key={conflict.id}
              conflict={conflict}
              projectName={projectNames?.get(conflict.project_id)}
            />
          ))}
        </ul>
      </div>
    </div>
  );
}

function SlipConflictRow({
  conflict,
  projectName,
}: {
  conflict: CrossProjectSlipConflict;
  projectName?: string;
}) {
  // Mirrors the server gate: Admin+ or the Scrum Master / Product Owner facet on
  // the threatened project.
  const canAcknowledge = useCanManageScope(conflict.project_id);
  const offline = !useOnlineStatus();
  const acknowledge = useAcknowledgeSlipConflict();
  const upstream = conflict.upstream_task;

  return (
    <li className="space-y-1.5 px-4 py-3">
      <p className="text-sm font-medium text-neutral-text-primary">
        <span className="tppm-mono mr-1.5 text-xs text-neutral-text-secondary">
          {conflict.task_hex_id}
        </span>
        {conflict.task_name}
      </p>
      <p className="text-xs text-neutral-text-secondary">
        {projectName ? `${projectName} · ` : ''}Now finishes {fmtUtcShort(conflict.pushed_to)},
        after {conflict.sprint_name} ends {fmtUtcShort(conflict.sprint_finish_date)}.
      </p>
      <p className="text-xs text-neutral-text-secondary">
        {upstream
          ? `Pushed by “${upstream.title}” in ${upstream.project_name}.`
          : 'The link that pushed it has since been removed.'}
      </p>
      {conflict.re_slip_count > 0 && (
        <p className="text-xs font-medium text-semantic-at-risk">
          Slipped further since it was last acknowledged.
        </p>
      )}
      {canAcknowledge ? (
        <>
          <Button
            variant="secondary"
            className="min-h-[44px]"
            disabled={offline || acknowledge.isPending}
            aria-label={`Acknowledge slip of ${conflict.task_name}`}
            onClick={() =>
              acknowledge.mutate(conflict.id, {
                onSuccess: () => toast.success('Slip acknowledged.'),
                onError: (err) =>
                  toast.error(
                    describeDependencyWriteError(err, "Couldn't acknowledge the slip. Try again."),
                  ),
              })
            }
          >
            {acknowledge.isPending ? 'Acknowledging…' : 'Acknowledge'}
          </Button>
          {offline && (
            <p className="text-xs text-neutral-text-secondary">
              You&rsquo;re offline — reconnect to acknowledge.
            </p>
          )}
        </>
      ) : (
        <p className="text-xs text-neutral-text-secondary">
          Only a project Admin, Scrum Master, or Product Owner can acknowledge this.
        </p>
      )}
    </li>
  );
}
