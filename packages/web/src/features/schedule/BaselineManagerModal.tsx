import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Link } from 'react-router';

import { Button } from '@/components/Button';
import { EmptyState } from '@/components/EmptyState';
import { ClockIcon, CloseIcon, PencilIcon, WarningIcon } from '@/components/Icons';
import { QueryErrorState } from '@/components/QueryErrorState';
import { toast } from '@/components/Toast';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { usePageSearchParams } from '@/hooks/usePageSearchParams';
import { setSearchParam } from '@/hooks/useUrlSelectedId';
import { CaptureBaselineConfirmDialog } from './CaptureBaselineConfirmDialog';
import { ChangesetIndicator } from './ChangesetIndicator';
import { RebaselineButton } from './RebaselineButton';
import { useFocusTrap } from '@/hooks/useFocusTrap';
import { useProjectMembers } from '@/hooks/useProjectMembers';
import { useProject } from '@/hooks/useProject';
import { useChangeset } from '@/hooks/useChangeset';
import {
  useActivateBaseline,
  DRAWN_BASELINE_PARAM,
  useBaselines,
  useCreateBaseline,
  useDeleteBaseline,
  useRenameBaseline,
  type ApiBaseline,
} from '@/hooks/useBaselines';
import { ROLE_ADMIN, ROLE_OWNER } from '@/lib/roles';
import { useUserDateFormat } from '@/hooks/useUserDateFormat';

interface BaselineManagerModalProps {
  projectId: string;
  /** Caller's project role ordinal (from useCurrentUserRole); null while loading. */
  currentRole: number | null;
  onClose: () => void;
  /** A baseline was chosen with "Show on Gantt": the host turns its bars on. */
  onShowOnGantt?: () => void;
}

/**
 * Project-level baseline manager (ADR-0376, #1864). Lists baselines and wires
 * the existing capture / activate / delete hooks to UI. Launched from the
 * Schedule toolbar Actions (···) menu.
 *
 * Role gates are render-gates only — the server is authoritative (create →
 * IsProjectAdmin, destroy → IsProjectOwner) and 403s regardless. Activate and
 * delete are immediate row actions (web-rule 217 instant-toggle carve-out);
 * delete is destructive so it routes through a self-trapping confirm (web-rule
 * 206). The modal yields its own focus trap while that confirm is open (#1776).
 */
