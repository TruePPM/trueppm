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
import type { TaskStatus, TaskType, GovernanceClass, DeliveryMode } from '@/types';
import { ROLE_VIEWER, canAuthorDependencies, foldsPlanningDetail } from '@/lib/roles';
import { PlanningDisclosure } from '@/components/PlanningDisclosure';
import { Button } from '@/components/Button';
import { FieldHelp } from '@/components/FieldHelp';
import { toast } from '@/components/Toast';
import { useScheduleTasks } from '@/hooks/useScheduleTasks';
import { useSprints } from '@/hooks/useSprints';
import { useProject } from '@/hooks/useProject';
import { useIterationLabel } from '@/hooks/useIterationLabel';
import { useCurrentUserRole } from '@/hooks/useCurrentUserRole';
import { useProjectResourcePool } from '@/hooks/useProjectResourcePool';
import {
  useCreateTask,
  useAddDependency,
  parseCyclicDependencyError,
  formatCycleMessage,
  type CreateTaskPayload,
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
import { extractValidationMessage, isClientRejection } from '@/lib/apiError';
import { classifyPertTriple, parsePertInput, type PertTripleState } from '@/lib/pertTriple';
import { StoryPointField } from '@/features/backlog/StoryPointField';
import {
  deliveryModeGroups,
  governanceClassGroups,
  type TaxonomyGroups,
} from '@/lib/taskClassificationDefaults';
import { GOVERNANCE_HELP } from '@/lib/taskClassification';

export interface TaskFormModalProps {
  /** Project the task is created in. */
  projectId: string;
  /** Phase name shown in the header for context (e.g. "Add to Phase 2 · Design"). */
  phaseName?: string;
  /** WBS parent id. Sent as `parent_id` to POST /tasks/. */
  parentId?: string | null;
  /** Default initial status. Defaults to 'NOT_STARTED' if omitted. */
  defaultStatus?: TaskStatus;
  /** When true, the modal renders in milestone-create mode: title becomes
   *  "New milestone", "Planned start" relabels to "Date", the Duration field
   *  is hidden (milestones are zero-duration), and the submit payload includes
   *  `is_milestone: true, duration: 0`. */
  isMilestone?: boolean;
  /** Close handler — fires on Cancel, Esc (if not dirty), close button, or after a successful save. */
  onClose: () => void;
  /** Optional notification when the task is created. Fires before onClose so the
   *  caller can run side effects keyed to the new task id (e.g. canvas pulse,
   *  aria-live announce). */
  onCreated?: (taskId: string) => void;
  /** When true, mobile shell is rendered (caller passes the existing `isMobile` from useBoardDensity). */
  isMobile: boolean;
  /** Pre-populate the sprint selector (e.g. when opening from SprintsView). */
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
// Governance is a label that gates nothing, and `hybrid` is not offered (ADR-1794);
// this dialog only creates, so no stored `hybrid` value ever needs to show here.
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
  {
    value: 'tech_debt',
    label: 'Tech Debt',
    desc: 'Refactoring or remediation. Scheduled like a task and counts toward velocity; reported separately.',
  },
  {
    value: 'epic',
    label: 'Epic',
    desc: 'Structural parent — groups child work and rolls up. Excluded from scheduling.',
  },
];

// No option below carries a hardcoded "(default)" marker — which value is the
// default now depends on the project's methodology (#2667). The <select>
// groups the methodology-consistent value(s) first instead (see
// `governanceClassGroups` / `deliveryModeGroups`).
const GOVERNANCE_OPTIONS: Array<TaxonomyOption<GovernanceClass>> = [
  { value: 'flow', label: 'Flow', desc: 'A label for agile, sprint or kanban work.' },
  { value: 'gated', label: 'Gated', desc: 'A label for phase-gated waterfall work.' },
];

const DELIVERY_OPTIONS: Array<TaxonomyOption<DeliveryMode>> = [
  {
    value: 'waterfall',
    label: 'Waterfall',
    desc: 'Explicit percent-complete; participates in CPM and the baseline.',
  },
  { value: 'scrum', label: 'Scrum', desc: 'Rolls up from story-point burndown; velocity-tracked.' },
  {
    value: 'kanban',
    label: 'Kanban',
    desc: 'Rolls up from item throughput on a WIP-limited board.',
  },
  { value: 'milestone', label: 'Milestone', desc: 'Zero-duration gate marking a date or phase.' },
];

function taxonomyDesc<V extends string>(options: Array<TaxonomyOption<V>>, value: V): string {
  return options.find((o) => o.value === value)?.desc ?? '';
}

function taxonomyLabel<V extends string>(options: Array<TaxonomyOption<V>>, value: V): string {
  return options.find((o) => o.value === value)?.label ?? value;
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
const GOVERNANCE_DOC = `${CLASSIFICATION_DOC}#governance-label--which-way-of-working-the-subtree-follows`;
const DELIVERY_DOC = `${CLASSIFICATION_DOC}#delivery-mode--how-the-work-executes-and-rolls-up`;

interface FormState {
  name: string;
  status: TaskStatus;
  type: TaskType;
  governanceClass: GovernanceClass;
  deliveryMode: DeliveryMode;
  plannedStart: string;
  duration: number;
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

function initialState(defaultStatus: TaskStatus, sprintId: string | null): FormState {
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
    sprintId,
    storyPoints: null,
    notes: '',
    pertOptimistic: '',
    pertMostLikely: '',
    pertPessimistic: '',
    assignees: [],
    predecessors: [],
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

/** Header title: what is being created, qualified by the phase it lands in. */
function headerTitleFor(isMilestone: boolean, phaseName?: string): string {
  if (isMilestone) return 'New milestone';
  return phaseName ? `Add to ${phaseName}` : 'Add task';
}

/** Fields the payload builder reads off the component. */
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

/** What to say when the create itself is refused. */
function describeCreateError(err: unknown): string {
  // A create under a parent that would make the parent a summary while it drives an
  // SS/SF link (#4830): the server's sentence names the link, axios's message does not.
  const refusal = linkRefusalMessage(err);
  if (refusal) return refusal;
  return err instanceof Error ? err.message : `Couldn’t save the task. Try again.`;
}

function floorToWorkingDay(duration: number): number {
  return Number.isFinite(duration) && duration >= 1 ? duration : 1;
}

/**
 * Task create dialog (issue #305, ADR-0052). Create only: an existing task is edited in
 * the drawer or on its page, where each field commits as the user leaves it (ADR-1716).
 *
 * The task is POSTed first to obtain its id, then its assignments and dependencies are
 * created. A failure in that tail surfaces as a non-blocking warning and the modal stays
 * open so the user can retry; the task itself is already written and visible. The retry
 * must not re-POST /tasks/: `createdTaskId` remembers the id from the first successful
 * create so a subsequent Save reuses it and only retries the tail (#2901).
 */
export function TaskFormModal({
  projectId,
  phaseName,
  parentId,
  defaultStatus = 'NOT_STARTED',
  isMilestone: isMilestoneCreate = false,
  onClose,
  onCreated,
  isMobile,
  defaultSprintId,
}: TaskFormModalProps) {
  const [form, setForm] = useState<FormState>(() =>
    initialState(defaultStatus, defaultSprintId ?? null),
  );
  const [pristine, setPristine] = useState<FormState>(form);
  // Raw text backing the Duration input. Kept separate from the numeric
  // form.duration so the field can hold a transient empty/partial string while
  // editing — a controlled number input that coerces empty → 1 on every
  // keystroke can never be cleared, which strands the user with a sticky
  // leading "1" (#1974). form.duration is the committed value; this is only
  // the in-flight display. Normalized back to a valid number on blur.
  const [durationText, setDurationText] = useState<string>(() => String(form.duration));
  /**
   * Commit a parsed duration to the form. Hoisted out of the duration input's
   * `onChange`/`onBlur` so neither has to nest the `setForm` updater as a fifth
   * function level (Sonar S2004).
   */
  const commitDuration = useCallback((days: number) => {
    setForm((f) => ({ ...f, duration: days }));
  }, []);
  const [submitError, setSubmitError] = useState<string | null>(null);
  // #2901: id of a task this modal session already created, when the
  // create succeeded but the assignment/dependency tail failed. Without this the Save button the
  // error banner invites the user to press again would re-POST /tasks/ and
  // silently duplicate the row. Once set, `handleSubmit` reuses this id and
  // retries only the tail instead of creating a second task.
  const [createdTaskId, setCreatedTaskId] = useState<string | null>(null);
  // #838: dirty-discard confirmation now uses the ARIA-managed ConfirmDiscardDialog
  // instead of window.confirm (which is unmanaged by the focus trap / screen reader).
  const [showDiscardConfirm, setShowDiscardConfirm] = useState(false);
  // Selected parent in create mode. Seeded from prop (the inferred phase from
  // the highlighted Schedule row) but user-overridable via the picker below
  // so they can move the new task into a different phase before save.
  const [selectedParentId, setSelectedParentId] = useState<string | null>(parentId ?? null);

  // Dependent queries
  const { tasks: allTasks } = useScheduleTasks(projectId);
  const { sprints } = useSprints(projectId);
  const { data: projectDetail } = useProject(projectId);
  // A contributor adding a task meets a name and dates first; the taxonomy keeps the
  // server's defaults and stays one press away (web rule 507, #2863).
  const foldPlanning = foldsPlanningDetail(projectDetail?.shows_planning_detail);
  // Effective estimation scale drives the points picker/labels (ADR-0510, #2027).
  const estimationScale = projectDetail?.effective_estimation_scale ?? 'fibonacci';
  // Resolved (workspace → program → project) methodology drives the
  // Classification defaults and which options are grouped as "consistent with
  // this project" below (#2667). Falls back to HYBRID — the ungrouped,
  // no-behavior-change preset — until the project detail resolves.
  const effectiveMethodology = projectDetail?.effective_methodology ?? 'HYBRID';
  const governanceOptionGroups = governanceClassGroups(effectiveMethodology);
  const deliveryOptionGroups = deliveryModeGroups(effectiveMethodology);

  // Seed governanceClass/deliveryMode with the server's own defaults for this project
  // the moment they arrive (#2667, #3300), so the dialog opens on the value the server
  // would pick. Fires once — a user who has already opened the picker owns the
  // field from then on, even if `projectDetail` refetches in the background.
  // Updates `pristine` in lockstep with `form` so the seed itself never marks
  // an untouched dialog dirty (see `isDirty` below).
  const appliedMethodologyDefaults = useRef(false);
  useEffect(() => {
    const governanceClass = projectDetail?.default_governance_class;
    const deliveryMode = projectDetail?.default_delivery_mode;
    if (appliedMethodologyDefaults.current) return;
    if (!governanceClass || !deliveryMode) return;
    appliedMethodologyDefaults.current = true;
    setForm((f) => ({ ...f, governanceClass, deliveryMode }));
    setPristine((f) => ({ ...f, governanceClass, deliveryMode }));
  }, [projectDetail]);

  const itl = useIterationLabel(projectId);
  const { role, isError: roleError } = useCurrentUserRole(projectId);
  const { data: resourcePool } = useProjectResourcePool(projectId);
  // Mutations
  const createTask = useCreateTask(projectId);
  const addAssignment = useAddAssignment(projectId);
  // Only a retry changes or removes an assignment, so these act on the task already created.
  const updateAssignment = useUpdateAssignment(createdTaskId ?? '', projectId);
  const removeAssignment = useRemoveAssignment(createdTaskId ?? '', projectId);
  const addDependency = useAddDependency(projectId);

  // Rows whose allocation this save would write. A task that does not exist yet has no
  // dates to check against, so its rows are checked only if the first save leaves some over.
  const checkTaskId = createdTaskId;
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
  // A role that is still loading or failed keeps the form open: the server enforces on save,
  // and locking an author out on a dropped request is worse than one refused write.
  const isReadOnly = isViewer;

  // Candidate parents — every task that can author a child:
  // existing summaries AND leaf tasks. Picking a leaf parent will turn it
  // into a summary as soon as the new child is saved (the API derives
  // `is_summary` from `EXISTS(child)` — see views.py annotate). Milestones
  // are excluded because a milestone is a zero-duration marker, not a
  // container. Sorted by WBS so the picker order matches the Schedule's
  // outline. The label includes the WBS path because names are not always
  // unique ("Design" can appear in multiple programs). #378.
  const parentOptions = useMemo(() => {
    if (!allTasks) return [];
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
  }, [allTasks]);

  const selectedParentIsLeaf =
    selectedParentId !== null &&
    parentOptions.find((o) => o.id === selectedParentId)?.isSummary === false;

  // Dirty check — by-value comparison.
  const isDirty = useMemo(() => {
    return JSON.stringify(form) !== JSON.stringify(pristine);
  }, [form, pristine]);

  // Duration >= 1, except milestones which are always zero-duration.
  const formIsValid =
    form.name.trim().length > 0 &&
    !assigneesHeld &&
    (isMilestoneCreate || form.duration >= 1) &&
    (isMilestoneCreate || ['none', 'ok'].includes(readPertCreate(form).kind));

  const isPending = createTask.isPending;

  // #838: trap focus inside the desktop modal (the mobile BottomSheet already
  // traps). Yields while the discard dialog owns focus, which runs its own trap. Escape is handled by the document keydown handler above,
  // so no onEscape is passed.
  // `isPending` is the focusKey (web-rule 362): a save disables the whole footer
  // (Cancel, Save), emptying the trap's focusable set — the browser
  // blurs the pressed button to <body> and nothing re-seats it on an error path
  // that leaves the modal open.
  const desktopTrapRef = useFocusTrap<HTMLDivElement>(
    !isMobile && !showDiscardConfirm,
    undefined,
    isPending,
  );

  // The keydown listener below is not re-attached on every render, so it reaches
  // the submit handler through a ref: ⌘+S must see the current parent and
  // created id, neither of which lives in `form`.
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
        if (showDiscardConfirm) return;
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
  }, [formIsValid, isPending, isDirty, isReadOnly, showDiscardConfirm]);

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
    // A re-added row carries no id of its own; `pristine` still has the one it was saved under.
    const id =
      row.assignmentId ??
      pristine.assignees.find((p) => p.resourceId === row.resourceId)?.assignmentId;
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
    const pristineIds = new Set(pristine.predecessors.map((p) => p.predecessorId));
    for (const working of form.predecessors) {
      if (pristineIds.has(working.predecessorId)) continue;
      await addDependency.mutateAsync({
        predecessor: working.predecessorId,
        successor: taskId,
      });
      // Moved into `pristine` as it lands, so a retry sends only what is left.
      setPristine((p) => ({ ...p, predecessors: [...p.predecessors, working] }));
    }
  }

  async function handleSubmit() {
    setSubmitError(null);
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
      let savedTaskId = createdTaskId;
      if (savedTaskId === null) {
        const created = await createTask.mutateAsync(
          buildCreatePayload(form, { ...ctx, isMilestoneCreate, parentId: selectedParentId }),
        );
        savedTaskId = created.id;
      }
      // Best-effort: assignments + predecessors. Failures here surface as a
      // non-blocking warning; the task itself is already saved.
      try {
        await syncAssignments(savedTaskId);
        await syncPredecessors(savedTaskId);
      } catch (assignErr) {
        // #2901: remember the created id so a retry patches the tail instead
        // of re-creating the task (see the `createdTaskId` declaration above).
        setCreatedTaskId(savedTaskId);
        setSubmitError(describeAssignmentFailure(assignErr));
        return;
      }
      onCreated?.(savedTaskId);
      toast.success(`Created ${form.name.trim()}`);
      onClose();
    } catch (err) {
      setSubmitError(describeCreateError(err));
    }
  }

  // Submit shortcut hint.
  const submitHint = isMac() ? '⌘+S to save' : 'Ctrl+S to save';

  // -----------------------------------------------------------------------
  // Body — single column.
  // -----------------------------------------------------------------------
  function renderBody(): ReactNode {
    const classificationFields = (
      <div
        role="group"
        aria-labelledby="task-classification-label"
        className={`flex flex-col gap-3 ${foldPlanning ? 'pt-1' : 'border-t border-neutral-border pt-4'}`}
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
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
          <p id="task-type-hint" className="mt-1 text-xs text-neutral-text-secondary">
            {taxonomyDesc(TYPE_OPTIONS, form.type)}
          </p>
        </div>

        <div>
          <div className="mb-1 flex items-center gap-1">
            <label
              htmlFor="task-governance"
              className="text-xs font-medium text-neutral-text-secondary"
            >
              Governance label
            </label>
            <FieldHelp
              label="Governance label"
              intro={GOVERNANCE_HELP}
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
            onChange={(e) =>
              setForm({ ...form, governanceClass: e.target.value as GovernanceClass })
            }
            aria-describedby="task-governance-hint"
            // not a placeholder (rule 122 scope): disabled without permission to edit
            className="w-full h-9 px-3 text-sm text-neutral-text-primary bg-neutral-surface border border-neutral-border rounded-control focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:outline-none disabled:opacity-60"
          >
            {renderTaxonomyOptions(
              GOVERNANCE_OPTIONS,
              governanceOptionGroups,
              'Other governance labels',
            )}
          </select>
          <p id="task-governance-hint" className="mt-1 text-xs text-neutral-text-secondary">
            {taxonomyDesc(GOVERNANCE_OPTIONS, form.governanceClass)}
          </p>
        </div>

        <div>
          <div className="mb-1 flex items-center gap-1">
            <label
              htmlFor="task-delivery"
              className="text-xs font-medium text-neutral-text-secondary"
            >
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
    );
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
          <label
            htmlFor="task-name"
            className="block text-xs font-medium text-neutral-text-secondary mb-1"
          >
            {isMilestoneCreate ? 'Milestone name' : 'Task name'}{' '}
            <span className="text-semantic-critical" aria-hidden="true">
              *
            </span>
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

        {/* Status (full width — single-select; Readiness omitted because the API computes it). */}
        <div>
          <label
            htmlFor="task-status"
            className="block text-xs font-medium text-neutral-text-secondary mb-1"
          >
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
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>

        {/* Classification — the task taxonomy editor (type / governance_class /
            delivery_mode). All three are server-writable and additive (defaults
            task / flow / waterfall) but had no editor before this group, so the
            taxonomy could be seeded but never changed from the UI. Suppressed in
            milestone-create mode: a milestone is a zero-duration marker, not
            typed/governed work (is_milestone is the relevant flag there). */}
        {!isMilestoneCreate &&
          (foldPlanning ? (
            <PlanningDisclosure
              label="Planning details"
              summary={[
                taxonomyLabel(TYPE_OPTIONS, form.type),
                taxonomyLabel(DELIVERY_OPTIONS, form.deliveryMode),
                taxonomyLabel(GOVERNANCE_OPTIONS, form.governanceClass),
              ].join(' · ')}
              testId="task-form-planning-details"
              className="border-t border-neutral-border pt-2"
            >
              {() => classificationFields}
            </PlanningDisclosure>
          ) : (
            classificationFields
          ))}

        {/* Parent phase — when there is at least one summary
            task in the project. Native datalist gives free typeahead with no
            additional combobox dependency; the value field carries the
            human-readable label, which we map back to the task UUID on commit.
            "No parent" leaves the task at root. */}
        {parentOptions.length > 0 && (
          <div>
            <label
              htmlFor="task-parent"
              className="block text-xs font-medium text-neutral-text-secondary mb-1"
            >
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
                <option key={opt.id} value={opt.id}>
                  {opt.label}
                </option>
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
          return (
            <div
              className={`grid ${showSprint ? 'grid-cols-[1fr_auto]' : 'grid-cols-[auto]'} gap-3 items-end`}
            >
              {showSprint && (
                <div>
                  <label
                    htmlFor="task-sprint"
                    className="block text-xs font-medium text-neutral-text-secondary mb-1"
                  >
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
                <label
                  htmlFor="task-story-points"
                  className="block text-xs font-medium text-neutral-text-secondary mb-1"
                >
                  Pts
                </label>
                <StoryPointField
                  id="task-story-points"
                  scale={estimationScale}
                  value={form.storyPoints}
                  onChange={(next) => setForm({ ...form, storyPoints: next })}
                  // Match the visible "Pts" label (WCAG 2.5.3 label-in-name) rather
                  // than overriding it with "Story points".
                  disabled={isReadOnly}
                  ariaLabel="Pts"
                  className="w-full"
                />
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
                <label
                  htmlFor="task-start"
                  className="block text-xs font-medium text-neutral-text-secondary mb-1"
                >
                  {isMilestoneCreate ? 'Date' : 'Planned start'}
                </label>
                <input
                  id="task-start"
                  type="date"
                  disabled={isReadOnly}
                  value={form.plannedStart}
                  onChange={(e) => setForm({ ...form, plannedStart: e.target.value })}
                  // not a placeholder (rule 122 scope): disabled without permission or when a sprint locks dates
                  className="w-full h-9 px-3 text-sm text-neutral-text-primary bg-neutral-surface border border-neutral-border rounded-control focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:outline-none disabled:opacity-60"
                />
              </div>
              {showDuration && (
                <div>
                  <label
                    htmlFor="task-duration"
                    className="block text-xs font-medium text-neutral-text-secondary mb-1"
                  >
                    Duration <span className="text-neutral-text-disabled">(working days)</span>
                  </label>
                  <input
                    id="task-duration"
                    type="number"
                    min={1}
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
                      setDurationText(raw);
                      const n = Number(raw);
                      if (raw !== '' && Number.isFinite(n)) {
                        commitDuration(n);
                      }
                    }}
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

        {/* Three-point (PERT) estimate (#2918). The drawer's
            Estimates tab owns editing; this lets a WBS be built out with its
            forecast inputs in one pass. All-or-none, so a partial or unordered
            triple blocks Save with the reason beside the fields. */}
        {!isMilestoneCreate && projectDetail?.effective_methodology !== 'AGILE' && (
          <PertCreateFields
            form={form}
            disabled={isReadOnly}
            onChange={(patch) => setForm((s) => ({ ...s, ...patch }))}
          />
        )}

        {/* Assignees */}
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
                  { resourceId: r.id, resourceName: r.name, resourceKind: r.kind, units: 1.0 },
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
            currentTaskId={createdTaskId}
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
          <label
            htmlFor="task-notes"
            className="block text-xs font-medium text-neutral-text-secondary mb-1"
          >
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

        {submitError && (
          <div
            role="alert"
            className="bg-semantic-critical-bg border border-semantic-critical/30 text-semantic-critical text-xs px-3 py-2 rounded-card"
          >
            {submitError}
          </div>
        )}
      </form>
    );
  }

  const eyebrow = isReadOnly ? 'VIEW TASK' : isMilestoneCreate ? 'NEW MILESTONE' : 'NEW TASK';
  const headerTitle = headerTitleFor(isMilestoneCreate, phaseName);

  function renderHeader() {
    return (
      <div className="flex items-start justify-between px-5 py-4 border-b border-neutral-border">
        <div className="min-w-0">
          <div className="text-xs font-semibold tracking-widest uppercase text-neutral-text-secondary mb-0.5">
            {eyebrow}
          </div>
          <h2
            id={TITLE_ID}
            className="text-base font-semibold text-neutral-text-primary line-clamp-2 m-0"
            title={headerTitle}
          >
            {headerTitle}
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
          <span className="text-xs text-neutral-text-disabled">{submitHint}</span>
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
            {isPending ? 'Creating…' : isMilestoneCreate ? 'Create milestone' : 'Create task'}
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
  const fields: {
    id: string;
    label: string;
    key: 'pertOptimistic' | 'pertMostLikely' | 'pertPessimistic';
  }[] = [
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
            <label
              htmlFor={f.id}
              className="block text-xs font-medium text-neutral-text-secondary mb-1"
            >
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
