import { useQuery } from '@tanstack/react-query';
import { apiClient } from '@/api/client';
import type { AxiosError } from 'axios';
import type { DateFormatStyle } from '@/lib/dateFormatStyle';

export type { DateFormatStyle } from '@/lib/dateFormatStyle';

/**
 * Role-based app front door (ADR-0129). The server resolves *where* a user lands
 * and the client only navigates — it holds no role→surface policy. These unions
 * mirror the server contract on `/auth/me/`:
 *   - DefaultLanding: the user's stored preference ("auto" if unset). Writable
 *     via PATCH /auth/me/profile/.
 *   - LandingIntent: the stable semantic target the server resolved to.
 *   - LandingResolvedBy: how the front door was decided — drives honest
 *     first-login / "why am I here?" affordances.
 */
export type DefaultLanding = 'auto' | 'my_work' | 'project_overview' | 'portfolio';
export type LandingIntent = 'my_work' | 'project_overview' | 'portfolio';
export type LandingResolvedBy = 'preference' | 'role_policy' | 'fallback' | 'demo_landing';
/**
 * Active role-context "lens" (issue 412, ADR-0162). A presentation-only preference:
 * it picks a dual-hat user's default project view and the view-tab emphasis. It
 * NEVER gates access — RBAC stays the sole authority. `unified` is the neutral
 * default. Writable via PATCH /auth/me/profile/.
 */
export type RoleContext = 'pm' | 'scrum_master' | 'unified';

export interface CurrentUser {
  id: string;
  username: string;
  display_name: string;
  initials: string;
  email: string;
  /**
   * Contributor-tier role signal (#855/#856, ADR-0122). Server-computed so the
   * client gates admin chrome on one boolean instead of fanning out per-project
   * membership lookups.
   *   - max_project_role: highest project Role ordinal across memberships (null
   *     if the user belongs to no projects).
   *   - workspace_role: effective WorkspaceRole ordinal — an explicit membership
   *     if present, else the implicit role every authenticated user holds (OWNER
   *     for a superuser bootstrapping a fresh install, else MEMBER); null only for
   *     a deactivated membership.
   *   - can_access_admin_settings: Admin+ in any project OR Admin+ at the
   *     workspace (the implicit superuser OWNER counts) — gates the settings shell
   *     admin scopes and the Signal-only notification default.
   *   - is_workspace_operator: true only for the install operator (a Django
   *     superuser) — the SAME predicate the server's `IsWorkspaceOperator`
   *     permission enforces (mail transport, dead-letter queue, System Health /
   *     Prometheus / retention / telemetry views). Deliberately narrower than
   *     `can_access_admin_settings`, which also passes any project Admin — a
   *     population `IsWorkspaceOperator` refuses. Gate a fetch of an
   *     operator-only endpoint on THIS field, not `can_access_admin_settings`
   *     (#4219: RateLimitDisabledBanner polled /health/system/ on the broader
   *     flag and got a guaranteed 403 for every Project Admin).
   */
  max_project_role: number | null;
  workspace_role: number | null;
  can_access_admin_settings: boolean;
  /**
   * True only for a workspace ADMIN+ while first-run setup is `pending`.
   * Derived server-side; never re-derive it on the client. Optional so older mocks
   * that predate the field still type-check — read it as `=== true`.
   */
  onboarding_required?: boolean;
  is_workspace_operator: boolean;
  /**
   * Role-based app front door (ADR-0129). `default_landing` is the user's stored
   * preference; `landing` is the server-resolved destination the client
   * navigates to (`path`), tagged with the semantic `intent` and a `resolved_by`
   * explaining the decision.
   */
  default_landing: DefaultLanding;
  landing: {
    intent: LandingIntent;
    path: string;
    resolved_by: LandingResolvedBy;
    /**
     * Shell-v2 role home. Read only under `shell_v2`; v1
     * reads `path`. Optional so a fixture or an older server without it reads as
     * the contributor home.
     */
    home?: 'contributor' | 'pm' | 'rm' | 'exec';
    /** The program the Executive home opens on; null unless `home` is `exec`. */
    home_program?: { id: string; code: string; name: string } | null;
  };
  /**
   * Per-user nav visibility (ADR-0139). Canonical view keys the user has hidden
   * from their own project view bar, applied globally and layered on top of the
   * per-project methodology preset. Absent/empty = methodology default only.
   */
  hidden_views: string[];
  /** Opt-in live-state badges on the view tabs (#1465). Absent from older servers. */
  view_badges?: boolean;
  /**
   * Active role-context lens (issue 412, ADR-0162) — `unified` if unset. Read so the
   * shell can reflect/respect the stored lens without a flash of the wrong view.
   */
  role_context: RoleContext;
  /**
   * Account-wide Do-Not-Disturb (#1707, ADR-0292) — `false` if unset. When true,
   * notification emails and push are paused for routine events (the in-app inbox
   * and unread count are unaffected, and critical alerts always come through).
   * Read-only projection here; the authoritative read/write surface is
   * PATCH /me/notification-settings/ (useUpdateNotificationSettings).
   */
  dnd_enabled: boolean;
  /**
   * Personal display frame (#1953, ADR-0410). Display-only — the API always emits
   * aware-UTC ISO-8601; these only shape how the client renders it.
   *   - timezone: IANA zone that *instant* timestamps (activity, comments,
   *     relative times) are re-clocked to, or `"auto"` → the browser's detected
   *     zone. Never re-clocks calendar dates (forecast/CPM/schedule stay UTC).
   *   - date_format: the style EVERY displayed date reads in (instants and
   *     UTC-pinned calendar dates alike); `"auto"` follows the browser locale.
   * Both writable via PATCH /auth/me/profile/.
   */
  timezone: string;
  date_format: DateFormatStyle;
  /**
   * The user dismissed the shell's getting-started checklist (#1413 D6).
   * Server-persisted per user; written via PATCH /auth/me/profile/.
   */
  getting_started_dismissed?: boolean;
  /**
   * The one-time "what moved" notice of shell v2 is still to be dismissed. True only for
   * an account that existed when the new shell shipped; the server decides, and PATCH
   * /auth/me/profile/ can clear it but not set it. Optional so older mocks type-check.
   */
  shell_change_notice_pending?: boolean;
  /**
   * The caller's own credential posture (#2938) — `null` for a session/JWT
   * caller (every web login), non-null only for an API-token caller (a script
   * or `trueppm-mcp` calling `/auth/me/` directly). The web app never signs in
   * with an API token, so this is `null` in every real browser session; it is
   * typed here for contract fidelity with the server response, not because any
   * web surface currently reads it.
   */
  token: TokenPosture | null;
  /**
   * The caller's own Rate editor grant (ADR-1462), or `null`. The grant list is
   * admin-only, so this is how a holder's client learns to show the Rates tab and who
   * gave the grant. Optional so older mocks type-check; read an absence as `null`.
   */
  rate_editor_grant?: MyRateEditorGrant | null;
}

