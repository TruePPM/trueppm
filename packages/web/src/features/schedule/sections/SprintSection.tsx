import { type ChangeEvent, useState } from 'react';
import { useIterationLabel } from '@/hooks/useIterationLabel';
import { useSprints } from '@/hooks/useSprints';
import { useScheduleTasks } from '@/hooks/useScheduleTasks';
import {
  useUpdateTask,
  parseGuardrailWarnings,
  parseGuardrailBlockedError,
  type GuardrailWarning,
  type GuardrailBlockedError,
  type UpdateTaskPayload,
} from '@/hooks/useTaskMutations';
import { FieldWriteStatus } from '@/components/FieldWrite/FieldWriteStatus';
import { sendFieldWrite } from '@/lib/fieldWrites';
import { fieldWriteKey, useFieldWrite, useFieldWriteStore } from '@/stores/fieldWriteStore';
import type { DrawerSectionProps } from '@/lib/widget-registry';
import type { ApiSprint, Task } from '@/types';
import { canEditTask } from '@/lib/roles';
import { isPhaseTask } from '@/lib/isPhaseTask';
import { QueryErrorState } from '@/components/QueryErrorState';
import { GuardrailNotice } from './GuardrailNotice';
import { GuardrailBlock } from './GuardrailBlock';
import { useUserDateFormat } from '@/hooks/useUserDateFormat';
import { fmtUtcMedium } from '@/lib/formatUtcDate';

const SELECT_CLASS =
  'w-full h-9 rounded-control border border-neutral-border bg-neutral-surface px-3 ' +
  'text-sm text-neutral-text-primary ' +
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1';

const LABEL_CLASS =
  'text-xs font-semibold tracking-widest uppercase text-neutral-text-secondary mb-2';

/**
 * The label's control area: loading skeleton, error state, read-only text,
 * empty-state nudge, or the editable picker — in that priority order.
 *
 * rule 246 / 392, #3455: a FAILED sprints read is not "no sprints" and not
 * "Not assigned" — `sprints` is `[]` either way, so both later branches would
 * state something about the project this render cannot know. Error sits
 * ABOVE the read-only branch on purpose: a Viewer got the worse of the two
 * lies, a flat "Not assigned" about a task that may well be committed.
 */
function SprintAssignmentControl({
  isLoading,
  hasError,
  editable,
  currentSprint,
  assignable,
  task,
  itl,
  isPending,
  value,
  onChange,
  onRetry,
}: {
  isLoading: boolean;
  hasError: boolean;
  editable: boolean;
  currentSprint: ApiSprint | undefined;
  assignable: ApiSprint[];
  task: Task;
  itl: ReturnType<typeof useIterationLabel>;
  isPending: boolean;
  /** What the picker shows: a refused choice stays until it is retried or reverted. */
  value: string;
  onChange: (e: ChangeEvent<HTMLSelectElement>) => void;
  onRetry: () => void;
}) {
  if (isLoading) {
    return (
      <div role="status"
        className="h-9 rounded-control bg-neutral-surface-raised motion-safe:animate-pulse w-full"
        aria-label={`Loading ${itl.lowerPlural}`}
      />
    );
  }
  if (hasError) {
    return (
      <QueryErrorState
        variant="inline"
        message={`Couldn't load ${itl.lowerPlural}.`}
        onRetry={onRetry}
      />
    );
  }
  if (!editable) {
    // Read-only: show the assigned iteration name as static text (the
    // state badge / dates / remove control render separately by the caller).
    return (
      <p className="text-sm text-neutral-text-primary">
        {currentSprint ? (
          currentSprint.name
        ) : (
          <span className="italic text-neutral-text-secondary">Not assigned</span>
        )}
      </p>
    );
  }
  if (assignable.length === 0 && !task.sprintId) {
    return (
      <p className="text-sm italic text-neutral-text-secondary">
        No active or planned {itl.lowerPlural} — create one in the {itl.plural} tab.
      </p>
    );
  }
  return (
    <select
      aria-label={`${itl.singular} assignment`}
      id="sprint-assignment"
      value={value}
      onChange={onChange}
      disabled={isPending}
      className={SELECT_CLASS}
    >
      <option value="">— No {itl.lower} —</option>
      {assignable.map((s) => (
        <option key={s.id} value={s.id}>
          {s.name}
          {s.state === 'ACTIVE' ? ' (Active)' : ' (Planned)'}
          {' · '}
          {fmtUtcMedium(s.start_date)} – {fmtUtcMedium(s.finish_date)}
        </option>
      ))}
    </select>
  );
}

