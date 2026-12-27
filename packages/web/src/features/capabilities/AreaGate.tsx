import type { ReactNode } from 'react';
import { Link, useLocation } from 'react-router';
import type { WorkspaceCapabilityKey } from '@/api/types';
import { useCurrentUser } from '@/hooks/useCurrentUser';
import { useUserDateFormat } from '@/hooks/useUserDateFormat';
import { AREA_LABEL, areaForPath } from '@/lib/capabilities';
import { WORKSPACE_ADMIN_ROLE } from '@/lib/workspaceRoles';
import { useCapabilities } from './useCapabilities';

const LINK =
  'inline-flex min-h-11 items-center rounded-md px-3 text-sm font-medium text-brand-primary hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary';

/**
 * What a direct link to an off area renders (ADR-1460): an explanation, never a
 * blank page, a 404 or a redirect. It states that data is kept and that this is
 * not a permission change.
 */
export function AreaOffPage({ area }: { area: WorkspaceCapabilityKey }) {
  const { capabilities, workspaceName } = useCapabilities();
  const { user } = useCurrentUser();
  const { formatInstantDate } = useUserDateFormat();
  const admin = (user?.workspace_role ?? 0) >= WORKSPACE_ADMIN_ROLE;
  const entry = capabilities.find((c) => c.key === area);

  return (
    <div className="mx-auto w-full max-w-xl px-6 py-12" data-testid="area-off">
      <h1 className="text-lg font-semibold text-neutral-text-primary">
        <span aria-hidden="true">⊘ </span>
        {AREA_LABEL[area]} is off in {workspaceName || 'this workspace'}
      </h1>
      <p className="mt-2 text-sm text-neutral-text-secondary">
        A workspace admin turned this area off for everyone. Your data is kept.
      </p>
      <p className="mt-2 text-sm text-neutral-text-secondary">
        {area === 'agents'
          ? 'While it is off, the server refuses every MCP token, including a personal read token.'
          : 'This only hides the area. It does not change what anyone is allowed to do.'}
      </p>
      {admin && entry?.changed_at && (
        <p className="mt-2 text-sm text-neutral-text-secondary">
          Turned off {formatInstantDate(entry.changed_at, 'short')}
          {entry.changed_by ? ` by ${entry.changed_by}` : ''}.
        </p>
      )}
      <div className="mt-4 flex flex-wrap items-center gap-2">
        {admin ? (
          <Link to="/settings#areas" className={LINK}>
            Manage areas
          </Link>
        ) : (
          <span className="text-sm text-neutral-text-secondary">
            Ask a workspace admin to turn it on.
          </span>
        )}
        <Link to="/" className={LINK}>
          Go to Home
        </Link>
      </div>
    </div>
  );
}

/** Route guard: renders AreaOff in place of a page whose area is off. Visibility only. */
export function AreaGate({
  area,
  children,
}: {
  area: WorkspaceCapabilityKey;
  children: ReactNode;
}) {
  const { off } = useCapabilities();
  return off.has(area) ? <AreaOffPage area={area} /> : <>{children}</>;
}

/** Route guard for a page whose views belong to different areas: the URL decides. */
export function LocationAreaGate({ children }: { children: ReactNode }) {
  const { pathname, search } = useLocation();
  const area = areaForPath(`${pathname}${search}`);
  return area ? <AreaGate area={area}>{children}</AreaGate> : <>{children}</>;
}
