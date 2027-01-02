/**
 * The parts of a report's week under the day totals: the split by project, the time logged
 * in Jira and what changed after the week was first submitted (ADR-1810 §4, §8, ADR-1813).
 *
 * What the reviewer may see is decided by the server (a project they cannot open arrives
 * without a name, an issue never with its key); nothing is filtered here.
 */
import { useId } from 'react';
import type {
  TimesheetReportChange,
  TimesheetReportExternalTime,
  TimesheetReportProject,
} from '@/api/types';
import { useUserDateFormat } from '@/hooks/useUserDateFormat';
import { formatMinutesAsHm } from '@/lib/parseHours';
import {
  changeSubject,
  changeWriter,
  describeChange,
  externalLabel,
  reportLineLabel,
} from './reviewModel';

const HEADING = 'm-0 mb-1 text-sm font-semibold text-p1-text-1';

function DoubleCount() {
  return (
    <span className="flex items-baseline gap-1 text-p1-risk-text">
      <span aria-hidden="true">◆</span>May count the same work twice
    </span>
  );
}

/** Planned, logged here and logged in Jira for each project of the week. */
export function ProjectSplit({ name, lines }: { name: string; lines: TimesheetReportProject[] }) {
  const inJira = lines.some((l) => l.external_minutes > 0);
  const head = 'w-16 pb-1 pl-2 text-right font-medium';
  const cell = 'py-1.5 pl-2 text-right align-top tabular-nums';
  return (
    <div>
      <h4 className={HEADING}>By project</h4>
      <table
        aria-label={`${name} by project`}
        className="w-full border-collapse text-xs text-p1-text-1"
      >
        <thead>
          <tr className="text-p1-text-2">
            <th scope="col" className="pb-1 text-left font-medium">
              Project
            </th>
            <th scope="col" className={head}>
              Planned
            </th>
            <th scope="col" className={head}>
              Logged
            </th>
            {inJira && (
              <th scope="col" className={head}>
                In Jira
              </th>
            )}
          </tr>
        </thead>
        <tbody>
          {lines.map((l) => (
            <tr key={`${l.kind}:${l.project ?? ''}`} className="border-t border-p1-hairline">
              <th scope="row" className="break-words py-1.5 text-left font-normal">
                {reportLineLabel(l)}
                {l.may_double_count && <DoubleCount />}
              </th>
              <td className={cell}>
                {l.planned_minutes === null ? (
                  <>
                    <span aria-hidden="true">—</span>
                    <span className="sr-only">Not available</span>
                  </>
                ) : (
                  formatMinutesAsHm(l.planned_minutes)
                )}
              </td>
              <td className={cell}>{formatMinutesAsHm(l.logged_minutes)}</td>
              {inJira && (
                <td className={cell}>
                  {l.external_minutes > 0 ? formatMinutesAsHm(l.external_minutes) : '—'}
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** The week's Jira time by day and task, apart from the entries logged here. */
export function JiraTime({ items }: { items: TimesheetReportExternalTime[] }) {
  const { fmtDateShort } = useUserDateFormat();
  const headingId = useId();
  return (
    <div>
      <h4 id={headingId} className={HEADING}>
        Time from Jira
      </h4>
      <ul aria-labelledby={headingId} className="m-0 list-none p-0 text-xs text-p1-text-1">
        {items.map((item, i) => (
          // One row a day and task, and a restricted or unmatched row has no id of its own.
          <li
            key={`${item.entry_date}:${item.task ?? ''}:${i}`}
            className="border-t border-p1-hairline py-1.5"
          >
            <span className="flex items-baseline justify-between gap-2">
              <span className="min-w-0 break-words">
                {fmtDateShort(item.entry_date)} · {externalLabel(item)}
              </span>
              <span className="shrink-0 tabular-nums">
                {formatMinutesAsHm(item.minutes)} {item.source === 'jira' ? 'in Jira' : 'elsewhere'}
              </span>
            </span>
            {item.may_double_count && <DoubleCount />}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Edits and deletions made after the first submission, newest first (AC4.14). */
export function ChangesAfterSubmit({ changes }: { changes: TimesheetReportChange[] }) {
  const { fmtDateShort, formatInstant } = useUserDateFormat();
  const headingId = useId();
  return (
    <div>
      <h4 id={headingId} className={HEADING}>
        Changed after it was first submitted
      </h4>
      <ul aria-labelledby={headingId} className="m-0 list-none p-0 text-xs text-p1-text-1">
        {changes.map((c) => {
          const writer = changeWriter(c.written_by);
          return (
            <li key={c.id} className="break-words border-t border-p1-hairline py-1.5">
              <span className="block font-medium">{changeSubject(c)}</span>
              <span className="block tabular-nums">{describeChange(c, fmtDateShort)}</span>
              <span className="block text-p1-text-2">
                {formatInstant(c.at)}
                {writer ? ` ${writer}` : ''}
                {c.note_withheld ? ' · Note not shown' : ''}
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