/**
 * Sprint assignment section (ADR-0059 / ADR-0037).
 *
 * Rendered only for leaf, non-milestone tasks (canRender guard in index.ts).
 * Shows the current sprint with a dropdown to change it, and a "Remove" button
 * when the task is already in a sprint. If no PLANNED or ACTIVE sprints exist,
 * renders an empty-state nudge toward the Sprints tab — but only once the read
 * has actually resolved; a failed read gets the error state instead (#3455).
 */
export function SprintSection({ taskId, projectId, userRole, canEdit }: DrawerSectionProps) {
  const { formatInstantDate } = useUserDateFormat();
  const itl = useIterationLabel(projectId);
  const { tasks } = useScheduleTasks();
  const task = tasks?.find((t) => t.id === taskId);
  const { sprints, isLoading, error, refetch } = useSprints(projectId);
  const { mutate: updateTask, isPending } = useUpdateTask();
  const write = useFieldWrite(taskId, 'sprint');

  // ADR-0133/1142: gate write controls off the server-derived verdict; fall back to the client role rule only when absent.
  const editable = canEdit ?? canEditTask(userRole);

  // Guardrail UI state (ADR-0101). `warnings` is shown after a successful
  // assignment that tripped a warn-level rule; `priorSprintId` lets Undo revert
  // to exactly what was there before. `block` is shown when the Owner escalated
  // a rule and the assignment was rejected (the FK was never changed).
  const [warnings, setWarnings] = useState<GuardrailWarning[]>([]);
  const [priorSprintId, setPriorSprintId] = useState<string | null>(null);
  const [block, setBlock] = useState<GuardrailBlockedError | null>(null);

  if (!task) return null;

  // Phase hard-exclusion (ADR-0293, #1755): a phase (a non-subtask task with a
  // structural non-subtask child) can never be committed to a sprint — the API
  // rejects it unconditionally with `phase_in_sprint_forbidden`. Rather than let
  // the user pick a sprint and bounce off a 400, exclude it structurally: show the
  // outcome-language guidance instead of the picker. This is a precise, component-
  // level guard layered under the coarser `!isSummary` canRender gate in
  // sections/index.ts (isSummary also hides a leaf-with-subtasks summary, which is
  // a legitimate `summary_in_sprint` warn case, not a phase).
  const phase = isPhaseTask(task, tasks ?? []);
  if (phase) {
    return (
      <div>
        <div className={LABEL_CLASS}>{itl.singular}</div>
        <p className="text-sm italic text-neutral-text-secondary">
          Phases group work; assign the tasks inside it to the {itl.lower} instead.
        </p>
      </div>
    );
  }

  const assignable = sprints.filter((s) => s.state === 'ACTIVE' || s.state === 'PLANNED');

  const currentSprint = sprints.find((s) => s.id === task.sprintId);

  function assignSprint(value: string | null, prior: string | null) {
    setBlock(null);
    setWarnings([]);
    const send = (payload: UpdateTaskPayload) =>
      updateTask(payload, {
        onSuccess: (data) => {
          // Warn path: the write succeeded; surface any guardrail warnings with
          // a one-tap override. Remember the prior value so Undo can revert.
          const w = parseGuardrailWarnings(data);
          if (w.length > 0) {
            setPriorSprintId(prior);
            setWarnings(w);
          }
        },
        onError: (err) => {
          // Block path: the Owner escalated this rule. Show the (non-overridable)
          // block notice; the FK was never changed server-side.
          const b = parseGuardrailBlockedError(err);
          if (!b) return;
          setBlock(b);
          // The block notice says it in full, and nothing was left unsaved to retry.
          useFieldWriteStore.getState().clear(fieldWriteKey(taskId, 'sprint'));
        },
      });
    sendFieldWrite(send, {
      id: taskId,
      projectId,
      sprint: value,
      fieldWrite: {
        field: 'sprint',
        label: itl.singular,
        taskName: task?.name ?? '',
        value: value ?? '',
        display: sprints.find((s) => s.id === value)?.name ?? `No ${itl.lower}`,
      },
    });
  }

  function handleChange(e: ChangeEvent<HTMLSelectElement>) {
    assignSprint(e.target.value || null, task?.sprintId ?? null);
  }

  function handleRemove() {
    assignSprint(null, task?.sprintId ?? null);
  }

  function handleKeep() {
    // The assignment already stuck; just dismiss the notice. The override is
    // recorded server-side via the task's history (history_change_reason).
    setWarnings([]);
  }

  function handleUndo() {
    setWarnings([]);
    updateTask({ id: taskId, projectId, sprint: priorSprintId });
  }

  return (
    <div className="space-y-3">
      <div>
        <div className={LABEL_CLASS}>{itl.singular}</div>
        <SprintAssignmentControl
          isLoading={isLoading}
          hasError={!!error}
          editable={editable}
          currentSprint={currentSprint}
          assignable={assignable}
          task={task}
          itl={itl}
          isPending={isPending}
          value={write?.value ?? task.sprintId ?? ''}
          onChange={handleChange}
          onRetry={() => refetch?.()}
        />
        <FieldWriteStatus write={write} inputId="sprint-assignment" className="mt-1" />
      </div>

      {block && <GuardrailBlock detail={block.detail} onDismiss={() => setBlock(null)} />}

      {warnings.length > 0 && (
        <GuardrailNotice warnings={warnings} onUndo={handleUndo} onKeep={handleKeep} />
      )}

      {currentSprint && (
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <span
              className={[
                'inline-flex items-center px-1.5 py-0.5 rounded-chip text-xs font-medium border',
                currentSprint.state === 'ACTIVE'
                  ? 'border-semantic-on-track/40 text-semantic-on-track'
                  : 'border-neutral-border text-neutral-text-secondary',
              ].join(' ')}
            >
              {currentSprint.state === 'ACTIVE' ? 'Active' : 'Planned'}
            </span>
            <span className="text-xs text-neutral-text-secondary tppm-mono truncate">
              {fmtUtcMedium(currentSprint.start_date)} – {fmtUtcMedium(currentSprint.finish_date)}
            </span>
          </div>
          {editable && (
            <button
              type="button"
              onClick={handleRemove}
              disabled={isPending}
              aria-label={`Remove from ${itl.lower}`}
              // not a placeholder (rule 122 scope): disabled while the request is pending
              className="text-xs text-neutral-text-secondary hover:text-semantic-critical rounded-control shrink-0
                focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1
                disabled:opacity-50 disabled:cursor-not-allowed"
            >
              Remove ×
            </button>
          )}
        </div>
      )}

      {task.sprintScopeChanges && task.sprintScopeChanges.length > 0 && (
        <div>
          <div className={LABEL_CLASS}>Scope changes</div>
          <div className="space-y-1.5">
            {task.sprintScopeChanges.map((sc, i) => (
              <div key={sc.id ?? i} className="flex items-start gap-2">
                <span
                  className="mt-1.5 h-1.5 w-1.5 rounded-full bg-semantic-at-risk shrink-0"
                  aria-hidden="true"
                />
                <span className="text-xs text-neutral-text-secondary">
                  <span className="text-neutral-text-primary">{sc.itemName}</span>
                  {sc.goalImpact ? (
                    <span className="ml-1 text-semantic-at-risk font-medium">· affects goal</span>
                  ) : (
                    ''
                  )}
                  {sc.addedByName ? ` · added by ${sc.addedByName}` : ''}
                  {' · '}
                  <time dateTime={sc.addedAt} className="tppm-mono">
                    {formatInstantDate(sc.addedAt, 'short')}
                  </time>
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
