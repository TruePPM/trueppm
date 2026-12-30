import { useId, useState } from 'react';
import { Link } from 'react-router';
import type { ApiSprint, MilestoneRollup, MilestoneTargetingSprint } from '@/types';
import { useCurrentUserRole } from '@/hooks/useCurrentUserRole';
import { useIterationLabel } from '@/hooks/useIterationLabel';
import { ROLE_SCHEDULER } from '@/lib/roles';
import { Button } from '@/components/Button';
import { daysUntil, formatShortDate } from './sprintMath';
import { useUserDateFormat } from '@/hooks/useUserDateFormat';
import { PromoteMilestoneDialog } from './PromoteMilestoneDialog';
import type { IterationLabelForms } from '@/lib/iterationLabel';
import { ScopeChangedChip } from './ScopeChangedChip';
import { MilestoneBridgeForecast } from './MilestoneBridgeForecast';
import { MilestoneForecastExport } from './export/MilestoneForecastExport';
import { useSprintScopeChanges } from '@/hooks/useSprints';
import { useScheduleTasks } from '@/hooks/useScheduleTasks';
import { milestoneVarianceAnnotation, varianceToneChipClass } from '@/lib/milestoneVariance';

interface Props {
  sprint: ApiSprint;
  projectId: string;
  /**
   * Predecessor-intersection summary (#866, ADR-0094 §3) — how many of the
   * milestone's predecessor tasks are committed to this sprint. Passed only by
   * the PLANNED-state bridge banner; omitted on the ACTIVE card. Renders a
   * "{inSprint} of {total} predecessor tasks land in this sprint" caption when
   * the milestone has predecessors.
   */
  predecessorsInSprint?: { inSprint: number; total: number };
}

/**
 * Right column of the SprintsView header grid — surfaces the milestone the
 * active sprint is advancing toward, with a deep-link to the schedule view
 * (#hash carries the milestone task id so ScheduleView can scroll to it).
 *
 * Days-out chip color band:
 *   > 7 days  → semantic-on-track
 *   0–7 days  → semantic-at-risk
 *   < 0 days  → semantic-critical (overdue)
 *
 * Rollup (ADR-0074): when `sprint.target_milestone_detail.rollup` is present,
 * surface the rolled-up percent_complete, rollup_basis label, and the sprint
 * vs. milestone variance. Days-out (today vs milestone) and variance (sprint
 * finish vs milestone) answer different questions and are stacked, not
 * collapsed.
 *
 * More than one targeting sprint (#2644): the rollup aggregates work this sprint's
 * team does not own, so it is captioned as the milestone's and every feeding sprint
 * is listed. With one sprint nothing about the card changes.
 */
