import { KindTile } from '@/features/resources/KindTile';
import { tileKind } from '@/features/resources/resourceKind';
import { useId } from 'react';
import { Link } from 'react-router';
import type {
  PeopleLoadWeek,
  PeopleLoadWeekBooking,
  PeopleLoadWeekProject,
  PeopleLoadWeekTask,
  ResourceKind,
} from '@/api/types';
import { CloseIcon } from '@/components/Icons';
import { LoadingSkeleton } from '@/components/LoadingSkeleton';
import { OverallocBadge } from '@/components/Overalloc';
import { QueryErrorState } from '@/components/QueryErrorState';
import { FOCUS_RING } from '@/components/page2/classes';
import { TYPE } from '@/components/page2/typeScale';
import { formatDateRange, statusLabel } from '@/features/resource/HeatmapCellDrawer';
import { taskDeepLinkPath } from '@/features/shell/lensOrder';
import { useCurrentUser } from '@/hooks/useCurrentUser';
import { useFocusTrap } from '@/hooks/useFocusTrap';
import { usePeopleLoadWeek } from '@/hooks/usePeopleLoad';
import { fmtUtcShort } from '@/lib/formatUtcDate';
import { refSegment } from '@/lib/refPath';
import { loadMarks } from './loadMarks';

export interface PersonWeekDrawerProps {
  resourceId: string;
  name: string;
  initials: string;
  resourceKind?: ResourceKind;
  /** The Monday of the opened week, YYYY-MM-DD. */
  weekStart: string;
  /** The program the grid was narrowed to, so the list explains the same number. */
  programId: string | null;
  /** The grid's own sentence about withheld projects, repeated here. Nothing else is said of them. */
  withheld: string | null;
  onClose: () => void;
}

/** "1 day", "2.5 days". The server rounds to hundredths of a day. */
const days = (n: number) => `${n} ${n === 1 ? 'day' : 'days'}`;

/**
 * The projects, bookings and tasks behind one cell of the People heat map: a right panel, or a
 * bottom sheet on a phone. Every figure is the server's
 * (`GET /me/people-load/{resource_id}/`), which lists only projects the grid counts.
 * It is read when the drawer opens. `useFocusTrap` returns focus to the cell on close.
 */
