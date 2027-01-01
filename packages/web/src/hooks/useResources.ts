/**
 * Hooks for the org-level resource catalog (issue #155).
 *
 * Resources are org-scoped — not filtered by project. Any authenticated user
 * may read; catalog writes require the stored workspace ADMIN role on the API (#3583).
 */
import { useMutation, useQuery, useQueryClient, queryOptions } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import type { ResourceSkill } from '@/types';
import type { ResourceKind, ResourceTaskKind, ReviewLimit, UsageCeilingUnit } from '@/api/types';
import type { ProfileBody } from '@/features/resources/resourceKind';

// ---------------------------------------------------------------------------
// API shape (snake_case from backend)
// ---------------------------------------------------------------------------

interface ApiResourceSkill {
  id: string;
  resource: string;
  skill: string;
  skill_name: string;
  proficiency: 1 | 2 | 3;
}

interface ApiResource {
  id: string;
  server_version: number;
  name: string;
  /**
   * Omitted entirely (not nulled) unless the caller holds workspace ADMIN or is the
   * resource's own user — the server drops the key to prevent org-wide address
   * harvest (#891, raised to the workspace-ADMIN gate in #3569). `undefined`
   * therefore means "you may not see this", never "this person has no address".
   */
  email?: string;
  job_role: string;
  calendar: string | null;
  max_units: string;
  is_deleted?: boolean;
  /**
   * Integer id of the linked user account, or null when unlinked (#5237). Omitted
   * unless the caller holds workspace ADMIN; set only through `link-user/`.
   */
  user?: number | null;
  /**
   * Hourly rate as a decimal string, or null when unrated. Omitted unless the caller
   * may see rates: a workspace Admin or a Rate editor (ADR-1462).
   */
  cost_rate?: string | null;
  resource_kind?: ResourceKind;
  throughput?: string | null;
  concurrency?: number | null;
  review_hours_per_day?: string | null;
  review_minutes_per_unit?: string | null;
  /** Omitted unless the caller may read it (workspace Admin or the reviewer). */
  reviewer?: string | null;
  reviewer_name?: string | null;
  /** Omitted unless the caller is a workspace Admin in a session. */
  agent?: string | null;
  agent_name?: string | null;
  usage_ceiling?: number | null;
  usage_ceiling_unit?: UsageCeilingUnit | null;
  review?: ReviewLimit | null;
  task_kinds?: ResourceTaskKind[];
  skills: ApiResourceSkill[];
}

interface ApiPaginatedResponse<T> {
  count: number;
  next: string | null;
  previous: string | null;
  results: T[];
}

// ---------------------------------------------------------------------------
// Domain type
// ---------------------------------------------------------------------------

export interface OrgResource {
  id: string;
  name: string;
  /** Undefined when the server withheld it — see `ApiResource.email`. */
  email?: string;
  jobRole: string;
  calendarId: string | null;
  maxUnits: number;
  isDeleted: boolean;
  /**
   * Linked account id (#5237): `null` = unlinked, `undefined` = withheld (caller is
   * not a workspace Admin). Compare with `isSameUser`, never `===`.
   */
  linkedUserId?: number | null;
  /** `null` = no rate; `undefined` = withheld, so show no rate field at all. */
  costRate?: string | null;
  /** Absent only on a payload that predates the field; read it as a person. */
  kind?: ResourceKind;
  throughput?: string | null;
  concurrency?: number | null;
  reviewHoursPerDay?: string | null;
  reviewMinutesPerUnit?: string | null;
  /** `null` = none; `undefined` = not shown to this caller. Same for `agentId`. */
  reviewerId?: string | null;
  reviewerName?: string | null;
  agentId?: string | null;
  agentName?: string | null;
  usageCeiling?: number | null;
  usageCeilingUnit?: UsageCeilingUnit | null;
  review?: ReviewLimit | null;
  taskKinds?: ResourceTaskKind[];
  skills: ResourceSkill[];
}

function mapSkill(s: ApiResourceSkill): ResourceSkill {
  return {
    id: s.id,
    resourceId: s.resource,
    skillId: s.skill,
    skill: { id: s.skill, name: s.skill_name, normalizedName: '', category: '' },
    proficiency: s.proficiency,
  };
}

