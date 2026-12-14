import { useCallback, useEffect, useRef, useState } from 'react';
import type { SetURLSearchParams } from 'react-router';
import {
  EMPTY_FACETS,
  deserializeFacets,
  facetsStorageKey,
  isFacetsActive,
  paramsHaveFacets,
  parseFacetsFromParams,
  serializeFacets,
  writeFacetsToParams,
  type FacetFilters,
} from './boardFacets';

/**
 * Board facet filter state (issue 1091, ADR-0199), shared by both boards so a
 * filter set on one survives a switch to the other. URL params (fa/fp/fd/fl) are
 * the shareable source of truth; localStorage per project seeds them once on first
 * mount when the URL carries no facet params (a shared link is authoritative).
 */
export function useBoardFacets(
  projectId: string | null | undefined,
  searchParams: URLSearchParams,
  setSearchParams: SetURLSearchParams,
) {
  const [facetFilters, setFacetFilters] = useState<FacetFilters>(() =>
    parseFacetsFromParams(searchParams),
  );
  const facetSeededRef = useRef(false);
  useEffect(() => {
    if (facetSeededRef.current) return;
    if (!projectId) return;
    facetSeededRef.current = true;
    // A URL that already carries facets wins — never override a shared link.
    if (paramsHaveFacets(searchParams)) return;
    let stored: FacetFilters = EMPTY_FACETS;
    try {
      stored = deserializeFacets(localStorage.getItem(facetsStorageKey(projectId)));
    } catch {
      /* localStorage unavailable — start empty */
    }
    if (isFacetsActive(stored)) {
      setFacetFilters(stored);
      setSearchParams(
        (prev: URLSearchParams) => {
          const next = new URLSearchParams(prev);
          writeFacetsToParams(next, stored);
          return next;
        },
        { replace: true },
      );
    }
  }, [projectId, searchParams, setSearchParams]);

  // Single writer for facet changes: pushes to both the URL (shareable) and
  // per-project localStorage (persistence). One path so the two never diverge.
  const onFacetsChange = useCallback(
    (next: FacetFilters) => {
      setFacetFilters(next);
      setSearchParams(
        (prev: URLSearchParams) => {
          const params = new URLSearchParams(prev);
          writeFacetsToParams(params, next);
          return params;
        },
        { replace: true },
      );
      if (projectId) {
        try {
          localStorage.setItem(facetsStorageKey(projectId), serializeFacets(next));
        } catch {
          /* best-effort persistence */
        }
      }
    },
    [setSearchParams, projectId],
  );

  return { facetFilters, onFacetsChange };
}
