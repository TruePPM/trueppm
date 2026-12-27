/**
 * People › Timesheets — the manager's approval queue (#4812, ADR-1495).
 *
 * Your direct reports for one week as 48px rows (logged, non-project, check, state chip) and
 * a detail for the selected row with day totals, then Approve or Return with a required
 * reason. There is deliberately no bulk approve: the API approves one week per call, and a
 * week with a day over 10h carries a check flag that wants a person's eyes on it first.
 * On a phone the rows are cards and the detail follows the list.
 */
import { useEffect, useId, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/Button';
import { LoadingSkeleton } from '@/components/LoadingSkeleton';
import { EmptyState } from '@/components/EmptyState';
import { ModalDialog } from '@/components/page2/ModalDialog';
import { FOCUS_RING, PAGE_BUTTON } from '@/components/page2/classes';
import { StatusChip } from '@/components/page2/StatusChip';
import { toast } from '@/components/Toast';
import { extractValidationMessage } from '@/lib/apiError';
import { formatMinutesAsHm } from '@/lib/parseHours';
import { useUserDateFormat } from '@/hooks/useUserDateFormat';
import {
  reportsKey,
  reportWeekKey,
  useMyReports,
  useReportWeeks,
  useReviewWeek,
} from '@/hooks/useTimesheetReview';
import type { TimesheetPerson, TimesheetReportRow, TimesheetReportWeek } from '@/api/types';
import { TimesheetStatusChip } from './TimesheetStateTrack';
import { flaggedDays, nonProjectMinutes, reportDayTotals } from './reviewModel';
import { addDaysIso, formatWeekRange, localTodayIso, mondayOf } from './weekModel';

const DAY_LABELS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

function personName(p: TimesheetPerson): string {
  return p.name || p.username;
}

/** Whether a conflict body names a stale or already-decided week. */
function reviewErrorMessage(err: unknown): string {
  return extractValidationMessage(
    err,
    'That week could not be reviewed. It may have changed; reload and try again.',
  );
}

export function TimesheetApprovalQueue() {
  const [week, setWeek] = useState(() => mondayOf(localTodayIso()));
  const [selected, setSelected] = useState<number | null>(null);
  const reports = useMyReports(week);
  const weeks = useReportWeeks(reports.data, week);

  const rows = reports.data ?? [];
  const current = rows.find((r) => r.user.id === selected) ?? null;

  const stepWeek = (delta: number) => {
    setWeek((w) => addDaysIso(w, delta * 7));
    setSelected(null);
  };

  return (
    <section aria-label="Timesheet approvals" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex items-center rounded-lg border border-p1-hairline bg-p1-surface-1">
          <button
            type="button"
            aria-label="Previous week"
            onClick={() => stepWeek(-1)}
            className={`inline-flex h-11 w-11 items-center justify-center text-p1-text-2 hover:text-p1-text-1 ${FOCUS_RING}`}
          >
            ‹
          </button>
          <span className="min-w-[10rem] px-2 text-center text-sm font-medium tabular-nums text-p1-text-1">
            {formatWeekRange(week)}
          </span>
          <button
            type="button"
            aria-label="Next week"
            onClick={() => stepWeek(1)}
            className={`inline-flex h-11 w-11 items-center justify-center text-p1-text-2 hover:text-p1-text-1 ${FOCUS_RING}`}
          >
            ›
          </button>
        </div>
        <p className="m-0 text-xs text-p1-text-2">
          Your direct reports. A draft week is the person&rsquo;s own until they submit it.
        </p>
      </div>

      {reports.isLoading ? (
        <LoadingSkeleton label="Loading timesheets…" variant="rows" rows={4} />
      ) : reports.isError ? (
        <div role="alert" className="rounded-lg border border-p1-hairline bg-p1-surface-1 p-4 text-sm text-p1-text-1">
          <p className="mb-2">Couldn&rsquo;t load your reports&rsquo; timesheets.</p>
          <Button variant="secondary" className={PAGE_BUTTON} onClick={() => void reports.refetch()}>
            Retry
          </Button>
        </div>
      ) : rows.length === 0 ? (
        <EmptyState
          variant="page"
          title="No one reports to you"
          description="Timesheets you can approve appear here once a workspace admin sets you as someone's manager."
        />
      ) : (
        <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,24rem)]">
          <ul aria-label="Reports" className="m-0 flex list-none flex-col gap-2 p-0">
            {rows.map((r) => (
              <QueueRow
                key={r.user.id}
                row={r}
                detail={weeks.get(r.user.id)?.data}
                selected={r.user.id === selected}
                onSelect={() => setSelected(r.user.id)}
              />
            ))}
          </ul>
          {current ? (
            <ReviewDetail
              key={`${current.user.id}|${week}`}
              row={current}
              week={week}
              detail={weeks.get(current.user.id)?.data}
              loading={weeks.get(current.user.id)?.isLoading ?? false}
              failed={weeks.get(current.user.id)?.isError ?? false}
            />
          ) : (
            <p className="m-0 rounded-lg border border-dashed border-p1-hairline p-4 text-sm text-p1-text-2">
              Select a person to see their day totals and review the week.
            </p>
          )}
        </div>
      )}
    </section>
  );
}