export function AdvancingToMilestoneCard({ sprint, projectId, predecessorsInSprint }: Props) {
  const itl = useIterationLabel(projectId);
  const detail = sprint.target_milestone_detail;
  const rollup = detail?.rollup ?? null;
  const feederCount = detail?.targeting_sprint_count ?? 1;

  // CPM annotation (issue 551): join the milestone task from the already-loaded
  // schedule task list (warm TanStack Query cache — the parent SprintsView
  // reads the same key, so this is a cache hit, not a second fetch) to read
  // `isCritical` / `totalFloat`. No new API — both are on TaskSerializer.
  const { tasks } = useScheduleTasks(projectId || undefined);
  const milestoneTask = detail ? (tasks?.find((t) => t.id === detail.id) ?? null) : null;

  // Promote affordance (DA-02 / ADR-0106): binding a milestone is a
  // schedule-authoring write, so only SCHEDULER+ sees the entry point. The
  // server enforces the same gate; this is render-gate only.
  const { role } = useCurrentUserRole(projectId);
  const canPromote = role !== null && role >= ROLE_SCHEDULER;
  const [promoting, setPromoting] = useState(false);

  return (
    <section
      aria-labelledby="sprint-milestone-heading"
      className="rounded-card border border-neutral-border bg-neutral-surface p-4 flex flex-col gap-3"
    >
      <h2
        id="sprint-milestone-heading"
        className="text-xs font-semibold tracking-widest uppercase text-neutral-text-secondary"
      >
        Advancing to Milestone
      </h2>

      {detail ? (
        <>
          <div className="flex flex-col gap-1">
            <p className="text-sm font-medium text-neutral-text-primary leading-tight">
              {detail.name}
            </p>
            {/* The milestone is identified here by name + finish date only.
                CPM structural vocabulary (WBS path) is deliberately kept off the
                agile/Sprints surface (issue 734, web-rule 141) — it belongs on
                the schedule, one click away via the deep-link below. */}
            <div className="flex items-center gap-3 text-xs text-neutral-text-secondary">
              {detail.finish && <span className="tppm-mono">{formatShortDate(detail.finish)}</span>}
              {detail.finish && <DaysOutChip targetIso={detail.finish} />}
            </div>
            <BindingProvenance sprint={sprint} drifted={rollup?.binding_drifted === true} />
          </div>

          {rollup && rollup.rollup_basis !== 'none' && rollup.percent_complete != null && (
            <RollupBlock
              rollup={rollup}
              label={itl}
              feederCount={feederCount}
              onCriticalPath={milestoneTask?.isCritical ?? null}
              totalFloatDays={milestoneTask?.totalFloat ?? null}
            />
          )}

          {feederCount > 1 && detail.targeting_sprints && (
            <FeedingSprints
              count={feederCount}
              sprints={detail.targeting_sprints}
              currentSprintId={sprint.id}
              label={itl}
              onCriticalPath={milestoneTask?.isCritical ?? null}
              totalFloatDays={milestoneTask?.totalFloat ?? null}
            />
          )}

          {/* Hybrid-bridge proof (#730, ADR-0241): velocity vs CPM finish,
              delta-since-last-close, and the "if velocity holds" projection —
              the on-screen proof that sprint velocity feeds the schedule. */}
          <MilestoneBridgeForecast
            projectId={projectId}
            targetMilestoneId={detail.id}
            onCriticalPath={milestoneTask?.isCritical ?? null}
            totalFloatDays={milestoneTask?.totalFloat ?? null}
          />

          {predecessorsInSprint && predecessorsInSprint.total > 0 && (
            <p className="text-xs text-neutral-text-secondary">
              <span className="tppm-mono">{predecessorsInSprint.inSprint}</span> of{' '}
              <span className="tppm-mono">{predecessorsInSprint.total}</span> predecessor
              {predecessorsInSprint.total === 1 ? ' task' : ' tasks'} land in this {itl.lower}
            </p>
          )}

          <div className="flex flex-wrap items-center gap-4">
            <Link
              to={`/projects/${projectId}/schedule#task-${detail.id}`}
              className="text-xs font-medium text-brand-primary hover:text-brand-primary-dark
                focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1 rounded"
            >
              Open in Schedule view →
            </Link>
            {canPromote && (
              <button
                type="button"
                onClick={() => setPromoting(true)}
                className="text-xs font-medium text-neutral-text-secondary hover:text-neutral-text-primary
                  focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1 rounded"
              >
                Change milestone
              </button>
            )}
            <MilestoneForecastExport
              milestone={detail}
              iteration={itl.lower}
              scopeDrifted={rollup?.binding_drifted === true}
            />
          </div>
        </>
      ) : (
        <div className="flex flex-col items-start gap-2">
          <p className="text-sm italic text-neutral-text-secondary">
            No milestone linked to this {itl.lower}.
          </p>
          {canPromote && (
            <Button variant="secondary" size="sm" onClick={() => setPromoting(true)}>
              Promote to milestone
            </Button>
          )}
        </div>
      )}

      {promoting && (
        <PromoteMilestoneDialog
          projectId={projectId}
          sprint={sprint}
          onClose={() => setPromoting(false)}
        />
      )}
    </section>
  );
}

/**
 * Binding provenance and the scope-drift caveat (#2641, ADR-0106 §1).
 *
 * ADR-0106 designed `binding_drifted` so that a scope change after a sprint is
 * bound "lights a caveat rather than silently moving the bound forecast underneath
 * the PM". The value was computed, broadcast, and typed in this client — and
 * rendered in zero places, so the safeguard existed everywhere except on screen.
 * `services.py` even names a "bridge banner caveat" that did not exist.
 *
 * The attribution answers the other half: who bound this milestone, and when. Both
 * fields were serialized and reachable by every API client, and by no human reading
 * the card.
 *
 * Renders nothing when the sprint is unbound or bound by the legacy FK PATCH that
 * predates the provenance fields — absent attribution degrades to no line, never to
 * a half-empty one.
 */
