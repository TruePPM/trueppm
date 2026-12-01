import { useMemo, useState } from 'react';
import { useSearchParams } from 'react-router';
import { BurnChart } from './BurnChart';
import { DecisionsPanel } from '@/features/decisions/DecisionsPanel';
import { BaselineDriftSummary } from '@/features/project/BaselineDriftSummary';
import { isTabVisibleForMethodology } from '@/features/shell/methodologyTabs';
import { useProject } from '@/hooks/useProject';
import { useProjectId } from '@/hooks/useProjectId';
import { useSprints } from '@/hooks/useSprints';
import { useIterationLabel } from '@/hooks/useIterationLabel';
import { useRovingTabIndex } from '@/hooks/useRovingTabIndex';
import type { ApiSprint } from '@/types';

type ReportsTab = 'metrics' | 'decisions';

const TABS: readonly { key: ReportsTab; label: string }[] = [
  { key: 'metrics', label: 'Metrics' },
  { key: 'decisions', label: 'Decisions' },
];

/**
 * Order sprints for the selector: the active sprint first (it is what a reader
 * most often wants), then the rest newest-first by start date.
 */
function orderSprints(sprints: ApiSprint[]): ApiSprint[] {
  return [...sprints].sort((a, b) => {
    if (a.state === 'ACTIVE' && b.state !== 'ACTIVE') return -1;
    if (b.state === 'ACTIVE' && a.state !== 'ACTIVE') return 1;
    return b.start_date.localeCompare(a.start_date);
  });
}

export function ReportsView() {
  const projectId = useProjectId();
  // The tab lives in `?tab=` so the Decisions log has an address that ⌘K and the
  // note-flag toast can link to (#1783); Metrics is the bare URL.
  const [searchParams, setSearchParams] = useSearchParams();
  const tab: ReportsTab = searchParams.get('tab') === 'decisions' ? 'decisions' : 'metrics';
  const setTab = (next: ReportsTab) => {
    setSearchParams(
      (prev) => {
        const params = new URLSearchParams(prev);
        if (next === 'decisions') params.set('tab', next);
        else params.delete('tab');
        return params;
      },
      { replace: true },
    );
  };
  const { sprints, isLoading: sprintsLoading, error: sprintsError } = useSprints(projectId);
  const itl = useIterationLabel(projectId);
  const { data: project } = useProject(projectId);
  const noSprints = !sprintsLoading && !sprintsError && sprints.length === 0;
  // Same gate as the Overview's drift card (#1765): an AGILE project has no
  // Schedule to set a baseline in. Waits for the project so it never flashes.
  const showDrift =
    !!project && isTabVisibleForMethodology('schedule', project.effective_methodology ?? 'HYBRID');

  // Roving tabindex for the Reports tablist (rule 167): Arrow/Home/End move DOM
  // focus across the tabs; activation (click / Enter / Space) selects. Without
  // this, only the selected tab is tabbable and the Decisions tab is
  // keyboard-unreachable (WCAG 2.1.1, #2158).
  const selectedTabIdx = TABS.findIndex((t) => t.key === tab);
  const { focusIdx, itemRefs, onKeyDown } = useRovingTabIndex(TABS.length, selectedTabIdx);

  const ordered = useMemo(() => orderSprints(sprints), [sprints]);
  // The sprint-scoped burndown is the full analytical home the board demotes to
  // (#1983). Default to the ordered head (active sprint, else newest); a null
  // selection means "not chosen yet" and falls back to that default, so no
  // effect is needed to seed it.
  const [chosenSprintId, setChosenSprintId] = useState<string | null>(null);
  const selectedSprintId = chosenSprintId ?? ordered[0]?.id ?? null;

  return (
    <div className="flex flex-col gap-6 p-4 md:p-6 max-w-5xl mx-auto w-full">
      <div>
        <h1 className="text-lg font-semibold text-neutral-text-primary">Reports</h1>
        <p className="mt-0.5 text-sm text-neutral-text-secondary">
          {tab === 'metrics'
            ? 'Burn charts and progress metrics for this project.'
            : 'The team’s recorded decisions, grouped by sprint.'}
        </p>
      </div>

      <div
        role="tablist"
        aria-label="Reports sections"
        tabIndex={-1}
        onKeyDown={onKeyDown}
        className="flex gap-1 border-b border-neutral-border"
      >
        {TABS.map((t, i) => {
          const selected = tab === t.key;
          return (
            <button
              key={t.key}
              ref={(el) => {
                itemRefs.current[i] = el;
              }}
              type="button"
              role="tab"
              aria-selected={selected}
              tabIndex={i === focusIdx ? 0 : -1}
              onClick={() => setTab(t.key)}
              className={`-mb-px rounded-t px-3 h-9 text-sm font-medium border-b-2
                focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1 ${
                  selected
                    ? 'border-brand-primary text-brand-primary'
                    : 'border-transparent text-neutral-text-secondary hover:text-neutral-text-primary'
                }`}
            >
              {t.label}
            </button>
          );
        })}
      </div>

      {tab === 'metrics' ? (
        <div className="flex flex-col gap-6">
          {/* Sprint-scoped burndown — the full analytical home the Board demotes
              to (#1983). Shown only when the project has sprints; otherwise the
              project-scoped burn chart below stands alone. */}
          {selectedSprintId && (
            <section className="flex flex-col gap-3">
              <label className="flex items-center gap-2 text-sm text-neutral-text-secondary">
                <span>{itl.singular}</span>
                <select
                  value={selectedSprintId}
                  onChange={(e) => setChosenSprintId(e.target.value)}
                  aria-label={`${itl.singular} to chart`}
                  className="h-9 rounded-control border border-neutral-border bg-neutral-surface px-2 text-sm text-neutral-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1"
                >
                  {ordered.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                      {s.state === 'ACTIVE' ? ' (active)' : ''}
                    </option>
                  ))}
                </select>
              </label>
              <BurnChart sprintId={selectedSprintId} defaultVariant="burndown" />
            </section>
          )}
          {/* With no sprints there is no committed scope to burn against: the
              ideal line sits at zero and the actual line can only climb, which
              reads as a defect. Hide the chart until a sprint exists. While the
              list is loading nothing is rendered (no flash of the wrong state); if
              it failed, the chart is shown rather than claim the project has none. */}
          {noSprints ? (
            <>
              <section
                aria-label="Burn chart"
                className="rounded-card border border-neutral-border bg-neutral-surface px-4 py-8 text-center"
              >
                <p className="text-sm font-medium text-neutral-text-primary">
                  No {itl.lowerPlural} yet
                </p>
                <p className="mt-1 text-xs text-neutral-text-secondary">
                  Burn charts need committed scope. Plan a {itl.lower} and its burn chart will
                  appear here.
                </p>
              </section>
              {/* What can be measured without sprints: the Overview's schedule
                drift against the active baseline (#3611). */}
              {projectId && showDrift && <BaselineDriftSummary projectId={projectId} />}
            </>
          ) : (
            !sprintsLoading && <BurnChart projectId={projectId ?? undefined} />
          )}
        </div>
      ) : projectId ? (
        <DecisionsPanel projectId={projectId} />
      ) : null}
    </div>
  );
}