function QueueRow({
  row,
  detail,
  selected,
  onSelect,
}: {
  row: TimesheetReportRow;
  detail: TimesheetReportWeek | undefined;
  selected: boolean;
  onSelect: () => void;
}) {
  const flagged = detail ? flaggedDays(reportDayTotals(detail.entries, row.week_start)).length > 0 : false;
  const nonProject = detail ? nonProjectMinutes(detail.entries) : null;
  return (
    <li>
      <button
        type="button"
        aria-pressed={selected}
        onClick={onSelect}
        data-testid={`queue-row-${row.user.id}`}
        className={`grid min-h-[48px] w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 rounded-lg border px-3 py-2 text-left text-sm md:grid-cols-[minmax(0,1fr)_5rem_6rem_4.5rem_9rem] ${
          selected ? 'border-p1-brand bg-p1-surface-2' : 'border-p1-hairline bg-p1-surface-1 hover:bg-p1-surface-2'
        } ${FOCUS_RING}`}
      >
        <span className="truncate font-medium text-p1-text-1">{personName(row.user)}</span>
        <span className="order-last justify-self-end md:order-none md:contents">
          <span className="hidden tabular-nums text-p1-text-1 md:inline md:text-right">
            <span className="sr-only">Logged </span>
            {row.week_minutes === null ? '—' : formatMinutesAsHm(row.week_minutes)}
          </span>
          <span className="hidden tabular-nums text-p1-text-2 md:inline md:text-right">
            <span className="sr-only">Non-project </span>
            {nonProject === null ? '—' : nonProject > 0 ? formatMinutesAsHm(nonProject) : '—'}
          </span>
          <span className="hidden md:inline md:text-center">
            {flagged ? (
              <span className="inline-flex items-center gap-1 text-p1-risk-text">
                <span aria-hidden="true">◆</span>Check
              </span>
            ) : (
              <span className="sr-only">No check</span>
            )}
          </span>
        </span>
        <span className="flex items-center gap-2 justify-self-end">
          <TimesheetStatusChip status={row.status} />
        </span>
        <span className="col-span-2 text-xs text-p1-text-2 md:hidden">
          Logged {row.week_minutes === null ? '—' : formatMinutesAsHm(row.week_minutes)}
          {nonProject ? ` · Non-project ${formatMinutesAsHm(nonProject)}` : ''}
          {flagged ? ' · ◆ Check' : ''}
        </span>
      </button>
    </li>
  );
}

