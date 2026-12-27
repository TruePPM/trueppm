import type { EstimationMode, Task } from '@/types';
import { useIterationLabel } from '@/hooks/useIterationLabel';
import { useUpdateTask } from '@/hooks/useTaskMutations';
import { useApproveEstimates } from '@/hooks/useApproveEstimates';
import {
  useAcceptVelocitySuggestion,
  useDismissVelocitySuggestion,
  useVelocitySuggestions,
} from '@/hooks/useVelocitySuggestions';
import { FieldWriteStatus, fieldWriteClass } from '@/components/FieldWrite';
import { useTaskField, type TaskField } from '@/hooks/useTaskField';
import { Button } from '@/components/Button';

/** Parse a numeric-input string to a number, or null for empty/non-finite. */
function parseEstimate(s: string): number | null {
  const t = s.trim();
  if (t === '') return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

/** Render a nullable numeric estimate as its text-input value ("" when null). */
function numToInput(n: number | null | undefined): string {
  return n != null ? String(n) : '';
}

type VelocitySuggestion = NonNullable<ReturnType<typeof useVelocitySuggestions>['data']>[number];
type AcceptSuggestionMutation = ReturnType<typeof useAcceptVelocitySuggestion>;
type DismissSuggestionMutation = ReturnType<typeof useDismissVelocitySuggestion>;
type ApproveEstimatesMutation = ReturnType<typeof useApproveEstimates>;

interface PertPreview {
  allThreeSet: boolean;
  outOfOrder: boolean;
  pertExpected: number | null;
  pertStdDev: number | null;
}

/**
 * PERT E/σ from the values on screen, typed ones included. An out-of-order triple
 * (transient while mid-type) suppresses σ — a negative σ is nonsense — while E stays
 * meaningful.
 */
function derivePertPreview(
  optimistic: string,
  mostLikely: string,
  pessimistic: string,
): PertPreview {
  const oN = parseEstimate(optimistic);
  const mN = parseEstimate(mostLikely);
  const pN = parseEstimate(pessimistic);
  const allThreeSet = oN != null && mN != null && pN != null;
  const outOfOrder = allThreeSet && !(oN <= mN && mN <= pN);
  return {
    allThreeSet,
    outOfOrder,
    pertExpected: allThreeSet ? (oN + 4 * mN + pN) / 6 : null,
    pertStdDev: allThreeSet && !outOfOrder ? (pN - oN) / 6 : null,
  };
}

/**
 * ADR-0065 velocity-calibration suggestion (PM-only surface). Self-guarding:
 * renders nothing unless there's a pending suggestion with a concrete revised
 * value for a PM-role user. `suggested_duration` is null when the ADR-0104
 * velocity gate suppresses it for a below-audience reader (#1099).
 */
function VelocitySuggestionBanner({
  suggestion,
  task,
  userIsAdmin,
  velocityLocked,
  acceptSuggestion,
  dismissSuggestion,
}: {
  suggestion: VelocitySuggestion | undefined;
  task: Task;
  userIsAdmin: boolean;
  velocityLocked: boolean;
  acceptSuggestion: AcceptSuggestionMutation;
  dismissSuggestion: DismissSuggestionMutation;
}) {
  if (!suggestion || !userIsAdmin || suggestion.suggested_duration == null) return null;

  // Accepting a velocity suggestion PATCHes most_likely; block it while an estimate edit
  // has not landed, so the two cannot race for the same column.
  //
  // #1999: until then Accept is *accessible-disabled* (aria-disabled) rather
  // than real-`disabled`, so it stays focusable and screen readers can announce
  // why it can't be used. Because the button is still clickable, the
  // handler must early-return so a click can't fire the accept mutation.
  const onAccept = () => {
    if (velocityLocked) return;
    acceptSuggestion.mutate(suggestion.id);
  };

  return (
    <div
      role="status"
      aria-label="Velocity calibration suggestion"
      className="flex items-start gap-3 rounded-card border border-brand-primary/40 bg-brand-primary/5 px-3 py-2.5"
    >
      <span className="text-brand-primary text-lg leading-none mt-0.5" aria-hidden="true">
        📈
      </span>
      <div className="flex-1 min-w-0">
        <p className="text-sm font-medium text-neutral-text-primary">
          Revise estimate from {suggestion.sprint_name}?
        </p>
        <p className="text-xs text-neutral-text-secondary mt-0.5">
          Team velocity suggests{' '}
          <span className="tppm-mono font-semibold text-neutral-text-primary">
            {suggestion.suggested_duration}d
          </span>{' '}
          for this task
          {task.mostLikelyDuration != null && (
            <>
              {' '}
              (currently <span className="tppm-mono">{task.mostLikelyDuration}d</span>)
            </>
          )}
          .
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {/* #1999: Dismiss writes no estimate field, so there is no
                draft-vs-server race — it stays fully actionable while an
                estimate edit is open. Only an in-flight mutation disables it. */}
        <button
          type="button"
          onClick={() => dismissSuggestion.mutate(suggestion.id)}
          disabled={dismissSuggestion.isPending || acceptSuggestion.isPending}
          // not a placeholder (rule 122 scope): disabled while the request is pending; aria-disabled while estimate edits are unsaved (validation)
          className="h-8 px-3 rounded-control text-xs font-medium border border-neutral-border
                text-neutral-text-secondary bg-neutral-surface hover:bg-neutral-surface-raised
                disabled:opacity-50 disabled:cursor-not-allowed
                focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1"
        >
          {dismissSuggestion.isPending ? 'Dismissing…' : 'Dismiss'}
        </button>
        {/* #1999: while an estimate edit has not landed, Accept is
                accessible-disabled (aria-disabled) — focusable so a screen
                reader lands on it and announces the reason via the sr-only
                node — rather than real-`disabled`, which is reserved for the
                in-flight mutation case. The onClick guards the dirty case, and
                aria-disabled dims it via the [aria-disabled] Tailwind variant. */}
        <Button
          variant="primary"
          onClick={onAccept}
          disabled={acceptSuggestion.isPending || dismissSuggestion.isPending}
          aria-disabled={velocityLocked || undefined}
          aria-describedby={velocityLocked ? `est-accept-blocked-${task.id}` : undefined}
          title={velocityLocked ? 'Finish or revert your estimate edit first.' : undefined}
          // not a placeholder (rule 122 scope): disabled while the request is pending
          className="font-semibold aria-disabled:opacity-50 aria-disabled:cursor-not-allowed"
        >
          {acceptSuggestion.isPending ? 'Accepting…' : 'Accept'}
        </Button>
        <span id={`est-accept-blocked-${task.id}`} className="sr-only">
          Finish or revert your estimate edit first.
        </span>
      </div>
    </div>
  );
}

/** Pending-approval banner — suggest_approve mode, pending status. Self-guarding. */
function EstimatePendingApprovalBanner({
  visible,
  task,
  userIsScheduler,
  approveEstimates,
}: {
  visible: boolean;
  task: Task;
  userIsScheduler: boolean;
  approveEstimates: ApproveEstimatesMutation;
}) {
  if (!visible) return null;
  // The brand-accent tint composited to 2.55:1 for the text-xs line and
  // failed in dark mode; use the semantic at-risk status-card recipe
  // (rule 8b/145) — its tokens are mode-aware CSS vars, so text clears AA
  // in both modes and the -bg tint no longer flashes light on dark (#2197).
  return (
    <div
      role="status"
      className="flex items-start gap-3 rounded-card border border-semantic-at-risk/40 bg-semantic-at-risk-bg px-3 py-2.5"
    >
      <span className="text-semantic-at-risk text-lg leading-none mt-0.5" aria-hidden="true">
        ⏳
      </span>
      <div className="flex-1 min-w-0">
        <p className="text-sm font-medium text-semantic-at-risk">Pending approval</p>
        <p className="text-xs text-semantic-at-risk mt-0.5">
          These estimates are awaiting scheduler review before being used in Monte Carlo.
        </p>
      </div>
      {userIsScheduler && (
        <button
          type="button"
          onClick={() => approveEstimates.mutate(task.id)}
          disabled={approveEstimates.isPending}
          // not a placeholder (rule 122 scope): disabled while the request is pending
          className="shrink-0 h-8 px-3 rounded-control text-xs font-semibold border border-semantic-at-risk/50
                text-semantic-at-risk bg-transparent hover:bg-semantic-at-risk/10
                disabled:opacity-50 disabled:cursor-not-allowed
                focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1"
        >
          {approveEstimates.isPending ? 'Accepting…' : 'Accept'}
        </button>
      )}
    </div>
  );
}

/**
 * PERT summary panel — computed live from the values on screen (#1985). E is
 * always meaningful; σ is suppressed to ±— while the triple is out of order (a
 * negative σ is nonsense). Self-guarding on E being present.
 */
function PertPanel({ pert }: { pert: PertPreview }) {
  const { pertExpected, pertStdDev } = pert;
  if (pertExpected == null) return null;
  return (
    <div
      className="rounded-card border border-neutral-border bg-neutral-surface-raised px-4 py-3 flex gap-6"
      role="region"
      aria-label="PERT calculation"
    >
      <div className="flex flex-col gap-0.5">
        <span className="text-xs text-neutral-text-secondary">Expected (E)</span>
        <span className="text-sm font-semibold text-neutral-text-primary tabular-nums">
          {pertExpected.toFixed(1)} days
        </span>
      </div>
      <div className="flex flex-col gap-0.5">
        <span className="text-xs text-neutral-text-secondary">Std Dev (σ)</span>
        <span className="text-sm font-semibold text-neutral-text-primary tabular-nums">
          {pertStdDev != null ? `±${pertStdDev.toFixed(1)} days` : '±—'}
        </span>
      </div>
    </div>
  );
}

/**
 * Resolution state of the sprint read that produced `sprintIsActive` (#3455).
 *
 * `unresolved` (in flight) and `failed` both mean the active-sprint verdict is
 * UNKNOWN, so the remaining-points control stays disabled either way — a
 * withheld affordance is the safe default on an unknown (rule 379/392). They
 * differ only in what the control is allowed to say about itself: an in-flight
 * read stays quiet, a terminal failure says so and offers a retry, and neither
 * may claim "this iteration is not active", which is the false all-clear that
 * sent the user hunting for a sprint problem that does not exist.
 */
export type SprintReadState = 'resolved' | 'unresolved' | 'failed';

/** Sprint effort fieldset — committed points (read-only) + editable remaining. Self-guarding. */
function SprintEffortFieldset({
  task,
  sprintIsActive,
  sprintReadState,
  onRetrySprintRead,
  remaining,
  itl,
}: {
  task: Task;
  sprintIsActive: boolean;
  sprintReadState: SprintReadState;
  onRetrySprintRead?: () => void;
  remaining: TaskField;
  itl: ReturnType<typeof useIterationLabel>;
}) {
  if (!task.sprintId) return null;
  // Taken as a separate input rather than folded into `sprintIsActive` so the
  // unknown case cannot be dropped silently by a later edit to either one.
  const sprintStateUnknown = sprintReadState !== 'resolved';
  return (
    <fieldset className="flex flex-col gap-3 border-t border-neutral-border pt-4">
      <legend className="text-xs font-semibold tracking-widest uppercase text-neutral-text-secondary mb-1">
        {itl.singular} Effort
      </legend>

      {/* Story points — read-only; commitment baseline must not change mid-sprint */}
      <div className="flex items-center gap-3">
        <span className="w-36 shrink-0 text-xs text-neutral-text-secondary">Committed (pts)</span>
        <span
          role="img"
          className="w-24 h-9 flex items-center justify-center text-sm text-neutral-text-primary
                tppm-mono border border-neutral-border/50 rounded-control bg-neutral-surface-raised"
          aria-label={`Committed story points (read-only): ${task.storyPoints ?? 'not set'}`}
        >
          {task.storyPoints ?? '—'}
        </span>
      </div>

      {/* Remaining points — editable when sprint is active */}
      <EstimateField
        label="Remaining (pts)"
        field={remaining}
        disabled={!sprintIsActive || sprintStateUnknown || task.status === 'COMPLETE'}
        id={`rem-${task.id}`}
      />

      {task.status === 'COMPLETE' && (
        <p className="text-xs text-neutral-text-secondary">
          Remaining effort is zeroed automatically when a task is completed.
        </p>
      )}
      {task.status !== 'COMPLETE' && sprintReadState === 'failed' && (
        // Terminal failure on the only thing that decides whether this control
        // opens: say so instead of the "…while the iteration is active" line,
        // which reads as a fact about the iteration and sends the user to fix a
        // sprint that may be running fine (rule 246 copy, rule 392 polarity).
        // Same footprint as the sentence it replaces — the fieldset around it is
        // not dead, so this is not a `QueryErrorState` pane.
        <p role="status" className="text-xs text-semantic-critical">
          Couldn&apos;t check whether the {itl.lower} is active — remaining effort stays locked.{' '}
          <button
            type="button"
            onClick={onRetrySprintRead ?? (() => window.location.reload())}
            className="underline focus-visible:outline-none focus-visible:ring-2
              focus-visible:ring-brand-primary focus-visible:ring-offset-1
              focus-visible:ring-offset-neutral-surface"
          >
            Retry
          </button>
        </p>
      )}
      {!sprintIsActive && !sprintStateUnknown && task.status !== 'COMPLETE' && (
        <p className="text-xs text-neutral-text-secondary">
          Remaining effort can be updated while the {itl.lower} is active.
        </p>
      )}
    </fieldset>
  );
}

interface EstimatesTabProps {
  task: Task;
  projectId: string;
  estimationMode: EstimationMode;
  userIsScheduler: boolean;
  /** PM/Admin (role ≥ 3); gates velocity-suggestion accept/dismiss buttons. */
  userIsAdmin?: boolean;
  /** Whether the task's sprint is currently ACTIVE — gates remaining-points edit. */
  sprintIsActive?: boolean;
  /**
   * How the read behind `sprintIsActive` resolved (#3455). Defaults to
   * `'resolved'` so a caller that has the verdict in hand — or has no sprint to
   * look up — behaves exactly as before.
   */
  sprintReadState?: SprintReadState;
  /** Re-run the failed sprint read; wired to the Retry in the failure copy. */
  onRetrySprintRead?: () => void;
}

export function EstimatesTab({
  task,
  projectId,
  estimationMode,
  userIsScheduler,
  userIsAdmin = false,
  sprintIsActive = false,
  sprintReadState = 'resolved',
  onRetrySprintRead,
}: EstimatesTabProps) {
  const itl = useIterationLabel(projectId);
  const updateTask = useUpdateTask();
  const approveEstimates = useApproveEstimates(projectId);

  // ADR-0065: Velocity-calibration suggestions surface only to PM-role users.
  // The list endpoint is gated server-side (membership) and the accept/dismiss
  // endpoints reject non-admin callers, but skipping the fetch entirely keeps
  // the drawer payload minimal for Viewers/Members/Schedulers.
  const { data: suggestions } = useVelocitySuggestions(userIsAdmin ? task.id : undefined);
  const acceptSuggestion = useAcceptVelocitySuggestion(task.id, projectId);
  const dismissSuggestion = useDismissVelocitySuggestion(task.id);
  // Sprint close generates at most one suggestion per task per sprint, so the
  // surface need only present the most recent pending row.
  const pendingSuggestion = suggestions?.[0];

  // Each estimate commits when the user leaves it. The server owns the ordering rule for
  // a complete triple (#1982), so an edit that breaks it is refused on its own field.
  const common = { task, projectId, mutate: updateTask.mutate };
  const optimistic = useTaskField({
    ...common,
    field: 'optimistic_duration',
    label: 'Optimistic',
    serverValue: numToInput(task.optimisticDuration),
    toPatch: (v) => ({ optimistic_duration: parseEstimate(v) }),
  });
  const mostLikely = useTaskField({
    ...common,
    field: 'most_likely_duration',
    label: 'Most likely',
    serverValue: numToInput(task.mostLikelyDuration),
    toPatch: (v) => ({ most_likely_duration: parseEstimate(v) }),
  });
  const pessimistic = useTaskField({
    ...common,
    field: 'pessimistic_duration',
    label: 'Pessimistic',
    serverValue: numToInput(task.pessimisticDuration),
    toPatch: (v) => ({ pessimistic_duration: parseEstimate(v) }),
  });
  const remaining = useTaskField({
    ...common,
    field: 'remaining_points',
    label: 'Remaining points',
    serverValue: numToInput(task.remainingPoints),
    toPatch: (v) => ({ remaining_points: parseEstimate(v) }),
  });

  // An estimate that has not landed yet gates the velocity Accept (#1999).
  const estimatesDirty = [optimistic, mostLikely, pessimistic].some((f) => f.dirty);
  const velocityLocked =
    estimatesDirty ||
    [optimistic, mostLikely, pessimistic].some(
      (f) => f.write !== undefined && f.write.status !== 'saved',
    );

  // Prefer the server's own verdict (ADR-0743, #2596) so this control and the
  // serializer guard read one rule. The mode/role derivation stays as the fallback
  // for rows that predate the field (WebSocket deltas, optimistic local creates).
  // It is no longer the enforcement — that is now server-side; this is the affordance.
  const isReadonly =
    task.canEditEstimates !== undefined
      ? !task.canEditEstimates
      : estimationMode === 'pm_only' && !userIsScheduler;

  const pert = derivePertPreview(optimistic.value, mostLikely.value, pessimistic.value);
  const { allThreeSet, outOfOrder } = pert;
  // Ties the three inputs to the ordering error via aria-describedby so a
  // screen-reader user in any field learns which fields are implicated (#2206).
  const orderErrorId = `est-order-${task.id}`;

  // In suggest_approve only accepted estimates are shown in the PERT panel, plus the live
  // preview while the user is typing.
  const showPertPanel =
    allThreeSet &&
    (estimatesDirty || estimationMode !== 'suggest_approve' || task.estimateStatus === 'accepted');

  const showPendingBanner =
    estimationMode === 'suggest_approve' && task.estimateStatus === 'pending';

  return (
    <div className="flex flex-col gap-4">
      <VelocitySuggestionBanner
        suggestion={pendingSuggestion}
        task={task}
        userIsAdmin={userIsAdmin}
        velocityLocked={velocityLocked}
        acceptSuggestion={acceptSuggestion}
        dismissSuggestion={dismissSuggestion}
      />

      <EstimatePendingApprovalBanner
        visible={showPendingBanner}
        task={task}
        userIsScheduler={userIsScheduler}
        approveEstimates={approveEstimates}
      />

      {/* pm_only read-only notice for non-schedulers */}
      {estimationMode === 'pm_only' && !userIsScheduler && (
        <p className="text-xs text-neutral-text-secondary">
          Estimates are managed by the project scheduler in this project.
        </p>
      )}

      {/* Three-point estimate inputs */}
      <fieldset className="flex flex-col gap-3">
        <legend className="text-xs font-semibold tracking-widest uppercase text-neutral-text-secondary mb-1">
          Three-Point Estimates (working days)
        </legend>

        <EstimateField
          label="Optimistic (O)"
          field={optimistic}
          disabled={isReadonly}
          invalid={outOfOrder}
          describedById={orderErrorId}
          id={`opt-${task.id}`}
        />
        <EstimateField
          label="Most Likely (M)"
          field={mostLikely}
          disabled={isReadonly}
          invalid={outOfOrder}
          describedById={orderErrorId}
          id={`ml-${task.id}`}
        />
        <EstimateField
          label="Pessimistic (P)"
          field={pessimistic}
          disabled={isReadonly}
          invalid={outOfOrder}
          describedById={orderErrorId}
          id={`pes-${task.id}`}
        />
      </fieldset>

      {showPertPanel && <PertPanel pert={pert} />}

      {/* Ordering hint (#1985/#1982): says what's wrong while they type. The server
          enforces it. */}
      {outOfOrder && (
        <p id={orderErrorId} role="alert" className="text-xs text-semantic-at-risk">
          Estimates must satisfy Optimistic ≤ Most Likely ≤ Pessimistic.
        </p>
      )}

      {/* Incomplete hint */}
      {!allThreeSet && (
        <p className="text-xs text-neutral-text-secondary">
          Set all three values to enable PERT calculations and Monte Carlo sampling.
        </p>
      )}

      {/* suggest_approve guidance for non-schedulers */}
      {estimationMode === 'suggest_approve' && !userIsScheduler && !showPendingBanner && (
        <p className="text-xs text-neutral-text-secondary">
          Your estimates will be submitted for scheduler approval before being used in Monte Carlo.
        </p>
      )}

      <SprintEffortFieldset
        task={task}
        sprintIsActive={sprintIsActive}
        sprintReadState={sprintReadState}
        onRetrySprintRead={onRetrySprintRead}
        remaining={remaining}
        itl={itl}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// EstimateField
// ---------------------------------------------------------------------------

interface EstimateFieldProps {
  label: string;
  field: TaskField;
  disabled: boolean;
  id: string;
  /** Marks the field aria-invalid and links it to the ordering error (#2206). */
  invalid?: boolean;
  /** Id of the error node describing why the field is invalid (#2206). */
  describedById?: string;
}

function EstimateField({
  label,
  field,
  disabled,
  id,
  invalid = false,
  describedById,
}: EstimateFieldProps) {
  const failed = field.write?.status === 'failed';
  return (
    <div>
      <div className="flex items-center gap-3">
        <label
          htmlFor={id}
          className="w-36 shrink-0 text-xs text-neutral-text-secondary inline-flex items-center gap-1"
        >
          {label}
        </label>
        <input
          id={id}
          type="number"
          min={0}
          step={1}
          value={field.value}
          onChange={(e) => field.onChange(e.target.value)}
          onBlur={field.commit}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.currentTarget.blur();
            // Escape reverts this field first; the drawer closes on the next one.
            if (e.key === 'Escape' && field.cancel()) e.stopPropagation();
          }}
          disabled={disabled}
          aria-invalid={invalid || failed || undefined}
          aria-describedby={invalid ? describedById : undefined}
          placeholder="—"
          className={`w-24 h-11 md:h-9 text-sm border border-neutral-border rounded-control px-2 text-center
          bg-neutral-surface text-neutral-text-primary
          disabled:bg-neutral-surface-raised disabled:text-neutral-text-disabled disabled:cursor-not-allowed
          focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1 ${fieldWriteClass(field.write)}`}
        />
        <span className="text-xs text-neutral-text-disabled">days</span>
      </div>
      <FieldWriteStatus write={field.write} inputId={id} className="md:ml-[9.75rem]" />
    </div>
  );
}
