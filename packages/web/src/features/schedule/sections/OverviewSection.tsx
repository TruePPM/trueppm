import { LockIcon } from '@/components/Icons';
import { type ChangeEvent, type KeyboardEvent, useEffect, useRef, useState } from 'react';
import { useIterationLabel } from '@/hooks/useIterationLabel';
import { useScheduleTasks } from '@/hooks/useScheduleTasks';
import {
  useUpdateTask,
  parseProgressAnchorError,
  type UpdateTaskPayload,
} from '@/hooks/useTaskMutations';
import { FieldWriteStatus } from '@/components/FieldWrite';
import { sendFieldWrite } from '@/lib/fieldWrites';
import { useFieldWrite } from '@/stores/fieldWriteStore';
import type { DrawerSectionProps } from '@/lib/widget-registry';
import { canEditTask, canCreateLabel } from '@/lib/roles';
import type { Task, TaskStatus } from '@/types';
import { StatusPill, isStatusComputed } from '@/features/grid/ui';
import { ResourceAssignmentSection } from '../ResourceAssignmentSection';
import { ClassificationFields } from './ClassificationFields';
import { LabelAssignControl } from './LabelAssignControl';
import { isPhaseTask } from '@/lib/isPhaseTask';
import { BacklogDemoteConfirmDialog } from '../BacklogDemoteConfirmDialog';
import { useProgressAutoStatusConfirm } from '../useProgressAutoStatusConfirm';
import { ScopeChangedChip } from '@/features/sprints/ScopeChangedChip';
import { milestoneVarianceAnnotation, varianceToneTextClass } from '@/lib/milestoneVariance';

const STATUS_OPTIONS: Array<{ value: TaskStatus; label: string }> = [
  { value: 'BACKLOG', label: 'Backlog' },
  { value: 'NOT_STARTED', label: 'Not started' },
  { value: 'IN_PROGRESS', label: 'In progress' },
  { value: 'REVIEW', label: 'In review' },
  { value: 'COMPLETE', label: 'Complete' },
];

const LABEL_CLASS =
  'text-xs font-semibold tracking-widest uppercase text-neutral-text-secondary mb-2';

const SELECT_CLASS =
  'w-full h-9 rounded-control border border-neutral-border bg-neutral-surface px-3 ' +
  'text-sm text-neutral-text-primary ' +
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1';

/** Statuses that require a BacklogDemoteConfirmDialog before demoting to BACKLOG. */
const DEMOTION_GUARD: ReadonlySet<TaskStatus> = new Set(['IN_PROGRESS', 'REVIEW', 'COMPLETE']);

export interface WorkStateFieldsProps {
  task: Task;
  projectId: string;
  userRole?: number | null;
  /** The effective, server-derived edit verdict. */
  editable: boolean;
}

/**
 * Status and progress, with every guard their writes need: the backlog-demotion
 * confirm, the progress-to-100 confirm, the summary and milestone read-only forms.
 *
 * Shared by the drawer's Overview and the phone quick-edit sheet so the two cannot
 * write the same field under different rules.
 */
