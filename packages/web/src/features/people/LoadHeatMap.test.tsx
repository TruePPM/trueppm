import { act, fireEvent, render as rtlRender, screen, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PeopleLoadResponse } from '@/api/types';
import { LOAD_ESTIMATE_NOTE, LoadHeatMap } from './LoadHeatMap';
import { BOOKING_NOTE, BUSIEST_DAY_NOTE } from './loadMarks';
import type { PersonWeekDrawerProps } from './PersonWeekDrawer';

const drawer = vi.hoisted(() => ({ props: null as PersonWeekDrawerProps | null }));
vi.mock('./PersonWeekDrawer', () => ({
  PersonWeekDrawer: (p: PersonWeekDrawerProps) => {
    drawer.props = p;
    return <button onClick={p.onClose}>close drawer</button>;
  },
}));

const area = vi.hoisted(() => ({ off: false }));
vi.mock('@/features/capabilities/useCapabilities', () => ({
  useCapabilities: () => ({ isPathOff: () => area.off }),
}));

const render = (ui: ReactElement) => rtlRender(ui, { wrapper: MemoryRouter });

const DEF = 'Load = days counted ÷ capacity, time off removed: server sentence.';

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

describe('LoadHeatMap — non-human rows', () => {
  it('draws a square tile instead of initials', () => {
    const data = payload();
    data.people[1] = { ...data.people[1], resource_kind: 'machine' };
    render(<LoadHeatMap {...props} data={data} />);
    expect(screen.getByRole('img', { name: 'Machine' })).toBeInTheDocument();
    expect(screen.queryByText('BP')).not.toBeInTheDocument();
    expect(screen.getByText('AL')).toBeInTheDocument();
  });
});

describe('LoadHeatMap — bookings and the busiest day', () => {
  const withCell = (flags: Partial<PeopleLoadResponse['people'][0]['cells'][0]>) => {
    const data = payload();
    data.people[1].cells[1] = { ...data.people[1].cells[1], ...flags };
    return data;
  };

  it('marks a week that is all booking, and says so in words', () => {
    render(
      <LoadHeatMap {...props} data={withCell({ includes_booking: true, booking_only: true })} />,
    );
    const cell = screen.getByRole('gridcell', {
      name: /^Bo Park, .*: 30% load, all from a booking$/,
    });
    expect(cell.querySelector('[data-mark="booking"]')).not.toBeNull();
    expect(screen.getByText(BOOKING_NOTE)).toBeInTheDocument();
    expect(screen.queryByText(BUSIEST_DAY_NOTE)).not.toBeInTheDocument();
  });

  it('tells a part-booked week from one that is all booking', () => {
    render(
      <LoadHeatMap {...props} data={withCell({ includes_booking: true, booking_only: false })} />,
    );
    expect(
      screen.getByRole('gridcell', { name: /^Bo Park, .*: 30% load, part from a booking$/ }),
    ).toBeInTheDocument();
  });

  it('marks a week under 100% whose busiest day is over, and keeps its color', () => {
    render(<LoadHeatMap {...props} data={withCell({ busiest_day_over: true })} />);
    const cell = screen.getByRole('gridcell', {
      name: /^Bo Park, .*: 30% load, over capacity on its busiest day$/,
    });
    expect(cell).toHaveTextContent('△');
    expect(cell).toHaveAttribute('data-band', 'lt40');
    expect(screen.getByText(BUSIEST_DAY_NOTE)).toBeInTheDocument();
  });

  it('leaves an over-allocated week with ▲ alone, and an unmarked grid without notes', () => {
    const data = payload();
    data.people[0].cells[0] = { ...data.people[0].cells[0], busiest_day_over: true };
    render(<LoadHeatMap {...props} data={data} />);
    const cell = screen.getByRole('gridcell', {
      name: /^Alice Lee, .*: 120% load, over-allocated$/,
    });
    expect(cell).toHaveTextContent('▲');
    expect(cell).not.toHaveTextContent('△');
    expect(screen.queryByText(BUSIEST_DAY_NOTE)).not.toBeInTheDocument();
    expect(screen.queryByText(BOOKING_NOTE)).not.toBeInTheDocument();
  });
});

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
    expect(screen.getByText('No load in this range')).toBeInTheDocument();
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

