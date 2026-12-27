import { useCallback, useRef, useState } from 'react';
import { CardPopoverLogTime } from '@/features/board/BoardCardPopover/CardPopoverLogTime';
import { useDemoMode } from '@/hooks/useDemoMode';
import { useProject } from '@/hooks/useProject';
import { useScheduleTasks } from '@/hooks/useScheduleTasks';
import type { DrawerSectionProps } from '@/lib/widget-registry';
import { DEMO_DISABLED_NOTE } from '@/lib/demoReadOnly';

/**
 * "Log time" on the task focus view and drawer (#1669). The form is the board
 * card's, so there is one write path for time entries. Registration gates the
 * section on the server's `can_log_time` verdict; the read-only demo disables the
 * button up front rather than letting the write 403.
 */
export function LogTimeSection({ taskId, projectId }: DrawerSectionProps) {
  const { tasks } = useScheduleTasks(projectId);
  const task = tasks?.find((t) => t.id === taskId);
  const { data: project } = useProject(projectId);
  const { isDemoReadOnly } = useDemoMode();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const collapse = useCallback(() => {
    setOpen(false);
    // The form unmounts; return focus to the trigger rather than <body>.
    requestAnimationFrame(() => triggerRef.current?.focus());
  }, []);

  if (!task) return null;

  return (
    <div className="flex flex-col gap-2">
      <button
        ref={triggerRef}
        type="button"
        aria-expanded={open}
        disabled={isDemoReadOnly}
        title={isDemoReadOnly ? DEMO_DISABLED_NOTE : undefined}
        onClick={() => setOpen((v) => !v)}
        // not a placeholder (rule 122 scope): disabled without permission to edit
        className="self-start h-11 md:h-8 px-3 rounded-control border border-neutral-border text-sm font-medium text-neutral-text-primary hover:bg-neutral-surface-raised focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1 disabled:opacity-50 disabled:cursor-not-allowed"
      >
        Log hours
      </button>
      {isDemoReadOnly && (
        <p className="text-xs text-neutral-text-secondary">{DEMO_DISABLED_NOTE}</p>
      )}
      {open && !isDemoReadOnly && (
        <CardPopoverLogTime
          // Remount per task so typed hours never carry over to another one.
          key={taskId}
          taskId={taskId}
          taskName={task.name}
          taskShortId={task.qualifiedId ?? task.shortIdDisplay ?? ''}
          projectId={projectId}
          projectName={project?.name ?? ''}
          onLogged={collapse}
          onCancel={collapse}
        />
      )}
    </div>
  );
}
