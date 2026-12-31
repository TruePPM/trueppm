import { CloseIcon, WarningIcon } from '@/components/Icons';
import { OverallocBadge } from '@/components/Overalloc';
import { Fragment, useEffect, useRef, useState } from 'react';
import { useTaskAssignments } from '@/hooks/useTaskAssignments';
import {
  useAddAssignment,
  useUpdateAssignment,
  useRemoveAssignment,
  type AssignmentWarning,
} from '@/hooks/useAssignmentMutations';
import { AssignmentCheckNotice } from '@/features/allocation/AssignmentCheckNotice';
import { ASSIGNMENTS_ONLY_NOTE, fitsText, notCheckedText } from '@/features/allocation/verdictText';
import {
  allocationRefusalVerdict,
  checkBreaks,
  useAssignmentChecks,
  type AssignmentCheckState,
} from '@/hooks/useAllocation';
import type { ResourceKind } from '@/api/types';
import type { TaskAssignment } from '@/types';
import { useReportComposerDirty } from './ComposerDirtyContext';
import { AssignmentSkeleton } from './AssignmentSkeleton';
import { AssignmentRow } from './AssignmentRow';
import { ResourceSearchCombobox } from './ResourceSearchCombobox';

export interface ResourceAssignmentSectionProps {
  taskId: string;
  projectId: string;
  /** ADR-0133/1142: when false, assignments render read-only (no units input,
   *  no remove, no "+ Add resource") so a non-editor never hits a 403. */
  canEdit?: boolean;
}

/** An add or a changed allocation that is being checked. Nothing is saved until it passes. */
interface HeldAssignment {
  /** Unset for a new assignment. */
  assignmentId?: string;
  resourceId: string;
  resourceName: string;
  /** Set on a replacement, so the optimistic row draws the new resource's tile. */
  resourceKind?: ResourceKind;
  units: number;
  /** Set when the assignment is being handed over: the name of who it leaves. */
  replaces?: string;
}

/** What the check found, kept on screen after the save it allowed. */
function savedText(held: HeldAssignment, check: AssignmentCheckState): string {
  const { result } = check;
  if (!result) return '';
  // A verdict kept after the save still says what it left out (#3882).
  const found = result.verdict
    ? `${fitsText(result.verdict)} ${ASSIGNMENTS_ONLY_NOTE}`
    : notCheckedText(held.resourceName, result.not_judged_reason);
  const done = held.replaces
    ? `Replaced ${held.replaces} with ${held.resourceName}`
    : `Saved ${held.resourceName}`;
  return `${done} at ${Math.round(held.units * 100)}%. ${found}`;
}

