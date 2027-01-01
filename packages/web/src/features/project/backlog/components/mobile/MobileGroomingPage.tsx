/**
 * Mobile grooming shell (< md) for the PO product backlog (issue 1044).
 *
 * A distinct component, not a responsive squeeze of the dense desktop table
 * (the table's grid exceeds a phone's width — the gap this closes). Each story
 * is a card grouped under its epic; the quick-add and the story drawer rise as
 * full-screen bottom sheets. Shares the grooming query + mutations with the
 * desktop layout through the TanStack Query cache (same projectId key), so the
 * two never diverge and there is no double-fetch.
 */

import { useEffect, useRef, useState } from 'react';
import { BottomSheet } from '@/components/ui/BottomSheet';
import { Button } from '@/components/Button';
import { ListIcon, PlusIcon } from '@/components/Icons';
import { useProjectId } from '@/hooks/useProjectId';
import { useProject } from '@/hooks/useProject';
import { useIterationLabel } from '@/hooks/useIterationLabel';
import { useCanManageBacklog } from '@/hooks/useMyFacets';
import { MethodologyEmptyState } from '@/features/shell/MethodologyEmptyState';
import { MethodologyMismatchBanner } from '@/features/shell/MethodologyMismatchBanner';
import { SprintForecastWidget } from '@/features/project/SprintForecastWidget';
import type { Methodology, Task } from '@/types';
import type { ProductBacklog } from '../../types';
import { filterBacklog } from '../../filter';
import { SavedViewsButton } from '@/features/savedViews/SavedViewsSection';
import { useSavedViews, type SavedViews } from '@/features/savedViews/useSavedViews';
import { useGroomingFilters, type GroomingFilterControls } from '../../hooks/useGroomingFilters';
import {
  useLoadMoreProductBacklog,
  useProductBacklog,
  useQuickAddStory,
  useSetDor,
} from '../../hooks/useProductBacklog';
import { useOpenWhenLoaded } from '../../useOpenWhenLoaded';
import { BacklogTruncatedNotice } from '../BacklogTruncatedNotice';
import { DOR_FILTER_ORDER, DorFilterChip, ToggleChip } from '../GroomingFilterChips';
import { GroomingSearchInput } from '../GroomingSearchInput';
import { StoryDetailDrawer } from '../StoryDetailDrawer';
import { QuickAddTypeSelector } from '../QuickAddTypeSelector';
import { quickAddNoun, type QuickAddType } from '../../quickAddTypes';
import { MobileGroomingCard } from './MobileGroomingCard';

const FOCUS_RING =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1';

function HealthStat({ value, label, tone }: { value: string; label: string; tone?: string }) {
  return (
    <div className="flex shrink-0 flex-col">
      <span
        className={`font-mono text-sm font-bold tabular-nums ${tone ?? 'text-neutral-text-primary'}`}
      >
        {value}
      </span>
      <span className="whitespace-nowrap text-xs text-neutral-text-secondary">{label}</span>
    </div>
  );
}

/**
 * The page body below the header/banner: the WATERFALL-mismatch empty state,
 * the plain "backlog is empty" state, or the populated health/filter/card-list
 * view (itself gated on the filtered-to-nothing empty state) — in that
 * priority order, mirroring `ScheduleMainAreaEmptyState`'s shape.
 */
