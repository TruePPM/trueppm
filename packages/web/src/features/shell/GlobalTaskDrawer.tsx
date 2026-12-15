import { TaskDetailDrawer } from '@/features/schedule/TaskDetailDrawer';
import { useScheduleTasks } from '@/hooks/useScheduleTasks';
import { useTaskDrawerStore } from '@/stores/taskDrawerStore';
import type { Task } from '@/types';

/**
 * The row the drawer should render: the live copy of the opened task from the
 * project's task list, or the opener's snapshot until that list has it.
 *
 * The store holds the `Task` object its opener handed it, and nothing writes the
 * store again while the drawer is open. Rendering that object directly froze every
 * value the drawer reads off the row at the moment it opened: reassigning the task
 * in the drawer's own Assignees section rewrote the assignments and refetched the
 * task list, yet the At a glance Owner kept the previous person because it read the
 * frozen row (#5354). The Schedule- and Board-hosted drawers never had this bug —
 * their hosts look the row up in the live list on every render — so this does the
 * same here.
 */
export function resolveLiveTask(snapshot: Task, liveTasks: readonly Task[] | undefined): Task {
  return liveTasks?.find((t) => t.id === snapshot.id) ?? snapshot;
}

/**
 * App-wide host for the task-detail drawer opened from the ⌘K palette (ADR-0138,
 * issue 647). Mounted once in `AppShell`; renders the existing `TaskDetailDrawer`
 * driven by `taskDrawerStore` so a power user can open a task and edit it inline
 * from any route, without navigating to the Gantt.
 *
 * Renders nothing until the palette sets a task — so its hooks (and the drawer's)
 * stay inert on every page until the feature is actually used.
 */
export function GlobalTaskDrawer() {
  const task = useTaskDrawerStore((s) => s.task);
  const projectId = useTaskDrawerStore((s) => s.projectId);
  const close = useTaskDrawerStore((s) => s.close);
  // Disabled while closed, so the read stays inert on routes that never open it.
  // A non-bootstrap caller never receives slim rows (#3382), so the live row can
  // replace the snapshot without dropping notes or estimates.
  const { tasks: liveTasks } = useScheduleTasks(projectId ?? undefined, {
    enabled: task !== null && projectId !== null,
  });

  if (!task || !projectId) return null;

  return (
    <TaskDetailDrawer
      task={resolveLiveTask(task, liveTasks)}
      projectId={projectId}
      onClose={close}
    />
  );
}
