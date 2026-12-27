import { axiosRefusal } from '@/test/axiosError';
import { refuseFieldWrite } from '@/test/fieldWrites';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, screen, fireEvent } from '@testing-library/react';
import { renderWithProviders } from '@/test/utils';
import { OverviewSection } from './OverviewSection';
import type { Task } from '@/types';
import { ROLE_VIEWER, ROLE_MEMBER, ROLE_ADMIN } from '@/lib/roles';
import { auditDialogsAfterEach } from '@/test/a11y';

auditDialogsAfterEach();

// ---------------------------------------------------------------------------
// Module mocks
// ---------------------------------------------------------------------------

const mockTasks: Task[] = [];
vi.mock('@/hooks/useScheduleTasks', () => ({
  useScheduleTasks: () => ({ tasks: mockTasks, links: [], isLoading: false, error: null }),
}));

const updateMock = vi.fn();
const mockParseProgressAnchorError = vi.hoisted(() =>
  vi.fn(
    () =>
      null as null | {
        code: 'progress_requires_anchor';
        detail: string;
        suggested_action: 'set_planned_start' | 'assign_sprint';
      },
  ),
);

vi.mock('@/hooks/useTaskMutations', () => ({
  useUpdateTask: () => ({ mutate: updateMock, isPending: false }),
  parseProgressAnchorError: mockParseProgressAnchorError,
}));

// ResourceAssignmentSection makes its own queries — stub it out with a
// detectable marker so tests can assert on its presence/absence (issue #1754:
// the assignee control is hidden, not just disabled, on a phase row).
vi.mock('../ResourceAssignmentSection', () => ({
  ResourceAssignmentSection: () => <div data-testid="resource-assignment-section" />,
}));

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const baseTask: Task = {
  id: 't1',
  wbs: '1',
  name: 'Widget work',
  start: '2026-04-01',
  finish: '2026-04-10',
  duration: 7,
  progress: 40,
  parentId: null,
  isCritical: false,
  isComplete: false,
  isSummary: false,
  isMilestone: false,
  status: 'IN_PROGRESS',
  assignees: [],
  notes: '',
  optimisticDuration: null,
  mostLikelyDuration: null,
  pessimisticDuration: null,
  estimateStatus: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  mockTasks.splice(0, mockTasks.length, baseTask);
  mockParseProgressAnchorError.mockReturnValue(null);
});

// ---------------------------------------------------------------------------
// Status selector (#405)
// ---------------------------------------------------------------------------

describe('OverviewSection — rolled-up status (#3531)', () => {
  it('derived status: no select, derived pill and the structural-refusal copy', () => {
    mockTasks.splice(0, 1, {
      ...baseTask,
      isSummary: true,
      isPhase: true,
      statusSource: 'derived',
      statusRollupCount: 4,
    });
    renderWithProviders(<OverviewSection taskId="t1" projectId="p1" canEdit />);
    expect(screen.queryByRole('combobox', { name: /Task status/i })).not.toBeInTheDocument();
    expect(screen.getByTestId('status-pill-derived')).toBeInTheDocument();
    expect(
      screen.getByText('Rolled up from 4 tasks in this phase. Not editable by anyone.'),
    ).toBeInTheDocument();
  });

  it('none status: em dash, no select', () => {
    mockTasks.splice(0, 1, {
      ...baseTask,
      isSummary: true,
      statusSource: 'none',
      statusRollupCount: 0,
    });
    renderWithProviders(<OverviewSection taskId="t1" projectId="p1" canEdit />);
    expect(screen.queryByRole('combobox', { name: /Task status/i })).not.toBeInTheDocument();
    expect(screen.getByTestId('status-none')).toBeInTheDocument();
  });
});