function MobileGroomingBody({
  allEmpty,
  effectiveMethodology,
  projectId,
  health,
  dorTone,
  itlLower,
  filterCtl,
  savedViews,
  matchCount,
  totalCount,
  truncated,
  filterActive,
  filtered,
  onOpenStory,
  onToggleDor,
}: {
  allEmpty: boolean;
  effectiveMethodology: Methodology;
  projectId: string | undefined;
  health: ProductBacklog['health'];
  dorTone: string;
  itlLower: string;
  filterCtl: GroomingFilterControls;
  savedViews: SavedViews;
  matchCount: number;
  totalCount: number;
  truncated: boolean;
  filterActive: boolean;
  filtered: ReturnType<typeof filterBacklog>;
  onOpenStory: (id: string) => void;
  onToggleDor: (story: Task) => void;
}) {
  if (allEmpty && effectiveMethodology === 'WATERFALL') {
    // WATERFALL hides this view's nav entry (methodologyTabs.ts), but the
    // route stays reachable by direct URL on purpose (issue #2619).
    return (
      <MethodologyEmptyState
        projectId={projectId}
        icon={ListIcon}
        title="Backlog isn't part of this project's workflow"
        description="This project runs on phases and gates, not a product backlog."
        adminHint="If backlog grooming fits better here, switch the methodology in Settings."
        primaryLabel="Go to Schedule"
        primaryTo={projectId ? `/projects/${projectId}/schedule` : '#'}
      />
    );
  }
  if (allEmpty) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center px-6 text-center">
        <h2 className="text-base font-semibold text-neutral-text-primary">
          The product backlog is empty
        </h2>
        <p className="mt-2 max-w-[300px] text-xs text-neutral-text-secondary">
          Add a story to start grooming, or pull items from the program backlog.
        </p>
      </div>
    );
  }
  const capacitySuffix = health.capacityPoints != null ? `/${health.capacityPoints}` : '';
  return (
    <>
      {/* Condensed health summary */}
      <div className="flex gap-5 overflow-x-auto border-b border-neutral-border px-4 py-2">
        <HealthStat value={`${health.dorPct}%`} label="Ready (DoR)" tone={dorTone} />
        <HealthStat
          value={`${health.readyPoints}${capacitySuffix}`}
          label={`Ready ${itlLower} pts`}
        />
        <HealthStat value={`${health.unestimated}`} label="Unestimated" />
      </div>

      {/* The release forecast beneath the health strip, as on desktop (#2411). The
          same widget, so the gated / warming-up / throughput states come with it. */}
      {projectId && (
        <div
          className="border-b border-neutral-border px-4 py-3"
          data-testid="backlog-forecast-strip"
        >
          <SprintForecastWidget projectId={projectId} />
        </div>
      )}

      {/* Filter toolbar */}
      <div className="space-y-2 border-b border-neutral-border px-4 py-2.5">
        {/* Beside the search, not on a row of its own, so the first cards keep their height. */}
        <div className="flex items-center gap-2">
          <div className="min-w-0 flex-1">
            <GroomingSearchInput
              value={filterCtl.filters.query}
              onChange={filterCtl.setQuery}
              resultCount={matchCount}
              totalCount={totalCount}
              fullWidth
            />
          </div>
          <SavedViewsButton views={savedViews} />
        </div>
        <div
          role="group"
          aria-label="Filter by readiness"
          className="-mx-1 flex items-center gap-1.5 overflow-x-auto px-1 py-1"
        >
          {DOR_FILTER_ORDER.map((dor) => (
            <DorFilterChip
              key={dor}
              dor={dor}
              size="md"
              active={filterCtl.filters.dorStates.includes(dor)}
              onClick={() => filterCtl.toggleDor(dor)}
            />
          ))}
          <ToggleChip
            label="Unestimated"
            size="md"
            active={filterCtl.filters.unestimatedOnly}
            onClick={() => filterCtl.setUnestimatedOnly(!filterCtl.filters.unestimatedOnly)}
          />
          {/* The phone has no label picker, but a link or a saved view can set labels. */}
          {filterCtl.filters.labelIds.length > 0 && (
            <ToggleChip
              label={`Labels: ${filterCtl.filters.labelIds.length}`}
              size="md"
              active
              onClick={() => filterCtl.setLabelIds([])}
            />
          )}
        </div>
      </div>

      {/* Card list */}
      <div className="flex-1 space-y-4 overflow-y-auto px-3 py-3">
        {filterActive && matchCount === 0 ? (
          <div className="flex flex-col items-center gap-3 px-6 py-10 text-center">
            <p className="text-sm text-neutral-text-secondary">
              {truncated
                ? `No stories match your filters among the ${totalCount.toLocaleString()} loaded stories.`
                : 'No stories match your filters.'}
            </p>
            <Button variant="secondary" size="sm" onClick={filterCtl.reset}>
              Clear filters
            </Button>
          </div>
        ) : (
          <>
            {filtered.epics.map((group) => (
              <section key={group.epic.id} aria-label={group.epic.name}>
                <div className="flex items-center justify-between px-1 py-1">
                  <h2 className="truncate text-xs font-bold uppercase tracking-wide text-neutral-text-secondary">
                    {group.epic.name}
                  </h2>
                  <span className="shrink-0 font-mono text-xs text-neutral-text-secondary">
                    {group.stories.length} · {group.rollup.pointsTotal} pts
                  </span>
                </div>
                <div className="space-y-2">
                  {group.stories.map((s) => (
                    <MobileGroomingCard
                      key={s.id}
                      story={s}
                      onOpen={() => onOpenStory(s.id)}
                      onToggleDor={() => onToggleDor(s)}
                    />
                  ))}
                </div>
              </section>
            ))}

            {filtered.ungrouped.length > 0 && (
              <section aria-label="No epic">
                <div className="flex items-center px-1 py-1">
                  <h2 className="text-xs font-bold uppercase tracking-wide text-neutral-text-secondary">
                    No epic
                  </h2>
                </div>
                <div className="space-y-2">
                  {filtered.ungrouped.map((s) => (
                    <MobileGroomingCard
                      key={s.id}
                      story={s}
                      onOpen={() => onOpenStory(s.id)}
                      onToggleDor={() => onToggleDor(s)}
                    />
                  ))}
                </div>
              </section>
            )}
          </>
        )}
      </div>
    </>
  );
}

