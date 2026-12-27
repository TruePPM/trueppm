/**
 * Decisions view (ADR-0167, issue 748) — the project + sprint decision log.
 *
 * Renders the decision-flagged task notes for a project, grouped by sprint. A scope
 * segmented control toggles between "All decisions" (every decision, closed sprints
 * included — Alex's Sprint-Review recall) and "Current sprint" (scoped to the active
 * sprint). The visibility gate is server-enforced; a denied oversight reader sees an
 * explanatory locked state rather than an error. The consent control (Admin+ only)
 * lets the team opt oversight readers in.
 */

import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router';
import { useDecisions } from '@/hooks/useDecisions';
import { useIterationLabel } from '@/hooks/useIterationLabel';
import { useRovingTabIndex } from '@/hooks/useRovingTabIndex';
import { useActiveSprint } from '@/hooks/useSprints';
import { formatRelative } from '@/lib/formatRelative';
import { ScaleIcon } from '@/components/Icons';
import type { DecisionNote } from '@/types';
import { groupDecisionsBySprint } from './groupDecisions';
import { OversightConsentControl } from './OversightConsentControl';

type Scope = 'all' | 'sprint';

function SprintStateBadge({ state }: { state: string }) {
  // Active sprint is the live one; closed/other states read as muted history.
  const active = state === 'ACTIVE';
  return (
    <span
      className={`rounded px-1.5 py-0.5 text-xs font-medium uppercase tracking-wide ${
        active
          ? 'bg-brand-primary/10 text-brand-primary'
          : 'bg-neutral-surface text-neutral-text-secondary'
      }`}
    >
      {state.toLowerCase()}
    </span>
  );
}

function DecisionRow({ decision, projectId }: { decision: DecisionNote; projectId: string }) {
  const navigate = useNavigate();
  const author = decision.author?.display_name ?? 'Unknown';
  const ts = formatRelative(new Date(decision.created_at));
  return (
    <li className="flex flex-col gap-1 rounded border border-neutral-border bg-neutral-surface-raised p-3">
      <div className="text-sm whitespace-pre-wrap break-words text-neutral-text-primary">
        <ScaleIcon
          aria-hidden="true"
          className="mr-1 inline-block h-3.5 w-3.5 align-[-0.125em] text-brand-primary"
        />
        {decision.body}
      </div>
      <div className="flex items-baseline gap-2 flex-wrap text-xs text-neutral-text-secondary">
        <span className="font-medium text-neutral-text-primary">{author}</span>
        <span className="tppm-mono">{ts}</span>
        <span aria-hidden="true">·</span>
        <button
          type="button"
          // Reports doesn't mount a schedule drawer, so the old
          // `scheduleStore.setSelectedTaskId` did nothing here and latched a
          // surprise drawer on the next Schedule visit (issue 2157). Navigate to
          // the task detail page — the cross-route open used by Calendar, sprint
          // outcomes, and the drawer's own expand action.
          onClick={() => void navigate(`/projects/${projectId}/tasks/${decision.task.id}`)}
          className="truncate text-left rounded hover:text-brand-primary
            focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1"
        >
          {decision.task.name}
        </button>
      </div>
    </li>
  );
}

/**
 * Everything the panel shows instead of a decision list, worst-first.
 *
 * Locked outranks loading outranks error outranks empty: a viewer without
 * visibility must be told that first, because for them the other three states
 * are indistinguishable from "there are no decisions" and would misinform.
 */
function DecisionsPlaceholder({
  isLocked,
  isLoading,
  error,
}: {
  isLocked: boolean;
  isLoading: boolean;
  error: unknown;
}) {
  if (isLocked) {
    return (
      <p className="rounded border border-neutral-border bg-neutral-surface-raised p-4 text-sm text-neutral-text-secondary">
        Decisions are visible to the team and project managers. A project admin can extend
        visibility to oversight stakeholders.
      </p>
    );
  }
  if (isLoading) {
    return (
      <div
        role="status"
        className="flex flex-col gap-2"
        aria-busy="true"
        aria-label="Loading decisions"
      >
        {[0, 1, 2].map((i) => (
          <div
            key={i}
            className="h-16 rounded border border-neutral-border bg-neutral-surface-raised motion-safe:animate-pulse"
          />
        ))}
      </div>
    );
  }
  if (error) {
    return (
      <p className="text-sm text-semantic-critical" role="alert">
        Couldn&apos;t load decisions.
      </p>
    );
  }
  return (
    <p className="px-1 text-sm text-neutral-text-secondary">
      No decisions recorded yet — mark a task note as a Decision to start the log.
    </p>
  );
}

