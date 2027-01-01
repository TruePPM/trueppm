import { useCallback, useEffect, useRef, useState } from 'react';
import type { SetURLSearchParams } from 'react-router';
import { FilterCheck } from '@/components/filters/shared/FilterPanel';
import {
  OWNER_ME,
  parseSharedFilters,
  withSharedFilters,
} from '@/components/filters/shared/sharedFilters';
import { noticeDroppedFilters } from '@/components/filters/shared/useViewFilters';
import type { Task } from '@/types';
import {
  ALL_PRIORITY_BANDS,
  EMPTY_FACETS,
  PRIORITY_BAND_LABEL,
  UNASSIGNED,
  activeFacetCount,
  deserializeFacets,
  facetsStorageKey,
  matchesFacets,
  paramsHaveFacets,
  parseFacetsFromParams,
  serializeFacets,
  toggleFacetValue,
  writeFacetsToParams,
  type FacetFilters,
} from '../boardFacets';

/**
 * The Board's own filters: priority band, due this week, unassigned, and tech debt. The shared
 * vocabulary has no key for them, so they stay on the Board and are never carried.
 * They reuse the v1 facet shape, URL keys and storage slot with everything else emptied.
 */
function localPart(facets: FacetFilters): FacetFilters {
  return {
    assignees: facets.assignees.filter((v) => v === UNASSIGNED),
    priority: facets.priority,
    due: facets.due.filter((v) => v === 'this_week'),
    labels: [],
  };
}

/**
 * The Board ANDs the server's matches with its own filters, so "owner + Unassigned only"
 * and "Overdue + Due this week" could never show a card. Each pair is mutually exclusive.
 */
function sharedSide(params: URLSearchParams): { owner: string; overdue: boolean } {
  const { filters, ownerNames } = parseSharedFilters(params);
  return { owner: [...filters.owner, ...ownerNames].join(','), overdue: filters.overdue };
}

/** `facets` without the values the link's shared keys exclude. Same object when none. */
function compatible(facets: FacetFilters, params: URLSearchParams): FacetFilters {
  const { owner, overdue } = sharedSide(params);
  const dropUnassigned = owner !== '' && facets.assignees.includes(UNASSIGNED);
  const dropThisWeek = overdue && facets.due.includes('this_week');
  if (!dropUnassigned && !dropThisWeek) return facets;
  return {
    ...facets,
    assignees: dropUnassigned ? facets.assignees.filter((v) => v !== UNASSIGNED) : facets.assignees,
    due: dropThisWeek ? facets.due.filter((v) => v !== 'this_week') : facets.due,
  };
}

/** Take the excluded Board-local values out of the query string, keeping the shared half. */
function stripExcluded(params: URLSearchParams): URLSearchParams {
  const { owner, overdue } = sharedSide(params);
  const next = new URLSearchParams(params);
  const strip = (key: string, excluded: string) => {
    const kept = (next.get(key) ?? '').split(',').filter((v) => v && v.trim() !== excluded);
    if (kept.length > 0) next.set(key, kept.join(','));
    else next.delete(key);
  };
  if (owner !== '') strip('fa', UNASSIGNED);
  if (overdue) strip('fd', 'this_week');
  return next;
}

function initialFacets(projectId: string | null, params: URLSearchParams): FacetFilters {
  const fromUrl = localPart(parseFacetsFromParams(params));
  if (paramsHaveFacets(params) || !projectId) return compatible(fromUrl, params);
  try {
    const stored = localPart(deserializeFacets(localStorage.getItem(facetsStorageKey(projectId))));
    // A stored preference the link excludes is ignored, not reported and not erased.
    return compatible(stored, params);
  } catch {
    return EMPTY_FACETS;
  }
}

/** Remove the Board-local keys from a query string. */
export function dropLocalKeys(params: URLSearchParams): void {
  for (const key of ['fa', 'fp', 'fd']) params.delete(key);
}

export interface BoardLocalFilters {
  facets: FacetFilters;
  count: number;
  toggle: <K extends keyof FacetFilters>(group: K, value: FacetFilters[K][number]) => void;
  /**
   * Clears the state and returns how to put it back, storage included. The caller drops
   * the URL keys with {@link dropLocalKeys}.
   */
  reset: () => () => void;
  matches: (task: Task, now: Date) => boolean;
  /** Tech-debt cards only. Kept for the visit, as on the older board; not in the link. */
  techDebt: boolean;
  toggleTechDebt: () => void;
  /** Phrases for the PDF footer. */
  summary: string[];
}

