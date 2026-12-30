import { useMemo, type ReactNode } from 'react';
import type { BoardColumnDef } from '@/hooks/useBoardConfig';
import { useBoardOverallocation } from '@/hooks/useBoardOverallocation';
import { useProject } from '@/hooks/useProject';
import { useProjectCustomFields } from '@/hooks/useProjectCustomFields';
import type { Task, TaskStatus } from '@/types';
import { readinessIsInformative } from '../card/cardFormat';
import { BoardCardContextValue, type BoardCardContext } from './boardCardFacts';

const NO_EPICS: ReadonlyMap<string, string> = new Map();

/** Reads the board-wide facts the cards draw from, once for the board rather than per card. */
export function BoardCardContextProvider({
  projectId,
  tasks,
  columns,
  epicNames,
  epicLanes,
  showSpi,
  showCustomFields,
  children,
}: {
  projectId: string;
  /** The cards on the board, for the readiness comparison. */
  tasks: readonly Task[];
  columns: readonly BoardColumnDef[];
  epicNames: ReadonlyMap<string, string>;
  /** Grouped by epic, where the lane header already names it. */
  epicLanes: boolean;
  showSpi: boolean;
  showCustomFields: boolean;
  children: ReactNode;
}) {
  const estimationScale = useProject(projectId).data?.effective_estimation_scale ?? 'fibonacci';
  const { fields } = useProjectCustomFields(projectId);
  const { overallocByPair } = useBoardOverallocation(projectId);
  const value = useMemo<BoardCardContext>(() => {
    const overalloc = new Map<string, Map<string, number>>();
    for (const [pair, factor] of overallocByPair) {
      const [resourceId, taskId] = pair.split(':');
      const own = overalloc.get(taskId) ?? new Map<string, number>();
      own.set(resourceId, factor);
      overalloc.set(taskId, own);
    }
    const ageLimitDays: Partial<Record<TaskStatus, number>> = {};
    for (const c of columns) if (c.slaDays !== undefined) ageLimitDays[c.status] = c.slaDays;
    return {
      estimationScale,
      epicNames: epicLanes ? NO_EPICS : epicNames,
      overalloc,
      customFields: showCustomFields
        ? fields.filter((f) => f.showOnCard).sort((a, b) => a.order - b.order)
        : [],
      showReadiness: readinessIsInformative(tasks),
      showSpi,
      ageLimitDays,
    };
  }, [
    estimationScale,
    fields,
    overallocByPair,
    columns,
    epicNames,
    epicLanes,
    showSpi,
    showCustomFields,
    tasks,
  ]);
  return <BoardCardContextValue value={value}>{children}</BoardCardContextValue>;
}