export function DecisionsPanel({ projectId }: { projectId: string }) {
  const itl = useIterationLabel();
  const [scope, setScope] = useState<Scope>('all');
  const {
    sprint: activeSprint,
    isLoading: sprintsLoading,
    error: sprintsError,
  } = useActiveSprint(projectId);
  // The withheld option's tooltip is a claim about the project, so it names the read
  // state when that is why the option is withheld — never "No active sprint" for a
  // read that failed or has not answered (#3517).
  const noSprintReason = sprintsError
    ? `Couldn\u2019t load ${itl.lower}s`
    : sprintsLoading
      ? `Loading ${itl.lower}s\u2026`
      : `No active ${itl.lower}`;

  // "Current sprint" needs an active sprint; without one, force back to "all".
  const sprintId = scope === 'sprint' ? (activeSprint?.id ?? null) : null;
  const effectiveScope: Scope = scope === 'sprint' && !activeSprint ? 'all' : scope;

  const scopeOptions = useMemo(
    () =>
      [
        { key: 'all', label: 'All decisions' },
        { key: 'sprint', label: `Current ${itl.lower}` },
      ] as const,
    [itl.lower],
  );

  // Roving tabindex for the scope radiogroup (rule 167): Arrow/Home/End move DOM
  // focus across the options; activation (click / Enter / Space) applies the
  // scope. Without this, only the selected option is tabbable and "Current
  // sprint" was keyboard-unreachable (WCAG 2.1.1, #2158). The disabled
  // no-active-sprint option is skipped so roving focus never lands on it.
  const selectedScopeIdx = scopeOptions.findIndex((o) => o.key === effectiveScope);
  const { focusIdx, itemRefs, onKeyDown } = useRovingTabIndex(
    scopeOptions.length,
    selectedScopeIdx,
    { disabled: (i) => scopeOptions[i].key === 'sprint' && !activeSprint },
  );

  const { decisions, isLoading, isLocked, error, hasNextPage, fetchNextPage, isFetchingNextPage } =
    useDecisions(projectId, sprintId);

  const groups = useMemo(() => groupDecisionsBySprint(decisions), [decisions]);

  return (
    <div className="flex flex-col gap-4">
      <OversightConsentControl projectId={projectId} />

      {/* Scope segmented control (rule 167 roving tabindex via radiogroup semantics). */}
      <div
        role="radiogroup"
        aria-label="Decisions scope"
        tabIndex={-1}
        onKeyDown={onKeyDown}
        className="inline-flex self-start rounded border border-neutral-border p-0.5"
      >
        {scopeOptions.map((opt, i) => {
          const selected = effectiveScope === opt.key;
          const disabled = opt.key === 'sprint' && !activeSprint;
          return (
            <button
              key={opt.key}
              ref={(el) => {
                itemRefs.current[i] = el;
              }}
              type="button"
              role="radio"
              aria-checked={selected}
              disabled={disabled}
              title={disabled ? noSprintReason : undefined}
              onClick={() => setScope(opt.key)}
              tabIndex={i === focusIdx ? 0 : -1}
              // not a placeholder (rule 122 scope): disabled with no active sprint (boundary)
              className={`rounded px-3 h-7 text-xs font-medium
                focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1
                disabled:opacity-40 disabled:cursor-not-allowed ${
                  selected
                    ? 'bg-brand-primary text-neutral-text-inverse'
                    : 'text-neutral-text-secondary hover:bg-neutral-surface'
                }`}
            >
              {opt.label}
            </button>
          );
        })}
      </div>

      {isLocked || isLoading || error || decisions.length === 0 ? (
        <DecisionsPlaceholder isLocked={isLocked} isLoading={isLoading} error={error} />
      ) : (
        <div className="flex flex-col gap-5">
          {groups.map((g) => (
            <section key={g.sprintId ?? '__backlog__'} aria-label={`Decisions — ${g.label}`}>
              <div className="mb-2 flex items-center gap-2">
                <h3 className="text-sm font-semibold text-neutral-text-primary">{g.label}</h3>
                {g.state && <SprintStateBadge state={g.state} />}
              </div>
              <ol className="flex flex-col gap-2 list-none p-0">
                {g.decisions.map((d) => (
                  <DecisionRow key={d.id} decision={d} projectId={projectId} />
                ))}
              </ol>
            </section>
          ))}
          {hasNextPage && (
            <button
              type="button"
              onClick={() => void fetchNextPage()}
              disabled={isFetchingNextPage}
              // not a placeholder (rule 122 scope): disabled while the request is pending
              className="self-start rounded border border-neutral-border px-3 h-8 text-sm font-medium
                text-neutral-text-secondary hover:bg-neutral-surface
                focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1
                disabled:opacity-50"
            >
              {isFetchingNextPage ? 'Loading…' : 'Load more'}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
