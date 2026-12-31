import { Link } from 'react-router';
import { useCanRunMonteCarlo } from '@/hooks/useCanRunMonteCarlo';
import { useCurrentUserRole } from '@/hooks/useCurrentUserRole';
import { useReconfirmHealth } from '@/hooks/useReconfirmHealth';
import { HEALTH_BAND_LABEL } from '@/lib/healthBand';
import { healthReportAgeText, needsReconfirm } from '@/lib/healthReport';
import { fmtUtcShort } from '@/lib/formatUtcDate';
import { ROLE_ADMIN } from '@/lib/roles';
import type { CommitmentSource, HealthReason, ShellStats } from '@/types';

// not a placeholder (rule 122 scope): disabled while the request is pending
const ACTION =
  'inline-flex min-h-[44px] items-center rounded-control px-2 text-xs font-medium text-brand-primary hover:bg-neutral-surface-raised focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary disabled:opacity-50';

const SOURCE_WORD: Record<Exclude<CommitmentSource, 'none'>, string> = {
  baseline: 'baseline finish',
  project_target: 'project commitment',
  program_target: 'program target',
};

/** Why the engine has no band, as a sentence. */
export const HEALTH_REASON_TEXT: Record<HealthReason, string> = {
  no_commitment: 'No commitment date to measure against.',
  no_forecast: 'No forecast to measure yet.',
};

/**
 * The same reasons for someone meeting health for the first time: what it compares, what
 * is missing and how to supply it. `no_commitment` is reported ahead of a missing
 * forecast, so its copy says both are needed without claiming whether one exists.
 */
export const HEALTH_REASON_HELP: Record<HealthReason, string> = {
  no_commitment:
    'Health compares the P80 forecast with a commitment date, and this project has none. Set a commitment date, commit a baseline, or give its program a target date. Health also needs a forecast.',
  no_forecast:
    'Health compares the P80 forecast with a commitment date, and there is no P80 forecast yet. Run the forecast once the schedule has tasks.',
};

/** A server delta in words. The number is the server's; only the wording is ours. */
export function commitmentDeltaText(days: number): string {
  if (days === 0) return 'on the commitment';
  const n = Math.abs(days);
  return `${n} ${n === 1 ? 'day' : 'days'} ${days > 0 ? 'late' : 'early'}`;
}

/**
 * What the health band stands on (ADR-1464): the P80 against the commitment, or why
 * neither exists, and next to a project manager's report what the engine says and how
 * old the report is.
 *
 * Every value is a server fact; nothing here derives a band. Renders nothing for a
 * server that does not send `band_basis`.
 */
export function HealthEvidence({
  projectId,
  stats,
  onSetCommitment,
  help,
}: {
  projectId: string;
  stats: ShellStats;
  onSetCommitment: () => void;
  /**
   * The fuller form, for a reader who asked why there is no band: the long reason, one
   * action for whoever can take it, and who that is for whoever cannot.
   */
  help?: { forecastTo: string; onRunForecast: () => void };
}) {
  const { engineBand, healthReason, derivation, healthReportedAt, healthReportNote } = stats;
  if (stats.bandBasis === undefined || engineBand === undefined) return null;
  const reported = stats.healthBandSource === 'reported';

  return (
    <div
      data-testid="health-evidence"
      className="flex flex-col gap-1 px-2 pb-2 text-xs text-neutral-text-secondary"
    >
      {reported && (
        <p className="text-neutral-text-primary">
          PM reports {HEALTH_BAND_LABEL[stats.healthBand]} · engine says{' '}
          {HEALTH_BAND_LABEL[engineBand]}
        </p>
      )}
      {reported && healthReportNote && (
        <p className="whitespace-pre-line break-words">Note: {healthReportNote}</p>
      )}
      {healthReason ? (
        <p>{(help ? HEALTH_REASON_HELP : HEALTH_REASON_TEXT)[healthReason]}</p>
      ) : (
        derivation?.p80 &&
        derivation.commitment_date &&
        derivation.delta !== null &&
        derivation.commitment_source &&
        derivation.commitment_source !== 'none' && (
          <p>
            P80 {fmtUtcShort(derivation.p80)}, {SOURCE_WORD[derivation.commitment_source]}{' '}
            {fmtUtcShort(derivation.commitment_date)}: {commitmentDeltaText(derivation.delta)}
          </p>
        )
      )}
      {help && healthReason === 'no_forecast' && (
        <RunForecastAction projectId={projectId} {...help} />
      )}
      {(healthReason === 'no_commitment' ||
        (!help && derivation?.commitment_source === 'project_target')) && (
        <SetCommitmentAction
          projectId={projectId}
          onSetCommitment={onSetCommitment}
          // Only the project's own date is edited here: a baseline or a program target
          // is changed where it lives.
          label={healthReason === 'no_commitment' ? 'Set commitment' : 'Change commitment'}
          explainRefusal={help !== undefined}
        />
      )}
      {reported && healthReportedAt !== undefined && (
        <>
          <p>{healthReportAgeText(healthReportedAt, new Date())}</p>
          {needsReconfirm(healthReportedAt, new Date()) && (
            <ReconfirmAction projectId={projectId} />
          )}
        </>
      )}
    </div>
  );
}

/** Admin and Owner only: the server refuses everyone else, so nobody else is offered it. */
function SetCommitmentAction({
  projectId,
  onSetCommitment,
  label,
  explainRefusal,
}: {
  projectId: string;
  onSetCommitment: () => void;
  label: string;
  /** Say who can, instead of rendering nothing. */
  explainRefusal: boolean;
}) {
  const { role } = useCurrentUserRole(projectId);
  if (role === null) return null;
  if (role < ROLE_ADMIN) {
    return explainRefusal ? (
      <p>A Project Manager or Project Admin can set the commitment date.</p>
    ) : null;
  }
  return (
    <button type="button" onClick={onSetCommitment} className={`${ACTION} -mx-2 self-start`}>
      {label}
    </button>
  );
}

/** A lower role's run is never stored, so it would not give the project a band. */
function RunForecastAction({
  projectId,
  forecastTo,
  onRunForecast,
}: {
  projectId: string;
  forecastTo: string;
  onRunForecast: () => void;
}) {
  if (!useCanRunMonteCarlo(projectId)) {
    return <p>A Resource Manager, Project Manager or Project Admin can run it.</p>;
  }
  return (
    <Link to={forecastTo} onClick={onRunForecast} className={`${ACTION} -mx-2 self-start`}>
      Run the forecast
    </Link>
  );
}

function ReconfirmAction({ projectId }: { projectId: string }) {
  const { role } = useCurrentUserRole(projectId);
  const reconfirm = useReconfirmHealth();
  if (role === null || role < ROLE_ADMIN) return null;
  // 200 with a per-project refusal inside it is still a failure to the person who clicked.
  const refused =
    reconfirm.isError || (reconfirm.data?.some((r) => r.status !== 'reconfirmed') ?? false);
  return (
    <>
      <button
        type="button"
        disabled={reconfirm.isPending}
        onClick={() => reconfirm.mutate([projectId])}
        className={`${ACTION} -mx-2 self-start`}
      >
        {reconfirm.isPending ? 'Confirming…' : 'Still right? Reconfirm'}
      </button>
      {refused && (
        <p role="alert" className="text-semantic-critical">
          Couldn&apos;t confirm the report. Try again.
        </p>
      )}
    </>
  );
}
