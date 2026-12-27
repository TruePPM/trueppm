import { useState } from 'react';
import type { Task } from '@/types';
import { LoadingSkeleton } from '@/components/LoadingSkeleton';
import { QueryErrorState } from '@/components/QueryErrorState';
import { useFocusTrap } from '@/hooks/useFocusTrap';
import { useScopeChangeActions, useScopeDecisionFeedback } from '@/hooks/useScopeChangeActions';
import { useIterationLabel } from '@/hooks/useIterationLabel';

/**
 * Right slide-over for reviewing mid-sprint scope-injection pending items
 * (ADR-0102 §5, #881). Lists every task in the active sprint that is still
 * pending acceptance, with per-item Accept / Reject and a bulk
 * "Accept all" / "Reject all".
 *
 * Decision affordances are a PLANNING surface — this panel is only mounted from
 * the board banner and the Sprints view, gated by `useCanManageScope` at the
 * call site (the server is the real gate). It is never imported into the
 * contributor me tree (ADR-0102 §6 / frontend rule 151).
 *
 * Tone: pending is a neutral read-state (rule 149), so the panel chrome is
 * neutral — Accept is the primary (additive) action, Reject is a destructive
 * text action. Per #882 rule 150: accept = no undo (confirmation only); reject
 * is destructive, so the BULK reject goes through a confirm step. Reason fields
 * are never shown here and never gate proceeding (rule 139 carryover).
 */
interface PendingItem {
  /** Scope-change row id — the accept/reject target. */
  scopeChangeId: string;
  taskId: string;
  taskName: string;
  goalImpact: boolean;
}

interface Props {
  projectId: string;
  sprintId: string;
  /**
   * Project tasks; the panel derives its list from the pending ones.
   * `undefined` while the tasks query has not resolved — the panel then shows a
   * skeleton (or, with `tasksError`, an error) rather than the all-clear, because
   * "nothing pending" is a *resolved* empty list and this panel is a one-shot
   * consent surface with nothing that re-prompts (#3424, the #3313 class).
   */
  tasks: Task[] | undefined;
  /** The tasks query's error, if it failed. Only decisive while `tasks` is undefined. */
  tasksError?: Error | null;
  /** Disable controls (offline) — chips still render, but no action queues. */
  offline?: boolean;
  onClose: () => void;
}

function derivePending(tasks: Task[]): PendingItem[] {
  const items: PendingItem[] = [];
  for (const t of tasks) {
    if (!t.sprintPending) continue;
    // Use the most recent pending scope-change row for this task as the target.
    const pendingRow = (t.sprintScopeChanges ?? [])
      .filter((sc) => sc.status === 'pending' && sc.id)
      .at(-1);
    if (!pendingRow?.id) continue;
    items.push({
      scopeChangeId: pendingRow.id,
      taskId: t.id,
      taskName: t.name,
      goalImpact: pendingRow.goalImpact,
    });
  }
  return items;
}

type BulkDecision = 'accept-all' | 'reject-all';

/** Copy and button styling for the nested bulk-confirm dialog, keyed on the pending decision. */
function bulkConfirmCopy(decision: BulkDecision, count: number, iterationLower: string) {
  const noun = `pending item${count === 1 ? '' : 's'}`;
  if (decision === 'accept-all') {
    return {
      title: `Accept all ${count} ${noun}?`,
      body: `They join the ${iterationLower} commitment and start counting toward burndown.`,
      buttonLabel: 'Accept all',
      buttonClass:
        'bg-brand-primary text-neutral-text-inverse hover:bg-brand-primary-dark focus:ring-brand-primary',
    };
  }
  return {
    title: `Reject all ${count} ${noun}?`,
    body: `They are removed from the ${iterationLower}. You can re-add any of them afterward.`,
    buttonLabel: 'Reject all',
    buttonClass:
      'border border-semantic-critical/40 text-semantic-critical hover:bg-semantic-critical-bg focus:ring-semantic-critical',
  };
}

