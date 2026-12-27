import { ROW_VOCABULARY } from './rowVocabulary';
import { isNearCriticalByFloat } from './nearCritical';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from 'react';
import type { Task } from '@/types';
import {
  registry,
  type DrawerSectionContext,
  type DrawerSectionRegistration,
  type DrawerSectionTab,
} from '@/lib/widget-registry';
import { useNavigate } from 'react-router';
import { usePageSearchParams } from '@/hooks/usePageSearchParams';
import { setSearchParam } from '@/hooks/useUrlSelectedId';
import { WhyCriticalSection } from './whyCritical/WhyCriticalSection';
import { WhyCriticalBadge } from './whyCritical/WhyCriticalBadge';
import type { BandKind } from './whyCritical/whyCriticalModel';
import {
  DialogFooter,
  UnsavedChangesDialog,
  useDirtyDraft,
  useUnsavedChangesGuard,
} from '@/components/dialog';
import { TaskDraftProvider, type TaskDraftBinding } from './TaskDraftContext';
import { ComposerDirtyProvider } from './ComposerDirtyContext';
import { useLeaveGuard } from './leaveGuard';
import { TaskViewLinks } from './TaskViewLinks';
import { useScheduleTasks } from '@/hooks/useScheduleTasks';
import { useUpdateTask } from '@/hooks/useTaskMutations';
import { useIterationLabel } from '@/hooks/useIterationLabel';
import { useCurrentUserRole } from '@/hooks/useCurrentUserRole';
import { useLastTaskStore } from '@/stores/lastTaskStore';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { useFocusTrap } from '@/hooks/useFocusTrap';
import { canEditTask } from '@/lib/roles';
import { describeWriteRefusal, type WriteRefusal } from '@/lib/writeRefusal';
import { formatChord } from '@/lib/platform';
import { ABBREVIATIONS } from '@/lib/abbreviations';
import { Button } from '@/components/Button';
import { Tooltip } from '@/components/Tooltip';
import { HeaderEstimateChip } from './HeaderEstimateChip';
import { CollapsibleSection } from './sections/CollapsibleSection';
import { SectionErrorBoundary } from './sections/SectionErrorBoundary';
import { rowKindLabel, rowKindNoun } from './rowKindNoun';
import { TaskScheduleStrip } from './TaskScheduleStrip';
import { TaskSummaryStrip } from './TaskSummaryStrip';
import { DrawerRecentActivity } from './DrawerRecentActivity';
import { TaskDescriptionField } from './TaskDescriptionField';
import { AddDetailRow } from './AddDetailRow';
import { useDrawerSectionStore, revealKey } from '@/stores/drawerSectionStore';
import { registerOssDrawerSections } from './sections';

// Register OSS sections at module init — Enterprise registers in its own
// init module. Both must run before the first drawer render; both are
// idempotent so the order doesn't matter.
registerOssDrawerSections();

/** Drawer deep-link param naming a Details section to scroll to (#4892). */
const DRAWER_SECTION_PARAM = 'drawerSection';
const WHY_CRITICAL_SECTION = 'why-critical';

/** Fixed tab order for the redesigned drawer (#962). */
const TAB_DEFS: ReadonlyArray<{ id: DrawerSectionTab; label: string }> = [
  { id: 'details', label: 'Details' },
  { id: 'subtasks', label: 'Subtasks' },
  { id: 'activity', label: 'Activity' },
  { id: 'files', label: 'Files' },
];

/**
 * The task's own scalar columns that batch behind the Save/Cancel bar (#1977).
 * Everything else — status, progress, assignees, labels, and every registry
 * section (estimates, dependencies, sprint, …) — mutates immediately through
 * its own endpoint (the web-rule 217 carve-out for instant-toggle / relational
 * controls), so only these two live in the deferred draft.
 */
interface ScalarDraft {
  name: string;
  notes: string;
  // Three-point (PERT) estimate columns, staged as strings (the `<input
  // type="number">` empty state is '' → null on save) and bound into
  // EstimatesTab via TaskDraftContext (#1985).
  optimistic: string;
  mostLikely: string;
  pessimistic: string;
}

const EMPTY_DRAFT: ScalarDraft = {
  name: '',
  notes: '',
  optimistic: '',
  mostLikely: '',
  pessimistic: '',
};

const numOrEmpty = (v: number | null | undefined): string => (v != null ? String(v) : '');

function toDraft(task: Task): ScalarDraft {
  return {
    name: task.name,
    notes: task.notes ?? '',
    optimistic: numOrEmpty(task.optimisticDuration),
    mostLikely: numOrEmpty(task.mostLikelyDuration),
    pessimistic: numOrEmpty(task.pessimisticDuration),
  };
}

