import { Link } from 'react-router';
import { NotComputable } from '@/components/page2/NotComputable';
import { FOCUS_RING, HIT_44 } from '@/components/page2/classes';
import { RATES_PATH } from '@/features/people/peoplePath';
import { useRateAccess } from '@/features/people/rates/useRateAccess';
import { SHELL_V2_FLAG } from '@/features/shell2/shellFlag';
import { useFeatureFlag } from '@/lib/featureFlags';
import type { ProjectCost } from './useProjectCost';

export type CostGapReason =
  | 'missing_rates'
  | 'rates_added_since'
  | 'no_simulation'
  | 'no_budget'
  | 'no_planned_duration'
  | 'unknown';

/** Why the lead has no P80 cost, or null when the server gave one. */
export function leadCostGap(cost: ProjectCost): CostGapReason | null {
  if (!cost.cost_computable) return 'missing_rates';
  if (cost.p80_cost.available && cost.p80_cost.value != null) return null;
  // Everyone has a rate now, so the run itself is what predates them.
  if (cost.p80_cost.reason === 'missing_rates') return 'rates_added_since';
  return cost.p80_cost.reason === 'no_simulation' ? 'no_simulation' : 'unknown';
}

/** The one missing input, in the page's words. */
export function costGapText(
  reason: CostGapReason,
  cost: Pick<ProjectCost, 'missing_rate_count' | 'cost_people_count'>,
): string {
  const total = cost.cost_people_count;
  switch (reason) {
    case 'missing_rates':
      return `no cost rates are set for ${cost.missing_rate_count} of ${total} ${
        total === 1 ? 'person' : 'people'
      }`;
    case 'rates_added_since':
      return 'the last forecast ran before everyone had a rate';
    case 'no_simulation':
      return 'no forecast has recorded a cost yet';
    case 'no_budget':
      return 'no budget is set';
    case 'no_planned_duration':
      return 'no task has a planned duration';
    default:
      return 'cost data is incomplete';
  }
}

const LINK = `${HIT_44} rounded text-p1-brand underline ${FOCUS_RING}`;

/** One dashed line: the figure, the input it is missing, and the single fix. */
export function CostGapLine({
  projectId,
  label,
  reason,
  cost,
}: {
  projectId: string;
  label: string;
  reason: CostGapReason;
  cost: ProjectCost;
}) {
  const canSetRates = useRateAccess().status === 'allowed';
  const shellV2 = useFeatureFlag(SHELL_V2_FLAG);
  const base = `/projects/${projectId}`;
  let fix = null;
  if (reason === 'missing_rates') {
    if (!canSetRates) {
      // Most project admins can't set a rate, and the link would lead them to a refusal.
      fix = <span>Ask a workspace admin to set them.</span>;
    } else if (shellV2) {
      fix = (
        <Link className={LINK} to={RATES_PATH}>
          Set rates in People
        </Link>
      );
    } else {
      // Without the preview, /people redirects to the catalog, which has no rate editor.
      fix = <span>Set them in People in the new layout, or through the API.</span>;
    }
  } else if (reason === 'rates_added_since' || reason === 'no_simulation') {
    // The shell v2 preview has no Run button on the Schedule; it has a Forecast page.
    fix = shellV2 ? (
      <Link className={LINK} to={`${base}/forecast`}>
        Run the forecast
      </Link>
    ) : (
      <Link className={LINK} to={`${base}/schedule`}>
        Run the forecast in Schedule
      </Link>
    );
  } else if (reason === 'no_budget') {
    fix = (
      <Link className={LINK} to={`${base}/settings#budget`}>
        Set a budget
      </Link>
    );
  } else if (reason === 'no_planned_duration') {
    fix = (
      <Link className={LINK} to={`${base}/schedule`}>
        Add durations in Schedule
      </Link>
    );
  }
  return <NotComputable label={label} missing={costGapText(reason, cost)} fix={fix} />;
}
