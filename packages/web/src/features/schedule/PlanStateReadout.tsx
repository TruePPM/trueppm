/**
 * The Schedule's read-only statement of plan state (#3260): `State · Draft`
 * before commit, `Health · <band> vs <baseline>` after. It links to Overview,
 * where the one Commit control lives; nothing here changes the plan.
 *
 * The band is the server's (`status-summary`, the query the shell's health chip
 * already mounts, ADR-1464). Absent, not disabled, for a reader without edit
 * rights; `canAuthor` is the server's `can_author` verdict (ADR-0773 §(d)).
 */
import { Link } from 'react-router';
import { Tooltip } from '@/components/Tooltip';
import { DRAFT_EXCLUSION_SENTENCE } from '@/features/project/draftExclusion';
import { useShellStats } from '@/hooks/useShellStats';
import { HEALTH_BAND_LABEL } from '@/lib/healthBand';
import { HEALTH_REASON_HELP } from '@/features/project/HealthEvidence';

export interface PlanStateReadoutProps {
  projectId: string;
  lifecycle: 'draft' | 'active' | undefined;
  canAuthor: boolean;
  /** The active baseline's name; the derived band is measured against it. */
  baselineName?: string;
  /** Drop the `State ·` / `Health ·` lead and the baseline where the bar is tight. */
  compact?: boolean;
  /** Extra classes for the host toolbar (hit-target cushion). */
  className?: string;
}

const LINK_CLASS =
  'inline-flex h-7 shrink-0 items-center gap-1 rounded-control border border-neutral-border px-2 text-xs font-medium whitespace-nowrap text-neutral-text-secondary hover:bg-neutral-row-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary';

/** The `Actions` row that stands in when the toolbar has no room for the readout. */
export function planStateMenuLabel(
  lifecycle: PlanStateReadoutProps['lifecycle'],
  canAuthor: boolean,
): string | undefined {
  if (!canAuthor || !lifecycle) return undefined;
  return lifecycle === 'draft'
    ? 'State · Draft. Open project overview'
    : 'Plan health. Open project overview';
}

/** The redesigned toolbar's `planState` slot, with the key that says when to re-measure it. */
export function planStateSlot({
  projectId,
  project,
  ...rest
}: Omit<PlanStateReadoutProps, 'projectId' | 'compact' | 'lifecycle'> & {
  projectId: string | null;
  project: { lifecycle?: PlanStateReadoutProps['lifecycle'] } | undefined;
}) {
  const props = { ...rest, lifecycle: project?.lifecycle };
  return {
    planState: (compact: boolean) =>
      projectId && <PlanStateReadout {...props} projectId={projectId} compact={compact} />,
    planStateKey: `${props.lifecycle}|${props.canAuthor}|${props.baselineName}`,
  };
}

export function PlanStateReadout(props: PlanStateReadoutProps) {
  if (!props.canAuthor) return null;
  if (props.lifecycle === 'draft') {
    return <ReadoutLink {...props} lead="State" value="Draft" tooltip={DRAFT_EXCLUSION_SENTENCE} />;
  }
  if (props.lifecycle === 'active') return <CommittedHealth {...props} />;
  return null;
}

function CommittedHealth(props: PlanStateReadoutProps) {
  const { data } = useShellStats();
  if (!data?.healthBand) return null;
  // A reported band is the PM's word, not a measurement against the baseline.
  const reported = data.healthBandSource === 'reported';
  const basis = reported ? ' (reported)' : props.baselineName ? ` vs ${props.baselineName}` : '';
  return (
    <ReadoutLink
      {...props}
      lead="Health"
      value={HEALTH_BAND_LABEL[data.healthBand]}
      basis={basis}
      tooltip={
        // No band: the hover says what is missing, not the readout's own words again.
        data.healthBand === 'not_computable' && data.healthReason
          ? HEALTH_REASON_HELP[data.healthReason]
          : undefined
      }
    />
  );
}

function ReadoutLink({
  projectId,
  compact,
  className,
  lead,
  value,
  basis = '',
  tooltip,
}: PlanStateReadoutProps & { lead: string; value: string; basis?: string; tooltip?: string }) {
  const full = `${lead} · ${value}${basis}`;
  const link = (
    <Link
      to={`/projects/${projectId}/overview`}
      // The visible text is inside the name verbatim in both forms (WCAG 2.5.3).
      aria-label={`${full}. Open project overview.`}
      data-testid="schedule-plan-state"
      className={className ? `${LINK_CLASS} ${className}` : LINK_CLASS}
    >
      {compact ? (
        value
      ) : (
        // A baseline name is user-authored and unbounded (rule 255).
        <span className="max-w-[16rem] truncate">{full}</span>
      )}
    </Link>
  );
  return <Tooltip content={tooltip ?? full}>{link}</Tooltip>;
}
