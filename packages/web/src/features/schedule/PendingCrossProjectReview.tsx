import { useEffect, useState } from 'react';
import { toast } from '@/components/Toast/toast';
import { Button } from '@/components/Button';
import { CriticalDotIcon } from '@/components/Icons';
import { useFocusTrap } from '@/hooks/useFocusTrap';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';
import { describeDependencyWriteError } from '@/hooks/useTaskMutations';
import { fmtUtcShort } from '@/lib/formatUtcDate';
import { ROLE_SCHEDULER } from '@/lib/roles';
import type { LinkType } from '@/types';
import { LAG_UNIT_SUFFIX } from './deps/linkTypes';
import {
  usePendingIncomingDeps,
  useResolvePendingDependency,
  type ExternalTaskCard,
  type PendingIncomingDep,
} from '@/hooks/useCrossProjectReview';

/**
 * Downstream consent affordance for pending cross-project dependencies
 * (ADR-0120 D2 / C2, issue 1480).
 *
 * When another team proposes a cross-project edge against one of *this*
 * project's tasks, the edge is created inert (`pending_acceptance`) and waits
 * for the successor (downstream) team to accept or reject it. This mounts on
 * the successor project's own schedule — their work surface — as a neutral
 * banner that opens a slide-over review panel. Each row shows the upstream
 * (blocking) task as the minimal D5 ExternalTaskCard (never team-private data)
 * and the reviewer's own affected task, with per-row Accept / Decline.
 *
 * Renders nothing when there is no project or nothing pending — so ScheduleView
 * wires it in with a single always-safe line. The server is the real gate
 * (Scheduler+ on the successor project); the buttons self-gate pessimistically
 * so a control that would 403 never shows as actionable.
 *
 * "Nothing pending" is a *resolved* empty list. The hook returns `[]` while
 * loading and after a failure too, and this banner is the only entry point to
 * the accept/reject decision — nothing re-prompts — so a failed read must not
 * pass as an all-clear (#3424). While loading the banner stays silent (a
 * disclosure defaults to silent, rule 379); a terminal failure renders a
 * same-footprint strip that says the check failed, with Retry.
 */
interface Props {
  projectId: string;
  /** The caller's role on this (successor) project; `null` while loading. */
  currentRole: number | null;
  /** Names the project where the surface spans several (program schedule view). */
  projectName?: string;
}

const DEP_TYPE_LABEL: Record<LinkType, string> = {
  FS: 'Finish → Start',
  SS: 'Start → Start',
  FF: 'Finish → Finish',
  SF: 'Start → Finish',
};

