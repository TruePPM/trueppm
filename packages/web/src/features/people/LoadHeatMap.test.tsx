import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { PeopleLoadResponse } from '@/api/types';
import { LOAD_ESTIMATE_NOTE, LoadHeatMap } from './LoadHeatMap';

const DEF = 'Load = booked ÷ capacity, time off removed: server sentence.';

function payload(over: Partial<PeopleLoadResponse> = {}): PeopleLoadResponse {
  return {
    as_of: new Date().toISOString(),
    window: { start: '2026-03-02', end: '2026-03-15' },
    weeks: ['2026-03-02', '2026-03-09'],
    scope: {
      project_count: 2,
      withheld_project_count: 0,
      capacity_withheld_project_count: 0,
      program_id: null,
    },
    people: [
      {
        resource_id: 'r1',
        name: 'Alice Lee',
        initials: 'AL',
        job_role: 'Engineer',
        overallocated: true,
        peak_load_pct: 120,
        project_count: 2,
        cells: [
          { week_start: '2026-03-02', load_pct: 120, overallocated: true, reason: null },
          { week_start: '2026-03-09', load_pct: 45, overallocated: false, reason: null },
        ],
      },
      {
        resource_id: 'r2',
        name: 'Bo Park',
        initials: 'BP',
        job_role: '',
        overallocated: false,
        peak_load_pct: 30,
        project_count: 1,
        cells: [
          { week_start: '2026-03-02', load_pct: null, overallocated: false, reason: 'no_capacity' },
          { week_start: '2026-03-09', load_pct: 30, overallocated: false, reason: null },
        ],
      },
    ],
    over_allocated_count: 1,
    reason: null,
    definitions: { load_pct: DEF, over_allocated_count: 'x' },
    ...over,
  };
}

const props = { isLoading: false, isError: false, onRetry: vi.fn(), label: 'Load grid' };

describe('LoadHeatMap — booked in a week with no capacity (#5113)', () => {
  it('marks the cell over-allocated though it has no percent', () => {
    const data = payload();
    data.people[1].cells[0] = { ...data.people[1].cells[0], overallocated: true };
    render(<LoadHeatMap {...props} data={data} />);
    const cell = screen.getByRole('gridcell', {
      name: /^Bo Park, week of .*: no capacity, over-allocated$/,
    });
    expect(cell).toHaveTextContent('▲');
    expect(cell).not.toHaveTextContent('≈');
  });

  it('keeps the estimate marker when that booking is an estimate', () => {
    const data = payload();
    data.people[1].cells[0] = {
      ...data.people[1].cells[0],
      overallocated: true,
      includes_estimate: true,
    };
    render(<LoadHeatMap {...props} data={data} />);
    const cell = screen.getByRole('gridcell', {
      name: /^Bo Park, .*: no capacity, over-allocated, includes a full-time estimate$/,
    });
    expect(cell).toHaveTextContent('≈–');
  });
});

describe('LoadHeatMap estimate disclosure (#3882)', () => {
  it('marks an estimated week with ≈ and says what the grid estimates and leaves out', () => {
    const data = payload();
    data.people[0].cells[1] = { ...data.people[0].cells[1], includes_estimate: true };
    render(<LoadHeatMap {...props} data={data} />);
    const grid = screen.getByRole('grid', { name: 'Load grid' });
    const est = within(grid).getByRole('gridcell', {
      name: /Alice Lee, .*: 45% load, includes a full-time estimate$/,
    });
    expect(est).toHaveTextContent('≈45%');
    const plain = within(grid).getByRole('gridcell', { name: /Alice Lee, .*: 120% load/ });
    expect(plain).not.toHaveTextContent('≈');
    expect(screen.getByText(LOAD_ESTIMATE_NOTE)).toBeInTheDocument();
    expect(LOAD_ESTIMATE_NOTE).toContain(
      'A task whose assignee has no linked resource adds no load.',
    );
  });
});