function mapResource(r: ApiResource): OrgResource {
  return {
    id: r.id,
    name: r.name,
    email: r.email,
    jobRole: r.job_role,
    calendarId: r.calendar,
    maxUnits: Number.parseFloat(r.max_units),
    isDeleted: r.is_deleted ?? false,
    linkedUserId: r.user,
    costRate: r.cost_rate,
    kind: r.resource_kind ?? 'person',
    throughput: r.throughput,
    concurrency: r.concurrency,
    reviewHoursPerDay: r.review_hours_per_day,
    reviewMinutesPerUnit: r.review_minutes_per_unit,
    reviewerId: r.reviewer,
    reviewerName: r.reviewer_name,
    agentId: r.agent,
    agentName: r.agent_name,
    usageCeiling: r.usage_ceiling,
    usageCeilingUnit: r.usage_ceiling_unit,
    review: r.review,
    taskKinds: r.task_kinds,
    skills: r.skills.map(mapSkill),
  };
}

// ---------------------------------------------------------------------------
// useResources — GET /api/v1/resources/
// ---------------------------------------------------------------------------

interface UseResourcesParams {
  search?: string;
  includeDeleted?: boolean;
  kind?: ResourceKind;
}

/**
 * The read behind {@link useResources}; the defaults are the Directory's first read.
 * Shared by the page's hook and the intent prefetch so the key and params cannot
 * drift apart: a prefetch under another key adds a request and saves nothing.
 */
export function resourcesQueryOptions({
  search = '',
  includeDeleted = false,
  kind,
}: UseResourcesParams = {}) {
  return queryOptions({
    // `kind` joins the key only when set, so the default read's key is unchanged.
    queryKey: ['org-resources', { search, includeDeleted, ...(kind && { kind }) }],
    queryFn: async () => {
      const params = new URLSearchParams();
      if (search) params.set('search', search);
      if (includeDeleted) params.set('include_deleted', 'true');
      if (kind) params.set('resource_kind', kind);
      params.set('page_size', '200');
      const res = await apiClient.get<ApiPaginatedResponse<ApiResource>>(
        `/resources/?${params.toString()}`,
      );
      return { resources: res.data.results.map(mapResource), count: res.data.count };
    },
  });
}

export function useResources({
  search = '',
  includeDeleted = false,
  kind,
}: UseResourcesParams = {}) {
  const query = useQuery(resourcesQueryOptions({ search, includeDeleted, kind }));
  // `count` is the server's total; the page returned can be shorter (the server caps
  // `page_size` at 200), so callers surface "N of M" when they differ.
  return { ...query, data: query.data?.resources, count: query.data?.count };
}

/**
 * Every live person in the catalog, for a picker: one page stops at 200 and would drop
 * the rest without saying so. The key shares the `org-resources` prefix, so a catalog
 * write refreshes it.
 */
export function useAllPeople() {
  return useQuery({
    queryKey: ['org-resources', 'all-people'],
    queryFn: async () => {
      const people: OrgResource[] = [];
      for (let page = 1; ; page += 1) {
        const res = await apiClient.get<ApiPaginatedResponse<ApiResource>>(
          `/resources/?resource_kind=person&page_size=200&page=${page}`,
        );
        people.push(...res.data.results.map(mapResource));
        if (!res.data.next) return people;
      }
    },
  });
}

// ---------------------------------------------------------------------------
// useResource — GET /api/v1/resources/{id}/
// ---------------------------------------------------------------------------

export function useResource(id: string | null) {
  return useQuery({
    queryKey: ['org-resource', id],
    queryFn: async () => {
      const res = await apiClient.get<ApiResource>(`/resources/${id}/`);
      return mapResource(res.data);
    },
    enabled: !!id,
  });
}

// ---------------------------------------------------------------------------
// useCreateResource — POST /api/v1/resources/
// ---------------------------------------------------------------------------

/**
 * Stands in for a calendar id: the server's calendar with no days off, which it creates
 * when the workspace has none yet (`calendar_preset`).
 */
export const ALWAYS_ON = 'always_on';

function calendarBody(calendarId: string | null): Record<string, string | null> {
  return calendarId === ALWAYS_ON ? { calendar_preset: ALWAYS_ON } : { calendar: calendarId };
}

export interface CreateResourcePayload {
  name: string;
  email?: string;
  jobRole?: string;
  maxUnits?: number;
  calendarId?: string | null;
  kind?: ResourceKind;
  /** Non-person keys; `concurrency` replaces `max_units`. */
  profile?: ProfileBody;
}

/** The create body, shared with the preview so both send the server the same thing. */
export function createBody(payload: CreateResourcePayload): Record<string, unknown> {
  return {
    name: payload.name,
    email: payload.email ?? '',
    job_role: payload.jobRole ?? '',
    ...(payload.kind && payload.kind !== 'person'
      ? { resource_kind: payload.kind, ...payload.profile }
      : { max_units: payload.maxUnits ?? 1.0 }),
    ...(payload.calendarId && calendarBody(payload.calendarId)),
  };
}

