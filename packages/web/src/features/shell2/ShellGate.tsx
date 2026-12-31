import { useQuery } from '@tanstack/react-query';
import { matchPath, useLocation } from 'react-router';
import { useFeatureFlag } from '@/lib/featureFlags';
import { useRoutePreload } from '@/lib/routePreload';
import type { CurrentUser } from '@/hooks/useCurrentUser';
import { WORKSPACE_ADMIN_ROLE } from '@/lib/workspaceRoles';
import { AppShell } from '@/features/shell/AppShell';
import { AppShell2 } from './AppShell2';

import { SHELL_V2_FLAG } from './shellFlag';

export { SHELL_V2_FLAG };

/**
 * Asks for the workspace settings code, for a workspace admin only: the
 * `/settings` page from anywhere in the app, its sub-pages while a `/settings`
 * page is open. The role is read from the cached `/auth/me/` answer the app
 * already holds; this observer is disabled, so it never fetches one, and an
 * unresolved role asks for nothing.
 */
function WorkspaceSettingsPreload({ onSettings }: { onSettings: boolean }) {
  const { data: user } = useQuery<CurrentUser>({ queryKey: ['current-user'], enabled: false });
  const role = user?.workspace_role;
  const admin = typeof role === 'number' && role >= WORKSPACE_ADMIN_ROLE;
  useRoutePreload('workspace-admin', admin);
  useRoutePreload('workspace-settings', admin && onSettings);
  return null;
}

/**
 * Mounts shell v2, or the frozen v1 shell for someone who switched back (ADR-1774).
 * The two shells share the route tree beneath them, so switching keeps the page and its
 * URL. The exception is a page only v2 has (`/home`, `/work`, `/people`, a project's
 * `forecast`): with the flag off it redirects to its nearest v1 equivalent. The choice is
 * known before the first render (localStorage, then the build), so neither shell ever
 * paints first.
 */
export function ShellGate() {
  useRoutePreload('shell');
  const v2 = useFeatureFlag(SHELL_V2_FLAG);
  const { pathname } = useLocation();
  const onWorkspaceSettings = matchPath('/settings/*', pathname) !== null;

  return (
    <>
      <WorkspaceSettingsPreload onSettings={onWorkspaceSettings} />
      {v2 ? <AppShell2 /> : <AppShell />}
    </>
  );
}