function BindingProvenance({ sprint, drifted }: { sprint: ApiSprint; drifted: boolean }) {
  const { formatInstantDate } = useUserDateFormat();
  const boundBy = sprint.milestone_bound_by_name;
  const boundAt = sprint.milestone_bound_at;
  const showAttribution = boundBy != null && boundAt != null;

  if (!drifted && !showAttribution) return null;

  return (
    <div className="flex flex-wrap items-center gap-2">
      {drifted && (
        <span
          data-testid="milestone-binding-drifted"
          className={`inline-flex items-center px-2 py-0.5 rounded border bg-transparent text-xs ${varianceToneChipClass('at-risk')}`}
          // Reuses the existing at-risk tone rather than inventing a treatment: this
          // is the same "the plan and reality have diverged" signal the variance
          // chips already carry.
          title={undefined}
        >
          Scope changed since this milestone was bound
        </span>
      )}
      {showAttribution && (
        <span className="text-xs text-neutral-text-secondary">
          Bound by {boundBy} on{' '}
          <span className="tppm-mono">{formatInstantDate(boundAt, 'short')}</span>
        </span>
      )}
    </div>
  );
}

interface RollupBlockProps {
  rollup: MilestoneRollup;
  label: IterationLabelForms;
  /** Server count of sprints feeding the milestone; above 1 this is not one sprint's figure. */
  feederCount: number;
  /** CPM critical-path flag of the milestone task (issue 551). Null until CPM runs. */
  onCriticalPath: boolean | null;
  /** CPM total float (working days) of the milestone task (issue 551). Null until CPM runs. */
  totalFloatDays: number | null;
}

/**
 * Stacked rollup display: the rolled-up percent (large mono number),
 * the basis label ("by points · 18 of 24"), and a variance chip when the
 * sprint plan is anchored against the milestone. The scope-change signal is a
 * persistent, clickable chip (#550) — replacing the former hover-only ⓘ — that
 * opens the scope-change audit drawer with the per-event delta.
 */
function RollupBlock({
  rollup,
  label,
  feederCount,
  onCriticalPath,
  totalFloatDays,
}: RollupBlockProps) {
  const shared = feederCount > 1;
  const percent = rollup.percent_complete!;
  const scopeSprintId = rollup.scope_change_sprint_id ?? null;
  // Fetch the delta only for this one card (single instance) so the chip can
  // show "+N / −M pts"; enabled-gated, so it no-ops until a sprint is known.
  const { data: scopeData } = useSprintScopeChanges(
    rollup.sprint_scope_changed ? scopeSprintId : null,
  );
  return (
    <div
      role="group"
      className="flex flex-col gap-1"
      aria-label={`Milestone progress ${Math.round(percent)} percent`}
    >
      <span className="text-2xl tppm-mono text-neutral-text-primary leading-none">
        {Math.round(percent)}%
      </span>
      <p className="text-xs text-neutral-text-secondary">
        {shared && 'Whole milestone, '}
        {rollup.rollup_basis === 'tasks' ? 'by tasks' : 'by points'}
        {' · '}
        {shared
          ? `across ${feederCount} ${label.lowerPlural}`
          : rollup.sprint_count > 1
            ? `across ${rollup.sprint_count} ${label.lowerPlural}`
            : `this ${label.lower}`}
      </p>
      {rollup.variance_days != null && (
        <VarianceChip
          days={rollup.variance_days}
          // The rollup's variance is the latest-finishing sprint's, which with several
          // sprints need not be the one on screen.
          planLabel={shared ? `Latest ${label.lower} plan` : `${label.singular} plan`}
          onCriticalPath={onCriticalPath}
          totalFloatDays={totalFloatDays}
        />
      )}
      {rollup.sprint_scope_changed && scopeSprintId && (
        <span className="mt-0.5 self-start">
          <ScopeChangedChip sprintId={scopeSprintId} summary={scopeData?.summary} />
        </span>
      )}
    </div>
  );
}

interface VarianceChipProps {
  days: number;
  /** Whose plan the variance describes, e.g. "Sprint plan". */
  planLabel: string;
  /** CPM critical-path flag of the milestone task (issue 551). */
  onCriticalPath: boolean | null;
  /** CPM total float (working days) of the milestone task (issue 551). */
  totalFloatDays: number | null;
}

/**
 * Sprint-plan variance vs the milestone date, annotated with CPM float /
 * critical-path status (issue 551). Different signal from DaysOutChip: that one is
 * anchored to TODAY, this one is anchored to the SPRINT'S planned finish. Both
 * can be informative simultaneously — sprint ends in 5d but milestone is 8d
 * out → variance is -3 (ahead).
 *
 * The color band comes from slip-vs-float, not slip magnitude: `+3d slip` on a
 * milestone with 8d of float is amber; the same slip on a 1d-float or critical
 * milestone is red. See {@link milestoneVarianceAnnotation}.
 */
