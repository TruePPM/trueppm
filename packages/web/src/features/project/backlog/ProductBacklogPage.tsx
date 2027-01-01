/**
 * Product backlog / grooming view (ADR-0105 + ADR-0110, 494/921/922).
 *
 * The PO's priority-ordered backlog: stories grouped under epics, each carrying a
 * Definition-of-Ready chip, an acceptance-criteria meter, the active model's score, and
 * points; a grooming-health strip; and a "next-sprint ready line" drawn where the cumulative
 * ready points reach the active sprint's capacity.
 *
 * Interactions:
 * - Drag a row by its handle to reorder priority (ADR-0110). Drag is scoped within an epic
 *   group (and within the ungrouped section) — rank-only, never reparenting — and the full
 *   global order is persisted on drop. A concurrent change by another PO returns 409: we snap
 *   back to the server order and show a reload notice.
 * - The score column renders the active prioritization model's computed score (922); it is
 *   hidden when the project has no model. Auto-rank sorts by score; a manual drag then wins.
 * - The bottom input quick-adds a story, bug, spike or tech-debt item (921, #2917). Enter
 *   commits and opens the new item on story points once its row loads (closing returns
 *   focus to the input); Shift+Enter commits and keeps focus; Esc clears. Pasting several
 *   lines creates one item per line. New items land at the bottom of the backlog. The
 *   header "Add story" button focuses this input; "Plan sprint" routes to the Sprints view.
 * - Clicking a DoR chip toggles ready/refine (the server enforces the readiness gate).
 * - Each row carries a sprint-commitment chip (Pulled / Proposed / Pending acceptance,
 *   web-rule 180) derived from the story's sprint membership, plus an assignee avatar.
 * - The "By epic / Ranked" toggle (v2, web-rule 180) switches between the epic-grouped
 *   draggable view and a flat read-only view in score order ("score drives the ranked
 *   view") — manual drag-reorder lives in the By-epic view only.
 *
 * Rendered against the navy/sage design-system tokens.
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type HTMLAttributes,
  type ReactNode,
} from 'react';
import { useNavigate } from 'react-router';
import { useCreateIntentStore } from '@/stores/createIntentStore';
import {
  DndContext,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useDroppable,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
} from '@dnd-kit/core';
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { isAxiosError } from 'axios';
import { Button } from '@/components/Button';
import { toast } from '@/components/Toast';
import { EmptyState } from '@/components/EmptyState';
import { MethodologyEmptyState } from '@/features/shell/MethodologyEmptyState';
import { MethodologyMismatchBanner } from '@/features/shell/MethodologyMismatchBanner';
import { ListIcon } from '@/components/Icons';
import { useProjectId } from '@/hooks/useProjectId';
import { useProject } from '@/hooks/useProject';
import { useScheduleTasks } from '@/hooks/useScheduleTasks';
import { formatChord } from '@/lib/platform';
import { ClassificationPopover } from '@/features/schedule/classification/ClassificationPopover';
import {
  useClassificationPopover,
  type ClassificationAnnouncement,
} from '@/features/schedule/classification/useClassificationPopover';
import { useLabels } from '@/hooks/useLabels';
import { countTasksByLabel } from '@/components/filters/labelFilter';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { useIterationLabel } from '@/hooks/useIterationLabel';
import { useCanManageBacklog } from '@/hooks/useMyFacets';
import { useSprintsByState } from '@/hooks/useSprints';
import { SprintForecastWidget } from '@/features/project/SprintForecastWidget';
import type { Task } from '@/types';
import { loadedStoryCount, type ReorderEntry } from './api';
import { downloadBacklogCsv } from './exportBacklogCsv';
import { BacklogTruncatedNotice } from './components/BacklogTruncatedNotice';
import { countStories, filterBacklog, matchesFilters } from './filter';
import { GroomingFilterBar } from './components/GroomingFilterBar';
import { useGroomingFilters } from './hooks/useGroomingFilters';
import { useStoredUrlSetting } from '@/hooks/useUrlSettings';
import { SavedViewsButton } from '@/features/savedViews/SavedViewsSection';
import { useSavedViews } from '@/features/savedViews/useSavedViews';
import { MobileGroomingPage } from './components/mobile/MobileGroomingPage';
import {
  UNGROUPED_KEY,
  buildGroupKeyIndex,
  epicDroppableId,
  epicIdFromDroppableId,
  moveStoryToGroup,
  resolveBacklogDrop,
} from './backlogDrag';
import { AcMeter, AssigneeAvatar, DorChip } from './components/atoms';
import { EpicDetailDrawer } from './components/EpicDetailDrawer';
import { EpicHeader } from './components/EpicHeader';
import { SprintCommitButton, type PlannedSprintRef } from './SprintCommitButton';
import { SprintPlanningRail } from './SprintPlanningRail';
import { StoryDetailDrawer } from './components/StoryDetailDrawer';
import { QuickAddTypeSelector } from './components/QuickAddTypeSelector';
import { useBacklogPaste } from './useBacklogPaste';
import { claimUndoShortcut } from '@/hooks/useGlobalShortcut';
import { quickAddNoun, type QuickAddType } from './quickAddTypes';
import { PasteReceiptStrip } from '@/features/schedule/buildMode/pasteMany/PasteReceiptStrip';
import { TypeBadge } from './components/TypeBadge';
import { NotInSprintStrip } from './NotInSprintStrip';
import { BacklogSeedingState } from './BacklogSeedingState';
import { SeedBanner } from '@/features/schedule/SeedBanner';
import { SeedFailureBanner } from '@/features/schedule/SeedFailureBanner';
import { useCurrentUserRole } from '@/hooks/useCurrentUserRole';
import {
  resolveBacklogSeeding,
  useBacklogSeed,
  type BacklogSeedState,
} from './hooks/useBacklogSeed';
import {
  useAutoRank,
  useCreateEpic,
  useEnsureFullProductBacklog,
  useLoadMoreProductBacklog,
  useProductBacklog,
  useQuickAddStory,
  useReorderBacklog,
  useReparentStory,
  useSetDor,
} from './hooks/useProductBacklog';
import { useOpenWhenLoaded } from './useOpenWhenLoaded';
import type { EpicGroup, GroomingHealth, ProductBacklog } from './types';
import { Tooltip } from '@/components/Tooltip';

type BacklogView = 'epic' | 'ranked';

const VIEW_STORAGE_KEY = 'trueppm.backlog.view';
const parseBacklogView = (raw: string | null): BacklogView | undefined =>
  raw === 'epic' || raw === 'ranked' ? raw : undefined;

/**
 * Row grid. The leading cell is the drag handle (epic view) or the rank number (ranked
 * view); the score column is present only when the project has a prioritization model;
 * the two trailing cells are the sprint-commitment chip and the assignee avatar.
 */
function gridCols(hasScore: boolean): string {
  return hasScore
    ? 'grid grid-cols-[44px_56px_1fr_120px_108px_56px_44px_88px_40px] items-center gap-2.5'
    : 'grid grid-cols-[44px_56px_1fr_120px_108px_44px_88px_40px] items-center gap-2.5';
}

function GroomStat({
  label,
  value,
  sub,
  tone,
  subDescription,
}: {
  label: string;
  value: string;
  sub: string;
  /** What the sub-line's count counts, shown on hover and focus. */
  subDescription?: string;
  tone?: 'onTrack' | 'atRisk';
}) {
  const valueColor =
    tone === 'onTrack'
      ? 'text-semantic-on-track'
      : tone === 'atRisk'
        ? 'text-semantic-at-risk'
        : 'text-neutral-text-primary';
  return (
    <div className="flex flex-col gap-0.5">
      <span className="text-xs font-semibold uppercase tracking-wide text-neutral-text-secondary">
        {label}
      </span>
      <span className={`font-mono text-lg font-bold tabular-nums ${valueColor}`}>{value}</span>
      {subDescription ? (
        <Tooltip content={subDescription}>
          <span className="text-xs text-neutral-text-secondary">{sub}</span>
        </Tooltip>
      ) : (
        <span className="text-xs text-neutral-text-secondary">{sub}</span>
      )}
    </div>
  );
}

