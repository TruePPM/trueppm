import { Outlet, useMatch } from 'react-router';
import { useRoutePreload } from '@/lib/routePreload';
import { ShellScrollBody } from '@/components/ShellScrollBody';

/**
 * /programs/:programId — minimal layout shell (ADR-0095).
 *
 * Program navigation (Overview · Backlog · Projects · Schedule · Resources ·
 * Members · Assets · Settings) lives in the left rail's "This program" tier
 * (`Sidebar.tsx`), mirroring how the project views live in its "This project"
 * tier — so this shell adds no in-content chrome (no header, no second tab
 * strip). That keeps the program's settings sub-pages top-aligned and makes
 * settings reachable from a Settings tab, consistent with projects. Program
 * delete lives at Settings → Archive/Close; the program name shows in the left
 * sidebar and in each view's own content.
 *
 * The body is the same `ShellScrollBody` as `ProjectShell`: it scrolls every
 * program view and starts each one at the top. Settings sub-pages run the shared
 * `SettingsShell`, which owns its own scroll region (sticky context switcher +
 * scrollable body), so they mount in the non-scrolling variant (the settings
 * layout fix from #776).
 */
export function ProgramShell() {
  useRoutePreload('program');
  const isSettingsRoute = useMatch('/programs/:programId/settings/*') != null;
  return (
    <div className="flex h-full flex-col bg-neutral-surface">
      <ShellScrollBody scroll={!isSettingsRoute}>
        <Outlet />
      </ShellScrollBody>
    </div>
  );
}
