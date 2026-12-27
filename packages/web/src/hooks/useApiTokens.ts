/**
 * API token CRUD hooks (#600), scope-parameterized over project | program.
 *
 * Endpoints: /api/v1/{scope}s/{id}/api-tokens/. The raw token is returned
 * exactly once, on create — useCreateApiToken's result carries `token`, and it
 * is never retrievable again (the one-time-reveal contract, ADR-0068).
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClient } from '@/api';
import type { PaginatedResponse } from '@/api/types';
import type { IntegrationScope } from './useWebhooks';

function basePath(scope: IntegrationScope): string {
  return `/${scope.kind}s/${scope.id}/api-tokens/`;
}

function tokensKey(scope: IntegrationScope) {
  return ['api-tokens', scope.kind, scope.id] as const;
}

// ---------------------------------------------------------------------------
// API shapes (match ProjectApiTokenSerializer)
// ---------------------------------------------------------------------------

/**
 * Capability scopes a token can carry (issue 601, ADR-0186 §E).
 *
 * - `api:full` — read + write, including the inbound task-sync surface. What
 *   CI / external integrations mint, and the server default since #4388.
 * - `legacy:full` — the same scope under its original name: every token minted
 *   before #4388 carries it, so it is still read back and still accepted on
 *   mint. Treat the two as one; never compare against either literal alone.
 * - `mcp:read` — read-only, for pointing an MCP client (Claude Desktop and the
 *   like) at the instance. Cannot write even if replayed against a write path.
 * - `webhooks:manage` — outbound-webhook management only (#2414). Minted by API
 *   call only; the UI never offers it, but a token in the personal list or in a
 *   project's or program's list can carry it (a project/program token is bound to
 *   that one project's or program's webhook routes, ADR-1536).
 * - `api:read` — read-only, for one project or program (ADR-1722). Never on a
 *   personal token, and it must carry an expiry of at most a year.
 */
export type ApiTokenScope =
  | 'api:full'
  | 'legacy:full'
  | 'mcp:read'
  | 'webhooks:manage'
  | 'api:read';

export interface ApiToken {
  id: string;
  project: string | null;
  program: string | null;
  name: string;
  token_prefix: string;
  status_map: Record<string, string>;
  /**
   * Capability scopes (issue 601). Optional here because this branch develops
   * in parallel with the backend: a not-yet-rebased API omits the field, and
   * consumers must tolerate its absence.
   */
  scopes?: ApiTokenScope[];
  created_by: number | null;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
  is_revoked: boolean;
}

/** Create response = the serialized token plus the one-time raw `token`. */
export interface CreatedApiToken extends ApiToken {
  token: string;
}

export interface ApiTokenCreateBody {
  name: string;
  scopes?: ApiTokenScope[];
  /** ISO instant. Required by the server when `scopes` is `['api:read']`. */
  expires_at?: string;
  status_map?: Record<string, string>;
}

// ---------------------------------------------------------------------------
// Hooks
// ---------------------------------------------------------------------------

/** List tokens for the given scope (includes revoked, sorted newest first). */
export function useApiTokens(scope: IntegrationScope | null | undefined) {
  return useQuery<ApiToken[], Error>({
    queryKey: scope ? tokensKey(scope) : ['api-tokens', 'none'],
    queryFn: async () => {
      const res = await apiClient.get<PaginatedResponse<ApiToken>>(basePath(scope!));
      return res.data.results;
    },
    enabled: !!scope?.id,
    retry: false,
  });
}

export function useCreateApiToken(scope: IntegrationScope) {
  const qc = useQueryClient();
  return useMutation<CreatedApiToken, Error, ApiTokenCreateBody>({
    mutationFn: async (body) => {
      const res = await apiClient.post<CreatedApiToken>(basePath(scope), body);
      return res.data;
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: tokensKey(scope) });
    },
  });
}

/** Revoke (soft-delete) a token. Idempotent server-side. */
export function useRevokeApiToken(scope: IntegrationScope) {
  const qc = useQueryClient();
  return useMutation<void, Error, string>({
    mutationFn: async (id) => {
      await apiClient.delete(`${basePath(scope)}${id}/`);
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: tokensKey(scope) });
    },
  });
}
