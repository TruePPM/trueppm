import type { Task } from '@/types';
import { OverallocBadge } from '@/components/Overalloc';
import { NonHumanTile } from '@/components/page2/NonHumanTile';
import { nameWithKind, tileKind } from '@/features/resources/resourceKind';
import { BOOKINGS_NOT_COUNTED } from '@/features/resource/BookingsNotCounted';
import { initials } from './cardFormat';

const AVATAR_CLASS =
  'inline-block px-1 py-px rounded-chip text-xs text-brand-primary bg-brand-primary/10 font-bold';

interface AssigneeChipProps {
  assignee: Task['assignees'][number];
  /** Peak overallocation factor across the task window (>1.0), if any; `Infinity` with no capacity. */
  overFactor: number | undefined;
  isDetailed: boolean;
}

function AssigneeChip({ assignee, overFactor, isDetailed }: AssigneeChipProps) {
  // The overallocation tooltip states the calendar-exception caveat explicitly:
  // the factor is a peak over the task window, not a calendar-aware capacity check.
  const noCapacity = overFactor === Infinity;
  const factorText = noCapacity ? 'No capacity' : `${overFactor?.toFixed(1)}×`;
  const allocationText = noCapacity ? 'assigned with no capacity' : `${factorText} allocated`;
  const tooltip = overFactor
    ? `${nameWithKind(assignee.name, assignee.kind)} — ${allocationText} ` +
      `during this task (calendar exceptions not applied). ${BOOKINGS_NOT_COUNTED}`
    : `${nameWithKind(assignee.name, assignee.kind)} (${Math.round(assignee.units * 100)}%)`;
  const tile = tileKind(assignee.kind);
  const who = nameWithKind(assignee.name, assignee.kind);
  const label = overFactor ? `${who}, overallocated. ${BOOKINGS_NOT_COUNTED}` : who;
  return (
    <span className="relative inline-block" title={tooltip}>
      {tile ? (
        <NonHumanTile kind={tile} label={label} size={22} />
      ) : (
        <span className={AVATAR_CLASS} role="img" aria-label={label}>
          {initials(assignee.name)}
        </span>
      )}
      {overFactor && (
        <>
          <OverallocBadge variant="marker" />
          {isDetailed && <OverallocBadge className="ml-1" value={factorText} />}
        </>
      )}
    </span>
  );
}

interface CardAssigneesProps {
  task: Task;
  isIdea: boolean;
  isDetailed: boolean;
  overallocByResource?: Map<string, number>;
}

/**
 * Assignee initials row. An idea (uncommitted backlog card) shows a dashed "?"
 * placeholder instead — it is deliberately unassigned, not missing data.
 * Detailed density shows every assignee; comfortable caps at 3 plus a +N pill.
 */
export function CardAssignees({
  task,
  isIdea,
  isDetailed,
  overallocByResource,
}: CardAssigneesProps) {
  if (isIdea) {
    return (
      <span
        role="img"
        className="inline-block w-5 h-5 rounded-full border border-dashed border-neutral-border
                  flex items-center justify-center text-xs text-neutral-text-secondary"
        aria-label="Unassigned"
      >
        ?
      </span>
    );
  }
  const visible = isDetailed ? task.assignees : task.assignees.slice(0, 3);
  const hiddenCount = isDetailed ? 0 : Math.max(0, task.assignees.length - 3);
  return (
    <>
      {visible.map((a) => (
        <AssigneeChip
          key={a.resourceId}
          assignee={a}
          overFactor={overallocByResource?.get(a.resourceId)}
          isDetailed={isDetailed}
        />
      ))}
      {hiddenCount > 0 && (
        <>
          <span className={AVATAR_CLASS} aria-hidden="true">
            +{hiddenCount}
          </span>
          <span className="sr-only">
            {hiddenCount} more:{' '}
            {task.assignees
              .slice(visible.length)
              .map((a) => nameWithKind(a.name, a.kind))
              .join(', ')}
          </span>
        </>
      )}
    </>
  );
}