function HealthStrip({
  health,
  iterationLower,
}: {
  health: GroomingHealth;
  iterationLower: string;
}) {
  const dorTone = health.dorPct >= 80 ? 'onTrack' : 'atRisk';
  return (
    <div className="flex flex-wrap items-center gap-x-10 gap-y-3 border-b border-neutral-border bg-neutral-surface-raised px-6 py-3.5">
      <GroomStat
        label="Definition of Ready"
        value={`${health.dorPct}%`}
        sub={`${health.readyCount} of ${health.storyCount} stories ready`}
        subDescription="The product backlog: stories in Backlog status with no sprint. Epics and phases are not counted."
        tone={dorTone}
      />
      <GroomStat
        label={`Ready for next ${iterationLower}`}
        value={`${health.readyPoints}`}
        sub={
          health.capacityPoints != null
            ? `${health.readyPoints} of ${health.capacityPoints} pts capacity`
            : `no active ${iterationLower} capacity`
        }
      />
      <GroomStat
        label="Unestimated"
        value={`${health.unestimated}`}
        sub={health.unestimated === 0 ? 'all stories pointed' : 'need an estimate'}
        tone={health.unestimated === 0 ? 'onTrack' : undefined}
      />
      <GroomStat
        label="Acceptance criteria"
        value={`${health.acMet}/${health.acTotal}`}
        sub="met across backlog"
      />
    </div>
  );
}

/** The row's first grid cell: a drag handle, a rank number, or an inert grip. */
function StoryRowLead({
  draggable,
  ranked,
  rank,
  storyName,
  reorderBusy,
  handleProps,
}: {
  draggable: boolean;
  ranked: boolean;
  rank: number | undefined;
  storyName: string;
  reorderBusy: boolean;
  /** dnd-kit's attributes and listeners; only the draggable handle receives them. */
  handleProps: HTMLAttributes<HTMLButtonElement>;
}) {
  if (draggable) {
    return (
      <button
        type="button"
        aria-label={`Reorder ${storyName}`}
        aria-busy={reorderBusy || undefined}
        className={`flex min-h-[44px] min-w-[44px] ${reorderBusy ? 'cursor-wait opacity-60' : 'cursor-grab'} touch-none items-center justify-center rounded-control text-neutral-text-secondary hover:text-neutral-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary active:cursor-grabbing`}
        onClick={(e) => e.stopPropagation()}
        {...handleProps}
      >
        ⠿
      </button>
    );
  }
  if (ranked) {
    return (
      <span
        className="flex min-h-[44px] items-center justify-center font-mono text-xs tabular-nums text-neutral-text-secondary"
        aria-hidden
      >
        {rank}
      </span>
    );
  }
  return (
    // Filtered epic view: static, inert grip so the columns stay aligned and the
    // row height doesn't jump when drag is suspended.
    <span
      className="flex min-h-[44px] items-center justify-center text-neutral-text-disabled"
      aria-hidden
    >
      ⠿
    </span>
  );
}

function StoryRow({
  story,
  hasScore,
  view,
  sortable = true,
  rank,
  epicName,
  selected,
  onToggleDor,
  onOpen,
  onClassify,
  projectId,
  plannedSprint,
  canManage,
  reorderBusy = false,
}: {
  story: Task;
  hasScore: boolean;
  /** 'epic' = draggable group view; 'ranked' = flat read-only score-ordered view. */
  view: BacklogView;
  /** Epic-view drag toggle. `false` while a filter is active — dragging a filtered
   *  subset would persist a partial order and corrupt server-side ranks (ADR-0110). */
  sortable?: boolean;
  /** 1-based position shown in the leading cell in ranked view (replaces the drag handle). */
  rank?: number;
  /** Parent-epic name, shown as a breadcrumb under the title in ranked view only (the ID
   *  column already carries the story's short id; the epic-view group header already names
   *  the epic, so a per-row repeat there is noise — the rule-959 redundant-tag lesson). */
  epicName?: string | null;
  selected: boolean;
  onToggleDor: (story: Task) => void;
  onOpen: (story: Task) => void;
  /** Open the classification popover on this row (#3035). Omitted for a reader,
   *  so the affordance is absent rather than disabled (web rule 302). */
  onClassify?: (story: Task) => void;
  projectId: string;
  /** The sprint in PLANNED state (issue 1291) — turns the Sprint cell into a commit toggle. */
  plannedSprint: PlannedSprintRef | null;
  canManage: boolean;
  /** A drop is loading the rest of a truncated backlog before it saves (#2344). */
  reorderBusy?: boolean;
}) {
  const draggable = view === 'epic' && sortable;
  // useSortable is called unconditionally (rules of hooks); its node ref + listeners are
  // only wired in the draggable epic view, where the row sits inside a SortableContext.
  // (The ranked view and the filtered read-only epic view already call it outside any
  // DndContext — dnd-kit falls back to a no-op context, so this is safe.)
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: story.id,
  });
  const style = draggable
    ? { transform: CSS.Transform.toString(transform), transition }
    : undefined;
  const dragging = draggable && isDragging;
  const overSized = (story.storyPoints ?? 0) >= 8;
  return (
    <div
      ref={draggable ? setNodeRef : undefined}
      style={style}
      // The classification popover anchors to this rect (#3035), the same way the
      // Schedule anchors to its own `data-row-id`.
      data-backlog-row-id={story.id}
      role="button"
      tabIndex={0}
      aria-label={`Open ${story.taskType ?? 'story'} ${story.name}${
        view === 'ranked' && rank != null ? `, rank ${rank}` : ''
      }`}
      onClick={() => {
        if (!dragging) onOpen(story);
      }}
      onKeyDown={(e) => {
        // Only the row itself: Enter/Space on a nested button is that button's.
        if (e.target !== e.currentTarget) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onOpen(story);
        }
      }}
      className={`${gridCols(hasScore)} cursor-pointer border-b border-neutral-border bg-neutral-surface px-2 py-2.5 text-[13px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-inset ${
        dragging
          ? 'rounded-control opacity-60 ring-2 ring-brand-primary'
          : selected
            ? 'ring-2 ring-inset ring-navy-700 dark:ring-reversed'
            : ''
      }`}
    >
      <StoryRowLead
        draggable={draggable}
        ranked={view === 'ranked'}
        rank={rank}
        storyName={story.name}
        reorderBusy={reorderBusy}
        handleProps={{ ...attributes, ...listeners }}
      />
      <span className="font-mono text-xs text-neutral-text-secondary">
        {story.qualifiedId ?? story.shortIdDisplay}
      </span>
      <span className="flex min-w-0 flex-col justify-center gap-0.5">
        <span className="flex min-w-0 items-center gap-2">
          <TypeBadge type={story.taskType} />
          <span className="truncate font-medium text-neutral-text-primary">{story.name}</span>
        </span>
        {view === 'ranked' && epicName && (
          <span className="truncate text-xs text-neutral-text-secondary">{epicName}</span>
        )}
      </span>
      <AcMeter met={story.acMet ?? 0} total={story.acTotal ?? 0} />
      <span className="flex items-center gap-1 justify-self-start">
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onToggleDor(story);
          }}
          className="rounded-control focus:outline-none focus:ring-2 focus:ring-brand-primary"
          title="Toggle Definition of Ready (ready / refine)"
        >
          <DorChip dor={story.dor ?? 'idea'} />
        </button>
        {onClassify && (
          <button
            type="button"
            // stopPropagation because the whole row is a button that opens the detail
            // drawer — and the drawer covers this side of the page, so a classification
            // entry point that first opened it would be an entry point to nothing.
            onClick={(e) => {
              e.stopPropagation();
              onClassify(story);
            }}
            className="rounded-control px-0.5 text-xs leading-none text-neutral-text-secondary hover:text-brand-primary focus:outline-none focus:ring-2 focus:ring-brand-primary"
            title={`Declare governance and delivery for this subtree (${formatChord('mod+shift+m')})`}
            aria-label={`Classify ${story.name}`}
          >
            ⚖
          </button>
        )}
      </span>
      {hasScore && (
        <span className="text-center font-mono text-[13px] font-semibold tabular-nums text-neutral-text-primary">
          {story.score != null ? (
            story.score.toFixed(1)
          ) : (
            <span className="text-neutral-text-secondary">—</span>
          )}
        </span>
      )}
      <span
        className={`text-center font-mono text-[13px] font-semibold ${
          overSized ? 'text-semantic-at-risk' : 'text-neutral-text-primary'
        }`}
      >
        {story.storyPoints ?? '—'}
      </span>
      <span className="justify-self-start">
        <SprintCommitButton
          story={story}
          projectId={projectId}
          plannedSprint={plannedSprint}
          canManage={canManage}
        />
      </span>
      <span className="justify-self-center">
        <AssigneeAvatar assignees={story.assignees} />
      </span>
    </div>
  );
}

/**
 * A reparent drop target: one epic group (or the ungrouped bucket) on the unified
 * By-epic drag surface (ADR-0183 D4). The whole region — header + rows — is the
 * droppable, so dropping anywhere on an epic joins it. `armed` (driven by the page's
 * single tracked over-epic id, never the source group) lights the region with the
 * rule-103 board drop affordance: a sage wash + hairline border, no shadow (rule 1).
 * The reserved transparent idle border keeps the box from shifting a pixel when armed.
 */