export function WorkStateFields({ task, projectId, userRole, editable }: WorkStateFieldsProps) {
  const taskId = task.id;
  const itl = useIterationLabel(projectId);
  const { mutate: updateTask, isPending } = useUpdateTask();
  const statusWrite = useFieldWrite(taskId, 'status');
  const progressWrite = useFieldWrite(taskId, 'percent_complete');

  // Local progress state so the input feels immediate before the blur PATCH.
  const [localProgress, setLocalProgress] = useState<string | null>(null);
  const [progressError, setProgressError] = useState<string | null>(null);

  // Pending BACKLOG demotion — set when user selects Backlog from a guarded status.
  const [pendingBacklog, setPendingBacklog] = useState(false);

  // #2639: confirmation gate for the progress=100 auto-status side effect
  // (REVIEW for contributors, COMPLETE for Admin+ — Option E, #381 follow-up).
  const { dialog: progressAutoStatusDialog, requestCommit: requestProgressCommit } =
    useProgressAutoStatusConfirm(userRole);

  // A pending debounced keyboard commit for the progress slider (#2172). Declared
  // before the early return so hook order is stable. Arrow/Home/End on the range
  // input each fire onChange (live local value + aria-valuenow) but must NOT PATCH
  // per step — stepping 0→50 by keyboard would otherwise issue ~50 sequential
  // PATCHes, each invalidating the task list + history. The keyboard path debounces
  // one commit after the user settles; pointer-release, blur, and Enter commit now.
  const commitTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearCommitTimer = () => {
    if (commitTimer.current !== null) {
      clearTimeout(commitTimer.current);
      commitTimer.current = null;
    }
  };
  useEffect(() => clearCommitTimer, []);

  const progressDisplay =
    localProgress ?? progressWrite?.value ?? String(Math.round(task.progress));

  // Milestone with a live sprint rollup (ADR-0074): show locked, rolled-up
  // value instead of the editable input. Distinct from `task.isSummary` —
  // milestones are leaves, not summaries, so this branch is independent.
  const milestoneRollupActive = Boolean(
    task.isMilestone &&
    task.milestoneRollup &&
    task.milestoneRollup.rollup_basis !== 'none' &&
    task.milestoneRollup.percent_complete != null,
  );

  function commitStatus(status: TaskStatus) {
    sendFieldWrite(updateTask, {
      id: taskId,
      projectId,
      status,
      fieldWrite: {
        field: 'status',
        label: 'Status',
        taskName: task.name,
        value: status,
        display: STATUS_OPTIONS.find((o) => o.value === status)?.label ?? status,
      },
    });
  }

  function handleStatusChange(e: ChangeEvent<HTMLSelectElement>) {
    const next = e.target.value as TaskStatus;
    if (next === 'BACKLOG' && DEMOTION_GUARD.has(task.status)) {
      setPendingBacklog(true);
      return;
    }
    commitStatus(next);
  }

  function handleDemoteConfirm() {
    setPendingBacklog(false);
    commitStatus('BACKLOG');
  }

  function handleDemoteCancel() {
    setPendingBacklog(false);
  }

  // Commit one clamped progress value as a single PATCH, clearing any pending
  // debounced commit so blur-after-keyboard never double-fires.
  //
  // #2639: a clamped value of 100 is gated through requestProgressCommit —
  // when it would trigger the server's silent REVIEW/COMPLETE auto-promotion,
  // a confirmation names the target status before the PATCH fires. The
  // slider stays at its dragged position (localProgress not yet cleared)
  // while the dialog is open, and reverts to the last committed value on
  // cancel; writes that would not trigger the promotion skip the dialog and
  // commit immediately, same as before this fix.
  function commitProgress(raw: string) {
    clearCommitTimer();
    const parsed = Number.parseInt(raw, 10);
    if (Number.isNaN(parsed)) {
      setLocalProgress(null);
      return;
    }
    const clamped = Math.max(0, Math.min(100, parsed));
    setProgressError(null);
    requestProgressCommit(
      task.status,
      clamped,
      () => {
        setLocalProgress(null);
        const send = (payload: UpdateTaskPayload) =>
          updateTask(payload, {
            onError: (err) => {
              if (parseProgressAnchorError(err)) {
                setProgressError(
                  `Set a Planned Start date (or assign a ${itl.lower}) before recording progress.`,
                );
              }
            },
          });
        sendFieldWrite(send, {
          id: taskId,
          projectId,
          percent_complete: clamped,
          fieldWrite: {
            field: 'percent_complete',
            label: 'Progress',
            taskName: task.name,
            value: String(clamped),
          },
        });
      },
      () => setLocalProgress(null),
    );
  }

  // Pointer-release / blur: commit the live local value immediately (once).
  function handleProgressBlur() {
    if (localProgress === null) {
      clearCommitTimer();
      return;
    }
    commitProgress(localProgress);
  }

  // Keyboard on the slider: Enter commits now; every other step debounces so a
  // run of arrow presses collapses to a single PATCH once the user settles.
  function handleProgressKeyUp(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'Enter') {
      commitProgress(e.currentTarget.value);
      return;
    }
    const value = e.currentTarget.value;
    clearCommitTimer();
    commitTimer.current = setTimeout(() => commitProgress(value), 500);
  }

  return (
    <div className="space-y-5">
      {pendingBacklog && (
        <BacklogDemoteConfirmDialog onConfirm={handleDemoteConfirm} onCancel={handleDemoteCancel} />
      )}
      {progressAutoStatusDialog}

      {/* Description lives in the drawer-level Details tab (#962). */}

      {/* Status + Progress — the work state, side by side per the #962 redesign.
          Both autosave immediately (status on change, progress on drag-release). */}
      <div className="flex gap-4">
        {/* Status — editable (#405) */}
        <div className="flex-1 min-w-0">
          <div className={LABEL_CLASS}>Status</div>
          {isStatusComputed(task) ? (
            <div data-testid="status-rollup-field">
              <StatusPill
                status={task.status}
                source={task.statusSource}
                rollupCount={task.statusRollupCount}
              />
              <p className="mt-1 text-xs text-neutral-text-secondary">
                {task.statusSource === 'none'
                  ? 'No tasks in this phase yet, so it has no status.'
                  : `Rolled up from ${task.statusRollupCount ?? 0} ${
                      task.statusRollupCount === 1 ? 'task' : 'tasks'
                    } in this phase. Not editable by anyone.`}
              </p>
            </div>
          ) : task.isSummary || !editable ? (
            <p className="text-sm text-neutral-text-primary">
              {STATUS_OPTIONS.find((o) => o.value === task.status)?.label ?? task.status}
            </p>
          ) : (
            <select
              aria-label="Task status"
              value={statusWrite?.value ?? task.status}
              onChange={handleStatusChange}
              disabled={isPending}
              className={SELECT_CLASS}
            >
              {STATUS_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          )}
          <FieldWriteStatus write={statusWrite} className="mt-1" />
        </div>

        {/* Progress — slider for leaf tasks, read-only for summary (#406)
         *   and for milestones with a sprint rollup (ADR-0074). */}
        <div className="flex-1 min-w-0">
          <div className={`${LABEL_CLASS} flex items-center justify-between gap-2`}>
            <span>
              {milestoneRollupActive
                ? `Progress (${itl.lower} rollup)`
                : task.isSummary
                  ? 'Progress (rolled up)'
                  : 'Progress'}
            </span>
            {/* Editable leaf tasks carry the value in the numeric input next to
                the slider; the header readout would just duplicate it. Read-only
                callers (summary/viewer) have no input, so keep the readout. */}
            {!milestoneRollupActive && !task.isSummary && !editable && (
              <span className="tppm-mono font-bold normal-case tracking-normal text-brand-primary">
                {progressDisplay}%
              </span>
            )}
          </div>
          {milestoneRollupActive && task.milestoneRollup ? (
            <MilestoneRollupReadOnly
              rollup={task.milestoneRollup}
              onCriticalPath={task.isCritical}
              totalFloatDays={task.totalFloat ?? null}
            />
          ) : task.isSummary || !editable ? (
            <p className="text-sm tppm-mono text-neutral-text-primary">
              {Math.round(task.progress)}%
            </p>
          ) : (
            <div className="flex h-9 items-center gap-3">
              <input
                type="range"
                aria-label="Task progress percentage"
                min={0}
                max={100}
                step={1}
                value={Number(progressDisplay)}
                disabled={task.status === 'COMPLETE' || isPending}
                onChange={(e) => setLocalProgress(e.target.value)}
                onMouseUp={handleProgressBlur}
                onTouchEnd={handleProgressBlur}
                onKeyUp={handleProgressKeyUp}
                onBlur={handleProgressBlur}
                // not a placeholder (rule 122 scope): disabled on a complete task (boundary) or while pending
                className={[
                  'w-full accent-brand-primary cursor-pointer',
                  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1 rounded-control',
                  'disabled:opacity-50 disabled:cursor-not-allowed',
                ].join(' ')}
              />
              {/* Exact-value entry alongside the slider (issue 1047): the slider is
                  coarse for fine values like 83%; the numeric input sets any
                  integer 0–100. Both bind to the same localProgress, so they
                  stay in sync. handleProgressBlur clamps + commits the PATCH. */}
              <div className="flex shrink-0 items-center gap-1">
                <input
                  type="number"
                  aria-label="Task progress percent"
                  min={0}
                  max={100}
                  step={1}
                  value={progressDisplay}
                  disabled={task.status === 'COMPLETE' || isPending}
                  onChange={(e) => setLocalProgress(e.target.value)}
                  onBlur={handleProgressBlur}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                  }}
                  // not a placeholder (rule 122 scope): disabled on a complete task (boundary) or while pending
                  className={[
                    'w-14 h-8 rounded-control border border-neutral-border bg-neutral-surface px-2',
                    'text-sm tppm-mono text-right text-neutral-text-primary',
                    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1',
                    'disabled:opacity-50 disabled:cursor-not-allowed',
                  ].join(' ')}
                />
                <span className="text-sm text-neutral-text-secondary" aria-hidden="true">
                  %
                </span>
              </div>
            </div>
          )}
          {task.status === 'COMPLETE' && !task.isSummary && !milestoneRollupActive && (
            <p className="mt-1 text-xs text-neutral-text-secondary">Set to 100% on Complete</p>
          )}
          <FieldWriteStatus write={progressWrite} className="mt-1" />
          {/* The remedy, beside the server's reason above, which is the alert. */}
          {progressError && (
            <p className="mt-1.5 text-xs text-semantic-critical">{progressError}</p>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * Overview — the always-open default section per ADR-0050.
 *
 * Composes description (placeholder until #305 lands), assignees, status
 * (editable select — #405), and progress (editable numeric input — #406).
 * Status changes fire PATCH immediately; progress is debounced on blur.
 * ADR-0057: demoting from IN_PROGRESS/REVIEW/COMPLETE → BACKLOG requires
 * confirmation via BacklogDemoteConfirmDialog.
 */
export function OverviewSection({ taskId, projectId, userRole, canEdit }: DrawerSectionProps) {
  const { tasks } = useScheduleTasks();
  const task = tasks?.find((t) => t.id === taskId);
  if (!task) return null;

  // ADR-0133/1142: gate every write control off the server-derived verdict the
  // drawer threads down; fall back to the client role rule only when it is absent.
  const editable = canEdit ?? canEditTask(userRole);

  return (
    <div className="space-y-5">
      <WorkStateFields task={task} projectId={projectId} userRole={userRole} editable={editable} />

      {/* People / assignees — hidden (not disabled) on a phase, mirroring the
          backend's `assignee_on_phase` rejection (ADR-0293, #1753). A
          phase-in-waiting (no structural child yet) is not a phase yet, so it
          still shows the control — matches backend semantics exactly. */}
      {!isPhaseTask(task, tasks ?? []) && (
        <ResourceAssignmentSection
          key={taskId}
          taskId={taskId}
          projectId={projectId}
          canEdit={editable}
        />
      )}

      {/* Labels (ADR-0400, #1089) — colored pills + assign/create popover. Any
          member may create a label; assigning is gated on task-edit (`editable`).
          Viewers see read-only pills only. */}
      <div className="mt-4">
        <div className={LABEL_CLASS}>Labels</div>
        <LabelAssignControl
          projectId={projectId}
          taskId={taskId}
          labels={task.labels ?? []}
          canAssign={editable}
          canCreate={canCreateLabel(userRole)}
        />
      </div>

      <ClassificationFields
        task={task}
        projectId={projectId}
        userRole={userRole}
        canEdit={editable}
      />
    </div>
  );
}

function MilestoneRollupReadOnly({
  rollup,
  onCriticalPath,
  totalFloatDays,
}: {
  rollup: NonNullable<ReturnType<typeof useScheduleTasks>['tasks']>[number]['milestoneRollup'];
  /** CPM critical-path flag of the milestone task (issue 551). */
  onCriticalPath: boolean | null;
  /** CPM total float (working days) of the milestone task (issue 551). */
  totalFloatDays: number | null;
}) {
  const itl = useIterationLabel();
  if (rollup?.percent_complete == null) return null;
  const pct = Math.round(rollup.percent_complete);
  const basis = rollup.rollup_basis === 'tasks' ? 'tasks' : 'points';
  const variance = rollup.variance_days;
  // CPM annotation (issue 551): color band + float/critical-path suffix.
  const { tone, annotation, ariaAnnotation } = milestoneVarianceAnnotation({
    varianceDays: variance,
    totalFloatDays,
    onCriticalPath,
  });
  return (
    <div className="flex flex-col gap-1.5">
      <p
        className="text-sm tppm-mono text-neutral-text-primary"
        aria-readonly="true"
        aria-label={`Milestone progress ${pct} percent, rolled up from ${rollup.sprint_count} ${rollup.sprint_count === 1 ? itl.lower : itl.lowerPlural}`}
      >
        {pct}%
      </p>
      <p className="text-xs text-neutral-text-secondary">
        by {basis}
        {rollup.sprint_count > 1 ? ` across ${rollup.sprint_count} ${itl.lowerPlural}` : ''}
      </p>
      {rollup.sprint_scope_changed && rollup.scope_change_sprint_id && (
        <span className="mt-1 self-start">
          <ScopeChangedChip sprintId={rollup.scope_change_sprint_id} />
        </span>
      )}
      <p className="text-xs text-neutral-text-secondary flex items-start gap-1.5 mt-1">
        <LockIcon className="inline-block h-3 w-3 align-[-0.125em]" aria-hidden="true" />
        <span>Progress rolls up from {itl.lower}(s) — close or unlink to edit.</span>
      </p>
      {variance != null && variance !== 0 && (
        <p
          className={['text-xs tppm-mono', varianceToneTextClass(tone)].join(' ')}
          aria-label={(() => {
            const slipPhrase =
              variance < 0
                ? `${itl.singular} plan ${Math.abs(variance)} days ahead`
                : `${itl.singular} plan ${variance} days slip`;
            return ariaAnnotation ? `${slipPhrase}, ${ariaAnnotation}` : slipPhrase;
          })()}
        >
          {(() => {
            const base =
              variance < 0
                ? `${itl.singular} plan: ${variance}d ahead`
                : `${itl.singular} plan: +${variance}d slip`;
            return annotation ? `${base} · ${annotation}` : base;
          })()}
        </p>
      )}
    </div>
  );
}
