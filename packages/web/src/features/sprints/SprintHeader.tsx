import type { ReactNode, Ref } from 'react';
import type { ApiSprint, SprintState } from '@/types';
import { useIterationLabel } from '@/hooks/useIterationLabel';
import { SprintOverflowMenu } from './SprintOverflowMenu';

interface Props {
  /** The currently-active sprint (or null when none is active). */
  sprint: ApiSprint | null;
  /** 1-based sprint number derived from chronological order in the project. */
  sprintNumber: number;
  /** True when at least one sprint is already in PLANNED state. */
  hasPlannedSprint: boolean;
  onPlanNext: () => void;
  /**
   * Open the cadence generator (#2968). Rendered beside Plan-next and under the
   * same `canManageLifecycle` gate as the rest of the lifecycle chrome — the API
   * itself sits at Member+, so a headless caller below Scheduler is not blocked;
   * this is UI consistency with the adjacent control, not the authorization line.
   */
  onGenerateCadence: () => void;
  onCloseSprint: () => void;
  onFilter: () => void;
  /** Optional ref forwarded to the Filter button — anchor for the popover (#299). */
  filterButtonRef?: Ref<HTMLButtonElement>;
  /**
   * SCHEDULER+ may drive the sprint lifecycle (#2146). Below it the Plan-next
   * and Close-sprint buttons are not rendered at all — a Viewer had full
   * Plan/Close chrome that 403'd on click, inconsistent with the already-gated
   * empty-state "Plan a sprint" CTA. Filter stays available to every role.
   */
  canManageLifecycle: boolean;
  /**
   * The sprint the workspace is currently SHOWING (any state) — the target of the
   * overflow menu's per-sprint settings. Distinct from `sprint`, which is the
   * active sprint that titles the header. Omit to render no overflow menu.
   */
  menuSprint?: ApiSprint | null;
  projectId?: string;
  /** SCHEDULER+ may change per-sprint settings; lower roles see them read-only. */
  canEditSprintSettings?: boolean;
  /** Status control shown before the actions (the cross-project slip badge). */
  badge?: ReactNode;
}

const STATE_PILL_STYLE: Record<SprintState, string> = {
  ACTIVE: 'border-semantic-on-track/40 text-semantic-on-track',
  PLANNED: 'border-neutral-border text-neutral-text-secondary',
  COMPLETED: 'border-neutral-border text-neutral-text-disabled',
  CANCELLED: 'border-neutral-border text-neutral-text-disabled',
};

const STATE_LABEL: Record<SprintState, string> = {
  ACTIVE: 'Active',
  PLANNED: 'Planned',
  COMPLETED: 'Closed',
  CANCELLED: 'Cancelled',
};

/**
 * Sprint workspace header — H1, status pill, and the three action buttons.
 *
 * Action button gating (issue #227 acceptance criteria):
 *  - Close sprint: enabled only when current sprint state is ACTIVE
 *  - Plan next sprint: disabled when a PLANNED sprint already exists (one
 *    active sprint per project ⇒ at most one queued planned at a time)
 *  - Filter: always available; opens the sprint filter popover
 */
export function SprintHeader({
  sprint,
  sprintNumber,
  hasPlannedSprint,
  onPlanNext,
  onGenerateCadence,
  onCloseSprint,
  onFilter,
  filterButtonRef,
  canManageLifecycle,
  menuSprint = null,
  projectId = '',
  canEditSprintSettings = false,
  badge,
}: Props) {
  const itl = useIterationLabel();
  const isActive = sprint?.state === 'ACTIVE';
  // A sprint named "Sprint 5" would otherwise read "Sprint 5 — Sprint 5".
  const prefix = `${itl.singular} ${sprintNumber}`;
  const title = sprint
    ? sprint.name.trim().toLowerCase() === prefix.toLowerCase()
      ? prefix
      : `${prefix} — ${sprint.name}`
    : `No ${itl.lower} yet`;

  return (
    <header className="flex items-start justify-between gap-4 px-6 pt-5 pb-4 shrink-0">
      <div className="min-w-0 flex flex-col gap-1">
        <h1 className="text-2xl font-semibold text-neutral-text-primary leading-tight truncate">
          {title}
          {sprint && (
            <span
              role="img"
              className={`ml-3 inline-flex items-center align-middle bg-transparent border ${STATE_PILL_STYLE[sprint.state]} rounded px-2 py-0.5 text-xs font-medium`}
              aria-label={`${itl.singular} state: ${STATE_LABEL[sprint.state]}`}
            >
              {STATE_LABEL[sprint.state]}
            </span>
          )}
        </h1>
      </div>

      <div className="flex items-center gap-2 shrink-0 pt-1">
        {badge}
        <button
          ref={filterButtonRef}
          type="button"
          onClick={onFilter}
          aria-haspopup="dialog"
          className="min-h-[44px] inline-flex items-center px-3 rounded text-xs font-medium border border-neutral-border
            text-neutral-text-secondary hover:text-neutral-text-primary
            focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1"
        >
          Filter
        </button>
        {canManageLifecycle && (
          <button
            type="button"
            onClick={onPlanNext}
            disabled={hasPlannedSprint}
            aria-label={
              hasPlannedSprint
                ? `Plan next ${itl.lower} (a planned ${itl.lower} already exists)`
                : `Plan next ${itl.lower}`
            }
            className="min-h-[44px] inline-flex items-center px-3 rounded text-xs font-medium border border-neutral-border
              text-neutral-text-secondary hover:text-neutral-text-primary
              disabled:bg-neutral-surface-sunken disabled:text-neutral-text-secondary disabled:border-neutral-border/55 disabled:cursor-not-allowed disabled:hover:text-neutral-text-secondary
              focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1"
          >
            Plan next {itl.lower}
          </button>
        )}
        {canManageLifecycle && (
          <button
            type="button"
            onClick={onGenerateCadence}
            aria-label={`Generate a run of ${itl.lowerPlural}`}
            className="min-h-[44px] inline-flex items-center px-3 rounded text-xs font-medium border border-neutral-border
              text-neutral-text-secondary hover:text-neutral-text-primary
              focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1"
          >
            Generate {itl.lowerPlural}
          </button>
        )}
        {canManageLifecycle && (
          <button
            type="button"
            onClick={onCloseSprint}
            disabled={!isActive}
            aria-label={
              isActive ? `Close active ${itl.lower}` : `Close ${itl.lower} (no active ${itl.lower})`
            }
            // Disabled state drops to neutral disabled styling so it reads as
            // "unavailable" rather than "faded red". A 50%-opacity red button
            // still parses as a clickable destructive action — too subtle.
            className="min-h-[44px] inline-flex items-center px-3 rounded text-xs font-medium border bg-transparent
              border-semantic-critical/40 text-semantic-critical hover:bg-semantic-critical-bg
              disabled:cursor-not-allowed disabled:bg-neutral-surface-sunken disabled:hover:bg-neutral-surface-sunken
              disabled:border-neutral-border disabled:text-neutral-text-disabled
              focus:outline-none focus:ring-2 focus:ring-semantic-critical focus:ring-offset-1"
          >
            Close {itl.lower}
          </button>
        )}
        {menuSprint && (
          <>
            {menuSprint.exclude_from_velocity && (
              <span className="inline-flex min-h-[44px] items-center rounded border border-neutral-border px-2 text-xs font-medium text-neutral-text-secondary">
                Excluded from velocity
              </span>
            )}
            <SprintOverflowMenu
              sprint={menuSprint}
              projectId={projectId}
              canEdit={canEditSprintSettings}
            />
          </>
        )}
      </div>
    </header>
  );
}
