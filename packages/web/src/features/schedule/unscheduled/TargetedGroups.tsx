import type { ApiSprint, Task } from '@/types';
import { UnscheduledTaskRow } from '../UnscheduledTaskRow';
import { formatShortDate } from '../scheduleUtils';

const SUBNOTE: Record<string, string> = {
  PLANNED: 'pending team plan · not scheduled',
  ACTIVE: 'not yet started · not scheduled',
  COMPLETED: 'closed · not scheduled',
  CANCELLED: 'closed · not scheduled',
};

/**
 * Backlog items targeted to a sprint, one read-only group each (#1790). The sprint dates
 * this work, so nothing here can be dragged or given a date.
 */
export function TargetedGroups({
  id,
  groups,
  byId,
}: {
  id: string;
  groups: { sprint: ApiSprint | null; sprintId: string; taskIds: string[] }[];
  byId: ReadonlyMap<string, Task>;
}) {
  return (
    <div
      id={id}
      className="max-h-[240px] min-h-0 shrink overflow-y-auto border-t border-neutral-border"
    >
      {groups.map(({ sprint, sprintId, taskIds }) => {
        const name = sprint?.name ?? 'Sprint';
        const state = sprint ? sprint.state.charAt(0) + sprint.state.slice(1).toLowerCase() : '';
        const n = taskIds.length;
        return (
          <section
            key={sprintId}
            data-sprint-group={sprintId}
            aria-label={`Targeted for ${name}, ${state.toLowerCase()}, read-only, ${n} ${n === 1 ? 'task' : 'tasks'}`}
          >
            <div className="sticky top-0 bg-neutral-surface-sunken px-4 py-1.5">
              <h3 className="text-xs font-semibold uppercase tracking-[.06em] text-neutral-text-secondary">
                Targeted: {name}
                {state && ` · ${state}`}
                {sprint && (
                  <span className="tppm-mono ml-2 font-normal normal-case">
                    {formatShortDate(sprint.start_date)} – {formatShortDate(sprint.finish_date)}
                  </span>
                )}
              </h3>
              {sprint && (
                <span className="text-xs text-neutral-text-secondary">{SUBNOTE[sprint.state]}</span>
              )}
            </div>
            <div role="list">
              {taskIds.map((taskId) => {
                const task = byId.get(taskId);
                return task ? <UnscheduledTaskRow key={taskId} task={task} /> : null;
              })}
            </div>
          </section>
        );
      })}
    </div>
  );
}
