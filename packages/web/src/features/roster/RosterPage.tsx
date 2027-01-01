/**
 * Project roster page: the team with each person's booking and load, and a detail
 * panel beside it once someone is picked. On a phone the rows stack, the detail
 * replaces the list, and adding goes through a FAB → bottom sheet.
 *
 * Route: /projects/:projectId/resources/roster
 */
import { useState } from 'react';
import { useDebouncedSearchValue } from '@/hooks/useDebouncedSearchValue';
import { useUrlWriter } from '@/hooks/useUrlSettings';
import { createPortal } from 'react-dom';
import { useProjectId } from '@/hooks/useProjectId';
import { useProjectResourcePool, useAddProjectResource } from '@/hooks/useProjectResourcePool';
import { useRosterLoad } from '@/hooks/useAllocation';
import { useCurrentUserRole } from '@/hooks/useCurrentUserRole';
import { useProject } from '@/hooks/useProject';
import { useAnchoredPopover } from '@/hooks/useAnchoredPopover';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { BottomSheet } from '@/components/ui/BottomSheet';
import { QueryErrorState } from '@/components/QueryErrorState';
import { DefinitionTip } from '@/components/page2/DefinitionTip';
import type { RosterLoad } from '@/api/types';
import { canBookPeople } from '@/lib/roles';
import { fmtUtcRange } from '@/lib/formatUtcDate';
import { RosterList } from './RosterList';
import { RosterDetailPanel } from './RosterDetailPanel';
import { AddToRosterCombobox } from './AddToRosterCombobox';
import type { ProjectResource } from '@/types';

