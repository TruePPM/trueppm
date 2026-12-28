import { useQuery } from '@tanstack/react-query';
import { fetchAllPages } from '@/api/pagination';
import { knownHealthBand, type HealthBand, type ProgramHealthReason } from '@/lib/healthBand';

/** One row of `GET /programs/health-summary/`, the fields this client reads. */
interface ProgramHealthSummary {
  id: string;
  name: string;
  health_band: string;
  health_reason: ProgramHealthReason | null;
}

export interface ProgramHealthRow {
  id: string;
  name: string;
  /** The program's own band, as its overview prints it. Never derived here. */
  healthBand: HealthBand;
  /** Why the band is not computable; null when it was computed. */
  healthReason: ProgramHealthReason | null;
}

export interface UseProgramsHealthSummaryResult {
  data: ProgramHealthRow[] | undefined;
  isLoading: boolean;
  error: Error | null;
  refetch: () => void;
}

/**
 * GET /api/v1/programs/health-summary/ — each program's own health band, for the
 * programs the caller is a member of (ADR-1464 §5).
 *
 * Rows sit side by side: never count, rank or combine them, which would be a health
 * figure across programs. A program with no row has no band to show for this person.
 *
 * The key sits UNDER `projectsHealthSummary` on purpose. A program's band is its worst
 * project's, so whatever makes a project's badge stale makes the program's stale too, and
 * every existing invalidation of that key reaches this one by prefix.
 */
export function useProgramsHealthSummary(): UseProgramsHealthSummaryResult {
  const query = useQuery({
    queryKey: ['projectsHealthSummary', 'programs'],
    queryFn: async () => {
      const rows = await fetchAllPages<ProgramHealthSummary>('/programs/health-summary/');
      return rows.map(
        (r): ProgramHealthRow => ({
          id: r.id,
          name: r.name,
          healthBand: knownHealthBand(r.health_band),
          healthReason: r.health_reason,
        }),
      );
    },
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });

  return {
    data: query.data,
    isLoading: query.isLoading,
    // As useProjectsHealthSummary: an error mid-refetch is usually the token refresh.
    error: query.isError && !query.isFetching ? query.error : null,
    refetch: () => void query.refetch(),
  };
}
