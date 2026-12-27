import { useState } from 'react';
import { TrashIcon } from '@/components/Icons';
import { BuildModeRowMenu } from '@/features/schedule/buildMode/BuildModeRowMenu';
import { useTaskDelete } from './useTaskDelete';

interface TaskActionsMenuProps {
  taskName: string;
  onDelete: () => void;
  className?: string;
}

/** The ⋯ on one task: a card, the drawer, the task page. Holds Delete. */
export function TaskActionsMenu({ taskName, onDelete, className = '' }: TaskActionsMenuProps) {
  const [anchor, setAnchor] = useState<{ x: number; y: number } | null>(null);
  return (
    <>
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={anchor !== null}
        aria-label={`Actions for ${taskName || 'untitled task'}`}
        onClick={(e) => {
          e.stopPropagation();
          const rect = e.currentTarget.getBoundingClientRect();
          setAnchor({ x: rect.left, y: rect.bottom });
        }}
        className={`flex items-center justify-center rounded-control text-neutral-text-secondary hover:bg-neutral-surface-raised hover:text-neutral-text-primary focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1 ${className}`}
      >
        <span aria-hidden="true">⋯</span>
      </button>
      <BuildModeRowMenu
        anchor={anchor}
        onClose={() => setAnchor(null)}
        items={[
          {
            key: 'delete',
            label: 'Delete',
            icon: <TrashIcon className="h-4 w-4" aria-hidden="true" />,
            hint: 'Del',
            destructive: true,
            onSelect: onDelete,
          },
        ]}
      />
    </>
  );
}

interface TaskDeleteMenuProps {
  task: { id: string; name: string };
  projectId: string | null;
  /** Leave the surface showing the task. Runs before the delete is sent. */
  onLeave: () => void;
  /** Ask first: calls `proceed` only if leaving the surface is still wanted. */
  gate?: (proceed: () => void) => void;
  className?: string;
}

/** The same menu for a surface that shows one task and goes away with it. */
export function TaskDeleteMenu({ task, projectId, onLeave, gate, className }: TaskDeleteMenuProps) {
  const { deleteTasks } = useTaskDelete(projectId);
  return (
    <TaskActionsMenu
      taskName={task.name}
      className={className}
      onDelete={() => {
        const proceed = () => {
          onLeave();
          deleteTasks([task]);
        };
        if (gate) gate(proceed);
        else proceed();
      }}
    />
  );
}
