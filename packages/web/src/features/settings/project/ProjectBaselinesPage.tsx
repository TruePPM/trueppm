import { Link } from 'react-router';
import { QueryErrorState } from '@/components/QueryErrorState';
import { TrailTimeline, type TrailEntry } from '@/components/page2/TrailTimeline';
import { REASON_CODES } from '@/features/schedule/ChangesetSheet';
import { RebaselineButton } from '@/features/schedule/RebaselineButton';
import { dayDelta } from '@/features/schedule/RebaselineImpact';
import { useBaselines } from '@/hooks/useBaselines';
import { useBaselineDecisions, useChangeset, type ApiBaselineDecision } from '@/hooks/useChangeset';
import { useCurrentUserRole } from '@/hooks/useCurrentUserRole';
import { useProject } from '@/hooks/useProject';
import { useProjectId } from '@/hooks/useProjectId';
import { useUserDateFormat } from '@/hooks/useUserDateFormat';
import { fmtUtcShort } from '@/lib/formatUtcDate';
import { ROLE_ADMIN } from '@/lib/roles';
import { SettingsPageTitle } from '../SettingsShell';
import { describeWorkingDays } from './calendarDisplay';

/** One trail row in the timeline's vocabulary. Exported for its unit test. */
export function trailEntry(
  d: ApiBaselineDecision,
  formatWhen: (iso: string) => string,
  programId: string | null,
): TrailEntry {
  const who = d.actor_name ?? 'Someone';
  const kept = d.kind === 'kept';
  const deltas = [
    `Finish ${d.from_baseline_finish ? fmtUtcShort(d.from_baseline_finish) : 'not recorded'} → ${
      d.finish_at_decision ? fmtUtcShort(d.finish_at_decision) : 'not computed'
    }`,
  ];
  if (d.commitment_moved && d.finish_at_decision) {
    deltas.push(`Commitment date moved to ${fmtUtcShort(d.finish_at_decision)}`);
  }
  const n = d.entry_ids.length;
  deltas.push(
    n === 0 ? 'No open changes' : `${n} ${n === 1 ? 'change' : 'changes'} in the changeset`,
  );
  return {
    id: d.id,
    who: kept
      ? `${who} kept ${d.from_baseline_name ?? 'the baseline'}`
      : `${who} took ${d.to_baseline_name ?? 'a new baseline'}`,
    when: formatWhen(d.created_at),
    dateTime: d.created_at,
    reason: kept
      ? 'Variance stands'
      : (REASON_CODES.find((c) => c.value === d.reason_code)?.label ?? 'No reason code'),
    words: (kept ? d.note : d.reason) || undefined,
    deltas,
    link:
      d.decision_title && programId
        ? { label: `Decision: ${d.decision_title}`, to: `/programs/${programId}/decisions` }
        : undefined,
    footnote:
      d.decision && !d.decision_title ? 'Linked to a program decision you can’t open' : undefined,
  };
}

/**
 * Project › Settings › Baselines: what variance is measured against now, and the
 * change-control trail behind it (#4813, ADR-1477).
 *
 * The trail is read-only for everyone and has no edit or delete control, because the server has no
 * route for either. It is a record, not a queue: nobody approves an entry.
 */
export function ProjectBaselinesPage() {
  const projectId = useProjectId();
  const { data: project } = useProject(projectId);
  const { role } = useCurrentUserRole(projectId);
  const { formatInstantDate } = useUserDateFormat();
  const current = useChangeset(projectId);
  const trail = useBaselineDecisions(projectId);
  const baselines = useBaselines(projectId);
  const committed = project?.lifecycle === 'active';
  const canDecide =
    committed && !project?.is_archived && role !== null && role >= ROLE_ADMIN && !!projectId;

  return (
    <div>
      <SettingsPageTitle
        title="Baselines"
        subtitle="What variance is measured against, and every decision to move or keep it. Entries can't be edited or deleted."
      />
      <div className="flex max-w-[720px] flex-col gap-6 px-6 pb-8">
        {current.isError ? (
          <QueryErrorState
            variant="inline"
            message="Couldn't load the active baseline."
            onRetry={() => void current.refetch()}
          />
        ) : current.data ? (
          <ActiveBaselineStrip data={current.data} />
        ) : (
          <p className="text-sm text-neutral-text-secondary">Loading the active baseline…</p>
        )}

        {canDecide && projectId ? (
          <div>
            <RebaselineButton projectId={projectId} currentRole={role} />
          </div>
        ) : (
          project &&
          !committed && (
            <p className="text-sm text-neutral-text-secondary">
              This plan isn&apos;t committed. Committing it captures Baseline v1 and starts the
              trail.
            </p>
          )
        )}

        {(baselines.data?.length ?? 0) >= 2 && (
          <Link
            to={`/projects/${projectId}/baselines/compare`}
            className="inline-flex min-h-11 items-center self-start rounded-control text-sm font-medium text-brand-primary underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1"
          >
            Compare baselines
          </Link>
        )}

        <section aria-labelledby="baseline-trail-heading">
          <h3
            id="baseline-trail-heading"
            className="mb-2 text-sm font-semibold text-neutral-text-primary"
          >
            Change-control trail
          </h3>
          {trail.isError ? (
            <QueryErrorState
              variant="inline"
              message="Couldn't load the trail."
              onRetry={() => void trail.refetch()}
            />
          ) : trail.data ? (
            <TrailTimeline
              label="Baseline change trail"
              entries={trail.data.map((d) =>
                trailEntry(d, formatInstantDate, project?.program ?? null),
              )}
            />
          ) : (
            <p className="text-sm text-neutral-text-secondary">Loading the trail…</p>
          )}
        </section>
      </div>
    </div>
  );
}

function ActiveBaselineStrip({
  data,
}: {
  data: NonNullable<ReturnType<typeof useChangeset>['data']>;
}) {
  const { formatInstantDate } = useUserDateFormat();
  const mask = data.active_baseline_working_days;
  const hours = data.active_baseline_hours_per_day;
  const asOf = data._provenance?.computed_at;
  const hoursSuffix = hours != null ? ` · ${hours}h/day` : '';
  const facts = [
    { term: 'Active baseline', value: data.active_baseline_name ?? 'None' },
    {
      term: 'Baseline finish',
      value: data.finish_baseline ? fmtUtcShort(data.finish_baseline) : 'Not recorded',
    },
    {
      term: 'Computed finish now',
      value: data.finish_current
        ? `${fmtUtcShort(data.finish_current)}${
            data.net_delta_days != null ? ` · ${dayDelta(data.net_delta_days)}` : ''
          }`
        : 'Not computed yet',
    },
    {
      term: 'Calendar frozen with it',
      value: mask != null ? `${describeWorkingDays(mask)}${hoursSuffix}` : 'Not recorded',
    },
  ];
  return (
    <div>
      <dl
        aria-label="Active baseline"
        className="grid grid-cols-2 gap-3 rounded-card border border-neutral-border bg-neutral-surface p-3 md:grid-cols-4"
      >
        {facts.map((f) => (
          <div key={f.term} className="min-w-0">
            <dt className="text-xs text-neutral-text-secondary">{f.term}</dt>
            <dd className="m-0 break-words text-sm text-neutral-text-primary">{f.value}</dd>
          </div>
        ))}
      </dl>
      {asOf && (
        <p className="mt-1 text-xs text-neutral-text-secondary">As of {formatInstantDate(asOf)}</p>
      )}
    </div>
  );
}