export function PendingCrossProjectReview({ projectId, currentRole, projectName }: Props) {
  const { items, isLoading, error, refetch } = usePendingIncomingDeps(projectId);
  const [open, setOpen] = useState(false);

  // Kept after the hooks so hook order is stable. A refetch failure keeps the
  // last good list, so `items` still answers and the normal banner renders;
  // only a failure with nothing to show becomes the error strip.
  if (items.length === 0) {
    if (error != null && !isLoading) {
      return (
        <div
          className="flex items-center gap-3 px-4 py-2 border-b border-neutral-border bg-neutral-surface-raised flex-shrink-0"
          role="status"
        >
          <p className="text-xs text-semantic-critical">
            Couldn&rsquo;t check for cross-project links awaiting your review
            {projectName ? ` in ${projectName}` : ''}.
          </p>
          <Button variant="secondary" size="sm" className="ml-auto shrink-0" onClick={refetch}>
            Retry
          </Button>
        </div>
      );
    }
    return null;
  }

  return (
    <>
      <div
        className="flex items-center gap-3 px-4 py-2 border-b border-neutral-border bg-neutral-surface-raised flex-shrink-0"
        role="status"
      >
        <p className="text-xs text-neutral-text-secondary">
          <span className="tppm-mono font-medium text-neutral-text-primary">{items.length}</span>{' '}
          cross-project {items.length === 1 ? 'link' : 'links'} from another team{' '}
          {items.length === 1 ? 'is' : 'are'} awaiting your review
          {projectName ? ` in ${projectName}` : ''}.
        </p>
        <Button
          variant="secondary"
          size="sm"
          className="ml-auto shrink-0"
          onClick={() => setOpen(true)}
        >
          Review
        </Button>
      </div>
      {open && (
        <ReviewPanel
          projectId={projectId}
          currentRole={currentRole}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

function ReviewPanel({
  projectId,
  currentRole,
  onClose,
}: {
  projectId: string;
  currentRole: number | null;
  onClose: () => void;
}) {
  const { items, isLoading, error, refetch } = usePendingIncomingDeps(projectId);
  const resolve = useResolvePendingDependency(projectId);
  // Which row (and direction) is mid-flight, so only that row shows progress —
  // accepting one link must not grey out every other row.
  const [resolving, setResolving] = useState<{ id: string; action: 'accept' | 'reject' } | null>(
    null,
  );
  // Trap Tab within the slide-over, focus the first control on open, and restore
  // focus to the trigger on close (WCAG 2.4.3, web-rule 136). Esc → onClose.
  // `resolving` is the focusKey (web-rule 362): the row's own Accept/Decline
  // buttons are disabled while it resolves, so the pressed button is blurred to
  // <body> and nothing re-seats focus on the error path that keeps the panel open.
  const dialogRef = useFocusTrap<HTMLDivElement>(true, onClose, resolving);

  // Track connectivity live so the controls re-gate the moment the network drops
  // or returns while the panel is open (web-rule 29), not only on the next render.
  const offline = !useOnlineStatus();

  // Close once the last pending item clears (all reviewed). Only a *resolved*
  // empty list means that: a refetch that failed with nothing cached would
  // otherwise read as "all reviewed" and silently close the review (#3424).
  useEffect(() => {
    if (items.length === 0 && !isLoading && error == null) onClose();
  }, [items.length, isLoading, error, onClose]);

  // Scheduler+ on this successor project is the real (server) gate; mirror it
  // here so a control that would 403 never reads as actionable. `null` (role
  // still loading) stays disabled — a false affordance is worse than a delay.
  const canResolve = currentRole !== null && currentRole >= ROLE_SCHEDULER;
  const disabledReason = !canResolve
    ? 'Only a Resource Manager or higher on this project can accept or decline cross-project links.'
    : offline
      ? "You're offline — accept and decline are unavailable until you reconnect."
      : undefined;

  function handleResolve(item: PendingIncomingDep, action: 'accept' | 'reject') {
    setResolving({ id: item.id, action });
    resolve.mutate(
      { id: item.id, action },
      {
        onSuccess: () => {
          if (action === 'accept') toast.success('Cross-project link accepted.');
          else toast.info('Cross-project link declined.');
        },
        // The server's own sentence when it refused (the program's slip policy, a link
        // someone else already resolved): "Try again" is wrong advice for those.
        onError: (err) => {
          toast.error(
            describeDependencyWriteError(
              err,
              action === 'accept'
                ? "Couldn't accept the link. Try again."
                : "Couldn't decline the link. Try again.",
            ),
          );
        },
        onSettled: () => setResolving(null),
      },
    );
  }

  return (
    <div className="fixed inset-0 z-50 flex justify-end">
      {/* Backdrop: click-outside dismisses (Esc is the keyboard path). Separate
          aria-hidden element so the interaction never lands on the dialog itself
          — the lint-safe pattern shared with ScheduleTaskDialog. */}
      <div
        className="absolute inset-0 bg-neutral-text-primary/40"
        aria-hidden="true"
        onClick={onClose}
      />
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="xproj-review-title"
        tabIndex={-1}
        className="relative w-full max-w-full sm:w-[420px] h-full bg-neutral-surface border-l border-neutral-border
          flex flex-col focus-visible:outline-none"
      >
        <header className="flex items-start justify-between gap-2 px-4 py-3 border-b border-neutral-border">
          <div>
            <h2 id="xproj-review-title" className="text-sm font-semibold text-neutral-text-primary">
              Review cross-project links
            </h2>
            <p className="mt-0.5 text-xs text-neutral-text-secondary">
              Another team proposed <span className="tppm-mono">{items.length}</span>{' '}
              {items.length === 1 ? 'link' : 'links'} to your tasks. Accepting binds the schedule
              across both projects.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close cross-project review"
            className="shrink-0 w-8 h-8 inline-flex items-center justify-center rounded-control
              text-neutral-text-secondary hover:bg-neutral-surface-raised
              focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1"
          >
            ×
          </button>
        </header>

        {disabledReason && (
          <p className="px-4 py-2 text-xs text-neutral-text-secondary border-b border-neutral-border bg-neutral-surface-raised">
            {disabledReason}
          </p>
        )}

        {error != null && (
          <div
            role="status"
            className="flex items-center gap-3 px-4 py-2 border-b border-neutral-border bg-neutral-surface-raised"
          >
            <p className="text-xs text-semantic-critical">
              Couldn&rsquo;t refresh the pending links
              {items.length > 0 ? ' — this list may be out of date.' : '.'}
            </p>
            <Button variant="secondary" size="sm" className="ml-auto shrink-0" onClick={refetch}>
              Retry
            </Button>
          </div>
        )}

        <div className="flex-1 overflow-y-auto">
          <ul className="divide-y divide-neutral-border/60">
            {items.map((item) => {
              const rowBusy = resolving?.id === item.id;
              const upstream = item.predecessorCard?.title ?? 'upstream task';
              return (
                <li key={item.id} className="px-4 py-3">
                  <ExternalCardRow
                    card={item.predecessorCard}
                    depType={item.depType}
                    lag={item.lag}
                  />
                  {item.successorCard && (
                    <p className="mt-1.5 text-xs text-neutral-text-secondary">
                      Blocks your task{' '}
                      <span className="font-medium text-neutral-text-primary">
                        {item.successorCard.title}
                      </span>
                      {item.successorCard.hex_id && (
                        <span className="tppm-mono text-neutral-text-secondary">
                          {' '}
                          {item.successorCard.hex_id}
                        </span>
                      )}
                    </p>
                  )}
                  <div className="mt-2.5 flex items-center gap-2">
                    <Button
                      variant="primary"
                      size="sm"
                      onClick={() => handleResolve(item, 'accept')}
                      disabled={!canResolve || offline || rowBusy}
                      title={disabledReason}
                      aria-label={`Accept cross-project link from ${upstream}`}
                    >
                      {rowBusy && resolving?.action === 'accept' ? 'Accepting…' : 'Accept'}
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => handleResolve(item, 'reject')}
                      disabled={!canResolve || offline || rowBusy}
                      title={disabledReason}
                      aria-label={`Decline cross-project link from ${upstream}`}
                    >
                      {rowBusy && resolving?.action === 'reject' ? 'Declining…' : 'Decline'}
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      </div>
    </div>
  );
}

/**
 * One upstream task rendered as the D5 ExternalTaskCard — project identity
 * square + name, title, program-true CPM dates, and criticality. Scheduling
 * facts only; the payload carries nothing else and the row invents nothing.
 */
function ExternalCardRow({
  card,
  depType,
  lag,
}: {
  card: ExternalTaskCard | null;
  depType: LinkType;
  lag: number;
}) {
  if (!card) {
    // Defensive: a cross-project edge always carries the predecessor card, but
    // never crash the panel if a redaction path returns null.
    return <p className="text-sm text-neutral-text-secondary italic">A task in another project</p>;
  }
  const initial = (card.project_name || '?').charAt(0).toUpperCase();
  return (
    <div className="flex items-start gap-2">
      <span
        aria-hidden="true"
        className="mt-0.5 shrink-0 w-5 h-5 inline-flex items-center justify-center rounded
          border border-neutral-border bg-neutral-surface-raised text-xs font-semibold text-neutral-text-secondary"
      >
        {initial}
      </span>
      <div className="min-w-0">
        <p className="text-sm font-medium text-neutral-text-primary truncate">
          {card.title}
          {card.hex_id && (
            <span className="tppm-mono text-neutral-text-secondary"> {card.hex_id}</span>
          )}
        </p>
        <p className="text-xs text-neutral-text-secondary truncate">in {card.project_name}</p>
        <p className="mt-1 text-xs text-neutral-text-secondary">
          {fmtUtcShort(card.early_start)} → {fmtUtcShort(card.early_finish)}
          <span className="text-neutral-text-secondary">
            {' · '}
            {DEP_TYPE_LABEL[depType]}
            {lag !== 0 && ` · ${lag > 0 ? '+' : ''}${lag}${LAG_UNIT_SUFFIX}`}
          </span>
        </p>
        {card.is_critical && (
          <p className="mt-1 flex items-center gap-1 text-xs font-medium text-semantic-critical">
            <CriticalDotIcon className="h-3 w-3" aria-hidden="true" />
            On critical path
          </p>
        )}
      </div>
    </div>
  );
}
