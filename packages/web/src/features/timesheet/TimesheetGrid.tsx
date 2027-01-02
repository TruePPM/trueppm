/**
 * The weekly timesheet data grid (#1435, ADR-0224).
 *
 * ARIA `role="grid"`: a header row of day columns, one `role="row"` per task (a
 * `rowheader` label + seven editable day-cells + a row total), and a footer of daily
 * totals + the week total. `Tab` moves between cell inputs (native order); `Enter` saves,
 * `Esc` reverts (in `TimesheetCell`). Weekend columns are shaded, today is tinted, and a
 * daily total over 8h is flagged amber (`--semantic-at-risk`). Horizontally scrollable on
 * narrow / tablet widths without collapsing the column model.
 */
import { TimesheetCell } from './TimesheetCell';
import { editedNote } from './entryProvenance';
import { AddNonProjectRow } from './AddNonProjectRow';
import { AddTaskRow } from './AddTaskRow';
import { AlsoInJira } from '@/features/timeentry/ExternalTimeRow';
import { inBothPlaces, jiraMinutes } from '@/features/timeentry/externalTime';
import { formatMinutesAsHm } from '@/lib/parseHours';
import {
  cellAt,
  cellOpensList,
  fillAcrossWrites,
  groupRows,
  isOverDaily,
  isOverFlag,
  NON_PROJECT_LABEL,
  cellKeyOf,
  isTasklessRow,
  rowKeyOf,
  rowTotalMinutes,
  type DayColumn,
  type TimesheetRow,
} from './weekModel';
import type { CellTaskMeta } from '@/hooks/useWeekTimesheet';

const WEEKDAY_LABELS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

// task label (flexible) · 7 day columns · row total. Inline so the many repeats don't
// depend on Tailwind arbitrary-value purge.
const GRID_COLS = 'minmax(15rem, 1fr) repeat(7, minmax(3.25rem, 1fr)) 4rem';

const EMPTY_IDS: ReadonlySet<string> = new Set();

interface TimesheetGridProps {
  rows: TimesheetRow[];
  days: DayColumn[];
  dayTotals: Record<string, number>;
  weekTotal: number;
  existingTaskIds: Set<string>;
  submitted: boolean;
  /** The week is approved: read-only with no withdraw (ADR-1495 §3). */
  approved?: boolean;
  /** Server validation reason per cell, keyed by `cellKeyOf`, whose last save was rejected (#1945). */
  cellErrors: Record<string, string>;
  /** Typed values still waiting for hours or minutes, by `cellKeyOf`. */
  unanswered?: Record<string, { text: string }>;
  onUnanswered?: (row: TimesheetRow, date: string, text: string | null) => void;
  onCellSave: (row: TimesheetRow, date: string, minutes: number) => void;
  /** Show the entries of a cell that is not typed into, or put them away. */
  onOpenCell: (row: TimesheetRow, date: string) => void;
  /** The cell whose entries are showing, by `cellKeyOf`. */
  openCell?: string;
  onAddTask: (meta: CellTaskMeta) => void;
  /** Fill a row's empty past weekdays with its first weekday's hours (#1950). */
  onFillAcross: (row: TimesheetRow) => void;
  /** Rows whose fill-across is in flight; their button is disabled (#1950). */
  fillingTaskIds?: ReadonlySet<string>;
}

/** A group's heading row: a full-width rowheader, so a screen reader announces the group. */
function GroupHeading({ title, note }: { title: string; note?: string }) {
  return (
    <div
      role="row"
      className="flex flex-wrap items-baseline gap-x-3 border-b border-neutral-border/60 bg-neutral-surface-raised/60 px-3 py-1.5 text-xs"
    >
      <span
        role="rowheader"
        className="font-semibold uppercase tracking-wide text-neutral-text-secondary"
      >
        {title}
      </span>
      {note && <span className="text-neutral-text-secondary">{note}</span>}
    </div>
  );
}

function dayOfMonth(iso: string): number {
  return Number(iso.slice(8, 10));
}