function DropZone({
  droppableId,
  armed,
  children,
}: {
  droppableId: string;
  armed: boolean;
  children: ReactNode;
}) {
  const { setNodeRef } = useDroppable({ id: droppableId });
  return (
    <div
      ref={setNodeRef}
      data-droppable={droppableId}
      data-armed={armed || undefined}
      className={`mb-3.5 rounded-card border transition-colors ${
        armed
          ? 'border-brand-primary/60 bg-brand-primary/5 ring-1 ring-inset ring-brand-primary/30'
          : 'border-transparent'
      }`}
    >
      {children}
    </div>
  );
}

/** Compact ghost rendered in the DragOverlay so the cursor carries a clear payload as
 *  it crosses epic regions (rule 102 lifted treatment: ring, slight rotate, no shadow). */
function StoryDragGhost({ story }: { story: Task }) {
  return (
    <div className="flex items-center gap-2 rounded-control border border-neutral-border bg-neutral-surface px-2 py-1.5 text-sm ring-2 ring-brand-primary motion-safe:rotate-1">
      <span className="text-neutral-text-secondary" aria-hidden>
        ⠿
      </span>
      <span className="font-mono text-xs text-neutral-text-secondary">
        {story.qualifiedId ?? story.shortIdDisplay}
      </span>
      <span className="font-medium text-neutral-text-primary">{story.name}</span>
    </div>
  );
}

/** "By epic / Ranked" segmented control. Native radios give arrow-key roving for free
 *  (rule 175/167); the visible labels carry the swatch styling and the wrapper rings on
 *  focus (rule 4/157, the radios are sr-only). */
function ViewToggle({ view, onChange }: { view: BacklogView; onChange: (v: BacklogView) => void }) {
  const OPTIONS: { value: BacklogView; label: string; rounded: string }[] = [
    { value: 'epic', label: 'By epic', rounded: 'rounded-l' },
    { value: 'ranked', label: 'Ranked', rounded: 'rounded-r' },
  ];
  return (
    <fieldset
      role="radiogroup"
      aria-label="Backlog view"
      className="inline-flex items-center rounded-control border border-neutral-border"
    >
      {OPTIONS.map(({ value, label, rounded }) => {
        const active = view === value;
        return (
          <label
            key={value}
            className={`cursor-pointer px-3 py-1 text-xs font-medium focus-within:ring-2 focus-within:ring-inset focus-within:ring-brand-primary ${rounded} ${
              active
                ? 'bg-brand-primary/10 text-brand-primary'
                : 'text-neutral-text-secondary hover:text-neutral-text-primary'
            }`}
          >
            <input
              type="radio"
              name="backlog-view"
              className="sr-only"
              checked={active}
              onChange={() => onChange(value)}
            />
            {label}
          </label>
        );
      })}
    </fieldset>
  );
}

/** Legend explaining the sprint-commitment chips + the reorder/score behavior (web-rule 180). */
function LegendStrip() {
  const itl = useIterationLabel();
  return (
    <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 border-b border-neutral-border bg-neutral-surface px-6 py-2 text-xs text-neutral-text-secondary">
      <span className="inline-flex items-center gap-1.5">
        <span className="rounded-chip bg-brand-primary/10 px-1.5 py-0.5 font-semibold text-brand-primary">
          Pulled
        </span>
        = committed to a {itl.lower}
      </span>
      <span className="inline-flex items-center gap-1.5">
        <span className="rounded-chip border border-dashed border-neutral-border px-1.5 py-0.5 font-semibold text-neutral-text-secondary">
          Proposed
        </span>
        = candidate
      </span>
      <span className="flex-1" />
      <span>Drag to reorder priority · score drives the ranked view</span>
    </div>
  );
}

function ReadyLine() {
  const itl = useIterationLabel();
  return (
    <div className="flex items-center gap-2.5 px-2 py-1.5">
      <span className="h-0 flex-1 border-t-2 border-dashed border-brand-primary" />
      <span className="text-xs font-bold uppercase tracking-wide text-brand-primary">
        Next-{itl.lower} ready line
      </span>
      <span className="h-0 flex-1 border-t-2 border-dashed border-brand-primary" />
    </div>
  );
}

/** Flatten the displayed backlog to the global ordered reorder payload (ADR-0110). */
/**
 * Re-order `stories` to match `orderedIds`, dropping any id that no longer
 * resolves (a story moved or deleted between the drag starting and settling).
 *
 * Module-scope so the epic reorder doesn't nest a `find` inside a `map` inside
 * the epics `map` inside the handler — five levels (Sonar S2004). The id index
 * also makes it O(n) rather than the O(n²) scan-per-id it replaces.
 */
function reorderBy(stories: Task[], orderedIds: string[]): Task[] {
  const byId = new Map(stories.map((s) => [s.id, s]));
  const ordered = orderedIds.map((id) => byId.get(id)).filter((s): s is Task => Boolean(s));
  // On a truncated backlog the drag only saw the loaded rows; the group's stories from
  // the pages loaded at drop time (#2344) rank below every loaded one (pages are global
  // rank order), so they keep their place after the reordered head.
  const moved = new Set(orderedIds);
  return [...ordered, ...stories.filter((s) => !moved.has(s.id))];
}

function toEntries(d: ProductBacklog): ReorderEntry[] {
  const flat = [...d.epics.flatMap((g) => g.stories), ...d.ungrouped];
  return flat.map((s) => ({ id: s.id, server_version: s.serverVersion ?? 0 }));
}

/**
 * Grooming view entry point — picks the layout by viewport (issue 1044). The
 * distinct mobile shell (< md) renders a card stack; desktop keeps the dense
 * draggable table. Each layout owns its own thin hook calls against the shared
 * TanStack Query cache (keyed by projectId), so there is no double-fetch and no
 * controller to extract — the shared cache dedupes.
 */
/**
 * Resolve `selectedId` against both collections.
 *
 * The id addresses either a story row or an epic header, and the two id spaces
 * are disjoint — so both are looked up and the caller renders whichever drawer
 * matched. At most one can be non-null.
 */
function resolveSelection(
  selectedId: string | null,
  allStories: Task[],
  epics: EpicGroup[],
): { story: Task | null; epic: Task | null } {
  if (selectedId == null) return { story: null, epic: null };
  return {
    story: allStories.find((s) => s.id === selectedId) ?? null,
    epic: epics.find((g) => g.epic.id === selectedId)?.epic ?? null,
  };
}

/**
 * The page subtitle, whose composition describes the sprint-commitment split:
 * a story with a sprint is "pulled" (committed), a post-activation injection is
 * "pending" (ADR-0102), and the rest are "proposed" candidates. "Pending" is
 * omitted at zero — it names an exceptional state, so showing "0 pending"
 * would imply the flow is in play when it is not.
 */
function backlogSubtitle(allStories: Task[], hasScore: boolean): string {
  const pendingCount = allStories.filter((s) => s.sprintPending).length;
  const pulledCount = allStories.filter((s) => s.sprintId && !s.sprintPending).length;
  const proposedCount = allStories.filter((s) => !s.sprintId).length;

  const parts = ['Epics → stories'];
  if (hasScore) parts.push('scored & ordered');
  parts.push(`${pulledCount} pulled into sprint`, `${proposedCount} proposed`);
  if (pendingCount > 0) parts.push(`${pendingCount} pending`);
  return parts.join(' · ');
}

/** The delete-untouched sweep is a Schedule affordance; see `SeedBanner`. */
const NO_SEEDED_TASKS: readonly Task[] = [];

export function ProductBacklogPage() {
  const breakpoint = useBreakpoint();
  const projectId = useProjectId();
  // The `?templateApplication=` landing (#3422) lives HERE, above the breakpoint
  // split, for the same reason `ScheduleView` mounts `SeedFailureBanner` above
  // `ScheduleMainArea`'s `isMobile` return: a failed apply is a failed apply on a
  // phone too, and the mobile page's "The product backlog is empty" card would
  // otherwise read as "the apply failed" without ever being able to confirm it.
  const seed = useBacklogSeed(projectId);
  const { role: currentRole } = useCurrentUserRole(projectId);
  return (
    <div className="flex h-full flex-col">
      {/* The failure counterpart of the seeding skeleton (#3422, reusing #3348's
          banner). Renders only on a terminal `failed`, and deliberately leaves the
          empty state BELOW untouched (rule 381(b)): a failed apply is a total
          rollback, so the empty backlog is genuinely empty and its own "add a story"
          affordance is the "continue with an empty project" path. */}
      {projectId && seed.applicationId && !seed.failureDismissed && (
        <SeedFailureBanner
          projectId={projectId}
          applicationId={seed.applicationId}
          currentRole={currentRole}
          onRetried={seed.handleRetried}
          onDismiss={seed.dismissFailure}
        />
      )}
      {/* The success counterpart (#5579): says what a partial apply left out, which
          an agile project would otherwise never be told. Renders nothing until the
          application succeeds. */}
      {projectId && seed.applicationId && (
        <SeedBanner
          projectId={projectId}
          applicationId={seed.applicationId}
          tasks={NO_SEEDED_TASKS}
          currentRole={currentRole}
          onDismiss={seed.dismiss}
        />
      )}
      <div className="min-h-0 flex-1">
        {breakpoint === 'sm' ? <MobileGroomingPage /> : <DesktopGroomingView seed={seed} />}
      </div>
    </div>
  );
}