describe('LoadHeatMap', () => {
  it('renders the server values, ▲ on over-allocated cells, and the server definition', () => {
    render(<LoadHeatMap {...props} data={payload()} />);
    const grid = screen.getByRole('grid', { name: 'Load grid' });
    const over = within(grid).getByRole('gridcell', {
      name: /Alice Lee, week of .*: 120% load, over-allocated/,
    });
    expect(over).toHaveTextContent('▲');
    expect(over).toHaveAttribute('data-band', 'gt115');
    const ok = within(grid).getByRole('gridcell', { name: /Alice Lee, .*: 45% load$/ });
    expect(ok).not.toHaveTextContent('▲');
    // A week with no capacity is a dash, not 0%.
    const off = within(grid).getByRole('gridcell', { name: /Bo Park, .*: no capacity/ });
    expect(off).toHaveTextContent('–');
    expect(screen.getByText(DEF, { exact: false })).toBeInTheDocument();
    expect(screen.getByRole('list', { name: 'Load legend' })).toHaveTextContent(
      '<40%40–59%60–79%80–100%▲101–115%▲>115%',
    );
  });

  it('has exactly one tabbable cell and moves it with the arrow keys', () => {
    render(<LoadHeatMap {...props} data={payload()} />);
    const cells = screen.getAllByRole('gridcell');
    expect(cells.filter((c) => c.tabIndex === 0)).toHaveLength(1);
    cells[0].focus();
    fireEvent.keyDown(cells[0], { key: 'ArrowRight' });
    expect(document.activeElement).toBe(cells[1]);
    fireEvent.keyDown(cells[1], { key: 'ArrowDown' });
    expect(document.activeElement).toBe(cells[3]);
    fireEvent.keyDown(cells[3], { key: 'Home' });
    expect(document.activeElement).toBe(cells[2]);
    fireEvent.keyDown(cells[2], { key: 'ArrowUp' });
    expect(document.activeElement).toBe(cells[0]);
  });

  it('shows a loading skeleton, a retryable error, and an empty state', () => {
    const onRetry = vi.fn();
    const { rerender } = render(<LoadHeatMap {...props} isLoading data={undefined} />);
    expect(screen.queryByRole('grid')).toBeNull();

    rerender(<LoadHeatMap {...props} isError onRetry={onRetry} data={undefined} />);
    expect(screen.getByText("Couldn't load team load.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    expect(onRetry).toHaveBeenCalled();

    rerender(
      <LoadHeatMap
        {...props}
        data={payload({ people: [], over_allocated_count: 0, reason: 'no_projects' })}
      />,
    );
    expect(screen.getByText('No bookings in this range')).toBeInTheDocument();
    // No upsell in the over-reach state (rule 231).
    expect(screen.queryByText(/enterprise|upgrade/i)).toBeNull();
  });

  it('says the team has to share its capacity signal when every project is withheld', () => {
    render(
      <LoadHeatMap
        {...props}
        data={payload({
          people: [],
          over_allocated_count: 0,
          reason: 'all_withheld',
          scope: {
            project_count: 0,
            withheld_project_count: 3,
            capacity_withheld_project_count: 2,
            program_id: null,
          },
        })}
      />,
    );
    expect(screen.getByText('Load is withheld for your projects')).toBeInTheDocument();
    expect(screen.getByText(/2 projects withheld/)).toBeInTheDocument();
    expect(screen.getByText(/share its capacity signal with your role band/)).toBeInTheDocument();
    expect(screen.queryByText(/ask a project owner/i)).toBeNull();
    expect(screen.queryByText(/enterprise|upgrade/i)).toBeNull();
  });

  it('shows the withheld count under a populated grid, and nothing when none', () => {
    const { rerender } = render(
      <LoadHeatMap
        {...props}
        data={payload({
          scope: {
            project_count: 2,
            withheld_project_count: 2,
            capacity_withheld_project_count: 1,
            program_id: null,
          },
        })}
      />,
    );
    expect(screen.getByText(/1 project withheld/)).toBeInTheDocument();
    rerender(<LoadHeatMap {...props} data={payload()} />);
    expect(screen.queryByText(/withheld/)).toBeNull();
  });

  it('shows no capacity note for projects withheld only for role', () => {
    render(
      <LoadHeatMap
        {...props}
        data={payload({
          scope: {
            project_count: 1,
            withheld_project_count: 1,
            capacity_withheld_project_count: 0,
            program_id: null,
          },
        })}
      />,
    );
    expect(screen.queryByText(/withheld/)).toBeNull();
  });
});