export function TimesheetGrid({
  rows,
  days,
  dayTotals,
  weekTotal,
  existingTaskIds,
  submitted,
  approved = false,
  cellErrors,
  unanswered = {},
  onUnanswered,
  onCellSave,
  onOpenCell,
  openCell,
  onAddTask,
  onFillAcross,
  fillingTaskIds = EMPTY_IDS,
}: TimesheetGridProps) {
  const { project, nonProject, jira } = groupRows(rows);
  const grouped = nonProject.length > 0 || jira.length > 0;
  const renderRow = (row: TimesheetRow) => {
    const rowTotal = rowTotalMinutes(row);
    const nonProjectKind =
      row.category !== undefined && row.category !== 'task' ? row.category : null;
    return (
      <div
        key={rowKeyOf(row)}
        role="row"
        className="grid items-stretch border-b border-neutral-border/60 last:border-b-0 hover:bg-neutral-surface-raised/40"
        style={{ gridTemplateColumns: GRID_COLS }}
      >
        <div role="rowheader" className="flex min-w-0 items-center gap-2 px-3 py-1.5">
          <div className="min-w-0 flex-1">
            <div className="truncate font-medium text-neutral-text-primary" title={row.taskName}>
              <span className="tppm-mono text-xs text-neutral-text-secondary">
                {row.taskShortId}
              </span>{' '}
              {row.taskName}
            </div>
            <div className="truncate text-xs text-neutral-text-secondary" title={row.projectName}>
              {row.external
                ? 'in Jira'
                : isTasklessRow(row)
                  ? 'No task'
                  : nonProjectKind !== null
                    ? NON_PROJECT_LABEL[nonProjectKind]
                    : row.projectName}
            </div>
            {nonProjectKind === null &&
              days.map((d, i) => {
                const both = inBothPlaces(cellAt(row, d.date).entries);
                return both ? (
                  <AlsoInJira
                    key={d.date}
                    day={`${WEEKDAY_LABELS[i]} ${dayOfMonth(d.date)}`}
                    minutes={both.jira}
                    onReview={() => onOpenCell(row, d.date)}
                  />
                ) : null;
              })}
          </div>
          {!submitted && fillAcrossWrites(row, days).length > 0 && (
            <button
              type="button"
              onClick={() => onFillAcross(row)}
              disabled={fillingTaskIds.has(rowKeyOf(row))}
              aria-label={`Fill across the week for ${row.taskShortId} ${row.taskName}`}
              // not a placeholder (rule 122 scope): disabled while the request is pending
              className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-control px-2 text-xs text-brand-primary hover:underline focus:outline-none focus:ring-2 focus:ring-brand-primary disabled:cursor-not-allowed disabled:opacity-50"
            >
              Fill across
            </button>
          )}
        </div>
        {days.map((d, i) => {
          const cell = cellAt(row, d.date);
          const key = cellKeyOf(row, d.date);
          const only = cell.entries.length === 1 ? cell.entries[0] : undefined;
          return (
            <TimesheetCell
              key={d.date}
              cellKey={key}
              minutes={cell.minutes}
              editable={cell.editable && !submitted && !row.external}
              entryCount={cell.entries.length}
              isWeekend={d.isWeekend}
              isToday={d.isToday}
              isFuture={d.isFuture}
              // Only an approved week is a server-enforced lock (#2174).
              readOnlyReason={approved ? 'approved' : submitted ? 'submitted' : undefined}
              onOpenList={cellOpensList(cell) ? () => onOpenCell(row, d.date) : undefined}
              listOpen={openCell === key}
              editedNote={(only && editedNote(only)) ?? undefined}
              jiraMinutes={jiraMinutes(cell.entries)}
              ariaLabel={`${row.taskShortId} ${row.taskName}, ${WEEKDAY_LABELS[i]} ${dayOfMonth(d.date)}`}
              errorText={cellErrors[key]}
              onSave={(minutes) => onCellSave(row, d.date, minutes)}
              unansweredText={unanswered[key]?.text}
              onUnanswered={(text) => onUnanswered?.(row, d.date, text)}
            />
          );
        })}
        <div
          role="gridcell"
          className="flex items-center justify-end px-2 py-1.5 tabular-nums font-medium text-neutral-text-primary"
        >
          {rowTotal > 0 ? formatMinutesAsHm(rowTotal) : '—'}
        </div>
      </div>
    );
  };
  return (
    <div className="overflow-x-auto rounded-card border border-neutral-border bg-neutral-surface">
      <div role="grid" aria-label="Weekly timesheet" className="min-w-[50rem] text-sm">
        {/* Header */}
        <div
          role="row"
          className="grid items-center border-b border-neutral-border bg-neutral-surface-raised text-xs font-medium uppercase tracking-wide text-neutral-text-secondary"
          style={{ gridTemplateColumns: GRID_COLS }}
        >
          <div role="columnheader" className="px-3 py-2">
            Task
          </div>
          {days.map((d, i) => (
            <div
              key={d.date}
              role="columnheader"
              aria-label={`${WEEKDAY_LABELS[i]} ${dayOfMonth(d.date)}`}
              className={`px-2 py-2 text-right ${d.isWeekend ? 'bg-neutral-surface-sunken' : ''} ${
                d.isToday ? 'text-brand-primary' : ''
              }`}
            >
              <span className="block">{WEEKDAY_LABELS[i]}</span>
              <span className="block tabular-nums text-neutral-text-primary">
                {dayOfMonth(d.date)}
              </span>
            </div>
          ))}
          <div role="columnheader" className="px-2 py-2 text-right">
            Total
          </div>
        </div>

        {/* Task rows: projects, then Non-project (PTO, Admin, Training). The group headings
            only render once a Non-project row exists, so a project-only week is unchanged. */}
        {grouped && <GroupHeading title="Projects" />}
        {project.map(renderRow)}
        {nonProject.length > 0 && (
          <GroupHeading
            title="Non-project"
            note="Not costed to a project; PTO excluded from cost."
          />
        )}
        {nonProject.map(renderRow)}
        {jira.length > 0 && <GroupHeading title="Jira" note="No matching task. Read-only." />}
        {jira.map(renderRow)}

        {/* Daily totals footer */}
        <div
          role="row"
          className="grid items-center border-t border-neutral-border bg-neutral-surface-raised text-xs font-medium"
          style={{ gridTemplateColumns: GRID_COLS }}
        >
          <div
            role="rowheader"
            className="px-3 py-2 uppercase tracking-wide text-neutral-text-secondary"
          >
            Daily total
          </div>
          {days.map((d) => {
            const total = dayTotals[d.date] ?? 0;
            const over = isOverDaily(total);
            const flagged = isOverFlag(total);
            return (
              <div
                key={d.date}
                role="gridcell"
                aria-label={
                  flagged
                    ? `${WEEKDAY_LABELS[d.weekday]} total ${formatMinutesAsHm(total)}, over 8 hours, over 10 hours: check`
                    : over
                      ? `${WEEKDAY_LABELS[d.weekday]} total ${formatMinutesAsHm(total)}, over 8 hours`
                      : `${WEEKDAY_LABELS[d.weekday]} total ${formatMinutesAsHm(total)}`
                }
                data-flagged={flagged ? 'true' : undefined}
                className={`px-2 py-2 text-right tabular-nums ${d.isWeekend ? 'bg-neutral-surface-sunken' : ''} ${
                  over ? 'text-semantic-at-risk font-semibold' : 'text-neutral-text-primary'
                } ${flagged ? 'outline outline-2 -outline-offset-2 outline-semantic-at-risk' : ''}`}
              >
                {flagged && <span aria-hidden="true">◆ </span>}
                {total > 0 ? formatMinutesAsHm(total) : '—'}
              </div>
            );
          })}
          <div
            role="gridcell"
            aria-label={`Week total ${formatMinutesAsHm(weekTotal)}`}
            className="px-2 py-2 text-right tabular-nums font-semibold text-neutral-text-primary"
          >
            {formatMinutesAsHm(weekTotal)}
          </div>
        </div>
      </div>

      {/* Add-task row — hidden once the week is submitted (read-only), and renders nothing
          when every candidate is already a row (#4766). */}
      {!submitted && <AddTaskRow existingTaskIds={existingTaskIds} onAdd={onAddTask} />}
      {!submitted && <AddNonProjectRow rows={rows} onAdd={onAddTask} />}
    </div>
  );
}
