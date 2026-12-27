import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { Task, TaskStatus, TaskType, GovernanceClass, DeliveryMode } from '@/types';
import { ROLE_VIEWER, ROLE_ADMIN, canAuthorDependencies, canEditTaskRow } from '@/lib/roles';
import { Button } from '@/components/Button';
import { FieldHelp } from '@/components/FieldHelp';
import { toast } from '@/components/Toast';
import { asSyncConflict, type SyncConflict } from '@/api/conflict';
import { useScheduleTasks } from '@/hooks/useScheduleTasks';
import { useSprints } from '@/hooks/useSprints';
import { useProject } from '@/hooks/useProject';
import { useIterationLabel } from '@/hooks/useIterationLabel';
import { useCurrentUserRole } from '@/hooks/useCurrentUserRole';
import { useProjectResourcePool } from '@/hooks/useProjectResourcePool';
import { useTaskHistory } from '@/hooks/useTaskHistory';
import { useTaskDependencies } from '@/hooks/useTaskDependencies';
import {
  useCreateTask,
  useUpdateTask,
  useDeleteTask,
  useAddDependency,
  useRemoveDependency,
  parseCyclicDependencyError,
  formatCycleMessage,
  parseProgressAnchorError,
  type CreateTaskPayload,
  type UpdateTaskPayload,
} from '@/hooks/useTaskMutations';
import {
  useAddAssignment,
  useUpdateAssignment,
  useRemoveAssignment,
} from '@/hooks/useAssignmentMutations';
import { BottomSheet } from '@/components/ui/BottomSheet';
import { ConfirmDiscardDialog } from '@/features/settings/components/ConfirmDiscardDialog';
import { useFocusTrap } from '@/hooks/useFocusTrap';
import { linkRefusalMessage } from '@/hooks/restoreRefusal';
import { useTaskAssignments } from '@/hooks/useTaskAssignments';
import {
  allocationRefusalVerdict,
  checkBreaks,
  useAssignmentChecks,
  type AssignmentCheckState,
} from '@/hooks/useAllocation';
import { OverallocBadge } from '@/components/Overalloc';
import { AssignmentCheckNotice } from '@/features/allocation/AssignmentCheckNotice';
import { AssigneesEditor, type AssigneeWorkingRow } from './AssigneesEditor';
import { PredecessorsEditor, type PredecessorWorkingRow } from './PredecessorsEditor';
import { DeleteConfirmDialog } from './DeleteConfirmDialog';
import { SyncConflictBanner } from './SyncConflictBanner';
import { extractValidationMessage, formatDrfErrorSummary, isClientRejection } from '@/lib/apiError';
import { isPhaseTask } from '@/lib/isPhaseTask';
import { classifyPertTriple, parsePertInput, type PertTripleState } from '@/lib/pertTriple';
import { StoryPointField } from '@/features/backlog/StoryPointField';
import { formatStoryPoints } from '@/lib/storyPoints';
import {
  defaultDeliveryModeFor,
  defaultGovernanceClassFor,
  deliveryModeGroups,
  governanceClassGroups,
  type TaxonomyGroups,
} from '@/lib/taskClassificationDefaults';

export type TaskFormMode = 'create' | 'edit';

export interface TaskFormModalProps {
  /** Project the task belongs to. Required even for edit (used for dependent queries). */
  projectId: string;
  /** When provided, the modal opens in EDIT mode prefilled from this task.
   *  When null, the modal opens in CREATE mode with empty defaults. */
  task: Task | null;
  /** Phase name shown in the create-mode header for context (e.g. "Add to Phase 2 · Design").
   *  Ignored in edit mode. */
  phaseName?: string;
  /** WBS parent id for create mode. Sent as `parent_id` to POST /tasks/. */
  parentId?: string | null;
  /** Default initial status for create mode. Defaults to 'NOT_STARTED' if omitted. */
  defaultStatus?: TaskStatus;
  /** When true, the modal renders in milestone-create mode: title becomes
   *  "New milestone", "Planned start" relabels to "Date", the Duration field
   *  is hidden (milestones are zero-duration), and the submit payload includes
   *  `is_milestone: true, duration: 0`. Only valid when `task` is null
   *  (create-mode); ignored in edit mode. */
  isMilestone?: boolean;
  /** Close handler — fires on Cancel, Esc (if not dirty), close button, or after a successful save/delete. */
  onClose: () => void;
  /** Optional notification when a task is deleted; caller can clear popover state, etc. */
  onDeleted?: (taskId: string) => void;
  /** Optional notification when create-mode save succeeds. Fires before
   *  onClose so the caller can run side effects keyed to the new task id
   *  (e.g. canvas pulse, aria-live announce). Edit-mode saves do not fire
   *  this callback. */
  onCreated?: (taskId: string) => void;
  /** When true, mobile shell is rendered (caller passes the existing `isMobile` from useBoardDensity). */
  isMobile: boolean;
  /** Pre-populate the sprint selector in create mode (e.g. when opening from SprintsView). */
  defaultSprintId?: string | null;
}

const TITLE_ID = 'task-form-modal-title';

const STATUS_OPTIONS: Array<{ value: TaskStatus; label: string }> = [
  { value: 'BACKLOG', label: 'Backlog' },
  { value: 'NOT_STARTED', label: 'To Do' },
  { value: 'IN_PROGRESS', label: 'In progress' },
  { value: 'REVIEW', label: 'Review' },
  { value: 'COMPLETE', label: 'Complete' },
];

// --- Classification vocabulary (task taxonomy editor) --------------------
// Values mirror the backend enums exactly — TaskType (ADR-0105/#363),
// GovernanceClass + DeliveryMode (ADR-0036/#407). The per-value descriptions
// are grounded in those models' docstrings, not invented enforcement copy.
interface TaxonomyOption<V extends string> {
  value: V;
  label: string;
  desc: string;
}

const TYPE_OPTIONS: Array<TaxonomyOption<TaskType>> = [
  { value: 'task', label: 'Task', desc: 'Standard unit of work with effort and dates.' },
  { value: 'story', label: 'Story', desc: 'User-facing increment, estimated in story points.' },
  { value: 'bug', label: 'Bug', desc: 'A defect against accepted scope.' },
  { value: 'spike', label: 'Spike', desc: 'Time-boxed research; ships no deliverable.' },
  { value: 'tech_debt', label: 'Tech Debt', desc: 'Refactoring or remediation. Scheduled like a task and counts toward velocity; reported separately.' },
  { value: 'epic', label: 'Epic', desc: 'Structural parent — groups child work and rolls up. Excluded from scheduling.' },
];

// No option below carries a hardcoded "(default)" marker — which value is the
// default now depends on the project's methodology (#2667). The <select>
// groups the methodology-consistent value(s) first instead (see
// `governanceClassGroups` / `deliveryModeGroups`).
const GOVERNANCE_OPTIONS: Array<TaxonomyOption<GovernanceClass>> = [
  { value: 'flow', label: 'Flow', desc: 'Agile, sprint- or kanban-governed work.' },
  { value: 'gated', label: 'Gated', desc: 'Phase-gate–governed waterfall work.' },
  { value: 'hybrid', label: 'Hybrid', desc: 'Mixes flow and gated within the subtree.' },
];

const DELIVERY_OPTIONS: Array<TaxonomyOption<DeliveryMode>> = [
  { value: 'waterfall', label: 'Waterfall', desc: 'Explicit percent-complete; participates in CPM and the baseline.' },
  { value: 'scrum', label: 'Scrum', desc: 'Rolls up from story-point burndown; velocity-tracked.' },
  { value: 'kanban', label: 'Kanban', desc: 'Rolls up from item throughput on a WIP-limited board.' },
  { value: 'milestone', label: 'Milestone', desc: 'Zero-duration gate marking a date or phase.' },
];

function taxonomyDesc<V extends string>(options: Array<TaxonomyOption<V>>, value: V): string {
  return options.find((o) => o.value === value)?.desc ?? '';
}

/**
 * Render a taxonomy field's `<option>`s, methodology-consistent values first.
 *
 * Narrows the *presentation*, never the reachable set (#2667 AC: "off-preset
 * values are de-emphasized, not removed" — the taxonomy is a documented hybrid
 * seam, ADR-0036). `groups === null` (HYBRID, or the project detail hasn't
 * resolved yet) renders the flat, ungrouped list unchanged from before.
 */
