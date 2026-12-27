import { useReportComposerDirty } from '../ComposerDirtyContext';
import { useState, useRef, type FormEvent, type KeyboardEvent } from 'react';
import { Button } from '@/components/Button';
import { toast } from '@/components/Toast';
import { LINK_REFUSAL_TOAST_MS, linkRefusalMessage } from '@/hooks/restoreRefusal';
import { useScheduleTasks } from '@/hooks/useScheduleTasks';
import { useCreateTask } from '@/hooks/useTaskMutations';
import type { DrawerSectionProps } from '@/lib/widget-registry';
import { canEditTask } from '@/lib/roles';
import type { Task, TaskStatus } from '@/types';

const STATUS_DOT: Record<TaskStatus, string> = {
  BACKLOG: 'bg-neutral-text-disabled',
  NOT_STARTED: 'bg-neutral-text-disabled',
  IN_PROGRESS: 'bg-brand-primary',
  REVIEW: 'bg-semantic-at-risk',
  ON_HOLD: 'bg-neutral-text-disabled',
  COMPLETE: 'bg-semantic-on-track',
};

const LABEL_CLASS =
  'text-xs font-semibold tracking-widest uppercase text-neutral-text-secondary mb-2';

function SubtaskRow({ subtask }: { subtask: Task }) {
  const isComplete = subtask.status === 'COMPLETE';
  return (
    <div className="flex items-center gap-2 py-1.5 px-1 rounded-card hover:bg-neutral-surface-raised">
      <span
        className={[
          'mt-px h-2 w-2 rounded-full shrink-0',
          STATUS_DOT[subtask.status] ?? 'bg-neutral-text-disabled',
        ].join(' ')}
        aria-hidden="true"
      />
      <span
        className={[
          'flex-1 text-sm min-w-0 truncate',
          isComplete
            ? 'line-through text-neutral-text-disabled'
            : 'text-neutral-text-primary',
        ].join(' ')}
      >
        {subtask.name}
      </span>
      <span className="tppm-mono text-xs text-neutral-text-secondary shrink-0">
        {Math.round(subtask.progress)}%
      </span>
    </div>
  );
}

/**
 * Drawer section for managing one level of subtasks beneath a task (ADR-0060 #308).
 *
 * Subtasks are first-class CPM participants: the parent's finish propagates from
 * max(subtask finishes). Depth is capped at 1 — adding a subtask to a subtask
 * is rejected by the API and blocked in the UI.
 */