function VarianceChip({ days, planLabel, onCriticalPath, totalFloatDays }: VarianceChipProps) {
  const { tone, annotation, ariaAnnotation } = milestoneVarianceAnnotation({
    varianceDays: days,
    totalFloatDays,
    onCriticalPath,
  });

  const base = `${planLabel}: ${varianceText(days)}`;
  const label = annotation ? `${base} · ${annotation}` : base;
  const ariaLabel = ariaAnnotation ? `${base}, ${ariaAnnotation}` : base;

  return (
    <span
      role="img"
      className={`tppm-mono inline-flex self-start items-center px-2 py-0.5 rounded border bg-transparent text-xs ${varianceToneChipClass(tone)}`}
      aria-label={ariaLabel}
    >
      {label}
    </span>
  );
}

function varianceText(days: number): string {
  if (days < 0) return `${days}d ahead`;
  return days === 0 ? 'on time' : `+${days}d slip`;
}

interface FeedingSprintsProps {
  count: number;
  /** Worst variance first, as the server orders them. */
  sprints: MilestoneTargetingSprint[];
  currentSprintId: string;
  label: IterationLabelForms;
  onCriticalPath: boolean | null;
  totalFloatDays: number | null;
}

/**
 * "Fed by N sprints" disclosure naming every sprint behind the milestone rollup (#2644).
 *
 * Collapsed by default so the card's height is unchanged until asked. Each row carries
 * the sprint's own variance; no points or velocity, which belong to that sprint's team.
 */
function FeedingSprints({
  count,
  sprints,
  currentSprintId,
  label,
  onCriticalPath,
  totalFloatDays,
}: FeedingSprintsProps) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  return (
    <div className="flex flex-col gap-1">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        className="inline-flex min-h-6 items-center gap-1 self-start text-xs font-medium text-neutral-text-secondary hover:text-neutral-text-primary
          focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1 rounded"
      >
        <span aria-hidden="true">{open ? '▾' : '▸'}</span>
        Fed by {count} {label.lowerPlural}
      </button>
      {open && (
        <ul id={listId} className="flex flex-col gap-1.5">
          {sprints.map((s) => (
            <li key={s.id} className="flex items-center justify-between gap-2 text-xs">
              <span className="min-w-0 break-words text-neutral-text-primary">
                {s.name}
                {s.id === currentSprintId && (
                  <span className="text-neutral-text-secondary"> (this {label.lower})</span>
                )}
              </span>
              <FeederStatus
                sprint={s}
                onCriticalPath={onCriticalPath}
                totalFloatDays={totalFloatDays}
              />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function FeederStatus({
  sprint,
  onCriticalPath,
  totalFloatDays,
}: {
  sprint: MilestoneTargetingSprint;
  onCriticalPath: boolean | null;
  totalFloatDays: number | null;
}) {
  if (sprint.variance_days == null) {
    return (
      <span className="shrink-0 text-neutral-text-secondary">
        {sprint.state === 'COMPLETED' ? 'Completed' : 'No milestone date'}
      </span>
    );
  }
  // A critical milestone is one with no float. Passing that, rather than the critical
  // flag, keeps a sprint that is ahead from turning red in a row with no room to say why.
  const { tone } = milestoneVarianceAnnotation({
    varianceDays: sprint.variance_days,
    totalFloatDays: onCriticalPath ? 0 : totalFloatDays,
  });
  return (
    <span
      className={`tppm-mono shrink-0 inline-flex items-center px-2 py-0.5 rounded border bg-transparent ${varianceToneChipClass(tone)}`}
    >
      {varianceText(sprint.variance_days)}
    </span>
  );
}

function DaysOutChip({ targetIso }: { targetIso: string }) {
  const days = daysUntil(targetIso);
  let className: string;
  let label: string;
  if (days < 0) {
    className = 'border-semantic-critical/40 text-semantic-critical';
    label = `${Math.abs(days)}d overdue`;
  } else if (days <= 7) {
    className = 'border-semantic-at-risk/40 text-semantic-at-risk';
    label = `${days}d out`;
  } else {
    className = 'border-semantic-on-track/40 text-semantic-on-track';
    label = `${days}d out`;
  }
  return (
    <span
      role="img"
      className={`tppm-mono inline-flex items-center px-2 py-0.5 rounded border bg-transparent text-xs ${className}`}
      aria-label={
        days < 0 ? `${Math.abs(days)} days overdue for milestone` : `${days} days until milestone`
      }
    >
      {label}
    </span>
  );
}
