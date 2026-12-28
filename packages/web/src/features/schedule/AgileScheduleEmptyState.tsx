import { useNavigate } from 'react-router';
import { Button } from '@/components/Button';
import { EmptyState } from '@/components/EmptyState';
import { CalendarIcon } from '@/components/Icons';
import { ApplyTemplateOffer, type ApplyTemplateOfferProps } from './ApplyTemplateOffer';

export interface AgileScheduleEmptyStateProps {
  /** Both links route relative to this — inert while it is absent. */
  projectId: string | null | undefined;
  /** The workspace's iteration noun, plural ("Sprints"). */
  iterationPlural: string;
  /** Offers "Apply a template" (#5579). Absent for a reader the server would refuse. */
  templateApply?: ApplyTemplateOfferProps['templateApply'];
}

/**
 * Empty Schedule on an Agile project. Shell v2's Plan tab offers Schedule on every
 * project, so this must not say the view is outside the workflow: it says
 * there is nothing to draw yet and points at where agile work is planned.
 */
export function AgileScheduleEmptyState({
  projectId,
  iterationPlural,
  templateApply,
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
          <Button variant="primary" className="max-md:min-h-11" onClick={() => go('grid')}>
            Go to Grid
          </Button>
          <Button variant="secondary" className="max-md:min-h-11" onClick={() => go('sprints')}>
            Go to {iterationPlural}
          </Button>
          <ApplyTemplateOffer templateApply={templateApply} variant="ghost" />
        </>
      }
    />
  );
}