describe('OverviewSection — status select', () => {
  it('says progress was set to 100% on a COMPLETE task (#5356)', () => {
    mockTasks.splice(0, 1, { ...baseTask, status: 'COMPLETE', progress: 100 });
    renderWithProviders(<OverviewSection taskId="t1" projectId="p1" canEdit />);
    expect(screen.getByText('Set to 100% on Complete')).toBeInTheDocument();
    expect(screen.queryByText(/Zeroed/)).not.toBeInTheDocument();
  });

  it('renders an editable status select for leaf tasks', () => {
    renderWithProviders(<OverviewSection taskId="t1" projectId="p1" canEdit />);
    expect(screen.getByRole('combobox', { name: /Task status/i })).toBeInTheDocument();
  });

  it('select reflects the current task status', () => {
    renderWithProviders(<OverviewSection taskId="t1" projectId="p1" canEdit />);
    const select = screen.getByRole('combobox', { name: /Task status/i });
    expect(select).toHaveValue('IN_PROGRESS');
  });

  it('fires updateTask on status change', () => {
    renderWithProviders(<OverviewSection taskId="t1" projectId="p1" canEdit />);
    const select = screen.getByRole('combobox', { name: /Task status/i });
    fireEvent.change(select, { target: { value: 'REVIEW' } });
    expect(updateMock).toHaveBeenCalledWith(
      expect.objectContaining({ id: 't1', status: 'REVIEW' }),
    );
  });

  it('shows BacklogDemoteConfirmDialog when demoting from IN_PROGRESS to BACKLOG', () => {
    renderWithProviders(<OverviewSection taskId="t1" projectId="p1" canEdit />);
    const select = screen.getByRole('combobox', { name: /Task status/i });
    fireEvent.change(select, { target: { value: 'BACKLOG' } });
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('fires updateTask with BACKLOG after demotion is confirmed', () => {
    renderWithProviders(<OverviewSection taskId="t1" projectId="p1" canEdit />);
    const select = screen.getByRole('combobox', { name: /Task status/i });
    fireEvent.change(select, { target: { value: 'BACKLOG' } });
    fireEvent.click(screen.getByRole('button', { name: /Move to Backlog/i }));
    expect(updateMock).toHaveBeenCalledWith(
      expect.objectContaining({ id: 't1', status: 'BACKLOG' }),
    );
  });

  it('cancels demotion without firing updateTask', () => {
    renderWithProviders(<OverviewSection taskId="t1" projectId="p1" canEdit />);
    const select = screen.getByRole('combobox', { name: /Task status/i });
    fireEvent.change(select, { target: { value: 'BACKLOG' } });
    fireEvent.click(screen.getByRole('button', { name: /Cancel/i }));
    expect(updateMock).not.toHaveBeenCalled();
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });

  it('does not show BacklogDemoteDialog when moving from NOT_STARTED to BACKLOG', () => {
    mockTasks.splice(0, mockTasks.length, { ...baseTask, status: 'NOT_STARTED' });
    renderWithProviders(<OverviewSection taskId="t1" projectId="p1" canEdit />);
    const select = screen.getByRole('combobox', { name: /Task status/i });
    fireEvent.change(select, { target: { value: 'BACKLOG' } });
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(updateMock).toHaveBeenCalledWith(expect.objectContaining({ status: 'BACKLOG' }));
  });

  it('shows read-only status text for summary tasks (no select)', () => {
    mockTasks.splice(0, mockTasks.length, { ...baseTask, isSummary: true });
    renderWithProviders(<OverviewSection taskId="t1" projectId="p1" canEdit />);
    expect(screen.queryByRole('combobox', { name: /Task status/i })).not.toBeInTheDocument();
    expect(screen.getByText(/In progress/i)).toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// Progress field (#406)
// ---------------------------------------------------------------------------

describe('OverviewSection — progress field', () => {
  it('renders a progress slider for leaf tasks', () => {
    renderWithProviders(<OverviewSection taskId="t1" projectId="p1" canEdit />);
    expect(screen.getByRole('slider', { name: /Task progress/i })).toBeInTheDocument();
  });

  it('pre-fills with the current progress value', () => {
    renderWithProviders(<OverviewSection taskId="t1" projectId="p1" canEdit />);
    expect(screen.getByRole('slider', { name: /Task progress/i })).toHaveValue('40');
  });

  it('fires updateTask with percent_complete on blur', () => {
    renderWithProviders(<OverviewSection taskId="t1" projectId="p1" canEdit />);
    const input = screen.getByRole('slider', { name: /Task progress/i });
    fireEvent.change(input, { target: { value: '75' } });
    fireEvent.blur(input);
    expect(updateMock).toHaveBeenCalledWith(
      expect.objectContaining({ id: 't1', percent_complete: 75 }),
      expect.any(Object),
    );
  });

  it('clamps values above 100 and routes through the #2639 auto-status confirmation', () => {
    // Clamping to exactly 100 on an IN_PROGRESS task triggers the auto-status
    // confirm gate (#2639) — the PATCH only fires after the user confirms.
    renderWithProviders(<OverviewSection taskId="t1" projectId="p1" canEdit />);
    const input = screen.getByRole('slider', { name: /Task progress/i });
    fireEvent.change(input, { target: { value: '150' } });
    fireEvent.blur(input);
    expect(updateMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /Send to Review/i }));
    expect(updateMock).toHaveBeenCalledWith(
      expect.objectContaining({ percent_complete: 100 }),
      expect.any(Object),
    );
  });

  it('clamps values below 0', () => {
    renderWithProviders(<OverviewSection taskId="t1" projectId="p1" canEdit />);
    const input = screen.getByRole('slider', { name: /Task progress/i });
    fireEvent.change(input, { target: { value: '-5' } });
    fireEvent.blur(input);
    expect(updateMock).toHaveBeenCalledWith(
      expect.objectContaining({ percent_complete: 0 }),
      expect.any(Object),
    );
  });

  // #2172 — keyboard stepping must not PATCH per arrow keyup. The value stays
  // live locally (aria-valuenow) while commits debounce to a single request.
  it('does not fire a PATCH per keyboard step; commits once after the debounce', () => {
    vi.useFakeTimers();
    try {
      renderWithProviders(<OverviewSection taskId="t1" projectId="p1" canEdit />);
      const input = screen.getByRole('slider', { name: /Task progress/i });
      // Simulate three arrow steps (each fires change + keyup on a range input).
      for (const v of ['41', '42', '43']) {
        fireEvent.change(input, { target: { value: v } });
        fireEvent.keyUp(input, { key: 'ArrowUp' });
      }
      // No commit yet — the value is only live locally.
      expect(updateMock).not.toHaveBeenCalled();
      expect(input).toHaveValue('43');

      act(() => {
        vi.advanceTimersByTime(500);
      });
      expect(updateMock).toHaveBeenCalledTimes(1);
      expect(updateMock).toHaveBeenCalledWith(
        expect.objectContaining({ id: 't1', percent_complete: 43 }),
        expect.any(Object),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('commits immediately on Enter without waiting for the debounce', () => {
    vi.useFakeTimers();
    try {
      renderWithProviders(<OverviewSection taskId="t1" projectId="p1" canEdit />);
      const input = screen.getByRole('slider', { name: /Task progress/i });
      fireEvent.change(input, { target: { value: '60' } });
      fireEvent.keyUp(input, { key: 'Enter' });
      expect(updateMock).toHaveBeenCalledTimes(1);
      expect(updateMock).toHaveBeenCalledWith(
        expect.objectContaining({ percent_complete: 60 }),
        expect.any(Object),
      );
      // A trailing debounce must not double-commit.
      act(() => {
        vi.advanceTimersByTime(500);
      });
      expect(updateMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('blur after keyboard stepping commits once (no double PATCH)', () => {
    vi.useFakeTimers();
    try {
      renderWithProviders(<OverviewSection taskId="t1" projectId="p1" canEdit />);
      const input = screen.getByRole('slider', { name: /Task progress/i });
      fireEvent.change(input, { target: { value: '55' } });
      fireEvent.keyUp(input, { key: 'ArrowUp' });
      fireEvent.blur(input); // commits immediately and cancels the pending debounce
      expect(updateMock).toHaveBeenCalledTimes(1);
      act(() => {
        vi.advanceTimersByTime(500);
      });
      expect(updateMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('disables the progress input when status is COMPLETE', () => {
    mockTasks.splice(0, mockTasks.length, { ...baseTask, status: 'COMPLETE', progress: 100 });
    renderWithProviders(<OverviewSection taskId="t1" projectId="p1" canEdit />);
    expect(screen.getByRole('slider', { name: /Task progress/i })).toBeDisabled();
  });

  it('renders read-only progress for summary tasks', () => {
    mockTasks.splice(0, mockTasks.length, { ...baseTask, isSummary: true, progress: 55 });
    renderWithProviders(<OverviewSection taskId="t1" projectId="p1" canEdit />);
    expect(screen.queryByRole('slider')).not.toBeInTheDocument();
    expect(screen.getByText(/55%/)).toBeInTheDocument();
    expect(screen.getByText(/rolled up/i)).toBeInTheDocument();
  });

  it('keeps a refused status and progress in their controls, each with its own reason (#3261)', () => {
    renderWithProviders(<OverviewSection taskId="t1" projectId="p1" canEdit />);
    const status = screen.getByRole('combobox', { name: 'Task status' });
    fireEvent.change(status, { target: { value: 'REVIEW' } });
    act(() =>
      refuseFieldWrite(updateMock.mock.calls[0][0], axiosRefusal(400, { detail: 'Not yet.' })),
    );
    expect(status).toHaveValue('REVIEW');
    expect(screen.getByRole('alert')).toHaveTextContent('Not saved. Not yet.');
    fireEvent.click(screen.getByRole('button', { name: /^Revert Status of/ }));
    expect(status).not.toHaveValue('REVIEW');

    const slider = screen.getByRole('slider', { name: /Task progress/i });
    fireEvent.change(slider, { target: { value: '60' } });
    fireEvent.blur(slider);
    act(() =>
      refuseFieldWrite(updateMock.mock.calls[1][0], axiosRefusal(400, { detail: 'Locked.' })),
    );
    expect(slider).toHaveValue('60');
    expect(screen.getByRole('alert')).toHaveTextContent('Not saved. Locked.');
  });

  // ----- Pass 3: edge cases — anchor error, no-op blur, non-numeric reset ----

  it('shows the progress anchor error message when the API rejects with progress_requires_anchor', async () => {
    // Make mutate invoke onError synchronously so the state update fires in the same tick.
    updateMock.mockImplementationOnce(
      (_payload: unknown, options?: { onError?: (err: Error) => void }) => {
        options?.onError?.(new Error('anchor'));
      },
    );
    mockParseProgressAnchorError.mockReturnValueOnce({
      code: 'progress_requires_anchor' as const,
      detail: 'Cannot record progress without a planned start date or sprint assignment.',
      suggested_action: 'set_planned_start' as const,
    });
    renderWithProviders(<OverviewSection taskId="t1" projectId="p1" canEdit />);
    const input = screen.getByRole('slider', { name: /Task progress/i });
    fireEvent.change(input, { target: { value: '75' } });
    fireEvent.blur(input);
    expect(await screen.findByText(/Set a Planned Start/)).toHaveTextContent(
      'Set a Planned Start date (or assign a sprint) before recording progress.',
    );
  });

  it('does not call updateTask when the progress slider is released without a change', () => {
    renderWithProviders(<OverviewSection taskId="t1" projectId="p1" canEdit />);
    const input = screen.getByRole('slider', { name: /Task progress/i });
    // Blur without ever calling fireEvent.change → localProgress stays null.
    fireEvent.blur(input);
    expect(updateMock).not.toHaveBeenCalled();
  });

  // ----- Numeric exact-value input alongside the slider (#1047) -------------

  it('renders a numeric progress input alongside the slider, pre-filled', () => {
    renderWithProviders(<OverviewSection taskId="t1" projectId="p1" canEdit />);
    const numeric = screen.getByRole('spinbutton', { name: /Task progress/i });
    expect(numeric).toHaveValue(40);
  });

  it('typing an exact value in the numeric input commits it on blur', () => {
    renderWithProviders(<OverviewSection taskId="t1" projectId="p1" canEdit />);
    const numeric = screen.getByRole('spinbutton', { name: /Task progress/i });
    fireEvent.change(numeric, { target: { value: '83' } });
    fireEvent.blur(numeric);
    expect(updateMock).toHaveBeenCalledWith(
      expect.objectContaining({ id: 't1', percent_complete: 83 }),
      expect.any(Object),
    );
  });

  it('keeps the slider in sync with the numeric input before commit', () => {
    renderWithProviders(<OverviewSection taskId="t1" projectId="p1" canEdit />);
    const numeric = screen.getByRole('spinbutton', { name: /Task progress/i });
    fireEvent.change(numeric, { target: { value: '83' } });
    // Both controls read the same localProgress, so the slider tracks the typed value.
    expect(screen.getByRole('slider', { name: /Task progress/i })).toHaveValue('83');
  });

  it('clamps out-of-range numeric input to 0–100, gated by the #2639 auto-status confirmation', () => {
    renderWithProviders(<OverviewSection taskId="t1" projectId="p1" canEdit />);
    const numeric = screen.getByRole('spinbutton', { name: /Task progress/i });
    fireEvent.change(numeric, { target: { value: '150' } });
    fireEvent.blur(numeric);
    expect(updateMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /Send to Review/i }));
    expect(updateMock).toHaveBeenCalledWith(
      expect.objectContaining({ percent_complete: 100 }),
      expect.any(Object),
    );
  });

  it('disables the numeric input when status is COMPLETE', () => {
    mockTasks.splice(0, mockTasks.length, { ...baseTask, status: 'COMPLETE', progress: 100 });
    renderWithProviders(<OverviewSection taskId="t1" projectId="p1" canEdit />);
    expect(screen.getByRole('spinbutton', { name: /Task progress/i })).toBeDisabled();
  });

  it('renders no numeric input for read-only (non-editable) callers', () => {
    renderWithProviders(
      <OverviewSection taskId="t1" projectId="p1" userRole={ROLE_VIEWER} canEdit={false} />,
    );
    expect(screen.queryByRole('spinbutton', { name: /Task progress/i })).not.toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// Progress-to-100 auto-status confirmation (#2639)
//
// The server auto-promotes a task's status as a side effect of writing
// percent_complete=100 with no explicit status (REVIEW for contributors,
// COMPLETE for Admin+ — Option E, #381 follow-up). These tests cover the
// role matrix for the confirmation gate that now names the outcome before
// the write commits.
// ---------------------------------------------------------------------------

describe('OverviewSection — progress-to-100 auto-status confirm (#2639)', () => {
  it('names Review (not Complete) for a contributor (Role.MEMBER) driving progress to 100', () => {
    renderWithProviders(
      <OverviewSection taskId="t1" projectId="p1" userRole={ROLE_MEMBER} canEdit />,
    );
    const input = screen.getByRole('slider', { name: /Task progress/i });
    fireEvent.change(input, { target: { value: '100' } });
    fireEvent.blur(input);
    expect(updateMock).not.toHaveBeenCalled();
    const dialog = screen.getByRole('alertdialog');
    expect(dialog).toHaveTextContent(/Send task to Review\?/i);
    expect(screen.queryByRole('button', { name: /Mark Complete/i })).not.toBeInTheDocument();
  });

  it('names Complete for an Admin (Role.ADMIN) driving progress to 100', () => {
    renderWithProviders(
      <OverviewSection taskId="t1" projectId="p1" userRole={ROLE_ADMIN} canEdit />,
    );
    const input = screen.getByRole('slider', { name: /Task progress/i });
    fireEvent.change(input, { target: { value: '100' } });
    fireEvent.blur(input);
    expect(updateMock).not.toHaveBeenCalled();
    expect(screen.getByRole('alertdialog')).toHaveTextContent(/Mark task Complete\?/i);
  });

  it('commits percent_complete=100 only after the contributor confirms Review', () => {
    renderWithProviders(
      <OverviewSection taskId="t1" projectId="p1" userRole={ROLE_MEMBER} canEdit />,
    );
    const input = screen.getByRole('slider', { name: /Task progress/i });
    fireEvent.change(input, { target: { value: '100' } });
    fireEvent.blur(input);
    fireEvent.click(screen.getByRole('button', { name: /Send to Review/i }));
    expect(updateMock).toHaveBeenCalledWith(
      expect.objectContaining({ id: 't1', percent_complete: 100 }),
      expect.any(Object),
    );
  });

  it('commits percent_complete=100 only after the Admin confirms Complete', () => {
    renderWithProviders(
      <OverviewSection taskId="t1" projectId="p1" userRole={ROLE_ADMIN} canEdit />,
    );
    const input = screen.getByRole('slider', { name: /Task progress/i });
    fireEvent.change(input, { target: { value: '100' } });
    fireEvent.blur(input);
    fireEvent.click(screen.getByRole('button', { name: /Mark Complete/i }));
    expect(updateMock).toHaveBeenCalledWith(
      expect.objectContaining({ id: 't1', percent_complete: 100 }),
      expect.any(Object),
    );
  });

  it('cancelling the confirmation sends no PATCH and reverts the slider to the last saved value', () => {
    renderWithProviders(
      <OverviewSection taskId="t1" projectId="p1" userRole={ROLE_MEMBER} canEdit />,
    );
    const input = screen.getByRole('slider', { name: /Task progress/i });
    fireEvent.change(input, { target: { value: '100' } });
    fireEvent.blur(input);
    fireEvent.click(screen.getByRole('button', { name: /Cancel/i }));
    expect(updateMock).not.toHaveBeenCalled();
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    // baseTask.progress is 40 — reverts to the last committed value, not 100.
    expect(screen.getByRole('slider', { name: /Task progress/i })).toHaveValue('40');
  });

  it('skips the confirmation entirely for a value under 100', () => {
    renderWithProviders(
      <OverviewSection taskId="t1" projectId="p1" userRole={ROLE_MEMBER} canEdit />,
    );
    const input = screen.getByRole('slider', { name: /Task progress/i });
    fireEvent.change(input, { target: { value: '99' } });
    fireEvent.blur(input);
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(updateMock).toHaveBeenCalledWith(
      expect.objectContaining({ percent_complete: 99 }),
      expect.any(Object),
    );
  });

  it('skips the confirmation for a task already in Review — no double-promotion', () => {
    mockTasks.splice(0, mockTasks.length, { ...baseTask, status: 'REVIEW', progress: 90 });
    renderWithProviders(
      <OverviewSection taskId="t1" projectId="p1" userRole={ROLE_MEMBER} canEdit />,
    );
    const input = screen.getByRole('slider', { name: /Task progress/i });
    fireEvent.change(input, { target: { value: '100' } });
    fireEvent.blur(input);
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(updateMock).toHaveBeenCalledWith(
      expect.objectContaining({ percent_complete: 100 }),
      expect.any(Object),
    );
  });

  it('skips the confirmation for a BACKLOG card — jumping straight to done needs a manual status change', () => {
    mockTasks.splice(0, mockTasks.length, { ...baseTask, status: 'BACKLOG', progress: 0 });
    renderWithProviders(
      <OverviewSection taskId="t1" projectId="p1" userRole={ROLE_ADMIN} canEdit />,
    );
    const input = screen.getByRole('slider', { name: /Task progress/i });
    fireEvent.change(input, { target: { value: '100' } });
    fireEvent.blur(input);
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(updateMock).toHaveBeenCalledWith(
      expect.objectContaining({ percent_complete: 100 }),
      expect.any(Object),
    );
  });
});

// ---------------------------------------------------------------------------
// Milestone rollup (ADR-0074, issue #409)
// ---------------------------------------------------------------------------

describe('OverviewSection — milestone rollup', () => {
  it('renders the rolled-up percent + lock copy when milestoneRollup is present', () => {
    mockTasks.splice(0, mockTasks.length, {
      ...baseTask,
      isMilestone: true,
      progress: 0,
      milestoneRollup: {
        percent_complete: 73,
        rollup_basis: 'points',
        variance_days: 3,
        sprint_scope_changed: false,
        sprint_count: 1,
      },
    });
    renderWithProviders(<OverviewSection taskId="t1" projectId="p1" canEdit />);
    expect(screen.queryByRole('slider')).not.toBeInTheDocument();
    expect(screen.getByText(/73%/)).toBeInTheDocument();
    expect(screen.getByText(/by points/i)).toBeInTheDocument();
    expect(screen.getByText(/Progress rolls up from sprint/i)).toBeInTheDocument();
    expect(screen.getByText(/Progress \(sprint rollup\)/i)).toBeInTheDocument();
  });

  it('shows "across N sprints" copy + positive variance when multi-sprint slip', () => {
    mockTasks.splice(0, mockTasks.length, {
      ...baseTask,
      isMilestone: true,
      progress: 0,
      milestoneRollup: {
        percent_complete: 50,
        rollup_basis: 'points',
        variance_days: 8,
        sprint_scope_changed: false,
        sprint_count: 3,
      },
    });
    renderWithProviders(<OverviewSection taskId="t1" projectId="p1" canEdit />);
    expect(screen.getByText(/across 3 sprints/i)).toBeInTheDocument();
    const variance = screen.getByText(/Sprint plan: \+8d slip/i);
    expect(variance.className).toMatch(/text-semantic-critical/);
  });

  // CPM float / critical-path annotation (issue 551) --------------------------

  it('annotates the variance line with float and stays amber within float', () => {
    mockTasks.splice(0, mockTasks.length, {
      ...baseTask,
      isMilestone: true,
      progress: 0,
      totalFloat: 8,
      isCritical: false,
      milestoneRollup: {
        percent_complete: 50,
        rollup_basis: 'points',
        variance_days: 3,
        sprint_scope_changed: false,
        sprint_count: 1,
      },
    });
    renderWithProviders(<OverviewSection taskId="t1" projectId="p1" canEdit />);
    const variance = screen.getByText(/Sprint plan: \+3d slip · 8d float/);
    expect(variance.className).toMatch(/text-semantic-at-risk/);
  });

  it('forces critical color + "critical path" annotation for a critical milestone', () => {
    mockTasks.splice(0, mockTasks.length, {
      ...baseTask,
      isMilestone: true,
      progress: 0,
      totalFloat: 0,
      isCritical: true,
      milestoneRollup: {
        percent_complete: 50,
        rollup_basis: 'points',
        variance_days: 2,
        sprint_scope_changed: false,
        sprint_count: 1,
      },
    });
    renderWithProviders(<OverviewSection taskId="t1" projectId="p1" canEdit />);
    const variance = screen.getByText(/Sprint plan: \+2d slip · critical path/);
    expect(variance.className).toMatch(/text-semantic-critical/);
  });

  it('shows the persistent "scope changed" chip when sprint_scope_changed is true (#550)', () => {
    mockTasks.splice(0, mockTasks.length, {
      ...baseTask,
      isMilestone: true,
      progress: 0,
      milestoneRollup: {
        percent_complete: 60,
        rollup_basis: 'points',
        variance_days: 0,
        sprint_scope_changed: true,
        scope_change_sprint_id: 'sp-active',
        sprint_count: 1,
      },
    });
    renderWithProviders(<OverviewSection taskId="t1" projectId="p1" canEdit />);
    // Persistent, clickable chip replaces the former hover-only inline text.
    expect(screen.getByRole('button', { name: /Scope changed/i })).toBeInTheDocument();
  });

  it('falls back to editable input when basis is "none"', () => {
    mockTasks.splice(0, mockTasks.length, {
      ...baseTask,
      isMilestone: true,
      milestoneRollup: {
        percent_complete: null,
        rollup_basis: 'none',
        variance_days: null,
        sprint_scope_changed: false,
        sprint_count: 0,
      },
    });
    renderWithProviders(<OverviewSection taskId="t1" projectId="p1" canEdit />);
    // Editable input still rendered — no rollup-driven lock when basis=none.
    expect(screen.getByRole('slider', { name: /Task progress/i })).toBeInTheDocument();
  });

  it('shows "by tasks" copy for throughput-basis rollup', () => {
    mockTasks.splice(0, mockTasks.length, {
      ...baseTask,
      isMilestone: true,
      progress: 0,
      milestoneRollup: {
        percent_complete: 65,
        rollup_basis: 'tasks',
        variance_days: null,
        sprint_scope_changed: false,
        sprint_count: 1,
      },
    });
    renderWithProviders(<OverviewSection taskId="t1" projectId="p1" canEdit />);
    expect(screen.getByText(/by tasks/i)).toBeInTheDocument();
  });
});

describe('OverviewSection — negative variance (milestone ahead of plan)', () => {
  it('reads "ahead" rather than "slip" when the sprint plan runs early', () => {
    mockTasks.splice(0, mockTasks.length, {
      ...baseTask,
      isMilestone: true,
      progress: 0,
      totalFloat: 4,
      isCritical: false,
      milestoneRollup: {
        percent_complete: 90,
        rollup_basis: 'points',
        variance_days: -3,
        sprint_scope_changed: false,
        sprint_count: 1,
      },
    });
    renderWithProviders(<OverviewSection taskId="t1" projectId="p1" canEdit />);
    const variance = screen.getByText(/Sprint plan: -3d ahead/);
    expect(variance).toBeInTheDocument();
    // The accessible name spells the direction out for a screen reader.
    expect(variance).toHaveAccessibleName(/Sprint plan 3 days ahead/);
  });

  it('omits the CPM suffix when there is no float annotation to add', () => {
    mockTasks.splice(0, mockTasks.length, {
      ...baseTask,
      isMilestone: true,
      progress: 0,
      totalFloat: null,
      isCritical: false,
      milestoneRollup: {
        percent_complete: 90,
        rollup_basis: 'points',
        variance_days: -2,
        sprint_scope_changed: false,
        sprint_count: 1,
      },
    });
    renderWithProviders(<OverviewSection taskId="t1" projectId="p1" canEdit />);
    const variance = screen.getByText('Sprint plan: -2d ahead');
    // No " · <annotation>" tail when CPM has nothing to say.
    expect(variance.textContent).toBe('Sprint plan: -2d ahead');
    expect(variance).toHaveAccessibleName('Sprint plan 2 days ahead');
  });

  it('drops the scope-changed chip when the rollup names no sprint to link to', () => {
    mockTasks.splice(0, mockTasks.length, {
      ...baseTask,
      isMilestone: true,
      progress: 0,
      milestoneRollup: {
        percent_complete: 60,
        rollup_basis: 'points',
        variance_days: 0,
        sprint_scope_changed: true,
        sprint_count: 1,
      },
    });
    renderWithProviders(<OverviewSection taskId="t1" projectId="p1" canEdit />);
    // The chip is a link into the sprint — without an id there is nowhere to go.
    expect(screen.queryByRole('button', { name: /Scope changed/i })).not.toBeInTheDocument();
    expect(screen.getByText(/60%/)).toBeInTheDocument();
  });

  it('keeps the editable input when a milestone rollup has no percent yet', () => {
    mockTasks.splice(0, mockTasks.length, {
      ...baseTask,
      isMilestone: true,
      milestoneRollup: {
        percent_complete: null,
        rollup_basis: 'points',
        variance_days: null,
        sprint_scope_changed: false,
        sprint_count: 1,
      },
    });
    renderWithProviders(<OverviewSection taskId="t1" projectId="p1" canEdit />);
    expect(screen.getByRole('slider', { name: /Task progress/i })).toBeInTheDocument();
  });

  it('a non-milestone task with a rollup payload still shows the editable input', () => {
    mockTasks.splice(0, mockTasks.length, {
      ...baseTask,
      isMilestone: false,
      milestoneRollup: {
        percent_complete: 70,
        rollup_basis: 'points',
        variance_days: 1,
        sprint_scope_changed: false,
        sprint_count: 1,
      },
    });
    renderWithProviders(<OverviewSection taskId="t1" projectId="p1" canEdit />);
    expect(screen.getByRole('slider', { name: /Task progress/i })).toBeInTheDocument();
    expect(screen.queryByText(/rolls up from/i)).not.toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// Guards and fallbacks
// ---------------------------------------------------------------------------

describe('OverviewSection — guards and fallbacks', () => {
  it('renders nothing when the task id is not in the schedule', () => {
    const { container } = renderWithProviders(
      <OverviewSection taskId="missing" projectId="p1" canEdit />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('falls back to the raw status code when it has no display label', () => {
    // A status the client does not know (server added one, or a legacy row) must
    // still render something rather than an empty read-only field.
    mockTasks.splice(0, mockTasks.length, {
      ...baseTask,
      status: 'ARCHIVED' as Task['status'],
      isSummary: true,
    });
    renderWithProviders(<OverviewSection taskId="t1" projectId="p1" canEdit />);
    expect(screen.getByText('ARCHIVED')).toBeInTheDocument();
  });

  it('discards a non-numeric progress entry instead of PATCHing NaN', () => {
    renderWithProviders(<OverviewSection taskId="t1" projectId="p1" canEdit />);
    const numeric = screen.getByRole('spinbutton', { name: /Task progress/i });
    // A number input reports '' for unparseable text — commit must bail and
    // restore the server value rather than send NaN.
    fireEvent.change(numeric, { target: { value: '' } });
    fireEvent.blur(numeric);
    expect(updateMock).not.toHaveBeenCalled();
    expect(numeric).toHaveValue(40);
  });

  it('Enter in the numeric input blurs it, committing the typed value', () => {
    renderWithProviders(<OverviewSection taskId="t1" projectId="p1" canEdit />);
    const numeric = screen.getByRole('spinbutton', { name: /Task progress/i });
    fireEvent.change(numeric, { target: { value: '62' } });
    fireEvent.keyDown(numeric, { key: 'Enter' });
    fireEvent.blur(numeric);
    expect(updateMock).toHaveBeenCalledWith(
      expect.objectContaining({ percent_complete: 62 }),
      expect.any(Object),
    );
  });

  it('a non-Enter key in the numeric input does not commit', () => {
    renderWithProviders(<OverviewSection taskId="t1" projectId="p1" canEdit />);
    const numeric = screen.getByRole('spinbutton', { name: /Task progress/i });
    fireEvent.change(numeric, { target: { value: '62' } });
    fireEvent.keyDown(numeric, { key: 'x' });
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('stays silent when the PATCH fails for a reason other than a missing anchor', () => {
    updateMock.mockImplementationOnce(
      (_payload: unknown, options?: { onError?: (err: Error) => void }) => {
        options?.onError?.(new Error('500'));
      },
    );
    mockParseProgressAnchorError.mockReturnValue(null);
    renderWithProviders(<OverviewSection taskId="t1" projectId="p1" canEdit />);
    const input = screen.getByRole('slider', { name: /Task progress/i });
    fireEvent.change(input, { target: { value: '75' } });
    fireEvent.blur(input);
    // Only the anchor error has a section-level message; everything else is
    // surfaced by the mutation layer's toast, not here.
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// Read-only gating for non-editors (ADR-0133, #1142)
// ---------------------------------------------------------------------------

describe('OverviewSection — read-only when canEdit is false', () => {
  it('renders status as static text, not a select', () => {
    renderWithProviders(<OverviewSection taskId="t1" projectId="p1" canEdit={false} />);
    expect(screen.queryByRole('combobox', { name: /Task status/i })).not.toBeInTheDocument();
    // The current status value still renders so the section is not a hole.
    expect(screen.getByText(/In progress/i)).toBeInTheDocument();
  });

  it('renders progress as static text, not a slider', () => {
    renderWithProviders(<OverviewSection taskId="t1" projectId="p1" canEdit={false} />);
    expect(screen.queryByRole('slider', { name: /Task progress/i })).not.toBeInTheDocument();
    // 40% from the fixture is still shown.
    expect(screen.getAllByText(/40%/i).length).toBeGreaterThan(0);
  });

  it('defaults to read-only when neither canEdit nor a role is provided (no flash of controls)', () => {
    // canEdit undefined + userRole undefined → canEditTask(undefined) === false.
    renderWithProviders(<OverviewSection taskId="t1" projectId="p1" />);
    expect(screen.queryByRole('combobox', { name: /Task status/i })).not.toBeInTheDocument();
  });

  it('a Viewer role (userRole=ROLE_VIEWER) with no capability field is read-only', () => {
    renderWithProviders(<OverviewSection taskId="t1" projectId="p1" userRole={ROLE_VIEWER} />);
    expect(screen.queryByRole('combobox', { name: /Task status/i })).not.toBeInTheDocument();
  });

  it('the server can_edit field overrides the client role rule', () => {
    // userRole=ROLE_VIEWER (Viewer) would be read-only by the client rule, but the server
    // says canEdit — e.g. a PO editing a story — so the control renders.
    renderWithProviders(
      <OverviewSection taskId="t1" projectId="p1" userRole={ROLE_VIEWER} canEdit />,
    );
    expect(screen.getByRole('combobox', { name: /Task status/i })).toBeInTheDocument();
  });
});

describe('OverviewSection — assignee control hidden on a phase (issue #1754, ADR-0293)', () => {
  it('shows the assignee control for a plain (non-phase) task', () => {
    renderWithProviders(<OverviewSection taskId="t1" projectId="p1" canEdit />);
    expect(screen.getByTestId('resource-assignment-section')).toBeInTheDocument();
  });

  it('hides (not disables) the assignee control for a phase — mirrors backend assignee_on_phase', () => {
    mockTasks.splice(
      0,
      mockTasks.length,
      { ...baseTask, id: 'phase1' },
      { ...baseTask, id: 'child1', parentId: 'phase1', isSubtask: false },
    );
    renderWithProviders(<OverviewSection taskId="phase1" projectId="p1" canEdit />);
    expect(screen.queryByTestId('resource-assignment-section')).not.toBeInTheDocument();
  });

  it('still shows the assignee control for a phase-in-waiting (no structural child yet)', () => {
    // A freshly-created "+ Phase" row has no children — not a phase yet, so
    // the control stays visible (matches backend semantics exactly).
    mockTasks.splice(0, mockTasks.length, { ...baseTask, id: 'phaseInWaiting1' });
    renderWithProviders(<OverviewSection taskId="phaseInWaiting1" projectId="p1" canEdit />);
    expect(screen.getByTestId('resource-assignment-section')).toBeInTheDocument();
  });

  it('trusts a server-computed isPhase=true even with no client-visible structural child', () => {
    mockTasks.splice(0, mockTasks.length, { ...baseTask, id: 't1', isPhase: true });
    renderWithProviders(<OverviewSection taskId="t1" projectId="p1" canEdit />);
    expect(screen.queryByTestId('resource-assignment-section')).not.toBeInTheDocument();
  });
});
