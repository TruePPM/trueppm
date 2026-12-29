import { TaskDeleteMenu } from '@/features/taskDelete/TaskActionsMenu';
import { EmptyState } from '@/components/EmptyState';
import { SearchIcon } from '@/components/Icons';
import { QueryErrorState } from '@/components/QueryErrorState';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router';

import { useScheduleTasks } from '@/hooks/useScheduleTasks';
import { useProjectId } from '@/hooks/useProjectId';
import { useProjectRef } from '@/hooks/useProjectRef';
import { isUuid } from '@/lib/refPath';
import { useProject } from '@/hooks/useProject';
import { useCurrentUserRole } from '@/hooks/useCurrentUserRole';
import { useUpdateTask } from '@/hooks/useTaskMutations';
import { canEditTask, foldsPlanningDetail } from '@/lib/roles';
import { PlanningDisclosure } from '@/components/PlanningDisclosure';
import { registry } from '@/lib/widget-registry';
import { registerOssDrawerSections } from './sections';
// Importing SectionList loads the drawer module, whose init registers the OSS
// sections; the explicit call below is a defensive idempotent guarantee.
import { SectionList } from './TaskDetailDrawer';
import { UnsavedChangesDialog } from '@/components/dialog';
import { FieldWriteStatus, TaskSaveReadout, fieldWriteClass } from '@/components/FieldWrite';
import { IDLE_COMMIT_MS, useTaskField } from '@/hooks/useTaskField';
import { ComposerDirtyProvider } from './ComposerDirtyContext';
import { requestLeave, useLeaveGuard } from './leaveGuard';
import { TaskDescriptionField } from './TaskDescriptionField';
import { TaskScheduleStrip } from './TaskScheduleStrip';

registerOssDrawerSections();

type LoadedTask = NonNullable<ReturnType<typeof useScheduleTasks>['tasks']>[number];

/**
 * The task a `:taskId` segment names, by equality against the values the server
 * formatted for each task: its UUID, its display reference (`T-10`, compared
 * case-insensitively) or its raw hex short id (`0000000A`). No parsing.
 */
export function findTaskByRef(
  tasks: ReadonlyArray<LoadedTask> | undefined,
  ref: string | undefined,
): LoadedTask | undefined {
  if (!tasks || !ref) return undefined;
  const wanted = ref.toUpperCase();
  return (
    tasks.find((t) => t.id === ref) ??
    tasks.find(
      (t) => t.shortIdDisplay?.toUpperCase() === wanted || t.shortId?.toUpperCase() === wanted,
    )
  );
}

/**
 * Full-page focus view of a single task (handoff "what changed" #13 — drawer for
 * context + expand-to-full-page for deep work). Renders the same registry-driven
 * sections the drawer hosts, in a roomy single column so everything is visible
 * at once (no tab switching). Reached from the drawer's Expand control at
 * `/projects/:projectId/tasks/:taskId`.
 *
 * `:taskId` is the task's display reference under a keyed project
 * (`/projects/PLAT/tasks/T-10`, ADR-1237 §7), and a UUID or raw hex short id
 * resolves too and is rewritten to that form. The match is an equality test
 * against the server-formatted `shortIdDisplay` / `shortId` of the project's
 * already-loaded tasks — the reference is never split or decoded here. An
 * unknown reference renders the page's task-not-found state inside the project.
 *
 * The name and Description commit when the user leaves them, like every task field; every
 * write gates on the same server-derived `canEdit` verdict the
 * drawer computes so the deep-work surface never diverges from it (#2154).
 */
