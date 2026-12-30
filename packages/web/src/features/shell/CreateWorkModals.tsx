import { useNavigate } from 'react-router';
import { ImportProjectModal } from '@/components/import/ImportProjectModal';
import { useCapabilities } from '@/features/capabilities/useCapabilities';
import { NewProgramModal } from '@/features/programs/NewProgramModal';
import { reachablePath } from '@/lib/capabilities';
import { createdProjectDestination } from './createdProjectDestination';
import { NewProjectModal } from './NewProjectModal';

export type WorkCreateDialog = 'project' | 'program' | 'import';

interface Props {
  /** The open dialog, or null for none. */
  dialog: WorkCreateDialog | null;
  /** Which of NewProjectModal's two create actions is primary (#2710). */
  importFirst?: boolean;
  onClose: () => void;
  /** Runs after a successful create, before navigating (v1 closes the mobile drawer). */
  onCreated?: () => void;
}

/**
 * The New project / New program / Import a project dialogs and where each lands.
 *
 * One place for the v1 rail and the shell v2 Work page, so the two entry points
 * cannot send the same create somewhere different. None of the three is gated on
 * a role here: the server decides who may create, and each dialog shows its
 * refusal.
 */
export function CreateWorkModals({ dialog, importFirst = false, onClose, onCreated }: Props) {
  const navigate = useNavigate();
  const { isPathOff } = useCapabilities();
  const finish = (to: string) => {
    onClose();
    onCreated?.();
    void navigate(to);
  };

  if (dialog === 'project') {
    return (
      <NewProjectModal
        importFirst={importFirst}
        onClose={onClose}
        // Centralized in `createdProjectDestination` (#2710, #2731, #2734) — see
        // that module for the CSV-import, seeded-schedule and agile-backlog
        // landing rationale.
        onCreated={(projectId, intent) =>
          finish(reachablePath(createdProjectDestination(projectId, intent), isPathOff))
        }
      />
    );
  }
  if (dialog === 'program') {
    return (
      <NewProgramModal
        onClose={onClose}
        onCreated={(programId) => finish(`/programs/${programId}/projects`)}
      />
    );
  }
  if (dialog === 'import') {
    return (
      <ImportProjectModal
        onClose={onClose}
        onCreated={(projectId) => finish(`/projects/${projectId}/overview`)}
        // A native TruePPM seed re-materializes as a whole program (ADR-0222);
        // land on its overview, not a single project.
        onProgramImported={(programId) => finish(`/programs/${programId}/overview`)}
      />
    );
  }
  return null;
}
