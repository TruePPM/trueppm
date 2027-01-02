import { describe, it, expect } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { TaskSummaryStrip } from './TaskSummaryStrip';
import type { Task } from '@/types';

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 't1',
    name: 'Design sprint',
    start: '2026-04-06',
    finish: '2026-04-20',
    duration: 14,
    progress: 50,
    isSummary: false,
    isMilestone: false,
    isCritical: false,
    isComplete: false,
    parentId: null,
    wbs: '1.1',
    status: 'IN_PROGRESS',
    assignees: [{ resourceId: 'r1', name: 'Jane Smith', units: 1 }],
    totalFloat: 5,
    ...overrides,
  } as unknown as Task;
}

describe('TaskSummaryStrip', () => {
  describe('read/edit split (#2424)', () => {
    it('does not render Status, Finish or Float — each is edited or computed below', () => {
      // The rule: the strip is the READ surface, the sections below are the EDIT
      // surface, and a value belongs to exactly one. Status is a select ~150px
      // down; Finish and Float are in the Schedule grid.
      render(<TaskSummaryStrip task={makeTask({ status: 'IN_PROGRESS', totalFloat: 5 })} />);
      expect(screen.queryByRole('group', { name: 'Status' })).not.toBeInTheDocument();
      expect(screen.queryByRole('group', { name: 'Finish' })).not.toBeInTheDocument();
      expect(screen.queryByRole('group', { name: 'Target finish' })).not.toBeInTheDocument();
      expect(screen.queryByRole('group', { name: 'Float' })).not.toBeInTheDocument();
      expect(screen.queryByText('In progress')).not.toBeInTheDocument();
      expect(screen.queryByText('5d float')).not.toBeInTheDocument();
    });

    it('declares itself read only', () => {
      render(<TaskSummaryStrip task={makeTask()} />);
      expect(screen.getByText('read only')).toBeInTheDocument();
    });

    it('keeps only the values carried nowhere else in the drawer', () => {
      // WBS lives in the drawer header and recent changes in DrawerRecentActivity
      // directly above, so re-rendering either here would be a new duplicate.
      render(<TaskSummaryStrip task={makeTask({ wbs: '1.1' })} />);
      expect(screen.getByRole('group', { name: 'Owner' })).toBeInTheDocument();
      expect(screen.getByRole('group', { name: 'Baseline' })).toBeInTheDocument();
      expect(screen.queryByText('1.1')).not.toBeInTheDocument();
    });
  });

  it('renders the owner name and Unassigned fallback', () => {
    render(<TaskSummaryStrip task={makeTask()} />);
    expect(screen.getByText('Jane Smith')).toBeInTheDocument();

    render(<TaskSummaryStrip task={makeTask({ assignees: [] })} />);
    expect(screen.getByText('Unassigned')).toBeInTheDocument();
  });

  it('shows an over-allocation note with an accessible reason', () => {
    render(<TaskSummaryStrip task={makeTask({ assigneeIsOverallocated: true })} />);
    expect(screen.getByText('over-allocated')).toBeInTheDocument();
    const note = screen.getByRole('note', { name: /Jane Smith is over-allocated/ });
    expect(within(note).getByTestId('overalloc-glyph')).toHaveTextContent('▲');
  });

  it('draws no over-allocation glyph for an owner within capacity', () => {
    render(<TaskSummaryStrip task={makeTask({ assigneeIsOverallocated: false })} />);
    expect(screen.queryByTestId('overalloc-glyph')).toBeNull();
  });

  it('does not name a fixed 1.0 threshold in the over-allocation tooltip', () => {
    // The server compares against the assignee's capacity ON THIS PROJECT (roster
    // units_override, else the resource's max_units, else 1.0) — it stopped being a
    // flat 1.0. A tooltip that still says "exceeds 1.0" is wrong for anyone with an
    // override or a non-1.0 resource.
    render(<TaskSummaryStrip task={makeTask({ assigneeIsOverallocated: true })} />);
    const note = screen.getByRole('note', { name: /Jane Smith is over-allocated/ });
    expect(note).not.toHaveAttribute('title');
    fireEvent.focus(note);
    const tooltip = screen.getByRole('tooltip');
    expect(tooltip).toHaveTextContent('capacity on this project');
    expect(tooltip.textContent).not.toMatch(/1\.0/);
  });

  it('discloses an estimated load in the over-allocation tooltip only when flagged', () => {
    const { unmount } = render(
      <TaskSummaryStrip
        task={makeTask({ assigneeIsOverallocated: true, assigneeLoadIncludesEstimate: true })}
      />,
    );
    fireEvent.focus(screen.getByRole('note', { name: /Jane Smith is over-allocated/ }));
    expect(screen.getByRole('tooltip')).toHaveTextContent(
      'Includes tasks with no tracked units, assumed full-time.',
    );
    expect(screen.getByRole('tooltip')).toHaveTextContent(
      'Bookings made on the Team tab are not counted here.',
    );
    unmount();

    render(<TaskSummaryStrip task={makeTask({ assigneeIsOverallocated: true })} />);
    fireEvent.focus(screen.getByRole('note', { name: /Jane Smith is over-allocated/ }));
    expect(screen.getByRole('tooltip').textContent).not.toMatch(/no tracked units/);
  });

  describe('baseline chip', () => {
    it('pairs its tint with a signed day count, never color alone', () => {
      render(
        <TaskSummaryStrip
          task={makeTask({ finish: '2026-04-24', baselineFinish: '2026-04-20' })}
        />,
      );
      expect(screen.getByText('+4d')).toBeInTheDocument();
    });

    it('says so in words when the task is on baseline', () => {
      render(
        <TaskSummaryStrip
          task={makeTask({ finish: '2026-04-20', baselineFinish: '2026-04-20' })}
        />,
      );
      expect(screen.getByText('On baseline')).toBeInTheDocument();
    });

    it('shows the server working-time variance over the shown-day difference (#4203)', () => {
      // A milestone baselined at the end of Friday Apr 17 and now shown at the
      // start of Monday Apr 20 has not moved in working time: the shown days
      // differ by 3, the server says 0, and the server wins.
      render(
        <TaskSummaryStrip
          task={makeTask({
            finish: '2026-04-20',
            baselineFinish: '2026-04-17',
            baselineFinishVarianceDays: 0,
          })}
        />,
      );
      expect(screen.getByText('On baseline')).toBeInTheDocument();
      expect(screen.queryByText('+3d')).not.toBeInTheDocument();
    });

    it('reads "No baseline" when the task is not baselined', () => {
      render(<TaskSummaryStrip task={makeTask({ baselineFinish: undefined })} />);
      expect(screen.getByText('No baseline')).toBeInTheDocument();
    });
  });

  describe('FLAGS band', () => {
    it('does not render at all when there are no flags', () => {
      // Not an empty band, not a "No flags" placeholder, no reserved height.
      render(<TaskSummaryStrip task={makeTask({ totalFloat: 5 })} />);
      expect(screen.queryByRole('group', { name: 'Flags' })).not.toBeInTheDocument();
      expect(screen.queryByText('Flags')).not.toBeInTheDocument();
    });

    it('shows a Blocked flag from a human blocker reason', () => {
      render(<TaskSummaryStrip task={makeTask({ blockedReason: 'waiting on legal' })} />);
      expect(screen.getByRole('group', { name: 'Flags' })).toBeInTheDocument();
      expect(screen.getByText('Blocked')).toBeInTheDocument();
    });

    it('raises negative float as a real flag', () => {
      // The one float value that IS an exception: the task is already behind the
      // date the plan needs it to hold.
      render(<TaskSummaryStrip task={makeTask({ totalFloat: -3 })} />);
      expect(screen.getByText('Negative float -3d')).toBeInTheDocument();
    });

    it('does not treat plain positive float or critical-path membership as flags', () => {
      // Float is a metric every task has; the Schedule strip carries its own
      // critical banner. Either here would be a third copy.
      render(<TaskSummaryStrip task={makeTask({ isCritical: true, totalFloat: 0 })} />);
      expect(screen.queryByRole('group', { name: 'Flags' })).not.toBeInTheDocument();
    });
  });
});
