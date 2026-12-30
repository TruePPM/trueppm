import { useId } from 'react';
import { BottomSheet } from '@/components/ui/BottomSheet';
import { Button } from '@/components/Button';
import { useCurrentUserRole } from '@/hooks/useCurrentUserRole';
import type { Task } from '@/types';
import { TaskScheduleStrip } from '../TaskScheduleStrip';
import { WorkStateFields } from '../sections/OverviewSection';

export interface MobileQuickEditSheetProps {
  task: Task;
  projectId: string;
  onClose: () => void;
  /** The secondary path: the full task drawer, with everything it has always had. */
  onOpenDetails: () => void;
}

/**
 * Phone quick edit for a contributor's own row (#2863): status, progress and duration,
 * each saving on its own, and one button to the full drawer.
 *
 * The fields are the drawer's own components, so every guard and confirm (backlog
 * demotion, progress to 100, a refused date) is the same one, not a copy.
 */
export function MobileQuickEditSheet({
  task,
  projectId,
  onClose,
  onOpenDetails,
}: MobileQuickEditSheetProps) {
  const titleId = useId();
  const { role } = useCurrentUserRole(projectId);
  return (
    <BottomSheet isOpen onClose={onClose} titleId={titleId}>
      <div className="flex flex-col gap-4 px-4 pb-6 pt-2">
        <h2 id={titleId} className="text-base font-semibold text-neutral-text-primary">
          {task.name}
        </h2>
        <WorkStateFields task={task} projectId={projectId} userRole={role} editable />
        <TaskScheduleStrip task={task} projectId={projectId} canEdit />
        <div className="flex gap-2">
          <Button variant="secondary" className="min-h-11 flex-1" onClick={onOpenDetails}>
            Open full details
          </Button>
          <Button className="min-h-11 flex-1" onClick={onClose}>
            Done
          </Button>
        </div>
      </div>
    </BottomSheet>
  );
}
