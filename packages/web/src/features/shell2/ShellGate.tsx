import { useQuery } from '@tanstack/react-query';
import { matchPath, useLocation } from 'react-router';
import { hasStoredFlag, useFeatureFlag } from '@/lib/featureFlags';
import { editionQueryOptions } from '@/hooks/useEdition';
import { useRoutePreload } from '@/lib/routePreload';
import { useIsWorkspaceAdmin } from '@/hooks/useIsWorkspaceAdmin';
import { LoadingSkeleton } from '@/components/LoadingSkeleton';
import { AppShell } from '@/features/shell/AppShell';
import { AppShell2 } from './AppShell2';

import { SHELL_V2_FLAG } from './shellFlag';

export { SHELL_V2_FLAG };

/**
 * Asks for the other workspace settings pages, for a workspace admin only. The
 * gate mounts it just while a `/settings` page is open.
 */
function WorkspaceSettingsPreload() {
  useRoutePreload('workspace-settings', useIsWorkspaceAdmin() === true);
  return null;
}

/**
 * Mounts shell v2 when the flag is on, the v1 shell otherwise. The two shells
 * share the whole route tree beneath them, so flipping the flag is a chrome
 * change only — no page moves, no URL changes.
 *
 * The read-only demo defaults the flag on, but only `/edition/` says whether this
 * is the demo. Until that settles the gate holds a shell-shaped skeleton instead
 * of mounting v1 and remounting as v2 (a visible flash, and a second navigation
 * from `RootRedirect`). The wait costs one request, which the shell makes anyway
 * (`staleTime: Infinity`, so it is the session's only fetch), and is skipped when
 * the visitor already holds an explicit override, which outranks any default. A
 * failed read settles too and reads as "a normal install".
 */
export function ShellGate() {
  useRoutePreload('shell');
  const flag = useFeatureFlag(SHELL_V2_FLAG);
  const { data: edition, isPending } = useQuery(editionQueryOptions);
  const overridden = hasStoredFlag(SHELL_V2_FLAG);
  const { pathname } = useLocation();
  const onWorkspaceSettings = matchPath('/settings/*', pathname) !== null;

  if (isPending && !overridden) {
    return <LoadingSkeleton label="Loading…" variant="shell" rows={4} />;
  }
  // `flag` alone lags one commit behind the edition answer (the default is seeded
  // from an effect), so derive the demo default here too rather than paint v1 once.
  const v2 = flag || (!overridden && edition?.demo_read_only === true);
  return (
    <>
      {onWorkspaceSettings && <WorkspaceSettingsPreload />}
      {v2 ? <AppShell2 /> : <AppShell />}
    </>
  );
}
