import type { ListCutoff } from '@/hooks/useSearchableProjects';

interface Props {
  cutoff: ListCutoff | null | undefined;
  /** True where a search box beside the notice reaches the projects not listed. */
  searchable?: boolean;
  className?: string;
}

/** "Showing N of M projects", for a list that the one-page project read cut short (#5619). */
export function ProjectCutoffNotice({ cutoff, searchable = false, className = '' }: Props) {
  if (!cutoff) return null;
  return (
    <p role="status" className={`text-xs text-neutral-text-secondary ${className}`}>
      Showing {cutoff.shown} of {cutoff.total} projects
      {searchable ? ' — type to search the rest' : ''}
    </p>
  );
}
