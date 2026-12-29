/**
 * Right-pane detail panel for a selected ProjectResource.
 * Shows full skill list with proficiency, capacity editor, notes, and remove button.
 */
import { useState } from 'react';
import type { ProjectResource } from '@/types';
import { PROFICIENCY_LABEL } from '@/types';
import { PersonLink } from '@/features/people/PersonLink';
import { usePersonLinks } from '@/features/people/usePersonLinks';
import { CapacityInput } from './CapacityInput';
import { TasksAtOnceInput } from './TasksAtOnceInput';
import { CascadeDeleteDialog } from './CascadeDeleteDialog';
import { useUpdateProjectResource, useRemoveProjectResource } from '@/hooks/useProjectResourcePool';
import { toast } from '@/components/Toast/toast';
import { extractValidationMessage, isClientRejection } from '@/lib/apiError';
import { isRetryableConflict } from '@/lib/retryableConflict';
import { KindTile } from '@/features/resources/KindTile';
import { tileKind } from '@/features/resources/resourceKind';

interface RosterDetailPanelProps {
  projectResource: ProjectResource;
  /** Hours/day from the project's default calendar — used as fallback. */
  defaultCalendarHoursPerDay?: number;
  onClose?: () => void;
}

type RemoveState =
  | { phase: 'idle' }
  | { phase: 'confirm-cascade'; assignmentCount: number }
  | { phase: 'removing'; assignmentCount: number };

