/**
 * Hooks for a single user-scoped external task-source connection (#1420/#1421,
 * ADR-0291 / ADR-0313).
 *
 * Read state is backed by `GET /api/v1/me/connections/<source>/` (ADR-0097 §3,
 * #1418) — the self-scoped, read-only summary of whether the current user has
 * connected an external source (e.g. Jira Cloud) that feeds their My Work.
 * Distinct from `useIntegrationCredentials` (`/me/credentials/`, ADR-0049
 * task-link previews): that is a *different* registry for a *different* feature
 * on the same page.
 *
 * The connect/manage flow (#1421, ADR-0313) adds the write hooks — connect
 * (`PUT`), sync (`POST …/sync/`), disconnect (`DELETE`) — plus the cached-items
 * read (`GET /me/external-items/`) the connected card renders a "recently
 * pulled" preview from.
 *
 * The read hook is fail-soft by design (ADR-0291 risk #2): a non-200 — including
 * the `400` the backend returns for a source it does not register — resolves to
 * `null` (treated as "not connected"), never a surfaced error. A source the user
 * cannot yet connect must never render as broken. `retry: false` so a
 * deterministic 4xx is not retried. The **write** hooks are the opposite: they
 * surface the backend error so the connect dialog can show why a credential was
 * rejected (a `422` with a `detail`).
 */

import { useEffect } from 'react';
import {
  useMutation,
  useQuery,
  useQueryClient,
  type UseMutationResult,
} from '@tanstack/react-query';
import { isAxiosError } from 'axios';
import { apiClient } from '@/api/client';
import { fetchAllPages } from '@/api/pagination';
import type { ExternalSyncOutcome } from '@/features/integrations/syncOutcome';
import { invalidateTime } from '@/features/timeentry/timeQueryKeys';

/**
 * Owner-facing summary of one external-source connection (never the secret).
 *
 * Mirrors the backend `ExternalConnectionSummarySerializer`. `exists` is the
 * connected-or-not flag the "Available sources" section renders against.
 */
export interface ExternalConnectionSummary {
  name: string;
  exists: boolean;
  base_url: string;
  /** @deprecated Read `config.deployment`; removed after one minor release (#4292). */
  deployment: string;
  /** @deprecated Read `config.account_email`; removed after one minor release (#4292). */
  account_email: string;
  status: string;
  last_synced_at: string | null;
  /** @deprecated Read `config.jql`; removed after one minor release (#4292). */
  jql: string;
  /** @deprecated Read `config.project_keys`; removed after one minor release (#4292). */
  project_keys: string[];
  /**
   * The source's own settings (#4292). The listed keys are the Jira source's; another
   * source carries its own. Optional only for the deprecation window, so fixtures
   * written against the top-level keys still type-check; the server always sends it.
   */
  config?: {
    /** Jira deployment this connection targets: `cloud` (default) | `server`. */
    deployment?: string;
    account_email?: string;
    jql?: string;
    project_keys?: string[];
  };
  /**
   * Whether the background poll picks this connection up (#3104, ADR-0097 §4).
   * Server-owned state, never inferred client-side — a connection that was
   * opted in from another device must read as on here.
   */
  poll_enabled: boolean;
  /**
   * What the last pull did — counts, and whether a cap truncated it (#2925).
   * `null` until the first pull completes, which is a different state from a
   * pull that completed and stored nothing.
   */
  last_sync: ExternalSyncOutcome | null;
  /**
   * Whether the user's own time logged in the source is read into their timesheet
   * (ADR-1813). Off until they turn it on. Optional so a summary cached from, or a
   * fixture written against, an older server still type-checks.
   */
  read_time?: boolean;
  /**
   * How the last read of that time ended. An open list: `ok`, `partial`,
   * `rate_limited`, `auth_failed`, `unavailable`, `tracking_off`. `null` while
   * `read_time` is off and before the first read.
   */
  time_status?: string | null;
}

export function externalConnectionKey(source: string): string[] {
  return ['me-external-connection', source];
}

/**
 * GET /api/v1/me/connections/{source}/ — read one source's connection state.
 *
 * @param source - external source key (e.g. `'jira'`).
 * @param enabled - skip the fetch entirely for non-fetchable sources (e.g.
 *   `coming_soon` entries with no backend registration). Defaults to `true`.
 */