export function PersonWeekDrawer({
  resourceId,
  name,
  initials,
  resourceKind,
  weekStart,
  programId,
  withheld,
  onClose,
}: PersonWeekDrawerProps) {
  const titleId = useId();
  const { data, isError, error, refetch, status } = usePeopleLoadWeek(
    resourceId,
    weekStart,
    programId,
  );
  // Keyed on the read's state: Retry unmounts under the focus it holds (rule 245).
  const trapRef = useFocusTrap<HTMLDivElement>(true, onClose, status);

  return (
    <div className="fixed inset-0 z-[60] flex justify-end max-md:items-end">
      <div
        aria-hidden="true"
        data-testid="person-week-scrim"
        className="absolute inset-0 bg-neutral-overlay motion-safe:animate-scrim-fade"
        onPointerDown={onClose}
      />
      <div
        ref={trapRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className="relative flex h-full w-full max-w-[480px] flex-col border-l border-p1-hairline-strong bg-p1-surface-1 focus:outline-none focus:ring-2 focus:ring-inset focus:ring-p1-focus max-md:h-auto max-md:max-h-[85vh] max-md:max-w-none max-md:rounded-t-card max-md:border-l-0 max-md:border-t"
      >
        <header className="flex shrink-0 items-center gap-3 border-b border-p1-hairline px-4 py-3">
          {tileKind(resourceKind) ? (
            <KindTile kind={resourceKind} size={36} />
          ) : (
            <span
              aria-hidden="true"
              className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-p1-surface-2 text-xs font-semibold text-p1-text-2"
            >
              {initials}
            </span>
          )}
          <h2 id={titleId} className="min-w-0 flex-1">
            <span className={`block truncate ${TYPE.section} text-p1-text-1`}>{name}</span>
            <span className={`block ${TYPE.meta} text-p1-text-2`}>
              Week of {fmtUtcShort(weekStart)}
            </span>
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className={`inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-p1-text-2 hover:bg-p1-surface-2 ${FOCUS_RING}`}
          >
            <CloseIcon aria-hidden="true" />
          </button>
        </header>
        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 py-3 max-md:pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          {isError ? (
            <QueryErrorState
              variant="inline"
              message="Couldn't load this week's tasks."
              error={error}
              onRetry={() => void refetch()}
            />
          ) : data ? (
            <WeekBody week={data} />
          ) : (
            <LoadingSkeleton label="Loading this week's tasks…" variant="rows" rows={4} />
          )}
          {withheld && <p className={`m-0 ${TYPE.meta} text-p1-text-2`}>{withheld}</p>}
        </div>
      </div>
    </div>
  );
}

function WeekBody({ week }: { week: PeopleLoadWeek }) {
  const { cell } = week;
  const listed = week.projects.reduce((n, p) => n + p.tasks.length, 0);
  const figure = cell.load_pct === null ? 'No capacity' : `${cell.load_pct}%`;
  return (
    <>
      <p className={`m-0 flex flex-wrap items-center gap-2 ${TYPE.body} text-p1-text-1`}>
        {cell.overallocated ? (
          <OverallocBadge value={figure} />
        ) : (
          <span className="font-semibold tabular-nums">{figure}</span>
        )}
        <span>
          {days(week.booked_days)} of load, {days(week.capacity_days)} available
        </span>
        {cell.overallocated && <span className="sr-only">Over-allocated</span>}
      </p>
      {loadMarks(cell).busiestDayOver && (
        <p className={`m-0 ${TYPE.body} text-p1-text-1`}>
          <span aria-hidden="true">△ </span>
          Over capacity on its busiest day, though not for the week as a whole. The booking check
          judges a week by its busiest day.
        </p>
      )}
      {week.projects.length === 0 ? (
        <p className={`m-0 ${TYPE.body} text-p1-text-2`}>
          No bookings or tasks this week on the projects this view counts.
        </p>
      ) : (
        week.projects.map((p) => <ProjectSection key={p.id} project={p} />)
      )}
      {week.task_count > listed && (
        <p className={`m-0 ${TYPE.meta} text-p1-text-2`}>
          Showing the {listed} largest of {week.task_count} tasks. The totals count them all.
        </p>
      )}
    </>
  );
}

function ProjectSection({ project }: { project: PeopleLoadWeekProject }) {
  const headingId = useId();
  const { user } = useCurrentUser();
  const lens = user?.role_context ?? 'unified';
  return (
    <section aria-labelledby={headingId}>
      <div className="flex items-baseline justify-between gap-3 border-b border-p1-hairline pb-1">
        <h3 id={headingId} className={`m-0 min-w-0 break-words ${TYPE.section} text-p1-text-1`}>
          {project.name}
        </h3>
        <span className={`shrink-0 ${TYPE.meta} tabular-nums text-p1-text-2`}>
          {days(project.booked_days)}
        </span>
      </div>
      <ul className="m-0 list-none divide-y divide-p1-hairline p-0">
        {project.booking && (
          <li className="flex min-h-[44px] flex-col gap-0.5 py-2">
            <span className={`${TYPE.body} text-p1-text-1`}>
              Booked at {project.booking.share_pct}%
            </span>
            <span className={`${TYPE.meta} tabular-nums text-p1-text-2`}>
              {bookingMath(project.booking, project.task_count)}
            </span>
            <span className={`${TYPE.meta} text-p1-text-2`}>
              {formatDateRange(project.booking.start, project.booking.end)}
            </span>
          </li>
        )}
        {project.tasks.map((t) => (
          <li key={t.id} className="relative flex min-h-[44px] flex-col gap-0.5 py-2">
            <Link
              to={taskDeepLinkPath(encodeURIComponent(refSegment(project)), t.id, lens)}
              // Stretched over the row, so the target is the whole row (rule 5).
              className={`min-w-0 max-w-full self-start break-words rounded after:absolute after:inset-0 ${TYPE.body} text-p1-text-1 underline decoration-p1-hairline-strong underline-offset-2 hover:decoration-current ${FOCUS_RING}`}
            >
              {t.name}
            </Link>
            <span className={`${TYPE.meta} tabular-nums text-p1-text-2`}>{taskMath(t)}</span>
            <span className={`${TYPE.meta} text-p1-text-2`}>
              {statusLabel(t.status)} · {formatDateRange(t.start, t.finish)}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** What the booking adds to the week. Tasks use a booking up; they do not add to it. */
function bookingMath(booking: PeopleLoadWeekBooking, taskCount: number): string {
  if (taskCount === 0) return `${days(booking.added_days)}, with no task behind it yet`;
  if (booking.added_days === 0) return 'The tasks below use it up, so it adds nothing';
  return `${days(booking.added_days)} more than the tasks below`;
}

/** How the task reaches its days: its units on each working day, or the full-time estimate. */
function taskMath(t: PeopleLoadWeekTask): string {
  if (t.is_estimate) {
    return `≈ ${days(t.booked_days)}: counted as full time, because it has an assignee but no resource assignment`;
  }
  return `${days(t.booked_days)}: ${t.units} units on ${t.working_days} working ${t.working_days === 1 ? 'day' : 'days'}`;
}
