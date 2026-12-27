import type { MouseEvent } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import { useVisibleProjectViews } from '@/features/shell/useVisibleProjectViews';
import { segmentAfterRef } from '@/lib/refPath';
import type { Task } from '@/types';
import { requestLeave } from './leaveGuard';

/**
 * "Show in Schedule" / "Show on Board" for the task drawer. A link renders only
 * when its view is one this user can open, is not the view they are on, and can
 * actually show the task: the Board has no card for a summary, an epic or an on-hold
 * task, and a backlog card sits in a band or pane that may be closed.
 */
export function TaskViewLinks({ task, projectId }: { task: Task; projectId: string }) {
  const navigate = useNavigate();
  const current = segmentAfterRef(useLocation().pathname, 'project');
  const { visibleViews, isPending } = useVisibleProjectViews(projectId);
  if (isPending) return null;

  const boardCard =
    !task.isSummary &&
    task.taskType !== 'epic' &&
    task.status !== 'BACKLOG' &&
    task.status !== 'ON_HOLD';
  const links = [
    {
      view: 'schedule',
      label: 'Show in Schedule',
      to: `/projects/${projectId}/schedule#task-${task.id}`,
      shows: true,
    },
    {
      view: 'board',
      label: 'Show on Board',
      // The Board opens scoped to the active sprint, which would leave any other
      // task's card off the page, so the link names the task's own scope.
      to: `/projects/${projectId}/board?task=${task.id}&sprint=${task.sprintId ?? 'none'}`,
      shows: boardCard,
    },
  ].filter((l) => l.shows && l.view !== current && visibleViews.has(l.view));
  if (links.length === 0) return null;

  // Through the drawer's leave guard, so unsaved text is kept or knowingly dropped.
  const go = (to: string) => (event: MouseEvent) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey) return;
    event.preventDefault();
    // Navigate a task later: the guard first closes the drawer, which makes the view it
    // leaves rewrite `?task=` for the route it is on at that moment. Pushed in the same
    // tick, that rewrite lands on the destination and drops its `#task-` hash. Writes later
    // than this, while the next view loads, are stopped by `usePageSearchParams`.
    requestLeave(() => void setTimeout(() => void navigate(to), 0));
  };

  return (
    <div className="flex shrink-0 gap-4 px-4 py-1">
      {links.map((l) => (
        <Link
          key={l.view}
          to={l.to}
          onClick={go(l.to)}
          className="rounded-control text-sm text-brand-primary underline underline-offset-2 hover:no-underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary"
        >
          {l.label}
        </Link>
      ))}
    </div>
  );
}
