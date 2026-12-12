/**
 * Phone layout of the weekly timesheet (#1949): one day at a time, one hours field per task.
 *
 * The seven-column grid needs ~50rem, so on a phone it collapses to the selected day's task
 * list. It deliberately reuses `TimesheetCell` so the read-only reasons (multi-entry,
 * submitted, future date), inline server rejections and the hours shorthand parser behave
 * exactly as they do in the grid; only the layout differs.
 */
import { TimesheetCell } from './TimesheetCell';
import { AddNonProjectRow } from './AddNonProjectRow';
import { AddTaskRow } from './AddTaskRow';
import { formatMinutesAsHm } from '@/lib/parseHours';
import {
  cellAt,
  groupRows,
  isOverDaily,
  isOverFlag,
  NON_PROJECT_LABEL,
  cellKeyOf,
  rowKeyOf,
  type DayColumn,
  type TimesheetRow,
  isTasklessRow,
} from './weekModel';
import type { CellTaskMeta } from '@/hooks/useWeekTimesheet';

const WEEKDAY_LABELS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

interface TimesheetDayListProps {
  rows: TimesheetRow[];
  day: DayColumn;
  dayTotal: number;
  existingTaskIds: Set<string>;
  submitted: boolean;
  /** Approved: read-only with no withdraw (ADR-1495 §3). */
  approved?: boolean;
  cellErrors: Record<string, string>;
  onCellSave: (row: TimesheetRow, date: string, minutes: number) => void;
  onAddTask: (meta: CellTaskMeta) => void;
}

export function TimesheetDayList({
  rows,
  day,
  dayTotal,
  existingTaskIds,
  submitted,
  approved = false,
  cellErrors,
  onCellSave,
  onAddTask,
}: TimesheetDayListProps) {
  const over = isOverDaily(dayTotal);
  const flagged = isOverFlag(dayTotal);
  const { project, nonProject } = groupRows(rows);
  const grouped = nonProject.length > 0;
  const dayLabel = `${WEEKDAY_LABELS[day.weekday]} ${Number(day.date.slice(8, 10))}`;
  const renderRow = (row: TimesheetRow) => {
    const cell = cellAt(row, day.date);
    return (
      <div
        key={rowKeyOf(row)}
        role="row"
        className="grid min-h-[44px] grid-cols-[1fr_5.5rem] items-center gap-2 border-b border-neutral-border/60 px-3 py-1.5"
      >
        <div role="rowheader" className="min-w-0">
          <div className="truncate font-medium text-neutral-text-primary" title={row.taskName}>
            <span className="tppm-mono text-xs text-neutral-text-secondary">{row.taskShortId}</span>{' '}
            {row.taskName}
          </div>
          <div className="truncate text-xs text-neutral-text-secondary">
            {isTasklessRow(row)
              ? 'No task'
              : row.category !== undefined && row.category !== 'task'
                ? NON_PROJECT_LABEL[row.category]
                : row.projectName}
          </div>
        </div>
        <div className="min-h-[44px]">
          <TimesheetCell
            minutes={cell.minutes}
            editable={cell.editable && !submitted}
            entryCount={cell.entries.length}
            isWeekend={day.isWeekend}
            isToday={day.isToday}
            isFuture={day.isFuture}
            readOnlyReason={
              !cell.editable
                ? 'multi-entry'
                : approved
                  ? 'approved'
                  : submitted
                    ? 'submitted'
                    : undefined
            }
            ariaLabel={`${row.taskShortId} ${row.taskName}, ${dayLabel}`}
            errorText={cellErrors[cellKeyOf(row, day.date)]}
            onSave={(minutes) => onCellSave(row, day.date, minutes)}
          />
        </div>
      </div>
    );
  };
  return (
    <div className="rounded-card border border-neutral-border bg-neutral-surface">
      <div role="grid" aria-label={`Timesheet for ${dayLabel}`} className="text-sm">
        {grouped && <GroupHeading title="Projects" />}
        {project.map(renderRow)}
        {grouped && (
          <GroupHeading
            title="Non-project"
            note="Not costed to a project; PTO excluded from cost."
          />
        )}
        {nonProject.map(renderRow)}
        <div
          role="row"
          className="flex items-center justify-between bg-neutral-surface-raised px-3 py-2 text-xs font-medium"
        >
          <span role="rowheader" className="uppercase tracking-wide text-neutral-text-secondary">
            Day total
          </span>
          <span
            role="gridcell"
            aria-label={
              flagged
                ? `${dayLabel} total ${formatMinutesAsHm(dayTotal)}, over 8 hours, over 10 hours: check`
                : over
                  ? `${dayLabel} total ${formatMinutesAsHm(dayTotal)}, over 8 hours`
                  : `${dayLabel} total ${formatMinutesAsHm(dayTotal)}`
            }
            className={`rounded-sm px-1 tabular-nums ${over ? 'font-semibold text-semantic-at-risk' : 'text-neutral-text-primary'} ${
              flagged ? 'outline outline-2 -outline-offset-2 outline-semantic-at-risk' : ''
            }`}
          >
            {flagged && <span aria-hidden="true">◆ </span>}
            {dayTotal > 0 ? formatMinutesAsHm(dayTotal) : '—'}
          </span>
        </div>
      </div>
      {!submitted && <AddTaskRow existingTaskIds={existingTaskIds} onAdd={onAddTask} />}
      {!submitted && <AddNonProjectRow rows={rows} onAdd={onAddTask} />}
    </div>
  );
}

function GroupHeading({ title, note }: { title: string; note?: string }) {
  return (
    <div
      role="row"
      className="flex min-h-[44px] flex-wrap items-center gap-x-3 border-b border-neutral-border/60 bg-neutral-surface-raised/60 px-3 py-1.5 text-xs"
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
