import { TaskTrashDialog } from '@/features/project/TaskTrashDialog';
import { useDeleteSession } from './deleteSession';

/** Trash, openable from a delete toast on any page. Mounted once by each shell. */
export function TaskTrashHost() {
  const projectId = useDeleteSession((s) => s.trashProjectId);
  const close = useDeleteSession((s) => s.closeTrash);
  return projectId ? <TaskTrashDialog projectId={projectId} onClose={close} /> : null;
}