export function SubtasksSection({ taskId, projectId, userRole, canEdit }: DrawerSectionProps) {
  const { tasks } = useScheduleTasks();
  const task = tasks?.find((t) => t.id === taskId);
  const { mutate: createTask, isPending } = useCreateTask(projectId);

  // ADR-0133/1142: gate write controls off the server-derived verdict; fall back to the client role rule only when absent.
  const editable = canEdit ?? canEditTask(userRole);

  const [isAdding, setIsAdding] = useState(false);
  const [draftName, setDraftName] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  useReportComposerDirty(isAdding && draftName.trim() !== '');

  if (!task) return null;

  // Depth-1 guard — show an informational message instead of the create form.
  if (task.isSubtask) {
    return (
      <div className="rounded-card border border-neutral-border bg-neutral-surface-raised px-3 py-2">
        <p className="text-xs text-neutral-text-secondary">
          Subtasks cannot be nested — this task is already a subtask.
        </p>
      </div>
    );
  }

  // Phase guard (#1750) — defense in depth behind the section's canRender gate
  // (which hides this whole tab on a phase). A phase groups real WBS work — it has
  // at least one structural (non-subtask) child — so a subtask here would surface
  // as an ordinary task in the WBS. Gate on structural children, NOT isSummary: a
  // leaf that already has drawer-subtasks is also isSummary and must stay editable.
  const hasStructuralChildren = (tasks ?? []).some(
    (t) => t.parentId === taskId && t.isSubtask !== true,
  );
  if (hasStructuralChildren) {
    return (
      <div className="rounded-card border border-neutral-border bg-neutral-surface-raised px-3 py-2">
        <p className="text-xs text-neutral-text-secondary">
          Phases group work — add tasks inside the phase, not subtasks.
        </p>
      </div>
    );
  }

  const subtasks = (tasks ?? []).filter(
    (t) => t.parentId === taskId && t.isSubtask === true,
  );

  const completedCount = subtasks.filter((t) => t.status === 'COMPLETE').length;
  const rollupProgress =
    subtasks.length > 0
      ? Math.round(
          subtasks.reduce((sum, t) => sum + t.progress, 0) / subtasks.length,
        )
      : 0;
  const allComplete = subtasks.length > 0 && completedCount === subtasks.length;

  function startAdding() {
    setIsAdding(true);
    setDraftName('');
    setTimeout(() => inputRef.current?.focus(), 0);
  }

  function cancelAdding() {
    setIsAdding(false);
    setDraftName('');
  }

  function handleSubmit(e?: FormEvent) {
    e?.preventDefault();
    const name = draftName.trim();
    if (!name) return;
    createTask(
      { name, duration: 1, parent_id: taskId, is_subtask: true },
      {
        onSuccess: () => {
          setIsAdding(false);
          setDraftName('');
        },
        // The first subtask makes this task a summary, which the server refuses while the
        // task drives an SS/SF link (#4830); show its sentence, and keep the draft so the
        // user can retry once the link is changed.
        onError: (error) => {
          toast.error(
            linkRefusalMessage(error) ?? 'Couldn’t add the subtask — try again.',
            LINK_REFUSAL_TOAST_MS,
          );
        },
      },
    );
  }

  function handleKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'Escape') {
      e.preventDefault();
      cancelAdding();
    }
  }

  return (
    <div className="space-y-3">
      <div className={LABEL_CLASS}>
        Subtasks
        {subtasks.length > 0 && (
          <span className="ml-2 font-normal normal-case tracking-normal text-neutral-text-disabled">
            {completedCount}/{subtasks.length}
          </span>
        )}
      </div>

      {subtasks.length > 0 && (
        <>
          <div>
            <div
              className="h-1.5 w-full rounded-full bg-neutral-surface-raised overflow-hidden"
              role="progressbar"
              aria-valuenow={rollupProgress}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-label={`Subtask completion: ${rollupProgress}%`}
            >
              <div
                className={[
                  'h-full rounded-full transition-all',
                  allComplete ? 'bg-semantic-on-track' : 'bg-brand-primary',
                ].join(' ')}
                style={{ width: `${rollupProgress}%` }}
              />
            </div>
            {/* Deliberately keeps bar + numeral (#3210): this is a drawer READING
                surface — the user opened it to read the rollup, so the "% complete"
                line is the statement, not a duplicate of a glance-surface bar. */}
            <p className="mt-1 text-xs text-neutral-text-secondary">
              {allComplete ? 'All complete' : `${rollupProgress}% complete`}
            </p>
          </div>

          <div className="space-y-0.5">
            {subtasks.map((sub) => (
              <SubtaskRow key={sub.id} subtask={sub} />
            ))}
          </div>
        </>
      )}

      {subtasks.length === 0 && !isAdding && (
        <p className="text-sm italic text-neutral-text-secondary">
          {editable
            ? 'No subtasks yet — break this task into smaller pieces.'
            : 'No subtasks.'}
        </p>
      )}

      {editable &&
        (isAdding ? (
        <form onSubmit={handleSubmit} className="flex items-center gap-2">
          <input
            ref={inputRef}
            type="text"
            value={draftName}
            onChange={(e) => setDraftName(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="Subtask name"
            disabled={isPending}
            aria-label="New subtask name"
            // not a placeholder (rule 122 scope): disabled while the request is pending
            className={[
              'flex-1 h-8 rounded-control border border-neutral-border bg-neutral-surface px-2 text-sm text-neutral-text-primary',
              'placeholder:text-neutral-text-secondary',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1',
              'disabled:opacity-50 disabled:cursor-not-allowed',
            ].join(' ')}
          />
          <Button
            type="submit"
            variant="primary"
            size="md"
            disabled={!draftName.trim() || isPending}
          >
            Add
          </Button>
          <button
            type="button"
            onClick={cancelAdding}
            aria-label="Cancel adding subtask"
            className={[
              'h-8 px-2 rounded-control text-sm text-neutral-text-secondary hover:text-neutral-text-primary',
              'focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1',
            ].join(' ')}
          >
            ×
          </button>
        </form>
      ) : (
        <button
          type="button"
          onClick={startAdding}
          className={[
            'text-xs font-medium text-brand-primary hover:text-brand-primary/80 rounded-control',
            'focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1',
          ].join(' ')}
        >
          + Add subtask
        </button>
        ))}
    </div>
  );
}
