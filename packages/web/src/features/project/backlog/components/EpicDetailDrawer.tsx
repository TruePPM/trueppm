/**
 * Epic-detail grooming drawer (issue 1346).
 *
 * Opens from an epic header on the Product Backlog as a right-side slide-in (480px) on
 * desktop and a bottom sheet on mobile (web-rule 89), the same chrome as
 * {@link StoryDetailDrawer}. An epic is a grouping Task excluded from scheduling, so the
 * drawer exposes only its name and description. Each saves when the user leaves it
 * (web-rule 501); there is no Save bar and closing never asks. The drawer is opened only
 * for a backlog manager (`epic.canEdit`); the server is the real gate, and its refusal
 * shows on the field.
 */

import { TaskSaveReadout } from '@/components/FieldWrite/TaskSaveReadout';
import { CloseIcon } from '@/components/Icons';
import { TaskDeleteMenu } from '@/features/taskDelete/TaskActionsMenu';
import { useUpdateTask } from '@/hooks/useTaskMutations';
import type { Task } from '@/types';
import { IdentityFields } from './IdentityFields';
import { TypeBadge } from './TypeBadge';
import { useBacklogDrawer } from './useBacklogDrawer';

interface EpicDetailDrawerProps {
  projectId: string;
  epic: Task;
  onClose: () => void;
}

export function EpicDetailDrawer({ projectId, epic, onClose }: EpicDetailDrawerProps) {
  const { mutate } = useUpdateTask();
  const { isMobile, trapRef, closeRef } = useBacklogDrawer({ onClose });

  return (
    <>
      {/* Mobile backdrop only — desktop drawer is non-modal, the list stays usable. */}
      <div className="fixed inset-0 z-40 bg-black/30 md:hidden" aria-hidden onClick={onClose} />
      {/* focus-trap-ok: useBacklogDrawer runs useFocusTrap and returns trapRef. */}
      <div
        ref={trapRef}
        role="dialog"
        aria-modal={isMobile}
        aria-label={epic.name || 'Epic detail'}
        tabIndex={-1}
        className="fixed inset-x-0 bottom-0 z-50 flex h-[85vh] flex-col rounded-t-card border-t border-neutral-border bg-neutral-surface md:absolute md:inset-y-0 md:left-auto md:right-0 md:h-full md:w-[480px] md:rounded-none md:border-l md:border-t-0 focus:outline-none"
      >
        {/* Mobile drag-handle affordance. */}
        <div
          className="mx-auto mt-2 h-1 w-8 shrink-0 rounded-full bg-neutral-border md:hidden"
          aria-hidden
        />

        {/* Header */}
        <header className="flex h-14 shrink-0 items-center gap-2 border-b border-neutral-border px-4">
          <TypeBadge type="epic" />
          {(epic.qualifiedId ?? epic.shortIdDisplay) && (
            <span className="tppm-mono text-xs text-neutral-text-secondary">
              {epic.qualifiedId ?? epic.shortIdDisplay}
            </span>
          )}
          <div className="flex-1" />
          <TaskSaveReadout taskId={epic.id} />
          {epic.canDelete === true && (
            <TaskDeleteMenu
              task={epic}
              projectId={projectId}
              onLeave={onClose}
              className="h-11 w-11"
            />
          )}
          <button
            ref={closeRef}
            type="button"
            onClick={onClose}
            aria-label="Close epic detail"
            className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-control text-neutral-text-secondary hover:text-neutral-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1"
          >
            <CloseIcon className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </header>

        {/* Body */}
        <div className="flex flex-1 flex-col gap-5 overflow-y-auto p-4">
          <IdentityFields
            task={epic}
            projectId={projectId}
            mutate={mutate}
            nameLabel="Name"
            noun="Epic"
            rows={6}
            placeholder="What outcome groups these stories?"
          />
        </div>
      </div>
    </>
  );
}
