/**
 * Story-detail grooming drawer (#1043 / #731).
 *
 * Opens from a backlog row as a right-side slide-in (480px) on desktop and a
 * bottom sheet on mobile (web-rule 89). Inline-edits a story's title, description,
 * acceptance criteria, scoring inputs (live preview), epic, points, and DoR.
 *
 * Every field saves when the user leaves it, and a choice saves when it is made
 * (web-rule 501), so there is no Save bar and closing never asks. The readiness gate
 * therefore follows a new estimate as soon as it lands. Structural fields (epic,
 * scoring) render read-only for callers without backlog-manage rights; the server is
 * the real gate, and its refusal shows on the field.
 */

import { FieldWriteStatus } from '@/components/FieldWrite/FieldWriteStatus';
import { TaskSaveReadout } from '@/components/FieldWrite/TaskSaveReadout';
import { CloseIcon } from '@/components/Icons';
import { StoryPointField } from '@/features/backlog/StoryPointField';
import { TaskDeleteMenu } from '@/features/taskDelete/TaskActionsMenu';
import { useProject } from '@/hooks/useProject';
import { useUpdateTask, type UpdateTaskPayload } from '@/hooks/useTaskMutations';
import { sendFieldWrite } from '@/lib/fieldWrites';
import { useFieldWrite } from '@/stores/fieldWriteStore';
import type { DorState, Task } from '@/types';
import { useSetDor } from '../hooks/useProductBacklog';
import type { ProductBacklog } from '../types';
import { AcceptanceCriteriaList } from './AcceptanceCriteriaList';
import { DorControl } from './DorControl';
import { IdentityFields } from './IdentityFields';
import { ScoringInputs } from './ScoringInputs';
import { TypeBadge } from './TypeBadge';
import { useBacklogDrawer } from './useBacklogDrawer';

interface StoryDetailDrawerProps {
  projectId: string;
  story: Task;
  backlog: ProductBacklog;
  canManageBacklog: boolean;
  onClose: () => void;
  /** Land focus on the points picker instead of Close — set for a just-created item (#2917). */
  focusPoints?: boolean;
}

