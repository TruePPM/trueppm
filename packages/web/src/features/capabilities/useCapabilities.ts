import { useCallback, useMemo } from 'react';
import type { WorkspaceCapability, WorkspaceCapabilityKey } from '@/api/types';
import { useWorkspaceSettings } from '@/features/settings/hooks/useWorkspaceSettings';
import { areaForPath } from '@/lib/capabilities';

const NONE: WorkspaceCapability[] = [];

export interface Capabilities {
  capabilities: WorkspaceCapability[];
  /** Areas the workspace has turned off. Empty while loading and on a failed read. */
  off: ReadonlySet<WorkspaceCapabilityKey>;
  /** Whether `path` belongs to an area that is off. */
  isPathOff: (path: string) => boolean;
  workspaceName: string | undefined;
  /** True until the first read settles. A redirect waits on this; hiding does not. */
  isSettling: boolean;
}

/**
 * The server's area switches (ADR-1460), read from `GET /workspace/`. Fails open:
 * hiding is cosmetic, so an unread switch leaves the area showing (the server
 * still refuses MCP tokens on its own while Agents is off).
 */
export function useCapabilities(): Capabilities {
  const { data, isLoading } = useWorkspaceSettings();
  const capabilities = data?.capabilities ?? NONE;
  const off = useMemo(
    () => new Set(capabilities.filter((c) => !c.enabled).map((c) => c.key)),
    [capabilities],
  );
  const isPathOff = useCallback(
    (path: string) => {
      const area = areaForPath(path);
      return area !== null && off.has(area);
    },
    [off],
  );
  return { capabilities, off, isPathOff, workspaceName: data?.name, isSettling: isLoading };
}
