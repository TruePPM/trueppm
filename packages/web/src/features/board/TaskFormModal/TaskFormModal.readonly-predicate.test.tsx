/**
 * TaskFormModal — which fields are editable, and who decides.
 *
 * The modal used to derive read-only from `assignees.every(() => false)`, which
 * ignores its argument: true on an empty array, false on any non-empty one, so a
 * Member on someone else's task got a live form and a 403 on save. It now asks
 * `canEditTaskRow`, the resolver the schedule outline and canvas use, so the
 * server's per-task verdict decides and the role only backs it up when absent.
 *
 * Each Member row varies the server verdict together with the assignee array,
 * because a test that varied only one of them passes on the old predicate too.
 */
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { MemoryRouter } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Task } from '@/types';
import { ROLE_VIEWER, ROLE_MEMBER, ROLE_ADMIN, canEditTaskRow } from '@/lib/roles';
import { TaskFormModal } from './index';
import { auditDialogsAfterEach } from '@/test/a11y';

auditDialogsAfterEach();

const roleState = { role: ROLE_MEMBER as number | null, isError: false, isLoading: false };

vi.mock('@/hooks/useCurrentUserRole', () => ({
  useCurrentUserRole: () => ({
    role: roleState.role,
    isLoading: roleState.isLoading,
    isError: roleState.isError,
  }),
}));

vi.mock('@/hooks/useScheduleTasks', () => ({
  useScheduleTasks: () => ({
    tasks: [
      { id: 'pred-task', wbs: '1', name: 'Find suppliers', isSummary: false },
      { id: 'edit-task-id', wbs: '2', name: 'Validate', isSummary: false },
    ] as Task[],
    links: [],
    isLoading: false,
    error: null,
  }),
}));
const sprintState = { sprints: [] as { id: string; name: string; state: string }[] };
const projectState = { agile_features: false };
vi.mock('@/hooks/useSprints', () => ({
  useSprints: () => ({ sprints: sprintState.sprints, isLoading: false, error: null }),
}));
vi.mock('@/hooks/useProject', () => ({
  useProject: () => ({ data: { agile_features: projectState.agile_features }, isLoading: false }),
}));
vi.mock('@/hooks/useProjectResourcePool', () => ({
  useProjectResourcePool: () => ({ data: [], isLoading: false }),
}));
vi.mock('@/hooks/useTaskHistory', () => ({
  useTaskHistory: () => ({ data: { pages: [{ results: [] }] }, isLoading: false }),
}));
vi.mock('@/hooks/useTaskDependencies', () => ({
  useTaskDependencies: () => ({
    predecessors: [],
    successors: [],
    isLoading: false,
    error: null,
  }),
}));
vi.mock('@/hooks/useTaskMutations', async (orig) => {
  const actual = await orig<typeof import('@/hooks/useTaskMutations')>();
  return {
    ...actual,
    useCreateTask: () => ({ mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false }),
    useUpdateTask: () => ({ mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false }),
    useDeleteTask: () => ({ mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false }),
    useAddDependency: () => ({ mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false }),
    useRemoveDependency: () => ({ mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false }),
  };
});
vi.mock('@/hooks/useAssignmentMutations', () => ({
  useAddAssignment: () => ({ mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false }),
  useUpdateAssignment: () => ({ mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false }),
  useRemoveAssignment: () => ({ mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false }),
}));

function editTask(over: Partial<Task> = {}): Task {
  return {
    id: 'edit-task-id',
    wbs: '2',
    name: 'Validate',
    start: '2026-05-04',
    finish: '2026-05-08',
    duration: 5,
    progress: 0,
    parentId: null,
    isCritical: false,
    isComplete: false,
    isSummary: false,
    isMilestone: false,
    status: 'NOT_STARTED',
    assignees: [],
    notes: '',
    ...over,
  };
}

function renderModal(task: Task) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <TaskFormModal projectId="project-1" task={task} isMobile={false} onClose={vi.fn()} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  roleState.role = ROLE_MEMBER;
  roleState.isError = false;
  roleState.isLoading = false;
});

const nameField = () => screen.getByRole('textbox', { name: /^task name/i });