export function ResourceAssignmentSection({
  taskId,
  projectId,
  canEdit = true,
}: ResourceAssignmentSectionProps) {
  const [showSearch, setShowSearch] = useState(false);
  /** The assignment whose replacement picker is open. One picker at a time. */
  const [replacingId, setReplacingId] = useState<string | null>(null);
  const [overallocationWarning, setOverallocationWarning] = useState<AssignmentWarning | null>(
    null,
  );
  const [skillMismatchWarning, setSkillMismatchWarning] = useState<AssignmentWarning | null>(null);
  const [held, setHeld] = useState<HeldAssignment | null>(null);
  const [savedNote, setSavedNote] = useState('');
  // Bumped to put a row's input back to the saved allocation.
  const [resetCount, setResetCount] = useState(0);
  const addResourceButtonRef = useRef<HTMLButtonElement>(null);
  const sectionRef = useRef<HTMLElement>(null);
  /** The held change already sent, so one clean check saves once. */
  const sentRef = useRef<HeldAssignment | null>(null);

  // A held change exists only here until its check returns, so leaving the task has to
  // ask first. Discarding drops it, even if the check would have allowed it: the person
  // was told it is unsaved. The host keys this section by task, so none carries over.
  useReportComposerDirty(held !== null);

  const { data: assignments, isLoading } = useTaskAssignments(taskId);
  const addAssignment = useAddAssignment(projectId);
  const updateAssignment = useUpdateAssignment(taskId, projectId);
  const removeAssignment = useRemoveAssignment(taskId, projectId);

  const [check] = useAssignmentChecks(
    held
      ? [{ project: projectId, task: taskId, resource: held.resourceId, units: held.units }]
      : [],
    0,
  );
  const saving = addAssignment.isPending || updateAssignment.isPending;

  function hold(change: HeldAssignment) {
    if (saving) return;
    setHeld(change);
    setSavedNote('');
  }

  /**
   * One change is held at a time, so a picker left open would replace a typed or held
   * allocation with its pick, with no write and no message. Closed from the first
   * keystroke, not at commit: picking an option does not blur the input.
   */
  function closePickers() {
    setShowSearch(false);
    setReplacingId(null);
  }

  function focusAfter(change: HeldAssignment) {
    setTimeout(() => {
      const control = change.replaces === undefined ? 'units' : 'replace';
      const target = change.assignmentId
        ? sectionRef.current?.querySelector<HTMLElement>(
            `[data-assignment-${control}="${change.assignmentId}"]`,
          )
        : addResourceButtonRef.current;
      // The check's answer scrolls itself into view; focus must not pull away from it.
      target?.focus({ preventScroll: true });
    }, 50);
  }

  function cancelHeld() {
    if (!held) return;
    setHeld(null);
    setResetCount((n) => n + 1);
    focusAfter(held);
  }

  function save(change: HeldAssignment, overageReason?: string) {
    const { assignmentId, resourceId, units } = change;
    const note = check && !overageReason ? savedText(change, check) : '';
    // A refusal keeps the change held: its verdict arrives as the check's new answer.
    // Any other failure has its own toast, and the change goes back to what is saved.
    const onError = (error: Error) => {
      if (allocationRefusalVerdict(error)) return;
      setHeld(null);
      setResetCount((n) => n + 1);
    };
    if (assignmentId) {
      const replacementName = change.replaces === undefined ? undefined : change.resourceName;
      updateAssignment.mutate(
        {
          id: assignmentId,
          resourceId,
          units,
          replacementName,
          replacementKind: change.resourceKind,
          overageReason,
        },
        {
          onSuccess: () => {
            setHeld(null);
            setSavedNote(note);
          },
          onError,
        },
      );
      return;
    }
    addAssignment.mutate(
      { taskId, resourceId, units, overageReason },
      {
        onSuccess: ({ warnings }) => {
          setHeld(null);
          const overallocated = warnings.find((w) => w.code === 'resource_overallocated') ?? null;
          // Someone who has just accepted the overage does not need it reported back.
          setOverallocationWarning(overageReason ? null : overallocated);
          setSkillMismatchWarning(warnings.find((w) => w.code === 'skill_mismatch') ?? null);
          setSavedNote(overallocated ? '' : note);
        },
        onError,
      },
    );
  }

  // Picking a person or committing a number is the decision to save, so a check that finds
  // nothing over the ceiling saves without another click.
  useEffect(() => {
    if (!held || !check?.result || checkBreaks(check) || sentRef.current === held) return;
    sentRef.current = held;
    save(held);
    // `save` is rebuilt every render; the ref is what makes this run once per change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [held, check?.result]);

  function handleSelectResource(resourceId: string, resourceName: string) {
    setShowSearch(false);
    setOverallocationWarning(null);
    setSkillMismatchWarning(null);
    const change = { resourceId, resourceName, units: 1 };
    hold(change);
    focusAfter(change);
  }

  /** Replacing a person is one pick: the new one takes over the same allocation (#5513). */
  function handleReplace(
    assignment: TaskAssignment,
    resourceId: string,
    resourceName: string,
    resourceKind?: ResourceKind,
  ) {
    setReplacingId(null);
    setOverallocationWarning(null);
    setSkillMismatchWarning(null);
    const change = {
      assignmentId: assignment.id,
      resourceId,
      resourceName,
      resourceKind,
      units: assignment.units,
      replaces: assignment.resourceName,
    };
    hold(change);
    focusAfter(change);
  }

  function dismissReplace(assignmentId: string) {
    setReplacingId(null);
    setTimeout(
      () =>
        sectionRef.current
          ?.querySelector<HTMLElement>(`[data-assignment-replace="${assignmentId}"]`)
          ?.focus(),
      50,
    );
  }

  function handleUnits(assignment: TaskAssignment, units: number) {
    if (units === assignment.units) {
      setHeld(null);
      return;
    }
    hold({
      assignmentId: assignment.id,
      resourceId: assignment.resourceId,
      resourceName: assignment.resourceName,
      units,
    });
  }

  function handleDismiss() {
    setShowSearch(false);
    setTimeout(() => addResourceButtonRef.current?.focus(), 50);
  }

  return (
    <section ref={sectionRef} aria-label="Assignees">
      <h3 className="text-xs font-semibold tracking-widest uppercase text-neutral-text-secondary mb-2">
        Assignees
      </h3>

      {isLoading ? (
        <AssignmentSkeleton />
      ) : (
        <>
          {assignments?.length === 0 && (
            <p className="text-xs text-neutral-text-secondary mb-2">None</p>
          )}

          {assignments?.map((assignment) => (
            <Fragment key={`${assignment.id}-${resetCount}`}>
              <AssignmentRow
                assignment={assignment}
                onUnitsChange={(decimal) => handleUnits(assignment, decimal)}
                heldUnits={held?.assignmentId === assignment.id ? held.units : undefined}
                onReplace={() => {
                  setShowSearch(false);
                  setReplacingId((open) => (open === assignment.id ? null : assignment.id));
                }}
                isReplaceOpen={replacingId === assignment.id}
                isReplaceDisabled={held !== null}
                onDraftChange={closePickers}
                onRemove={() => {
                  removeAssignment.mutate(assignment.id);
                  if (held?.assignmentId === assignment.id) setHeld(null);
                  setReplacingId(null);
                  setSavedNote('');
                  // Clear warnings for this resource when the assignment is removed.
                  if (overallocationWarning?.resource_id === assignment.resourceId) {
                    setOverallocationWarning(null);
                  }
                  if (skillMismatchWarning?.resource_id === assignment.resourceId) {
                    setSkillMismatchWarning(null);
                  }
                }}
                // One change is held at a time: a second row edited meanwhile would show a
                // number that was never checked or saved. A held replacement also freezes
                // its own row, or a units edit would drop the replacement unsaid.
                isUpdating={
                  saving ||
                  (held !== null &&
                    (held.assignmentId !== assignment.id || held.replaces !== undefined))
                }
                isRemoving={
                  removeAssignment.isPending && removeAssignment.variables === assignment.id
                }
                readOnly={!canEdit}
              />
              {canEdit && replacingId === assignment.id && (
                <div className="py-1.5">
                  <p className="mb-1 text-xs text-neutral-text-secondary">
                    Replace {assignment.resourceName} with
                  </p>
                  <ResourceSearchCombobox
                    label={`Replacement for ${assignment.resourceName}`}
                    excludeIds={assignments.map((a) => a.resourceId)}
                    onSelect={(id, name, kind) => handleReplace(assignment, id, name, kind)}
                    onDismiss={() => dismissReplace(assignment.id)}
                    taskId={taskId}
                  />
                </div>
              )}
            </Fragment>
          ))}

          {canEdit && (
            <AssignmentCheckNotice
              check={check}
              personName={held?.resourceName ?? ''}
              idleText={savedNote}
              busy={saving}
              onAccept={(reason) => held && save(held, reason)}
              onCancel={cancelHeld}
            />
          )}

          {/* Overallocation warning — shown after a successful add when the resource
              is over capacity. Assignment is saved; this is informational only. */}
          {overallocationWarning && (
            <AssignmentWarningBanner
              warning={overallocationWarning}
              onDismiss={() => setOverallocationWarning(null)}
              dismissLabel="Dismiss overallocation warning"
            />
          )}

          {/* Skill mismatch warning — shown when the assigned resource lacks a required skill. */}
          {skillMismatchWarning && (
            <AssignmentWarningBanner
              warning={skillMismatchWarning}
              onDismiss={() => setSkillMismatchWarning(null)}
              dismissLabel="Dismiss skill mismatch warning"
            />
          )}
        </>
      )}

      {/* Add resource controls — hidden for non-editors (ADR-0133/1142). */}
      {canEdit && (
        <div className="mt-2">
          {showSearch ? (
            <ResourceSearchCombobox
              onSelect={handleSelectResource}
              onDismiss={handleDismiss}
              taskId={taskId}
            />
          ) : (
            <button
              ref={addResourceButtonRef}
              type="button"
              // aria-disabled: focus returns here while a pick is checked, and a disabled
              // button cannot hold it.
              aria-disabled={saving || held !== null || undefined}
              onClick={() => {
                if (saving || held !== null) return;
                setReplacingId(null);
                setShowSearch(true);
              }}
              // not a placeholder (rule 122 scope): disabled while saving (pending) or held for review (boundary)
              className="h-7 px-3 rounded-control text-xs border border-neutral-border
              text-neutral-text-secondary hover:text-neutral-text-primary hover:border-brand-primary
              aria-disabled:opacity-40 aria-disabled:cursor-not-allowed
              focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1"
            >
              + Add resource
            </button>
          )}
        </div>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Shared warning banner (overallocation + skill mismatch)
// ---------------------------------------------------------------------------

interface AssignmentWarningBannerProps {
  warning: AssignmentWarning;
  onDismiss: () => void;
  dismissLabel: string;
}

function AssignmentWarningBanner({
  warning,
  onDismiss,
  dismissLabel,
}: AssignmentWarningBannerProps) {
  return (
    <div
      role="alert"
      className="mt-2 flex items-start gap-2 rounded-card border border-semantic-at-risk/40
        bg-transparent px-3 py-2 text-xs text-semantic-at-risk"
    >
      {/* Rule 464: an over-allocation advisory carries the shared ▲; the banner keeps
          its at-risk tone, and the server's detail text states the verdict. */}
      {warning.code === 'resource_overallocated' ? (
        <OverallocBadge variant="glyph" className="shrink-0 leading-4" />
      ) : (
        <WarningIcon
          className="mt-0.5 shrink-0 inline-block h-3 w-3 align-[-0.125em]"
          aria-hidden="true"
        />
      )}
      <p className="flex-1">{warning.detail}</p>
      <button
        type="button"
        onClick={onDismiss}
        aria-label={dismissLabel}
        className="shrink-0 text-semantic-at-risk/60 hover:text-semantic-at-risk
          focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-semantic-at-risk
          focus-visible:ring-offset-1 rounded-control"
      >
        <CloseIcon className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
    </div>
  );
}