export function useExternalConnection(source: string, enabled = true) {
  const query = useQuery<ExternalConnectionSummary | null>({
    queryKey: externalConnectionKey(source),
    enabled,
    // A 4xx (unregistered source, etc.) is deterministic — don't retry it.
    retry: false,
    queryFn: async () => {
      try {
        const res = await apiClient.get<ExternalConnectionSummary>(`/me/connections/${source}/`);
        return res.data;
      } catch {
        // Fail-soft: any error → "not connected", never a surfaced failure.
        return null;
      }
    },
  });

  return {
    connection: query.data ?? null,
    isConnected: query.data?.exists ?? false,
    isLoading: query.isLoading,
  };
}

// ---------------------------------------------------------------------------
// Connect flow (#1421, ADR-0313) — write hooks + cached-items read.
// ---------------------------------------------------------------------------

/** One read-only cached external work item (mirrors `ExternalWorkItemSerializer`). */
export interface ExternalWorkItem {
  id: string;
  /** Backend field is `source` but the serializer echoes it as `source_key`. */
  source_key: string;
  external_id: string;
  external_url: string;
  title: string;
  external_status: string;
  /** Coarse status bucket: `todo` | `in_progress` | `done`. */
  display_bucket: string;
  last_synced_at: string | null;
}

/** Payload for `PUT /me/connections/<source>/` — the connect dialog's fields. */
export interface ConnectExternalSourceInput {
  secret: string;
  base_url: string;
  /**
   * Jira deployment: `cloud` (Atlassian-hosted, Basic `email:token`) or `server`
   * (self-hosted Data Center / Server, Bearer PAT). Omitted defaults to `cloud`
   * server-side. `account_email` is only sent (and only needed) for `cloud`.
   */
  deployment?: 'cloud' | 'server';
  account_email?: string;
  jql?: string;
  project_keys?: string[];
  /**
   * Whether the background poll picks this connection up (#3104). Omit it: the
   * backend turns polling on for a new connection (#2707) and preserves the setting
   * across a re-connect, so a token rotation never silently changes it.
   */
  poll_enabled?: boolean;
}

export function externalItemsKey(): string[] {
  return ['me-external-items'];
}

/**
 * Pull the backend `detail` out of a failed request for user-facing display.
 *
 * The connection endpoints answer a rejected credential with `422 {detail, code,
 * reason}` and a blocked host with `400 {detail, code}` — surface the `detail`
 * verbatim (it is already an operator-safe, actionable sentence). Falls back to a
 * generic message for a network/other error where no `detail` is present.
 */
export function extractConnectionError(err: unknown, fallback: string): string {
  if (isAxiosError(err)) {
    const detail = (err.response?.data as { detail?: unknown } | undefined)?.detail;
    if (typeof detail === 'string' && detail.trim() !== '') return detail;
  }
  return fallback;
}

/**
 * `GET /api/v1/me/external-items/` — the user's cached external work items.
 *
 * Personal and read-only; the connected card renders a "recently pulled" preview
 * from these. The endpoint returns *all* of a user's items across sources
 * (limit/offset paginated), so callers filter by `source_key` client-side. Kept
 * fail-soft (`[]` on error) like the connection read: a transient items failure
 * must never break the connected card. `enabled` gates the fetch to connected
 * sources so a disconnected page issues no request.
 */
export function useExternalItems(enabled = true) {
  const query = useQuery<ExternalWorkItem[]>({
    queryKey: externalItemsKey(),
    enabled,
    retry: false,
    queryFn: async () => {
      try {
        return await fetchAllPages<ExternalWorkItem>('/me/external-items/');
      } catch {
        return [];
      }
    },
  });
  return { items: query.data ?? [], isLoading: query.isLoading };
}

/**
 * `PUT /me/connections/<source>/` — connect or update an external source.
 *
 * The backend allow-lists the host, verifies the credential against the source,
 * and only then stores it — so a `422`/`400` here is a real rejection the dialog
 * must show. On success we invalidate both the connection summary and the cached
 * items so the card flips to its connected state.
 */
export function useConnectExternalSource(
  source: string,
): UseMutationResult<ExternalConnectionSummary, unknown, ConnectExternalSourceInput> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (input: ConnectExternalSourceInput) => {
      const res = await apiClient.put<ExternalConnectionSummary>(
        `/me/connections/${source}/`,
        input,
      );
      return res.data;
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: externalConnectionKey(source) });
      void qc.invalidateQueries({ queryKey: externalItemsKey() });
    },
  });
}

/**
 * `POST /me/connections/<source>/sync/` — trigger a read-only pull.
 *
 * Returns `202 {queued:true}`; a `429` means the per-connection cooldown is
 * active (the dialog/card surfaces `detail`). Invalidates the connection + items
 * so a completed pull's fresh `last_synced_at` and rows appear on next read.
 */