describe('TaskFormModal — read-only resolves the server verdict (edit mode)', () => {
  const OTHER = { assignees: [{ resourceId: 'r2', name: 'Bob Roy', units: 100 }] };
  const SELF = { assignees: [{ resourceId: 'r1', name: 'Alice Ng', units: 100 }] };

  it.each([
    ['unassigned task', { assignees: [], canEdit: false }, true],
    ["someone else's task", { ...OTHER, canEdit: false }, true],
    ['their own task', { ...SELF, canEdit: true }, false],
  ])('Member on %s: read-only=%s follows task.canEdit', (_l, over, readOnly) => {
    roleState.role = ROLE_MEMBER;
    renderModal(editTask(over));
    if (readOnly) expect(nameField()).toBeDisabled();
    else expect(nameField()).toBeEnabled();
    expect(screen.queryByText('VIEW TASK') !== null).toBe(readOnly);
  });

  it('lets the server verdict outrank the role in both directions', () => {
    roleState.role = ROLE_ADMIN;
    const { unmount } = renderModal(editTask({ canEdit: false }));
    expect(nameField()).toBeDisabled();
    unmount();
    roleState.role = ROLE_VIEWER;
    renderModal(editTask({ canEdit: true }));
    expect(nameField()).toBeEnabled();
  });

  it('falls back to the role only when the server sent no verdict', () => {
    roleState.role = ROLE_VIEWER;
    const { unmount } = renderModal(editTask({ ...OTHER }));
    expect(nameField()).toBeDisabled();
    unmount();
    roleState.role = ROLE_MEMBER;
    renderModal(editTask({ ...OTHER }));
    expect(nameField()).toBeEnabled();
  });

  it('keeps the form editable while the role is unsettled and no verdict exists', () => {
    roleState.role = null;
    roleState.isError = true;
    renderModal(editTask({}));
    expect(nameField()).toBeEnabled();
  });

  it('renders read-only for a settled null role when the server sent no verdict', () => {
    roleState.role = null;
    renderModal(editTask({}));
    expect(nameField()).toBeDisabled();
    expect(screen.getByText('VIEW TASK')).toBeInTheDocument();
  });

  it('keeps the form editable while the role is still loading', () => {
    roleState.role = null;
    roleState.isLoading = true;
    renderModal(editTask({}));
    expect(nameField()).toBeEnabled();
  });

  it.each([
    [true, ROLE_MEMBER],
    [false, ROLE_MEMBER],
    [undefined, ROLE_MEMBER],
    [undefined, ROLE_VIEWER],
    [undefined, ROLE_ADMIN],
    [undefined, null],
    [true, null],
    [false, null],
  ])('agrees with canEditTaskRow for canEdit=%s role=%s', (canEdit, role) => {
    roleState.role = role;
    renderModal(editTask({ canEdit }));
    expect(!nameField().hasAttribute('disabled')).toBe(canEditTaskRow(canEdit, role, false));
  });
});

describe('TaskFormModal — Planned start gates on dates_locked_by_sprint (#4938)', () => {
  const startField = () => screen.getByLabelText('Planned start');
  const LOCK_COPY = /Sprint planning sets the dates for this backlog item/i;

  it('disables the start and says why when the server locks the dates', () => {
    roleState.role = ROLE_ADMIN;
    renderModal(
      editTask({ status: 'BACKLOG', sprintId: 's1', datesLockedBySprint: true, canEdit: true }),
    );
    expect(startField()).toBeDisabled();
    expect(screen.getByText(LOCK_COPY)).toBeInTheDocument();
    expect(startField()).toHaveAttribute('aria-describedby', 'task-start-sprint-lock');
  });

  it('leaves the start editable when the server does not lock it', () => {
    roleState.role = ROLE_ADMIN;
    renderModal(
      editTask({ status: 'BACKLOG', sprintId: 's1', datesLockedBySprint: false, canEdit: true }),
    );
    expect(startField()).toBeEnabled();
    expect(screen.queryByText(LOCK_COPY)).toBeNull();
  });
});

describe('TaskFormModal — the sprint date lock follows the edit in progress (#4938)', () => {
  const startField = () => screen.getByLabelText('Planned start');
  const lockedRow = () =>
    editTask({ status: 'BACKLOG', sprintId: 's1', datesLockedBySprint: true, canEdit: true });

  beforeEach(() => {
    roleState.role = ROLE_ADMIN;
    projectState.agile_features = true;
    sprintState.sprints = [
      { id: 's1', name: 'Sprint 1', state: 'ACTIVE' },
      { id: 's2', name: 'Sprint 2', state: 'PLANNED' },
      { id: 's3', name: 'Sprint 0', state: 'COMPLETED' },
    ];
    return () => {
      projectState.agile_features = false;
      sprintState.sprints = [];
    };
  });

  it('reopens the start when the same save moves the status off Backlog', () => {
    renderModal(lockedRow());
    expect(startField()).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'NOT_STARTED' } });
    expect(startField()).toBeEnabled();
    expect(startField()).not.toHaveAttribute('aria-describedby');
  });

  it('reopens the start when the same save takes the item off the sprint', () => {
    renderModal(lockedRow());
    fireEvent.change(screen.getByLabelText(/sprint/i), { target: { value: '' } });
    expect(startField()).toBeEnabled();
  });

  it('keeps the start locked on a move to another planned sprint, which the server refuses too', () => {
    renderModal(lockedRow());
    fireEvent.change(screen.getByLabelText(/sprint/i), { target: { value: 's2' } });
    expect(startField()).toBeDisabled();
    expect(screen.getByText(/Sprint planning sets the dates/i)).toBeInTheDocument();
  });

  it('reopens the start on a move to a completed sprint, which the lock does not cover', () => {
    renderModal(lockedRow());
    fireEvent.change(screen.getByLabelText(/sprint/i), { target: { value: 's3' } });
    expect(startField()).toBeEnabled();
  });
});