export function StoryDetailDrawer({
  projectId,
  story,
  backlog,
  canManageBacklog,
  onClose,
  focusPoints = false,
}: StoryDetailDrawerProps) {
  const { mutate } = useUpdateTask();
  const setDor = useSetDor(projectId);
  // Effective estimation scale drives the points picker (ADR-0510, #2027). Falls
  // back to Fibonacci — the prior de-facto scale — on a stale/absent project cache.
  const { data: project } = useProject(projectId);
  const estimationScale = project?.effective_estimation_scale ?? 'fibonacci';
  // A drawer opened off a create lands on points, so intake is one interaction (#2917).
  const { isMobile, trapRef, closeRef } = useBacklogDrawer({
    onClose,
    focusId: focusPoints ? 'story-detail-points' : undefined,
    busy: setDor.isPending,
  });

  const epics = backlog.epics.map((g) => g.epic);
  const epicName = (id: string | null) => epics.find((e) => e.id === id)?.name ?? 'No epic';
  const pointsWrite = useFieldWrite(story.id, 'story_points');
  const epicWrite = useFieldWrite(story.id, 'parent_epic');
  const points = pointsWrite
    ? pointsWrite.value === ''
      ? null
      : Number(pointsWrite.value)
    : (story.storyPoints ?? null);
  const parentEpic = epicWrite ? epicWrite.value || null : (story.parentEpic ?? null);

  /** A picker is left the moment it is used, so the choice itself is the commit. */
  function choose(
    field: 'story_points' | 'parent_epic',
    label: string,
    value: string | number | null,
    display: string,
  ) {
    sendFieldWrite(mutate, {
      id: story.id,
      projectId,
      [field]: value,
      fieldWrite: { field, label, taskName: story.name, value: String(value ?? ''), display },
    } as UpdateTaskPayload & { fieldWrite: NonNullable<UpdateTaskPayload['fieldWrite']> });
  }

  // Readiness gate (server-authoritative, mirrored client-side from the live AC counts
  // and the SAVED estimate, so a refused one never reads as ready).
  const acTotal = story.acTotal ?? story.acceptanceCriteria?.length ?? 0;
  const acMet = story.acMet ?? story.acceptanceCriteria?.filter((c) => c.met).length ?? 0;
  const readyReasons: string[] = [];
  if (story.storyPoints == null) readyReasons.push('needs an estimate');
  if (acTotal === 0) readyReasons.push('add at least one acceptance criterion');
  else if (acMet < acTotal) readyReasons.push('all acceptance criteria must be met');
  const canBeReady = readyReasons.length === 0;

  const model = backlog.scoring.model;

  function changeDor(dor: DorState) {
    setDor.mutate({ taskId: story.id, dor });
  }

  return (
    <>
      {/* Mobile backdrop only — desktop drawer is non-modal, the list stays usable. */}
      <div className="fixed inset-0 z-40 bg-black/30 md:hidden" aria-hidden onClick={onClose} />
      {/* focus-trap-ok: useBacklogDrawer runs useFocusTrap and returns trapRef. */}
      <div
        ref={trapRef}
        role="dialog"
        aria-modal={isMobile}
        aria-label={story.name || 'Story detail'}
        tabIndex={-1}
        className="fixed inset-x-0 bottom-0 z-50 flex h-[85vh] flex-col rounded-t-card border-t border-neutral-border bg-neutral-surface md:absolute md:inset-y-0 md:left-auto md:right-0 md:h-full md:w-[480px] md:rounded-none md:border-l md:border-t-0 focus:outline-none"
      >
        {/* Mobile drag-handle affordance. */}
        <div
          className="mx-auto mt-2 h-1 w-8 shrink-0 rounded-full bg-neutral-border md:hidden"
          aria-hidden
        />

        {/* Header */}
        <header className="flex h-14 shrink-0 items-center gap-2 border-b border-neutral-border px-4">
          <TypeBadge type={story.taskType} />
          {(story.qualifiedId ?? story.shortIdDisplay) && (
            <span className="tppm-mono text-xs text-neutral-text-secondary">
              {story.qualifiedId ?? story.shortIdDisplay}
            </span>
          )}
          <div className="flex-1" />
          <TaskSaveReadout taskId={story.id} />
          {story.canDelete === true && (
            <TaskDeleteMenu
              task={story}
              projectId={projectId}
              onLeave={onClose}
              className="h-11 w-11"
            />
          )}
          <button
            ref={closeRef}
            type="button"
            onClick={onClose}
            aria-label="Close story detail"
            className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-control text-neutral-text-secondary hover:text-neutral-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1"
          >
            <CloseIcon className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </header>

        {/* Body */}
        <div className="flex flex-1 flex-col gap-5 overflow-y-auto p-4">
          <IdentityFields
            task={story}
            projectId={projectId}
            mutate={mutate}
            nameLabel="Title"
            noun="Story"
            rows={4}
          />

          <AcceptanceCriteriaList
            projectId={projectId}
            taskId={story.id}
            criteria={story.acceptanceCriteria ?? []}
          />

          <DorControl
            dor={story.dor ?? 'idea'}
            onChange={changeDor}
            canBeReady={canBeReady}
            blockerReasons={readyReasons}
            disabled={setDor.isPending}
          />

          <div className="flex flex-col gap-1">
            <label
              htmlFor="story-detail-points"
              className="text-xs font-medium text-neutral-text-secondary"
            >
              Story points
            </label>
            <StoryPointField
              id="story-detail-points"
              scale={estimationScale}
              value={points}
              onChange={(next) =>
                choose('story_points', 'Story points', next, String(next ?? 'None'))
              }
              ariaLabel="Story points"
              size="md"
              className="w-28"
            />
            <FieldWriteStatus write={pointsWrite} inputId="story-detail-points" />
          </div>

          <div className="flex flex-col gap-1">
            <label
              htmlFor="story-detail-epic"
              className="text-xs font-medium text-neutral-text-secondary"
            >
              Epic
            </label>
            {canManageBacklog ? (
              <select
                id="story-detail-epic"
                value={parentEpic ?? ''}
                onChange={(e) => {
                  const next = e.target.value || null;
                  choose('parent_epic', 'Epic', next, epicName(next));
                }}
                aria-label="Parent epic"
                className="h-9 rounded-control border border-neutral-border bg-neutral-surface px-2 text-sm text-neutral-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1"
              >
                <option value="">No epic (ungrouped)</option>
                {epics.map((e) => (
                  <option key={e.id} value={e.id}>
                    {e.name}
                    {(e.qualifiedId ?? e.shortIdDisplay)
                      ? ` (${e.qualifiedId ?? e.shortIdDisplay})`
                      : ''}
                  </option>
                ))}
              </select>
            ) : (
              <span className="px-2 py-1.5 text-sm text-neutral-text-primary">
                {epicName(parentEpic)}
              </span>
            )}
            <FieldWriteStatus write={epicWrite} inputId="story-detail-epic" />
          </div>

          <ScoringInputs
            model={model}
            story={story}
            projectId={projectId}
            mutate={mutate}
            readOnly={!canManageBacklog}
          />
        </div>
      </div>
    </>
  );
}