export function TaskDetailPage() {
  const projectId = useProjectId();
  const projectRef = useProjectRef();
  const { taskId } = useParams<{ taskId: string }>();
  const { tasks, isLoading, error } = useScheduleTasks(projectId);
  const navigate = useNavigate();
  const location = useLocation();
  const { role: userRole } = useCurrentUserRole(projectId);
  const foldPlanning = foldsPlanningDetail(useProject(projectId).data?.shows_planning_detail);
  const updateTask = useUpdateTask();

  const task = useMemo(() => findTaskByRef(tasks, taskId), [tasks, taskId]);

  // Rewrite the task segment to its display form (ADR-1237 UX §3) once the task is
  // known: `T-10` under a keyed project, the UUID under a keyless one (a bare `T-10`
  // there would be ambiguous across projects). Replace, never push.
  const canonicalTaskRef =
    task && projectRef && !isUuid(projectRef) && task.shortIdDisplay
      ? task.shortIdDisplay
      : task?.id;
  useEffect(() => {
    if (!canonicalTaskRef || !taskId || canonicalTaskRef === taskId) return;
    const segments = location.pathname.split('/');
    const at = segments.lastIndexOf(encodeURIComponent(taskId));
    if (at < 0) return;
    segments[at] = encodeURIComponent(canonicalTaskRef);
    void navigate(`${segments.join('/')}${location.search}${location.hash}`, { replace: true });
  }, [canonicalTaskRef, taskId, location.pathname, location.search, location.hash, navigate]);

  // Effective edit capability (ADR-0133): prefer the server per-task verdict,
  // fall back to the client role rule only when absent — the exact contract the
  // drawer uses, so the page never shows a write control the drawer would hide
  // (or vice versa). Threaded into every section and the schedule strip.
  const canEdit = task?.canEdit ?? canEditTask(userRole);

  // An untouched field shows the stored value itself, so a background refetch never
  // clobbers an edit in progress and leaving an untouched field never writes (#3382: a
  // seed taken from a row without `notes` once blanked the stored description).
  const nameField = useTaskField({
    task: task ?? null,
    projectId: projectId ?? '',
    field: 'name',
    label: 'Name',
    serverValue: task?.name ?? '',
    // Never persist an empty name (would 400 and wipe the title): show the saved one.
    toPatch: (v) => (v.trim() === '' ? null : { name: v.trim() }),
    mutate: updateTask.mutate,
  });
  const notesField = useTaskField({
    task: task ?? null,
    projectId: projectId ?? '',
    field: 'notes',
    label: 'Description',
    serverValue: task?.notes ?? '',
    toPatch: (v) => ({ notes: v }),
    mutate: updateTask.mutate,
    idleMs: IDLE_COMMIT_MS,
  });
  const descScrollRef = useRef(0);
  // Name and Description commit on blur, but unstaged composer text does not, so
  // whatever leaves through `requestLeave` (a section, "Back to schedule") asks
  // first. Shell navigation (sidebar, browser back) is not guarded.
  const [composerDirty, setComposerDirty] = useState(false);
  const leaveGuard = useLeaveGuard({ dirty: composerDirty });
  useEffect(() => {
    descScrollRef.current = 0;
  }, [task?.id]);

  // All registered sections (priority-sorted), filtered by canRender for this
  // task — same contract as the drawer; on a full page we show every tab's
  // sections in one column rather than behind tabs.
  const sections = useMemo(() => {
    if (!task) return [];
    // A phase (summary that groups real WBS work) has a structural, non-subtask
    // child — the Subtasks section gates on this so its section is dropped here
    // exactly as its tab is hidden in the drawer (#1750).
    const hasStructuralChildren = (tasks ?? []).some(
      (t) => t.parentId === task.id && t.isSubtask !== true,
    );
    return registry.get('task_detail.section').filter(
      // `user` gates Enterprise-only sections; OSS canRender predicates read only
      // `task`. The full page has no separate section-context user (matches the
      // drawer's `sectionContext?.user` being undefined).
      (s) => !s.canRender || s.canRender({ user: undefined, task, hasStructuralChildren }),
    );
  }, [task, tasks]);

  const advancedSections = sections.filter((s) => s.planningDetail);

  const backLink = projectRef ? `/projects/${projectRef}/schedule` : '/';

  if (!task) {
    return (
      <div className="mx-auto max-w-3xl p-6">
        <Link
          to={backLink}
          className="text-sm text-brand-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1"
        >
          ← Back to schedule
        </Link>
        {error && !isLoading ? (
          <QueryErrorState message="Couldn't load this task." className="mt-8" />
        ) : isLoading ? (
          <p role="status" className="mt-8 text-center text-sm text-neutral-text-secondary">
            Loading task…
          </p>
        ) : (
          // Warm not-found (rule 177). The page reads the whole project task list,
          // so there is no per-task 403/404 to branch on — the copy names both
          // causes (removed/moved, or no access) rather than guessing one.
          <EmptyState
            className="mt-8"
            icon={SearchIcon}
            title="This task may have been deleted or moved"
            description="It may have been removed, moved to another project, or you may no longer have access to it."
            action={
              <Link
                to={backLink}
                className="inline-flex h-9 items-center rounded-control bg-brand-primary px-4 text-sm font-medium text-neutral-text-inverse hover:bg-brand-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1"
              >
                Go to the schedule
              </Link>
            }
          />
        )}
      </div>
    );
  }

  const wbsPrefix = task.wbs ? `${task.wbs} — ` : '';
  const accessibleTitle = `${wbsPrefix}${nameField.value || task.name}`;

  return (
    <div className="h-full overflow-y-auto bg-app-canvas">
      <div className="mx-auto max-w-3xl p-6">
        <Link
          to={backLink}
          onClick={(e) => {
            // A modified click opens a new tab and leaves this page as it is.
            if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
            e.preventDefault();
            requestLeave(() => void navigate(backLink));
          }}
          className="text-sm text-brand-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1"
        >
          ← Back to schedule
        </Link>
        {task.canDelete === true && (
          <TaskDeleteMenu
            task={task}
            projectId={projectId ?? null}
            className="float-right h-11 w-11"
            onLeave={() => void navigate(backLink)}
          />
        )}

        {/* sr-only heading keeps the page's landmark/heading structure stable for
            AT and tests while the visible title is an inline editable input. */}
        <h1 className="sr-only">{accessibleTitle}</h1>
        <div className="mt-3 flex items-baseline gap-2">
          {task.wbs && (
            <span className="tppm-mono shrink-0 text-sm font-semibold text-neutral-text-secondary">
              {task.wbs}
            </span>
          )}
          <input
            id="task-page-name"
            aria-label="Task name"
            value={nameField.value}
            onChange={(e) => nameField.onChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.currentTarget.blur();
              if (e.key === 'Escape') nameField.cancel();
            }}
            onBlur={nameField.commit}
            aria-invalid={nameField.write?.status === 'failed' || undefined}
            // Read-only for non-editors renders as plain heading text (no border,
            // no caret) so it never invites an edit that would 403 (ADR-0133).
            readOnly={!canEdit}
            className={[
              'min-w-0 flex-1 bg-transparent border-none px-0 rounded-control',
              'font-display text-2xl font-semibold text-neutral-text-primary',
              fieldWriteClass(nameField.write),
              canEdit
                ? 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1'
                : 'cursor-default focus:outline-none',
            ].join(' ')}
          />
          <TaskSaveReadout taskId={task.id} />
        </div>
        <FieldWriteStatus write={nameField.write} inputId="task-page-name" />

        <div className="mt-4">
          <TaskScheduleStrip task={task} projectId={projectId} canEdit={canEdit} />
        </div>

        {/* Description — part of the drawer's curated layout there, but the deep-work
            page must show (and edit) it too. */}
        <div className="mt-5">
          <TaskDescriptionField
            value={notesField.value}
            onChange={notesField.onChange}
            onBlur={notesField.commit}
            onCancel={notesField.cancel}
            write={notesField.write}
            changedElsewhere={notesField.changedElsewhere}
            readOnly={!canEdit}
            scrollTopRef={descScrollRef}
          />
        </div>

        {/* The full task detail — the same sections the drawer hosts. */}
        <div className="mt-5 overflow-hidden rounded-card border border-neutral-border bg-neutral-surface">
          <ComposerDirtyProvider onDirtyChange={setComposerDirty}>
            <SectionList
              sections={sections.filter((s) => !(foldPlanning && s.planningDetail))}
              taskId={task.id}
              projectId={projectId ?? ''}
              userRole={userRole}
              canEdit={canEdit}
            />
            {foldPlanning && advancedSections.length > 0 && (
              <PlanningDisclosure
                label="Advanced"
                summary={advancedSections.map((s) => s.title).join(', ')}
                testId="task-page-advanced"
                className="border-t border-neutral-border [&>button]:px-4"
              >
                {() => (
                  <SectionList
                    sections={advancedSections}
                    taskId={task.id}
                    projectId={projectId ?? ''}
                    userRole={userRole}
                    canEdit={canEdit}
                    firstOpen={false}
                  />
                )}
              </PlanningDisclosure>
            )}
          </ComposerDirtyProvider>
        </div>
      </div>
      {leaveGuard.guardOpen && (
        <UnsavedChangesDialog
          onKeepEditing={leaveGuard.keepEditing}
          onDiscard={leaveGuard.discard}
        />
      )}
    </div>
  );
}
