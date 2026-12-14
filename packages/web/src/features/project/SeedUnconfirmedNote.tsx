/**
 * The seeded-plan caveat on the Overview (#3086): template rows nobody has owned
 * or confirmed, so a status update is not written off stub dates. Counts are the
 * server's; non-blocking, and gone once the rows are worked.
 */
import { Link } from 'react-router';

interface Props {
  projectId: string;
  unownedTasks: number | undefined;
  unconfirmedMilestones: number | undefined;
}

export function SeedUnconfirmedNote({
  projectId,
  unownedTasks = 0,
  unconfirmedMilestones = 0,
}: Props) {
  const parts = [
    unownedTasks > 0 &&
      `${unownedTasks} ${unownedTasks === 1 ? 'task has' : 'tasks have'} no owner`,
    unconfirmedMilestones > 0 &&
      `${unconfirmedMilestones} ${unconfirmedMilestones === 1 ? 'milestone is' : 'milestones are'} unconfirmed`,
  ].filter(Boolean);
  if (parts.length === 0) return null;
  return (
    <p
      role="note"
      data-testid="seed-unconfirmed-note"
      className="rounded-card border border-neutral-border bg-neutral-surface-raised px-3 py-2 text-xs text-neutral-text-secondary"
    >
      <span aria-hidden="true">◇ </span>
      Still as the template wrote it: {parts.join(' and ')}.{' '}
      <Link
        to={`/projects/${projectId}/schedule`}
        className="font-semibold text-brand-primary underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary rounded-control"
      >
        Review in Schedule
      </Link>
    </p>
  );
}
