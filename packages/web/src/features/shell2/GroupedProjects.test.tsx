import { fireEvent, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderWithRouter } from '@/test/utils';
import { ProjectsByStatus, ProjectsNotPinned } from './GroupedProjects';
import {
  groupByStatus,
  readWorkGrouping,
  writeWorkGrouping,
  type GroupableProject,
} from './workGrouping';

const summary = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock('@/hooks/useProjectsHealthSummary', () => ({
  useProjectsHealthSummary: () => summary.current,
}));

const project = (id: string, over: Partial<GroupableProject> = {}): GroupableProject => ({
  id,
  name: id,
  programId: null,
  ...over,
});
const headings = () => screen.queryAllByRole('heading', { level: 2 }).map((h) => h.textContent);

describe('groupByStatus', () => {
  it('orders worst first and gives drafts and unreported projects their own groups', () => {
    const groups = groupByStatus(
      [
        project('ok'),
        project('late'),
        project('new', { lifecycle: 'draft' }),
        project('unknown'),
        project('watch'),
        project('undated'),
      ],
      new Map([
        ['undated', 'not_computable'],
        ['ok', 'on_track'],
        ['late', 'critical'],
        ['watch', 'at_risk'],
      ]),
    );
    expect(groups.map((g) => [g.label, g.projects.map((p) => p.id).join()])).toEqual([
      ['Critical', 'late'],
      ['At risk', 'watch'],
      ['On track', 'ok'],
      ['Not computable', 'undated'],
      ['Draft', 'new'],
      ['No status', 'unknown'],
    ]);
  });
});

describe('ProjectsByStatus', () => {
  beforeEach(() => {
    summary.current = {
      data: [{ id: 'Atlas', healthBand: 'critical' }],
      isLoading: false,
      error: null,
      refetch: vi.fn(),
    };
  });

  it('links the program only when the server says it can be opened (#558)', () => {
    renderWithRouter(
      <ProjectsByStatus
        q=""
        projects={[
          project('Atlas', { programId: 'g1', programName: 'Open one', canOpenProgram: true }),
          project('Beacon', { programId: 'g2', programName: 'Closed one', canOpenProgram: false }),
          project('Cobalt', { programId: 'g3', programName: 'Unknown one' }),
        ]}
      />,
    );
    expect(headings()).toEqual(['Critical', 'No status']);
    expect(screen.getByRole('link', { name: 'Program Open one' })).toHaveAttribute(
      'href',
      '/programs/g1/overview',
    );
    for (const name of ['Closed one', 'Unknown one']) {
      expect(screen.getByText(name)).toBeInTheDocument();
      expect(screen.getByText(name).closest('a')).toBeNull();
    }
    expect(screen.getByRole('button', { name: 'Pin Beacon' })).toBeInTheDocument();
  });

  it('offers a pin to a member and not to a reader without a role', () => {
    renderWithRouter(
      <ProjectsByStatus
        q=""
        projects={[project('Atlas', { myRole: 100 }), project('Beacon', { myRole: null })]}
      />,
    );
    expect(screen.getByRole('button', { name: 'Pin Atlas' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Beacon' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Pin Beacon' })).toBeNull();
  });

  it('shows a retryable error rather than filing everything under No status', () => {
    const refetch = vi.fn();
    summary.current = { data: undefined, isLoading: false, error: new Error('x'), refetch };
    renderWithRouter(<ProjectsByStatus q="" projects={[project('Atlas')]} />);
    expect(headings()).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: /retry|try again/i }));
    expect(refetch).toHaveBeenCalled();
  });

  it('filters by the search box', () => {
    renderWithRouter(<ProjectsByStatus q="zzz" projects={[project('Atlas')]} />);
    expect(screen.getByText('Nothing matches.')).toBeInTheDocument();
  });
});

describe('ProjectsNotPinned', () => {
  it('lists what the Pinned section does not', () => {
    renderWithRouter(
      <ProjectsNotPinned q="" projects={[project('A', { isPinned: true }), project('B')]} />,
    );
    expect(headings()).toEqual(['Everything else · 1']);
    const list = screen.getByRole('list');
    expect(within(list).getAllByRole('listitem')).toHaveLength(1);
    expect(within(list).getByRole('link', { name: 'B' })).toBeInTheDocument();
  });

  it('says so when everything is pinned', () => {
    renderWithRouter(<ProjectsNotPinned q="" projects={[project('A', { isPinned: true })]} />);
    expect(screen.getByText('Everything is pinned.')).toBeInTheDocument();
  });
});

describe('grouping preference', () => {
  beforeEach(() => localStorage.clear());
  it('defaults to program, round-trips, and ignores a value it does not know', () => {
    expect(readWorkGrouping()).toBe('program');
    writeWorkGrouping('status');
    expect(readWorkGrouping()).toBe('status');
    localStorage.setItem('trueppm.work.grouping', 'color');
    expect(readWorkGrouping()).toBe('program');
  });
});
