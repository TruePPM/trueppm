import { useMemo, type ReactNode } from 'react';
import { useCriticalDownstream } from '@/hooks/useCriticalDownstream';
import { useProject } from '@/hooks/useProject';
import { useProjectId } from '@/hooks/useProjectId';
import { CriticalDownstreamContext } from './criticalDownstreamContext';

/**
 * Feeds the critical-downstream badge on both boards (#610). Asks only when the server
 * says this reader starts with planning detail open; it refuses everyone else, so an
 * unknown answer does not ask. A failed read draws no badge.
 */
export function CriticalDownstreamProvider({ children }: { children: ReactNode }) {
  const projectId = useProjectId() ?? null;
  const shows = useProject(projectId).data?.shows_planning_detail === true;
  const { data } = useCriticalDownstream(projectId, shows);
  const value = useMemo(
    () =>
      projectId && shows && data
        ? {
            projectId,
            counts: new Map(data.tasks.map((t) => [t.task_id, t.downstream_count])),
          }
        : null,
    [projectId, shows, data],
  );
  return (
    <CriticalDownstreamContext.Provider value={value}>
      {children}
    </CriticalDownstreamContext.Provider>
  );
}