describe('LoadHeatMap person links (#5589)', () => {
  afterEach(() => {
    area.off = false;
  });

  it('links each name to the Directory record without adding a tab stop', () => {
    render(<LoadHeatMap {...props} data={payload()} />);
    const alice = screen.getByRole('link', { name: 'Alice Lee' });
    expect(alice).toHaveAttribute('href', '/people?view=directory&person=r1');
    expect(alice).toHaveAttribute('tabindex', '-1');

    const first = screen.getByRole('gridcell', { name: /^Alice Lee, week of Mar 2/ });
    act(() => first.focus());
    act(() => {
      fireEvent.keyDown(first, { key: 'ArrowLeft' });
    });
    expect(alice).toHaveFocus();
    expect(alice).toHaveAttribute('tabindex', '0');
    act(() => {
      fireEvent.keyDown(alice, { key: 'ArrowDown' });
    });
    expect(screen.getByRole('link', { name: 'Bo Park' })).toHaveFocus();
  });

  it('shows plain names when the reader cannot open the Directory', () => {
    area.off = true;
    render(<LoadHeatMap {...props} data={payload()} />);
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    expect(screen.getByRole('rowheader', { name: /Alice Lee/ })).toBeInTheDocument();
    const first = screen.getByRole('gridcell', { name: /^Alice Lee, week of Mar 2/ });
    act(() => first.focus());
    act(() => {
      fireEvent.keyDown(first, { key: 'ArrowLeft' });
    });
    expect(first).toHaveFocus();
  });
});

describe('LoadHeatMap opening a week (#5615)', () => {
  const cell = (name: RegExp) => screen.getByRole('gridcell', { name });

  it.each([
    ['a click', (el: HTMLElement) => fireEvent.click(el)],
    ['Enter', (el: HTMLElement) => fireEvent.keyDown(el, { key: 'Enter' })],
    ['Space', (el: HTMLElement) => fireEvent.keyDown(el, { key: ' ' })],
  ])('opens the person and week of the cell on %s, and closes', (_how, activate) => {
    const scope = {
      project_count: 1,
      withheld_project_count: 3,
      capacity_withheld_project_count: 2,
      program_id: 'prog-1',
    };
    render(<LoadHeatMap {...props} data={payload({ scope })} />);
    expect(screen.queryByText('close drawer')).not.toBeInTheDocument();

    activate(cell(/^Bo Park, week of Mar 9/));

    expect(drawer.props).toMatchObject({
      resourceId: 'r2',
      name: 'Bo Park',
      initials: 'BP',
      weekStart: '2026-03-09',
      programId: 'prog-1',
    });
    expect(drawer.props?.withheld).toMatch(/^2 projects withheld/);
    fireEvent.click(screen.getByText('close drawer'));
    expect(screen.queryByText('close drawer')).not.toBeInTheDocument();
  });

  it('says every cell opens a dialog, a week with no capacity too, and arrows open nothing', () => {
    render(<LoadHeatMap {...props} data={payload()} />);
    for (const c of screen.getAllByRole('gridcell')) {
      expect(c).toHaveAttribute('aria-haspopup', 'dialog');
    }
    expect(
      screen.getByText('Open a week to see the projects, bookings and tasks in it.'),
    ).toBeVisible();
    fireEvent.keyDown(cell(/^Alice Lee, week of Mar 2/), { key: 'ArrowRight' });
    expect(screen.queryByText('close drawer')).not.toBeInTheDocument();
    fireEvent.click(cell(/^Bo Park, .*no capacity/));
    expect(screen.getByText('close drawer')).toBeInTheDocument();
  });
});
