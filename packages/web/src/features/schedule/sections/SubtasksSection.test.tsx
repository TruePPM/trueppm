import { describe, it, expect, vi } from 'vitest';
import { screen, fireEvent } from '@testing-library/react';
import { renderWithProviders } from '@/test/utils';
import { SubtasksSection } from './SubtasksSection';
import type { Task } from '@/types';

// ---------------------------------------------------------------------------
// Module mocks
// ---------------------------------------------------------------------------

const mockTasks: Task[] = [];
vi.mock('@/hooks/useScheduleTasks', () => ({
  useScheduleTasks: () => ({ tasks: mockTasks, links: [], isLoading: false, error: null }),
}));

const mockCreate = vi.fn();
vi.mock('@/hooks/useTaskMutations', () => ({
  useCreateTask: () => ({ mutate: mockCreate, isPending: false }),
}));

const mockToastError = vi.fn();
vi.mock('@/components/Toast', () => ({
  toast: {
    error: (...args: unknown[]) => {
      mockToastError(...args);
    },
  },
}));

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const baseTask: Task = {
  id: 'parent-1',
  wbs: '1',
  name: 'Parent task',
  start: '2026-04-01',
  finish: '2026-04-10',
  duration: 7,
  progress: 0,
  parentId: null,
  isCritical: false,
  isComplete: false,
  isSummary: false,
  isMilestone: false,
  status: 'NOT_STARTED',
  assignees: [],
  notes: '',
  optimisticDuration: null,
  mostLikelyDuration: null,
  pessimisticDuration: null,
  estimateStatus: null,
  isSubtask: false,
};

const subtask1: Task = {
  ...baseTask,
  id: 'sub-1',
  name: 'First subtask',
  parentId: 'parent-1',
  isSubtask: true,
  status: 'IN_PROGRESS',
  progress: 50,
};

const subtask2: Task = {
  ...baseTask,
  id: 'sub-2',
  name: 'Second subtask',
  parentId: 'parent-1',
  isSubtask: true,
  status: 'COMPLETE',
  progress: 100,
};