export function useSyncExternalSource(
  source: string,
): UseMutationResult<{ queued: boolean }, unknown, void> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async () => {
      const res = await apiClient.post<{ queued: boolean }>(`/me/connections/${source}/sync/`);
      return res.data;
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: externalConnectionKey(source) });
      void qc.invalidateQueries({ queryKey: externalItemsKey() });
    },
  });
}

/**
 * `PATCH /me/connections/<source>/` — turn the background poll on or off (#3104).
 *
 * A separate call from `useConnectExternalSource` because the `PUT` requires the
 * user's API token, which is write-only and can never be read back — a toggle
 * that reused it would demand the PAT again to change one boolean.
 *
 * The response *is* the connection summary, so `setQueryData` seeds it directly
 * and there is deliberately **no** `invalidateQueries` beside it. Adding one
 * would cost a second request per flip against a view whose throttle bucket
 * (`credential_rotate`, 10/min) covers `GET` as well as `PATCH` — and the read
 * hook is fail-soft by design, so a throttled refetch resolves to `null` and
 * collapses a live connection to "Not connected" with nothing shown to explain
 * it. `externalConnectionKey` has one consumer (`useExternalConnection`); My
 * Work's freshness line is served by `/me/work/` under a different key, which no
 * invalidation here would have reached anyway.
 */
export function useSetExternalPoll(
  source: string,
): UseMutationResult<ExternalConnectionSummary, unknown, boolean> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (pollEnabled: boolean) => {
      const res = await apiClient.patch<ExternalConnectionSummary>(`/me/connections/${source}/`, {
        poll_enabled: pollEnabled,
      });
      return res.data;
    },
    onSuccess: (data) => {
      qc.setQueryData(externalConnectionKey(source), data);
    },
  });
}

/**
 * `PATCH /me/connections/<source>/` — read your own logged time from the source, or stop
 * (ADR-1813 §6). Turning it off takes that time out of every week not yet submitted, so the
 * weeks are read again. Like the poll switch, the response seeds the summary.
 */
export function useSetExternalReadTime(
  source: string,
): UseMutationResult<ExternalConnectionSummary, unknown, boolean> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (readTime: boolean) => {
      const res = await apiClient.patch<ExternalConnectionSummary>(`/me/connections/${source}/`, {
        read_time: readTime,
      });
      return res.data;
    },
    onSuccess: (data) => {
      qc.setQueryData(externalConnectionKey(source), data);
      invalidateTime(qc);
    },
  });
}

/** The first pull is only queued when reading is turned on, so the summary is asked again. */
const FIRST_READ_LOOK_MS = 15_000;
/** Two minutes of looking, under the view's 10-a-minute throttle. */
const FIRST_READ_LOOKS = 8;

/**
 * While reading is on and no read has ended yet (`waiting`), ask for the connection again so
 * the card says what happened, and read the weeks again once it has. A failed look changes
 * nothing: the read hook above is fail-soft, so refetching through it would draw a live
 * connection as "Not connected".
 */
export function useAwaitFirstRead(source: string, waiting: boolean): void {
  const qc = useQueryClient();
  useEffect(() => {
    if (!waiting) return undefined;
    let cancelled = false;
    let timer: number | undefined;
    let looks = 0;
    const schedule = () => {
      if (cancelled || looks >= FIRST_READ_LOOKS) return;
      timer = window.setTimeout(() => void look(), FIRST_READ_LOOK_MS);
    };
    const look = async () => {
      looks += 1;
      try {
        const res = await apiClient.get<ExternalConnectionSummary>(`/me/connections/${source}/`);
        if (cancelled) return;
        qc.setQueryData(externalConnectionKey(source), res.data);
        if (res.data.time_status) invalidateTime(qc);
        else schedule();
      } catch {
        schedule();
      }
    };
    schedule();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [source, waiting, qc]);
}

/**
 * `DELETE /me/connections/<source>/` — disconnect (hard-remove credential + cache).
 *
 * Idempotent server-side. Invalidates the connection + items so the card returns
 * to its "Connect" affordance and the removed rows leave My Work.
 */
export function useDisconnectExternalSource(
  source: string,
): UseMutationResult<void, unknown, void> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async () => {
      await apiClient.delete(`/me/connections/${source}/`);
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: externalConnectionKey(source) });
      void qc.invalidateQueries({ queryKey: externalItemsKey() });
      // Time read from the source leaves the weeks not yet submitted.
      invalidateTime(qc);
    },
  });
}
