/**
 * The Directory: the org-level resource catalog page (issue #155).
 *
 * Two-pane on desktop (≥ md): list left, detail right.
 * Single-column on mobile: list → push to detail.
 *
 * Route: /resources
 */
import { useState, useEffect, useRef } from 'react';
import { useSearchParams } from 'react-router';
import { isAxiosError } from 'axios';
import { useResource, useResources } from '@/hooks/useResources';
import { useCurrentUser } from '@/hooks/useCurrentUser';
import { WORKSPACE_ADMIN_ROLE } from '@/hooks/useIsWorkspaceAdmin';
import { ResourceList, ResourceListSkeleton } from './ResourceList';
import { ResourceDetailPanel } from './ResourceDetailPanel';

// Selection is intentionally preserved on both transitions — the detail panel
// renders the deactivated/restored state in place. Module scope: neither closes
// over component state, so re-creating them per render bought nothing (S7721).
function handleDeactivated() {
  // Keep selected — the panel shows the deactivated state
}

function handleRestored() {
  // Keep selected — panel shows restored state
}

export function ResourcesPage() {
  // Seed the search box from `?q=` so the command palette's people tier can
  // deep-link here pre-filtered to a name (ADR-0401/#1940). Read once on mount —
  // the field is user-owned thereafter.
  const [searchParams, setSearchParams] = useSearchParams();
  const [search, setSearch] = useState(() => searchParams.get('q') ?? '');
  const [showDeactivated, setShowDeactivated] = useState(false);
  // Fails closed while /auth/me is loading or absent, matching the server's floor.
  const { user } = useCurrentUser();
  const canManageCatalog = (user?.workspace_role ?? -1) >= WORKSPACE_ADMIN_ROLE;
  const canSeeDeactivated = (user?.workspace_role ?? -1) >= WORKSPACE_ADMIN_ROLE;
  const [selectedId, setSelectedId] = useState<string | null>(
    () => searchParams.get('person') || null,
  );
  const [mode, setMode] = useState<'view' | 'create'>('view');
  // An incoming `?person=` opens the detail on mobile too; a plain load shows the list.
  const [mobileShowDetail, setMobileShowDetail] = useState(() => !!searchParams.get('person'));
  // A selected person absent from the loaded list, fetched by id.
  const [linkedId, setLinkedId] = useState<string | null>(null);
  const linked = useResource(linkedId);

  const {
    data: resources = [],
    count,
    isLoading,
    error,
  } = useResources({ search, includeDeleted: showDeactivated });

  // One-shot: auto-selection happens only when the list first arrives. Later list
  // changes (a search that excludes the person, "Show deactivated" turned off) must not
  // silently reselect someone else.
  const initialResolvedRef = useRef(false);
  // The incoming `?person=`, until it is seen in the list. Only this id may trigger the
  // 404 fallback below: the detail endpoint also 404s for someone deactivated in this
  // session, and that must not move the selection.
  const incomingIdRef = useRef(selectedId);

  // On initial load, select the first row when the URL names nobody. A selection absent
  // from the list may just be beyond the first page (a link, a new person, a narrowing
  // search), so it is looked up by id. Neither path writes the param: a plain load
  // followed by a reload must still be a plain load.
  useEffect(() => {
    if (mode !== 'view' || isLoading) return;
    if (!initialResolvedRef.current && resources.length > 0) {
      initialResolvedRef.current = true;
      if (selectedId === null) setSelectedId(resources[0].id);
    }
    if (selectedId === null) return;
    if (!resources.some((r) => r.id === selectedId)) setLinkedId(selectedId);
    else if (incomingIdRef.current === selectedId) incomingIdRef.current = null;
  }, [resources, selectedId, mode, isLoading]);

  // Only a 404 means the link is stale (any other failure keeps it for a reload). Drop
  // the param so that, on initial load, the URL does not name someone who does not exist.
  const linkedNotFound =
    !linked.data && isAxiosError(linked.error) && linked.error.response?.status === 404;
  useEffect(() => {
    if (!linkedNotFound || mode !== 'view' || selectedId !== linkedId) return;
    if (incomingIdRef.current !== linkedId) return;
    setLinkedId(null);
    setSelectedId(resources[0]?.id ?? null);
    writePerson(null);
    setMobileShowDetail(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- writePerson only wraps setSearchParams
  }, [linkedNotFound, linkedId, selectedId, mode, resources]);

  const selectedResource =
    resources.find((r) => r.id === selectedId) ??
    (selectedId !== null && selectedId === linkedId ? (linked.data ?? null) : null);

  // Selection lives in the URL (`?person=`) so a person is linkable and survives
  // reload. `replace` keeps Back from stepping through every row click.
  function writePerson(id: string | null) {
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (id) next.set('person', id);
        else next.delete('person');
        return next;
      },
      { replace: true },
    );
  }

  function handleSelect(id: string) {
    setSelectedId(id);
    writePerson(id);
    setMode('view');
    setMobileShowDetail(true);
  }

  function handleAddClick() {
    setSelectedId(null);
    writePerson(null);
    setMode('create');
    setMobileShowDetail(true);
  }

  function handleCreated(id: string) {
    setSelectedId(id);
    writePerson(id);
    setMode('view');
  }

  // "Add resource" cleared the selection; the one-shot auto-select will not run
  // again, so cancel restores the first row here (without writing the param, like
  // any auto-select).
  function handleCreateCancel() {
    const first = resources[0]?.id ?? null;
    setSelectedId(first);
    setMode('view');
    setMobileShowDetail(false);
  }

  const showDetail = mode === 'create' || selectedResource !== null;

  return (
    <div className="flex flex-col h-full bg-app-canvas">
      {/* Toolbar */}
      <div className="shrink-0 border-b border-neutral-border px-4 py-2 flex items-center gap-3 flex-wrap">
        <div className="flex-1 min-w-[160px]">
          <label htmlFor="resource-search" className="sr-only">
            Search the Directory
          </label>
          <input
            id="resource-search"
            type="search"
            placeholder="Search the Directory…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="w-full h-11 md:h-7 px-2.5 rounded border border-neutral-border text-xs text-neutral-text-primary placeholder-neutral-text-disabled
              bg-neutral-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-0"
          />
        </div>

        {/*
          `?include_deleted=true` is honored only for workspace Admins (#1374, raised
          in #3569) and is *silently ignored* for everyone else — deliberately, since
          a 403 would itself confirm the caller's tier. That makes an always-visible
          toggle a dead control: flip it, nothing happens, no explanation. Render it
          only for callers the server will actually honor it for.
        */}
        {canSeeDeactivated && (
          <label className="flex items-center gap-2 min-h-11 md:min-h-0 text-xs text-neutral-text-secondary cursor-pointer select-none">
            <input
              type="checkbox"
              role="switch"
              aria-label="Show deactivated resources"
              checked={showDeactivated}
              onChange={(e) => setShowDeactivated(e.target.checked)}
              className="w-3.5 h-3.5 rounded accent-brand-primary"
            />
            Show deactivated
          </label>
        )}

        {/* Slot: resources_page.toolbar_end — Enterprise injects sync button here */}
        <div data-slot="resources_page.toolbar_end" />

        {canManageCatalog && (
          <button
            type="button"
            onClick={handleAddClick}
            /* Standalone trigger button: focus: not focus-visible: — Firefox/Safari skip
             :focus-visible on pointer focus (rule 214). The search input above keeps focus-visible:. */
            className="shrink-0 min-h-11 md:min-h-7 px-3 rounded text-xs bg-brand-primary text-neutral-text-inverse hover:bg-brand-primary/90
            focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1"
          >
            + Add resource
          </button>
        )}
      </div>

      {/* Body — two-pane on md+ */}
      <div className="flex-1 flex overflow-hidden">
        {/* List pane — hidden on mobile when showing detail */}
        <div
          className={[
            'flex-shrink-0 border-r border-neutral-border overflow-y-auto',
            'w-full md:w-[420px] lg:w-[480px]',
            mobileShowDetail ? 'hidden md:flex md:flex-col' : 'flex flex-col',
          ].join(' ')}
        >
          {isLoading ? (
            <ResourceListSkeleton />
          ) : error ? (
            <div role="alert" className="px-4 py-3 text-xs text-semantic-critical">
              Couldn&apos;t load the Directory.{' '}
              <button type="button" className="underline" onClick={() => window.location.reload()}>
                Retry
              </button>
            </div>
          ) : resources.length === 0 && !search ? (
            <EmptyState onAdd={canManageCatalog ? handleAddClick : undefined} />
          ) : (
            <>
              <ResourceList resources={resources} selectedId={selectedId} onSelect={handleSelect} />
              {count !== undefined && count > resources.length && (
                <p role="status" className="px-3 py-2 text-xs text-neutral-text-secondary">
                  Showing {resources.length} of {count} resources. Search to narrow the list.
                </p>
              )}
            </>
          )}
        </div>

        {/* Detail pane */}
        <div
          className={[
            'flex-1 overflow-hidden',
            mobileShowDetail ? 'flex flex-col' : 'hidden md:flex md:flex-col',
          ].join(' ')}
        >
          {/* Mobile back button */}
          <div className="md:hidden shrink-0 border-b border-neutral-border px-3 py-2">
            <button
              type="button"
              onClick={() => setMobileShowDetail(false)}
              className="flex items-center gap-1 text-xs text-neutral-text-secondary
                focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1 rounded"
            >
              <svg
                width="14"
                height="14"
                viewBox="0 0 14 14"
                fill="currentColor"
                aria-hidden="true"
              >
                <path
                  d="M9 11L5 7l4-4"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  fill="none"
                />
              </svg>
              Directory
            </button>
          </div>

          {showDetail ? (
            mode === 'create' ? (
              <ResourceDetailPanel
                mode="create"
                onCreated={handleCreated}
                onCancel={handleCreateCancel}
              />
            ) : selectedResource ? (
              <ResourceDetailPanel
                mode="view"
                resource={selectedResource}
                onDeactivated={handleDeactivated}
                onRestored={handleRestored}
              />
            ) : null
          ) : (
            <div className="flex-1 flex items-center justify-center">
              <p className="text-sm text-neutral-text-secondary">
                Select a resource to view details.
              </p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function EmptyState({ onAdd }: { onAdd?: () => void }) {
  return (
    <div className="flex-1 flex flex-col items-center justify-center gap-3 p-8 text-center">
      <p className="text-sm font-medium text-neutral-text-primary">The Directory is empty</p>
      <p className="text-xs text-neutral-text-secondary max-w-xs">
        {onAdd
          ? 'Add the people, agents, machines and crews that take work so they can be assigned to tasks.'
          : 'Ask a workspace Admin to add the people on your team.'}
      </p>
      {onAdd && (
        <button
          type="button"
          onClick={onAdd}
          className="mt-1 h-8 px-4 rounded text-xs bg-brand-primary text-neutral-text-inverse hover:bg-brand-primary/90
          focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1"
        >
          + Add your first resource
        </button>
      )}
    </div>
  );
}
