/**
 * How time read from Jira is shown beside the person's own (ADR-1813 §4): the note about the
 * copy, the read-only lines of the phone's day list, and the "also in Jira" prompt on a
 * timesheet row.
 */
import { Link } from 'react-router';
import type { ExternalTimeSummary, TimesheetStatus } from '@/api/types';
import { formatMinutesAsHm } from '@/lib/parseHours';
import { jiraAgeLine, jiraChangedLine, jiraReadProblem, type JiraLine } from './externalTime';

const FLAG = 'rounded-md bg-p1-risk-tint px-3 py-2 text-p1-risk-text';

interface ExternalTimeNoticeProps {
  external: ExternalTimeSummary | null | undefined;
  weekStatus: TimesheetStatus;
}

/**
 * The age of the Jira copy, what is wrong with it, and whether it moved on from a submitted
 * or approved week. Standing facts about the week, so `role="note"` and not a live region.
 */
export function ExternalTimeNotice({ external, weekStatus }: ExternalTimeNoticeProps) {
  if (!external) return null;
  const age = jiraAgeLine(external);
  const problem = external.enabled ? jiraReadProblem(external.status) : null;
  const skipped = external.enabled ? external.skipped_issues : 0;
  const changed = external.changed_since_submit ? jiraChangedLine(weekStatus) : null;
  if (!age && !problem && !changed && !skipped) return null;
  return (
    <div
      role="note"
      aria-label="Time from Jira"
      data-testid="jira-time-notice"
      className="mb-3 flex flex-col gap-2 text-xs text-p1-text-2"
    >
      {age && <p>{age}</p>}
      {changed && (
        <p className={FLAG}>
          <span aria-hidden="true">◆ </span>
          {changed}
        </p>
      )}
      {problem && (
        <p className={FLAG}>
          <span aria-hidden="true">◆ </span>
          {problem}{' '}
          {external.status === 'auth_failed' && (
            <Link
              to="/me/settings/connected-accounts#source-jira"
              className="font-semibold underline underline-offset-2"
            >
              Reconnect Jira
            </Link>
          )}
        </p>
      )}
      {skipped > 0 && (
        <p>
          {skipped} Jira {skipped === 1 ? 'issue has' : 'issues have'} too many worklogs to read.
        </p>
      )}
    </div>
  );
}

/** Jira time that no listed task shows: read-only, nothing to type again. */
export function ExternalTimeLines({ lines }: { lines: JiraLine[] }) {
  if (lines.length === 0) return null;
  return (
    <ul aria-label="Time in Jira" className="divide-y divide-p1-hairline">
      {lines.map((line) => (
        <li key={line.key} className="flex min-h-[44px] items-center justify-between gap-3">
          <span
            className="line-clamp-2 min-w-0 break-words text-sm text-p1-text-1"
            title={line.label}
          >
            {line.label}
          </span>
          <span className="shrink-0 text-xs text-p1-text-2">
            in Jira{' '}
            <span className="font-mono text-sm tabular-nums text-p1-text-1">
              {formatMinutesAsHm(line.minutes)}
            </span>
          </span>
        </li>
      ))}
    </ul>
  );
}

/** A timesheet row's day with time here and in Jira. Opens the cell, where ours is deleted. */
export function AlsoInJira({
  day,
  minutes,
  onReview,
}: {
  day: string;
  minutes: number;
  onReview: () => void;
}) {
  return (
    <button
      type="button"
      aria-haspopup="dialog"
      onClick={onReview}
      className="flex min-h-[44px] items-center rounded-control text-left text-xs text-semantic-at-risk underline underline-offset-2 focus:outline-none focus:ring-2 focus:ring-brand-primary"
    >
      <span aria-hidden="true">◆&nbsp;</span>
      {day}: {formatMinutesAsHm(minutes)} also in Jira
      <span className="sr-only">
        . Review, and delete the entry made here if it is the same work
      </span>
    </button>
  );
}
