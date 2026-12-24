import { useCallback, useEffect, useRef, useState } from 'react';
import type { SetURLSearchParams } from 'react-router';
import { FilterCheck } from '@/components/filters/shared/FilterPanel';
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
 * The Board's own filters: priority band, due this week, and unassigned. The shared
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

function initialFacets(projectId: string | null, params: URLSearchParams): FacetFilters {
  const fromUrl = localPart(parseFacetsFromParams(params));
  if (paramsHaveFacets(params) || !projectId) return fromUrl;
  try {
    return localPart(deserializeFacets(localStorage.getItem(facetsStorageKey(projectId))));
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
  /** Clears the state; the caller drops the URL keys with {@link dropLocalKeys}. */
  reset: () => void;
  matches: (task: Task, now: Date) => boolean;
  /** Phrases for the PDF footer. */
  summary: string[];
}

/** Board-local filter state, restored from the last visit when the link carries none. */
export function useBoardLocalFilters(
  projectId: string | null,
  searchParams: URLSearchParams,
  setSearchParams: SetURLSearchParams,
): BoardLocalFilters {
  // Not mirrored to the URL on mount: a restored preference is not something the person
  // put in this link, and the shared filter also writes this URL on mount.
  const [facets, setFacets] = useState(() => initialFacets(projectId, searchParams));
  // Undo puts an earlier query string back; follow it.
  const inUrl = serializeFacets(localPart(parseFacetsFromParams(searchParams)));
  const lastInUrl = useRef(inUrl);
  useEffect(() => {
    if (lastInUrl.current === inUrl) return;
    lastInUrl.current = inUrl;
    const next = deserializeFacets(inUrl);
    if (activeFacetCount(next) > 0) setFacets(next);
  }, [inUrl]);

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
  const write = useCallback(
    (next: FacetFilters) => {
      store(next);
      setSearchParams(
        (prev) => {
          const params = new URLSearchParams(prev);
          // Labels are a shared key now; only the local groups are written here.
          const label = params.get('fl');
          writeFacetsToParams(params, next);
          if (label) params.set('fl', label);
          return params;
        },
        { replace: true },
      );
    },
    [store, setSearchParams],
  );
  const toggle = useCallback(
    <K extends keyof FacetFilters>(group: K, value: FacetFilters[K][number]) =>
      write(toggleFacetValue(facets, group, value)),
    [facets, write],
  );
  const matches = useCallback(
    (task: Task, now: Date) => matchesFacets(task, facets, now),
    [facets],
  );
  return {
    facets,
    count: activeFacetCount(facets),
    toggle,
    reset: () => store(EMPTY_FACETS),
    matches,
    summary: [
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