export function RosterPage() {
  const projectId = useProjectId() ?? '';
  const { data: roster = [], isLoading, isError, refetch } = useProjectResourcePool(projectId);
  const addMutation = useAddProjectResource(projectId);
  const loadQuery = useRosterLoad(projectId);
  const { role, isError: roleUnknown } = useCurrentUserRole(projectId);
  const archived = useProject(projectId).data?.is_archived === true;
  // A failed role read is not a refusal: the server decides, and hiding the control
  // for the life of the page over one dropped request would take a working one away.
  const canBook = !archived && (canBookPeople(role) || roleUnknown === true);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [searchParams, writeUrl] = useUrlWriter();
  const { local: filterQuery, emit: setFilterQuery } = useDebouncedSearchValue(
    searchParams.get('q') ?? '',
    (q) => writeUrl({ q: q || null }),
    200,
  );
  const [showAddCombobox, setShowAddCombobox] = useState(false);

  // The desktop popover (toolbar) and the mobile BottomSheet share this open
  // state but must be mutually exclusive by viewport: the BottomSheet's
  // focus-into-sheet effect runs on mount, so if it mounted (invisibly) on
  // desktop it would steal focus from the desktop popover's search input.
  const isMobile = useBreakpoint() === 'sm';

  const selectedItem: ProjectResource | undefined = roster.find((pr) => pr.id === selectedId);

  function handleAdd(resourceId: string) {
    setShowAddCombobox(false);
    addMutation.mutate(
      { projectId, resourceId },
      {
        onSuccess: (added) => {
          setSelectedId(added.id);
        },
      },
    );
  }

  if (isLoading) {
    return (
      <div className="flex-1 flex flex-col">
        <RosterPageToolbar
          filterQuery={filterQuery}
          onFilterChange={setFilterQuery}
          onAddClick={() => setShowAddCombobox(true)}
          showAddCombobox={showAddCombobox}
          onAddDismiss={() => setShowAddCombobox(false)}
          onAddSelect={handleAdd}
          projectId={projectId}
        />
        <div className="flex-1 flex items-center justify-center">
          {/* Skeleton rows */}
          <div className="flex flex-col gap-2 w-full max-w-sm px-4">
            {[1, 2, 3].map((i) => (
              <div key={i} className="h-14 rounded bg-neutral-surface-raised motion-safe:animate-pulse" />
            ))}
          </div>
        </div>
      </div>
    );
  }

  // A failed pool fetch must not render as "this project has no team members"
  // (rule 246, #2858). `data` defaults to `[]` on error exactly as it does on an
  // a genuinely empty project, so without this branch the two are pixel-identical —
  // and neither the user nor support triage can tell a 500 from an empty roster.
  // `fill` because the whole pane the user navigated to is dead; `refetch` so
  // Retry re-runs just this request instead of reloading the app.
  if (isError) {
    return (
      <div className="flex-1 flex flex-col overflow-hidden">
        <RosterPageToolbar
          filterQuery={filterQuery}
          onFilterChange={setFilterQuery}
          onAddClick={() => setShowAddCombobox(true)}
          showAddCombobox={showAddCombobox}
          onAddDismiss={() => setShowAddCombobox(false)}
          onAddSelect={handleAdd}
          projectId={projectId}
        />
        <QueryErrorState
          message="Couldn't load the roster."
          onRetry={() => void refetch()}
          variant="fill"
          className="flex-1"
        />
      </div>
    );
  }

  return (
    <div className="flex-1 flex flex-col overflow-hidden">
      <RosterPageToolbar
        filterQuery={filterQuery}
        onFilterChange={setFilterQuery}
        onAddClick={() => setShowAddCombobox(true)}
        showAddCombobox={showAddCombobox}
        onAddDismiss={() => setShowAddCombobox(false)}
        onAddSelect={handleAdd}
        projectId={projectId}
      />

      <div className="flex-1 flex overflow-hidden">
        {/* Kept mounted under the detail on a phone, so an unsaved booking survives. */}
        <div
          className={[
            'min-w-0 flex-1 overflow-y-auto pb-24 md:pb-0',
            selectedItem ? 'hidden md:block' : '',
          ].join(' ')}
        >
          {roster.length > 0 && (
            <RosterLoadNote
              load={loadQuery.data}
              failed={loadQuery.isError}
              onRetry={() => void loadQuery.refetch()}
              canBook={canBook}
              archived={archived}
              roleSettled={role !== null}
            />
          )}
          <RosterList
            items={roster}
            load={loadQuery.data}
            loadFailed={loadQuery.isError}
            canBook={canBook}
            selectedId={selectedItem ? selectedItem.id : null}
            onSelect={setSelectedId}
            filterQuery={filterQuery}
          />
        </div>

        {selectedItem && (
          <div className="w-full shrink-0 overflow-y-auto border-l border-neutral-border md:w-80">
            <RosterDetailPanel
              key={selectedItem.id}
              projectResource={selectedItem}
              onClose={() => setSelectedId(null)}
            />
          </div>
        )}
      </div>

      {/* Mobile FAB — adds to roster */}
      <button
        type="button"
        onClick={() => setShowAddCombobox(true)}
        aria-label="Add team member"
        className="md:hidden fixed bottom-[max(4rem,calc(var(--offline-banner-top,0px)+8px))] right-4 w-14 h-14 rounded-full
          bg-brand-primary border border-brand-primary
          text-neutral-text-inverse flex items-center justify-center
          focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-2
          z-30"
      >
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M12 5v14M5 12h14" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
        </svg>
      </button>

      {/* Mobile add bottom sheet — the shared BottomSheet owns the scrim-tap
          dismiss (onPointerDown), focus trap, and Escape handler. A phone has no
          Escape key, so the visible Cancel button below is the discoverable
          dismiss for touch; without either, a touch user who opened the sheet was
          trapped until they added someone (#2164). */}
      <BottomSheet
        isOpen={showAddCombobox && isMobile}
        onClose={() => setShowAddCombobox(false)}
        ariaLabel="Add team member"
      >
        <div className="p-4 flex flex-col gap-3">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-neutral-text-primary">Add team member</h2>
            <button
              type="button"
              onClick={() => setShowAddCombobox(false)}
              className="min-h-11 px-3 -mr-1 rounded text-sm font-medium
                text-neutral-text-secondary hover:text-neutral-text-primary
                focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1"
            >
              Cancel
            </button>
          </div>
          <AddToRosterCombobox
            projectId={projectId}
            onSelect={handleAdd}
            onDismiss={() => setShowAddCombobox(false)}
          />
        </div>
      </BottomSheet>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Load note
// ---------------------------------------------------------------------------

/** The served definition of a load figure, under its metric key. */
const LOAD_DEFINITION = 'allocation.load_pct';

interface RosterLoadNoteProps {
  load: RosterLoad | undefined;
  failed: boolean;
  onRetry: () => void;
  canBook: boolean;
  archived: boolean;
  roleSettled: boolean;
}

/** What the load columns cover, and why some of them have no figure or no control. */
function RosterLoadNote({
  load,
  failed,
  onRetry,
  canBook,
  archived,
  roleSettled,
}: RosterLoadNoteProps) {
  if (failed && !load) {
    return (
      <QueryErrorState
        message="Couldn't load bookings and load."
        onRetry={onRetry}
        variant="inline"
        className="m-4"
      />
    );
  }
  if (!load) return null;
  let access = '';
  if (archived) access = "This project is archived, so bookings can't change.";
  else if (canBook && load.people.some((p) => p.reason === 'withheld')) {
    access = "Withheld figures include work on projects whose load you can't read.";
  } else if (!canBook && roleSettled) {
    access = 'Booking people and seeing their load needs the Resource Manager role or above.';
  }
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-neutral-border px-4 py-2 text-xs text-p1-text-2">
      <DefinitionTip term="Load" definition={load.definitions[LOAD_DEFINITION]} asOf={load.as_of} />
      <span>{fmtUtcRange(load.start, load.end)}</span>
      {access && <span>{access}</span>}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Toolbar
// ---------------------------------------------------------------------------

interface RosterPageToolbarProps {
  filterQuery: string;
  onFilterChange: (q: string) => void;
  onAddClick: () => void;
  showAddCombobox: boolean;
  onAddDismiss: () => void;
  onAddSelect: (resourceId: string) => void;
  projectId: string;
}

function RosterPageToolbar({
  filterQuery,
  onFilterChange,
  onAddClick,
  showAddCombobox,
  onAddDismiss,
  onAddSelect,
  projectId,
}: RosterPageToolbarProps) {
  // The desktop popover portals to <body>, so — unlike the `md:hidden` mobile
  // sheet — it escapes CSS viewport containment and must be gated in JS, or it
  // would render on a phone alongside the sheet.
  const isDesktop = useBreakpoint() !== 'sm';

  // Portal + outside-pointerdown dismiss for the desktop popover (rule 260) —
  // the plain `absolute` panel it replaces had no outside-click dismiss and
  // could be clipped by the page's `overflow-hidden` shell (#2164).
  const { triggerRef, popoverRef, popoverStyle } = useAnchoredPopover<
    HTMLButtonElement,
    HTMLDivElement
  >({
    open: isDesktop && showAddCombobox,
    width: 288, // w-72
    estimatedHeight: 260,
    align: 'right',
    onDismiss: onAddDismiss,
  });

  return (
    <div className="flex items-center gap-2 px-4 py-2 border-b border-neutral-border bg-neutral-surface shrink-0">
      {/* Filter input */}
      <input
        type="search"
        aria-label="Filter team members"
        placeholder="Filter by name or role…"
        value={filterQuery}
        onChange={(e) => onFilterChange(e.target.value)}
        className="flex-1 max-w-xs text-sm border border-neutral-border rounded px-3 py-1.5
          bg-neutral-surface text-neutral-text-primary placeholder:text-neutral-text-secondary
          focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1"
      />

      {/* Enterprise extension slot */}
      <div data-slot="resource-pool-toolbar-end" />

      {/* Add button (desktop) */}
      <div className="hidden md:block">
        <button
          ref={triggerRef}
          type="button"
          onClick={onAddClick}
          aria-haspopup="dialog"
          aria-expanded={showAddCombobox}
          className="h-8 px-3 rounded border border-neutral-border text-sm font-medium
            text-neutral-text-primary bg-neutral-surface hover:bg-neutral-surface-raised
            focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1
            flex items-center gap-1.5"
        >
          <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
            <path d="M7 2v10M2 7h10" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          </svg>
          Add to project
        </button>

        {isDesktop &&
          showAddCombobox &&
          popoverStyle &&
          createPortal(
            <div
              ref={popoverRef}
              style={popoverStyle}
              className="z-40 p-2 bg-neutral-surface border border-neutral-border rounded-card shadow-pop"
            >
              <AddToRosterCombobox
                projectId={projectId}
                onSelect={onAddSelect}
                onDismiss={onAddDismiss}
              />
            </div>,
            document.body,
          )}
      </div>
    </div>
  );
}
