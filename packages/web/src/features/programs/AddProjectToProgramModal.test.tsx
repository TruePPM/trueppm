import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { AddProjectToProgramModal } from './AddProjectToProgramModal';
import type { Methodology, Project } from '@/types';
import { auditDialogsAfterEach } from '@/test/a11y';

auditDialogsAfterEach();

const useProjects = vi.fn();
vi.mock('@/hooks/useProjects', () => ({
  useProjects: () => useProjects() as { data: Project[] | undefined; isLoading: boolean },
}));
vi.mock('@/hooks/useProgramMutations', () => ({
  useAssignProjectToProgram: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));

function project(name: string, methodology: Methodology, programId: string | null): Project {
  return {
    id: `proj-${name}`,
    name,
    colorDot: '#6B6965',
    healthState: 'unknown',
    openTaskCount: null,
    methodology,
    programId,
  };
}

function renderModal() {
  return render(
    <AddProjectToProgramModal programId="prog-1" programName="Riverside" onClose={() => {}} />,
  );
}

describe('AddProjectToProgramModal methodology chips + filter (#564)', () => {
  beforeEach(() => {
    useProjects.mockReturnValue({
      data: [
        project('Waterfall One', 'WATERFALL', null),
        project('Agile Two', 'AGILE', null),
        project('Hybrid Three', 'HYBRID', 'prog-other'),
        // already in THIS program → excluded as a no-op move
        project('Already Here', 'AGILE', 'prog-1'),
      ],
      isLoading: false,
    });
  });

  it('renders a methodology badge on each candidate row', () => {
    renderModal();
    expect(screen.getByText('Waterfall One')).toBeInTheDocument();
    // Title-case labels, not the shouty enum.
    expect(screen.getAllByText('Waterfall').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Agile').length).toBeGreaterThan(0);
    // The project already in this program is filtered out.
    expect(screen.queryByText('Already Here')).not.toBeInTheDocument();
  });

  it('narrows the visible rows by methodology when a filter chip is activated', () => {
    renderModal();
    expect(screen.getByText('Waterfall One')).toBeInTheDocument();
    expect(screen.getByText('Agile Two')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('radio', { name: 'Agile' }));

    expect(screen.queryByText('Waterfall One')).not.toBeInTheDocument();
    expect(screen.getByText('Agile Two')).toBeInTheDocument();
    expect(screen.queryByText('Hybrid Three')).not.toBeInTheDocument();
  });

  it('narrows by search and methodology together', () => {
    renderModal();
    fireEvent.change(screen.getByPlaceholderText('Search projects'), {
      target: { value: 'one' },
    });
    expect(screen.getByText('Waterfall One')).toBeInTheDocument();
    expect(screen.queryByText('Agile Two')).not.toBeInTheDocument();
  });

  it('shows a "no matches" status when the active filter hides every candidate', () => {
    useProjects.mockReturnValue({
      data: [project('Only Waterfall', 'WATERFALL', null)],
      isLoading: false,
    });
    renderModal();
    fireEvent.click(screen.getByRole('radio', { name: 'Agile' }));
    expect(screen.getByRole('status')).toHaveTextContent(/No projects match/i);
  });

  it('groups standalone vs in-another-program candidates', () => {
    renderModal();
    const standalone = screen.getByRole('heading', { name: /Standalone projects/i });
    expect(standalone).toBeInTheDocument();
    expect(within(standalone.parentElement as HTMLElement).getByText('Waterfall One')).toBeTruthy();
  });
});

describe('AddProjectToProgramModal candidate membership (ADR-1434)', () => {
  it('does not offer a WORKSPACE-visible project the caller is not a member of', () => {
    useProjects.mockReturnValue({
      data: [
        { ...project('Mine', 'AGILE', null), myRole: 300 },
        { ...project('Other Team', 'AGILE', null), myRole: null },
      ],
      isLoading: false,
    });
    renderModal();
    expect(screen.getByText('Mine')).toBeInTheDocument();
    expect(screen.queryByText('Other Team')).not.toBeInTheDocument();
  });
});

// These mocks have no QueryClient; the cut-off search itself is covered in
// useSearchableProjects.test.tsx.
const searchable = vi.hoisted(() => ({
  cutoff: null as { shown: number; total: number } | null,
  queries: [] as string[],
}));
vi.mock('@/hooks/useSearchableProjects', async () => {
  const { useProjects } = await import('@/hooks/useProjects');
  return {
    useSearchableProjects: (q: string) => {
      searchable.queries.push(q);
      return { ...useProjects(), cutoff: searchable.cutoff };
    },
  };
});

describe('AddProjectToProgramModal cut-off project list (#5619)', () => {
  it('says the list is cut off and hands the typed query to the server search', () => {
    searchable.cutoff = { shown: 1, total: 201 };
    useProjects.mockReturnValue({ data: [project('Near', 'AGILE', null)], isLoading: false });
    renderModal();
    expect(screen.getByText('Showing 1 of 201 projects — type to search the rest')).toBeVisible();
    fireEvent.change(screen.getByPlaceholderText('Search projects'), {
      target: { value: 'zephyr' },
    });
    expect(searchable.queries).toContain('zephyr');
    searchable.cutoff = null;
  });
});