export function MobileGroomingPage() {
  const projectId = useProjectId();
  const itl = useIterationLabel(projectId);
  // Server-resolved preset (web-rule 196) — WATERFALL hides this view's nav
  // entry (methodologyTabs.ts), but the route stays reachable by direct URL
  // on purpose (issue #2619). Drives the explanatory empty state below.
  const { data: projectDetail } = useProject(projectId);
  const effectiveMethodology = projectDetail?.effective_methodology ?? 'HYBRID';
  const { data, isLoading, isError } = useProductBacklog(projectId);
  const loadMore = useLoadMoreProductBacklog(projectId);
  const setDor = useSetDor(projectId);
  const quickAdd = useQuickAddStory(projectId);
  const canManageBacklog = useCanManageBacklog(projectId);
  const filterCtl = useGroomingFilters();
  const savedViews = useSavedViews({ projectId: projectId ?? null, home: 'backlog' });

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [quickAddOpen, setQuickAddOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const [quickAddType, setQuickAddType] = useState<QuickAddType>('story');
  // The item whose drawer a quick-add opened (#2917) — it takes focus on story points.
  const [createdId, setCreatedId] = useState<string | null>(null);

  const requestOpen = useOpenWhenLoaded(data, (id) => {
    // Another add already underway, or a drawer open: leave focus where it is.
    const rows = data ? [...data.epics.flatMap((g) => g.stories), ...data.ungrouped] : [];
    if (quickAddOpen || rows.some((s) => s.id === selectedId)) return;
    setCreatedId(id);
    setSelectedId(id);
  });

  // Focus the quick-add title when the sheet opens (jsx-a11y forbids autoFocus; a
  // ref + effect is the sanctioned equivalent, mirroring StoryDetailDrawer).
  const quickAddRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!quickAddOpen) return undefined;
    const t = setTimeout(() => quickAddRef.current?.focus(), 50);
    return () => clearTimeout(t);
  }, [quickAddOpen]);

  if (isLoading) {
    return (
      <div className="flex h-full flex-col bg-app-canvas">
        <h1 className="sr-only">Product backlog</h1>
        <div className="border-b border-neutral-border bg-neutral-surface-raised px-4 py-3">
          <div
            aria-hidden
            className="h-3 w-28 motion-safe:animate-pulse rounded-chip bg-neutral-surface-sunken"
          />
          <div
            aria-hidden
            className="mt-2 h-5 w-24 motion-safe:animate-pulse rounded-chip bg-neutral-surface-sunken"
          />
        </div>
        <div className="flex flex-1 items-center justify-center">
          <span className="text-sm text-neutral-text-secondary">Loading backlog…</span>
        </div>
      </div>
    );
  }

  if (isError || !data) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 bg-app-canvas p-6 text-center">
        <h1 className="text-base font-bold text-neutral-text-primary">Product backlog</h1>
        <p role="alert" className="text-sm text-semantic-critical">
          Could not load the product backlog.
        </p>
      </div>
    );
  }

  const backlog = data;
  const { health } = backlog;
  const allStories: Task[] = [...backlog.epics.flatMap((g) => g.stories), ...backlog.ungrouped];
  const allEmpty = allStories.length === 0;
  const selectedStory =
    selectedId == null ? null : (allStories.find((s) => s.id === selectedId) ?? null);

  const filtered = filterBacklog(backlog, filterCtl.filters);
  const filterActive = filterCtl.active;
  const totalCount = allStories.length;
  // Whole-backlog fact: the loaded rows undercount a truncated backlog.
  const mismatchCount = backlog.truncated ? health.storyCount : totalCount;
  const matchCount = filterActive ? filtered.matchCount : totalCount;

  function toggleDor(story: Task) {
    setDor.mutate({ taskId: story.id, dor: story.dor === 'ready' ? 'refine' : 'ready' });
  }

  function submitQuickAdd() {
    const name = draft.trim();
    if (!name) return;
    quickAdd.mutate(
      { name, type: quickAddType },
      {
        onSuccess: (id) => {
          setDraft('');
          setQuickAddOpen(false);
          // Straight on to points and criteria, so intake is one visit (#2917).
          requestOpen(id);
        },
      },
    );
  }

  const dorTone = health.dorPct >= 80 ? 'text-semantic-on-track' : 'text-semantic-at-risk';

  return (
    <div className="flex h-full flex-col bg-app-canvas">
      {/* Header */}
      <header className="flex items-center justify-between gap-2 border-b border-neutral-border bg-neutral-surface-raised px-4 py-3">
        <div className="min-w-0">
          <div className="text-xs font-medium uppercase tracking-[0.06em] text-neutral-text-secondary">
            Grooming
          </div>
          <h1 className="text-base font-bold text-neutral-text-primary">Product backlog</h1>
        </div>
        {canManageBacklog && (
          <button
            type="button"
            onClick={() => setQuickAddOpen(true)}
            aria-label="Add story"
            className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-brand-primary text-neutral-text-inverse ${FOCUS_RING}`}
          >
            <PlusIcon aria-hidden className="h-4 w-4" />
          </button>
        )}
      </header>

      {backlog.truncated && (
        <BacklogTruncatedNotice
          className="px-4"
          shown={totalCount}
          total={health.storyCount}
          limit={backlog.limit}
          onLoadMore={() => loadMore.mutate()}
          loading={loadMore.isPending}
        />
      )}

      {/* The phone half of the populated-backlog signal (#2619). Mobile already
          ships the EMPTY half below, so omitting this would recreate on mobile
          the emptiness-gated blind spot this change closes. `totalCount` is the
          unfiltered story count (rule 388), and this page's own `isLoading` /
          `isError` early returns sit above it, so it is never a loading `0`
          (rule 392). */}
      {!allEmpty && effectiveMethodology === 'WATERFALL' && (
        <MethodologyMismatchBanner
          projectId={projectId}
          className="mx-4 mt-2"
          message={`This project is configured as Waterfall, but ${mismatchCount} ${
            mismatchCount === 1 ? 'story' : 'stories'
          } already ${
            mismatchCount === 1 ? 'is' : 'are'
          } groomed here — they stay reachable even though they sit outside its workflow.`}
        />
      )}

      <MobileGroomingBody
        allEmpty={allEmpty}
        effectiveMethodology={effectiveMethodology}
        projectId={projectId}
        health={health}
        dorTone={dorTone}
        itlLower={itl.lower}
        filterCtl={filterCtl}
        savedViews={savedViews}
        matchCount={matchCount}
        totalCount={totalCount}
        truncated={backlog.truncated}
        filterActive={filterActive}
        filtered={filtered}
        onOpenStory={(id) => {
          setCreatedId(null);
          setSelectedId(id);
        }}
        onToggleDor={toggleDor}
      />

      {/* Quick-add sheet */}
      <BottomSheet
        isOpen={quickAddOpen}
        onClose={() => setQuickAddOpen(false)}
        ariaLabel={`Add a ${quickAddNoun(quickAddType)}`}
        size="full"
      >
        <div className="flex h-full flex-col gap-4 px-4 pb-[env(safe-area-inset-bottom)] pt-2">
          <h2 className="text-sm font-semibold text-neutral-text-primary">
            Add a {quickAddNoun(quickAddType)}
          </h2>
          <QuickAddTypeSelector value={quickAddType} onChange={setQuickAddType} size="md" />
          <input
            ref={quickAddRef}
            type="text"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                submitQuickAdd();
              }
            }}
            placeholder="Title…"
            aria-label="Story title"
            className={`h-11 rounded-control border border-neutral-border bg-neutral-surface px-3 text-sm text-neutral-text-primary placeholder:text-neutral-text-secondary ${FOCUS_RING}`}
          />
          {quickAdd.isError && (
            <p role="alert" className="text-xs text-semantic-critical">
              Couldn&apos;t add the {quickAddNoun(quickAddType)} — try again.
            </p>
          )}
          <Button
            variant="primary"
            size="md"
            onClick={submitQuickAdd}
            disabled={!draft.trim() || quickAdd.isPending}
          >
            {quickAdd.isPending ? 'Adding…' : `Add ${quickAddNoun(quickAddType)}`}
          </Button>
        </div>
      </BottomSheet>

      {/* Story drawer — the shared drawer renders as a full-height sheet at this breakpoint. */}
      {selectedStory && (
        <StoryDetailDrawer
          key={selectedStory.id}
          projectId={projectId as string}
          story={selectedStory}
          backlog={backlog}
          canManageBacklog={canManageBacklog}
          onClose={() => {
            setCreatedId(null);
            setSelectedId(null);
          }}
          focusPoints={selectedStory.id === createdId}
        />
      )}
    </div>
  );
}
