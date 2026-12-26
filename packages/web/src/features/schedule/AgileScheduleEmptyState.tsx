import { useNavigate } from 'react-router';
import { Button } from '@/components/Button';
import { EmptyState } from '@/components/EmptyState';
import { CalendarIcon } from '@/components/Icons';

export interface AgileScheduleEmptyStateProps {
  /** Both links route relative to this — inert while it is absent. */
  projectId: string | null | undefined;
  /** The workspace's iteration noun, plural ("Sprints"). */
  iterationPlural: string;
}

/**
 * Empty Schedule on an Agile project. Shell v2's Plan tab offers Schedule on every
 * project (ADR-1298), so this must not say the view is outside the workflow: it says
 * there is nothing to draw yet and points at where agile work is planned.
 */
export function AgileScheduleEmptyState({
  projectId,
  iterationPlural,
}: AgileScheduleEmptyStateProps) {
  const navigate = useNavigate();
  const go = (view: string) => projectId && void navigate(`/projects/${projectId}/${view}`);
  return (
    <EmptyState
      className="h-full bg-neutral-surface"
      icon={CalendarIcon}
      title="No dated work to show yet"
      description={`Work appears on the schedule once it has dates. Plan it in the Grid or in ${iterationPlural}.`}
      action={
        <>
          <Button variant="primary" onClick={() => go('grid')}>
            Go to Grid
          </Button>
          <Button variant="secondary" onClick={() => go('sprints')}>
            Go to {iterationPlural}
          </Button>
        </>
      }
    />
  );
}