// A real (non-subtask) WBS child — its presence makes `baseTask` a phase (#1750).
const structuralChild: Task = {
  ...baseTask,
  id: 'child-1',
  name: 'Structural child',
  parentId: 'parent-1',
  isSubtask: false,
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('SubtasksSection', () => {
  it('returns null when task is not found', () => {
    mockTasks.splice(0, mockTasks.length);
    const { container } = renderWithProviders(
      <SubtasksSection taskId="missing" projectId="p1" />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('shows empty-state message when task has no subtasks', () => {
    mockTasks.splice(0, mockTasks.length, baseTask);
    renderWithProviders(<SubtasksSection taskId="parent-1" projectId="p1" canEdit />);
    expect(screen.getByText(/No subtasks yet/i)).toBeInTheDocument();
  });

  it('renders Add subtask button', () => {
    mockTasks.splice(0, mockTasks.length, baseTask);
    renderWithProviders(<SubtasksSection taskId="parent-1" projectId="p1" canEdit />);
    expect(screen.getByRole('button', { name: /add subtask/i })).toBeInTheDocument();
  });

  it('shows inline form on Add subtask click', () => {
    mockTasks.splice(0, mockTasks.length, baseTask);
    renderWithProviders(<SubtasksSection taskId="parent-1" projectId="p1" canEdit />);
    fireEvent.click(screen.getByRole('button', { name: /add subtask/i }));
    expect(screen.getByRole('textbox', { name: /new subtask name/i })).toBeInTheDocument();
  });

  it('dismisses form on cancel', () => {
    mockTasks.splice(0, mockTasks.length, baseTask);
    renderWithProviders(<SubtasksSection taskId="parent-1" projectId="p1" canEdit />);
    fireEvent.click(screen.getByRole('button', { name: /add subtask/i }));
    fireEvent.click(screen.getByRole('button', { name: /cancel adding subtask/i }));
    expect(screen.queryByRole('textbox', { name: /new subtask name/i })).not.toBeInTheDocument();
  });

  it('calls createTask with is_subtask: true on form submit', () => {
    mockCreate.mockClear();
    mockTasks.splice(0, mockTasks.length, baseTask);
    renderWithProviders(<SubtasksSection taskId="parent-1" projectId="p1" canEdit />);
    fireEvent.click(screen.getByRole('button', { name: /add subtask/i }));
    fireEvent.change(screen.getByRole('textbox', { name: /new subtask name/i }), {
      target: { value: 'My new subtask' },
    });
    fireEvent.click(screen.getByRole('button', { name: /^Add$/i }));
    expect(mockCreate).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'My new subtask', is_subtask: true, parent_id: 'parent-1' }),
      expect.anything(),
    );
  });

  it('renders existing subtasks with status dots', () => {
    mockTasks.splice(0, mockTasks.length, baseTask, subtask1, subtask2);
    renderWithProviders(<SubtasksSection taskId="parent-1" projectId="p1" />);
    expect(screen.getByText('First subtask')).toBeInTheDocument();
    expect(screen.getByText('Second subtask')).toBeInTheDocument();
  });

  it('shows completion count badge', () => {
    mockTasks.splice(0, mockTasks.length, baseTask, subtask1, subtask2);
    renderWithProviders(<SubtasksSection taskId="parent-1" projectId="p1" />);
    // One of the two is COMPLETE → "1/2"
    expect(screen.getByText('1/2')).toBeInTheDocument();
  });

  it('shows progress bar', () => {
    mockTasks.splice(0, mockTasks.length, baseTask, subtask1, subtask2);
    renderWithProviders(<SubtasksSection taskId="parent-1" projectId="p1" />);
    expect(screen.getByRole('progressbar', { name: /subtask completion/i })).toBeInTheDocument();
  });

  it('shows all-complete message when every subtask is done', () => {
    const doneSubtask: Task = { ...subtask1, id: 'sub-done', status: 'COMPLETE', progress: 100 };
    mockTasks.splice(0, mockTasks.length, baseTask, doneSubtask);
    renderWithProviders(<SubtasksSection taskId="parent-1" projectId="p1" />);
    expect(screen.getByText(/all complete/i)).toBeInTheDocument();
  });

  it('shows disabled message for subtask-of-subtask attempt', () => {
    const subtaskTask: Task = { ...baseTask, id: 'sub-only', isSubtask: true };
    mockTasks.splice(0, mockTasks.length, subtaskTask);
    renderWithProviders(<SubtasksSection taskId="sub-only" projectId="p1" />);
    expect(screen.getByText(/cannot be nested/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /add subtask/i })).not.toBeInTheDocument();
  });

  it('shows the phase guard (no add form) when the task has structural children', () => {
    // A parent with a real (non-subtask) child is a phase — #1750.
    mockTasks.splice(0, mockTasks.length, baseTask, structuralChild);
    renderWithProviders(<SubtasksSection taskId="parent-1" projectId="p1" canEdit />);
    expect(screen.getByText(/Phases group work/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /add subtask/i })).not.toBeInTheDocument();
  });

  it('still allows adding subtasks to a leaf that already has subtasks', () => {
    // A leaf whose only children are subtasks is is_summary but NOT a phase —
    // the guard must not fire, so more subtasks can be added.
    mockTasks.splice(0, mockTasks.length, baseTask, subtask1, subtask2);
    renderWithProviders(<SubtasksSection taskId="parent-1" projectId="p1" canEdit />);
    expect(screen.queryByText(/Phases group work/i)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /add subtask/i })).toBeInTheDocument();
  });

  // #4841: the first subtask makes the task a summary, which the server refuses while it
  // drives an SS/SF link. `POST /tasks/` reports that as a field error on `parent_id`.
  it('shows the server sentence when the create is refused with summary_start_link', () => {
    const sentence =
      '“Parent task” cannot become a summary task: it drives “Test” (SS) with a Start-to-Start link.';
    mockCreate.mockReset();
    mockToastError.mockClear();
    mockCreate.mockImplementation((_payload: unknown, opts: { onError?: (e: unknown) => void }) => {
      opts.onError?.({
        isAxiosError: true,
        response: { status: 400, data: { parent_id: [sentence], code: 'summary_start_link' } },
      });
    });
    mockTasks.splice(0, mockTasks.length, baseTask);
    renderWithProviders(<SubtasksSection taskId="parent-1" projectId="p1" canEdit />);
    fireEvent.click(screen.getByRole('button', { name: /add subtask/i }));
    fireEvent.change(screen.getByRole('textbox', { name: /new subtask name/i }), {
      target: { value: 'My new subtask' },
    });
    fireEvent.click(screen.getByRole('button', { name: /^Add$/i }));
    expect(mockToastError).toHaveBeenCalledWith(sentence, expect.any(Number));
    // The draft survives so the user can retry once the link is changed.
    expect(screen.getByRole('textbox', { name: /new subtask name/i })).toHaveValue(
      'My new subtask',
    );
    mockCreate.mockReset();
  });

  it('falls back to generic copy for any other create failure', () => {
    mockCreate.mockReset();
    mockToastError.mockClear();
    mockCreate.mockImplementation((_payload: unknown, opts: { onError?: (e: unknown) => void }) => {
      opts.onError?.(new Error('Network Error'));
    });
    mockTasks.splice(0, mockTasks.length, baseTask);
    renderWithProviders(<SubtasksSection taskId="parent-1" projectId="p1" canEdit />);
    fireEvent.click(screen.getByRole('button', { name: /add subtask/i }));
    fireEvent.change(screen.getByRole('textbox', { name: /new subtask name/i }), {
      target: { value: 'x' },
    });
    fireEvent.click(screen.getByRole('button', { name: /^Add$/i }));
    expect(mockToastError).toHaveBeenCalledWith(
      'Couldn’t add the subtask — try again.',
      expect.any(Number),
    );
    mockCreate.mockReset();
  });
});