function renderTaxonomyOptions<V extends string>(
  options: Array<TaxonomyOption<V>>,
  groups: TaxonomyGroups<V> | null,
  otherLabel: string,
): ReactNode {
  if (!groups) {
    return options.map((o) => (
      <option key={o.value} value={o.value}>
        {o.label}
      </option>
    ));
  }
  const primary = options.filter((o) => groups.primary.includes(o.value));
  const other = options.filter((o) => groups.other.includes(o.value));
  return (
    <>
      {primary.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
      <optgroup label={otherLabel}>
        {other.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </optgroup>
    </>
  );
}

// Deep-links into the task-classification docs page for the FieldHelp popovers.
// Anchors match the headings in `docs/features/task-classification` — keep them
// in sync if those headings are renamed.
const CLASSIFICATION_DOC = 'features/task-classification/';
const TYPE_DOC = `${CLASSIFICATION_DOC}#type--what-kind-of-work-this-is`;
const GOVERNANCE_DOC = `${CLASSIFICATION_DOC}#governance-class--which-overlay-governs-the-subtree`;
const DELIVERY_DOC = `${CLASSIFICATION_DOC}#delivery-mode--how-the-work-executes-and-rolls-up`;

interface FormState {
  name: string;
  status: TaskStatus;
  type: TaskType;
  governanceClass: GovernanceClass;
  deliveryMode: DeliveryMode;
  plannedStart: string;
  duration: number;
  progress: number;
  sprintId: string | null;
  storyPoints: number | null;
  notes: string;
  /** Create-mode three-point estimate as typed text (#2918); '' = unset. */
  pertOptimistic: string;
  pertMostLikely: string;
  pertPessimistic: string;
  assignees: AssigneeWorkingRow[];
  predecessors: PredecessorWorkingRow[];
}

/**
 * Why a sprint-locked backlog item's start cannot be set here (#4938, #2984).
 * Names the two ways out the server accepts, instead of surfacing its raw 400.
 */
const SPRINT_DATE_LOCK_EXPLANATION =
  'Sprint planning sets the dates for this backlog item. Change its status from Backlog, or take it off the sprint, to set a start.';

function initialState(task: Task | null, defaultStatus: TaskStatus): FormState {
  if (task === null) {
    return {
      name: '',
      status: defaultStatus,
      // Model defaults (purely additive fields): TASK / FLOW / WATERFALL. This
      // is only the pre-load fallback — `useProject` hasn't resolved yet at
      // first render, so it can't be methodology-aware here. The effect below
      // (`appliedMethodologyDefaults`) re-seeds governanceClass/deliveryMode
      // from the project's effective_methodology the moment it loads (#2667),
      // and both `form` and `pristine` are updated together so the seed never
      // itself marks the form dirty.
      type: 'task',
      governanceClass: 'flow',
      deliveryMode: 'waterfall',
      plannedStart: '',
      duration: 1,
      progress: 0,
      sprintId: null,
      storyPoints: null,
      notes: '',
      pertOptimistic: '',
      pertMostLikely: '',
      pertPessimistic: '',
      assignees: [],
      predecessors: [],
    };
  }
  return {
    name: task.name,
    status: task.status,
    // Legacy/non-agile rows may omit these — fall back to the server defaults.
    type: task.taskType ?? 'task',
    governanceClass: task.governanceClass ?? 'flow',
    deliveryMode: task.deliveryMode ?? 'waterfall',
    plannedStart: task.plannedStart ?? '',
    duration: task.duration,
    progress: task.progress,
    sprintId: task.sprintId ?? null,
    storyPoints: task.storyPoints ?? null,
    notes: task.notes ?? '',
    pertOptimistic: '',
    pertMostLikely: '',
    pertPessimistic: '',
    assignees: task.assignees.map((a) => ({
      // Existing assignees from Task.assignees lack the task-resource row id;
      // the form will reconcile against the freshest list pulled by
      // useTaskAssignments at save time. For the working copy we leave
      // assignmentId undefined and detect existing rows by resourceId match.
      assignmentId: undefined,
      resourceId: a.resourceId,
      resourceName: a.name,
      units: a.units,
    })),
    predecessors: [], // populated from useTaskDependencies when query resolves (see effect below)
  };
}

/**
 * Drop the entry at `index`, preserving order.
 *
 * Module-scope so the assignee/predecessor row removers don't nest a `filter`
 * callback inside a `setForm` updater inside the row handler (Sonar S2004).
 */
function withoutIndex<T>(list: T[], index: number): T[] {
  return list.filter((_, i) => i !== index);
}

function isMac(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /Mac|iPhone|iPad|iPod/.test(navigator.platform);
}

function formatRelative(iso: string | null | undefined): string {
  if (!iso) return '';
  const ms = Date.now() - new Date(iso).getTime();
  if (ms < 0) return 'just now';
  const min = Math.floor(ms / 60000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const d = Math.floor(hr / 24);
  if (d < 30) return `${d}d ago`;
  const mo = Math.floor(d / 30);
  return `${mo}mo ago`;
}

/**
 * Header eyebrow. Read-only wins over edit — a viewer opening a task they
 * cannot change should be told that first, before the mode.
 */
function headerEyebrow(mode: {
  isReadOnly: boolean;
  isEdit: boolean;
  isMilestoneCreate: boolean;
}): string {
  if (mode.isReadOnly) return 'VIEW TASK';
  if (mode.isEdit) return 'EDIT TASK';
  return mode.isMilestoneCreate ? 'NEW MILESTONE' : 'NEW TASK';
}

/**
 * Header title. Edit mode shows the task's own name; create mode names what is
 * being created, qualified by the phase it lands in when there is one.
 */
function headerTitleFor(mode: {
  isEdit: boolean;
  isMilestoneCreate: boolean;
  taskName: string;
  phaseName?: string;
}): string {
  if (mode.isEdit) return mode.taskName;
  if (mode.isMilestoneCreate) return 'New milestone';
  return mode.phaseName ? `Add to ${mode.phaseName}` : 'Add task';
}

/** Fields the create and update payload builders read off the component. */
interface SubmitContext {
  /** Duration floored to a valid working-day count by the caller. */
  committedDuration: number;
  /** Project has agile features enabled — gates sprint assignment (ADR-0037). */
  agileFeatures: boolean;
}

/** Outcome of reading the create-mode three-point inputs (#2918). */
type PertCreateState = PertTripleState;

/** All-or-none, mirroring the server (see `classifyPertTriple`). */
function readPertCreate(form: {
  pertOptimistic: string;
  pertMostLikely: string;
  pertPessimistic: string;
}): PertCreateState {
  return classifyPertTriple(
    parsePertInput(form.pertOptimistic),
    parsePertInput(form.pertMostLikely),
    parsePertInput(form.pertPessimistic),
  );
}

/**
 * Build the POST body for create mode.
 *
 * Milestone-create suppresses both the duration and the whole classification
 * triple, mirroring the fields the render hides in that mode — the two must
 * stay in step or the modal writes a value the user was never shown.
 */
function buildCreatePayload(
  form: FormState,
  ctx: SubmitContext & { isMilestoneCreate: boolean; parentId: string | null },
): CreateTaskPayload {
  const classification = ctx.isMilestoneCreate
    ? {}
    : {
        type: form.type,
        governance_class: form.governanceClass,
        delivery_mode: form.deliveryMode,
      };
  const pert = ctx.isMilestoneCreate ? ({ kind: 'none' } as const) : readPertCreate(form);
  return {
    name: form.name.trim(),
    duration: ctx.isMilestoneCreate ? 0 : ctx.committedDuration,
    parent_id: ctx.parentId,
    ...(pert.kind === 'ok'
      ? {
          optimistic_duration: pert.o,
          most_likely_duration: pert.m,
          pessimistic_duration: pert.p,
        }
      : {}),
    status: form.status,
    planned_start: form.plannedStart || null,
    notes: form.notes,
    ...(ctx.isMilestoneCreate ? { is_milestone: true } : {}),
    ...classification,
    // The point estimate is available on every methodology (ADR-0418, #1961) —
    // decoupled from agile_features. Sprint assignment stays agile-only.
    story_points: form.storyPoints,
    ...(ctx.agileFeatures ? { sprint: form.sprintId } : {}),
  };
}

/**
 * Build the PATCH body for edit mode.
 *
 * `baseVersion` opts into field-level merge (ADR-0217, #322): a disjoint
 * concurrent edit merges server-side, an overlapping one 409s. The caller
 * passes the rebased version after "Keep my edits & save" (#2036).
 */
function buildUpdatePayload(
  form: FormState,
  // `baseVersion` stays optional-shaped: a task with no `serverVersion` yet
  // omits the header and falls back to last-writer-wins, as it did inline.
  ctx: SubmitContext & {
    id: string;
    projectId: string;
    baseVersion: number | undefined;
    /** The user typed in the Duration field, even if back to the same value. */
    durationTouched: boolean;
  },
): UpdateTaskPayload {
  return {
    id: ctx.id,
    projectId: ctx.projectId,
    baseVersion: ctx.baseVersion,
    // #2036: render our own inline conflict banner instead of the toast.
    suppressConflictToast: true,
    name: form.name.trim(),
    // The server reads any sent `duration` as a chosen estimate and clears the
    // bulk-create placeholder mark (#2760), so an untouched field is omitted.
    ...(ctx.durationTouched ? { duration: ctx.committedDuration } : {}),
    percent_complete: form.progress,
    planned_start: form.plannedStart || null,
    status: form.status,
    notes: form.notes,
    type: form.type,
    governance_class: form.governanceClass,
    delivery_mode: form.deliveryMode,
    // Estimate on every methodology (ADR-0418, #1961); sprint stays agile-only.
    story_points: form.storyPoints,
    ...(ctx.agileFeatures ? { sprint: form.sprintId } : {}),
  };
}

/**
 * Message for a failure in the best-effort assignment/dependency tail.
 *
 * The task itself is already written at this point, so every outcome here is a
 * non-blocking warning that keeps the modal open for a retry. A dependency
 * cycle gets the structured path message so the user can act on it (ADR-0055).
 */
function describeAssignmentFailure(err: unknown): string {
  if (allocationRefusalVerdict(err)) {
    return 'Saved the task, but not every assignee: one goes over their ceiling. Change the allocation, or accept the overage under their name, and save again.';
  }
  const cycle = parseCyclicDependencyError(err);
  if (cycle) return formatCycleMessage(cycle);
  if (isClientRejection(err)) {
    return `Saved task, but updating assignments or dependencies failed: ${extractValidationMessage(err, 'the server refused the change.')}`;
  }
  if (err instanceof Error) {
    return `Saved task, but updating assignments or dependencies failed: ${err.message}`;
  }
  return 'Saved task, but updating assignments or dependencies failed.';
}

/**
 * Classify a failed save into the one banner the modal should show.
 *
 * A sync conflict (ADR-0217) on this surface used to close the modal and
 * discard every edited field (#2036); it is returned separately so the caller
 * can keep the modal open and render the rebase-and-resave banner instead.
 */
function classifySubmitError(
  err: unknown,
  iterationLower: string,
): { conflict: SyncConflict } | { message: string } {
  const conflict = asSyncConflict(err);
  if (conflict) return { conflict };
  if (parseProgressAnchorError(err)) {
    return {
      message: `Set a Planned Start date (or assign a ${iterationLower}) before recording progress.`,
    };
  }
  // A create under a parent that would make the parent a summary while it drives an
  // SS/SF link (#4830): the server's sentence names the link, axios's message does not.
  const refusal = linkRefusalMessage(err);
  if (refusal) return { message: refusal };
  return { message: err instanceof Error ? err.message : `Couldn’t save the task. Try again.` };
}

function floorToWorkingDay(duration: number): number {
  return Number.isFinite(duration) && duration >= 1 ? duration : 1;
}

/**
 * Unified task create/edit modal (issue #305, ADR-0052).
 *
 * One component, two modes. `task === null` → create; otherwise edit
 * prefilled from the task. Variation A (single-column compact) is shipped
 * solo per ux-design; variation B was deliberately not implemented.
 *
 * Save sequencing for edit mode: PATCH the task first, then run the diff
 * between original and working assignees/predecessors as separate
 * `/task-resources/` and `/dependencies/` calls. For create mode: POST the
 * task first to obtain its id, then create assignments and dependencies.
 *
 * Failures in the assignment/dependency tail surface as a non-blocking
 * warning and the modal stays open so the user can retry — the task itself
 * has already been written and is visible on the board. In create mode that
 * retry must not re-POST /tasks/: `createdTaskId` remembers the id from the
 * first successful create so a subsequent Save reuses it and only retries
 * the tail (#2901).
 */
export function TaskFormModal({
  projectId,
  task,
  phaseName,
  parentId,
  defaultStatus = 'NOT_STARTED',
  isMilestone = false,
  onClose,
  onDeleted,
  onCreated,
  isMobile,
  defaultSprintId,
}: TaskFormModalProps) {
  const mode: TaskFormMode = task === null ? 'create' : 'edit';
  const isEdit = mode === 'edit';
  // Milestone mode is only meaningful at create time. Edit-mode milestones
  // already render through MetaRail's milestone-aware section list, not this
  // modal — guard so an edit-mode caller passing isMilestone by mistake
  // doesn't accidentally hide the Duration field on a normal task.
  const isMilestoneCreate = isMilestone && !isEdit;

  const [form, setForm] = useState<FormState>(() => {
    const s = initialState(task, defaultStatus);
    if (task === null && defaultSprintId !== undefined) s.sprintId = defaultSprintId ?? null;
    return s;
  });
  const [pristine, setPristine] = useState<FormState>(() => {
    const s = initialState(task, defaultStatus);
    if (task === null && defaultSprintId !== undefined) s.sprintId = defaultSprintId ?? null;
    return s;
  });
  // Raw text backing the Duration input. Kept separate from the numeric
  // form.duration so the field can hold a transient empty/partial string while
  // editing — a controlled number input that coerces empty → 1 on every
  // keystroke can never be cleared, which strands the user with a sticky
  // leading "1" (#1974). form.duration is the committed value; this is only
  // the in-flight display. Normalized back to a valid number on blur.
  const [durationText, setDurationText] = useState<string>(() => String(form.duration));
  const [durationTouched, setDurationTouched] = useState(false);
  /**
   * Commit a parsed duration to the form. Hoisted out of the duration input's
   * `onChange`/`onBlur` so neither has to nest the `setForm` updater as a fifth
   * function level (Sonar S2004).
   */
  const commitDuration = useCallback((days: number) => {
    setForm((f) => ({ ...f, duration: days }));
  }, []);
  const [submitError, setSubmitError] = useState<string | null>(null);
  // #2036: a 409 sync conflict on edit-save keeps the modal open with an inline
  // banner instead of closing and discarding the user's edits. `conflict` holds
  // the structured 409 body (conflict_fields + server_value) driving that banner;
  // `baseVersionOverride` is the server's current version to rebase on when the
  // user chooses "Keep my edits & save" so the retry is accepted instead of
  // 409ing again. Null means "no override — use the task prop's serverVersion".
  const [conflict, setConflict] = useState<SyncConflict | null>(null);
  const [baseVersionOverride, setBaseVersionOverride] = useState<number | null>(null);
  // #2901: id of a task this modal session already created, when the
  // create succeeded but the assignment/dependency tail failed. `mode` stays
  // derived from the `task` prop (still null — the caller hasn't reopened
  // the modal against the new task), so without this the Save button the
  // error banner invites the user to press again would re-POST /tasks/ and
  // silently duplicate the row. Once set, `handleSubmit` reuses this id and
  // retries only the tail instead of creating a second task.
  const [createdTaskId, setCreatedTaskId] = useState<string | null>(null);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  // #838: dirty-discard confirmation now uses the ARIA-managed ConfirmDiscardDialog
  // instead of window.confirm (which is unmanaged by the focus trap / screen reader).
  const [showDiscardConfirm, setShowDiscardConfirm] = useState(false);
  // Selected parent in create mode. Seeded from prop (the inferred phase from
  // the highlighted Schedule row) but user-overridable via the picker below
  // so they can move the new task into a different phase before save.
  const [selectedParentId, setSelectedParentId] = useState<string | null>(parentId ?? null);

  // Dependent queries
  const { tasks: allTasks, links: allLinks } = useScheduleTasks(projectId);
  // A phase never gets an assignee, mirroring the backend's `assignee_on_phase`
  // rejection (ADR-0293, #1753). Only meaningful in edit mode — a freshly
  // create-mode task has no children yet, so it can never already be a phase.
  const isEditingPhase = isEdit && task != null && isPhaseTask(task, allTasks ?? []);
  // `sprints` is `[]` while loading and after a failure, and the two write
  // guards below (`pointsReadOnly`, the delete blast radius) must not read
  // that as "no sprint" / "no links" — an unresolved read is unknown (#3424).
  const { sprints, isLoading: sprintsLoading, error: sprintsError } = useSprints(projectId);
  const { data: projectDetail } = useProject(projectId);
  // Effective estimation scale drives the points picker/labels (ADR-0510, #2027).
  const estimationScale = projectDetail?.effective_estimation_scale ?? 'fibonacci';
  // Resolved (workspace → program → project) methodology drives the
  // Classification defaults and which options are grouped as "consistent with
  // this project" below (#2667). Falls back to HYBRID — the ungrouped,
  // no-behavior-change preset — until the project detail resolves.
  const effectiveMethodology = projectDetail?.effective_methodology ?? 'HYBRID';
  const governanceOptionGroups = governanceClassGroups(effectiveMethodology);
  const deliveryOptionGroups = deliveryModeGroups(effectiveMethodology);

  // Seed governanceClass/deliveryMode from the project's effective_methodology
  // the moment it resolves (#2667) — mirrors the default the task-create
  // serializer applies server-side when the field is omitted, so the dialog
  // opens on the value the server would pick. Create mode only: an edit-mode
  // task's stored classification must never be coerced by what the project
  // resolves to today (a project can switch methodology after the task was
  // created). Fires once — a user who has already opened the picker owns the
  // field from then on, even if `projectDetail` refetches in the background.
  // Updates `pristine` in lockstep with `form` so the seed itself never marks
  // an untouched dialog dirty (see `isDirty` below).
  const appliedMethodologyDefaults = useRef(false);
  useEffect(() => {
    if (mode !== 'create' || !projectDetail || appliedMethodologyDefaults.current) return;
    appliedMethodologyDefaults.current = true;
    const governanceClass = defaultGovernanceClassFor(projectDetail.effective_methodology);
    const deliveryMode = defaultDeliveryModeFor(
      projectDetail.effective_methodology,
      projectDetail.board_cadence,
    );
    setForm((f) => ({ ...f, governanceClass, deliveryMode }));
    setPristine((f) => ({ ...f, governanceClass, deliveryMode }));
  }, [mode, projectDetail]);

  const itl = useIterationLabel(projectId);
  const { role, isLoading: roleLoading, isError: roleError } = useCurrentUserRole(projectId);
  const { data: resourcePool } = useProjectResourcePool(projectId);
  const {
    predecessors: serverPredecessors,
    hasResolved: predsHaveResolved,
    error: predsError,
  } = useTaskDependencies(task?.id ?? null);
  // `null`, not `''`, in create mode — the hook gates its fetch on a real id
  // (#3656), and `''` reads as "a task whose id is empty" rather than "no task".
  const taskHistory = useTaskHistory(projectId, task?.id ?? null);

  const queryClient = useQueryClient();

  // Mutations
  const createTask = useCreateTask(projectId);
  const updateTask = useUpdateTask();
  const deleteTask = useDeleteTask(projectId);
  const addAssignment = useAddAssignment(projectId);
  const updateAssignment = useUpdateAssignment(task?.id ?? '', projectId);
  const removeAssignment = useRemoveAssignment(task?.id ?? '', projectId);
  // The task's own assignee list has no row ids, and changing or removing one needs its id.
  const { data: savedAssignments } = useTaskAssignments(task?.id ?? '');
  const addDependency = useAddDependency(projectId);

  // Rows whose allocation this save would write. A task that does not exist yet has no
  // dates to check against, so its rows are checked only if the first save leaves some over.
  const checkTaskId = task?.id ?? createdTaskId;
  const changedAssignees = form.assignees.filter((row) => {
    const saved = pristine.assignees.find((p) => p.resourceId === row.resourceId);
    return !saved || Math.abs(saved.units - row.units) >= 0.001;
  });
  const assigneeChecks = useAssignmentChecks(
    checkTaskId
      ? changedAssignees.map((row) => ({
          project: projectId,
          task: checkTaskId,
          resource: row.resourceId,
          units: Number(row.units),
        }))
      : [],
  );
  const checkByResource = new Map<string, AssignmentCheckState>(
    checkTaskId ? changedAssignees.map((row, i) => [row.resourceId, assigneeChecks[i]]) : [],
  );
  const assigneesHeld = changedAssignees.some((row) => {
    const check = checkByResource.get(row.resourceId);
    return check !== undefined && (!check.result || (checkBreaks(check) && !row.overageReason));
  });
  const removeDependency = useRemoveDependency(projectId);

  // Blast radius for the delete confirm (#2055). Mirrors `Task.soft_delete`:
  // the task cascade-deletes its drawer-created subtask descendants and
  // soft-deletes every dependency edge on which it is predecessor or successor.
  // Both counts come from data the schedule cache already holds — no extra
  // fetch. WBS display codes are true hierarchical prefixes (computeWbsCodes),
  // so a subtree prefix match reproduces the backend's `wbs_path__startswith`
  // rule exactly. Comments/attachments/time entries are NOT in the cascade, so
  // they are deliberately not claimed.
  //
  // A count is `null`, not `0`, while its source list is unresolved (#3424).
  // `allLinks` comes from a separate `['dependencies', …]` query that BoardView
  // triggers but never waits on, so on a large graph it can still be in flight
  // when Delete is opened; `?? []` there made the confirm silently omit "…and
  // its N dependency links". The dialog says the count is unavailable instead.
  const deleteBlastRadius = useMemo((): {
    subtaskCount: number | null;
    dependencyCount: number | null;
  } => {
    if (!task) return { subtaskCount: 0, dependencyCount: 0 };
    let subtaskCount: number | null = null;
    if (allTasks) {
      const selfWbs = allTasks.find((t) => t.id === task.id)?.wbs ?? task.wbs;
      subtaskCount = selfWbs
        ? allTasks.filter((t) => t.isSubtask && t.wbs.startsWith(`${selfWbs}.`)).length
        : 0;
    }
    const dependencyCount = allLinks
      ? allLinks.filter((l) => l.sourceId === task.id || l.targetId === task.id).length
      : null;
    return { subtaskCount, dependencyCount };
  }, [task, allTasks, allLinks]);

  // Hydrate predecessors once the dependency query resolves (edit mode only).
  // Comparing length + first id stabilises the effect against React Query's
  // identity-changing list: only re-seed the working copy when the *content*
  // changes, not on every render.
  //
  // Two stale-pristine guards (#354):
  //   1. Refuse to hydrate while the query is unresolved (initial load OR
  //      error state). `serverPredecessors` is `[]` in both cases, so the
  //      previous code would silently overwrite a populated `pristine` —
  //      and any subsequent Save would diff `working` against an empty
  //      pristine and soft-delete every real predecessor.
  //   2. Refuse to hydrate to empty when `pristine` already contains rows.
  //      A 401 refetch arriving after a successful add resolves to `[]` for
  //      a request that was rejected before the server saw it; treating
  //      that as "no predecessors" loses the user's saved edges.
  const hydratedPredKey = useRef<string | null>(null);
  useEffect(() => {
    if (!isEdit) return;
    if (!allTasks) return;
    if (!predsHaveResolved) return;
    const key = serverPredecessors.map((e) => e.id).join('|');
    if (hydratedPredKey.current === key) return;
    if (serverPredecessors.length === 0 && pristine.predecessors.length > 0) {
      // Suspected transient failure: server returned empty but we already
      // had populated pristine (a successful previous hydration). Skip the
      // overwrite; the next non-empty resolve will re-hydrate normally.
      return;
    }
    const tasksById = new Map(allTasks.map((t) => [t.id, t]));
    const rows: PredecessorWorkingRow[] = serverPredecessors.map((edge) => {
      const predTask = tasksById.get(edge.predecessorId);
      return {
        dependencyId: edge.id,
        predecessorId: edge.predecessorId,
        predecessorName: predTask?.name ?? `Task ${edge.predecessorId.slice(0, 6)}`,
        predecessorWbs: predTask?.wbs ?? '',
      };
    });
    setForm((s) => ({ ...s, predecessors: rows }));
    setPristine((s) => ({ ...s, predecessors: rows }));
    hydratedPredKey.current = key;
  }, [isEdit, serverPredecessors, allTasks, predsHaveResolved, pristine.predecessors.length]);

  // Permission gate for Delete action — PM+ only. Members with task ownership
  // can still delete via existing surfaces (board card menu); the modal
  // takes the safe-narrow path of role >= PROJECT_MANAGER (3).
  const canDelete = isEdit && role !== null && role >= ROLE_ADMIN;
  const isViewer = role !== null && role === ROLE_VIEWER;

  /**
   * May this reader author dependency edges? (#3143)
   *
   * Deliberately NOT `isReadOnly`. Edges are `IsProjectScheduler` and task
   * content is `IsProjectPlanAuthor` (ADR-0773 §7) — neither band contains the
   * other, so one flag cannot answer both questions. `isReadOnly` below resolves
   * the server's per-task verdict instead.
   *
   * A failed role read is OR'd back in as rights: `retry: false` makes one
   * dropped request terminal, and the server enforces regardless. Same rule as
   * the drawer's `DependenciesSection`, which is the point — the two surfaces
   * edit the same edges and must agree.
   */
  const canWriteDependencies = (roleError ?? false) || canAuthorDependencies(role);
  // Edit mode asks the same question the schedule outline and canvas ask, through
  // the same resolver, so the modal cannot disagree with the row that opened it.
  // The server's per-task verdict wins; the role decides only when the server
  // sent none. A role that is still loading or failed keeps the form editable: the
  // server enforces on save, and locking an editor out on a dropped request is
  // worse than one refused write. A settled null role (no membership) is NOT
  // unsettled; it resolves exactly as the schedule row does, as not editable.
  // Create mode has no task to ask about, so only a Viewer is locked out.
  const roleUnsettled = roleLoading === true || roleError === true;
  // #4938: the server refuses dating an undated BACKLOG item in a PLANNED or
  // ACTIVE sprint (#2984) and says so in `dates_locked_by_sprint`. Gate on that
  // verdict rather than re-deriving it — but only while the form still describes
  // the locked state. Changing the status off Backlog, or taking the item off the
  // sprint, in this same save is exactly what lifts the lock, so the input reopens
  // as soon as they do. Moving it to ANOTHER planned or active sprint does not:
  // the server reads the sprint after the write and refuses the date there too
  // (`_reject_dating_sprint_committed_task`), so the lock holds — and holds while the
  // target's state is unknown, the safe default for a withheld affordance.
  const targetSprintState = sprints.find((s) => s.id === form.sprintId)?.state;
  const datesLockedBySprint =
    task?.datesLockedBySprint === true &&
    form.status === 'BACKLOG' &&
    form.sprintId !== null &&
    (form.sprintId === (task.sprintId ?? null) ||
      (targetSprintState !== 'COMPLETED' && targetSprintState !== 'CANCELLED'));
  const isReadOnly =
    mode === 'edit'
      ? !canEditTaskRow(task?.canEdit, role, roleUnsettled)
      : isViewer;

  // Candidate parents for create mode — every task that can author a child:
  // existing summaries AND leaf tasks. Picking a leaf parent will turn it
  // into a summary as soon as the new child is saved (the API derives
  // `is_summary` from `EXISTS(child)` — see views.py annotate). Milestones
  // are excluded because a milestone is a zero-duration marker, not a
  // container. Sorted by WBS so the picker order matches the Schedule's
  // outline. The label includes the WBS path because names are not always
  // unique ("Design" can appear in multiple programs). #378.
  const parentOptions = useMemo(() => {
    if (mode !== 'create' || !allTasks) return [];
    return allTasks
      .filter((t) => !t.isMilestone)
      .map((t) => ({
        id: t.id,
        name: t.name,
        wbs: t.wbs,
        isSummary: t.isSummary,
        label: `${t.wbs} · ${t.name}`,
      }))
      .sort((a, b) => a.wbs.localeCompare(b.wbs, undefined, { numeric: true }));
  }, [mode, allTasks]);

  const selectedParentIsLeaf =
    selectedParentId !== null &&
    parentOptions.find((o) => o.id === selectedParentId)?.isSummary === false;

  // Dirty check — by-value comparison.
  const isDirty = useMemo(() => {
    return JSON.stringify(form) !== JSON.stringify(pristine);
  }, [form, pristine]);

  // Edit mode: only the name is required — duration was already validated at creation.
  // Create mode: duration >= 1, except milestones which are always zero-duration.
  const formIsValid =
    form.name.trim().length > 0 &&
    !assigneesHeld &&
    (isEdit || isMilestoneCreate || form.duration >= 1) &&
    (isEdit || isMilestoneCreate || ['none', 'ok'].includes(readPertCreate(form).kind));

  const isPending = createTask.isPending || updateTask.isPending;

  // #838: trap focus inside the desktop modal (the mobile BottomSheet already
  // traps). Yields while a sub-dialog owns focus — safe only because BOTH
  // sub-dialogs run their own trap (ConfirmDiscardDialog, and per #1776
  // DeleteConfirmDialog too; an untrapped child here lets Tab escape into the
  // background form). Escape is handled by the document keydown handler above,
  // so no onEscape is passed.
  // `isPending` is the focusKey (web-rule 362): a save disables the whole footer
  // (Delete, Cancel, Save), emptying the trap's focusable set — the browser
  // blurs the pressed button to <body> and nothing re-seats it on an error path
  // that leaves the modal open.
  const desktopTrapRef = useFocusTrap<HTMLDivElement>(
    !isMobile && !showDeleteConfirm && !showDiscardConfirm,
    undefined,
    isPending,
  );

  // The keydown listener below is not re-attached on every render, so it reaches
  // the submit handler through a ref: ⌘+S must see the current parent, created
  // id and conflict base version, none of which live in `form`.
  const submitRef = useRef(handleSubmit);
  useLayoutEffect(() => {
    submitRef.current = handleSubmit;
  });

  // ⌘+S submit + Esc dirty-check.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key === 's') {
        e.preventDefault();
        if (formIsValid && !isPending && !isReadOnly) {
          void submitRef.current();
        }
        return;
      }
      if (e.key === 'Escape') {
        // Sub-dialogs own their own Escape handling.
        if (showDeleteConfirm || showDiscardConfirm) return;
        if (isDirty) {
          setShowDiscardConfirm(true);
        } else {
          onClose();
        }
      }
    }
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    formIsValid,
    isPending,
    isDirty,
    isReadOnly,
    showDeleteConfirm,
    showDiscardConfirm,
  ]);

  function setOverageReason(resourceId: string, overageReason: string | undefined) {
    setForm((s) => ({
      ...s,
      assignees: s.assignees.map((a) =>
        a.resourceId === resourceId ? { ...a, overageReason } : a,
      ),
    }));
  }

  // --- Save sequencer -----------------------------------------------------
  function savedAssignmentId(row: AssigneeWorkingRow): string {
    // A row this session created has its id only on `pristine`: a task that was just
    // created has no `savedAssignments`, and a re-added row carries none of its own.
    const id =
      row.assignmentId ??
      pristine.assignees.find((p) => p.resourceId === row.resourceId)?.assignmentId ??
      savedAssignments?.find((a) => a.resourceId === row.resourceId)?.id;
    if (!id) {
      throw new Error(`Couldn't read ${row.resourceName}'s assignment. Reopen the task to retry.`);
    }
    return id;
  }

  /** Each write that lands moves into `pristine`, so a retry sends only what is left. */
  async function syncAssignments(taskId: string) {
    const working = new Set(form.assignees.map((a) => a.resourceId));
    for (const original of pristine.assignees) {
      if (working.has(original.resourceId)) continue;
      await removeAssignment.mutateAsync(savedAssignmentId(original));
      setPristine((p) => ({
        ...p,
        assignees: p.assignees.filter((a) => a.resourceId !== original.resourceId),
      }));
    }
    for (const row of changedAssignees) {
      const { resourceId, overageReason } = row;
      const units = Number(row.units);
      const isSaved = pristine.assignees.some((a) => a.resourceId === resourceId);
      if (isSaved) {
        await updateAssignment.mutateAsync({
          id: savedAssignmentId(row),
          resourceId,
          units,
          overageReason,
        });
        setPristine((p) => ({
          ...p,
          assignees: p.assignees.map((a) => (a.resourceId === resourceId ? row : a)),
        }));
      } else {
        const { assignment } = await addAssignment.mutateAsync({
          taskId,
          resourceId,
          units,
          overageReason,
        });
        // Both copies get the new row id, so a retry can change or remove this person.
        const saved = { ...row, assignmentId: assignment.id };
        const withId = (a: AssigneeWorkingRow) => (a.resourceId === resourceId ? saved : a);
        setForm((f) => ({ ...f, assignees: f.assignees.map(withId) }));
        setPristine((p) => ({ ...p, assignees: [...p.assignees, saved] }));
      }
    }
  }

  async function syncPredecessors(taskId: string) {
    // Stale-pristine guard (#354). If the dependency query is in error
    // state, `pristine` may not reflect the server's true edge set — diffing
    // against it and firing removes risks soft-deleting real predecessors.
    // Bail out and surface a recoverable message; the task itself has
    // already been saved by `handleSubmit`'s outer try.
    if (predsError) {
      throw new Error(
        "Couldn't sync predecessors right now — your task was saved, but the dependency list is out of date. Reopen the task to retry.",
      );
    }

    const pristineIds = new Set(pristine.predecessors.map((p) => p.predecessorId));
    const workingIds = new Set(form.predecessors.map((p) => p.predecessorId));

    // Removed
    for (const original of pristine.predecessors) {
      if (workingIds.has(original.predecessorId)) continue;
      if (original.dependencyId) {
        await removeDependency.mutateAsync({
          id: original.dependencyId,
          predecessor: original.predecessorId,
          successor: taskId,
        });
      }
    }
    // Added
    for (const working of form.predecessors) {
      if (pristineIds.has(working.predecessorId)) continue;
      await addDependency.mutateAsync({
        predecessor: working.predecessorId,
        successor: taskId,
      });
    }
  }

  /**
   * Rebase onto the server's current version and re-save, keeping the user's
   * edits (#2036). Called from the conflict banner's "Keep my edits & save".
   * Invalidating the tasks query lets the board/drawer reflect the concurrent
   * change; passing the version explicitly avoids racing the async setState.
   */
  async function resolveConflictKeepingEdits() {
    if (!conflict) return;
    const serverVersion = conflict.server_version;
    setBaseVersionOverride(serverVersion);
    setConflict(null);
    void queryClient.invalidateQueries({ queryKey: ['tasks', projectId] });
    await handleSubmit(serverVersion);
  }

  async function handleSubmit(overrideBaseVersion?: number) {
    setSubmitError(null);
    setConflict(null);
    // Duration is normalized on blur, but a keyboard submit (⌘+S) can fire while
    // the field still holds a transient sub-1/empty entry that never blurred, so
    // floor it here too — the committed value must always be a valid working-day
    // count (#1974). Milestones are always zero-duration.
    const committedDuration = floorToWorkingDay(form.duration);
    const ctx = {
      committedDuration,
      agileFeatures: Boolean(projectDetail?.agile_features),
    };
    try {
      let savedTaskId: string;
      if (mode === 'create') {
        if (createdTaskId !== null) {
          // Retry after a partial failure (#2901): the task itself was
          // already created on a previous Save click and only the tail
          // failed. Reuse that id and fall through to the tail sync below —
          // POSTing /tasks/ again would create a second row.
          savedTaskId = createdTaskId;
        } else {
          const created = await createTask.mutateAsync(
            buildCreatePayload(form, {
              ...ctx,
              isMilestoneCreate,
              parentId: selectedParentId,
            }),
          );
          savedTaskId = created.id;
        }
      } else {
        if (!task) throw new Error('Edit mode requires a task');
        await updateTask.mutateAsync(
          buildUpdatePayload(form, {
            ...ctx,
            durationTouched,
            id: task.id,
            projectId,
            // #2036: after the user chooses "Keep my edits & save" on the
            // conflict banner, rebase onto the server's current version so the
            // retry is accepted rather than 409ing again.
            baseVersion: overrideBaseVersion ?? baseVersionOverride ?? task.serverVersion,
          }),
        );
        savedTaskId = task.id;
      }
      // Best-effort: assignments + predecessors. Failures here surface as a
      // non-blocking warning; the task itself is already saved.
      try {
        await syncAssignments(savedTaskId);
        await syncPredecessors(savedTaskId);
      } catch (assignErr) {
        // #2901: remember the created id so a retry patches the tail instead
        // of re-creating the task (see the `createdTaskId` declaration above).
        if (mode === 'create') setCreatedTaskId(savedTaskId);
        setSubmitError(describeAssignmentFailure(assignErr));
        return;
      }
      if (mode === 'create') {
        onCreated?.(savedTaskId);
        toast.success(`Created ${form.name.trim()}`);
      }
      onClose();
    } catch (err) {
      const outcome = classifySubmitError(err, itl.lower);
      if ('conflict' in outcome) {
        // Keep the modal open and let the banner below offer rebase-and-resave
        // rather than discarding every edited field (#2036).
        setConflict(outcome.conflict);
        return;
      }
      setSubmitError(outcome.message);
    }
  }

  async function handleDelete() {
    if (!task) return;
    try {
      await deleteTask.mutateAsync(task.id);
      onDeleted?.(task.id);
      onClose();
    } catch (err) {
      setShowDeleteConfirm(false);
      setSubmitError(
        // The server's reason, not axios's "Request failed with status code 400" (#5046).
        err instanceof Error
          ? formatDrfErrorSummary(err, 'Couldn’t delete the task.')
          : 'Couldn’t delete the task.',
      );
    }
  }

  // Last-edited footer source. The feed is now a merged activity stream (#1883),
  // so pick the newest actual field edit (only field-diff entries carry
  // history_date) rather than the newest event of any type.
  const latestHistory =
    taskHistory.data?.pages?.flatMap((p) => p.results).find((r) => r.history_date != null) ?? null;
  const lastEditLabel = latestHistory
    ? latestHistory.history_user
      ? `Edited by ${latestHistory.history_user} ${formatRelative(latestHistory.history_date)}`
      : `Edited ${formatRelative(latestHistory.history_date)}`
    : null;

  // Submit shortcut hint.
  const submitHint = isMac() ? '⌘+S to save' : 'Ctrl+S to save';

  // -----------------------------------------------------------------------
  // Body — single column, field reordering for create vs edit.
  // -----------------------------------------------------------------------
  function renderBody(): ReactNode {
    return (
      <form
        id="task-form"
        onSubmit={(e: FormEvent<HTMLFormElement>) => {
          e.preventDefault();
          if (formIsValid && !isPending && !isReadOnly) void handleSubmit();
        }}
        className="p-5 flex flex-col gap-4"
      >
        {/* Name — always first */}
        <div>
          <label htmlFor="task-name" className="block text-xs font-medium text-neutral-text-secondary mb-1">
            {isMilestoneCreate ? 'Milestone name' : 'Task name'} <span className="text-semantic-critical" aria-hidden="true">*</span>
          </label>
          <input
            id="task-name"
            type="text"
            required
            aria-required="true"
            disabled={isReadOnly}
            value={form.name}
            onChange={(e) => setForm({ ...form, name: e.target.value })}
            placeholder={isMilestoneCreate ? 'e.g. Phase 1 sign-off' : 'What needs doing?'}
            // not a placeholder (rule 122 scope): disabled without permission to edit
            className="w-full h-9 px-3 text-sm text-neutral-text-primary bg-neutral-surface border border-neutral-border rounded-control focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:outline-none placeholder:text-neutral-text-secondary disabled:opacity-60"
          />
        </div>

        {/* Progress slider — edit mode only, second position per Priya's contributor speed */}
        {isEdit && (
          <div>
            <label htmlFor="task-progress" className="block text-xs font-medium text-neutral-text-secondary mb-1">
              Progress
            </label>
            <div className="flex items-center gap-3">
              <input
                id="task-progress"
                type="range"
                min={0}
                max={100}
                step={5}
                disabled={isReadOnly}
                value={form.progress}
                onChange={(e) => setForm({ ...form, progress: Number(e.target.value) })}
                // not a placeholder (rule 122 scope): disabled without permission to edit
                className="flex-1 accent-brand-primary disabled:opacity-60"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={form.progress}
              />
              <span className="tppm-mono text-xs text-neutral-text-primary bg-neutral-surface-sunken px-2 py-0.5 rounded-chip min-w-12 text-center">
                {form.progress}%
              </span>
            </div>
          </div>
        )}

        {/* Status (full width — single-select; Readiness omitted because the API computes it). */}
        <div>
          <label htmlFor="task-status" className="block text-xs font-medium text-neutral-text-secondary mb-1">
            Status
          </label>
          <select
            id="task-status"
            disabled={isReadOnly}
            value={form.status}
            onChange={(e) => setForm({ ...form, status: e.target.value as TaskStatus })}
            // not a placeholder (rule 122 scope): disabled without permission to edit
            className="w-full h-9 px-3 text-sm text-neutral-text-primary bg-neutral-surface border border-neutral-border rounded-control focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:outline-none disabled:opacity-60"
          >
            {STATUS_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>{opt.label}</option>
            ))}
          </select>
        </div>

        {/* Classification — the task taxonomy editor (type / governance_class /
            delivery_mode). All three are server-writable and additive (defaults
            task / flow / waterfall) but had no editor before this group, so the
            taxonomy could be seeded but never changed from the UI. Suppressed in
            milestone-create mode: a milestone is a zero-duration marker, not
            typed/governed work (is_milestone is the relevant flag there). */}
        {!isMilestoneCreate && (
          <div
            role="group"
            aria-labelledby="task-classification-label"
            className="border-t border-neutral-border pt-4 flex flex-col gap-3"
          >
            <div
              id="task-classification-label"
              className="text-xs font-semibold tracking-widest uppercase text-neutral-text-secondary"
            >
              Classification
            </div>

            <div>
              <div className="mb-1 flex items-center gap-1">
                <label htmlFor="task-type" className="text-xs font-medium text-neutral-text-secondary">
                  Type
                </label>
                <FieldHelp
                  label="Type"
                  intro="What kind of work this task is."
                  options={TYPE_OPTIONS.map((o) => ({
                    label: o.label,
                    desc: o.desc,
                    selected: o.value === form.type,
                  }))}
                  docHref={TYPE_DOC}
                />
              </div>
              <select
                id="task-type"
                disabled={isReadOnly}
                value={form.type}
                onChange={(e) => setForm({ ...form, type: e.target.value as TaskType })}
                aria-describedby="task-type-hint"
                // not a placeholder (rule 122 scope): disabled without permission to edit
                className="w-full h-9 px-3 text-sm text-neutral-text-primary bg-neutral-surface border border-neutral-border rounded-control focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:outline-none disabled:opacity-60"
              >
                {TYPE_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>{o.label}</option>
                ))}
              </select>
              <p id="task-type-hint" className="mt-1 text-xs text-neutral-text-secondary">
                {taxonomyDesc(TYPE_OPTIONS, form.type)}
              </p>
            </div>

            <div>
              <div className="mb-1 flex items-center gap-1">
                <label htmlFor="task-governance" className="text-xs font-medium text-neutral-text-secondary">
                  Governance class
                </label>
                <FieldHelp
                  label="Governance class"
                  intro="Which overlay governs this task's subtree."
                  options={GOVERNANCE_OPTIONS.map((o) => ({
                    label: o.label,
                    desc: o.desc,
                    selected: o.value === form.governanceClass,
                  }))}
                  docHref={GOVERNANCE_DOC}
                />
              </div>
              <select
                id="task-governance"
                disabled={isReadOnly}
                value={form.governanceClass}
                onChange={(e) => setForm({ ...form, governanceClass: e.target.value as GovernanceClass })}
                aria-describedby="task-governance-hint"
                // not a placeholder (rule 122 scope): disabled without permission to edit
                className="w-full h-9 px-3 text-sm text-neutral-text-primary bg-neutral-surface border border-neutral-border rounded-control focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:outline-none disabled:opacity-60"
              >
                {renderTaxonomyOptions(GOVERNANCE_OPTIONS, governanceOptionGroups, 'Other governance classes')}
              </select>
              <p id="task-governance-hint" className="mt-1 text-xs text-neutral-text-secondary">
                {taxonomyDesc(GOVERNANCE_OPTIONS, form.governanceClass)}
              </p>
            </div>

            <div>
              <div className="mb-1 flex items-center gap-1">
                <label htmlFor="task-delivery" className="text-xs font-medium text-neutral-text-secondary">
                  Delivery mode
                </label>
                <FieldHelp
                  label="Delivery mode"
                  intro="How this task executes, is estimated, and rolls up."
                  options={DELIVERY_OPTIONS.map((o) => ({
                    label: o.label,
                    desc: o.desc,
                    selected: o.value === form.deliveryMode,
                  }))}
                  docHref={DELIVERY_DOC}
                />
              </div>
              <select
                id="task-delivery"
                disabled={isReadOnly}
                value={form.deliveryMode}
                onChange={(e) => setForm({ ...form, deliveryMode: e.target.value as DeliveryMode })}
                aria-describedby="task-delivery-hint"
                // not a placeholder (rule 122 scope): disabled without permission to edit
                className="w-full h-9 px-3 text-sm text-neutral-text-primary bg-neutral-surface border border-neutral-border rounded-control focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:outline-none disabled:opacity-60"
              >
                {renderTaxonomyOptions(DELIVERY_OPTIONS, deliveryOptionGroups, 'Other delivery modes')}
              </select>
              <p id="task-delivery-hint" className="mt-1 text-xs text-neutral-text-secondary">
                {taxonomyDesc(DELIVERY_OPTIONS, form.deliveryMode)}
              </p>
            </div>
          </div>
        )}

        {/* Parent phase — create mode only, when there is at least one summary
            task in the project. Native datalist gives free typeahead with no
            additional combobox dependency; the value field carries the
            human-readable label, which we map back to the task UUID on commit.
            "No parent" leaves the task at root. */}
        {mode === 'create' && parentOptions.length > 0 && (
          <div>
            <label htmlFor="task-parent" className="block text-xs font-medium text-neutral-text-secondary mb-1">
              Parent phase <span className="text-neutral-text-disabled">(optional)</span>
            </label>
            <select
              id="task-parent"
              disabled={isReadOnly}
              value={selectedParentId ?? ''}
              onChange={(e) => setSelectedParentId(e.target.value || null)}
              aria-describedby="task-parent-hint"
              // not a placeholder (rule 122 scope): disabled without permission to edit
              className="w-full h-9 px-3 text-sm text-neutral-text-primary bg-neutral-surface border border-neutral-border rounded-control focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:outline-none disabled:opacity-60"
            >
              <option value="">— No parent (root)</option>
              {parentOptions.map((opt) => (
                <option key={opt.id} value={opt.id}>{opt.label}</option>
              ))}
            </select>
            <p id="task-parent-hint" className="mt-1 text-xs text-neutral-text-secondary">
              {selectedParentId
                ? selectedParentIsLeaf
                  ? isMilestoneCreate
                    ? 'Adding a milestone here will turn this task into a phase.'
                    : 'Adding a task here will turn this task into a phase.'
                  : isMilestoneCreate
                    ? 'New milestone will be added as a child of this phase.'
                    : 'New task will be added as a child of this phase.'
                : 'Choose "No parent" to add at the project root.'}
            </p>
          </div>
        )}

        {/* Story points (the card estimate) is available on every methodology
            (ADR-0418, #1961); the Sprint selector remains agile-only. On a
            non-agile project only the Pts input renders. */}
        {(() => {
          const showSprint = !!projectDetail?.agile_features;
          const selectedSprint = sprints.find((s) => s.id === form.sprintId);
          // The task names a sprint the list cannot yet vouch for: still loading,
          // or failed and never delivered. `selectedSprint` is undefined in both
          // cases, and reading that as "not ACTIVE" rendered committed points
          // editable on an ACTIVE sprint for as long as the query took (#3424).
          // A list that resolved and lacks the id is not unknown — that sprint
          // simply is not on the page the hook returns.
          const sprintStateUnknown =
            !!form.sprintId && selectedSprint === undefined && (sprintsLoading || sprintsError != null);
          // Commitment is frozen once a sprint goes ACTIVE — match EstimatesTab —
          // and stays frozen while the sprint's state is unknown: the freeze is a
          // withheld affordance, so its safe default is "withheld" (rule 379).
          // No sprint exists off agile, so points stay editable there.
          const pointsReadOnly =
            isReadOnly || (isEdit && (sprintStateUnknown || selectedSprint?.state === 'ACTIVE'));
          return (
            <div
              className={`grid ${showSprint ? 'grid-cols-[1fr_auto]' : 'grid-cols-[auto]'} gap-3 items-end`}
            >
              {showSprint && (
                <div>
                  <label htmlFor="task-sprint" className="block text-xs font-medium text-neutral-text-secondary mb-1">
                    {itl.singular}
                  </label>
                  <select
                    id="task-sprint"
                    disabled={isReadOnly}
                    value={form.sprintId ?? ''}
                    onChange={(e) => setForm({ ...form, sprintId: e.target.value || null })}
                    // not a placeholder (rule 122 scope): disabled without permission to edit
                    className="w-full h-9 px-3 text-sm text-neutral-text-primary bg-neutral-surface border border-neutral-border rounded-control focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:outline-none disabled:opacity-60"
                  >
                    <option value="">No {itl.lower}</option>
                    {sprints
                      .filter((s) => s.state !== 'CANCELLED')
                      .map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.name} {s.state !== 'ACTIVE' ? `(${s.state.toLowerCase()})` : ''}
                        </option>
                      ))}
                  </select>
                </div>
              )}
              <div className="w-20">
                <label htmlFor="task-story-points" className="block text-xs font-medium text-neutral-text-secondary mb-1">
                  Pts
                </label>
                {pointsReadOnly ? (
                  <div
                    role="group"
                    className="w-full h-9 flex items-center justify-center tppm-mono text-sm text-neutral-text-primary bg-neutral-surface-raised border border-neutral-border/50 rounded-control"
                    aria-label={`Story points: ${formatStoryPoints(form.storyPoints, estimationScale) || '—'}`}
                  >
                    {formatStoryPoints(form.storyPoints, estimationScale) || '—'}
                  </div>
                ) : (
                  <StoryPointField
                    id="task-story-points"
                    scale={estimationScale}
                    value={form.storyPoints}
                    onChange={(next) => setForm({ ...form, storyPoints: next })}
                    // Match the visible "Pts" label (WCAG 2.5.3 label-in-name) rather
                    // than overriding it with "Story points".
                    ariaLabel="Pts"
                    className="w-full"
                  />
                )}
              </div>
            </div>
          );
        })()}

        {/* Planned start + Duration — 2-col on desktop, stacked on mobile.
            Milestones and pure-agile projects suppress the Duration column:
            milestones are zero-duration markers; agile teams size in story
            points and velocity→calendar translation happens at program level,
            not per-task (#469). */}
        {(() => {
          // Read the RESOLVED methodology (workspace → program → project,
          // ADR-0107), not the raw per-project override — under an active
          // workspace INHERIT/ENFORCE lock or a program-level preset the
          // resolved value can be AGILE while `methodology` itself is not (#2667).
          const isAgileOnly = projectDetail?.effective_methodology === 'AGILE';
          const showDuration = !isMilestoneCreate && !isAgileOnly;
          return (
            <div className={`grid grid-cols-1 ${showDuration ? 'md:grid-cols-2' : ''} gap-3`}>
              <div>
                <label htmlFor="task-start" className="block text-xs font-medium text-neutral-text-secondary mb-1">
                  {isMilestoneCreate ? 'Date' : 'Planned start'}
                </label>
                <input
                  id="task-start"
                  type="date"
                  disabled={isReadOnly || datesLockedBySprint}
                  aria-describedby={datesLockedBySprint ? 'task-start-sprint-lock' : undefined}
                  value={form.plannedStart}
                  onChange={(e) => setForm({ ...form, plannedStart: e.target.value })}
                  // not a placeholder (rule 122 scope): disabled without permission or when a sprint locks dates
                  className="w-full h-9 px-3 text-sm text-neutral-text-primary bg-neutral-surface border border-neutral-border rounded-control focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:outline-none disabled:opacity-60"
                />
                {datesLockedBySprint && (
                  <p id="task-start-sprint-lock" className="mt-1 text-xs text-neutral-text-secondary">
                    {SPRINT_DATE_LOCK_EXPLANATION}
                  </p>
                )}
              </div>
              {showDuration && (
                <div>
                  <label htmlFor="task-duration" className="block text-xs font-medium text-neutral-text-secondary mb-1">
                    Duration <span className="text-neutral-text-disabled">(working days)</span>
                  </label>
                  <input
                    id="task-duration"
                    type="number"
                    min={isEdit ? 0 : 1}
                    step={1}
                    disabled={isReadOnly}
                    value={durationText}
                    onChange={(e) => {
                      // Let the field hold whatever the user is typing (including
                      // an empty string) so it stays clearable; only push a
                      // parseable number through to the committed value. An empty
                      // or partial entry leaves form.duration at its last valid
                      // value rather than snapping it back to 1 mid-keystroke —
                      // the sticky-leading-"1" bug (#1974).
                      const raw = e.target.value;
                      setDurationTouched(true);
                      setDurationText(raw);
                      const n = Number(raw);
                      if (raw !== '' && Number.isFinite(n)) {
                        commitDuration(n);
                      }
                    }}
                    // `onChange` is silent when the same value is retyped over a
                    // selection; `input` still fires, and that counts (#2760).
                    onInput={() => setDurationTouched(true)}
                    onBlur={() => {
                      // Normalize on blur: an empty or below-floor entry snaps
                      // back to the minimum working-day count (1) so the
                      // committed value is always valid, then re-sync the
                      // display text to the committed number.
                      const n = Number(durationText);
                      const next =
                        durationText.trim() !== '' && Number.isFinite(n) && n >= 1 ? n : 1;
                      if (next !== form.duration) commitDuration(next);
                      setDurationText(String(next));
                    }}
                    // not a placeholder (rule 122 scope): disabled without permission to edit
                    className="w-full h-9 px-3 text-sm text-neutral-text-primary tppm-mono bg-neutral-surface border border-neutral-border rounded-control focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:outline-none disabled:opacity-60"
                  />
                </div>
              )}
            </div>
          );
        })()}

        {/* Three-point (PERT) estimate — create mode only (#2918). The drawer's
            Estimates tab owns editing; this lets a WBS be built out with its
            forecast inputs in one pass. All-or-none, so a partial or unordered
            triple blocks Save with the reason beside the fields. */}
        {!isEdit && !isMilestoneCreate && projectDetail?.effective_methodology !== 'AGILE' && (
          <PertCreateFields
            form={form}
            disabled={isReadOnly}
            onChange={(patch) => setForm((s) => ({ ...s, ...patch }))}
          />
        )}

        {/* Assignees — hidden (not disabled) on a phase, mirroring the
            backend's `assignee_on_phase` rejection (ADR-0293, #1753). A
            phase-in-waiting (no structural child yet) is not a phase yet, so
            it still shows the control — matches backend semantics exactly. */}
        {!isEditingPhase && (
          <div role="group" aria-labelledby="task-assignees-label">
            <div
              id="task-assignees-label"
              className="block text-xs font-medium text-neutral-text-secondary mb-1"
            >
              Assignees
            </div>
            <AssigneesEditor
              rows={form.assignees}
              pool={resourcePool ?? []}
              disabled={isReadOnly}
              onAdd={(r) =>
                setForm((s) => ({
                  ...s,
                  assignees: [
                    ...s.assignees,
                    { resourceId: r.id, resourceName: r.name, units: 1.0 },
                  ],
                }))
              }
              onUpdateUnits={(index, units) =>
                setForm((s) => {
                  const next = [...s.assignees];
                  next[index] = { ...next[index], units, overageReason: undefined };
                  return { ...s, assignees: next };
                })
              }
              onRemove={(index) =>
                setForm((s) => ({ ...s, assignees: withoutIndex(s.assignees, index) }))
              }
              renderRowNotice={(row) =>
                row.overageReason ? (
                  <OverageAccepted
                    row={row}
                    disabled={isPending}
                    onChange={() => setOverageReason(row.resourceId, undefined)}
                  />
                ) : (
                  <div className="px-1.5">
                    <AssignmentCheckNotice
                      check={checkByResource.get(row.resourceId)}
                      personName={row.resourceName}
                      acceptLabel="Accept the overage"
                      busy={isPending}
                      onAccept={(reason) => setOverageReason(row.resourceId, reason)}
                    />
                  </div>
                )
              }
            />
            {!checkTaskId && form.assignees.length > 0 && (
              <p className="mt-1 text-xs text-neutral-text-secondary">
                Load not checked: a new task has no scheduled dates until it is saved.
              </p>
            )}
          </div>
        )}

        {/* Predecessors */}
        <div role="group" aria-labelledby="task-predecessors-label">
          <div
            id="task-predecessors-label"
            className="block text-xs font-medium text-neutral-text-secondary mb-1"
          >
            Predecessors
          </div>
          <PredecessorsEditor
            rows={form.predecessors}
            allTasks={allTasks ?? []}
            currentTaskId={task?.id ?? null}
            disabled={isReadOnly}
            canWrite={canWriteDependencies}
            onAdd={(t) =>
              setForm((s) => ({
                ...s,
                predecessors: [
                  ...s.predecessors,
                  {
                    predecessorId: t.id,
                    predecessorName: t.name,
                    predecessorWbs: t.wbs,
                  },
                ],
              }))
            }
            onRemove={(index) =>
              setForm((s) => ({ ...s, predecessors: withoutIndex(s.predecessors, index) }))
            }
          />
        </div>

        {/* Description */}
        <div>
          <label htmlFor="task-notes" className="block text-xs font-medium text-neutral-text-secondary mb-1">
            Description
          </label>
          <textarea
            id="task-notes"
            rows={4}
            disabled={isReadOnly}
            value={form.notes}
            onChange={(e) => setForm({ ...form, notes: e.target.value })}
            placeholder="Notes, acceptance criteria, links…"
            // not a placeholder (rule 122 scope): disabled without permission to edit
            className="w-full px-3 py-2 text-sm text-neutral-text-primary bg-neutral-surface border border-neutral-border rounded-control resize-vertical focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:outline-none placeholder:text-neutral-text-secondary disabled:opacity-60"
          />
        </div>

        {conflict && (
          <SyncConflictBanner
            conflict={conflict}
            isPending={isPending}
            onKeepEdits={() => void resolveConflictKeepingEdits()}
            onKeepEditing={() => setConflict(null)}
          />
        )}

        {submitError && (
          <div role="alert" className="bg-semantic-critical-bg border border-semantic-critical/30 text-semantic-critical text-xs px-3 py-2 rounded-card">
            {submitError}
          </div>
        )}
      </form>
    );
  }

  // Header eyebrow + title.
  const eyebrow = headerEyebrow({ isReadOnly, isEdit, isMilestoneCreate });
  const headerTitle = headerTitleFor({
    isEdit,
    isMilestoneCreate,
    taskName: task?.name ?? '',
    phaseName,
  });

  function renderHeader() {
    return (
      <div className="flex items-start justify-between px-5 py-4 border-b border-neutral-border">
        <div className="min-w-0">
          <div className="text-xs font-semibold tracking-widest uppercase text-neutral-text-secondary mb-0.5">
            {eyebrow}
          </div>
          <h2 id={TITLE_ID} className="text-base font-semibold text-neutral-text-primary line-clamp-2 m-0" title={headerTitle}>
            {headerTitle || (isMilestoneCreate ? 'New milestone' : 'Add task')}
          </h2>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close"
          className="w-8 h-8 inline-flex items-center justify-center rounded-control text-neutral-text-secondary hover:bg-neutral-surface-sunken focus:ring-2 focus:ring-brand-primary focus:ring-offset-1 focus:outline-none shrink-0"
        >
          <span aria-hidden="true">×</span>
        </button>
      </div>
    );
  }

  function renderFooter() {
    if (isReadOnly) {
      return (
        <div className="flex items-center justify-end px-5 py-3 border-t border-neutral-border bg-neutral-surface-raised">
          <button
            type="button"
            onClick={onClose}
            className="h-8 md:h-8 min-h-11 md:min-h-0 px-3 rounded-control border border-neutral-border bg-transparent text-[13px] text-neutral-text-primary hover:bg-neutral-surface-sunken focus:ring-2 focus:ring-brand-primary focus:ring-offset-1 focus:outline-none"
          >
            Close
          </button>
        </div>
      );
    }

    return (
      <div className="px-5 py-3 border-t border-neutral-border bg-neutral-surface-raised flex items-center justify-between gap-3 flex-wrap">
        <div className="flex items-center gap-3 min-w-0 flex-1">
          {isEdit && canDelete && (
            <button
              type="button"
              onClick={() => setShowDeleteConfirm(true)}
              disabled={isPending || deleteTask.isPending}
              // not a placeholder (rule 122 scope): disabled while the request is pending
              className="text-[13px] text-semantic-critical hover:bg-semantic-critical/5 px-2 py-1 rounded-control focus:ring-2 focus:ring-semantic-critical focus:ring-offset-1 focus:outline-none disabled:opacity-50"
              aria-haspopup="dialog"
            >
              Delete task
            </button>
          )}
          {isEdit ? (
            lastEditLabel && (
              <span className="text-xs text-neutral-text-disabled truncate">{lastEditLabel}</span>
            )
          ) : (
            <span className="text-xs text-neutral-text-disabled">{submitHint}</span>
          )}
        </div>
        <div className="flex gap-2 shrink-0">
          <button
            type="button"
            onClick={() => {
              if (isDirty) {
                setShowDiscardConfirm(true);
              } else {
                onClose();
              }
            }}
            disabled={isPending}
            // not a placeholder (rule 122 scope): disabled while the request is pending
            className="h-8 md:h-8 min-h-11 md:min-h-0 px-3 rounded-control border border-neutral-border bg-transparent text-[13px] text-neutral-text-primary hover:bg-neutral-surface-sunken focus:ring-2 focus:ring-brand-primary focus:ring-offset-1 focus:outline-none disabled:opacity-50"
          >
            Cancel
          </button>
          <Button
            type="submit"
            form="task-form"
            variant="primary"
            size="md"
            disabled={!formIsValid || isPending}
            aria-keyshortcuts="Meta+S Control+S"
            className="min-h-11 md:min-h-0"
          >
            {isPending
              ? (isEdit ? 'Saving…' : 'Creating…')
              : isEdit
                ? 'Save changes'
                : isMilestoneCreate
                  ? 'Create milestone'
                  : 'Create task'}
          </Button>
        </div>
      </div>
    );
  }

  // Mobile: full-screen BottomSheet (size='full' — see ADR-0052 §5).
  if (isMobile) {
    return (
      <>
        <BottomSheet isOpen onClose={onClose} titleId={TITLE_ID} size="full" hasDragHandle={false}>
          <div className="flex flex-col h-full">
            {renderHeader()}
            <div className="flex-1 overflow-y-auto">{renderBody()}</div>
            {renderFooter()}
          </div>
        </BottomSheet>
        {showDeleteConfirm && task && (
          <DeleteConfirmDialog
            taskName={task.name}
            isPending={deleteTask.isPending}
            subtaskCount={deleteBlastRadius.subtaskCount}
            dependencyCount={deleteBlastRadius.dependencyCount}
            onCancel={() => setShowDeleteConfirm(false)}
            onConfirm={() => { void handleDelete(); }}
          />
        )}
        {showDiscardConfirm && (
          <ConfirmDiscardDialog
            onKeepEditing={() => setShowDiscardConfirm(false)}
            onDiscard={onClose}
          />
        )}
      </>
    );
  }

  // Desktop: centered fixed-position modal.
  return (
    <>
      <div
        aria-hidden="true"
        className="hidden md:block fixed inset-0 z-40 bg-neutral-overlay backdrop-blur-[2px] motion-safe:animate-scrim-fade"
        onPointerDown={() => {
          if (isDirty) {
            setShowDiscardConfirm(true);
          } else {
            onClose();
          }
        }}
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={TITLE_ID}
        className="hidden md:flex fixed inset-0 z-50 items-center justify-center pointer-events-none"
      >
        <div
          ref={desktopTrapRef}
          tabIndex={-1}
          className="bg-neutral-surface border border-neutral-border rounded-card overflow-hidden flex flex-col w-[560px] max-h-[90vh] pointer-events-auto focus:outline-none motion-safe:animate-modal-scale-in"
        >
          {renderHeader()}
          <div className="flex-1 overflow-y-auto">{renderBody()}</div>
          {renderFooter()}
        </div>
      </div>
      {showDeleteConfirm && task && (
        <DeleteConfirmDialog
          taskName={task.name}
          isPending={deleteTask.isPending}
          subtaskCount={deleteBlastRadius.subtaskCount}
          dependencyCount={deleteBlastRadius.dependencyCount}
          onCancel={() => setShowDeleteConfirm(false)}
          onConfirm={() => { void handleDelete(); }}
        />
      )}
      {showDiscardConfirm && (
        <ConfirmDiscardDialog
          onKeepEditing={() => setShowDiscardConfirm(false)}
          onDiscard={onClose}
        />
      )}
    </>
  );
}

