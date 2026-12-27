import { DefinitionTip } from '@/components/page2/DefinitionTip';
import { milestoneForecastText } from '@/lib/milestoneForecast';
import type { SprintTargetMilestone } from '@/types';
import { predecessorsInSprint } from './sprintMath';

interface Props {
  /** The sprint's target milestone; null or absent when none is bound. */
  milestone: SprintTargetMilestone | null | undefined;
  /** Ids of the stories selected in the picker right now. */
  selectedIds: ReadonlySet<string>;
  /** The project's own lowercase word for a sprint. */
  iterationLower: string;
}

/**
 * What the sprint being filled is for: its target milestone, that milestone's forecast,
 * and how much of the current selection leads to it.
 *
 * Only the selection count is live. The band is the server's last forecast and does not
 * move while stories are ticked, so it is labeled "Last forecast" with its age: no
 * endpoint forecasts a hypothetical selection, and working one out here would put made-up
 * dates beside real ones (ADR-1724). The count covers direct predecessors only.
 */
export function StoryPickerMilestone({ milestone, selectedIds, iterationLower }: Props) {
  if (!milestone) {
    return (
      <p
        className="mx-5 mb-2 text-xs text-neutral-text-secondary"
        data-testid="story-picker-milestone"
      >
        No target milestone. This {iterationLower} is not bound to one, so there is no forecast to
        show.
      </p>
    );
  }
  const text = milestoneForecastText(milestone.forecast, iterationLower);
  const { inSprint: selected, total } = predecessorsInSprint(milestone.predecessor_ids, [
    ...selectedIds,
  ]);
  return (
    <section
      aria-label="Target milestone"
      className="mx-5 mb-2 flex flex-col gap-0.5 rounded border border-neutral-border px-3 py-2 text-xs text-neutral-text-secondary"
      data-testid="story-picker-milestone"
    >
      <p className="min-w-0 truncate" title={milestone.name}>
        Target milestone:{' '}
        <span className="font-medium text-neutral-text-primary">{milestone.name}</span>
      </p>
      <p>
        {total === 0
          ? 'No task leads directly to this milestone yet.'
          : `Your selection has ${selected} of the ${total} ${
              total === 1 ? 'task' : 'tasks'
            } that lead directly to it.`}
      </p>
      {text && !text.computed && <p>No forecast: {text.reason}.</p>}
      {text?.computed && (
        <p>
          Last forecast:{' '}
          <span className="font-medium text-neutral-text-primary">
            <DefinitionTip term={text.tier} definition={text.definition} />
          </span>{' '}
          confidence, {[text.dates, text.asOf].filter(Boolean).join(' · ')}
          {text.stale && <span className="text-semantic-at-risk"> · {text.stale}</span>}. It does
          not change as you pick.
        </p>
      )}
    </section>
  );
}
