import { useState } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';
import { useAuthStore } from '@/stores/authStore';
import { useCurrentUser } from '@/hooks/useCurrentUser';
import { useSystemHealth } from '@/hooks/useSystemHealth';
import { useProjectId } from '@/hooks/useProjectId';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { useActiveTimer } from '@/hooks/useActiveTimer';
import { FIELD_WRITE_ID_PREFIX, useRetrySync, useSyncStatus } from '@/hooks/useSyncStatus';
import { useTaskRunStore } from '@/stores/taskRunStore';
import { useWsConnectionStore } from '@/stores/wsConnectionStore';
import { SyncStatusModal } from '@/features/shell/SyncStatusModal';
import { TimerChip } from '@/features/timer/TimerChip';
import { CheckIcon, ClockIcon, WarningIcon, XMarkIcon } from '@/components/Icons';
import { formatAckTime } from '@/components/FieldWrite';
import { Tooltip } from '@/components/Tooltip';
import { ReviewChangesDialog } from './ReviewChangesDialog';
import { resolveStatusSlot, type StatusSlotModel } from './statusSlotModel';

/** 44px target around a 28px pill (rules 5, 330): sized, not inset — the top bar does not clip. */
const PILL_BUTTON =
  "relative rounded-full before:absolute before:left-1/2 before:top-1/2 before:h-11 before:w-full before:min-w-[44px] before:-translate-x-1/2 before:-translate-y-1/2 before:content-[''] focus:outline-none focus-visible:ring-2 focus-visible:ring-p1-focus focus-visible:ring-offset-2 focus-visible:ring-offset-p1-surface-1";

/** The v1 offline banner's warning; the slot replaced the banner, so the slot says it. */
const OFFLINE_WARNING = 'Keep this tab open; scheduling changes need a connection.';

/**
 * What the live region says for each state. Deliberately NOT the visible label:
 * the label carries counters ("Syncing 4…", "3 changes pending") that tick,
 * and a live region must announce discrete transitions, never a running number
 * (rule 220). Each phrase is a state, so an announcement fires once per change.
 */
const ANNOUNCEMENT: Record<StatusSlotModel['kind'], string> = {
  offline: `You are offline. Changes will sync when you reconnect. ${OFFLINE_WARNING}`,
  session: 'Your session has expired.',
  'signing-in': 'Signing in.',
  'rate-limit': 'API rate limiting is off on this server.',
  'offline-unsaved': 'Some changes made offline were not saved. Review them on My Work.',
  'sync-error': 'Some changes were not saved.',
  'sync-stale': 'Live updates are paused.',
  syncing: 'Syncing changes.',
  background: 'Background operations are running.',
  'no-live': 'No live updates for your role on this project.',
  synced: 'All changes synced.',
};

/**
 * The shell's ONE status pill. Replaces the stackable status-only banners of the
 * v1 shell (offline, rate-limit) and the sync badge with a single slot that shows
 * the highest-priority condition and folds the rest behind "+N". Bars that carry
 * an ACTION (the signed-out "Sign in again" bar) stay mounted by `AppShell2`.
 *
 * The pill is the way into the detail. It opens the v1 sync dialog (state, last-synced
 * time, pending changes, retry, why live updates are off), with two exceptions for a
 * change the server did not take: a refused change opens the list of them, and an
 * offline change waiting on the person is a link to My Work, where each one is listed
 * (the phone bar has no My Work item, so this is the way there).
 *
 * A running timer sits beside the pill, inside the slot: it is the one status that needs
 * a control (Stop), it must be reachable from every route, and the bar takes no further
 * top-level control (ADR-1298).
 *
 * The live region is a permanently mounted `sr-only` element separate from the
 * visible pill (rule 335): it is in the tree from first paint, so a change is
 * announced reliably, and it is never a child of the "+N" button, where ARIA
 * would make it presentational.
 */
