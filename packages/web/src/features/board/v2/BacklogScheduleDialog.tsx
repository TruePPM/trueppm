import { useRef } from 'react';
import { ScheduleTaskDialog } from '@/features/schedule/ScheduleTaskDialog';
import type { ApiSprint, Task } from '@/types';
import { promoteSprintTarget } from '../sprintAssign';

/** The backlog card "Schedule…" was opened on, and where focus goes when it closes. */
export interface ScheduleRequest {
  task: Task;
  trigger: HTMLElement;
  /** Takes focus when the card, and so its trigger, has left the backlog. */
  next: HTMLElement | null | undefined;
}

/** The "Schedule…" dialog for a backlog card, and the live region it writes its result to. */
export function BacklogScheduleDialog({
  request,
  projectId,
  sprint,
  onClose,
}: {
  request: ScheduleRequest | null;
  projectId: string | null;
  sprint: ApiSprint | null;
  onClose: () => void;
}) {
  const live = useRef<HTMLDivElement>(null);
  return (
    <>
      {/* The dialog sets this text itself, so React renders nothing inside. */}
      <div ref={live} aria-live="polite" className="sr-only" data-testid="board2-schedule-live" />
      {request && projectId && (
        <ScheduleTaskDialog
          task={request.task}
          projectId={projectId}
          ariaLiveRef={live}
          assignSprint={promoteSprintTarget(sprint, request.task)}
          onClose={() => {
            onClose();
            (request.trigger.isConnected ? request.trigger : request.next)?.focus();
          }}
        />
      )}
    </>
  );
}
