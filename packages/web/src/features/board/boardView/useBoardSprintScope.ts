/**
 * Board sprint scope (#429, #1141) — which sprint the phase columns are scoped
 * to, and the one-shot smart default that picks one on first load.
 *
 * Lifted out of `BoardView` for #2378. The cluster is four things that only
 * make sense together: the `?sprint=` URL param, the sprint it resolves to, the
 * seeding effect that fills it in when absent, and the closed-sprint read-only
 * flag derived from it.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { SetURLSearchParams } from 'react-router';
import { useSprints } from '@/hooks/useSprints';
import { useDefaultBoardSprint } from '@/hooks/useDefaultBoardSprint';
import { setSearchParam } from '@/hooks/useUrlSelectedId';
import { SPRINT_NONE } from '@/components/filters/shared/sharedFilters';
import type { ApiSprint } from '@/types';

export interface BoardSprintScope {
  sprints: ApiSprint[];
  /** When the sprint list was read, epoch ms. */
  sprintsAsOf?: number;
  /**
   * The raw `?sprint=` param — set even while `sprints` is still loading. With
   * `defaultInUrl: false` it is the default sprint when the URL names none.
   */
  selectedSprintId: string | null;
  selectedSprint: ApiSprint | null;
  /** Display name of the scoped sprint — undefined in Project view. */
  selectedSprintName: string | undefined;
  setSelectedSprintId: (id: string | null) => void;
  /**
   * Drop the sprint scope for this visit only — the user's remembered choice is
   * left as it was, so a change of grouping does not rewrite it.
   */
  widenToAllSprints: () => void;
  /**
   * A COMPLETED sprint board is a retrospective read: drag-to-assign is disabled
   * board-wide so a card move never back-dates scope into a closed sprint.
   *
   * Positively known only — `false` while the sprint's state is still unknown
   * (see `sprintStateUnknown`). The closed-sprint banner keys off this alone,
   * because a banner is a disclosure and a disclosure defaults to silent.
   */
  sprintClosed: boolean;
  /**
   * The URL names a sprint whose state this hook cannot yet vouch for: the
   * sprints query is still loading, or it failed and never delivered the list.
   * The board's write-lock treats this exactly like `sprintClosed` — an
   * unresolved read is "unknown", not "open", and a guard that reads it as
   * open is skipped on timing alone (#3424, the #3313 class). `false` once the
   * list resolves, and always `false` in Project view (no `?sprint=`).
   */
  sprintStateUnknown: boolean;
}

export interface BoardSprintScopeOptions {
  /**
   * Write the default sprint into the URL (the v1 Board). When false the default is only
   * applied, so `?sprint=` always means a sprint somebody picked. The shell v2 Board needs
   * that: links carry `sprint` to other views as a filter, and an automatic default must
   * not become one.
   */
  defaultInUrl?: boolean;
  /**
   * False while the board is grouped by sprint: seeding the active sprint would
   * scope the board to the one lane, hiding the other sprints and "No sprint".
   */
  seedDefault?: boolean;
}