export function StatusSlot() {
  const online = useOnlineStatus();
  const sessionExpired = useAuthStore((s) => s.sessionExpired);
  const sessionReadOnly = useAuthStore((s) => s.sessionExpiredReadOnly);
  const waitingOnSiblingTab = useAuthStore((s) => s.waitingOnSiblingTab);
  const { user } = useCurrentUser();
  const isOperator = user?.is_workspace_operator === true;
  const { data: health } = useSystemHealth({ poll: false, enabled: isOperator });
  const {
    status: sync,
    outboxAttention,
    pendingWrites,
    lastError,
    lastSyncAt,
    pendingPeak,
  } = useSyncStatus();
  const retry = useRetrySync();
  const projectId = useProjectId();
  const wsState = useWsConnectionStore((s) => s.state);
  const backgroundRuns = useTaskRunStore((s) => s.activeCount);
  const { timer } = useActiveTimer();
  const phone = useBreakpoint() === 'sm';
  const [reviewing, setReviewing] = useState(false);
  const [detailOpen, setDetailOpen] = useState(false);
  const notSaved = pendingWrites.filter((w) => w.state === 'failed');

  const model = resolveStatusSlot({
    online,
    sessionExpired,
    sessionReadOnly,
    waitingOnSiblingTab,
    // Strict `=== false`: an unresolved health read is "unknown", not "off" (rule 392).
    rateLimitDisabled: isOperator && health?.security?.rate_limiting_enabled === false,
    sync,
    notSaved: notSaved.length,
    syncedAt: lastSyncAt === null ? null : formatAckTime(lastSyncAt),
    offlineUnsaved: outboxAttention,
    liveRefused: Boolean(projectId) && wsState === 'refused',
    backgroundRuns,
  });
  // A phone with a timer running keeps its breadcrumb: the resting pill is its check mark.
  const iconOnly = phone && timer !== null && model.kind === 'synced';

  const Icon =
    model.tone === 'critical'
      ? XMarkIcon
      : model.tone === 'warn'
        ? WarningIcon
        : model.kind === 'synced'
          ? CheckIcon
          : ClockIcon;
  const review = notSaved.length > 0;
  const pill = (
    <span
      data-testid="shell2-status-slot"
      data-kind={model.kind}
      aria-hidden="true"
      className={[
        'inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-xs whitespace-nowrap',
        model.kind === 'offline' ? 'max-w-[260px] lg:max-w-[400px]' : 'max-w-[260px]',
        model.tone === 'critical'
          ? 'bg-p1-critical-tint text-p1-critical'
          : model.tone === 'warn'
            ? 'bg-p1-risk-tint text-p1-risk-text'
            : 'text-p1-text-2',
      ].join(' ')}
    >
      <Icon className={`h-3.5 w-3.5 shrink-0 ${model.kind === 'synced' ? 'text-p1-ok' : ''}`} />
      <span className={iconOnly ? 'sr-only' : 'truncate'}>{model.label}</span>
      {model.kind === 'offline' && (
        <span className="hidden truncate lg:inline">· Keep this tab open</span>
      )}
      {review && <span className="font-semibold underline">Review</span>}
      {model.more > 0 && (
        <span className="rounded-full bg-p1-surface-1 px-1.5 font-mono text-xs leading-4 text-p1-text-1">
          +{model.more}
        </span>
      )}
    </span>
  );

  const folded = model.more > 0 ? ` ${model.more} more: ${model.folded.join(', ')}.` : '';

  const foldedSuffix = folded ? `;${folded}` : '';
  const toMyWork = !review && model.kind === 'offline-unsaved';
  // What hover, focus and touch add to the pill (rule 287): the offline warning, which
  // the pill only spells out from `lg`, and the conditions folded behind "+N".
  const hint = [model.kind === 'offline' ? OFFLINE_WARNING : null, ...model.folded]
    .filter(Boolean)
    .join(' · ');
  const moreSuffix = model.more > 0 ? `; ${model.more} more` : '';
  const detailButton = (
    <button
      type="button"
      aria-haspopup="dialog"
      aria-label={`${model.label}${moreSuffix}. Sync status`}
      className={PILL_BUTTON}
      onClick={() => setDetailOpen(true)}
    >
      {pill}
    </button>
  );
  return (
    <>
      <span role="status" className="sr-only">
        {ANNOUNCEMENT[model.kind]}
        {folded}
      </span>
      {toMyWork ? (
        <Link
          to="/me/work"
          aria-label={`${model.label}${foldedSuffix}. Review on My Work`}
          className={PILL_BUTTON}
        >
          {pill}
        </Link>
      ) : review ? (
        <button
          type="button"
          aria-haspopup="dialog"
          aria-label={`${model.label}${foldedSuffix}. Review changes not saved`}
          className={PILL_BUTTON}
          onClick={() => setReviewing(true)}
        >
          {pill}
        </button>
      ) : hint ? (
        <Tooltip content={hint} describe={false}>
          {detailButton}
        </Tooltip>
      ) : (
        detailButton
      )}
      {timer && <TimerChip dense />}
      {reviewing && (
        <ReviewChangesDialog
          others={notSaved.filter((w) => !String(w.id).startsWith(FIELD_WRITE_ID_PREFIX))}
          onClose={() => setReviewing(false)}
        />
      )}
      {/* Portaled: the sheet is a query container, which may contain fixed children. */}
      {detailOpen &&
        createPortal(
          <SyncStatusModal
            status={sync}
            pendingWrites={pendingWrites}
            lastError={lastError}
            lastSyncAt={lastSyncAt}
            pendingPeak={pendingPeak}
            onRetry={retry}
            onClose={() => setDetailOpen(false)}
            offlineWarning={`Edits sync when you reconnect. ${OFFLINE_WARNING}`}
          />,
          document.body,
        )}
    </>
  );
}
