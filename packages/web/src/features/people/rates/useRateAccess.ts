import { useCurrentUser, type MyRateEditorGrant } from '@/hooks/useCurrentUser';
import { useWorkspaceAdminStatus } from '@/hooks/useIsWorkspaceAdmin';

export interface RateAccess {
  /**
   * `loading` while `/auth/me/` is in flight. `unknown` when it failed, so a caller
   * can offer a retry instead of telling a workspace admin they have no access.
   */
  status: 'loading' | 'unknown' | 'allowed' | 'denied';
  isAdmin: boolean;
  /** The caller's own Rate editor grant; `null` when they hold none. */
  grant: MyRateEditorGrant | null;
  refetch: () => void;
}

/**
 * Who sees rates: a workspace admin, or a Rate editor (ADR-1324 §4, ADR-1462).
 *
 * A project Admin is not on this list. They see the rates of people who logged time on
 * their project, on that project's cost summary, and nothing here. This only decides
 * what to draw: the server omits `cost_rate` and refuses the writes on its own.
 */
export function useRateAccess(): RateAccess {
  const { user } = useCurrentUser();
  const { verdict, refetch } = useWorkspaceAdminStatus();
  const grant = user?.rate_editor_grant ?? null;
  const isAdmin = verdict === 'admin';
  if (isAdmin || grant) return { status: 'allowed', isAdmin, grant, refetch };
  const status = verdict === 'not-admin' ? 'denied' : verdict;
  return { status: status as RateAccess['status'], isAdmin, grant, refetch };
}