export function BaselineManagerModal({
  projectId,
  currentRole,
  onClose,
  onShowOnGantt,
}: BaselineManagerModalProps) {
  const canCapture = currentRole != null && currentRole >= ROLE_ADMIN;
  const roleCanActivate = canCapture;
  // A committed plan's baseline moves only through the changeset decision
  // (ADR-1477): the server refuses activate with 409 use_baseline_decision, so the
  // row offers no "Set active" there. Unknown lifecycle keeps today's behavior.
  const { data: project } = useProject(projectId);
  const committed = project?.lifecycle === 'active';
  const { data: changeset } = useChangeset(projectId, canCapture && committed);
  const canActivate = roleCanActivate && !committed;
  // Rename shares create's gate (IsProjectAdmin); a committed plan may still rename.
  const canRename = canCapture;
  const canDelete = currentRole != null && currentRole >= ROLE_OWNER;

  const { data: baselines = [], isLoading, isError, refetch } = useBaselines(projectId);
  const { members } = useProjectMembers(projectId);
  const nameById = useMemo(
    () => new Map(members.map((m) => [String(m.id), m.username])),
    [members],
  );

  const createBaseline = useCreateBaseline(projectId);
  const activateBaseline = useActivateBaseline(projectId);
  const deleteBaseline = useDeleteBaseline(projectId);
  const renameBaseline = useRenameBaseline(projectId);

  const [deleteTarget, setDeleteTarget] = useState<ApiBaseline | null>(null);
  const [showCaptureConfirm, setShowCaptureConfirm] = useState(false);
  // The changeset sheet (ADR-1477) stacks above this modal; yield the trap to it.
  const [changesetSheetOpen, setChangesetSheetOpen] = useState(false);

  // Yield the trap while a nested confirm (capture or delete) is open (web-rule 245/206).
  // `activateBaseline.isPending` is the focusKey (web-rule 362): it disables the
  // "Set active" button the user just pressed, so the browser blurs it to <body>
  // and the trap has to re-seat.
  // A pending rename must not dismiss the modal: the row unmounts and the per-call
  // onSuccess/onError never fire, so the save outcome would be lost. Every dismissal
  // path (Escape, scrim, Close button) goes through here.
  function requestClose() {
    if (!renameBaseline.isPending) onClose();
  }

  const trapRef = useFocusTrap<HTMLDivElement>(
    deleteTarget === null && !showCaptureConfirm && !changesetSheetOpen,
    requestClose,
    `${activateBaseline.isPending}:${renameBaseline.isPending}`,
  );

  const activeBaselineName = baselines.find((b) => b.is_active)?.name;

  // Drawing a baseline on the Gantt is a view choice kept in the URL (ADR-1756
  // U2): it never activates anything, so every member gets it. A phone draws no
  // ghost bars, so the row action is absent there.
  const phone = useBreakpoint() === 'sm';
  const [searchParams, setSearchParams] = usePageSearchParams();
  const requestedId = searchParams.get(DRAWN_BASELINE_PARAM);
  const drawnId =
    baselines.find((b) => b.id === requestedId)?.id ?? baselines.find((b) => b.is_active)?.id;

  function handleShowOnGantt(b: ApiBaseline) {
    setSearchParam(setSearchParams, DRAWN_BASELINE_PARAM, b.is_active ? null : b.id);
    // Choosing a baseline asks to see it, even with its bars switched off.
    onShowOnGantt?.();
    onClose();
  }

  function handleCaptureConfirmed() {
    if (!navigator.onLine) {
      toast.info("You're offline — reconnect to capture a baseline.");
      return;
    }
    createBaseline.mutate(
      {},
      {
        onSuccess: (b) => {
          toast.success(`Captured ${b.name}`);
          setShowCaptureConfirm(false);
        },
        onError: () => toast.error("Couldn't capture baseline — try again."),
      },
    );
  }

  function handleActivate(b: ApiBaseline) {
    if (!navigator.onLine) {
      toast.info("You're offline — reconnect to change the active baseline.");
      return;
    }
    activateBaseline.mutate(b.id, {
      onSuccess: () => toast.success(`${b.name} is now the active baseline`),
      onError: () => toast.error("Couldn't activate baseline — try again."),
    });
  }

  function handleConfirmDelete() {
    const b = deleteTarget;
    if (!b) return;
    if (!navigator.onLine) {
      toast.info("You're offline — reconnect to delete a baseline.");
      return;
    }
    deleteBaseline.mutate(b.id, {
      onSuccess: () => {
        toast.success(`Deleted ${b.name}`);
        setDeleteTarget(null);
      },
      // On error keep the confirm open; deleteBaseline.isError drives the inline message.
    });
  }

  return (
    <div
      ref={trapRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby="baseline-manager-title"
      tabIndex={-1}
      className="fixed inset-0 z-50 flex items-center justify-center bg-neutral-overlay p-4 focus:outline-none motion-safe:animate-scrim-fade"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) requestClose();
      }}
    >
      <div
        className="flex max-h-[80vh] w-full max-w-[560px] flex-col rounded-lg border border-neutral-border bg-neutral-surface shadow-pop motion-safe:animate-modal-scale-in"
        onPointerDown={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-neutral-border px-5 py-4">
          <div className="min-w-0">
            <h2
              id="baseline-manager-title"
              className="text-base font-semibold text-neutral-text-primary"
            >
              Baselines
            </h2>
            <p className="mt-0.5 text-xs text-neutral-text-secondary">
              Snapshots of this project&apos;s planned schedule.
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {canCapture && (
              <Button
                variant="primary"
                size="sm"
                onClick={() => setShowCaptureConfirm(true)}
                disabled={createBaseline.isPending}
              >
                Capture baseline
              </Button>
            )}
            <button
              type="button"
              onClick={requestClose}
              aria-disabled={renameBaseline.isPending || undefined}
              aria-label="Close baselines"
              className="flex h-8 w-8 items-center justify-center rounded-control text-neutral-text-secondary hover:bg-neutral-surface-sunken hover:text-neutral-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1"
            >
              <CloseIcon className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="overflow-y-auto px-5 py-4 [scrollbar-gutter:stable]">
          {isLoading ? (
            <LoadingRows />
          ) : isError ? (
            <QueryErrorState
              variant="inline"
              message="Couldn't load baselines."
              onRetry={() => void refetch()}
            />
          ) : baselines.length === 0 ? (
            <EmptyState
              icon={ClockIcon}
              title="No baselines yet"
              description="Capture a baseline to freeze the current plan and track how the schedule drifts from it."
              action={
                canCapture ? (
                  <Button
                    variant="primary"
                    onClick={() => setShowCaptureConfirm(true)}
                    disabled={createBaseline.isPending}
                  >
                    Capture baseline
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <>
              <ul className="flex flex-col">
                {baselines.map((b) => (
                  <BaselineRow
                    key={b.id}
                    baseline={b}
                    capturedBy={
                      b.created_by != null ? nameById.get(String(b.created_by)) : undefined
                    }
                    canActivate={canActivate}
                    canDelete={canDelete}
                    canRename={canRename}
                    renaming={renameBaseline}
                    activating={activateBaseline.isPending}
                    onActivate={handleActivate}
                    onDelete={setDeleteTarget}
                    drawn={b.id === drawnId}
                    onShowOnGantt={phone ? undefined : handleShowOnGantt}
                  />
                ))}
              </ul>
              {baselines.length >= 2 && (
                <Link
                  to={`/projects/${projectId}/baselines/compare`}
                  className="mt-3 inline-flex min-h-11 items-center rounded-control text-sm font-medium text-brand-primary underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1"
                >
                  Compare baselines
                </Link>
              )}
              {/* A committed plan's baseline moves through the changeset decision
                  (ADR-1477), which replaces "Set active" here. */}
              {committed && (
                <div className="mt-4 flex justify-end">
                  <ChangesetIndicator
                    projectId={projectId}
                    currentRole={currentRole}
                    onSheetOpenChange={setChangesetSheetOpen}
                  />
                  {/* The indicator above is absent with nothing open; Rebaseline takes its place. */}
                  {canCapture && changeset?.open_count === 0 && (
                    <RebaselineButton
                      projectId={projectId}
                      currentRole={currentRole}
                      onSheetOpenChange={setChangesetSheetOpen}
                    />
                  )}
                </div>
              )}
              <Link
                to={`/projects/${projectId}/settings#baselines`}
                className="mt-4 inline-flex min-h-11 items-center text-xs text-brand-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary md:min-h-0"
              >
                Change-control trail
              </Link>
              {!canCapture && (
                <p className="mt-4 text-xs text-neutral-text-secondary">
                  Baselines are captured by a project admin.
                </p>
              )}
            </>
          )}
        </div>
      </div>

      {showCaptureConfirm && (
        <CaptureBaselineConfirmDialog
          activeBaselineName={activeBaselineName}
          isPending={createBaseline.isPending}
          onCancel={() => {
            if (!createBaseline.isPending) setShowCaptureConfirm(false);
          }}
          onConfirm={handleCaptureConfirmed}
        />
      )}

      {deleteTarget && (
        <BaselineDeleteConfirm
          baseline={deleteTarget}
          isPending={deleteBaseline.isPending}
          isError={deleteBaseline.isError}
          onCancel={() => {
            if (!deleteBaseline.isPending) {
              deleteBaseline.reset();
              setDeleteTarget(null);
            }
          }}
          onConfirm={handleConfirmDelete}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Row
// ---------------------------------------------------------------------------

interface BaselineRowProps {
  baseline: ApiBaseline;
  capturedBy: string | undefined;
  canActivate: boolean;
  canDelete: boolean;
  canRename: boolean;
  renaming: ReturnType<typeof useRenameBaseline>;
  activating: boolean;
  onActivate: (b: ApiBaseline) => void;
  onDelete: (b: ApiBaseline) => void;
  /** The Gantt is set to draw this baseline. */
  drawn: boolean;
  onShowOnGantt?: (b: ApiBaseline) => void;
}

function BaselineRow({
  baseline,
  capturedBy,
  canActivate,
  canDelete,
  canRename,
  renaming,
  activating,
  onActivate,
  onDelete,
  drawn,
  onShowOnGantt,
}: BaselineRowProps) {
  const { formatInstantDate } = useUserDateFormat();
  const active = baseline.is_active;
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(baseline.name);
  const [error, setError] = useState<string | null>(null);
  const editButtonRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // Focus + select the name when the editor opens (the user just asked to edit it).
  useEffect(() => {
    if (editing) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [editing]);

  // The Save button the user pressed is disabled while pending, which blurs it to
  // <body>; on a refused save put focus back on the input so the error is reached
  // (web-rule 245/362).
  const wasPending = useRef(false);
  useEffect(() => {
    if (wasPending.current && !renaming.isPending && editing) {
      inputRef.current?.focus();
    }
    wasPending.current = renaming.isPending;
  }, [renaming.isPending, editing]);

  function startEdit() {
    setDraft(baseline.name);
    setError(null);
    setEditing(true);
  }

  function stopEdit() {
    setEditing(false);
    setError(null);
    // Return focus to the control that opened the editor (the input unmounts).
    requestAnimationFrame(() => editButtonRef.current?.focus());
  }

  function submitRename(e: FormEvent) {
    e.preventDefault();
    const name = draft.trim();
    if (name === '') {
      setError('Enter a name.');
      return;
    }
    if (name === baseline.name) {
      stopEdit();
      return;
    }
    if (!navigator.onLine) {
      toast.info("You're offline — reconnect to rename a baseline.");
      return;
    }
    renaming.mutate(
      { baselineId: baseline.id, name },
      {
        onSuccess: (b) => {
          toast.success(`Renamed to ${b.name}`);
          stopEdit();
        },
        onError: (err) => {
          const data = (err as { response?: { data?: { name?: string[] | string } } }).response
            ?.data;
          const detail = Array.isArray(data?.name) ? data?.name[0] : data?.name;
          setError(detail ?? "Couldn't rename baseline — try again.");
        },
      },
    );
  }

  return (
    <li className="flex items-start justify-between gap-3 border-b border-neutral-border py-3 last:border-b-0">
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          {/* State dot is decorative; the "Active" word is the non-color signal (web-rule 6/120). */}
          <span
            aria-hidden="true"
            className={`h-2 w-2 shrink-0 rounded-full ${
              active ? 'bg-semantic-on-track' : 'border border-neutral-text-secondary'
            }`}
          />
          {editing ? (
            <form onSubmit={submitRename} className="flex min-w-0 flex-1 items-center gap-2">
              <input
                type="text"
                ref={inputRef}
                value={draft}
                maxLength={255}
                aria-label={`Name for ${baseline.name}`}
                aria-invalid={error !== null}
                aria-describedby={error ? `baseline-rename-error-${baseline.id}` : undefined}
                readOnly={renaming.isPending}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    // Cancel the edit, not the surrounding modal's focus-trap escape.
                    e.stopPropagation();
                    if (!renaming.isPending) stopEdit();
                  }
                }}
                className="min-w-0 flex-1 rounded-control border border-neutral-border bg-neutral-surface px-2 py-1 text-sm text-neutral-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary"
              />
              <Button type="submit" variant="primary" size="sm" disabled={renaming.isPending}>
                {renaming.isPending ? 'Saving…' : 'Save'}
              </Button>
              <Button variant="ghost" size="sm" onClick={stopEdit} disabled={renaming.isPending}>
                Cancel
              </Button>
            </form>
          ) : (
            <span className="truncate text-sm font-medium text-neutral-text-primary">
              {baseline.name}
            </span>
          )}
          {canRename && !editing && (
            <button
              ref={editButtonRef}
              type="button"
              onClick={startEdit}
              aria-label={`Rename ${baseline.name}`}
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-control text-neutral-text-secondary hover:bg-neutral-surface-sunken hover:text-neutral-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1"
            >
              <PencilIcon className="h-4 w-4" aria-hidden="true" />
            </button>
          )}
          {active && !editing && (
            <span className="rounded-chip bg-semantic-on-track-bg px-2 py-0.5 text-xs font-medium text-semantic-on-track">
              Active
            </span>
          )}
        </div>
        {error && (
          <p
            id={`baseline-rename-error-${baseline.id}`}
            role="alert"
            className="mt-1 text-xs text-semantic-critical"
          >
            {error}
          </p>
        )}
        <p className="mt-1 text-xs text-neutral-text-secondary">
          Captured{' '}
          <span className="tppm-mono">{formatInstantDate(baseline.created_at, 'medium')}</span>
          {capturedBy ? ` · by ${capturedBy}` : ''} · {baseline.task_count} task
          {baseline.task_count === 1 ? '' : 's'}
        </p>
        {!baseline.has_cpm_dates && (
          <p className="mt-1 flex items-center gap-1 text-xs text-neutral-text-secondary">
            <WarningIcon className="inline-block h-3 w-3 shrink-0" aria-hidden="true" />
            Captured before the schedule was fully calculated
          </p>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {/* Quiet, and set apart from "Set active": this one changes only the view. */}
        {onShowOnGantt && (
          <button
            type="button"
            aria-pressed={drawn}
            aria-label={`${drawn ? 'Shown on Gantt' : 'Show on Gantt'}: ${baseline.name}`}
            onClick={() => onShowOnGantt(baseline)}
            className="mr-2 inline-flex min-h-11 min-w-11 items-center justify-center rounded-control px-2 py-1 text-xs text-neutral-text-secondary hover:bg-neutral-surface-sunken hover:text-neutral-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1 aria-pressed:font-medium aria-pressed:text-neutral-text-primary"
          >
            {drawn ? 'Shown on Gantt' : 'Show on Gantt'}
          </button>
        )}
        {canActivate && !active && (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => onActivate(baseline)}
            disabled={activating}
          >
            Set active
          </Button>
        )}
        {canDelete && (
          <Button variant="danger" size="sm" onClick={() => onDelete(baseline)}>
            Delete
          </Button>
        )}
      </div>
    </li>
  );
}

// ---------------------------------------------------------------------------
// Delete confirm — self-trapping (web-rule 206)
// ---------------------------------------------------------------------------

interface BaselineDeleteConfirmProps {
  baseline: ApiBaseline;
  isPending: boolean;
  isError: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

function BaselineDeleteConfirm({
  baseline,
  isPending,
  isError,
  onCancel,
  onConfirm,
}: BaselineDeleteConfirmProps) {
  // Owns its own trap; Cancel is first in DOM so the trap seats focus on it,
  // never on the destructive button (web-rule 206).
  const trapRef = useFocusTrap<HTMLDivElement>(true, onCancel, isPending);
  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-neutral-overlay p-4 motion-safe:animate-scrim-fade"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget && !isPending) onCancel();
      }}
    >
      <div
        ref={trapRef}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="baseline-delete-title"
        aria-describedby="baseline-delete-body"
        tabIndex={-1}
        className="w-full max-w-sm rounded-lg border border-neutral-border bg-neutral-surface p-5 shadow-pop motion-safe:animate-modal-scale-in focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1"
        onPointerDown={(e) => e.stopPropagation()}
      >
        <h2
          id="baseline-delete-title"
          className="mb-2 text-sm font-semibold text-neutral-text-primary"
        >
          Delete this baseline?
        </h2>
        <p id="baseline-delete-body" className="mb-4 text-xs text-neutral-text-secondary">
          &ldquo;{baseline.name}&rdquo; and its {baseline.task_count}-task snapshot will be
          permanently removed. Task comparisons that use it will no longer have a baseline. This
          can&apos;t be undone.
        </p>
        {isError && (
          <p role="alert" className="mb-3 text-xs text-semantic-critical">
            Couldn&apos;t delete — try again.
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" size="sm" onClick={onCancel} disabled={isPending}>
            Cancel
          </Button>
          <Button variant="danger" size="sm" onClick={onConfirm} disabled={isPending}>
            {isPending ? 'Deleting…' : 'Delete baseline'}
          </Button>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Loading skeleton (web-rule 248)
// ---------------------------------------------------------------------------

function LoadingRows() {
  return (
    <div role="status" aria-label="Loading baselines…" className="flex flex-col gap-4">
      {[0, 1, 2].map((i) => (
        <div key={i} className="motion-safe:animate-pulse">
          <div className="h-4 w-40 rounded bg-neutral-surface-sunken" aria-hidden="true" />
          <div className="mt-2 h-3 w-56 rounded bg-neutral-surface-sunken" aria-hidden="true" />
        </div>
      ))}
    </div>
  );
}
