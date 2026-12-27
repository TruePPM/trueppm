import { useBaselineDecisionPreview, type ApiCommitmentSource } from '@/hooks/useChangeset';
import { fmtUtcShort } from '@/lib/formatUtcDate';

const SOURCE_WORDS: Record<ApiCommitmentSource, string> = {
  baseline: "the active baseline's finish",
  project_target: "the project's commitment date",
  program_target: "the program's target date",
  none: 'no commitment',
};

const LISTED_MILESTONES = 5;

/**
 * What Take v2 would do, before it is pressed, and the commitment tick (#4813).
 *
 * Every figure is the server's: the preview endpoint runs the same `decide` the POST
 * runs. The line about project health is separate from the tick because an active
 * baseline's finish outranks the stated commitment date (ADR-1464 §1), so taking v2
 * changes what health is measured against even with the tick off. Saying only "the
 * commitment does not move" would hide that.
 */
export function RebaselineImpact({
  projectId,
  moveCommitment,
  onMoveCommitmentChange,
}: {
  projectId: string;
  moveCommitment: boolean;
  onMoveCommitmentChange: (next: boolean) => void;
}) {
  const { data, isError, refetch } = useBaselineDecisionPreview(projectId, moveCommitment);

  if (isError) {
    return (
      <p role="alert" className="mt-2 text-xs text-neutral-text-secondary">
        Couldn&apos;t load what this would change.{' '}
        <button
          type="button"
          className="min-h-11 text-brand-primary underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary md:min-h-0"
          onClick={() => void refetch()}
        >
          Try again
        </button>
      </p>
    );
  }
  if (!data) {
    return <p className="mt-2 text-xs text-neutral-text-secondary">Working out the impact…</p>;
  }

  const { delta_days: delta, measured_against: health, milestones_moved: milestones } = data;
  const target = data.commitment_date_to;
  return (
    <>
      <section aria-label="Impact of a new baseline" className="mt-2 text-xs">
        <h4 className="font-semibold">What this changes</h4>
        <ul className="mt-1 list-disc pl-4">
          <li>
            Baseline finish {data.finish_from ? fmtUtcShort(data.finish_from) : 'not recorded'} →{' '}
            {data.finish_to ? fmtUtcShort(data.finish_to) : 'not computed yet'}
            {delta != null && ` · ${dayDelta(delta)}`}
          </li>
          <li>
            {data.tasks_with_new_dates.count} of {data.tasks_with_new_dates.of} tasks get new dates
          </li>
          {milestones.length === 0 ? (
            <li>No milestones move</li>
          ) : (
            milestones.slice(0, LISTED_MILESTONES).map((m) => (
              <li key={m.id}>
                Milestone {m.name}: {m.from ? fmtUtcShort(m.from) : 'no date'} →{' '}
                {m.to ? fmtUtcShort(m.to) : 'no date'}
              </li>
            ))
          )}
          {milestones.length > LISTED_MILESTONES && (
            <li>{milestones.length - LISTED_MILESTONES} more milestones move</li>
          )}
          <li>
            {data.commitment_moves && target
              ? `Commitment date moves to ${fmtUtcShort(target)}`
              : `Commitment date stays ${
                  data.commitment_date_from ? fmtUtcShort(data.commitment_date_from) : 'not set'
                }`}
          </li>
          {health.date_to && health.date_to !== health.date_from && (
            <li>
              Project health will read P80 against {SOURCE_WORDS[health.source_to]},{' '}
              {fmtUtcShort(health.date_to)}
              {health.date_from && ` instead of ${fmtUtcShort(health.date_from)}`}
            </li>
          )}
        </ul>
      </section>
      <label className="mt-2 flex min-h-11 items-center gap-2 text-xs md:min-h-0">
        <input
          type="checkbox"
          checked={moveCommitment}
          disabled={!target}
          onChange={(e) => onMoveCommitmentChange(e.target.checked)}
          className="h-4 w-4 shrink-0 focus-visible:ring-2 focus-visible:ring-brand-primary"
        />
        <span>
          {target
            ? `Also move the commitment date to ${fmtUtcShort(target)}`
            : 'Also move the commitment date (needs a computed finish)'}
        </span>
      </label>
    </>
  );
}

/** "+3 days", "−1 day", "no change". Calendar days, so never "wd". */
export function dayDelta(days: number): string {
  if (days === 0) return 'no change';
  const n = Math.abs(days);
  return `${days > 0 ? '+' : '−'}${n} ${n === 1 ? 'day' : 'days'}`;
}
