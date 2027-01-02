/**
 * Fetches and mutates the per-project board saved views (issue issue 191).
 * Translates API snake_case config keys to camelCase for consumers.
 */
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import type { EvmMode } from '@/features/board/BoardCard';
import {
  EMPTY_FACETS,
  type FacetFilters,
  type PriorityBand,
  type DueWindow,
} from '@/features/board/boardFacets';
import { boardSavedViewsKey } from '@/hooks/boardSavedViewsKey';
import { SURFACE_BOARD_SAVED_VIEW, migratePayload } from '@/lib/schemaMigrations';

// Sortable fields available on the board toolbar.
export type BoardSortKey = 'priority' | 'start_date' | 'percent_complete';

/**
 * Serializable board view state — the subset of BoardView toolbar state that
 * is saved as a named view and applied from built-in presets.
 */
export interface BoardViewConfig {
  sort: BoardSortKey;
  showWip: boolean;
  showColTints: boolean;
  evmMode: EvmMode;
  showCost: boolean;
  riskLinkedOnly: boolean;
  /** Only tasks assigned to the current user. Requires /me endpoint; currently advisory. */
  assigneeFilter?: 'me' | null;
  /** Only tasks where isCritical === true. */
  cpOnly?: boolean;
  /** Only tasks with finish within N calendar days. */
  dueSoonDays?: number | null;
  /**
   * Board filter-bar facets (assignee/priority/due-window; issue 1091/1918).
   * Persisted into `config.filter_*` on the wire so a saved view carries its
   * filter state instead of leaving it stranded in the URL/localStorage.
   */
  filters?: FacetFilters;
}

export interface BoardSavedView {
  id: string;
  name: string;
  /** The part the classic Board understands. */
  config: BoardViewConfig;
  /** Everything that was saved, for the views that share saved views. */
  saved: ApiViewConfig;
  /** Shape version of config (ADR-0086); upgraded on read via the migration registry. */
  schemaVersion: number;
  /** Creator's integer user PK; compare to the current user with `isSameUser`. */
  createdBy: number | null;
  serverVersion: number;
  createdAt: string;
  updatedAt: string;
}

/** The project views that offer saved views (ADR-1795). */
export type SavedViewHome = 'board' | 'grid' | 'schedule' | 'backlog';

/** A saved view's `config` as the API sends it (schema version 4). */
export interface ApiViewConfig {
  sort: BoardSortKey;
  show_wip: boolean;
  show_col_tints: boolean;
  evm_mode: EvmMode;
  show_cost: boolean;
  risk_linked_only: boolean;
  filter_assignees?: string[];
  filter_priority?: string[];
  filter_due?: string[];
  filter_labels?: string[];
  home_view?: SavedViewHome;
  filter_q?: string;
  filter_status?: string[];
  filter_governance?: string[];
  filter_sprint?: string | null;
  filter_epic?: string | null;
  filter_critical?: boolean;
  filter_blocked?: boolean;
  filter_leaf?: boolean;
  filter_readiness?: string[];
  filter_unestimated?: boolean;
}

interface ApiSavedView {
  id: string;
  name: string;
  config: ApiViewConfig;
  schema_version?: number;
  created_by: number | null;
  server_version: number;
  created_at: string;
  updated_at: string;
}

function fromApi(v: ApiSavedView): BoardSavedView {
  // Dispatch the incoming config through the forward-migration registry
  // (ADR-0086). The API already upgrades on read, so this is a no-op in
  // practice — but it is the single read path per the mirrored-registry
  // contract and it covers any future web-only persisted board state.
  const { payload, version } = migratePayload(
    SURFACE_BOARD_SAVED_VIEW,
    v.config as unknown as Record<string, unknown>,
    v.schema_version,
  );
  const c = payload as unknown as ApiViewConfig;
  return {
    id: v.id,
    name: v.name,
    config: {
      sort: c.sort,
      showWip: c.show_wip,
      showColTints: c.show_col_tints,
      evmMode: c.evm_mode,
      showCost: c.show_cost,
      riskLinkedOnly: c.risk_linked_only,
      filters: {
        assignees: c.filter_assignees ?? [],
        priority: (c.filter_priority ?? []) as PriorityBand[],
        due: (c.filter_due ?? []) as DueWindow[],
        // A view saved before #2385 has no `filter_labels` key at all (the v2→v3
        // migration backfills it, but the `??` keeps a hand-rolled or offline
        // payload from producing `undefined` and blowing up the facet).
        labels: c.filter_labels ?? [],
      },
    },
    saved: c,
    schemaVersion: version,
    createdBy: v.created_by,
    serverVersion: v.server_version,
    createdAt: v.created_at,
    updatedAt: v.updated_at,
  };
}

function toApiConfig(config: BoardViewConfig): ApiViewConfig {
  const filters = config.filters ?? EMPTY_FACETS;
  return {
    sort: config.sort,
    show_wip: config.showWip,
    show_col_tints: config.showColTints,
    evm_mode: config.evmMode,
    show_cost: config.showCost,
    risk_linked_only: config.riskLinkedOnly,
    filter_assignees: filters.assignees,
    filter_priority: filters.priority,
    filter_due: filters.due,
    filter_labels: filters.labels,
  };
}

/** A project's saved views. Pass `enabled: false` until something needs the list. */
export function useBoardSavedViews(projectId: string | null, { enabled = true } = {}) {
  const qc = useQueryClient();
  const key = boardSavedViewsKey(projectId);

  const { data, isLoading, isError, refetch } = useQuery<BoardSavedView[]>({
    queryKey: key,
    enabled: enabled && !!projectId,
    queryFn: async () => {
      const res = await apiClient.get<ApiSavedView[]>(`/projects/${projectId}/board-views/`);
      return res.data.map(fromApi);
    },
  });

  const create = useMutation({
    mutationFn: async (
      view: { name: string } & ({ config: BoardViewConfig } | { saved: ApiViewConfig }),
    ) => {
      const res = await apiClient.post<ApiSavedView>(`/projects/${projectId}/board-views/`, {
        name: view.name,
        config: 'saved' in view ? view.saved : toApiConfig(view.config),
      });
      return fromApi(res.data);
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: key }),
  });

  const update = useMutation({
    mutationFn: async ({
      id,
      name,
      config,
    }: {
      id: string;
      name?: string;
      config?: BoardViewConfig;
    }) => {
      const body: Record<string, unknown> = {};
      if (name !== undefined) body.name = name;
      if (config !== undefined) body.config = toApiConfig(config);
      const res = await apiClient.patch<ApiSavedView>(
        `/projects/${projectId}/board-views/${id}/`,
        body,
      );
      return fromApi(res.data);
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: key }),
  });

  const remove = useMutation({
    mutationFn: async (id: string) => {
      await apiClient.delete(`/projects/${projectId}/board-views/${id}/`);
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: key }),
  });

  return {
    views: data ?? [],
    /** False until the list has been read, so "not found" is never said too early. */
    isLoaded: data !== undefined,
    isLoading,
    isError,
    refetch,
    create,
    update,
    remove,
  };
}