function ReviewDetail({
  row,
  week,
  detail,
  loading,
  failed,
}: {
  row: TimesheetReportRow;
  week: string;
  detail: TimesheetReportWeek | undefined;
  loading: boolean;
  failed: boolean;
}) {
  const qc = useQueryClient();
  const review = useReviewWeek(week);
  const { formatInstantDate } = useUserDateFormat();
  const [returning, setReturning] = useState(false);
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const reasonId = useId();
  const name = personName(row.user);
  // After a review lands the opener (Return with reason / Approve) leaves the DOM, so the
  // dialog's focus restore has nothing to return to; the heading is the stable landmark.
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [focusHeading, setFocusHeading] = useState(0);
  useEffect(() => {
    if (focusHeading > 0) headingRef.current?.focus();
  }, [focusHeading]);

  if (row.status === 'draft') {
    return (
      <div className="rounded-lg border border-p1-hairline bg-p1-surface-1 p-4 text-sm text-p1-text-2">
        <h3 className="mb-1 text-base font-semibold text-p1-text-1">{name}</h3>
        Not submitted. A draft week is {name}&rsquo;s own until they submit it.
      </div>
    );
  }
  if (failed && detail === undefined) {
    // A 404 (the week was withdrawn, or the reporting line changed, since the list loaded)
    // or a 5xx: say so and let the manager re-read, rather than a skeleton that never ends.
    return (
      <div role="alert" className="rounded-lg border border-p1-hairline bg-p1-surface-1 p-4 text-sm text-p1-text-1">
        <p className="mb-2">
          Couldn&rsquo;t load {name}&rsquo;s week. It may have been withdrawn or changed.
        </p>
        <Button
          variant="secondary"
          className={PAGE_BUTTON}
          onClick={() => {
            void qc.invalidateQueries({ queryKey: reportWeekKey(row.user.id, week) });
            void qc.invalidateQueries({ queryKey: reportsKey(week) });
          }}
        >
          Retry
        </Button>
      </div>
    );
  }
  if (loading || detail === undefined) {
    return <LoadingSkeleton label="Loading week…" variant="rows" rows={3} />;
  }

  const totals = reportDayTotals(detail.entries, week);
  const flagged = new Set(flaggedDays(totals));
  const status = detail.status;
  const canReview = status === 'submitted';
  const trimmed = reason.trim();

  const approve = () => {
    setError(null);
    review.mutate(
      { userId: row.user.id },
      {
        onSuccess: () => {
          toast.info(`Approved ${name}'s week.`);
          setFocusHeading((n) => n + 1);
        },
        onError: (e) => setError(reviewErrorMessage(e)),
      },
    );
  };
  const submitReturn = () => {
    if (trimmed === '') return;
    setError(null);
    review.mutate(
      { userId: row.user.id, reason: trimmed },
      {
        onSuccess: () => {
          setReturning(false);
          setReason('');
          toast.info(`Returned ${name}'s week.`);
          setFocusHeading((n) => n + 1);
        },
        onError: (e) => {
          setReturning(false);
          setError(reviewErrorMessage(e));
        },
      },
    );
  };
  // not a placeholder (rule 122 scope): disabled while the request is pending or without a reason
  const action = `inline-flex min-h-[44px] items-center justify-center rounded-lg px-4 text-sm font-medium max-md:min-h-[52px] disabled:opacity-60 ${FOCUS_RING}`;

  return (
    <div data-testid="review-detail" className="flex flex-col gap-3 rounded-lg border border-p1-hairline bg-p1-surface-1 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3
          ref={headingRef}
          tabIndex={-1}
          className="m-0 text-base font-semibold text-p1-text-1 focus:outline-none focus-visible:ring-2 focus-visible:ring-p1-brand"
        >
          {name}
        </h3>
        <TimesheetStatusChip status={status} />
      </div>
      <p className="m-0 text-xs text-p1-text-2">
        Week of {formatWeekRange(week)}. {formatMinutesAsHm(detail.week_minutes)} logged, as of submission on{' '}
        {formatInstantDate(detail.submitted_at)}.
      </p>
      <table aria-label={`${name} day totals`} className="w-full table-fixed border-collapse text-center text-xs">
        <thead>
          <tr>
            {Object.keys(totals).map((d, i) => (
              <th key={d} scope="col" className="pb-1 font-medium text-p1-text-2">
                {DAY_LABELS[i]}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          <tr>
            {Object.entries(totals).map(([d, m]) => (
              <td
                key={d}
                data-flagged={flagged.has(d) ? 'true' : undefined}
                aria-label={flagged.has(d) ? `${d}: ${formatMinutesAsHm(m)}, over 10 hours: check` : undefined}
                className={`rounded-sm py-1.5 tabular-nums text-p1-text-1 ${
                  flagged.has(d) ? 'outline outline-2 -outline-offset-2 outline-p1-risk-text' : ''
                }`}
              >
                {flagged.has(d) && <span aria-hidden="true">◆ </span>}
                {m > 0 ? formatMinutesAsHm(m) : '—'}
              </td>
            ))}
          </tr>
        </tbody>
      </table>
      {flagged.size > 0 && (
        <p className="m-0 flex items-center gap-1.5 text-xs text-p1-risk-text">
          <StatusChip tone="risk" label="Check" />A day is over 10 hours.
        </p>
      )}
      {status === 'returned' && detail.return_reason && (
        <p className="m-0 text-sm text-p1-text-1">
          <span className="text-p1-text-2">You returned it: </span>&ldquo;{detail.return_reason}&rdquo;
        </p>
      )}
      {error && (
        <p role="alert" className="m-0 text-sm text-p1-risk-text">
          <span aria-hidden="true">◆ </span>
          {error}
        </p>
      )}
      {canReview ? (
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            disabled={review.isPending}
            onClick={approve}
            className={`${action} bg-p1-brand text-p1-on-brand`}
          >
            Approve
          </button>
          <button
            type="button"
            disabled={review.isPending}
            onClick={() => setReturning(true)}
            className={`${action} border border-p1-hairline-strong text-p1-text-1 hover:bg-p1-surface-2`}
          >
            Return with reason
          </button>
        </div>
      ) : (
        <p className="m-0 text-xs text-p1-text-2">
          {status === 'approved'
            ? 'Approved. The week is read-only.'
            : 'Returned. It comes back to you when the person resubmits.'}
        </p>
      )}

      <ModalDialog
        open={returning}
        onClose={() => setReturning(false)}
        busy={review.isPending}
        title={`Return ${name}'s week`}
        description="They see your reason in the timesheet banner and in their Inbox."
        footer={
          <>
            <button
              type="button"
              onClick={() => setReturning(false)}
              disabled={review.isPending}
              className={`${action} border border-p1-hairline-strong text-p1-text-1`}
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={submitReturn}
              disabled={trimmed === '' || review.isPending}
              className={`${action} bg-p1-brand text-p1-on-brand`}
            >
              Return week
            </button>
          </>
        }
      >
        <label htmlFor={reasonId} className="mb-1 block text-sm text-p1-text-1">
          Reason (required)
        </label>
        <textarea
          id={reasonId}
          value={reason}
          required
          rows={4}
          onChange={(e) => setReason(e.target.value)}
          className={`w-full rounded-lg border border-p1-hairline-strong bg-p1-surface-1 p-2 text-sm text-p1-text-1 ${FOCUS_RING}`}
        />
      </ModalDialog>
    </div>
  );
}