export function useCreateResource() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (payload: CreateResourcePayload) => {
      const res = await apiClient.post<ApiResource>('/resources/', createBody(payload));
      return mapResource(res.data);
    },
    onSuccess: (created, { calendarId }) => {
      if (calendarId === ALWAYS_ON) {
        void queryClient.invalidateQueries({ queryKey: ['calendars'] });
      }
      // The new person may sort past the loaded page; the page renders them from here.
      queryClient.setQueryData(['org-resource', created.id], created);
      void queryClient.invalidateQueries({ queryKey: ['org-resources'] });
      void queryClient.invalidateQueries({ queryKey: ['resource-rates'] });
    },
  });
}

// ---------------------------------------------------------------------------
// useUpdateResource — PATCH /api/v1/resources/{id}/
// ---------------------------------------------------------------------------

export interface UpdateResourcePayload {
  id: string;
  name?: string;
  email?: string;
  jobRole?: string;
  maxUnits?: number;
  calendarId?: string | null;
  profile?: ProfileBody;
}

export function useUpdateResource() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, ...payload }: UpdateResourcePayload) => {
      const body: Record<string, unknown> = {};
      if (payload.name !== undefined) body.name = payload.name;
      if (payload.email !== undefined) body.email = payload.email;
      if (payload.jobRole !== undefined) body.job_role = payload.jobRole;
      if (payload.maxUnits !== undefined) body.max_units = payload.maxUnits;
      if (payload.calendarId !== undefined) Object.assign(body, calendarBody(payload.calendarId));
      Object.assign(body, payload.profile);
      const res = await apiClient.patch<ApiResource>(`/resources/${id}/`, body);
      return mapResource(res.data);
    },
    onSuccess: (updated, { calendarId }) => {
      if (calendarId === ALWAYS_ON) {
        void queryClient.invalidateQueries({ queryKey: ['calendars'] });
      }
      queryClient.setQueryData(['org-resource', updated.id], updated);
      void queryClient.invalidateQueries({ queryKey: ['org-resources'] });
      void queryClient.invalidateQueries({ queryKey: ['resource-rates'] });
    },
  });
}

// ---------------------------------------------------------------------------
// useDeactivateResource — DELETE /api/v1/resources/{id}/
// ---------------------------------------------------------------------------

export function useDeactivateResource() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      await apiClient.delete(`/resources/${id}/`);
      return id;
    },
    onSuccess: (id) => {
      // A person opened by link from beyond the first page is rendered from this
      // entry, and the detail endpoint 404s once deactivated — patch, don't refetch.
      queryClient.setQueryData<OrgResource>(['org-resource', id], (old) =>
        old ? { ...old, isDeleted: true } : old,
      );
      void queryClient.invalidateQueries({ queryKey: ['org-resources'] });
      void queryClient.invalidateQueries({ queryKey: ['resource-rates'] });
    },
  });
}

// ---------------------------------------------------------------------------
// useRestoreResource — POST /api/v1/resources/{id}/restore/
// ---------------------------------------------------------------------------

export function useRestoreResource() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      const res = await apiClient.post<ApiResource>(`/resources/${id}/restore/`);
      return mapResource(res.data);
    },
    onSuccess: (restored) => {
      queryClient.setQueryData(['org-resource', restored.id], restored);
      void queryClient.invalidateQueries({ queryKey: ['org-resources'] });
      void queryClient.invalidateQueries({ queryKey: ['resource-rates'] });
    },
  });
}

// ---------------------------------------------------------------------------
// useLinkResourceUser — POST / DELETE /api/v1/resources/{id}/link-user/
// ---------------------------------------------------------------------------

export interface LinkResourceUserPayload {
  id: string;
  /** User account id to link, or `null` to unlink. */
  userId: number | null;
}

/**
 * Link a catalog resource to the account it represents, or unlink it (#5237).
 * Workspace Admin only; the server refuses a user who already has a linked
 * resource (409) and audits every change.
 */
export function useLinkResourceUser() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, userId }: LinkResourceUserPayload) => {
      const res =
        userId === null
          ? await apiClient.delete<ApiResource>(`/resources/${id}/link-user/`)
          : await apiClient.post<ApiResource>(`/resources/${id}/link-user/`, { user: userId });
      return mapResource(res.data);
    },
    onSuccess: (updated) => {
      queryClient.setQueryData(['org-resource', updated.id], updated);
      void queryClient.invalidateQueries({ queryKey: ['org-resources'] });
    },
  });
}
