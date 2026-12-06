import { useId } from 'react';

import { useLatestFailedRecalculation } from '@/hooks/useLatestFailedRecalculation';
import { ROLE_ADMIN } from '@/lib/roles';

interface ScheduleStaleBannerProps {
  projectId: string;
  /** `Project.schedule_failed_at` — the banner renders only while it is set. */
  scheduleFailedAt: string | null | undefined;
  /** `Project.recalculated_at`: only a failed run newer than this explains the marker. */
  recalculatedAt?: string | null;
  /** The caller's role on this project; `null` while loading. */
  currentRole: number | null;
}

/**
 * States that the Schedule's dates are out of date because the latest
 * recalculation failed (#4831, #5186).
 *
 * Driven by `Project.schedule_failed_at`, the server's persisted fact, not by the
 * live `cpmError` store: that store is set only by a `task_run_failed` /
 * `cpm_error` frame and lives in one tab's memory, so a reload, a later visit, or
 * a teammate who was not connected saw a healthy Schedule over stale dates. The
 * marker survives all three and is cleared by the next recalculation that
 * succeeds, at which point this unmounts (the socket's success handler re-reads
 * the project).
 *
 * Every role sees THAT the dates are stale. Only Admin+ sees WHY: the engine's
 * message names tasks and their values, and the server blanks `error_detail`
 * below Admin. A lower role is told who can act on it instead.
 *
 * `role="status"` (polite), not `alert`: this is a standing condition read on
 * page load, not the failure of something the user just did, so it must not
 * interrupt. No dismiss control: hiding it would put the stale dates back on
 * screen unlabeled, which is the defect this exists to fix.
 */
export function ScheduleStaleBanner({
  projectId,
  scheduleFailedAt,
  recalculatedAt,
  currentRole,
}: ScheduleStaleBannerProps) {
  const headlineId = useId();
  const isStale = !!scheduleFailedAt;
  const canSeeReason = currentRole !== null && currentRole >= ROLE_ADMIN;
  const { data: run, isError } = useLatestFailedRecalculation(projectId, isStale && canSeeReason, recalculatedAt);

  if (!isStale) return null;

  const detail = run?.error_detail?.trim() ?? '';
  let followUp: string;
  if (currentRole === null) {
    // Role still loading: an Admin must not briefly read "ask an admin".
    followUp = '';
  } else if (!canSeeReason) {
    followUp = 'A project admin can see why it failed.';
  } else if (detail) {
    followUp = `Reason: ${detail}`;
  } else if (isError) {
    followUp = "Couldn't load the reason. Reload to try again.";
  } else if (run === undefined) {
    followUp = 'Loading the reason…';
  } else {
    followUp = "The server didn't record a reason.";
  }

  return (
    <section
      role="status"
      // Named by the headline itself rather than an `aria-label` copy of it, so the
      // sentence is not read twice (the label does not hide a status's content).
      aria-labelledby={headlineId}
      data-testid="schedule-stale-banner"
      className="flex flex-shrink-0 items-start gap-3 border-b border-semantic-at-risk/40 bg-semantic-at-risk-bg px-4 py-2"
    >
      <div className="min-w-0 flex-1">
        <p className="text-xs text-neutral-text-primary">
          <span id={headlineId} className="font-medium text-semantic-at-risk">
            Schedule dates are out of date.
          </span>{' '}
          <span className="text-neutral-text-secondary">
            The latest recalculation failed, so these are the dates from the last one that
            succeeded. They update once a recalculation succeeds.
          </span>
        </p>
        {/* Verbatim and unclamped, like every other server-error surface: a
            truncated diagnostic cannot be acted on. */}
        <p
          hidden={followUp === ''}
          data-testid="schedule-stale-banner-detail"
          className="mt-0.5 break-words text-xs text-neutral-text-secondary"
        >
          {followUp}
        </p>
      </div>
    </section>
  );
}
