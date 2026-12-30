import { TaskDeleteMenu } from '@/features/taskDelete/TaskActionsMenu';
import { ROW_VOCABULARY } from './rowVocabulary';
import { isNearCriticalByFloat } from './nearCritical';
import {
  useCallback,
  useEffect,
  useId,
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
import { WhatIfSection } from './whatIf/WhatIfSection';
import { canAskWhatIf } from './whatIf/whatIfModel';
import { WhyCriticalSection } from './whyCritical/WhyCriticalSection';
import { WhyCriticalBadge } from './whyCritical/WhyCriticalBadge';
import type { BandKind } from './whyCritical/whyCriticalModel';
import { UnsavedChangesDialog, useUnsavedChangesGuard } from '@/components/dialog';
import { FieldWriteStatus, TaskSaveReadout, fieldWriteClass } from '@/components/FieldWrite';
import {
  CommitGateProvider,
  IDLE_COMMIT_MS,
  useTaskField,
  type CommitGate,
  type TaskField,
} from '@/hooks/useTaskField';
import { fieldWriteKey, useFieldWriteStore } from '@/stores/fieldWriteStore';
import { ComposerDirtyProvider } from './ComposerDirtyContext';
import { useLeaveGuard } from './leaveGuard';
import { TaskViewLinks } from './TaskViewLinks';
import { useScheduleTasks } from '@/hooks/useScheduleTasks';
import { useUpdateTask } from '@/hooks/useTaskMutations';
import { useIterationLabel } from '@/hooks/useIterationLabel';
import type { AuthorModeWord } from './authorModeWord';
import { useProject } from '@/hooks/useProject';
import { useCurrentUserRole } from '@/hooks/useCurrentUserRole';
import { useLastTaskStore } from '@/stores/lastTaskStore';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { useFocusTrap } from '@/hooks/useFocusTrap';
import { canEditTask, foldsPlanningDetail } from '@/lib/roles';
import { PlanningDisclosure } from '@/components/PlanningDisclosure';
import { formatChord } from '@/lib/platform';
import { ABBREVIATIONS } from '@/lib/abbreviations';
import { Button } from '@/components/Button';
import { Tooltip } from '@/components/Tooltip';
import { HeaderEstimateChip } from './HeaderEstimateChip';
import { CollapsibleSection } from './sections/CollapsibleSection';
import { SectionErrorBoundary } from './sections/SectionErrorBoundary';
import { rowKindLabel, rowKindNoun } from './rowKindNoun';
import { OpenHistoryProvider } from './sections/ClassificationFields';
import { TaskScheduleStrip } from './TaskScheduleStrip';
import { DateExplanationSection } from './derivation/DateExplanationSection';
import { canExplainDates } from './derivation/dateDerivationModel';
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

/** The three-point columns, for the text rescued from a task deleted mid-edit. */
const ESTIMATE_RESCUE = [
  ['optimistic_duration', 'optimisticDuration', 'Optimistic'],
  ['most_likely_duration', 'mostLikelyDuration', 'Most likely'],
  ['pessimistic_duration', 'pessimisticDuration', 'Pessimistic'],
] as const;

export interface TaskDetailDrawerProps {
  task: Task | null;
  projectId: string;
  onClose: () => void;
  /**
   * Render the "Why critical" Details section and header badge (#4892), and the
   * "Downstream" what-if below it (#3899). Only the Schedule view passes this:
   * neither appears in My Tasks, the board drawer or navigation.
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
   * Called when a swap away from an unsent comment is canceled via "Keep editing" (#1978). The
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
   * and typeable (rule 302) — only the commit refuses. Defaults to
   * `false` for hosts with no author-mode concept (Board, Sprints, ⌘K).
   */
  readOnly?: boolean;
  /** The host's word for the editing mode: `Amend` once the plan is committed (#3260). */
  authorWord?: AuthorModeWord;
  /**
   * Called instead of committing when the user leaves an edited field while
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
 * Edit model (#3261): there is no Save. Name, description and the estimates each commit
 * when the user leaves them (`useTaskField`), and the immediate controls commit as they
 * always did. A refused write keeps the typed value under the field with Retry and Revert,
 * and stays counted in the shell's status slot after the drawer is closed. Only an unsent
 * comment or note still asks before it is thrown away: it is not a field, and there is no
 * write to fall back on.
 *
 * Container (#1978, web-rule 264): the desktop shell is a TRUE non-modal
 * inspector — `aria-modal="false"`, no Tab focus-trap, no scrim — so the
 * Gantt/Board behind it stays live and clickable and clicking another bar/card
 * swaps the drawer's task (parity with the backlog/risk drawers, rules
 * 89/164/185). Mobile stays a modal 85vh bottom sheet (`aria-modal="true"` +
 * focus-trap). A swap or close commits whatever field was being edited; focus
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
  authorWord = 'Author',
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
  // swap away from an unsent comment it deliberately LAGS the prop: the host has
  // already moved its selection to the clicked task, yet the drawer keeps showing
  // the current one until the swap guard resolves (#1978).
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
  const { mutate: updateTask } = useUpdateTask();
  // 1046: thread the viewer's project role into the sections so write controls
  // (add link, add attachment, edit description) are hidden from Viewers instead
  // of surfacing affordances that 403 on submit. `role` is null while it loads.
  const { role: userRole } = useCurrentUserRole(projectId);
  const foldPlanning = foldsPlanningDetail(useProject(projectId).data?.shows_planning_detail);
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

  // Swap latch (#1978): when the host points the drawer at a different task while a
  // comment is unsent, park the incoming task here and ask first.
  const [pendingTask, setPendingTask] = useState<Task | null>(null);
  const [swapGuardOpen, setSwapGuardOpen] = useState(false);

  // Unstaged free-text in a composer (comment / reply / decision-log note) is
  // not a field and has no write to land in, so an Escape or a task-swap would
  // destroy it silently (#2153). Composers report their text via
  // ComposerDirtyContext; this is the only thing that can raise the guard.
  const [composerDirty, setComposerDirty] = useState(false);

  // Deleted-out-from-under-an-edit latch (#2054). A WebSocket
  // `task_deleted` drops the task from the cache, so the host's `task` prop goes
  // null while the user has half-written edits. Rather than blink the drawer
  // away and discard them (the swap path is elaborately guarded; the delete path
  // was not), we keep the current task + its draft on screen and raise a warning
  // banner offering "Copy my text".
  const [deletedExternally, setDeletedExternally] = useState(false);

  const taskId = task?.id;

  // Leaving a field commits it, unless the host is in Read mode (#3812, ADR-0776 §5, web
  // rule 302: the field stays typeable, only the write refuses, with a reason) or the task
  // no longer exists (#2054: a PATCH could only 404).
  const gate = useMemo<CommitGate>(
    () => ({
      refused: readOnly || deletedExternally,
      announce: () => {
        if (!deletedExternally) onReadOnlyRefusal?.();
      },
    }),
    [readOnly, deletedExternally, onReadOnlyRefusal],
  );
  const nameField = useTaskField({
    task,
    projectId,
    field: 'name',
    label: 'Name',
    serverValue: task?.name ?? '',
    // The server refuses a blank name, and there is no value to keep: show the saved one.
    toPatch: (v) => (v.trim() === '' ? null : { name: v.trim() }),
    mutate: updateTask,
    gate,
  });
  const notesField = useTaskField({
    task,
    projectId,
    field: 'notes',
    label: 'Description',
    serverValue: task?.notes ?? '',
    toPatch: (v) => ({ notes: v }),
    mutate: updateTask,
    idleMs: IDLE_COMMIT_MS,
    gate,
  });
  const hasFailedWrite = useFieldWriteStore((s) =>
    Object.values(s.writes).some((w) => w.taskId === taskId && w.status === 'failed'),
  );

  // Read the latest flags from the identity effect without making them dependencies
  // (that would re-run the identity logic on every keystroke).
  const composerDirtyRef = useRef(composerDirty);
  composerDirtyRef.current = composerDirty;
  const unlandedRef = useRef(false);
  unlandedRef.current = composerDirty || nameField.dirty || notesField.dirty || hasFailedWrite;
  // Same trick for the task list: the prop→null branch needs the *current* task
  // set to decide "was this a deliberate deselect (task still exists) or a
  // delete out from under me (task gone)?" without re-running on every fetch.
  const allTasksRef = useRef(allTasks);
  allTasksRef.current = allTasks;

  // Reconcile the `task` prop into the rendered task on an IDENTITY change
  // (open / close / swap). A swap adopts the incoming task at once; the fields commit
  // themselves to the task they were typed for (`useTaskField`). Only an unsent comment
  // parks the incoming task and raises the guard. A prop→null (host close) drops
  // everything.
  const propId = taskProp?.id ?? null;
  useEffect(() => {
    const currentId = renderedTask?.id ?? null;
    if (propId === currentId) return; // same identity — freshness handled below
    if (taskProp === null) {
      // Null while something typed has not landed can mean the task was deleted out
      // from under the user (#2054). Confirm it's really gone from the cache (not
      // merely deselected) before hijacking the close: keep the task and the text on
      // screen and raise the banner instead of discarding half-written edits.
      const prev = renderedTask;
      const currentTasks = allTasksRef.current ?? [];
      const deleted =
        prev !== null &&
        unlandedRef.current &&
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
    if (renderedTask === null || !composerDirtyRef.current) {
      setRenderedTask(taskProp);
      setActiveTab('details');
      setDeletedExternally(false);
      return;
    }
    setPendingTask(taskProp);
    setSwapGuardOpen(true);
    // Identity-triggered only; the flags are read via refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [propId]);

  // Keep the rendered task object fresh while its identity is unchanged, so a
  // server/WebSocket update to the same task flows through. An untouched field shows the
  // stored value itself, so a value that arrives late is simply shown (#3382).
  useEffect(() => {
    if (taskProp && renderedTask?.id === taskProp.id && taskProp !== renderedTask) {
      setRenderedTask(taskProp);
    }
  }, [taskProp, renderedTask]);

  // Expand → full-page focus view (ADR-0124). An unsent comment is guarded on its
  // own path so Discard navigates (Keep editing stays).
  // Declared before the close guard so its Escape listener can stand down while
  // this guard is up (see escapeToClose below).
  const [expandGuardOpen, setExpandGuardOpen] = useState(false);

  // Delete from the drawer's menu. With unsent text the delete waits for the answer,
  // so Keep editing keeps both the text and the task.
  const [pendingDelete, setPendingDelete] = useState<(() => void) | null>(null);
  const gateDelete = useCallback((proceed: () => void) => {
    if (composerDirtyRef.current) setPendingDelete(() => proceed);
    else proceed();
  }, []);

  // Close / Esc: ask first when a comment is unsent, else close. Suspend the
  // guard's document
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
    setSearchParam(setSearchParams, DRAWER_SECTION_PARAM, null);
    onClose();
  }, [restoreFocus, onClose, setSearchParams]);
  // A section navigating away (the "View Decisions" toast) unmounts or covers
  // the drawer, so it is guarded like Expand: Discard closes, then navigates.
  const leaveGuard = useLeaveGuard({
    dirty: composerDirty,
    onLeave: () => {
      if (!task) return;
      onClose();
    },
  });
  const { requestClose, guardOpen, keepEditing, discard } = useUnsavedChangesGuard({
    dirty: composerDirty,
    onClose: closeAndReset,
    guardLeave: false,
    escapeToClose:
      isOpen && !expandGuardOpen && !swapGuardOpen && !leaveGuard.guardOpen && !pendingDelete,
  });

  // Deleted-externally banner verbs (#2054). "Copy my text" lets the user
  // rescue their unsaved draft to the clipboard before dismissing (the task is
  // gone server-side, so there is nothing left to save into); Dismiss tears the
  // now-orphaned drawer down via the normal close path, and forgets the refused
  // writes of a task that has nothing left to retry against.
  const kindLabel = rowKindLabel(task, allTasks ?? []);
  const [copiedDraft, setCopiedDraft] = useState(false);
  const handleCopyDeletedDraft = useCallback(() => {
    // The blank-name fallback takes the neutral noun (#3031): a name is a type
    // claim about a row whose name was never set. The prefix is the row's
    // declared kind (#3051), since the drawer opens for milestones and phases too.
    const parts = [`${kindLabel}: ${nameField.value || ROW_VOCABULARY.minted.untitledRow}`];
    if (notesField.value.trim()) parts.push('', 'Notes:', notesField.value);
    const { writes } = useFieldWriteStore.getState();
    const estimates = ESTIMATE_RESCUE.map(([field, prop, label]) => {
      const value = task ? (writes[fieldWriteKey(task.id, field)]?.value ?? task[prop]) : null;
      return value == null || value === '' ? null : `${label}: ${value}`;
    }).filter((line): line is string => line !== null);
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
  }, [kindLabel, nameField.value, notesField.value, task]);
  const handleDismissDeleted = useCallback(() => {
    const { writes, clear } = useFieldWriteStore.getState();
    for (const w of Object.values(writes)) {
      if (w.taskId === taskId) clear(fieldWriteKey(w.taskId, w.field));
    }
    nameField.cancel();
    notesField.cancel();
    setDeletedExternally(false);
    setRenderedTask(null);
    closeAndReset();
  }, [closeAndReset, taskId, nameField, notesField]);

  const doExpand = useCallback(() => {
    if (!task) return;
    onClose();
    void navigate(`/projects/${projectId}/tasks/${task.id}`);
  }, [task, projectId, onClose, navigate]);
  const handleExpand = useCallback(() => {
    // Expanding to the full page unmounts the drawer (and its composers), so an
    // unsent comment/note is lost the same way a swap loses it (#2153).
    if (composerDirty) setExpandGuardOpen(true);
    else doExpand();
  }, [composerDirty, doExpand]);

  const changeTab = useCallback(
    (next: DrawerSectionTab) => {
      setActiveTab(next);
      if (next !== 'details') setSearchParam(setSearchParams, DRAWER_SECTION_PARAM, null);
    },
    [setSearchParams],
  );

  // Swap guard verbs (#1978, web-rule 264c). Keep editing stays on the current task (and
  // asks the host to restore its selection highlight, which already moved to the clicked
  // task); Discard & open drops the unsent comment and adopts the pending task.
  const keepSwapEditing = useCallback(() => {
    setSwapGuardOpen(false);
    setPendingTask(null);
    if (renderedTask) onSwapCanceled?.(renderedTask.id);
  }, [renderedTask, onSwapCanceled]);
  const discardAndOpen = useCallback(() => {
    if (!pendingTask) return;
    setRenderedTask(pendingTask);
    setActiveTab('details');
    setPendingTask(null);
    setSwapGuardOpen(false);
    setDeletedExternally(false);
  }, [pendingTask]);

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

  // Esc is owned by the guard (escapeToClose) — no separate Esc effect here. A field with
  // typed text takes the first Esc for itself and stops it there.

  // Focus trap: the desktop drawer is NON-modal (web-rule 264a) — no trap, the
  // Gantt/Board behind stays keyboard-reachable. Only the mobile bottom sheet is
  // modal, so the trap engages solely at the `sm` breakpoint (mirroring
  // StoryDetailDrawer). Suspended while any guard dialog is up so the guard's own
  // trap owns the Tab cycle.
  const mobileTrapRef = useFocusTrap<HTMLDivElement>(
    isMobile &&
      isOpen &&
      !guardOpen &&
      !expandGuardOpen &&
      !swapGuardOpen &&
      !leaveGuard.guardOpen &&
      !pendingDelete,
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
    return registry.get('task_detail.section').filter((s) => !s.canRender || s.canRender(ctx));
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
    for (const s of sections) {
      if (!(foldPlanning && s.planningDetail)) map[s.tab ?? 'details'].push(s);
    }
    return map;
  }, [sections, foldPlanning]);
  // Planning detail a contributor did not come for: one closed disclosure at the foot of
  // Details, never removed (web rule 507, #2863).
  const advancedSections = useMemo(
    () => (foldPlanning ? sections.filter((s) => s.planningDetail) : []),
    [sections, foldPlanning],
  );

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
      <CommitGateProvider value={gate}>
        <ComposerDirtyProvider onDirtyChange={setComposerDirty}>
          <DrawerContent
            task={task}
            projectId={projectId}
            userRole={userRole}
            drawerTitle={drawerTitle}
            closeButtonRef={closeButtonRef}
            onRequestClose={requestClose}
            onDeleteLeave={closeAndReset}
            gateDelete={gateDelete}
            onExpand={handleExpand}
            showViewLinks={desktopShell}
            tabs={visibleTabs}
            activeTab={activeTab}
            onTabChange={changeTab}
            sectionsByTab={sectionsByTab}
            advancedSections={advancedSections}
            sectionPopulated={sectionPopulated}
            subtaskStats={subtaskStats}
            nameField={nameField}
            notesField={notesField}
            deletedExternally={deletedExternally}
            copiedDraft={copiedDraft}
            onCopyDeletedDraft={handleCopyDeletedDraft}
            onDismissDeleted={handleDismissDeleted}
            readOnly={readOnly}
            authorWord={authorWord}
            whyCritical={
              whyCritical && {
                ...whyCritical,
                mounted: whyCritical.mounted && desktopShell === !isMobile,
              }
            }
            showWhatIf={showWhyCritical && desktopShell === !isMobile}
          />
        </ComposerDirtyProvider>
      </CommitGateProvider>
    );

  return (
    <>
      {/* Mobile backdrop — requests close; desktop has no backdrop */}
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

          Closed is a TRANSFORM, not an unmount: `renderedTask` is the swap and
          deletion rescue latch (#1978, #2054), so unmounting would destroy the text it
          exists to preserve. The closed shell must therefore leave the a11y tree explicitly —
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

      {/* Unsent-comment guard — shared prompt. One instance for the close/Esc/backdrop
          path, a second for expand so Discard navigates to the full page rather than
          merely closing. */}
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
      {pendingDelete && (
        <UnsavedChangesDialog
          onKeepEditing={() => setPendingDelete(null)}
          onDiscard={() => {
            setPendingDelete(null);
            pendingDelete();
          }}
        />
      )}
      {swapGuardOpen && renderedTask && pendingTask && (
        <UnsavedChangesDialog
          title="Unsent text"
          body={`You have an unsent comment or note on “${renderedTask.name}”. Open “${pendingTask.name}” anyway?`}
          onKeepEditing={keepSwapEditing}
          onDiscard={discardAndOpen}
          discardLabel="Discard & open"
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
  /** Close without asking: the task is being deleted. */
  onDeleteLeave: () => void;
  gateDelete: (proceed: () => void) => void;
  onExpand: () => void;
  /** Desktop shell only: the phone layouts cannot scroll to a row or card. */
  showViewLinks: boolean;
  tabs: ReadonlyArray<{ id: DrawerSectionTab; label: string }>;
  activeTab: DrawerSectionTab;
  onTabChange: (tab: DrawerSectionTab) => void;
  sectionsByTab: Record<DrawerSectionTab, DrawerSectionRegistration[]>;
  /** Planning detail folded under "Advanced" for this caller; empty when not folded. */
  advancedSections: DrawerSectionRegistration[];
  /** Per-section content presence for the current task (ADR-0605, #2315). Keyed
   *  by section id; only sections with an `isPopulated` predicate appear.
   *  `false` collapses the section behind the Details-tab "Add detail" row. */
  sectionPopulated: Record<string, boolean>;
  subtaskStats: { total: number; done: number };
  nameField: TaskField;
  notesField: TaskField;
  /** The rendered task was deleted by someone else while an edit had not landed
   * (#2054) — show the rescue banner. */
  deletedExternally: boolean;
  copiedDraft: boolean;
  onCopyDeletedDraft: () => void;
  onDismissDeleted: () => void;
  /** Read mode (#3812, web rule 302) — the editor's own choice, not a missing
   *  entitlement. Distinct from RBAC `canEdit` below: the header's "View only"
   *  chip gets a second, distinguishing condition, but no field is disabled
   *  because of it — only the commit refuses. */
  readOnly: boolean;
  authorWord: AuthorModeWord;
  /** Why critical section + header badge (#4892); `null` outside the Schedule view. */
  whyCritical: WhyCriticalDrawerProps | null;
  /** Offer the duration what-if (#3899): Schedule view only, in the visible shell only. */
  showWhatIf: boolean;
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

/** Tooltip and accessible name for the "View only" chip; RBAC wins over Read mode. */
function viewOnlyLabels(
  canEdit: boolean,
  word: AuthorModeWord,
): { title: string; ariaLabel: string } {
  if (!canEdit) {
    return {
      title: 'Viewer access — ask an admin for edit access',
      ariaLabel: 'View only — Viewer access, ask an admin for edit access',
    };
  }
  return {
    title: `Read mode — press ${formatChord('alt+a')} to switch to ${word} mode`,
    ariaLabel: `View only — Read mode, press ${formatChord('alt+a')} to switch to ${word} mode`,
  };
}

/**
 * Header + tab strip + active-tab body, rendered inside both the
 * desktop slide-in and the mobile bottom-sheet shells.
 */
function DrawerContent({
  task,
  projectId,
  userRole,
  drawerTitle,
  closeButtonRef,
  onRequestClose,
  onDeleteLeave,
  gateDelete,
  onExpand,
  showViewLinks,
  tabs,
  activeTab,
  onTabChange,
  sectionsByTab,
  advancedSections,
  sectionPopulated,
  subtaskStats,
  nameField,
  notesField,
  deletedExternally,
  copiedDraft,
  onCopyDeletedDraft,
  onDismissDeleted,
  readOnly,
  authorWord,
  whyCritical,
  showWhatIf,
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

  // WAI-ARIA tab pattern (#1022): ArrowLeft/Right move selection+focus across
  // the tablist so a keyboard user reaches a sibling tab without Tab-cycling
  // through the active panel's content. Focus follows selection (automatic
  // activation) since switching tabs is cheap here.
  const nameInputId = useId();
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
  const canDelete = task.canDelete === true && !readOnly && !deletedExternally;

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
              title={viewOnlyLabels(canEdit, authorWord).title}
              role="img"
              aria-label={viewOnlyLabels(canEdit, authorWord).ariaLabel}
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
          <TaskSaveReadout taskId={task.id} />
          {canDelete && (
            <TaskDeleteMenu
              task={task}
              projectId={projectId}
              className="h-11 w-11"
              // Closed first: the drawer must not read its own delete as someone
              // else's, and there is no task left for it to show.
              onLeave={onDeleteLeave}
              gate={gateDelete}
            />
          )}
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
            id={nameInputId}
            value={nameField.value}
            onChange={(e) => nameField.onChange(e.target.value)}
            onBlur={nameField.commit}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.currentTarget.blur();
              // Escape reverts this field first; the drawer closes on the next one.
              if (e.key === 'Escape' && nameField.cancel()) e.stopPropagation();
            }}
            aria-invalid={nameField.write?.status === 'failed' || undefined}
            // ADR-0133/1142: the title is read-only for non-editors. A readOnly
            // input renders as plain text (bg-transparent, no border) and drops the
            // edit focus ring + caret so it never invites an edit that would 403.
            readOnly={!canEdit}
            className={[
              'min-w-0 flex-1 bg-transparent border-none outline-none px-0',
              'text-xl font-semibold tracking-tight text-neutral-text-primary rounded-control',
              fieldWriteClass(nameField.write),
              canEdit
                ? 'focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1'
                : 'cursor-default focus:outline-none',
            ].join(' ')}
          />
        </div>

        {showViewLinks && <TaskViewLinks task={task} projectId={projectId} />}
        <FieldWriteStatus write={nameField.write} inputId={nameInputId} className="mb-2" />
        {nameField.changedElsewhere && (
          <p role="status" className="mb-2 text-xs text-semantic-at-risk">
            Someone else renamed this while you were typing. If the two edits clash, yours is kept
            here to retry or revert.
          </p>
        )}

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
          task vanished from the cache while something typed had not landed —
          the drawer keeps the text on screen instead of blinking away,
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
            // the Description. The remaining registered details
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
            // Switch to the Activity tab AND open the merged feed (#2448). Every section
            // on that tab starts collapsed (ADR-0050), so switching alone landed the
            // user on closed headers. DrawerRecentActivity already read the history for
            // its digest, so the feed mounts against a warm cache.
            const viewActivity = () => {
              openSection('activity', true);
              onTabChange('activity');
            };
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
            const whatIf = showWhatIf && canAskWhatIf(task, allTasks ?? []) && (
              <SectionErrorBoundary sectionTitle="Downstream">
                <WhatIfSection
                  key={task.id}
                  projectId={projectId}
                  task={task}
                  tasks={allTasks ?? []}
                />
              </SectionErrorBoundary>
            );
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
                  {/* The what-if (#3899) sits directly below Why critical: that says what
                      drives this task, this says what the task drives. */}
                  {advancedSections.length === 0 && whatIf}
                  <DrawerRecentActivity
                    projectId={projectId}
                    taskId={task.id}
                    onViewActivity={viewActivity}
                  />
                  <TaskSummaryStrip task={task} />
                  <TaskScheduleStrip task={task} projectId={projectId} canEdit={canEdit} />
                  {/* Directly under the dates it explains (#3460); Schedule view only,
                      like its two neighbors above. */}
                  {showWhatIf && canExplainDates(task, allTasks ?? []) && (
                    <SectionErrorBoundary sectionTitle="Why these dates">
                      <DateExplanationSection
                        key={task.id}
                        projectId={projectId}
                        task={task}
                        tasks={allTasks ?? []}
                        onOpenTask={whyCritical?.onOpenTask}
                      />
                    </SectionErrorBoundary>
                  )}
                  {OverviewComp && (
                    <SectionErrorBoundary sectionTitle="Overview">
                      <OpenHistoryProvider value={viewActivity}>
                        <OverviewComp
                          taskId={task.id}
                          projectId={projectId}
                          userRole={userRole}
                          canEdit={canEdit}
                        />
                      </OpenHistoryProvider>
                    </SectionErrorBoundary>
                  )}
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
                {advancedSections.length > 0 && (
                  <PlanningDisclosure
                    // Keyed by task: opening it on one task does not carry to the next.
                    key={task.id}
                    label="Advanced"
                    summary={advancedSections.map((s) => s.title).join(', ')}
                    testId="drawer-advanced"
                    className="border-t border-neutral-border [&>button]:px-4"
                  >
                    {() => (
                      <>
                        {whatIf && <div className="px-4 pb-4">{whatIf}</div>}
                        <SectionList
                          sections={advancedSections}
                          taskId={task.id}
                          projectId={projectId}
                          userRole={userRole}
                          canEdit={canEdit}
                          firstOpen={false}
                        />
                      </>
                    )}
                  </PlanningDisclosure>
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

      <div className="px-4 py-2 border-t border-neutral-border bg-neutral-surface-raised text-xs text-neutral-text-secondary shrink-0 hidden md:block">
        Edits save as you leave each field. <span className="tppm-mono">Esc</span> to close
      </div>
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