function waterfallMismatchMessage(totalCount: number): string {
  const noun = totalCount === 1 ? 'story' : 'stories';
  const verb = totalCount === 1 ? 'is' : 'are';
  return `This project is configured as Waterfall, but ${totalCount} ${noun} already ${verb} groomed here — they stay reachable even though they sit outside its workflow.`;
}

/** Stories committed to the planned sprint (issue 1291): the rail's live capacity points. */
function plannedCommitment(allStories: Task[], plannedSprint: PlannedSprintRef | null) {
  const plannedStories = plannedSprint
    ? allStories.filter((s) => s.sprintId === plannedSprint.id)
    : [];
  const plannedCommittedPoints = plannedStories.reduce((sum, s) => sum + (s.storyPoints ?? 0), 0);
  return { plannedStories, plannedCommittedPoints };
}

/**
 * Ranked view: a flat read-only list. With a model, sort by score desc ("score drives
 * the ranked view"); without one, keep the persisted manual priority order (allStories
 * is already in priority_rank traversal order). The breadcrumb map lets a ranked row
 * still name its parent epic, which the epic-group header would otherwise carry.
 */
function rankBacklog(backlog: ProductBacklog, allStories: Task[], hasScore: boolean) {
  const epicNameOf = new Map<string, string>();
  backlog.epics.forEach((g) => g.stories.forEach((s) => epicNameOf.set(s.id, g.epic.name)));
  const rankedStories = hasScore
    ? [...allStories].sort((a, b) => (b.score ?? -Infinity) - (a.score ?? -Infinity))
    : allStories;
  return { rankedStories, epicNameOf };
}

/**
 * Grooming filter (issue 1044). When inactive, the display data is the raw backlog and
 * the drag path renders byte-identical to before. When active, the epic groups + ranked
 * list are narrowed (remove semantics, ADR-0199) and the caller suspends drag.
 */
function applyGroomingFilter(
  backlog: ProductBacklog,
  rankedStories: Task[],
  { active, filters }: ReturnType<typeof useGroomingFilters>,
) {
  const totalCount = countStories(backlog);
  const filtered = filterBacklog(backlog, filters);
  return {
    totalCount,
    filtered,
    filteredMatchCount: active ? filtered.matchCount : totalCount,
    filteredRanked: active
      ? rankedStories.filter((s) => matchesFilters(s, filters))
      : rankedStories,
  };
}