/** Parse a staged estimate string to a number, or null for empty/non-finite. */
function parseEstimate(s: string): number | null {
  const t = s.trim();
  if (t === '') return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

/**
 * The changed keys of the batched PATCH, diffing draft against baseline. Shared
 * by handleSave, saveAndOpen (Save & open), and Cmd/Ctrl+S so all three persist
 * the SAME set — the #1985 estimate keys can't be dropped on one path.
 */
function buildScalarPatch(
  draft: ScalarDraft,
  baseline: ScalarDraft,
): {
  name?: string;
  notes?: string;
  optimistic_duration?: number | null;
  most_likely_duration?: number | null;
  pessimistic_duration?: number | null;
} {
  const patch: ReturnType<typeof buildScalarPatch> = {};
  if (draft.name !== baseline.name) patch.name = draft.name;
  if (draft.notes !== baseline.notes) patch.notes = draft.notes;
  if (draft.optimistic !== baseline.optimistic)
    patch.optimistic_duration = parseEstimate(draft.optimistic);
  if (draft.mostLikely !== baseline.mostLikely)
    patch.most_likely_duration = parseEstimate(draft.mostLikely);
  if (draft.pessimistic !== baseline.pessimistic)
    patch.pessimistic_duration = parseEstimate(draft.pessimistic);
  return patch;
}

/** Join conflicting-field labels into a readable subject, e.g. "Name",
 *  "Name and Estimates", "Name, Description and Estimates" (#2172). */
function formatConflictLabels(labels: string[]): string {
  if (labels.length <= 1) return labels[0] ?? '';
  if (labels.length === 2) return `${labels[0]} and ${labels[1]}`;
  return `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]}`;
}

/** True when the staged estimate triple is complete AND out of order — the
 *  server 400s this (#1982), so Save is gated on it. A partial triple is fine. */
function estimateTripleInvalid(draft: ScalarDraft): boolean {
  const o = parseEstimate(draft.optimistic);
  const m = parseEstimate(draft.mostLikely);
  const p = parseEstimate(draft.pessimistic);
  return o != null && m != null && p != null && !(o <= m && m <= p);
}

export interface TaskDetailDrawerProps {
  task: Task | null;
  projectId: string;
  onClose: () => void;
  /**
   * Render the "Why critical" Details section and header badge (#4892). Only the
   * Schedule view passes this: the section never appears in My Tasks, the board
   * drawer or navigation.
   */
  showWhyCritical?: boolean;
  /** Open another task in this drawer (a Why-critical task link). */
  onOpenTask?: (taskId: string) => void;
  /**
   * The project's effective near-critical float threshold in working days
   * (`effective_near_critical_threshold_days`). A task whose `totalFloat` is
   * within it qualifies for Why critical before the payload arrives (#4892).
   */
  nearCriticalThresholdDays?: number | null;
  /**
   * Optional context passed to each section's `canRender(ctx)` predicate.
   * Sections use this to hide entirely when a feature is not licensed/available;
   * pass the current user object so Enterprise sections can gate visibility.
   */
  sectionContext?: { user?: unknown };
  /**
   * Optional best-effort focus-restore target on close (#1978, web-rule 264d).
   * The drawer's triggering element is ephemeral on most hosts (a canvas-drawn
   * Gantt bar has no DOM node; a Board popover / ⌘K palette unmounts before the
   * drawer opens), so on close the drawer walks a ladder: the captured opener if
   * it's still connected → this host target → the host container → never
   * `<body>`. A host returns the most precise still-connected node it has (Board:
   * the task's card; Schedule: the focusable canvas viewport; ⌘K: `<main>`).
   */
  getRestoreTarget?: (taskId: string) => HTMLElement | null;
  /**
   * Called when a swap-while-dirty is canceled via "Keep editing" (#1978). The
   * host already moved its selection to the clicked task before the drawer saw
   * the swap, so the drawer keeps rendering the current task and asks the host to
   * restore the prior selection highlight. No-op safe for hosts with no
   * persistent selection highlight (Schedule/Board pass it; ⌘K needn't).
   */
  onSwapCanceled?: (keptTaskId: string) => void;
  /**
   * Read mode (#3812, ADR-0776 §5, web rule 302) — the editor's own Author/Read
   * toggle (Alt+A), threaded down the same way #3809 threaded it into
   * `TaskListPanel`/`TaskListRow`. Distinct from RBAC `canEdit`: it is the
   * editor's own choice, not a missing entitlement, so fields stay reachable
   * and typeable (rule 302) — only the Save commit refuses. Defaults to
   * `false` for hosts with no author-mode concept (Board, Sprints, ⌘K).
   */
  readOnly?: boolean;
  /**
   * Called instead of committing when Save (button or Cmd/Ctrl+S) fires while
   * `readOnly` is true. The drawer has no toast surface of its own — each host
   * owns how the refusal is announced (Schedule shows its own action toast
   * with the row's `READ_ONLY_REFUSAL` message, matching #3809). Omit on a
   * host that never sets `readOnly`.
   */
  onReadOnlyRefusal?: () => void;
}

/**
 * Right-side slide-in drawer hosting registry-driven sections grouped into four
 * tabs — Details / Subtasks / Activity / Files (#962, "Direction B").
 *
 * The tab is a presentation grouping layered on top of the ADR-0050 priority
 * ladder: sections still register against `task_detail.section` with a
 * priority and a `tab` (defaulting to `details` for backward compatibility, so
 * Enterprise-registered sections keep rendering). Within a tab the first
 * section is expanded and the rest start collapsed, preserving ADR-0050's
 * lazy-load (a section's TanStack Query hooks fire only when its tab is active
 * and it is expanded).
 *
 * Edit model (#1977): the task's own scalar columns — name and description —
 * batch behind an explicit Save/Cancel bar built on the shared `@/components/
 * dialog` primitives (`useDirtyDraft` + `useUnsavedChangesGuard` + `DialogFooter`
 * + `UnsavedChangesDialog`), the same contract StoryDetailDrawer uses (web-rule
 * 217). There is no auto-flush: Esc / close / expand while dirty raise the
 * unsaved-changes guard instead of silently saving, and switching tabs keeps the
 * draft intact. Everything else — status, progress, assignees, labels, and every
 * registry section — keeps its immediate mutation (the rule-217 carve-out), so
 * only name/description can ever raise the bar.
 *
 * Container (#1978, web-rule 264): the desktop shell is a TRUE non-modal
 * inspector — `aria-modal="false"`, no Tab focus-trap, no scrim — so the
 * Gantt/Board behind it stays live and clickable and clicking another bar/card
 * swaps the drawer's task (parity with the backlog/risk drawers, rules
 * 89/164/185). Mobile stays a modal 85vh bottom sheet (`aria-modal="true"` +
 * focus-trap). A swap or close while the name/notes draft is dirty raises the
 * shared unsaved-changes guard rather than silently clobbering the draft; focus
 * moves in on open and restores best-effort to the host trigger on close.
 *
 * Desktop ≥ md: 540px slide-in. Mobile < md: 85vh bottom sheet.
 */
export function TaskDetailDrawer({
  task: taskProp,
  projectId,
  onClose,
  sectionContext,
  getRestoreTarget,
  onSwapCanceled,
  readOnly = false,
  onReadOnlyRefusal,
  showWhyCritical = false,
  onOpenTask,
  nearCriticalThresholdDays = null,
}: TaskDetailDrawerProps) {
  const isMobile = useBreakpoint() === 'sm';
  // Why critical (#4892): `?drawerSection=why-critical` sits beside the host's
  // `?task=` param, written with replace so it adds no history entry.
  const [searchParams, setSearchParams] = usePageSearchParams();
  const drawerSectionParamOn = searchParams.get(DRAWER_SECTION_PARAM) === WHY_CRITICAL_SECTION;
  // The task the param applies to: the first task the drawer shows while it is
  // present. A task link (onOpenTask) moving to another task must not carry the
  // param over, or the section would mount for a task that does not qualify.
  const [deepLinkTaskId, setDeepLinkTaskId] = useState<string | null>(null);
  const [whyCriticalFocusNonce, setWhyCriticalFocusNonce] = useState(0);
  const [chainBand, setChainBand] = useState<{
    taskId: string;
    band: BandKind | null;
    float: number | null;
  } | null>(null);
  // Once mounted for a task the section stays until the task changes or the
  // drawer closes, so a recompute that drops the band changes it in place
  // ("no longer critical") instead of unmounting it under the reader.
  const [whyCriticalStickyFor, setWhyCriticalStickyFor] = useState<string | null>(null);

  // The task actually rendered. Normally tracks the `task` prop, but during a
  // swap-while-dirty it deliberately LAGS the prop: the host has already moved
  // its selection to the clicked task, yet the drawer keeps showing the current
  // task (with its unsaved draft) until the swap guard resolves (#1978).
  const [renderedTask, setRenderedTask] = useState<Task | null>(taskProp);
  const task = renderedTask;
  const deepLinkedWhyCritical =
    drawerSectionParamOn && (deepLinkTaskId === null || deepLinkTaskId === task?.id);
  useEffect(() => {
    const id = task?.id ?? null;
    if (!drawerSectionParamOn) {
      if (deepLinkTaskId !== null) setDeepLinkTaskId(null);
      return;
    }
    if (id === null) return;
    if (deepLinkTaskId === null) {
      setDeepLinkTaskId(id);
    } else if (deepLinkTaskId !== id) {
      // Keep deepLinkTaskId until the URL drops the param (the branch above
      // resets it): resetting here would re-adopt the stale param for `id`.
      setSearchParam(setSearchParams, DRAWER_SECTION_PARAM, null);
    }
  }, [drawerSectionParamOn, task?.id, deepLinkTaskId, setSearchParams]);

  const isOpen = task !== null;
  const drawerTitle = task ? `${task.wbs ? task.wbs + ' — ' : ''}${task.name}` : '';

  const closeButtonRef = useRef<HTMLButtonElement>(null);
  // Captured on open for the focus-restore ladder on close (web-rule 264d).
  const openerRef = useRef<HTMLElement | null>(null);

  const { tasks: allTasks, links: allLinks } = useScheduleTasks();
  const {
    mutate: updateTask,
    isPending: isSaving,
    error: saveError,
    reset: resetSaveMutation,
  } = useUpdateTask();
  // The server's own refusal (#3332). The drawer batches name, description and
  // the estimate triple into one PATCH, so the refusal is as likely to be a 400
  // naming the offending field as a 403 on the project — and "Couldn't save —
  // try again" discarded both, then advised the one action a 4xx has already
  // ruled out.
  const saveRefusal = useMemo(
    () =>
      describeWriteRefusal(saveError, `Couldn't save the ${rowKindNoun(task, allTasks ?? [])}.`),
    [saveError, task, allTasks],
  );
  const hasSaveError = saveRefusal !== null;
  // 1046: thread the viewer's project role into the sections so write controls
  // (add link, add attachment, edit description) are hidden from Viewers instead
  // of surfacing affordances that 403 on submit. `role` is null while it loads.
  const { role: userRole } = useCurrentUserRole(projectId);
  const navigate = useNavigate();

  // Remember the opened task for the ⌘K "Log time on <last task>" action (#1211);
  // `<LastTaskRecorder>` persists it per user.
  const setLastOpened = useLastTaskStore((s) => s.setOpened);
  const openedTaskId = task?.id;
  const openedTaskName = task?.name;
  const openedTaskRef = task ? (task.qualifiedId ?? (task.wbs || null)) : null;
  useEffect(() => {
    if (!openedTaskId || !openedTaskName) return;
    setLastOpened({
      taskId: openedTaskId,
      projectId,
      name: openedTaskName,
      ref: openedTaskRef,
    });
  }, [setLastOpened, openedTaskId, openedTaskName, openedTaskRef, projectId]);

  const [activeTab, setActiveTab] = useState<DrawerSectionTab>('details');

  // Deferred scalar form (name + description + the three-point estimate) on the
  // shared editable-surface contract (web-rule 217). draft/baseline/dirty +
  // revert + post-save re-snapshot come from the hook; these columns batch
  // behind Save. Estimates reach EstimatesTab via TaskDraftContext (#1985).
  const {
    draft,
    setField: setDraftField,
    baseline,
    dirty,
    reset,
    commit,
    markSaved,
    commitField,
  } = useDirtyDraft<ScalarDraft>(task ? toDraft(task) : EMPTY_DRAFT);

  // Retire the refusal on the edit that could have fixed it (web-rule 376).
  // A refusal is a statement about the payload that WAS submitted, so the moment
  // the draft changes it is unowned — "Enter a valid date." still on screen after
  // the user entered a valid date is the product stating something false, and
  // that only became a defect once #3332 made the sentence specific enough to be
  // wrong. Wrapped at the one setter every field goes through, so the next field
  // added inherits it rather than needing to remember.
  const setField = useCallback<typeof setDraftField>(
    (key, value) => {
      if (hasSaveError) resetSaveMutation();
      setDraftField(key, value);
    },
    [hasSaveError, resetSaveMutation, setDraftField],
  );

  // Swap-while-dirty latch (#1978): when the host points the drawer at a
  // different task while the draft is dirty, park the incoming task here and
  // raise the swap guard instead of reseeding (which would silently clobber the
  // draft — the latent bug this feature exposes).
  const [pendingTask, setPendingTask] = useState<Task | null>(null);
  const [swapGuardOpen, setSwapGuardOpen] = useState(false);

  // Unstaged free-text in a composer (comment / reply / decision-log note) is
  // invisible to the scalar draft, so before #2153 an Escape or a task-swap
  // destroyed it silently. Composers report their text via ComposerDirtyContext;
  // this feeds the dismiss/swap decision below (`guardDirty`) but NOT the Save
  // bar, which only ever persists the scalar fields.
  const [composerDirty, setComposerDirty] = useState(false);

  // Deleted-out-from-under-a-dirty-draft latch (#2054). A WebSocket
  // `task_deleted` drops the task from the cache, so the host's `task` prop goes
  // null while the user has half-written edits. Rather than blink the drawer
  // away and discard them (the swap path is elaborately guarded; the delete path
  // was not), we keep the current task + its draft on screen and raise a warning
  // banner offering "Copy my text".
  const [deletedExternally, setDeletedExternally] = useState(false);

  const taskId = task?.id;

  // The dismiss/swap guard fires on either an unsaved scalar draft OR unstaged
  // composer text — both are destroyed by a silent close or reseed (#2153).
  // Kept separate from the scalar `dirty` used by the Save bar / estimate gating.
  const guardDirty = dirty || composerDirty;

  // Read the latest guard-dirty flag from the identity effect without making it a
  // dependency (that would re-run the identity logic on every keystroke).
  const guardDirtyRef = useRef(guardDirty);
  guardDirtyRef.current = guardDirty;
  // Same trick for the task list: the prop→null branch needs the *current* task
  // set to decide "was this a deliberate deselect (task still exists) or a
  // delete out from under me (task gone)?" without re-running on every fetch.
  const allTasksRef = useRef(allTasks);
  allTasksRef.current = allTasks;

  // Reconcile the `task` prop into the rendered task on an IDENTITY change
  // (open / close / swap). A clean swap (or open) adopts the incoming task and
  // reseeds the draft immediately — the fast cross-reference path. A dirty swap
  // parks the incoming task and raises the guard, keeping the current task and
  // its draft on screen. A prop→null (host close) drops everything. A server
  // update to the SAME task never reseeds (identity unchanged) — the concurrent-
  // edit banner surfaces it instead of clobbering the draft.
  const propId = taskProp?.id ?? null;
  useEffect(() => {
    const currentId = renderedTask?.id ?? null;
    if (propId === currentId) return; // same identity — freshness handled below
    if (taskProp === null) {
      // A deliberate close (X / Esc / backdrop) runs the unsaved-changes guard
      // first, which `reset()`s the draft before `onClose` clears the host
      // selection — so a `taskProp→null` while `dirty` is still true can only
      // mean the task was deleted out from under us (#2054). Confirm it's really
      // gone from the cache (not merely deselected while somehow dirty) before
      // hijacking the close: keep the task + draft on screen and raise the
      // banner instead of discarding half-written edits.
      const prev = renderedTask;
      const currentTasks = allTasksRef.current ?? [];
      const deleted =
        prev !== null &&
        guardDirtyRef.current &&
        currentTasks.length > 0 &&
        !currentTasks.some((t) => t.id === prev.id);
      if (deleted) {
        setDeletedExternally(true);
        return;
      }
      setRenderedTask(null);
      setPendingTask(null);
      setSwapGuardOpen(false);
      setDeletedExternally(false);
      return;
    }
    if (renderedTask === null || !guardDirtyRef.current) {
      setRenderedTask(taskProp);
      commit(toDraft(taskProp));
      setActiveTab('details');
      setDeletedExternally(false);
      return;
    }
    setPendingTask(taskProp);
    setSwapGuardOpen(true);
    // Identity-triggered only; `commit` is stable, dirty is read via ref.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [propId]);

  // Retire the refusal when the drawer changes SUBJECT (web-rule 376, #3332).
  //
  // `useUpdateTask()` is instantiated once and this component is rendered with no
  // `key` (it holds `renderedTask` in state precisely so a dirty swap can lag the
  // prop), so one mutation instance spans every task the user visits — and
  // TanStack keeps `error` until the next `mutate()` or an explicit `reset()`.
  // Without this, refusing a save on task A and then discarding into task B left
  // "You do not have permission to edit this task." attached to a row the user
  // had never submitted, the moment B's first edit remounted the save bar.
  // Keyed on the rendered id rather than hung off each swap path (clean adopt,
  // dirty-guard discard, Save & open), so a future fourth path inherits it.
  const renderedTaskId = renderedTask?.id ?? null;
  const lastSubjectRef = useRef<string | null>(renderedTaskId);
  useEffect(() => {
    // Only on an actual CHANGE of subject. Firing on mount would be a harmless
    // no-op in production (a fresh mutation carries no error) and a vacuous test
    // everywhere else — a spec that preloads a refusal would have it wiped before
    // its first assertion, which reads as the feature working.
    if (lastSubjectRef.current === renderedTaskId) return;
    lastSubjectRef.current = renderedTaskId;
    resetSaveMutation();
  }, [renderedTaskId, resetSaveMutation]);

  // Keep the rendered task object fresh while its identity is unchanged, so a
  // server/WebSocket update to the same task (e.g. the concurrent-edit banner's
  // live notes) flows through without reseeding a DIRTY draft. An untouched draft
  // (nothing typed since the seed) is reseeded along with it: there is no edit to
  // protect, and a stale seed would otherwise be shown — and written back by the
  // next save with a current baseVersion — over a value that arrived later (#3382:
  // a row that gained its `notes` after the first seed). The same rule the task
  // page applies; the host is expected not to hand this drawer a slim row at all,
  // so this is the second line.
  useEffect(() => {
    if (taskProp && renderedTask && taskProp.id === renderedTask.id && taskProp !== renderedTask) {
      setRenderedTask(taskProp);
      if (!guardDirtyRef.current && !dirty) commit(toDraft(taskProp));
    }
    // `dirty` is read, not watched: a draft edit must not re-run the freshness pass.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [taskProp, renderedTask]);

  // Concurrent-edit signal across ALL five staged fields (#2172). For a given
  // staged column, "changed elsewhere" means the live server value drifted from
  // the baseline we opened/last-saved from AND from what the user has typed —
  // someone else saved that field while this draft was open. Previously only
  // `notes` was watched, so a concurrent name/estimate change showed nothing and
  // was silently overwritten on the 409-Reload-retry path. The name of each
  // conflicting field is surfaced in the save bar so the user can reopen before
  // clobbering; the three estimate columns collapse to one "Estimates" token.
  const liveDraft = task ? toDraft(task) : EMPTY_DRAFT;
  const fieldChangedElsewhere = (field: keyof ScalarDraft): boolean =>
    task !== null &&
    dirty &&
    liveDraft[field] !== baseline[field] &&
    liveDraft[field] !== draft[field];
  const notesChangedElsewhere = fieldChangedElsewhere('notes');
  const conflictLabels = [
    fieldChangedElsewhere('name') ? 'Name' : null,
    notesChangedElsewhere ? 'Description' : null,
    fieldChangedElsewhere('optimistic') ||
    fieldChangedElsewhere('mostLikely') ||
    fieldChangedElsewhere('pessimistic')
      ? 'Estimates'
      : null,
  ].filter(Boolean) as string[];

  // An out-of-order complete estimate triple would 400 server-side (#1982), so
  // Save is gated on it everywhere (bar button, Cmd+S, Save & open).
  const estimateInvalid = estimateTripleInvalid(draft);

  const changedEstimates =
    draft.optimistic !== baseline.optimistic ||
    draft.mostLikely !== baseline.mostLikely ||
    draft.pessimistic !== baseline.pessimistic;

  // The estimate slice of the draft, handed to EstimatesTab via context (#1985).
  // A section binds only when `taskId` matches its own task (the swap latch keeps
  // renderedTask ahead of the host selection during a dirty swap).
  const estimateBinding = useMemo<TaskDraftBinding | null>(() => {
    if (!task) return null;
    return {
      taskId: task.id,
      values: {
        optimistic: draft.optimistic,
        mostLikely: draft.mostLikely,
        pessimistic: draft.pessimistic,
      },
      changed: {
        optimistic: draft.optimistic !== baseline.optimistic,
        mostLikely: draft.mostLikely !== baseline.mostLikely,
        pessimistic: draft.pessimistic !== baseline.pessimistic,
      },
      setField: (k, v) => setField(k, v),
      commitField: (k, v) => commitField(k, v),
    };
  }, [
    task,
    draft.optimistic,
    draft.mostLikely,
    draft.pessimistic,
    baseline.optimistic,
    baseline.mostLikely,
    baseline.pessimistic,
    setField,
    commitField,
  ]);

  // Save = one PATCH carrying only the changed scalar keys (name/notes + the
  // #1985 estimate columns), then re-baseline to the snapshot that was SENT on
  // success so the bar clears without waiting on a refetch — while an edit typed
  // during the flight stays dirty rather than reading as saved (#3658).
  // `baseVersion` opts this drawer save into
  // ADR-0217 field-level merge so a concurrent overlapping edit 409s (surfacing
  // the conflict toast via useUpdateTask.onError) instead of silently last-writer-
  // wins — matching the board TaskFormModal (#2038).
  const handleSave = useCallback(() => {
    if (!task || estimateInvalid) return;
    // Read mode (#3812, ADR-0776 §5, web rule 302): the draft stays present and
    // dirty — only the commit refuses, with a reason, the same way the row's
    // own rename refuses (#3809) rather than the fields being disabled up front
    // with no explanation to offer.
    if (readOnly) {
      onReadOnlyRefusal?.();
      return;
    }
    const patch = buildScalarPatch(draft, baseline);
    if (Object.keys(patch).length === 0) return;
    // Captured at fire time: Cancel can revert `draft` while this PATCH is in
    // flight, and the baseline must become exactly what was SENT (#2062, #3658).
    const sent = draft;
    updateTask(
      { id: task.id, projectId, baseVersion: task.serverVersion, ...patch },
      { onSuccess: () => markSaved(sent) },
    );
  }, [
    task,
    estimateInvalid,
    projectId,
    draft,
    baseline,
    updateTask,
    markSaved,
    readOnly,
    onReadOnlyRefusal,
  ]);

  // Expand → full-page focus view (ADR-0124). A dirty draft is guarded on its
  // own path so Discard navigates to a fresh editable load (Keep editing stays).
  // Declared before the close guard so its Escape listener can stand down while
  // this guard is up (see escapeToClose below).
  const [expandGuardOpen, setExpandGuardOpen] = useState(false);

  // Close / Esc: prompt the unsaved-changes guard when dirty, else close. Revert
  // the draft on close so reopening the same task (identity unchanged → no
  // reseed) never flashes a stale dirty draft. Suspend the guard's document
  // Escape listener while the expand guard is showing — otherwise Esc there
  // would also fire requestClose and silently swap the expand prompt (whose
  // Discard navigates) for the close prompt (whose Discard just closes).
  // Focus-restore ladder (web-rule 264d): the captured opener if still usable →
  // the host-provided target → the app `<main>` region → never `<body>`. Mobile
  // is handled by the bottom-sheet focus-trap's own restore, so this is a
  // desktop-only no-op ladder there.
  const restoreFocus = useCallback(() => {
    if (isMobile) return;
    const usable = (el: HTMLElement | null): el is HTMLElement =>
      !!el && el.isConnected && el.offsetParent !== null;
    const opener = openerRef.current;
    if (usable(opener)) {
      opener.focus();
      return;
    }
    const hostTarget = taskId ? (getRestoreTarget?.(taskId) ?? null) : null;
    if (usable(hostTarget)) {
      hostTarget.focus();
      return;
    }
    const main = document.querySelector('main');
    if (main instanceof HTMLElement) {
      if (!main.hasAttribute('tabindex')) main.setAttribute('tabindex', '-1');
      main.focus();
    }
  }, [isMobile, taskId, getRestoreTarget]);

  const closeAndReset = useCallback(() => {
    restoreFocus();
    reset();
    setSearchParam(setSearchParams, DRAWER_SECTION_PARAM, null);
    onClose();
  }, [restoreFocus, reset, onClose, setSearchParams]);
  // A section navigating away (the "View Decisions" toast) unmounts or covers
  // the drawer, so it is guarded like Expand: Discard closes, then navigates.
  const leaveGuard = useLeaveGuard({
    dirty: guardDirty,
    onLeave: () => {
      if (!task) return;
      reset();
      onClose();
    },
  });
  const { requestClose, guardOpen, keepEditing, discard } = useUnsavedChangesGuard({
    dirty: guardDirty,
    onClose: closeAndReset,
    escapeToClose: isOpen && !expandGuardOpen && !swapGuardOpen && !leaveGuard.guardOpen,
  });

  // Deleted-externally banner verbs (#2054). "Copy my text" lets the user
  // rescue their unsaved draft to the clipboard before dismissing (the task is
  // gone server-side, so there is nothing left to save into); Dismiss tears the
  // now-orphaned drawer down via the normal close path (reset + focus restore).
  const kindLabel = rowKindLabel(task, allTasks ?? []);
  const [copiedDraft, setCopiedDraft] = useState(false);
  const handleCopyDeletedDraft = useCallback(() => {
    // The blank-name fallback takes the neutral noun (#3031): a name is a type
    // claim about a row whose name was never set. The prefix is the row's
    // declared kind (#3051), since the drawer opens for milestones and phases too.
    const parts = [`${kindLabel}: ${draft.name || ROW_VOCABULARY.minted.untitledRow}`];
    if (draft.notes.trim()) parts.push('', 'Notes:', draft.notes);
    const estimates = [
      draft.optimistic.trim() && `Optimistic: ${draft.optimistic}`,
      draft.mostLikely.trim() && `Most likely: ${draft.mostLikely}`,
      draft.pessimistic.trim() && `Pessimistic: ${draft.pessimistic}`,
    ].filter((line): line is string => Boolean(line));
    if (estimates.length) parts.push('', 'Estimates:', ...estimates);
    void navigator.clipboard?.writeText(parts.join('\n')).then(
      () => {
        setCopiedDraft(true);
        setTimeout(() => setCopiedDraft(false), 2000);
      },
      () => {
        /* Clipboard blocked (permissions/insecure origin) — the text is still on
           screen for a manual copy; swallow rather than crash the banner. */
      },
    );
  }, [kindLabel, draft.name, draft.notes, draft.optimistic, draft.mostLikely, draft.pessimistic]);
  const handleDismissDeleted = useCallback(() => {
    setDeletedExternally(false);
    closeAndReset();
  }, [closeAndReset]);

  const doExpand = useCallback(() => {
    if (!task) return;
    reset();
    onClose();
    void navigate(`/projects/${projectId}/tasks/${task.id}`);
  }, [task, projectId, reset, onClose, navigate]);
  const handleExpand = useCallback(() => {
    // Expanding to the full page unmounts the drawer (and its composers), so an
    // unstaged comment/note is lost the same way a swap loses it — guard on the
    // combined dirty, not just the scalar draft (#2153).
    if (guardDirty) setExpandGuardOpen(true);
    else doExpand();
  }, [guardDirty, doExpand]);

  // Tab-switch keeps the dirty draft intact — the bar docks below the tabpanel,
  // so nothing is lost or silently saved when moving between tabs.
  const changeTab = useCallback(
    (next: DrawerSectionTab) => {
      setActiveTab(next);
      if (next !== 'details') setSearchParam(setSearchParams, DRAWER_SECTION_PARAM, null);
    },
    [setSearchParams],
  );

  // Swap-while-dirty guard verbs (#1978, web-rule 264c). All three resolve the
  // pending swap: Keep editing stays on the current task (and asks the host to
  // restore its selection highlight, which already moved to the clicked task);
  // Discard & open drops the draft and adopts the pending task; Save & open
  // persists the current task then adopts the pending one (staying on the dialog
  // with an inline error if the save fails — never dropping the pending task).
  const reseedTo = useCallback(
    (next: Task) => {
      setRenderedTask(next);
      commit(toDraft(next));
      setActiveTab('details');
      setPendingTask(null);
      setSwapGuardOpen(false);
      setDeletedExternally(false);
    },
    [commit],
  );
  const keepSwapEditing = useCallback(() => {
    // Ignore a cancel (Escape) while a "Save & open" is in flight: the buttons
    // and backdrop are already disabled, but Escape isn't — and canceling now
    // would race the pending onSuccess, which would still reseed to the task the
    // user just abandoned and desync the host selection (ux-review, #1978).
    if (isSaving) return;
    setSwapGuardOpen(false);
    setPendingTask(null);
    if (renderedTask) onSwapCanceled?.(renderedTask.id);
  }, [isSaving, renderedTask, onSwapCanceled]);
  const discardAndOpen = useCallback(() => {
    if (!pendingTask) return;
    reset();
    reseedTo(pendingTask);
  }, [pendingTask, reset, reseedTo]);
  const saveAndOpen = useCallback(() => {
    // An out-of-order estimate would 400 — keep the guard open (no-op) so the
    // user returns to the drawer and the validation message; never drop the
    // pending task.
    if (!renderedTask || !pendingTask || estimateInvalid) return;
    const patch = buildScalarPatch(draft, baseline);
    const next = pendingTask;
    if (Object.keys(patch).length === 0) {
      reseedTo(next);
      return;
    }
    // baseVersion → ADR-0217 field-merge/409 on the save-and-swap path too (#2038).
    updateTask(
      { id: renderedTask.id, projectId, baseVersion: renderedTask.serverVersion, ...patch },
      { onSuccess: () => reseedTo(next) },
    );
  }, [
    renderedTask,
    pendingTask,
    estimateInvalid,
    draft,
    baseline,
    projectId,
    updateTask,
    reseedTo,
  ]);

  // Cmd/Ctrl+S saves when dirty (matches the settings shell). Only intercept the
  // browser "save page" shortcut when there is actually something to save.
  useEffect(() => {
    if (!isOpen) return undefined;
    function onKey(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && (e.key === 's' || e.key === 'S')) {
        // Nothing to save (clean), or the task was deleted out from under us
        // (#2054) so a PATCH would just 404 — let the browser shortcut through.
        if (!dirty || deletedExternally) return;
        e.preventDefault();
        handleSave();
      }
    }
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [isOpen, dirty, deletedExternally, handleSave]);

  // Capture the element that had focus when the drawer opened, for the close-
  // time focus-restore ladder (web-rule 264d). Declared BEFORE the focus-in
  // effect below so on an open it grabs the real trigger, not the Close button
  // we are about to focus. Desktop only — mobile restore is the trap's job.
  const wasOpenRef = useRef(false);
  useEffect(() => {
    if (isOpen && !wasOpenRef.current) {
      const el = document.activeElement;
      openerRef.current =
        !isMobile && el instanceof HTMLElement && el !== document.body ? el : null;
    }
    wasOpenRef.current = isOpen;
  }, [isOpen, isMobile]);

  // Move focus to Close on open so keyboard users land somewhere sensible.
  // Desktop only: the mobile bottom-sheet focus-trap seats its own initial focus.
  // A `drawerSection=why-critical` deep link hands focus to that heading instead.
  const whyCriticalDeepLinkFocus = showWhyCritical && deepLinkedWhyCritical;
  useEffect(() => {
    if (isOpen && !isMobile && !whyCriticalDeepLinkFocus) {
      const id = setTimeout(() => closeButtonRef.current?.focus(), 50);
      return () => clearTimeout(id);
    }
    return undefined;
    // The deep-link flag is read at open time; flipping it later must not refocus.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, isMobile, taskId]);

  // Esc is owned by the unsaved-changes guard (escapeToClose) so a dirty drawer
  // prompts instead of closing — no separate Esc effect here.

  // Focus trap: the desktop drawer is NON-modal (web-rule 264a) — no trap, the
  // Gantt/Board behind stays keyboard-reachable. Only the mobile bottom sheet is
  // modal, so the trap engages solely at the `sm` breakpoint (mirroring
  // StoryDetailDrawer). Suspended while any guard dialog is up so the guard's own
  // trap owns the Tab cycle.
  const mobileTrapRef = useFocusTrap<HTMLDivElement>(
    isMobile && isOpen && !guardOpen && !expandGuardOpen && !swapGuardOpen && !leaveGuard.guardOpen,
  );

  // Read sections from the registry once per render. The registry sorts by
  // priority on register() so no sort here. Filter by canRender so Enterprise
  // sections that gate on license disappear cleanly.
  const sections = useMemo(() => {
    if (!task) return [];
    // A phase — a summary that groups real WBS work — has at least one structural
    // (non-subtask) child. The Subtasks section gates on this so its tab is hidden
    // on a phase but stays visible on a leaf that already has subtasks (#1750).
    const hasStructuralChildren = (allTasks ?? []).some(
      (t) => t.parentId === task.id && t.isSubtask !== true,
    );
    const ctx = { user: sectionContext?.user, task, hasStructuralChildren };
    return registry.get('task_detail.section').filter(
      (s) => !s.canRender || s.canRender(ctx),
    );
  }, [task, sectionContext?.user, allTasks]);

  // Progressive disclosure (ADR-0605, #2315): for each section that declares an
  // `isPopulated` predicate, record whether it has content for THIS task. Reads
  // the already-warm schedule cache (tasks + links) plus the server's own
  // emptiness annotations (#2317) so no section query fires. Sections without a
  // predicate (e.g. Enterprise registrations) are absent from the map and stay
  // always-shown. `false` here = collapse behind the Details-tab "Add detail"
  // affordance instead of an empty header.
  const sectionPopulated = useMemo(() => {
    const map: Record<string, boolean> = {};
    if (!task) return map;
    const ctx: DrawerSectionContext = {
      user: sectionContext?.user,
      task,
      tasks: allTasks,
      links: allLinks,
    };
    for (const s of sections) {
      if (s.isPopulated) map[s.id] = s.isPopulated(ctx);
    }
    return map;
  }, [sections, task, sectionContext?.user, allTasks, allLinks]);

  // Group the filtered sections by tab (default `details`), preserving the
  // priority order the registry already sorted them into.
  const sectionsByTab = useMemo(() => {
    const map: Record<DrawerSectionTab, DrawerSectionRegistration[]> = {
      details: [],
      subtasks: [],
      activity: [],
      files: [],
    };
    for (const s of sections) map[s.tab ?? 'details'].push(s);
    return map;
  }, [sections]);

  // Subtask done/total for the Subtasks tab badge — derived from the already
  // loaded schedule cache so it costs no extra fetch (an Activity/Files count
  // would force eager fetching, which ADR-0050's lazy-load deliberately avoids).
  const subtaskStats = useMemo(() => {
    if (!task) return { total: 0, done: 0 };
    const subs = (allTasks ?? []).filter((t) => t.parentId === task.id && t.isSubtask === true);
    return {
      total: subs.length,
      done: subs.filter((t) => t.status === 'COMPLETE').length,
    };
    // Only the task identity matters for which children to count, not every
    // field mutation on the task object.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allTasks, task?.id]);

  // Hide a non-details tab that has no registered sections (e.g. Subtasks for a
  // milestone — its section's canRender returns false). Details always shows
  // (it carries the schedule strip + description).
  const visibleTabs = TAB_DEFS.filter((t) => t.id === 'details' || sectionsByTab[t.id].length > 0);

  const whyCriticalTaskId = task?.id ?? null;
  // The schedule task list carries `totalFloat` but no band, so a near-critical
  // task is recognized from the project's threshold until the payload's own
  // band arrives (the band is what WhyCriticalSection reports back via onBand).
  const floatNearCritical = task !== null && isNearCriticalByFloat(task, nearCriticalThresholdDays);
  const qualifiesForWhyCritical =
    showWhyCritical &&
    task !== null &&
    (task.isCritical ||
      deepLinkedWhyCritical ||
      floatNearCritical ||
      (chainBand?.taskId === task.id && chainBand.band === 'near_critical'));
  useEffect(() => {
    if (qualifiesForWhyCritical && whyCriticalTaskId) setWhyCriticalStickyFor(whyCriticalTaskId);
  }, [qualifiesForWhyCritical, whyCriticalTaskId]);
  const whyCriticalMounted =
    qualifiesForWhyCritical ||
    (whyCriticalTaskId !== null && whyCriticalStickyFor === whyCriticalTaskId);
  // A deep link opens Details and focuses the section heading once per task.
  const deepLinkConsumedFor = useRef<string | null>(null);
  useEffect(() => {
    if (!showWhyCritical || !deepLinkedWhyCritical || !whyCriticalTaskId) return;
    if (deepLinkConsumedFor.current === whyCriticalTaskId) return;
    deepLinkConsumedFor.current = whyCriticalTaskId;
    setActiveTab('details');
    setWhyCriticalFocusNonce((n) => n + 1);
  }, [showWhyCritical, deepLinkedWhyCritical, whyCriticalTaskId]);
  const handleWhyCriticalBand = useCallback(
    (band: BandKind | null, float: number | null) => {
      if (whyCriticalTaskId) setChainBand({ taskId: whyCriticalTaskId, band, float });
    },
    [whyCriticalTaskId],
  );
  const handleBadgeActivate = useCallback(() => {
    // The param this writes is not a fresh deep link: do not focus twice.
    deepLinkConsumedFor.current = whyCriticalTaskId;
    setDeepLinkTaskId(whyCriticalTaskId);
    setActiveTab('details');
    setSearchParam(setSearchParams, DRAWER_SECTION_PARAM, WHY_CRITICAL_SECTION);
    setWhyCriticalFocusNonce((n) => n + 1);
  }, [setSearchParams, whyCriticalTaskId]);
  const ownBand = chainBand && task && chainBand.taskId === task.id ? chainBand : null;
  const whyCritical: WhyCriticalDrawerProps | null = showWhyCritical
    ? {
        mounted: whyCriticalMounted,
        focusNonce: whyCriticalFocusNonce,
        // The payload's band wins once it arrives; before that the schedule task
        // list's `is_critical` + `total_float` drive the badge.
        badgeBand:
          ownBand?.band ??
          (task?.isCritical ? 'critical' : floatNearCritical ? 'near_critical' : null),
        badgeFloat: ownBand?.float ?? task?.totalFloat ?? null,
        onBadgeActivate: handleBadgeActivate,
        onBand: handleWhyCriticalBand,
        onOpenTask,
        wide: !isMobile,
      }
    : null;

  // Both shells are always mounted (CSS picks one), so the Why-critical section
  // mounts only in the shell for the current breakpoint: one query observer,
  // one `#why-critical` heading.
  const renderContent = (desktopShell: boolean) =>
    task && (
      // Provide the estimate draft to the registry sections (EstimatesTab opts in
      // via useTaskDraft); a section that ignores it keeps its immediate mutation
      // — the DrawerSectionProps contract is unchanged (#1985, ADR-0439).
      <TaskDraftProvider value={estimateBinding}>
        <ComposerDirtyProvider onDirtyChange={setComposerDirty}>
          <DrawerContent
            task={task}
            projectId={projectId}
            userRole={userRole}
            drawerTitle={drawerTitle}
            closeButtonRef={closeButtonRef}
            onRequestClose={requestClose}
            onExpand={handleExpand}
            showViewLinks={desktopShell}
            tabs={visibleTabs}
            activeTab={activeTab}
            onTabChange={changeTab}
            sectionsByTab={sectionsByTab}
            sectionPopulated={sectionPopulated}
            subtaskStats={subtaskStats}
            draftName={draft.name}
            onNameChange={(v) => setField('name', v)}
            changedName={draft.name !== baseline.name}
            draftNotes={draft.notes}
            onNotesChange={(v) => setField('notes', v)}
            changedNotes={draft.notes !== baseline.notes}
            changedEstimates={changedEstimates}
            estimateInvalid={estimateInvalid}
            notesChangedElsewhere={notesChangedElsewhere}
            conflictLabels={conflictLabels}
            deletedExternally={deletedExternally}
            copiedDraft={copiedDraft}
            onCopyDeletedDraft={handleCopyDeletedDraft}
            onDismissDeleted={handleDismissDeleted}
            dirty={dirty}
            isSaving={isSaving}
            readOnly={readOnly}
            // While the swap guard is up it owns the refusal: both surfaces are
            // mounted at once (the guard fires only when dirty, which is exactly
            // when the save bar is up), so passing it to both inserts two
            // `role="alert"` nodes with identical text in one commit — announced
            // twice, and one of them behind the scrim (web-rule 372b).
            saveRefusal={swapGuardOpen ? null : saveRefusal}
            onSave={handleSave}
            onCancel={reset}
            whyCritical={
              whyCritical && {
                ...whyCritical,
                mounted: whyCritical.mounted && desktopShell === !isMobile,
              }
            }
          />
        </ComposerDirtyProvider>
      </TaskDraftProvider>
    );

  return (
    <>
      {/* Mobile backdrop — requests close (guarded when dirty); desktop has no backdrop */}
      {isOpen && (
        <div
          className="fixed inset-0 bg-black/30 md:hidden z-30"
          aria-hidden="true"
          onClick={requestClose}
        />
      )}

      {/* Desktop: 540px right-side slide-in — a TRUE non-modal inspector
          (web-rule 264a). aria-modal="false" and no focus trap: keyboard focus
          can reach the Gantt/Board behind it, which stays live and clickable
          (clicking another bar/card swaps the drawer's task). No scrim on desktop
          (rule 185).

          Closed is a TRANSFORM, not an unmount: `renderedTask` is the dirty-swap
          rescue latch (#1978), so unmounting would destroy the draft it exists to
          preserve. The closed shell must therefore leave the a11y tree explicitly —
          `aria-hidden` + `invisible` — exactly as MonteCarloDetailPanel and
          ResourceOverallocationDrawer already do. Without it every schedule route
          carries a permanent `role="dialog"` whose accessible name is '' (#3545). */}
      <div
        role="dialog"
        aria-modal="false"
        aria-label={drawerTitle}
        aria-hidden={!isOpen}
        className={[
          'hidden md:flex fixed inset-y-0 right-0 w-[540px] flex-col',
          'bg-neutral-surface border-l border-neutral-border z-40',
          // v2 fluidity (ADR-0126, rule 185): slide on the brand ease (proto .26s).
          // motion-safe so users (and e2e, #1655) with prefers-reduced-motion get
          // an instant snap instead of a transform that Playwright's stability
          // check races against.
          // `visibility` is in the property list on purpose: it is not covered by
          // `transition-transform`, so without it the closed shell's `invisible`
          // applies at frame 0 and the drawer vanishes instead of sliding out.
          // Discrete interpolation flips it at the END of the transform (rule 405).
          'motion-safe:transition-[transform,visibility] duration-slow ease-brand',
          isOpen ? 'translate-x-0' : 'translate-x-full invisible pointer-events-none',
        ].join(' ')}
      >
        {renderContent(true)}
      </div>

      {/* Mobile: 85vh bottom sheet — stays MODAL (web-rule 264a): aria-modal
          ="true" + the focus trap (mobileTrapRef) + the backdrop above. */}
      <div
        ref={mobileTrapRef}
        role="dialog"
        aria-modal="true"
        aria-label={drawerTitle}
        aria-hidden={!isOpen}
        className={[
          'md:hidden fixed inset-x-0 bottom-0 z-40',
          'rounded-t-card bg-neutral-surface border-t border-neutral-border',
          'h-[85vh] flex flex-col',
          'motion-safe:transition-[transform,visibility] duration-200',
          isOpen ? 'translate-y-0' : 'translate-y-full invisible pointer-events-none',
        ].join(' ')}
      >
        <div
          className="w-8 h-1 rounded-full bg-neutral-border mx-auto mt-3 mb-2 shrink-0"
          aria-hidden="true"
        />
        {renderContent(false)}
      </div>

      {/* Unsaved-changes guard — shared prompt (web-rule 217). One instance for
          the close/Esc/backdrop path, a second for expand so Discard navigates
          to the full page rather than merely closing. */}
      {guardOpen && <UnsavedChangesDialog onKeepEditing={keepEditing} onDiscard={discard} />}
      {expandGuardOpen && (
        <UnsavedChangesDialog
          onKeepEditing={() => setExpandGuardOpen(false)}
          onDiscard={() => {
            setExpandGuardOpen(false);
            doExpand();
          }}
        />
      )}
      {leaveGuard.guardOpen && (
        <UnsavedChangesDialog
          onKeepEditing={leaveGuard.keepEditing}
          onDiscard={leaveGuard.discard}
        />
      )}
      {/* Swap-while-dirty guard (#1978, web-rule 264c) — three verbs, all of
          which resolve the pending swap: Keep editing (Esc) · Discard & open ·
          Save & open (primary, autofocus). Fires only on a dirty swap; clean
          swaps reseed instantly with no dialog. */}
      {swapGuardOpen && renderedTask && pendingTask && (
        <UnsavedChangesDialog
          title="Unsaved changes"
          body={`You have unsaved edits to “${renderedTask.name}”. Open “${pendingTask.name}” anyway?`}
          onKeepEditing={keepSwapEditing}
          onDiscard={discardAndOpen}
          discardLabel="Discard & open"
          onSaveAndContinue={saveAndOpen}
          saveAndContinueLabel="Save & open"
          saving={isSaving}
          error={saveRefusal}
        />
      )}
    </>
  );
}

interface DrawerContentProps {
  task: Task;
  projectId: string;
  userRole?: number | null;
  drawerTitle: string;
  closeButtonRef: RefObject<HTMLButtonElement | null>;
  onRequestClose: () => void;
  onExpand: () => void;
  /** Desktop shell only: the phone layouts cannot scroll to a row or card. */
  showViewLinks: boolean;
  tabs: ReadonlyArray<{ id: DrawerSectionTab; label: string }>;
  activeTab: DrawerSectionTab;
  onTabChange: (tab: DrawerSectionTab) => void;
  sectionsByTab: Record<DrawerSectionTab, DrawerSectionRegistration[]>;
  /** Per-section content presence for the current task (ADR-0605, #2315). Keyed
   *  by section id; only sections with an `isPopulated` predicate appear.
   *  `false` collapses the section behind the Details-tab "Add detail" row. */
  sectionPopulated: Record<string, boolean>;
  subtaskStats: { total: number; done: number };
  draftName: string;
  onNameChange: (value: string) => void;
  changedName: boolean;
  draftNotes: string;
  onNotesChange: (value: string) => void;
  changedNotes: boolean;
  /** Any of the three-point estimate fields is staged-dirty (#1985). */
  changedEstimates: boolean;
  /** The staged estimate triple is complete but out of order — blocks Save (#1982). */
  estimateInvalid: boolean;
  notesChangedElsewhere: boolean;
  /** Human labels of the staged fields the server changed under the open draft
   *  (#2172) — named in the save bar so a concurrent edit isn't silently
   *  overwritten. Empty when nothing drifted. */
  conflictLabels: string[];
  /** The rendered task was deleted by someone else while the draft was dirty
   * (#2054) — show the rescue banner and suppress the (now-futile) Save bar. */
  deletedExternally: boolean;
  copiedDraft: boolean;
  onCopyDeletedDraft: () => void;
  onDismissDeleted: () => void;
  dirty: boolean;
  isSaving: boolean;
  /** The server's refusal from the batched scalar PATCH, or `null` (#3332). */
  saveRefusal: WriteRefusal | null;
  /** Read mode (#3812, web rule 302) — the editor's own choice, not a missing
   *  entitlement. Distinct from RBAC `canEdit` below: the header's "View only"
   *  chip gets a second, distinguishing condition, but no field is disabled
   *  because of it — only `onSave` refuses. */
  readOnly: boolean;
  onSave: () => void;
  onCancel: () => void;
  /** Why critical section + header badge (#4892); `null` outside the Schedule view. */
  whyCritical: WhyCriticalDrawerProps | null;
}

/** Why-critical wiring threaded from the drawer shell into its content. */
interface WhyCriticalDrawerProps {
  mounted: boolean;
  focusNonce: number;
  badgeBand: BandKind | null;
  badgeFloat: number | null;
  onBadgeActivate: () => void;
  onBand: (band: BandKind | null, float: number | null) => void;
  onOpenTask?: (taskId: string) => void;
  wide: boolean;
}

/**
 * Names the bar's scope for AT: which staged fields changed. The three estimate
 * fields collapse to one "Estimates" token (the per-field • carries the precise
 * locality, #1985).
 */
function unsavedChangesStatusText(
  changedName: boolean,
  changedNotes: boolean,
  changedEstimates: boolean,
): string {
  const changedLabels = [
    changedName ? 'Name' : null,
    changedNotes ? 'Description' : null,
    changedEstimates ? 'Estimates' : null,
  ].filter(Boolean) as string[];
  return changedLabels.length ? `Unsaved changes: ${changedLabels.join(', ')}` : 'Unsaved changes';
}

/** Tooltip and accessible name for the "View only" chip; RBAC wins over Read mode. */
function viewOnlyLabels(canEdit: boolean): { title: string; ariaLabel: string } {
  if (!canEdit) {
    return {
      title: 'Viewer access — ask an admin for edit access',
      ariaLabel: 'View only — Viewer access, ask an admin for edit access',
    };
  }
  return {
    title: `Read mode — press ${formatChord('alt+a')} to switch to Author mode`,
    ariaLabel: `View only — Read mode, press ${formatChord('alt+a')} to switch to Author mode`,
  };
}

/**
 * Header + tab strip + active-tab body + save bar, rendered inside both the
 * desktop slide-in and the mobile bottom-sheet shells.
 */
function DrawerContent({
  task,
  projectId,
  userRole,
  drawerTitle,
  closeButtonRef,
  onRequestClose,
  onExpand,
  showViewLinks,
  tabs,
  activeTab,
  onTabChange,
  sectionsByTab,
  sectionPopulated,
  subtaskStats,
  draftName,
  onNameChange,
  changedName,
  draftNotes,
  onNotesChange,
  changedNotes,
  changedEstimates,
  estimateInvalid,
  notesChangedElsewhere,
  conflictLabels,
  deletedExternally,
  copiedDraft,
  onCopyDeletedDraft,
  onDismissDeleted,
  dirty,
  isSaving,
  saveRefusal,
  readOnly,
  onSave,
  onCancel,
  whyCritical,
}: DrawerContentProps) {
  const { tasks: allTasks } = useScheduleTasks();
  // Progressive-disclosure state (ADR-0605, #2315): which empty optional
  // sections the user re-added via "Add detail", and the configurable iteration
  // label for the Sprint add-button (SprintSection registers a static title —
  // resolved at the render boundary, ADR-0111/#862).
  const revealed = useDrawerSectionStore((s) => s.revealed);
  const revealSection = useDrawerSectionStore((s) => s.reveal);
  // Used by the "Activity →" handoff to open the feed it navigates to (#2448).
  const openSection = useDrawerSectionStore((s) => s.setOpen);
  const iterationLabel = useIterationLabel(projectId);

  // Which staged fields changed — names the bar's scope for sighted users (the
  // per-field • markers) and for AT (the sr-only live region below). The three
  // estimate fields collapse to one "Estimates" token (the per-field • carries
  // the precise locality, #1985).
  const statusText = unsavedChangesStatusText(changedName, changedNotes, changedEstimates);
  // WAI-ARIA tab pattern (#1022): ArrowLeft/Right move selection+focus across
  // the tablist so a keyboard user reaches a sibling tab without Tab-cycling
  // through the active panel's content. Focus follows selection (automatic
  // activation) since switching tabs is cheap here.
  const tabRefs = useRef<Record<string, HTMLButtonElement | null>>({});

  // Last Description textarea scrollTop, kept alive across tab switches (issue
  // 1048). DrawerContent stays mounted while the drawer is open, but the Details
  // panel — and the Description field inside it — unmounts when another tab is
  // active, so the scroll cache has to live one level up from the field. Reset
  // it when the task identity changes so a long scroll doesn't leak to the next
  // task opened in the same drawer.
  const descScrollRef = useRef(0);
  useEffect(() => {
    descScrollRef.current = 0;
  }, [task.id]);

  const handleTabKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const idx = tabs.findIndex((t) => t.id === activeTab);
    if (idx === -1) return;
    const nextIdx =
      e.key === 'ArrowRight' ? (idx + 1) % tabs.length : (idx - 1 + tabs.length) % tabs.length;
    const nextId = tabs[nextIdx].id;
    onTabChange(nextId);
    tabRefs.current[nextId]?.focus();
  };

  // Effective edit/delete capability for this drawer (ADR-0133, 1144). Prefer
  // the server-derived per-task verdict; fall back to the client role rule only
  // when the field is absent (pre-field synced rows / optimistic local creates),
  // so a Viewer never sees a flash of editable controls and Scheduler /
  // Member-on-others-tasks / PO cases the client rule gets wrong are corrected.
  const canEdit = task.canEdit ?? canEditTask(userRole);

  return (
    <>
      {/* Header — chips row, editable name, tab strip */}
      <div className="shrink-0 px-4 pt-3 border-b border-neutral-border bg-neutral-surface">
        <div className="flex items-center gap-2 mb-2">
          {task.wbs && (
            <span className="tppm-mono text-xs font-semibold text-neutral-text-secondary px-1.5 py-0.5 rounded-chip bg-neutral-surface-sunken">
              {task.wbs}
            </span>
          )}
          <HeaderEstimateChip task={task} projectId={projectId} />
          {whyCritical ? (
            <WhyCriticalBadge
              band={whyCritical.badgeBand}
              float={whyCritical.badgeFloat}
              onActivate={whyCritical.onBadgeActivate}
            />
          ) : (
            task.isCritical && (
              // `ABBREVIATIONS.CRITICAL` (#2454, rule 287) — the same shared
              // definition the grid's TaskRow/OutlineRow CP badge uses, rather
              // than a second inline wording of the same token.
              <Tooltip content={ABBREVIATIONS.CRITICAL}>
                <span
                  role="img"
                  aria-label="On the critical path"
                  className="text-xs font-semibold text-semantic-on-critical bg-semantic-critical px-1.5 py-0.5 rounded-chip focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1"
                >
                  CP
                </span>
              </Tooltip>
            )
          )}
          {/* "View only" indicator (ADR-0133, 1143). A muted, neutral read-state
              chip — not a warning — present whenever the drawer is non-editable,
              so the absence of write controls is never ambiguous ("is it a bug or
              am I not allowed?"). The lock glyph is decorative; the accessible
              name carries the full reason.
              #3812 extends the condition to the editor's own Read-mode choice
              (ADR-0776 §5), with distinct copy from the RBAC reason (rule 302):
              a Viewer has no entitlement to grant back; an editor in Read mode
              can undo the state themselves with Alt+A. RBAC wins when both are
              true — it is the more fundamental limit. */}
          {(!canEdit || readOnly) && (
            <span
              className="inline-flex items-center gap-1 text-xs font-medium text-neutral-text-secondary bg-neutral-surface-sunken px-1.5 py-0.5 rounded-chip"
              title={viewOnlyLabels(canEdit).title}
              role="img"
              aria-label={viewOnlyLabels(canEdit).ariaLabel}
            >
              <svg
                width="11"
                height="11"
                viewBox="0 0 16 16"
                fill="none"
                aria-hidden="true"
                className="shrink-0"
              >
                <rect
                  x="3"
                  y="7"
                  width="10"
                  height="7"
                  rx="1.5"
                  stroke="currentColor"
                  strokeWidth="1.4"
                />
                <path
                  d="M5 7V5a3 3 0 0 1 6 0v2"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  strokeLinecap="round"
                />
              </svg>
              View only
            </span>
          )}
          <div className="flex-1" />
          {/* Icon-only: Tooltip surfaces the aria-label (#2454, rule 287);
              describe={false} since it would otherwise restate the label. */}
          <Tooltip content="Expand to full page" describe={false}>
            <button
              type="button"
              onClick={onExpand}
              aria-label="Expand to full page"
              className="w-11 h-11 flex items-center justify-center rounded-control text-neutral-text-secondary
                hover:text-neutral-text-primary hover:bg-neutral-surface-raised
                focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1"
            >
              <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path
                  d="M6 2H2v4M10 2h4v4M6 14H2v-4M10 14h4v-4"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
          </Tooltip>
          <button
            ref={closeButtonRef}
            type="button"
            onClick={onRequestClose}
            aria-label={`Close ${rowKindNoun(task, allTasks ?? [])} detail`}
            className="w-11 h-11 -mr-1.5 flex items-center justify-center rounded-control text-neutral-text-secondary
              hover:text-neutral-text-primary hover:bg-neutral-surface-raised
              focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1"
          >
            ×
          </button>
        </div>

        {/* Hidden heading keeps the dialog's accessible structure + gives tests
            a stable title node; the visible title is an inline editable input. */}
        <h2 className="sr-only">{drawerTitle}</h2>
        <div className="flex items-baseline gap-1.5 mb-2">
          <input
            aria-label={`${rowKindLabel(task, allTasks ?? [])} name`}
            value={draftName}
            onChange={(e) => onNameChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.currentTarget.blur();
            }}
            // ADR-0133/1142: the title is read-only for non-editors. A readOnly
            // input renders as plain text (bg-transparent, no border) and drops the
            // edit focus ring + caret so it never invites an edit that would 403.
            readOnly={!canEdit}
            className={[
              'min-w-0 flex-1 bg-transparent border-none outline-none px-0',
              'text-xl font-semibold tracking-tight text-neutral-text-primary rounded-control',
              canEdit
                ? 'focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1'
                : 'cursor-default focus:outline-none',
            ].join(' ')}
          />
          {/* Unsaved marker — decorative; the sr-only status region carries the
              accessible "unsaved changes in Name" announcement, so no `title`
              (#2454, rule 287): a Tooltip trigger cannot sit inside this
              aria-hidden dot, and the meaning it would add is already spoken
              by that status region. */}
          {changedName && (
            <span aria-hidden="true" className="shrink-0 text-lg leading-none text-brand-primary">
              •
            </span>
          )}
        </div>

        {showViewLinks && <TaskViewLinks task={task} projectId={projectId} />}

        {/* Tabs — arrow-key handling lives on each focusable tab button rather
            than the tablist (the tablist itself is not a tab stop). */}
        <div
          role="tablist"
          aria-label={`${rowKindLabel(task, allTasks ?? [])} detail sections`}
          className="flex gap-1 -mb-px"
        >
          {tabs.map((tab) => {
            const selected = tab.id === activeTab;
            const showCount = tab.id === 'subtasks' && subtaskStats.total > 0;
            return (
              <button
                key={tab.id}
                ref={(el) => {
                  tabRefs.current[tab.id] = el;
                }}
                type="button"
                role="tab"
                id={`drawer-tab-${tab.id}`}
                aria-controls={`drawer-panel-${tab.id}`}
                aria-selected={selected}
                // Roving tabindex: the tablist is a single Tab stop; ArrowLeft/
                // Right move between tabs (WAI-ARIA tab pattern).
                tabIndex={selected ? 0 : -1}
                onKeyDown={handleTabKeyDown}
                onClick={() => onTabChange(tab.id)}
                className={[
                  'inline-flex items-center gap-1.5 px-3 py-2 text-sm border-b-2 -mb-px',
                  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1 focus-visible:rounded-control',
                  selected
                    ? 'border-brand-primary text-brand-primary font-semibold'
                    : 'border-transparent text-neutral-text-secondary font-medium hover:text-neutral-text-primary',
                ].join(' ')}
              >
                {tab.label}
                {showCount && (
                  <span className="tppm-mono text-xs px-1 rounded-chip bg-neutral-surface-sunken text-neutral-text-secondary">
                    {subtaskStats.done}/{subtaskStats.total}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>

      {/* Deleted-by-someone-else rescue banner (#2054). Raised only when the
          task vanished from the cache while the name/notes/estimate draft was
          dirty — the drawer keeps the draft on screen instead of blinking away,
          and offers to copy the text to the clipboard before the (now orphaned)
          drawer is dismissed. role="alert" so AT announces it immediately. */}
      {deletedExternally && (
        <div
          role="alert"
          className="shrink-0 mx-4 mt-3 rounded-control border border-semantic-warning/40 bg-semantic-warning-bg px-3 py-2.5"
        >
          <p className="text-sm font-medium text-neutral-text-primary">
            This task was deleted by someone else.
          </p>
          <p className="mt-0.5 text-xs text-neutral-text-secondary">
            Your unsaved edits are still shown here but can no longer be saved. Copy your text if
            you need it, then dismiss.
          </p>
          <div className="mt-2 flex gap-2">
            <Button variant="secondary" size="sm" onClick={onCopyDeletedDraft}>
              {copiedDraft ? 'Copied' : 'Copy my text'}
            </Button>
            <Button variant="ghost" size="sm" onClick={onDismissDeleted}>
              Dismiss
            </Button>
          </div>
        </div>
      )}

      {/* Active-tab body — labelled by the active tab so AT announces the
          panel/tab relationship (#1022). Only the active panel is rendered. */}
      <div
        role="tabpanel"
        id={`drawer-panel-${activeTab}`}
        aria-labelledby={`drawer-tab-${activeTab}`}
        tabIndex={0}
        className="flex-1 min-h-0 overflow-y-auto focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-inset"
      >
        {activeTab === 'details' &&
          (() => {
            // The Details tab is a curated layout (#962): the schedule strip,
            // the Overview section's work-state (status/progress/people)
            // rendered inline rather than behind an "Overview" accordion, and
            // the deferred Description. The remaining registered details
            // sections render below — but with progressive disclosure (ADR-0605,
            // #2315): a section that reports itself empty for this task
            // (`sectionPopulated[id] === false`) is folded out of the main flow
            // and offered under a single "Add detail" row instead of showing an
            // empty collapsed header (the drawer-v2 VoC blocker). Populated and
            // just-revealed sections open by default; always-shown sections
            // (no predicate — related-links, recurring, Enterprise) keep the
            // lazy-load collapsed default.
            const overview = sectionsByTab.details.find((s) => s.id === 'overview');
            const OverviewComp = overview?.component;
            const rest = sectionsByTab.details.filter((s) => s.id !== 'overview');
            const isRevealed = (id: string) => revealed[revealKey(task.id, id)] === true;
            const isCollapsedEmpty = (s: DrawerSectionRegistration) =>
              sectionPopulated[s.id] === false && !isRevealed(s.id);
            const present = rest.filter((s) => !isCollapsedEmpty(s));
            const absent = rest.filter(isCollapsedEmpty);
            // Auto-open a section the user just re-added via "Add detail" so they
            // land in it without a second click. Populated sections keep the
            // collapsed-by-default lazy-load (ADR-0050) — showing them is the win;
            // opening them all would re-introduce the query fan-out and flip the
            // established click-to-expand behavior.
            const openIds = new Set(present.filter((s) => isRevealed(s.id)).map((s) => s.id));
            const addItems = absent.map((s) => ({
              id: s.id,
              label: s.id === 'sprint' ? iterationLabel.singular : s.title,
            }));
            return (
              <div>
                <div className="px-4 py-4 space-y-5">
                  {/* Why critical is the FIRST Details section, above every OSS and
                      Enterprise-registered section, and never behind "Add detail". */}
                  {whyCritical?.mounted && (
                    <SectionErrorBoundary sectionTitle="Why critical">
                      <WhyCriticalSection
                        key={task.id}
                        projectId={projectId}
                        taskId={task.id}
                        taskHasSprint={Boolean(task.sprintId)}
                        focusNonce={whyCritical.focusNonce}
                        wide={whyCritical.wide}
                        onOpenTask={whyCritical.onOpenTask}
                        onBand={whyCritical.onBand}
                      />
                    </SectionErrorBoundary>
                  )}
                  <DrawerRecentActivity
                    projectId={projectId}
                    taskId={task.id}
                    // Switch to the Activity tab AND open the merged feed (#2448).
                    // The button promises "view all activity", but every section on
                    // that tab starts collapsed (ADR-0050), so it used to land the
                    // user on four closed headers — and since the feed is now titled
                    // "All events", not one of them even echoes the word the button
                    // used. Opening it costs no extra request: DrawerRecentActivity
                    // already read `useTaskHistory` for its 3-row digest, so the
                    // section mounts against a warm cache.
                    onViewActivity={() => {
                      openSection('activity', true);
                      onTabChange('activity');
                    }}
                  />
                  <TaskSummaryStrip task={task} />
                  <TaskScheduleStrip task={task} projectId={projectId} canEdit={canEdit} />
                  {OverviewComp && (
                    <SectionErrorBoundary sectionTitle="Overview">
                      <OverviewComp
                        taskId={task.id}
                        projectId={projectId}
                        userRole={userRole}
                        canEdit={canEdit}
                      />
                    </SectionErrorBoundary>
                  )}
                  <TaskDescriptionField
                    value={draftNotes}
                    onChange={onNotesChange}
                    changed={changedNotes}
                    changedElsewhere={notesChangedElsewhere}
                    readOnly={!canEdit}
                    scrollTopRef={descScrollRef}
                  />
                </div>
                {present.length > 0 && (
                  <SectionList
                    sections={present}
                    taskId={task.id}
                    projectId={projectId}
                    userRole={userRole}
                    canEdit={canEdit}
                    firstOpen={false}
                    openIds={openIds}
                  />
                )}
                <AddDetailRow items={addItems} onReveal={(id) => revealSection(task.id, id)} />
              </div>
            );
          })()}

        {activeTab !== 'details' && (
          <SectionList
            sections={sectionsByTab[activeTab]}
            taskId={task.id}
            projectId={projectId}
            userRole={userRole}
            canEdit={canEdit}
          />
        )}
      </div>

      {/* AT announcement of the bar's scope — which staged fields are unsaved.
          A polite live region so it never interrupts the user mid-type. */}
      <div className="sr-only" role="status" aria-live="polite">
        {dirty ? statusText : ''}
      </div>

      {/* Save bar (dirty) or Esc hint (clean) — the shared DialogFooter (web-rule
          217) so the task drawer reads the same as every other editable surface.
          Name/description + the three-point estimate stage here (#1985); the
          immediate controls never raise it. `statusText` names which fields
          changed. An out-of-order estimate triple blocks Save (would 400, #1982). */}
      {dirty && !deletedExternally ? (
        <div className="shrink-0 motion-safe:animate-save-bar-slide">
          {/* Concurrent-edit warning naming which staged fields drifted on the
              server while this draft was open (#2172). role="alert" (assertive)
              because acting on the stale bar overwrites someone else's change —
              distinct from the polite unsaved-scope announcement above. */}
          {conflictLabels.length > 0 && (
            <p
              role="alert"
              className="px-4 py-2 border-t border-semantic-at-risk/40 bg-semantic-at-risk-bg text-xs text-semantic-at-risk"
            >
              {formatConflictLabels(conflictLabels)} changed elsewhere since you started editing —
              saving will overwrite {conflictLabels.length > 1 ? 'those changes' : 'that change'}.
            </p>
          )}
          <DialogFooter
            onSave={onSave}
            onCancel={onCancel}
            saving={isSaving}
            saveDisabled={estimateInvalid}
            validationMessage={
              estimateInvalid
                ? 'Estimates must satisfy Optimistic ≤ Most Likely ≤ Pessimistic'
                : null
            }
            statusText={statusText}
            error={saveRefusal}
          />
        </div>
      ) : (
        <div className="px-4 py-2 border-t border-neutral-border bg-neutral-surface-raised text-xs text-neutral-text-secondary shrink-0 hidden md:block">
          <span className="tppm-mono">Esc</span> to close
        </div>
      )}
    </>
  );
}

/**
 * Renders a tab's registered sections in priority order. When `firstOpen` is
 * true the first section is expanded; the rest start collapsed so their queries
 * fire only on expand (ADR-0050 lazy-load, preserved tab-by-tab). The Details
 * tab passes `firstOpen={false}` because its primary content (Overview) is
 * rendered curated above these secondary accordions.
 *
 * `openIds` (ADR-0605) overrides the `firstOpen` heuristic: any section whose id
 * is in the set opens by default (used by the Details tab to auto-expand the
 * populated / just-revealed sections), and sections not in the set stay
 * collapsed. When `openIds` is omitted the `firstOpen && idx === 0` default holds.
 */
export function SectionList({
  sections,
  taskId,
  projectId,
  userRole,
  canEdit,
  firstOpen = true,
  openIds,
}: {
  sections: DrawerSectionRegistration[];
  taskId: string;
  projectId: string;
  userRole?: number | null;
  /** Effective server-derived edit capability for the task (ADR-0133); threaded
   *  to every section so write controls gate off the authoritative verdict. */
  canEdit?: boolean;
  firstOpen?: boolean;
  /** Section ids to open by default, overriding `firstOpen` (ADR-0605, #2315). */
  openIds?: Set<string>;
}) {
  // The 'sprint' section is registered with a static title in the module-level
  // registry (sections/index.ts) which has no project context; resolve the
  // configurable container label here at the render boundary (ADR-0111, #862).
  const itl = useIterationLabel(projectId);
  if (sections.length === 0) {
    return (
      <div className="px-4 py-6 text-sm italic text-neutral-text-secondary">Nothing here yet.</div>
    );
  }
  return (
    <>
      {sections.map((section, idx) => {
        const SectionComponent = section.component;
        const sectionTitle = section.id === 'sprint' ? itl.singular : section.title;
        return (
          <SectionErrorBoundary key={section.id} sectionTitle={sectionTitle}>
            <CollapsibleSection
              id={section.id}
              title={sectionTitle}
              defaultOpen={openIds ? openIds.has(section.id) : firstOpen && idx === 0}
            >
              {() => (
                <SectionComponent
                  taskId={taskId}
                  projectId={projectId}
                  userRole={userRole}
                  canEdit={canEdit}
                />
              )}
            </CollapsibleSection>
          </SectionErrorBoundary>
        );
      })}
    </>
  );
}