/** Nested shape of `CurrentUser.rate_editor_grant`. */
export interface MyRateEditorGrant {
  scope_all: boolean;
  /** Null when the granting admin's account was deleted. */
  granted_by_name: string | null;
  granted_at: string;
}

/** Nested shape of `CurrentUser.token` — see its doc comment (#2938). */
export interface TokenPosture {
  scopes: string[];
  is_agent: boolean;
}

export interface UseCurrentUserResult {
  user: CurrentUser | undefined;
  isLoading: boolean;
  /**
   * The `/auth/me/` read failed, as distinct from "still loading".
   *
   * Both surface as `user: undefined`, and conflating them is a defect rather
   * than a lint technicality (rule 246): a caller that renders a skeleton on
   * `!user` renders it forever on a failure, because `retry: false` makes one
   * failed request terminal. It matters most to role gates — `workspace_role`
   * is only readable when the payload arrived, so "loading" and "errored" are
   * the two halves of the `null` verdict `useIsWorkspaceAdmin` returns, and a
   * guard cannot treat them the same way (#3330, and the same distinction
   * `useCurrentUserRole` draws for project membership, #2961).
   *
   * Optional in the type — not at runtime — so the many existing mocks that
   * supply only `user`/`isLoading` stay valid; `undefined` is not a third
   * state, narrow to `isError ?? false`.
   */
  isError?: boolean;
  /**
   * Re-run the `/auth/me/` read after a failure.
   *
   * `retry: false` makes a single failed request terminal, so without this the
   * only escape from `isError` is a full page reload. Optional in the type for
   * the same reason as `isError` — treat `undefined` as "no retry available",
   * never as a third state.
   */
  refetch?: () => void;
  /** The failure behind `isError`, for `QueryErrorState`'s 403/429 reading. Optional like `isError`. */
  error?: unknown;
}

/** The `['current-user']` query's fetch, for a non-React caller that needs the same entry. */
export async function fetchCurrentUser(): Promise<CurrentUser> {
  const res = await apiClient.get<CurrentUser>('/auth/me/');
  return res.data;
}

/**
 * Fetches GET /api/v1/auth/me/ and returns the current user's identity.
 * staleTime: 5 min — matches access token lifetime; avoids redundant refetches.
 */
export function useCurrentUser(): UseCurrentUserResult {
  const { data, isPending, isError, error, refetch } = useQuery<CurrentUser, AxiosError>({
    queryKey: ['current-user'],
    queryFn: fetchCurrentUser,
    staleTime: 5 * 60 * 1000,
    retry: false,
  });
  return { user: data, isLoading: isPending, isError, error, refetch: () => void refetch() };
}