function DesktopGroomingView({ seed }: { seed: BacklogSeedState }) {
  const projectId = useProjectId();
  const navigate = useNavigate();
  const itl = useIterationLabel(projectId);
  // Server-resolved preset (web-rule 196) — WATERFALL hides this view's nav entry
  // (methodologyTabs.ts), but the route stays reachable by direct URL on purpose
  // (issue #2619). Drives the explanatory empty state below.
  const { data: projectDetail } = useProject(projectId);
  const effectiveMethodology = projectDetail?.effective_methodology ?? 'HYBRID';
  const { data, isLoading, isError } = useProductBacklog(projectId);
  const [exportingCsv, setExportingCsv] = useState(false);
  const exportCsv = async () => {
    if (!projectId) return;
    setExportingCsv(true);
    try {
      await downloadBacklogCsv(projectId, projectDetail?.code);
    } catch {
      toast.error("Couldn't export the backlog — try again.");
    } finally {
      setExportingCsv(false);
    }
  };
  const loadMore = useLoadMoreProductBacklog(projectId);
  const { data: labelCatalog } = useLabels(projectId);
  const autoRank = useAutoRank(projectId);
  const setDor = useSetDor(projectId);
  const reorder = useReorderBacklog(projectId);
  const ensureFullBacklog = useEnsureFullProductBacklog(projectId);
  const reparent = useReparentStory(projectId);
  const quickAdd = useQuickAddStory(projectId);
  const createEpic = useCreateEpic(projectId);
  const canManageBacklog = useCanManageBacklog(projectId);
  // The sprint currently being planned (issue 1291) — drives the planning rail and
  // the per-row commit toggle. Deduped against the board's ['sprints'] query.
  const plannedSprint = useSprintsByState(projectId).planned[0] ?? null;

  // Grooming filter (issue 1044): search + DoR facet + unestimated toggle. While
  // any filter is active, drag-reorder is suspended (a filtered subset persisted
  // through the ADR-0110 reorder path would corrupt server-side ranks).
  const filterCtl = useGroomingFilters();
  const savedViews = useSavedViews({ projectId: projectId ?? null, home: 'backlog' });

  // "By epic / Ranked" view, persisted across visits (web-rule 180) and carried by a copied
  // link. Default to the epic-grouped draggable view; ranked is the flat, read-only
  // score-ordered preview. The key is `layout` because `view` names a saved view.
  const layout = useStoredUrlSetting<BacklogView>({
    key: 'layout',
    parse: parseBacklogView,
    scope: null,
    load: () => parseBacklogView(window.localStorage.getItem(VIEW_STORAGE_KEY)),
    save: (next) => window.localStorage.setItem(VIEW_STORAGE_KEY, next),
  });
  const view = layout.value ?? 'epic';
  const changeView = (next: BacklogView) => layout.set(next);

  // Context-aware "+ New" (ADR-0131, 1179): a `story` create intent for this project
  // focuses the inline quick-add (the create flow native to the backlog), then clears.
  // The header "Add story" button reuses the same focus path.
  const quickAddRef = useRef<HTMLInputElement>(null);
  const [quickAddType, setQuickAddType] = useState<QuickAddType>('story');
  // The item whose drawer a quick-add opened (#2917): it takes focus on story points,
  // and closing it hands focus back to the quick-add.
  const [createdId, setCreatedId] = useState<string | null>(null);
  const paste = useBacklogPaste(projectId);
  function focusQuickAdd() {
    quickAddRef.current?.focus();
    quickAddRef.current?.scrollIntoView({ block: 'nearest' });
  }
  const createIntent = useCreateIntentStore((s) => s.intent);
  const closeCreateIntent = useCreateIntentStore((s) => s.close);
  useEffect(() => {
    if (createIntent?.kind === 'story' && createIntent.projectId === projectId) {
      // The selector keeps the last-used type; "+ New > story" must not log a bug.
      setQuickAddType('story');
      focusQuickAdd();
      closeCreateIntent();
    }
  }, [createIntent, projectId, closeCreateIntent]);
  const [conflict, setConflict] = useState(false);
  // True while a drop on a truncated backlog loads the remaining pages before it can save.
  const [loadingFullBacklog, setLoadingFullBacklog] = useState(false);
  const [draft, setDraft] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);

  // ⌘Z / Ctrl+Z reverses a paste while its receipt is up. A field holding text keeps
  // the browser's own undo. The claim makes `SeedBanner`, mounted above, yield the
  // chord, so one keypress cannot also reverse the template apply.
  const { undo: undoPaste, receipt: pasteReceipt } = paste;
  useEffect(() => {
    if (pasteReceipt?.canUndo !== true) return;
    function onKeyDown(e: KeyboardEvent) {
      if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.key.toLowerCase() !== 'z') return;
      const t = e.target;
      if ((t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement) && t.value) return;
      e.preventDefault();
      undoPaste();
    }
    const release = claimUndoShortcut();
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      release();
    };
  }, [pasteReceipt, undoPaste]);

  // Unified By-epic drag surface (ADR-0183): a single DndContext spans every
  // epic group + the ungrouped bucket. `activeId` is the dragged story; `overEpicId` is
  // the single armed reparent target — only ever a group *different* from the source,
  // and only for a backlog manager (D4/D6). `liveRef` carries the drop announcement,
  // written via DOM ref (rule 30 / ADR-0056) to avoid a re-render storm mid-drag.
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  // ⌘⇧M classification (#3035). The popover shipped in #2736 but only the Schedule
  // could open it — and an agile project *lands* here (ADR-0800 §3), so the PO who
  // most needs to declare a gated compliance subtree was the one person who could
  // not reach it. ADR-0800 §6 committed to this landing spot; this fills it.
  //
  // The task tree is pulled on demand, not on page load. The popover's subtree
  // preview walks `parentId`, and the grooming payload groups by `parent_epic`
  // instead — feeding it `allStories` would render "1 row" while the server cascades
  // the whole subtree, which is a confidently wrong preview and worse than none.
  // Arming on first use keeps the cost off every other backlog visit.
  const [classifyArmed, setClassifyArmed] = useState(false);
  const { tasks: classifyTasksRaw } = useScheduleTasks(projectId, { enabled: classifyArmed });
  const classifyTasks = useMemo(() => classifyTasksRaw ?? [], [classifyTasksRaw]);
  const announceClassification = useCallback((a: ClassificationAnnouncement) => {
    if (a.action) toast.action(a.message, a.action, { durationMs: a.durationMs });
    else toast.info(a.message, a.durationMs);
  }, []);
  const classify = useClassificationPopover({
    projectId,
    tasks: classifyTasks,
    readOnly: !canManageBacklog,
    announce: announceClassification,
  });
  const { open: openClassify } = classify;

  const requestClassify = useCallback(
    (taskId: string) => {
      setClassifyArmed(true);
      const card = document.querySelector<HTMLElement>(`[data-backlog-row-id="${taskId}"]`);
      const rect = card?.getBoundingClientRect();
      openClassify(taskId, rect ? { x: rect.left + 24, y: rect.bottom + 4 } : { x: 120, y: 160 });
    },
    [openClassify],
  );

  // ⌘⇧M / Ctrl+Shift+M — the same chord as the Schedule, on the selected card.
  // Targets the single selection, not a range: the cascade endpoint takes one
  // subtree root and resolves descendants itself, so a multi-row selection has no
  // single root to name.
  useEffect(() => {
    if (!canManageBacklog) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key.toLowerCase() !== 'm' || !e.shiftKey) return;
      if (!(e.metaKey || e.ctrlKey)) return;
      if (!selectedId) return;
      const el = document.activeElement;
      // Never steal the chord from a text field — the quick-add input lives on
      // this page and holds focus for most of a grooming session.
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) return;
      e.preventDefault();
      requestClassify(selectedId);
    }
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [canManageBacklog, selectedId, requestClassify]);

  const [activeId, setActiveId] = useState<string | null>(null);
  const [overEpicId, setOverEpicId] = useState<string | null>(null);
  const liveRef = useRef<HTMLSpanElement>(null);
  function announce(message: string) {
    if (liveRef.current) liveRef.current.textContent = message;
  }

  // Inline epic create: the header "+ Add epic" reveals a dashed input row at the
  // top of the epic list. Enter commits and keeps focus for rapid multi-add; Esc closes.
  const epicAddRef = useRef<HTMLInputElement>(null);
  const [addingEpic, setAddingEpic] = useState(false);
  const [epicDraft, setEpicDraft] = useState('');
  function openAddEpic() {
    createEpic.reset();
    setAddingEpic(true);
  }
  useEffect(() => {
    if (addingEpic) epicAddRef.current?.focus();
  }, [addingEpic]);
  function submitEpic() {
    const name = epicDraft.trim();
    if (!name) return;
    setEpicDraft(''); // clear immediately so the PO can keep adding; restore on error
    createEpic.mutate({ name }, { onError: () => setEpicDraft(name) });
  }
  function closeAddEpic() {
    setAddingEpic(false);
    setEpicDraft('');
  }

  const requestOpen = useOpenWhenLoaded(data, (id) => {
    // Never pull focus from a next title already being typed, and never swap out an
    // open drawer (its unsaved edits would go with it). A selection that no longer
    // resolves to a row has no drawer to protect.
    const rows = data ? [...data.epics.flatMap((g) => g.stories), ...data.ungrouped] : [];
    const { story, epic } = resolveSelection(selectedId, rows, data?.epics ?? []);
    if (draft || story || epic) return;
    setCreatedId(id);
    setSelectedId(id);
  });

  // Flatten stories in render order to locate the next-sprint ready line — the row after
  // which cumulative ready points first reach the active sprint's capacity.
  const readyLineAfterId = useMemo(() => {
    if (!data?.health.capacityPoints) return null;
    const cap = data.health.capacityPoints;
    const flat: Task[] = [...data.epics.flatMap((g) => g.stories), ...data.ungrouped];
    let cum = 0;
    for (const s of flat) {
      if (s.dor === 'ready') {
        cum += s.storyPoints ?? 0;
        if (cum >= cap) return s.id;
      }
    }
    return null;
  }, [data]);

  if (isLoading) {
    return (
      <div role="status" aria-label="Loading backlog…" className="flex flex-col gap-2 p-6">
        <h1 className="sr-only">Product backlog</h1>
        {Array.from({ length: 6 }).map((_, i) => (
          <div
            key={i}
            aria-hidden="true"
            className="h-11 motion-safe:animate-pulse rounded-card bg-neutral-surface-sunken"
          />
        ))}
      </div>
    );
  }
  if (isError || !data) {
    return (
      <div className="p-6">
        <h1 className="mb-2 text-xl font-semibold text-neutral-text-primary">Product backlog</h1>
        <p role="alert" className="text-sm text-semantic-critical">
          Could not load the product backlog.
        </p>
      </div>
    );
  }

  const backlog = data;
  const { health, scoring } = backlog;
  const hasScore = scoring.model !== 'none';
  const allEmpty = backlog.epics.length === 0 && backlog.ungrouped.length === 0;
  const allStories = [...backlog.epics.flatMap((g) => g.stories), ...backlog.ungrouped];
  // Counts every story, never the filtered subset — a filter hiding every row of a
  // populated backlog is a filter result and keeps its own no-results state.
  const backlogSeeding = resolveBacklogSeeding(seed, allStories.length);
  // `selectedId` addresses either a story row or an epic header — their ids are disjoint,
  // so resolve against both and render whichever drawer matches.
  const { story: selectedStory, epic: selectedEpic } = resolveSelection(
    selectedId,
    allStories,
    backlog.epics,
  );

  // Drag bookkeeping for the unified surface (ADR-0183). `groupKeyIndex` maps each
  // story to its current group's droppable key; `activeStory`/`dragActive` track the
  // in-flight drag so the ghost has a payload and empty epics expose a drop slot.
  const groupKeyIndex = buildGroupKeyIndex(backlog);
  const activeStory = activeId ? (allStories.find((s) => s.id === activeId) ?? null) : null;
  const dragActive = activeId !== null;

  const { plannedStories, plannedCommittedPoints } = plannedCommitment(allStories, plannedSprint);

  // Sprint-commitment composition drives the dynamic subtitle: a story with a sprint is
  // "pulled" (committed), a post-activation injection is "pending" (ADR-0102), the rest
  // are "proposed" candidates.
  const subtitle = backlogSubtitle(allStories, hasScore);

  const { rankedStories, epicNameOf } = rankBacklog(backlog, allStories, hasScore);

  const filterActive = filterCtl.active;
  const { totalCount, filtered, filteredMatchCount, filteredRanked } = applyGroomingFilter(
    backlog,
    rankedStories,
    filterCtl,
  );

  // Label facet options (#2383): the project's full catalog, with counts taken
  // over the loaded stories so a `0` truthfully means "no story here carries it".
  const labels = labelCatalog ?? [];
  const labelCounts = countTasksByLabel(
    allStories,
    labels.map((l) => l.id),
  );

  function commitReorder(optimistic: ProductBacklog) {
    setConflict(false);
    reorder.mutate(
      { stories: toEntries(optimistic), optimistic },
      {
        onError: (err) => {
          // 409 = another PO changed the backlog; any other error = save failed. Either way
          // the hook has rolled back + refetched, so we just surface the reload notice.
          setConflict(!isAxiosError(err) || err.response?.status !== 400);
        },
      },
    );
  }

  /**
   * Reorder one group and save. The reorder endpoint takes the COMPLETE backlog (ADR-0110)
   * and 409s on a partial one, so on a truncated backlog the remaining pages are loaded
   * first (#2344) — otherwise a drag past the first page could never save.
   */
  async function reorderGroup(groupKey: string, orderedIds: string[]) {
    let base = backlog;
    if (base.truncated) {
      setConflict(false);
      setLoadingFullBacklog(true);
      try {
        const full = await ensureFullBacklog();
        if (!full || full.truncated) {
          setConflict(true);
          return;
        }
        base = full;
      } catch {
        setConflict(true);
        return;
      } finally {
        setLoadingFullBacklog(false);
      }
    }
    const epicId = groupKey === UNGROUPED_KEY ? null : epicIdFromDroppableId(groupKey);
    if (groupKey !== UNGROUPED_KEY && !epicId) return;
    const optimistic: ProductBacklog =
      epicId == null
        ? { ...base, ungrouped: reorderBy(base.ungrouped, orderedIds) }
        : {
            ...base,
            epics: base.epics.map((g) =>
              g.epic.id === epicId ? { ...g, stories: reorderBy(g.stories, orderedIds) } : g,
            ),
          };
    commitReorder(optimistic);
  }

  // ── Unified By-epic drag handlers (ADR-0183 D2/D3/D6) ──────────────────────
  // A drop resolves to exactly one of: reorder within the source group (the existing
  // rank-only path), reparent into a *different* group (a single parent_epic PATCH), or
  // a no-op (dropped on its own region with no row move).

  /**
   * Reparent the dragged story into an epic — or out of all epics (`parentEpicId: null`).
   * A single optimistic `parent_epic` PATCH (D3): the story relocates between cached groups
   * immediately, then the write persists. Manager-gated (D6) and offline-guarded — a reparent
   * has no offline queue, so refuse it up front rather than desync the move from a write that
   * never lands. On failure the hook rolls back + refetches; we reuse the reorder reload banner
   * and announce the outcome on the aria-live region (rule 30 / ADR-0056).
   */
  function doReparent(story: Task, parentEpicId: string | null) {
    if (!canManageBacklog) return;
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      announce(`Couldn't move ${story.name} — you're offline.`);
      return;
    }
    setConflict(false);
    const optimistic = moveStoryToGroup(backlog, story.id, parentEpicId);
    const epicName =
      parentEpicId == null
        ? null
        : (backlog.epics.find((g) => g.epic.id === parentEpicId)?.epic.name ?? 'epic');
    reparent.mutate(
      { taskId: story.id, parentEpicId, optimistic },
      {
        onSuccess: () =>
          announce(
            parentEpicId == null
              ? `Moved ${story.name} out of all epics.`
              : `Moved ${story.name} to epic ${epicName}.`,
          ),
        onError: () => {
          setConflict(true);
          announce(`Couldn't move ${story.name}. The backlog was reloaded — try again.`);
        },
      },
    );
  }

  function handleDragStart(event: DragStartEvent) {
    setActiveId(String(event.active.id));
    // Start loading the rest of a truncated backlog while the row is in flight, so the
    // drop usually finds it complete; the drop awaits the same in-flight load (#2344).
    if (backlog.truncated) ensureFullBacklog().catch(() => undefined);
  }

  // Light the single armed reparent target as the cursor crosses regions: only a group
  // *different* from the source, and only for a manager (D4/D6). A story id resolves to its
  // current group's key; an `epic:` droppable id is already that key.
  function handleDragOver(event: DragOverEvent) {
    const { active, over } = event;
    if (!over) {
      setOverEpicId(null);
      return;
    }
    const src = groupKeyIndex.get(String(active.id));
    const overId = String(over.id);
    const targetKey = overId.startsWith('epic:') ? overId : groupKeyIndex.get(overId);
    if (!targetKey || targetKey === src || !canManageBacklog) {
      setOverEpicId(null);
      return;
    }
    setOverEpicId(targetKey);
  }

  function handleDragEnd(event: DragEndEvent) {
    setActiveId(null);
    setOverEpicId(null);
    const drop = resolveBacklogDrop(
      backlog,
      groupKeyIndex,
      String(event.active.id),
      event.over ? String(event.over.id) : null,
    );
    if (drop.kind === 'reorder') {
      void reorderGroup(drop.groupKey, drop.orderedIds);
    } else if (drop.kind === 'reparent') {
      const story = allStories.find((s) => s.id === drop.storyId);
      if (story) doReparent(story, drop.parentEpicId);
    }
  }

  function handleDragCancel() {
    setActiveId(null);
    setOverEpicId(null);
  }

  function toggleDor(story: Task) {
    setDor.mutate({ taskId: story.id, dor: story.dor === 'ready' ? 'refine' : 'ready' });
  }

  function submitDraft({ keepTyping = false }: { keepTyping?: boolean } = {}) {
    const name = draft.trim();
    if (!name) return;
    setDraft(''); // clear immediately so the PO can keep typing the next story
    requestOpen(null);
    quickAdd.mutate(
      { name, type: quickAddType },
      {
        onSuccess: (id) => {
          if (!keepTyping) requestOpen(id);
        },
        onError: () => setDraft(name),
      },
    );
  }

  function closeStoryDrawer() {
    const fromQuickAdd = createdId !== null && createdId === selectedId;
    setCreatedId(null);
    setSelectedId(null);
    if (fromQuickAdd) requestAnimationFrame(() => quickAddRef.current?.focus());
  }

  function rowsWithReadyLine(stories: Task[]): ReactNode {
    return stories.map((s) => (
      <div key={s.id}>
        <StoryRow
          story={s}
          hasScore={hasScore}
          view="epic"
          selected={s.id === selectedId}
          onToggleDor={toggleDor}
          onOpen={(st) => setSelectedId(st.id)}
          onClassify={canManageBacklog ? (st) => requestClassify(st.id) : undefined}
          projectId={projectId as string}
          plannedSprint={plannedSprint}
          canManage={canManageBacklog}
          reorderBusy={loadingFullBacklog}
        />
        {s.id === readyLineAfterId && <ReadyLine />}
      </div>
    ));
  }

  // Filtered epic view (issue 1044): keep the grouping + headers, but render rows
  // read-only (no drag, no ready line — the ready line marks cumulative ready points
  // in true priority order, which a filtered subset misrepresents).
  function readOnlyRows(stories: Task[]): ReactNode {
    return stories.map((s) => (
      <StoryRow
        key={s.id}
        story={s}
        hasScore={hasScore}
        view="epic"
        sortable={false}
        selected={s.id === selectedId}
        onToggleDor={toggleDor}
        onOpen={(st) => setSelectedId(st.id)}
        onClassify={canManageBacklog ? (st) => requestClassify(st.id) : undefined}
        projectId={projectId as string}
        plannedSprint={plannedSprint}
        canManage={canManageBacklog}
      />
    ));
  }

  return (
    <div className="relative flex h-full flex-row bg-app-canvas">
      {/* Drag/reparent announcer (ADR-0183 D5) — written via DOM ref, not React state
          (rule 30 / ADR-0056), so a mid-drag update never re-renders the dragging tree. */}
      <span
        ref={liveRef}
        data-testid="backlog-drop-announcer"
        aria-live="polite"
        className="sr-only"
      />
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-auto">
        <header className="flex flex-wrap items-center gap-3 border-b border-neutral-border px-6 py-4">
          <div className="flex min-w-0 flex-col">
            <h1 className="text-xl font-semibold text-neutral-text-primary">Product backlog</h1>
            <span className="text-xs text-neutral-text-secondary">{subtitle}</span>
          </div>
          <div className="flex-1" />
          <ViewToggle view={view} onChange={changeView} />
          {hasScore && (
            <span className="rounded-full bg-brand-primary/10 px-3 py-1 text-xs font-semibold text-brand-primary">
              {scoring.model.toUpperCase()}
            </span>
          )}
          <Button
            variant="secondary"
            size="sm"
            onClick={() => autoRank.mutate()}
            disabled={autoRank.isPending || !hasScore}
            title={
              hasScore
                ? 'Sort the backlog by score (manual drag still wins afterward)'
                : 'Set a prioritization model to auto-rank'
            }
          >
            {autoRank.isPending ? 'Ranking…' : 'Auto-rank'}
          </Button>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => void exportCsv()}
            disabled={exportingCsv || !data?.health.storyCount}
            title={
              data?.health.storyCount
                ? 'Download every backlog story in priority order'
                : 'There are no backlog stories to export'
            }
          >
            {exportingCsv ? 'Exporting…' : 'Export backlog CSV'}
          </Button>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => {
              if (projectId) void navigate(`/projects/${projectId}/sprints`);
            }}
            title={`Go to the ${itl.lower} planning view`}
          >
            Plan {itl.lower}
          </Button>
          {canManageBacklog && view === 'epic' && (
            <Button variant="secondary" size="sm" onClick={openAddEpic}>
              + Add epic
            </Button>
          )}
          <Button
            variant="primary"
            size="sm"
            onClick={() => {
              setQuickAddType('story');
              focusQuickAdd();
            }}
          >
            + Add story
          </Button>
          {/* The hybrid door (#3035, ADR-0800 §6) is on the row, not here.
              ADR-0800's placeholder asked for a toolbar entry point, but selecting a
              row is what opens the detail drawer, and the drawer covers this header
              — so a toolbar button acting on "the selected row" would be enabled
              only in the state that makes it unreachable by pointer. The row's own
              ⚖ affordance and ⌘⇧M are the two entry points, mirroring the
              Schedule's row menu and chord. */}
        </header>

        <HealthStrip health={health} iterationLower={itl.lower} />
        {/* The release forecast where the Product Owner grooms (#2411): the same
            /sprint-forecast/ answer the `get_release_forecast` MCP tool returns, so
            the PO need not point an AI client at their own instance to read it. It
            forecasts the whole committed backlog, not one epic, and says so; the
            per-epic chip is #1474. The widget owns the gated, warming-up and
            throughput states, so this page adds no branch of its own. */}
        {!allEmpty && projectId && (
          <div
            className="border-b border-neutral-border px-6 py-3"
            data-testid="backlog-forecast-strip"
          >
            <SprintForecastWidget projectId={projectId} />
          </div>
        )}
        <LegendStrip />

        {/* Filter bar (issue 1044) — pinned left, outside the horizontal-scroll table. */}
        {!allEmpty && (
          <GroomingFilterBar
            controls={filterCtl}
            savedViews={<SavedViewsButton views={savedViews} />}
            matchCount={filteredMatchCount}
            totalCount={totalCount}
            labels={labels}
            labelCounts={labelCounts}
          />
        )}

        {/* A methodology flip to WATERFALL hides Backlog from the nav
            (methodologyTabs.ts) but never touches the stories in it (#2619) —
            without this, a groomed backlog renders as an ordinary populated page
            with nothing saying the surface now sits outside the project's
            workflow. `totalCount` is the UNFILTERED story count on purpose (rule
            388): this is a statement about the project, not about the active
            filter, and the filter has its own no-results state. Both early
            returns above have already resolved `isLoading` / `isError`, so the
            count here can never be a loading `0` (rule 392). */}
        {!allEmpty && effectiveMethodology === 'WATERFALL' && (
          <MethodologyMismatchBanner
            projectId={projectId}
            className="mx-6 mt-2"
            message={waterfallMismatchMessage(backlog.truncated ? health.storyCount : totalCount)}
          />
        )}

        {backlog.truncated && (
          <BacklogTruncatedNotice
            shown={loadedStoryCount(backlog)}
            total={health.storyCount}
            limit={backlog.limit}
            onLoadMore={() => loadMore.mutate()}
            loading={loadMore.isPending}
          />
        )}

        {loadingFullBacklog && (
          <div
            role="status"
            aria-live="polite"
            data-testid="backlog-reorder-loading"
            className="flex items-center gap-2 border-b border-neutral-border bg-neutral-surface px-6 py-2 text-xs text-neutral-text-secondary"
          >
            <span>Loading the rest of the backlog to save your move…</span>
          </div>
        )}

        {conflict && (
          <div
            role="status"
            className="flex items-center gap-2 border-b border-semantic-at-risk/80 bg-semantic-warning-bg px-6 py-2 text-xs text-semantic-warning"
          >
            <span>Backlog changed — reloaded. Try your move again.</span>
            <button
              type="button"
              className="font-semibold underline"
              onClick={() => setConflict(false)}
            >
              Dismiss
            </button>
          </div>
        )}

        {/* Fixed-column table scrolls horizontally as a unit so header + rows stay aligned
          on narrow viewports (the dense grid exceeds a phone's width). */}
        <div className="min-w-max">
          <div
            className={`${gridCols(hasScore)} border-b border-neutral-border px-6 py-2 text-xs font-semibold uppercase tracking-wide text-neutral-text-secondary`}
          >
            <span>#</span>
            <span>ID</span>
            <span>Story</span>
            <span>Acceptance</span>
            <span>Readiness</span>
            {hasScore && <span className="text-center">{scoring.model.toUpperCase()}</span>}
            <span className="text-center">Pts</span>
            <span>{itl.singular}</span>
            <span className="text-center">Owner</span>
          </div>

          <div className="px-4 pt-2">
            {allEmpty && effectiveMethodology === 'WATERFALL' && (
              <MethodologyEmptyState
                projectId={projectId}
                icon={ListIcon}
                title="Backlog isn't part of this project's workflow"
                description="This project runs on phases and gates, not a product backlog."
                adminHint="If backlog grooming fits better here, switch the methodology in Settings."
                primaryLabel="Go to Schedule"
                primaryTo={projectId ? `/projects/${projectId}/schedule` : '#'}
              />
            )}
            {/* #2734, ADR-0800 (amended by #3422): while a just-applied template's rows
                are still streaming in, show the seeding skeleton instead of the ordinary
                empty-backlog CTA — a genuinely-empty backlog and a not-yet-arrived one
                must not read the same to a user who just watched the sheet say
                "Created". `backlogSeeding` reads the application's REAL status, so a
                terminal `failed` falls through to the CTA at once — under the failure
                banner the page mounts above this view — instead of pulsing out a timer. */}
            {allEmpty && effectiveMethodology !== 'WATERFALL' && backlogSeeding && (
              <BacklogSeedingState />
            )}
            {allEmpty && effectiveMethodology !== 'WATERFALL' && !backlogSeeding && (
              <EmptyState
                icon={ListIcon}
                title="No stories yet"
                description="Pull items from the program backlog, or add a story below to start grooming."
              />
            )}

            {/* No-results state when a filter is active but nothing matches (issue 1044).
                Distinct from the all-empty state above, which stays reachable. */}
            {!allEmpty && filterActive && filteredMatchCount === 0 && (
              <div className="flex flex-col items-center gap-3 p-8 text-center">
                <p className="text-sm text-neutral-text-secondary">
                  {backlog.truncated
                    ? `No stories match your filters among the ${totalCount.toLocaleString()} loaded stories.`
                    : 'No stories match your filters.'}
                </p>
                <Button variant="secondary" size="sm" onClick={filterCtl.reset}>
                  Clear filters
                </Button>
              </div>
            )}

            {/* Filtered epic view (issue 1044): read-only groups, drag suspended. A hint
                explains why the grip is inert. Empty groups are already dropped by
                filterBacklog, so every rendered header carries at least one match. */}
            {!allEmpty && filterActive && filteredMatchCount > 0 && view === 'epic' && (
              <div>
                <p className="px-2 pb-2 text-xs text-neutral-text-secondary">
                  Filtered — drag to reorder is disabled. Clear filters to reorder.
                </p>
                {filtered.epics.map((group) => (
                  <div
                    key={group.epic.id}
                    className="mb-3.5 rounded-card border border-transparent"
                  >
                    <EpicHeader
                      group={group}
                      projectId={projectId as string}
                      selected={group.epic.id === selectedId}
                      onOpen={(epic) => setSelectedId(epic.id)}
                      armed={false}
                    />
                    {readOnlyRows(group.stories)}
                  </div>
                ))}
                {filtered.ungrouped.length > 0 && (
                  <div className="mb-3.5 rounded-card border border-transparent">
                    <div className="flex items-center gap-2.5 rounded-card bg-neutral-surface-sunken px-2 py-2">
                      <span className="text-xs font-bold uppercase tracking-wide text-neutral-text-secondary">
                        No epic
                      </span>
                    </div>
                    {readOnlyRows(filtered.ungrouped)}
                  </div>
                )}
              </div>
            )}

            {!filterActive && view === 'epic' && (
              // One DndContext spans every epic group + the ungrouped bucket (ADR-0183 D1),
              // so a story can be dragged across regions. Within a group rows stay sortable
              // (rank-only reorder); a drop onto a different group reparents (D2). Renders
              // even when the backlog is empty so the inline "+ Add epic" input is reachable.
              <DndContext
                sensors={sensors}
                collisionDetection={closestCenter}
                onDragStart={handleDragStart}
                onDragOver={handleDragOver}
                onDragEnd={handleDragEnd}
                onDragCancel={handleDragCancel}
              >
                {addingEpic && (
                  <div className="mb-3.5">
                    <div className="flex items-center gap-2.5 rounded-card border border-dashed border-neutral-border bg-neutral-surface-sunken px-2 py-2 focus-within:ring-2 focus-within:ring-brand-primary">
                      <span
                        className="flex w-[44px] justify-center text-neutral-text-secondary"
                        aria-hidden
                      >
                        +
                      </span>
                      <input
                        ref={epicAddRef}
                        type="text"
                        value={epicDraft}
                        onChange={(e) => setEpicDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            submitEpic();
                          } else if (e.key === 'Escape') {
                            e.preventDefault();
                            closeAddEpic();
                          }
                        }}
                        onBlur={() => {
                          if (!epicDraft.trim()) closeAddEpic();
                        }}
                        placeholder="Epic name…"
                        aria-label="New epic name"
                        className="flex-1 bg-transparent text-sm font-semibold text-neutral-text-primary placeholder:font-normal placeholder:text-neutral-text-secondary focus:outline-none"
                      />
                      {epicDraft.trim() && (
                        <span className="text-xs text-neutral-text-secondary">↵ to add</span>
                      )}
                    </div>
                    {createEpic.isError && (
                      <p role="alert" className="px-2 pt-1 text-xs text-semantic-critical">
                        Couldn&apos;t add epic — try again.
                      </p>
                    )}
                  </div>
                )}

                {backlog.epics.map((group) => {
                  const droppableId = epicDroppableId(group.epic.id);
                  const armed = overEpicId === droppableId;
                  return (
                    <DropZone key={group.epic.id} droppableId={droppableId} armed={armed}>
                      <EpicHeader
                        group={group}
                        projectId={projectId as string}
                        selected={group.epic.id === selectedId}
                        onOpen={(epic) => setSelectedId(epic.id)}
                        armed={armed}
                      />
                      <SortableContext
                        items={group.stories.map((s) => s.id)}
                        strategy={verticalListSortingStrategy}
                      >
                        {rowsWithReadyLine(group.stories)}
                      </SortableContext>
                      {group.stories.length === 0 && group.rollup.storyCount > 0 && (
                        <p className="px-2 py-2 text-xs text-neutral-text-secondary">
                          {group.rollup.storyCount.toLocaleString()}{' '}
                          {group.rollup.storyCount === 1 ? 'story ranks' : 'stories rank'} below the
                          loaded set.
                        </p>
                      )}
                      {group.stories.length === 0 && group.rollup.storyCount === 0 && (
                        <p className="px-2 py-2 text-xs text-neutral-text-secondary">
                          {!canManageBacklog
                            ? 'No stories yet — set this epic from a story’s detail drawer.'
                            : dragActive
                              ? 'Drop here to add this story to the epic.'
                              : 'No stories yet — drag a story here or set this epic from a story’s detail drawer.'}
                        </p>
                      )}
                    </DropZone>
                  );
                })}

                {/* The "No epic" bucket is also a drop target — dropping here clears parent_epic
                    (D2). It renders whenever it holds stories, or transiently during a manager's
                    drag so a story can always be pulled out of its epic. */}
                {(backlog.ungrouped.length > 0 || (dragActive && canManageBacklog)) && (
                  <DropZone droppableId={UNGROUPED_KEY} armed={overEpicId === UNGROUPED_KEY}>
                    <div className="flex items-center gap-2.5 rounded-card bg-neutral-surface-sunken px-2 py-2">
                      <span className="text-xs font-bold uppercase tracking-wide text-neutral-text-secondary">
                        No epic
                      </span>
                      {overEpicId === UNGROUPED_KEY && (
                        <span className="text-xs font-medium text-brand-primary" aria-hidden>
                          ↳ Drop to remove from its epic
                        </span>
                      )}
                    </div>
                    <SortableContext
                      items={backlog.ungrouped.map((s) => s.id)}
                      strategy={verticalListSortingStrategy}
                    >
                      {rowsWithReadyLine(backlog.ungrouped)}
                    </SortableContext>
                    {backlog.ungrouped.length === 0 && dragActive && canManageBacklog && (
                      <p className="px-2 py-2 text-xs text-neutral-text-secondary">
                        Drop here to remove this story from its epic.
                      </p>
                    )}
                  </DropZone>
                )}

                {/* The lifted row follows the cursor across regions (rule 102 treatment). */}
                <DragOverlay>
                  {activeStory ? <StoryDragGhost story={activeStory} /> : null}
                </DragOverlay>
              </DndContext>
            )}

            {/* Ranked: flat, read-only score order — no epic headers, no drag, no ready line
                (the ready line marks cumulative ready points in priority order, which the
                score sort reorders, so it would mislead here). Filtered when a filter is
                active (filteredRanked === rankedStories otherwise). Suppressed only when a
                filter is active and nothing matches (the no-results block shows instead). */}
            {view === 'ranked' && !(filterActive && filteredMatchCount === 0) && (
              <div className="mb-3.5">
                {filteredRanked.map((s, i) => (
                  <StoryRow
                    key={s.id}
                    story={s}
                    hasScore={hasScore}
                    view="ranked"
                    rank={i + 1}
                    epicName={epicNameOf.get(s.id) ?? null}
                    selected={s.id === selectedId}
                    onToggleDor={toggleDor}
                    onOpen={(st) => setSelectedId(st.id)}
                    onClassify={canManageBacklog ? (st) => requestClassify(st.id) : undefined}
                    projectId={projectId as string}
                    plannedSprint={plannedSprint}
                    canManage={canManageBacklog}
                  />
                ))}
              </div>
            )}

            {paste.receipt && (
              <div className="pb-2">
                <PasteReceiptStrip
                  summary={paste.receipt.summary}
                  isUndoing={paste.isUndoing}
                  canUndo={paste.receipt.canUndo}
                  onUndo={paste.undo}
                  onKeep={paste.keep}
                />
              </div>
            )}

            {/* Quick-add (921): persistent title-only create pinned at the bottom.
                A multi-line paste becomes one item per line (#2917). */}
            <div className="flex flex-wrap items-center gap-2.5 rounded-control border-t border-neutral-border px-2 py-2.5 focus-within:ring-2 focus-within:ring-brand-primary">
              <span
                className="flex w-[44px] justify-center text-neutral-text-secondary"
                aria-hidden
              >
                +
              </span>
              <input
                ref={quickAddRef}
                type="text"
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    submitDraft({ keepTyping: e.shiftKey });
                  } else if (e.key === 'Escape') {
                    setDraft('');
                  }
                }}
                onPaste={(e) => {
                  if (paste.handlePaste(e.clipboardData.getData('text/plain'), quickAddType)) {
                    e.preventDefault();
                  }
                }}
                placeholder={`Add a ${quickAddNoun(quickAddType)}… or paste a list`}
                aria-label={`Add a ${quickAddNoun(quickAddType)}`}
                className="min-w-[160px] flex-1 bg-transparent text-[13px] text-neutral-text-primary placeholder:text-neutral-text-secondary focus:outline-none"
              />
              {draft.trim() && (
                <span className="text-xs text-neutral-text-secondary">
                  ↵ add and estimate · ⇧↵ add another
                </span>
              )}
              {paste.isPasting && (
                <span role="status" className="text-xs text-neutral-text-secondary">
                  Pasting…
                </span>
              )}
              <QuickAddTypeSelector value={quickAddType} onChange={setQuickAddType} />
            </div>

            {/* Not-in-a-sprint strip (#2734, ADR-0800) — the agile re-label of the
                waterfall Unscheduled gutter, reading the same commitments as
                `isTaskScheduled` (sprint or planned start). Suppressed on the true empty state; there is nothing to
                summarize before the backlog has any stories. */}
            {!allEmpty && (
              <NotInSprintStrip stories={allStories} onSelect={(id) => setSelectedId(id)} />
            )}
          </div>
        </div>
      </div>

      {/* Hide the rail while a detail drawer is open — the drawer is absolute right-0
          (w-480) and would otherwise occlude the in-flow rail (w-320), pushing
          planning context out of sight (web-rule 205). */}
      {plannedSprint && !selectedStory && !selectedEpic && (
        <SprintPlanningRail
          plannedSprint={plannedSprint}
          committedPoints={plannedCommittedPoints}
          storyCount={plannedStories.length}
          iterationLower={itl.lower}
        />
      )}

      {selectedStory && (
        <StoryDetailDrawer
          key={selectedStory.id}
          projectId={projectId as string}
          story={selectedStory}
          backlog={backlog}
          canManageBacklog={canManageBacklog}
          onClose={closeStoryDrawer}
          focusPoints={selectedStory.id === createdId}
        />
      )}

      {selectedEpic && (
        <EpicDetailDrawer
          key={selectedEpic.id}
          projectId={projectId as string}
          epic={selectedEpic}
          onClose={() => setSelectedId(null)}
        />
      )}

      {/* Classification popover (#2736) reached from the backlog (#3035). Gated on
          `target` as well as `state`, which is what makes the on-demand task fetch
          safe: until the tree arrives the subtree root does not resolve, so the
          popover waits rather than opening onto a preview it cannot yet compute. */}
      {classify.state && classify.target && (
        <ClassificationPopover
          projectId={projectId ?? ''}
          anchor={classify.state.anchor}
          target={classify.target}
          tasks={classifyTasks}
          isPending={classify.isPending}
          // The server's verdict, NOT `canManageBacklog` (#3357, web rule 373(a)).
          // This entry point's own gate is Admin+ OR the Product Owner facet, so a PO
          // below Admin passes it, may apply — and may not undo. Reusing the authority
          // already in scope here is exactly the mistake the server field prevents.
          canUndoBatchOperations={projectDetail?.can_undo_batch_operations}
          error={classify.error}
          onApply={classify.apply}
          onClose={classify.close}
        />
      )}
    </div>
  );
}