/** Board-local filter state, restored from the last visit when the link carries none. */
export function useBoardLocalFilters(
  projectId: string | null,
  searchParams: URLSearchParams,
  setSearchParams: SetURLSearchParams,
  /** Picking "Unassigned only" removed Mine from the shared filters. */
  onDropMine?: () => void,
): BoardLocalFilters {
  // Not mirrored to the URL on mount: a restored preference is not something the person
  // put in this link, and the shared filter also writes this URL on mount.
  const [facets, setFacets] = useState(() => initialFacets(projectId, searchParams));
  const [techDebt, setTechDebt] = useState(false);
  // Undo puts an earlier query string back; follow it.
  const inUrl = serializeFacets(localPart(parseFacetsFromParams(searchParams)));
  // Null until the opening link has been looked at.
  const lastInUrl = useRef<string | null>(null);
  useEffect(() => {
    const fromLink = lastInUrl.current !== inUrl;
    const opening = lastInUrl.current === null;
    lastInUrl.current = inUrl;
    const inLink = deserializeFacets(inUrl);
    const usable = compatible(inLink, searchParams);
    if (fromLink && !opening && activeFacetCount(usable) > 0) setFacets(usable);
    if (usable === inLink) return;
    // Both halves of a pair arrived together: a link, so say what was dropped. When only
    // the shared half changed, the person picked it here and nothing needs saying.
    if (fromLink) noticeDroppedFilters(activeFacetCount(inLink) - activeFacetCount(usable));
    // May lose to the shared filter's own rewrite; this runs again on the next URL.
    setSearchParams(stripExcluded, { replace: true });
  }, [inUrl, searchParams, setSearchParams]);

  const store = useCallback(
    (next: FacetFilters) => {
      setFacets(next);
      if (!projectId) return;
      try {
        localStorage.setItem(facetsStorageKey(projectId), serializeFacets(next));
      } catch {
        /* best-effort persistence */
      }
    },
    [projectId],
  );
  // A shared owner or Overdue picked after mount clears its Board-local opposite. Keyed on
  // the shared side alone, so a Board toggle whose URL write is still pending is left be.
  const shared = sharedSide(searchParams);
  const sharedSig = `${shared.owner}|${String(shared.overdue)}`;
  const lastSharedSig = useRef(sharedSig);
  useEffect(() => {
    if (lastSharedSig.current === sharedSig) return;
    lastSharedSig.current = sharedSig;
    const next = compatible(facets, searchParams);
    if (next !== facets) store(next);
  }, [sharedSig, facets, searchParams, store]);

  const write = useCallback(
    (next: FacetFilters) => {
      store(next);
      setSearchParams(
        (prev) => {
          let params = new URLSearchParams(prev);
          // Picking Unassigned or Due this week clears its shared opposite.
          const dropOwner = next.assignees.includes(UNASSIGNED);
          const dropOverdue = next.due.includes('this_week');
          const picked = sharedSide(params);
          if ((dropOwner && picked.owner !== '') || (dropOverdue && picked.overdue)) {
            const { filters } = parseSharedFilters(params);
            if (dropOwner && filters.owner.includes(OWNER_ME)) onDropMine?.();
            params = withSharedFilters(params, {
              ...filters,
              owner: dropOwner ? [] : filters.owner,
              overdue: dropOverdue ? false : filters.overdue,
            });
          }
          // Labels are a shared key now; only the local groups are written here.
          const label = params.get('fl');
          writeFacetsToParams(params, next);
          if (label) params.set('fl', label);
          return params;
        },
        { replace: true },
      );
    },
    [store, setSearchParams, onDropMine],
  );
  const toggle = useCallback(
    <K extends keyof FacetFilters>(group: K, value: FacetFilters[K][number]) =>
      write(toggleFacetValue(facets, group, value)),
    [facets, write],
  );
  const matches = useCallback(
    (task: Task, now: Date) =>
      (!techDebt || task.taskType === 'tech_debt') && matchesFacets(task, facets, now),
    [facets, techDebt],
  );
  return {
    facets,
    count: activeFacetCount(facets) + Number(techDebt),
    toggle,
    reset: () => {
      // What the returned undo puts back.
      const beforeReset = { facets, techDebt };
      store(EMPTY_FACETS);
      setTechDebt(false);
      return () => {
        store(beforeReset.facets);
        setTechDebt(beforeReset.techDebt);
      };
    },
    matches,
    techDebt,
    toggleTechDebt: () => setTechDebt((v) => !v),
    summary: [
      ...(techDebt ? ['Tech debt'] : []),
      ...(facets.assignees.length > 0 ? ['Unassigned'] : []),
      ...(facets.due.length > 0 ? ['Due this week'] : []),
      ...(facets.priority.length > 0
        ? [`Priority: ${facets.priority.map((b) => PRIORITY_BAND_LABEL[b]).join(', ')}`]
        : []),
    ],
  };
}

/** The Board's toggles for the filter panel's "This view only" section. */
export function BoardLocalFilterRows({ local }: { local: BoardLocalFilters }) {
  const { facets, toggle } = local;
  return (
    <>
      <FilterCheck
        checked={facets.assignees.includes(UNASSIGNED)}
        onChange={() => toggle('assignees', UNASSIGNED)}
      >
        Unassigned only
      </FilterCheck>
      <FilterCheck
        checked={facets.due.includes('this_week')}
        onChange={() => toggle('due', 'this_week')}
      >
        Due this week
      </FilterCheck>
      <FilterCheck checked={local.techDebt} onChange={local.toggleTechDebt}>
        Tech debt only
      </FilterCheck>
      {ALL_PRIORITY_BANDS.map((band) => (
        <FilterCheck
          key={band}
          checked={facets.priority.includes(band)}
          onChange={() => toggle('priority', band)}
        >
          Priority: {PRIORITY_BAND_LABEL[band]}
        </FilterCheck>
      ))}
    </>
  );
}