/** An accepted overage waiting for the form's own Save, with the way to take it back. */
function OverageAccepted({
  row,
  disabled,
  onChange,
}: {
  row: AssigneeWorkingRow;
  disabled: boolean;
  onChange: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2 px-1.5 text-xs text-neutral-text-primary">
      <span role="status" className="min-w-0 break-words">
        <OverallocBadge variant="glyph" /> Over the ceiling, accepted: {row.overageReason}
      </span>
      <Button
        variant="secondary"
        size="sm"
        className="max-md:h-11"
        aria-label={`Change the reason for ${row.resourceName}`}
        disabled={disabled}
        onClick={onChange}
      >
        Change
      </Button>
    </div>
  );
}

// not a placeholder (rule 122 scope): disabled without permission to edit
const PERT_INPUT_CLASS =
  'w-full h-9 px-3 text-sm text-neutral-text-primary tppm-mono bg-neutral-surface border border-neutral-border rounded-control focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:outline-none disabled:opacity-60';

/** Collapsed-by-default disclosure for the create-mode three-point estimate (#2918). */
// TODO(#5069): the triple is reachable from this modal (shared by the board, schedule,
// calendar, grid and sprints views) and from paste-many. Not covered yet: the CSV/Jira
// importers' mapping targets, and the build-mode blank draft row and lane/mobile quick-add
// composers (name-only; they do not open this modal).
function PertCreateFields({
  form,
  disabled,
  onChange,
}: {
  form: FormState;
  disabled: boolean;
  onChange: (patch: Partial<FormState>) => void;
}) {
  const state = readPertCreate(form);
  const error =
    state.kind === 'incomplete'
      ? 'Enter all three estimates, or clear them.'
      : state.kind === 'out_of_order'
        ? 'Estimates must satisfy optimistic \u2264 most likely \u2264 pessimistic.'
        : null;
  const fields: { id: string; label: string; key: 'pertOptimistic' | 'pertMostLikely' | 'pertPessimistic' }[] = [
    { id: 'task-pert-optimistic', label: 'Optimistic', key: 'pertOptimistic' },
    { id: 'task-pert-most-likely', label: 'Most likely', key: 'pertMostLikely' },
    { id: 'task-pert-pessimistic', label: 'Pessimistic', key: 'pertPessimistic' },
  ];
  return (
    <details className="group" data-testid="task-pert-create" open={error !== null}>
      <summary className="cursor-pointer text-xs font-medium text-neutral-text-secondary focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:outline-none rounded-control min-h-[44px] flex items-center">
        Three-point estimate (optional)
      </summary>
      <div className="mt-2 grid grid-cols-3 gap-3">
        {fields.map((f) => (
          <div key={f.id}>
            <label htmlFor={f.id} className="block text-xs font-medium text-neutral-text-secondary mb-1">
              {f.label} <span className="text-neutral-text-secondary">(days)</span>
            </label>
            <input
              id={f.id}
              type="number"
              min={0}
              step={1}
              disabled={disabled}
              value={form[f.key]}
              aria-invalid={error !== null}
              aria-describedby={error ? 'task-pert-error' : undefined}
              onChange={(e) => onChange({ [f.key]: e.target.value })}
              className={PERT_INPUT_CLASS}
            />
          </div>
        ))}
      </div>
      {error && (
        <p id="task-pert-error" role="alert" className="mt-1 text-xs text-semantic-critical">
          {error}
        </p>
      )}
    </details>
  );
}