export function useBoardSprintScope(
  projectId: string,
  searchParams: URLSearchParams,
  setSearchParams: SetURLSearchParams,
  { defaultInUrl = true, seedDefault = true }: BoardSprintScopeOptions = {},
): BoardSprintScope {
  const projectIdOrNull = projectId || null;
  const projectIdOrUndefined = projectId || undefined;

  const {
    sprints,
    isLoading: sprintsLoading,
    error: sprintsError,
    dataUpdatedAt: sprintsAsOf,
  } = useSprints(projectIdOrNull);
  const urlSprintId = searchParams.get('sprint');
  const defaultSprint = useDefaultBoardSprint(projectIdOrUndefined);
  const { resolveDefault, isLoading: defaultLoading } = defaultSprint;
  // "All tasks" leaves no trace in the URL, so remember it, per project, or the default
  // would be applied again straight away.
  const [allTasksFor, setAllTasksFor] = useState<string | null>(null);
  const appliedDefault = useMemo(
    () =>
      defaultInUrl || urlSprintId || defaultLoading || allTasksFor === projectId
        ? null
        : resolveDefault(sprints),
    [defaultInUrl, urlSprintId, defaultLoading, allTasksFor, projectId, resolveDefault, sprints],
  );
  // `none` ("in no sprint") is a filter, not a sprint the board can be scoped to. The v1 board
  // reads it as All tasks (the v2 board keeps it as a removable filter chip): a link
  // to an unsprinted task must not leave the default sprint scope, or a sprint id
  // nothing matches, hiding the card it points at.
  const noSprint = urlSprintId === SPRINT_NONE;
  // Removing that filter widens to All tasks. Falling back to the default sprint would
  // hide the very cards the filter was showing.
  useEffect(() => {
    if (noSprint) setAllTasksFor(projectId);
  }, [noSprint, projectId]);
  const selectedSprintId = noSprint ? null : (urlSprintId ?? appliedDefault);
  const selectedSprint = useMemo(
    () => sprints.find((s) => s.id === selectedSprintId) ?? null,
    [sprints, selectedSprintId],
  );
  // `sprints` is `[]` both while the query is in flight and after it failed, so
  // a scoped board on a cold mount resolves `selectedSprint` to null and would
  // read as an open, editable sprint until the list lands — BoardView never
  // calls `useSprints` itself, so this is a cold query on every mount. Only a
  // list that resolved and still lacks the id counts as "not closed"; a stale
  // list kept through a refetch error still answers, so it is not unknown.
  const sprintStateUnknown =
    selectedSprintId !== null &&
    selectedSprint === null &&
    (sprintsLoading || sprintsError != null);

  // Smart default board scope (#1141): the user's last explicit choice
  // (per-user-per-project, localStorage) or the single ACTIVE sprint. The URL
  // param always wins — `setSelectedSprintId` writes it and also persists the
  // choice so the next visit (without a shared link) restores it.
  const setSelectedSprintId = useCallback(
    (id: string | null) => {
      if (projectId) defaultSprint.persist(projectId, id);
      setAllTasksFor(id === null ? projectId : null);
      setSearchParam(setSearchParams, 'sprint', id);
    },
    [setSearchParams, defaultSprint, projectId],
  );

  // Seed the board scope once on first load when the URL carries no explicit
  // `?sprint=` (a shared link is authoritative and skips this entirely). Runs
  // after sprints + current user resolve; the ref guard keeps it one-shot so a
  // user who deliberately switches back to Project view isn't re-defaulted.
  const seededDefaultRef = useRef(false);
  useEffect(() => {
    if (!defaultInUrl || seededDefaultRef.current) return;
    if (!projectId || defaultSprint.isLoading) return;
    if (searchParams.has('sprint')) {
      seededDefaultRef.current = true;
      return;
    }
    if (sprints.length === 0) return; // wait for sprints to load before deciding
    seededDefaultRef.current = true;
    if (!seedDefault) return;
    const def = defaultSprint.resolveDefault(sprints);
    if (def) {
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          next.set('sprint', def);
          return next;
        },
        { replace: true },
      );
    }
  }, [defaultInUrl, seedDefault, projectId, defaultSprint, sprints, searchParams, setSearchParams]);

  const widenToAllSprints = useCallback(() => {
    seededDefaultRef.current = true;
    setAllTasksFor(projectId);
    setSearchParam(setSearchParams, 'sprint', null);
  }, [projectId, setSearchParams]);

  return {
    sprints,
    sprintsAsOf,
    selectedSprintId,
    selectedSprint,
    selectedSprintName: selectedSprint?.name,
    setSelectedSprintId,
    widenToAllSprints,
    sprintClosed: selectedSprint?.state === 'COMPLETED',
    sprintStateUnknown,
  };
}
