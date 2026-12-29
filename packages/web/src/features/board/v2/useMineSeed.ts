import { useEffect, useState } from 'react';
import type { SetURLSearchParams } from 'react-router';
import {
  OWNER_ME,
  hasFilterKeys,
  parseSharedFilters,
  withSharedFilters,
} from '@/components/filters/shared/sharedFilters';
import type { TaskMatchStatus } from '@/components/filters/shared/useTaskMatch';
import type { UseMyTasksFilterResult } from '@/hooks/useMyTasksFilter';

interface Options {
  projectId: string | null;
  mine: UseMyTasksFilterResult;
  searchParams: URLSearchParams;
  setSearchParams: SetURLSearchParams;
  status: TaskMatchStatus;
  online: boolean;
  /** A stored "Unassigned only" is on; Mine would clear and overwrite it. */
  unassignedOnly: boolean;
}

/**
 * On arrival at a project's Board with no filter in the URL, writes `owner=me` when
 * the person's Mine preference is on. Decided once per project per mount, so clearing
 * filters later never brings it back. A link with any filter is left alone.
 *
 * Returns true while the Board should keep its skeleton: until the preference is known
 * and, when seeding, until the server has answered for the seeded filter. Otherwise
 * every card would show for a moment and then most would leave. Offline nothing is
 * seeded, because the server could not answer.
 */
export function useMineSeed({
  projectId,
  mine,
  searchParams,
  setSearchParams,
  status,
  online,
  unassignedOnly,
}: Options): boolean {
  const [state, setState] = useState<{ projectId: string | null; step: 'seeding' | 'done' } | null>(
    null,
  );
  const step = state && state.projectId === projectId ? state.step : 'deciding';
  const bare = !hasFilterKeys(searchParams);
  const answering = status === 'first-load' || status === 'filtering';
  const { enabled, isResolving } = mine;
  const wanted = enabled && !unassignedOnly;

  useEffect(() => {
    if (projectId === null || step === 'done') return;
    const seed = () =>
      setSearchParams(
        (prev) => {
          const { filters } = parseSharedFilters(prev);
          return withSharedFilters(prev, { ...filters, owner: [OWNER_ME] });
        },
        { replace: true },
      );
    if (step === 'seeding') {
      // Another mount-time URL write can win over this one; write again while it is wanted.
      if (bare && wanted) seed();
      else if (bare || !answering) setState({ projectId, step: 'done' });
      return;
    }
    if (bare && online) {
      if (isResolving) return;
      if (wanted) {
        setState({ projectId, step: 'seeding' });
        seed();
        return;
      }
    }
    setState({ projectId, step: 'done' });
  }, [
    projectId,
    step,
    bare,
    answering,
    wanted,
    isResolving,
    online,
    searchParams,
    setSearchParams,
  ]);

  if (projectId === null || step === 'done' || !online) return false;
  if (step === 'seeding') return bare ? wanted : answering;
  return bare && (isResolving || wanted);
}