export function RosterDetailPanel({
  projectResource,
  defaultCalendarHoursPerDay = 8,
  onClose,
}: RosterDetailPanelProps) {
  const { resource } = projectResource;
  const links = usePersonLinks();
  const [removeState, setRemoveState] = useState<RemoveState>({ phase: 'idle' });

  const updateMutation = useUpdateProjectResource(projectResource.projectId);
  const removeMutation = useRemoveProjectResource(projectResource.projectId);

  function handleCapacityChange(value: number) {
    // The capacity editor has no optimistic UI — a failed PATCH otherwise just
    // silently doesn't stick. Surface it so the user knows to retry (#2150).
    updateMutation.mutate(
      { id: projectResource.id, unitsOverride: value },
      {
        onError: (error) => {
          const generic = "Couldn't save the capacity override — try again.";
          // Trying a refused number again cannot work, so a refusal says why instead.
          // A deadlock 409 is safe to repeat and keeps the generic line.
          const refused = isClientRejection(error) && !isRetryableConflict(error);
          toast.error(refused ? extractValidationMessage(error, generic) : generic);
        },
      },
    );
  }

  function handleRemoveClick() {
    // Attempt a soft delete first; API returns 409 if assignments exist.
    removeMutation.mutate(
      { id: projectResource.id, force: false },
      {
        onSuccess: () => {
          onClose?.();
        },
        onError: (err) => {
          const status = (
            err as { response?: { status: number; data: { assignment_count?: number } } }
          ).response?.status;
          // The retryable `conflict` 409 is a deadlock abort, not the cascade
          // prompt: nothing was removed, so it takes the try-again toast below.
          if (status === 409 && !isRetryableConflict(err)) {
            const count =
              (err as { response?: { data: { assignment_count?: number } } }).response?.data
                ?.assignment_count ?? 1;
            setRemoveState({ phase: 'confirm-cascade', assignmentCount: count });
          } else {
            // A 403/500/network failure isn't the cascade case — it produced zero
            // feedback before (#2150). Toast so the removal doesn't fail silently.
            toast.error("Couldn't remove the resource — try again.");
          }
        },
      },
    );
  }

  function handleForceRemove() {
    setRemoveState((prev) => ({
      phase: 'removing',
      assignmentCount: prev.phase === 'idle' ? 0 : prev.assignmentCount,
    }));
    removeMutation.mutate(
      { id: projectResource.id, force: true },
      {
        onSuccess: () => onClose?.(),
        onError: () => {
          // The force (cascade) removal failed — reset out of the removing state
          // and tell the user, or the dialog just silently reverts (#2150).
          setRemoveState({ phase: 'idle' });
          toast.error("Couldn't remove the resource — try again.");
        },
      },
    );
  }

  const skills = resource.skills ?? [];
  // Calendar hours/day: resource's calendar is not loaded in detail here; use default.
  const calendarHoursPerDay = defaultCalendarHoursPerDay;

  return (
    <div className="flex flex-col h-full overflow-y-auto">
      {/* Header */}
      <div className="flex items-start justify-between p-4 border-b border-neutral-border">
        <div>
          <KindTile kind={resource.kind} size={36} />
          <h2 className="text-base font-semibold text-neutral-text-primary">
            <PersonLink to={links.directory(resource.id)} className="inline-block py-2.5 -my-2.5">
              {resource.name}
            </PersonLink>
          </h2>
          {resource.jobRole && (
            <p className="text-sm text-neutral-text-secondary mt-0.5">{resource.jobRole}</p>
          )}
          {resource.email && (
            <p className="text-xs text-neutral-text-disabled mt-0.5">{resource.email}</p>
          )}
        </div>
        {onClose && (
          <button
            type="button"
            onClick={onClose}
            aria-label="Close detail panel"
            className="p-1 rounded text-neutral-text-disabled hover:text-neutral-text-primary
              focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1"
          >
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path
                d="M12 4L4 12M4 4l8 8"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
              />
            </svg>
          </button>
        )}
      </div>

      <div className="flex flex-col gap-5 p-4">
        {/* Capacity */}
        <section aria-labelledby="capacity-heading">
          <h3
            id="capacity-heading"
            className="text-xs font-semibold tracking-widest uppercase text-neutral-text-secondary mb-3"
          >
            Capacity
          </h3>
          {/* Seeded from the stored project capacity, not `effectiveMaxUnits`: that one is
              capped by member availability, which this field does not edit. */}
          {tileKind(resource.kind) ? (
            // Not a person: no percent of a full-time week and no hours a day.
            <TasksAtOnceInput
              key={projectResource.id}
              value={projectResource.unitsOverride ?? resource.maxUnits}
              onChange={handleCapacityChange}
              isOverride={projectResource.unitsOverride !== null}
            />
          ) : (
            <CapacityInput
              value={projectResource.unitsOverride ?? resource.maxUnits}
              onChange={handleCapacityChange}
              calendarHoursPerDay={calendarHoursPerDay}
              isOverride={projectResource.unitsOverride !== null}
            />
          )}
          {projectResource.effectiveMaxUnitsSource === 'member_availability' && (
            <p className="mt-2 text-xs text-neutral-text-secondary">
              Capped at {Math.round(projectResource.effectiveMaxUnits * 100)}% today by this
              person&apos;s workspace availability.
            </p>
          )}
        </section>

        {/* Role title */}
        {projectResource.roleTitle && (
          <section aria-labelledby="role-heading">
            <h3
              id="role-heading"
              className="text-xs font-semibold tracking-widest uppercase text-neutral-text-secondary mb-1"
            >
              Role on project
            </h3>
            <p className="text-sm text-neutral-text-primary">{projectResource.roleTitle}</p>
          </section>
        )}

        {/* Notes */}
        {projectResource.notes && (
          <section aria-labelledby="notes-heading">
            <h3
              id="notes-heading"
              className="text-xs font-semibold tracking-widest uppercase text-neutral-text-secondary mb-1"
            >
              Notes
            </h3>
            <p className="text-sm text-neutral-text-secondary">{projectResource.notes}</p>
          </section>
        )}

        {/* Skills */}
        <section aria-labelledby="skills-heading">
          <h3
            id="skills-heading"
            className="text-xs font-semibold tracking-widest uppercase text-neutral-text-secondary mb-3"
          >
            Skills
          </h3>
          {skills.length === 0 ? (
            <p className="text-sm text-neutral-text-disabled">No skills recorded</p>
          ) : (
            <ul className="flex flex-col gap-2" aria-label="Skills">
              {skills.map((s) => (
                <li key={s.id} className="flex items-center justify-between">
                  <span className="text-sm text-neutral-text-primary">{s.skill.name}</span>
                  <span className="text-xs text-neutral-text-secondary">
                    {PROFICIENCY_LABEL[s.proficiency]}
                  </span>
                </li>
              ))}
            </ul>
          )}
          {/* Enterprise extension slot */}
          <div data-slot="resource-detail-skills-extension" />
        </section>

        {/* Remove from project */}
        <section className="pt-2 border-t border-neutral-border mt-auto">
          <button
            type="button"
            onClick={handleRemoveClick}
            disabled={removeMutation.isPending}
            // not a placeholder (rule 122 scope): disabled while the request is pending
            className="w-full h-10 rounded border border-semantic-critical/40 text-sm font-medium
              text-semantic-critical bg-semantic-critical-bg hover:bg-semantic-critical/10
              focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-semantic-critical focus-visible:ring-offset-1
              disabled:opacity-50 transition-colors"
          >
            {removeMutation.isPending ? 'Removing…' : 'Remove from project'}
          </button>
          {/* Enterprise extension slot */}
          <div data-slot="resource-pool-row-actions" />
        </section>
      </div>

      {/* Cascade delete confirmation */}
      {(removeState.phase === 'confirm-cascade' || removeState.phase === 'removing') && (
        <CascadeDeleteDialog
          resourceName={resource.name}
          assignmentCount={removeState.assignmentCount}
          onConfirm={handleForceRemove}
          onCancel={() => setRemoveState({ phase: 'idle' })}
          isLoading={removeState.phase === 'removing'}
        />
      )}
    </div>
  );
}
