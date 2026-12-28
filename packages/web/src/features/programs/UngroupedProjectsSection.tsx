import { useState } from 'react';
import type { HealthState } from '@/types';
import { useUngroupedProjects, type UngroupedProject } from '@/hooks/useUngroupedProjects';
import { MoveToProgramModal } from './MoveToProgramModal';
import { PinToggle } from '@/components/PinToggle';
import { isMemberProject } from '@/lib/projectMembership';
import { HEALTH_BAND_LABEL } from '@/lib/healthBand';

/**
 * Health dot color + screen-reader label (rule 6: dot is aria-hidden, state is
 * also conveyed as text; rule 7: semantic health tokens). The label maps this
 * kebab-case state onto the one health vocabulary (lib/healthBand, #3502) at
 * the edge; `unknown` is local — it is not a band, it means no health data.
 */
const HEALTH: Record<HealthState, { dot: string; label: string }> = {
  'on-track': { dot: 'bg-semantic-on-track', label: HEALTH_BAND_LABEL.on_track },
  'at-risk': { dot: 'bg-semantic-at-risk', label: HEALTH_BAND_LABEL.at_risk },
  critical: { dot: 'bg-semantic-critical', label: HEALTH_BAND_LABEL.critical },
  unknown: { dot: 'bg-neutral-text-disabled', label: 'Health unknown' },
};

function UngroupedRow({
  project,
  onMove,
}: {
  project: UngroupedProject;
  onMove: (p: UngroupedProject) => void;
}) {
  const health = HEALTH[project.healthState];
  return (
    <li className="group flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3 text-sm">
      <span className="flex min-w-0 flex-1 items-center gap-2">
        <span className={`h-2 w-2 shrink-0 rounded-full ${health.dot}`} aria-hidden="true" />
        <span className="sr-only">{health.label}.</span>
        <span className="truncate font-medium text-neutral-text-primary">{project.name}</span>
        {project.code && (
          <span className="tppm-mono shrink-0 text-xs text-neutral-text-disabled">
            {project.code}
          </span>
        )}
      </span>

      {/* Inline self-describing labels: the visible copy carries the unit so
          sighted users read the same meaning SR users do — no aria-only label. */}
      <span className="shrink-0 text-xs text-neutral-text-secondary">
        {project.percentComplete === null
          ? 'Progress unknown'
          : `${Math.round(project.percentComplete)}% complete`}
      </span>

      <span className="shrink-0 text-xs text-neutral-text-secondary">
        {project.memberCount === null
          ? 'Members unknown'
          : `${project.memberCount} member${project.memberCount === 1 ? '' : 's'}`}
      </span>

      <span className="shrink-0 text-xs text-neutral-text-disabled">Standalone project</span>

      {/* The only list surface that reaches a standalone project, so it is the
          only place one can be pinned from a list. Wrapped with the Move action
          so `ml-auto` still pushes a single cluster right rather than splitting
          the two controls to opposite ends of a wrapped row. */}
      <span className="ml-auto flex shrink-0 items-center gap-2">
        {isMemberProject(project) && (
          <PinToggle
            kind="project"
            id={project.id}
            name={project.name}
            pinned={project.isPinned}
            size="sm"
          />
        )}
        <button
          type="button"
          onClick={() => onMove(project)}
          className="h-9 shrink-0 rounded-control border border-neutral-border px-3 text-xs font-medium text-neutral-text-primary
          hover:bg-neutral-surface-raised
          focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1"
        >
          Move to program
        </button>
      </span>
    </li>
  );
}

/**
 * "Ungrouped projects" section on the Programs directory (ADR-0171, #697).
 *
 * Surfaces the user's standalone projects (those not in any program) with a
 * one-click "Move to program" action. Self-hides when there are none — a clean
 * directory shouldn't carry a "0 need a home" header. Loading and error states
 * are quiet because the program grid above already owns the page's primary
 * loading affordance.
 */
export function UngroupedProjectsSection() {
  const { data: projects, isLoading, error } = useUngroupedProjects();
  const [moving, setMoving] = useState<UngroupedProject | null>(null);

  // Quiet while loading / on error / when empty — never render an empty shell.
  if (isLoading || error || !projects || projects.length === 0) return null;

  return (
    <section aria-labelledby="ungrouped-heading" className="mt-8">
      <div className="mb-3 border-t border-neutral-border pt-4">
        <div className="flex flex-wrap items-center gap-2">
          <h2 id="ungrouped-heading" className="text-sm font-semibold text-neutral-text-primary">
            Ungrouped projects
          </h2>
          <span className="rounded-chip border border-semantic-at-risk/80 bg-semantic-at-risk-bg px-2 py-0.5 text-xs font-medium text-semantic-at-risk">
            {projects.length} need a home
          </span>
        </div>
        <p className="mt-1 text-xs text-neutral-text-secondary">
          These don&rsquo;t belong to a program. Add them to one or leave standalone.
        </p>
      </div>

      <ul
        aria-label="Ungrouped projects"
        className="divide-y divide-neutral-border rounded-card border border-neutral-border bg-neutral-surface"
      >
        {projects.map((p) => (
          <UngroupedRow key={p.id} project={p} onMove={setMoving} />
        ))}
      </ul>

      {moving && (
        <MoveToProgramModal
          projectId={moving.id}
          projectName={moving.name}
          onClose={() => setMoving(null)}
        />
      )}
    </section>
  );
}