export function ScopePendingReviewPanel({
  projectId,
  sprintId,
  tasks,
  tasksError = null,
  offline = false,
  onClose,
}: Props) {
  const itl = useIterationLabel(projectId);
  // A failed refetch keeps the last good list, so a defined `tasks` still
  // answers; only failure-with-nothing-loaded is the error state.
  const resolved = tasks !== undefined;
  const items = derivePending(tasks ?? []);
  const { acceptOne, rejectOne, acceptBulk, rejectBulk } = useScopeChangeActions(
    projectId,
    sprintId,
  );
  // rules 149/150: accept confirms with a toast; single reject offers an Undo
  // that re-adds the task (#2149). Failures are toasted by the hook itself.
  const { confirmAccepted, confirmRejectedWithUndo } = useScopeDecisionFeedback(
    projectId,
    sprintId,
  );
  // #882 rule 150: bulk reject is destructive → confirm step. Bulk accept is
  // additive but still many-at-once, so it also gets a confirm (rule-1 carve-out).
  const [confirm, setConfirm] = useState<BulkDecision | null>(null);

  // Two independent focus traps, one per aria-modal surface (WCAG 2.4.3 / 2.1.2):
  //  - the slide-over panel (always mounted): seats initial focus on its close
  //    button (first focusable), traps Tab, and restores focus to the trigger on
  //    close. Its Escape is guarded to only close the panel when the nested
  //    confirm is NOT open — both traps' keydown listeners live on `document`, so
  //    without the guard one Escape would dismiss the confirm AND the panel.
  //  - the nested bulk-confirm dialog (mounted only while `confirm` is set): seats
  //    focus on its Cancel button. Previously it never seated focus, so focus
  //    stayed on the obscured "Reject all" button behind the overlay (#2148);
  //    Escape now dismisses just the confirm.
  const busy =
    acceptOne.isPending ||
    rejectOne.isPending ||
    acceptBulk.isPending ||
    rejectBulk.isPending;

  // `busy` is the panel trap's focusKey (web-rule 362): every accept/reject
  // control carries `disabled={controlsDisabled}`, so an in-flight mutation
  // empties the trap and the browser drops focus to <body>. The nested
  // bulk-confirm's own buttons are never disabled, so `confirmRef` needs none.
  const panelRef = useFocusTrap<HTMLDivElement>(
    true,
    () => {
      if (!confirm) onClose();
    },
    busy,
  );
  const confirmRef = useFocusTrap<HTMLDivElement>(confirm !== null, () => setConfirm(null));
  const controlsDisabled = offline || busy;
  const offlineTitle = offline
    ? "You're offline — accept and reject are unavailable until you reconnect."
    : undefined;

  const confirmCopy = confirm ? bulkConfirmCopy(confirm, items.length, itl.lower) : null;

  function handleConfirmBulk() {
    if (confirm === 'accept-all') acceptBulk.mutate(undefined);
    else if (confirm === 'reject-all') rejectBulk.mutate(undefined);
    setConfirm(null);
  }

  return (
    <div className="fixed inset-0 z-40 flex justify-end bg-neutral-text-primary/40">
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="scope-review-title"
        tabIndex={-1}
        className="w-full max-w-full sm:w-[400px] h-full bg-neutral-surface border-l border-neutral-border
          flex flex-col focus:outline-none"
      >
        <header className="flex items-start justify-between gap-2 px-4 py-3 border-b border-neutral-border">
          <div>
            <h2 id="scope-review-title" className="text-sm font-semibold text-neutral-text-primary">
              Review pending scope
            </h2>
            <p className="mt-0.5 text-xs text-neutral-text-secondary">
              <span className="tppm-mono">{resolved ? items.length : '…'}</span> item
              {resolved && items.length === 1 ? '' : 's'} added after the {itl.lower} started — not
              yet counted in the commitment.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close scope review"
            className="shrink-0 w-8 h-8 inline-flex items-center justify-center rounded
              text-neutral-text-secondary hover:bg-neutral-surface-raised
              focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1"
          >
            ×
          </button>
        </header>

        <div className="flex-1 overflow-y-auto">
          {!resolved ? (
            // An unresolved read is unknown, not "nothing pending": the all-clear
            // below is a positive claim and must wait for the list (#3424).
            // `useScheduleTasks` exposes no refetch, so the error falls back to
            // the component's reload default (rule 246).
            tasksError != null ? (
              <QueryErrorState
                variant="inline"
                message="Couldn’t load the pending items."
                className="m-4"
              />
            ) : (
              <LoadingSkeleton label="Loading pending items…" rows={3} className="p-4" />
            )
          ) : items.length === 0 ? (
            <p
              role="status"
              className="px-4 py-8 text-center text-xs text-neutral-text-secondary"
            >
              No items pending acceptance. Everything in this {itl.lower} is part of the commitment.
            </p>
          ) : (
            <ul className="divide-y divide-neutral-border/60">
              {items.map((item) => (
                <li key={item.scopeChangeId} className="flex items-center gap-2 px-4 py-2.5">
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-medium text-neutral-text-primary truncate">
                      {item.taskName}
                    </p>
                    {item.goalImpact && (
                      <p className="text-xs text-neutral-text-secondary">Affects the {itl.lower} goal</p>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() =>
                      acceptOne.mutate(item.scopeChangeId, {
                        onSuccess: () => confirmAccepted(item.taskName),
                      })
                    }
                    disabled={controlsDisabled}
                    title={offlineTitle}
                    aria-label={`Accept ${item.taskName} into the ${itl.lower}`}
                    // not a placeholder (rule 122 scope): disabled while offline or while the request is pending
                    className="shrink-0 h-7 px-2 rounded text-xs font-medium
                      border border-brand-primary/40 text-brand-primary hover:bg-brand-primary/10
                      disabled:opacity-50 disabled:cursor-not-allowed
                      focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1"
                  >
                    Accept
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      rejectOne.mutate(item.scopeChangeId, {
                        onSuccess: () => confirmRejectedWithUndo(item.taskId, item.taskName),
                      })
                    }
                    disabled={controlsDisabled}
                    title={offlineTitle}
                    aria-label={`Reject ${item.taskName} and remove it from the ${itl.lower}`}
                    // not a placeholder (rule 122 scope): disabled while offline or while the request is pending
                    className="shrink-0 h-7 px-2 rounded text-xs font-medium
                      text-semantic-critical hover:bg-semantic-critical-bg
                      disabled:opacity-50 disabled:cursor-not-allowed
                      focus:outline-none focus:ring-2 focus:ring-semantic-critical focus:ring-offset-1"
                  >
                    Reject
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>

        {items.length > 0 && (
          <footer className="flex items-center justify-end gap-2 px-4 py-3 border-t border-neutral-border">
            <button
              type="button"
              onClick={() => setConfirm('reject-all')}
              disabled={controlsDisabled}
              title={offlineTitle}
              // not a placeholder (rule 122 scope): disabled while offline or while the request is pending
              className="h-8 px-3 rounded text-xs font-medium border border-semantic-critical/40
                text-semantic-critical hover:bg-semantic-critical-bg
                disabled:opacity-50 disabled:cursor-not-allowed
                focus:outline-none focus:ring-2 focus:ring-semantic-critical focus:ring-offset-1"
            >
              Reject all
            </button>
            <button
              type="button"
              onClick={() => setConfirm('accept-all')}
              disabled={controlsDisabled}
              title={offlineTitle}
              // not a placeholder (rule 122 scope): disabled while offline or while the request is pending
              className="h-8 px-3 rounded text-xs font-medium
                bg-brand-primary text-neutral-text-inverse hover:bg-brand-primary-dark
                disabled:opacity-50 disabled:cursor-not-allowed
                focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1"
            >
              Accept all
            </button>
          </footer>
        )}
      </div>

      {confirmCopy && (
        <div
          ref={confirmRef}
          role="dialog"
          aria-modal="true"
          aria-labelledby="scope-bulk-confirm-title"
          tabIndex={-1}
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-neutral-text-primary/40 focus:outline-none"
        >
          <div className="w-[400px] max-w-full rounded-card border border-neutral-border bg-neutral-surface flex flex-col gap-3 p-5">
            <h3
              id="scope-bulk-confirm-title"
              className="text-base font-semibold text-neutral-text-primary"
            >
              {confirmCopy.title}
            </h3>
            <p className="text-xs text-neutral-text-secondary">{confirmCopy.body}</p>
            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setConfirm(null)}
                className="h-8 px-3 rounded text-xs font-medium border border-neutral-border
                  text-neutral-text-primary hover:bg-neutral-surface-raised
                  focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmBulk}
                className={[
                  'h-8 px-3 rounded text-xs font-medium focus:outline-none focus:ring-2 focus:ring-offset-1',
                  confirmCopy.buttonClass,
                ].join(' ')}
              >
                {confirmCopy.buttonLabel}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
