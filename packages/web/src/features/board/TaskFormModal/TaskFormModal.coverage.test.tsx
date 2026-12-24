/**
 * TaskFormModal — targeted branch/behavior coverage (#2235).
 *
 * A companion to TaskFormModal.test.tsx that exercises the save sequencer's
 * assignment/predecessor diff paths, the delete blast-radius, read-only
 * heuristics, the relative-time footer, the story-point / sprint-lock states,
 * agile-only duration suppression, the desktop scrim + mobile discard/delete
 * callbacks, and the multi-field 409 conflict banner. Uses fully mutable
 * let-bound mocks so each test can flex the project/schedule fixtures without
 * touching the module-level stubs baked into the sibling suite.
 */
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { MemoryRouter } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AxiosError, AxiosHeaders, type AxiosResponse } from 'axios';
import type { Task } from '@/types';
import type {
  CyclicDependencyError,
  ProgressAnchorError,
} from '@/hooks/useTaskMutations';
import type { AssignmentCheckState } from '@/hooks/useAllocation';
import { judgedAt, makeVerdict } from '@/test/allocationFixtures';
import { TaskFormModal } from './index';
import { ROLE_VIEWER } from '@/lib/roles';
import { auditDialogsAfterEach } from '@/test/a11y';

auditDialogsAfterEach();

// --- Mutable fixtures ------------------------------------------------------
// `undefined` models the pre-resolve window of the schedule / resource queries —
// the modal must render before those lists exist.
let mockTasks: Array<Partial<Task>> | undefined = [];
let mockLinks: Array<{ sourceId: string; targetId: string }> | undefined = [];
let mockProject: Record<string, unknown> = { agile_features: false };
let mockUserRole = 300;
let mockPool: Array<{ resource: { id: string; name: string }; roleTitle: string }> | undefined = [];
let mockCreatePending = false;
let mockUpdatePending = false;
let mockSprints: Array<{ id: string; name: string; state: string }> = [];
let mockHistory: Array<{ history_date: string; history_user: string | null; diff: unknown[] }> = [];
let mockServerPredecessors: Array<{ id: string; predecessorId: string; successorId: string }> = [];
let mockPredsResolved = true;
let mockPredsError: Error | null = null;

const createMutate = vi.fn().mockResolvedValue({ id: 'new-task-id' });
const updateMutate = vi.fn().mockResolvedValue({});
const deleteMutate = vi.fn().mockResolvedValue(undefined);
const addAssignmentMutate = vi.fn().mockResolvedValue({ assignment: {}, warnings: [] });
const updateAssignmentMutate = vi.fn().mockResolvedValue({});
const removeAssignmentMutate = vi.fn().mockResolvedValue(undefined);
const addDependencyMutate = vi.fn().mockResolvedValue({});
const removeDependencyMutate = vi.fn().mockResolvedValue(undefined);

const toastSuccessSpy = vi.hoisted(() => vi.fn());
vi.mock('@/components/Toast', () => ({
  toast: { success: toastSuccessSpy, info: vi.fn(), error: vi.fn(), warm: vi.fn(), dismiss: vi.fn() },
}));

vi.mock('@/hooks/useScheduleTasks', () => ({
  useScheduleTasks: () => ({ tasks: mockTasks, links: mockLinks, isLoading: false, error: null }),
}));
vi.mock('@/hooks/useSprints', () => ({
  useSprints: () => ({ sprints: mockSprints, isLoading: false, error: null }),
}));
vi.mock('@/hooks/useProject', () => ({
  useProject: () => ({ data: mockProject, isLoading: false }),
}));
vi.mock('@/hooks/useCurrentUserRole', () => ({
  useCurrentUserRole: () => ({ role: mockUserRole, isLoading: false }),
}));
vi.mock('@/hooks/useProjectResourcePool', () => ({
  useProjectResourcePool: () => ({ data: mockPool, isLoading: false }),
}));
vi.mock('@/hooks/useTaskHistory', () => ({
  useTaskHistory: () => ({ data: { pages: [{ results: mockHistory }] }, isLoading: false }),
}));
vi.mock('@/hooks/useTaskDependencies', () => ({
  useTaskDependencies: () => ({
    predecessors: mockServerPredecessors,
    successors: [],
    isLoading: false,
    isFetching: false,
    hasResolved: mockPredsResolved,
    error: mockPredsError,
  }),
}));

const mockParseCyclic = vi.hoisted(() =>
  vi.fn<() => CyclicDependencyError | null>(() => null),
);
const mockParseAnchor = vi.hoisted(() =>
  vi.fn<() => ProgressAnchorError | null>(() => null),
);
vi.mock('@/hooks/useTaskMutations', () => ({
  useCreateTask: () => ({ mutate: vi.fn(), mutateAsync: createMutate, isPending: mockCreatePending }),
  useUpdateTask: () => ({ mutate: vi.fn(), mutateAsync: updateMutate, isPending: mockUpdatePending }),
  useDeleteTask: () => ({ mutate: vi.fn(), mutateAsync: deleteMutate, isPending: false }),
  useAddDependency: () => ({ mutate: vi.fn(), mutateAsync: addDependencyMutate, isPending: false }),
  useRemoveDependency: () => ({ mutate: vi.fn(), mutateAsync: removeDependencyMutate, isPending: false }),
  parseCyclicDependencyError: mockParseCyclic,
  formatCycleMessage: () => '',
  parseProgressAnchorError: mockParseAnchor,
}));
let mockSavedAssignments: { id: string; resourceId: string }[] | undefined;
let mockCheck: Partial<AssignmentCheckState> = { result: judgedAt(80) };
vi.mock('@/hooks/useTaskAssignments', () => ({
  useTaskAssignments: () => ({ data: mockSavedAssignments }),
}));
vi.mock('@/hooks/useAllocation', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useAssignmentChecks: (proposals: unknown[]) =>
    proposals.map(() => ({ error: null, retry: vi.fn(), isChecking: false, ...mockCheck })),
}));
vi.mock('@/hooks/useAssignmentMutations', () => ({
  useAddAssignment: () => ({ mutate: vi.fn(), mutateAsync: addAssignmentMutate, isPending: false }),
  useUpdateAssignment: () => ({ mutate: vi.fn(), mutateAsync: updateAssignmentMutate, isPending: false }),
  useRemoveAssignment: () => ({ mutate: vi.fn(), mutateAsync: removeAssignmentMutate, isPending: false }),
}));

function baseTask(over: Partial<Task> = {}): Task {
  return {
    id: 'edit-task-id',
    wbs: '1.1',
    name: 'Existing task',
    start: '2026-05-04',
    finish: '2026-05-08',
    plannedStart: '2026-05-04',
    duration: 5,
    progress: 30,
    parentId: null,
    isCritical: false,
    isComplete: false,
    isSummary: false,
    isMilestone: false,
    status: 'IN_PROGRESS',
    assignees: [],
    notes: 'Original notes',
    ...over,
  } as Task;
}

function renderModal(props: Partial<Parameters<typeof TaskFormModal>[0]> = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const merged: Parameters<typeof TaskFormModal>[0] = {
    projectId: 'project-1',
    task: null,
    isMobile: false,
    onClose: vi.fn(),
    ...props,
  };
  const result = render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <TaskFormModal {...merged} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { ...result, props: merged };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockSavedAssignments = [];
  mockCheck = { result: judgedAt(80) };
  mockTasks = [
    { id: 'pred-a', wbs: '1', name: 'Predecessor A', isSummary: false, isMilestone: false } as Partial<Task>,
    { id: 'edit-task-id', wbs: '1.1', name: 'Existing task', isSummary: false, isMilestone: false } as Partial<Task>,
  ];
  mockLinks = [];
  mockProject = { agile_features: false };
  mockUserRole = 300;
  mockPool = [];
  mockSprints = [];
  mockHistory = [];
  mockServerPredecessors = [];
  mockPredsResolved = true;
  mockPredsError = null;
  mockCreatePending = false;
  mockUpdatePending = false;
  mockParseCyclic.mockReturnValue(null);
  mockParseAnchor.mockReturnValue(null);
});

// ----- Relative-time footer (formatRelative) -------------------------------

describe('last-edited relative time', () => {
  function editedAgo(ms: number, user: string | null = 'Ada') {
    mockHistory = [
      { history_date: new Date(Date.now() - ms).toISOString(), history_user: user, diff: [] },
    ];
  }

  it('renders "just now" for a very recent edit', () => {
    editedAgo(10_000); // 10s
    renderModal({ task: baseTask() });
    expect(screen.getByText('Edited by Ada just now')).toBeInTheDocument();
  });

  it('renders hours for an edit a few hours ago', () => {
    editedAgo(3 * 60 * 60 * 1000);
    renderModal({ task: baseTask() });
    expect(screen.getByText('Edited by Ada 3h ago')).toBeInTheDocument();
  });

  it('renders days for an edit a few days ago', () => {
    editedAgo(2 * 24 * 60 * 60 * 1000);
    renderModal({ task: baseTask() });
    expect(screen.getByText('Edited by Ada 2d ago')).toBeInTheDocument();
  });

  it('renders months for an edit over a month ago', () => {
    editedAgo(65 * 24 * 60 * 60 * 1000);
    renderModal({ task: baseTask() });
    expect(screen.getByText('Edited by Ada 2mo ago')).toBeInTheDocument();
  });

  it('treats a future history_date as "just now"', () => {
    mockHistory = [
      { history_date: new Date(Date.now() + 60_000).toISOString(), history_user: 'Ada', diff: [] },
    ];
    renderModal({ task: baseTask() });
    expect(screen.getByText('Edited by Ada just now')).toBeInTheDocument();
  });
});

// ----- Submit-hint platform copy -------------------------------------------

describe('submit hint', () => {
  it('shows the Ctrl+S hint on a non-Mac platform in create mode', () => {
    const orig = Object.getOwnPropertyDescriptor(navigator, 'platform');
    Object.defineProperty(navigator, 'platform', { value: 'Win32', configurable: true });
    try {
      renderModal();
      expect(screen.getByText('Ctrl+S to save')).toBeInTheDocument();
    } finally {
      if (orig) Object.defineProperty(navigator, 'platform', orig);
    }
  });

  it('shows the ⌘+S hint on a Mac platform in create mode', () => {
    const orig = Object.getOwnPropertyDescriptor(navigator, 'platform');
    Object.defineProperty(navigator, 'platform', { value: 'MacIntel', configurable: true });
    try {
      renderModal();
      expect(screen.getByText('⌘+S to save')).toBeInTheDocument();
    } finally {
      if (orig) Object.defineProperty(navigator, 'platform', orig);
    }
  });
});

// ----- Editable fields feed the PATCH payload ------------------------------

it('edit mode: status, progress, and notes edits land in the PATCH payload', async () => {
  renderModal({ task: baseTask() });
  fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'COMPLETE' } });
  fireEvent.change(screen.getByLabelText('Progress'), { target: { value: '55' } });
  fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Revised notes' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await Promise.resolve();
  expect(updateMutate).toHaveBeenCalledWith(
    expect.objectContaining({ status: 'COMPLETE', percent_complete: 55, notes: 'Revised notes' }),
  );
});

it('edit mode: a valid Duration entry is kept on blur (normalizes to the typed value)', () => {
  renderModal({ task: baseTask({ duration: 5 }) });
  const dur = screen.getByLabelText<HTMLInputElement>(/Duration/);
  fireEvent.change(dur, { target: { value: '9' } });
  fireEvent.blur(dur);
  expect(dur.value).toBe('9');
});

// ----- Create-mode sprint pre-seed (defaultSprintId) -----------------------

it('create mode: defaultSprintId pre-selects the sprint when agile_features is on', () => {
  mockProject = { agile_features: true };
  mockSprints = [{ id: 'sprint-1', name: 'Sprint One', state: 'PLANNED' }];
  renderModal({ defaultSprintId: 'sprint-1' });
  expect(screen.getByLabelText<HTMLSelectElement>('Sprint').value).toBe('sprint-1');
});

// ----- Sprint option rendering + points lock -------------------------------

describe('sprint selector + story-point lock', () => {
  it('lists non-cancelled sprints with a state suffix and excludes cancelled ones', () => {
    mockProject = { agile_features: true };
    mockSprints = [
      { id: 's-active', name: 'Active One', state: 'ACTIVE' },
      { id: 's-plan', name: 'Planned One', state: 'PLANNED' },
      { id: 's-cancel', name: 'Cancelled One', state: 'CANCELLED' },
    ];
    renderModal();
    const select = screen.getByLabelText<HTMLSelectElement>('Sprint');
    const labels = Array.from(select.options).map((o) => o.textContent?.trim());
    expect(labels).toContain('Active One');
    expect(labels?.some((l) => l === 'Planned One (planned)')).toBe(true);
    expect(labels?.some((l) => l?.includes('Cancelled One'))).toBe(false);
  });

  it('renders the points field read-only when the task is on an ACTIVE sprint', () => {
    mockProject = { agile_features: true };
    mockSprints = [{ id: 's-active', name: 'Active One', state: 'ACTIVE' }];
    renderModal({ task: baseTask({ sprintId: 's-active', storyPoints: 8 }) });
    // Read-only surface renders as a labelled div, not the editable Pts select.
    expect(screen.getByLabelText('Story points: 8')).toBeInTheDocument();
    expect(screen.queryByLabelText('Pts')).not.toBeInTheDocument();
  });

  it('an editable story-point selection lands in the create payload', async () => {
    renderModal();
    fireEvent.change(screen.getByLabelText('Task name *'), { target: { value: 'Estimated task' } });
    fireEvent.change(screen.getByLabelText('Pts'), { target: { value: '5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create task' }));
    await Promise.resolve();
    expect(createMutate).toHaveBeenCalledWith(expect.objectContaining({ story_points: 5 }));
  });
});

// ----- Agile-only projects suppress the Duration field ---------------------

it('edit mode: a pure-agile project (methodology AGILE) hides the Duration field', () => {
  mockProject = { agile_features: true, methodology: 'AGILE', effective_methodology: 'AGILE' };
  renderModal({ task: baseTask() });
  expect(screen.queryByLabelText(/Duration/)).not.toBeInTheDocument();
  // Planned start still renders — only Duration is suppressed.
  expect(screen.getByLabelText('Planned start')).toBeInTheDocument();
});

it('edit mode: reads effective_methodology, not the raw per-project override, for the Duration gate (#2667)', () => {
  // Under a workspace INHERIT/ENFORCE lock (or a program-level preset) the
  // resolved methodology can be AGILE while the project's own stored
  // `methodology` override is not — the Duration gate must follow the
  // resolved value, matching every other methodology-gated surface.
  mockProject = { agile_features: true, methodology: 'WATERFALL', effective_methodology: 'AGILE' };
  renderModal({ task: baseTask() });
  expect(screen.queryByLabelText(/Duration/)).not.toBeInTheDocument();
});

it('edit mode: a non-agile effective_methodology still shows Duration even if the raw override says AGILE (#2667)', () => {
  mockProject = { agile_features: true, methodology: 'AGILE', effective_methodology: 'WATERFALL' };
  renderModal({ task: baseTask() });
  expect(screen.getByLabelText(/Duration/)).toBeInTheDocument();
});

// ----- Member read-only (server verdict) ------------------------------------

describe('member read-only follows task.canEdit', () => {
  it('renders read-only for a Member when the server says the task is not editable', () => {
    mockUserRole = 100; // ROLE_MEMBER
    renderModal({ task: baseTask({ assignees: [], canEdit: false }) });
    expect(screen.getByText('VIEW TASK')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save changes' })).not.toBeInTheDocument();
  });

  it('keeps the form editable for a Member when the server says the task is editable', () => {
    mockUserRole = 100;
    renderModal({
      task: baseTask({
        assignees: [{ resourceId: 'r1', name: 'Alice', units: 1 }],
        canEdit: true,
      }),
    });
    expect(screen.getByText('EDIT TASK')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeInTheDocument();
  });
});

// ----- Assignee diff (syncAssignments) -------------------------------------

describe('assignee save sequencer', () => {
  it('adding a new assignee POSTs it through addAssignment on save', async () => {
    mockPool = [{ resource: { id: 'r-bob', name: 'Bob Stone' }, roleTitle: 'Engineer' }];
    const { props } = renderModal({ task: baseTask() });
    fireEvent.change(screen.getByLabelText('Search people to assign'), { target: { value: 'Bob' } });
    fireEvent.click(await screen.findByRole('button', { name: /Bob Stone/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(props.onClose).toHaveBeenCalled());
    expect(addAssignmentMutate).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: 'edit-task-id', resourceId: 'r-bob', units: 1 }),
    );
  });

  const ALICE = { assignees: [{ resourceId: 'r1', name: 'Alice', units: 0.5 }] };

  it("saves an existing assignee's new units against the assignment row", async () => {
    mockSavedAssignments = [{ id: 'tr-1', resourceId: 'r1' }];
    renderModal({ task: baseTask(ALICE) });
    const pct = screen.getByLabelText<HTMLInputElement>('Allocation percent for Alice');
    expect(pct.value).toBe('50');
    fireEvent.change(pct, { target: { value: '80' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() =>
      expect(updateAssignmentMutate).toHaveBeenCalledWith({
        id: 'tr-1',
        resourceId: 'r1',
        units: 0.8,
        overageReason: undefined,
      }),
    );
    expect(addAssignmentMutate).not.toHaveBeenCalled();
    expect(removeAssignmentMutate).not.toHaveBeenCalled();
  });

  it('deletes the assignment row of a removed assignee', async () => {
    mockSavedAssignments = [{ id: 'tr-1', resourceId: 'r1' }];
    renderModal({ task: baseTask(ALICE) });
    fireEvent.click(screen.getByRole('button', { name: 'Remove Alice' }));
    expect(screen.queryByText('Alice')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(removeAssignmentMutate).toHaveBeenCalledWith('tr-1'));
  });

  it('says so, rather than dropping the change, when the assignment row is unknown', async () => {
    mockSavedAssignments = undefined;
    const onClose = vi.fn();
    renderModal({ task: baseTask(ALICE), onClose });
    fireEvent.click(screen.getByRole('button', { name: 'Remove Alice' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(await screen.findByText(/Couldn't read Alice's assignment/)).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('holds Save over the ceiling until the overage is accepted with a reason', async () => {
    mockSavedAssignments = [{ id: 'tr-1', resourceId: 'r1' }];
    mockCheck = { result: judgedAt(130) };
    renderModal({ task: baseTask(ALICE) });
    const pct = screen.getByLabelText('Allocation percent for Alice');
    fireEvent.change(pct, { target: { value: '100' } });
    expect(screen.getByRole('alert')).toHaveTextContent('takes Alice to 130%');
    const save = screen.getByRole('button', { name: 'Save changes' });
    expect(save).toBeDisabled();

    const accept = (reason: string) => {
      fireEvent.change(screen.getByLabelText(/why is this OK/), { target: { value: reason } });
      fireEvent.click(screen.getByRole('button', { name: 'Accept the overage' }));
    };
    accept('Launch week');
    expect(screen.getByText(/accepted: Launch week/)).toBeInTheDocument();
    expect(updateAssignmentMutate).not.toHaveBeenCalled();

    // The reason was given for 100%, so another number needs its own.
    fireEvent.change(pct, { target: { value: '110' } });
    expect(save).toBeDisabled();
    accept('Still launch week');
    fireEvent.click(save);
    await waitFor(() =>
      expect(updateAssignmentMutate).toHaveBeenCalledWith(
        expect.objectContaining({ units: 1.1, overageReason: 'Still launch week' }),
      ),
    );
  });

  it.each<[string, Partial<AssignmentCheckState>]>([
    ['is running', { result: undefined, isChecking: true }],
    ['failed', { result: undefined, error: new Error('down') }],
  ])('holds Save while the check %s', (_name, check) => {
    mockCheck = check;
    renderModal({ task: baseTask(ALICE) });
    fireEvent.change(screen.getByLabelText('Allocation percent for Alice'), {
      target: { value: '80' },
    });
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();
  });

  it('says a new task is not checked, and asks for a reason if its save is refused', async () => {
    mockPool = [{ resource: { id: 'r-bob', name: 'Bob Stone' }, roleTitle: 'Engineer' }];
    addAssignmentMutate.mockRejectedValueOnce(
      new AxiosError('conflict', undefined, undefined, undefined, {
        status: 409,
        data: { code: 'allocation_over_ceiling', detail: 'x', verdict: makeVerdict(130) },
      } as AxiosResponse),
    );
    mockCheck = { result: judgedAt(130) };
    renderModal();
    fireEvent.change(screen.getByLabelText('Task name *'), { target: { value: 'New one' } });
    fireEvent.change(screen.getByLabelText('Search people to assign'), { target: { value: 'Bob' } });
    fireEvent.click(await screen.findByRole('button', { name: /Bob Stone/ }));
    expect(screen.getByText(/Load not checked: a new task/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Create task' }));

    expect(await screen.findByText(/one goes over their ceiling/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/why is this OK/), { target: { value: 'Agreed' } });
    fireEvent.click(screen.getByRole('button', { name: 'Accept the overage' }));
    fireEvent.click(screen.getByRole('button', { name: 'Create task' }));
    await waitFor(() =>
      expect(addAssignmentMutate).toHaveBeenLastCalledWith(
        expect.objectContaining({ resourceId: 'r-bob', overageReason: 'Agreed' }),
      ),
    );
    expect(createMutate).toHaveBeenCalledTimes(1);
  });

  it('surfaces a non-blocking warning when the assignment tail fails after the task saved', async () => {
    mockPool = [{ resource: { id: 'r-bob', name: 'Bob Stone' }, roleTitle: '' }];
    addAssignmentMutate.mockRejectedValueOnce(new Error('assignment blew up'));
    const onClose = vi.fn();
    renderModal({ task: baseTask(), onClose });
    fireEvent.change(screen.getByLabelText('Search people to assign'), { target: { value: 'Bob' } });
    fireEvent.click(await screen.findByRole('button', { name: /Bob Stone/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(
      await screen.findByText(/Saved task, but updating assignments or dependencies failed: assignment blew up/),
    ).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('shows the generic tail-failure copy when the rejection is not an Error', async () => {
    mockPool = [{ resource: { id: 'r-bob', name: 'Bob Stone' }, roleTitle: '' }];
    addAssignmentMutate.mockRejectedValueOnce('just a string');
    renderModal({ task: baseTask() });
    fireEvent.change(screen.getByLabelText('Search people to assign'), { target: { value: 'Bob' } });
    fireEvent.click(await screen.findByRole('button', { name: /Bob Stone/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(
      await screen.findByText('Saved task, but updating assignments or dependencies failed.'),
    ).toBeInTheDocument();
  });
});

// ----- Predecessor hydration + removal (syncPredecessors) ------------------

describe('predecessor hydration + removal', () => {
  it('hydrates the working predecessor list from the resolved dependency query', async () => {
    mockServerPredecessors = [
      { id: 'dep-1', predecessorId: 'pred-a', successorId: 'edit-task-id' },
    ];
    renderModal({ task: baseTask() });
    // Named row appears once the hydration effect runs.
    expect(await screen.findByText(/Predecessor A/)).toBeInTheDocument();
  });

  it('removing a hydrated predecessor fires removeDependency with the edge id on save', async () => {
    mockServerPredecessors = [
      { id: 'dep-1', predecessorId: 'pred-a', successorId: 'edit-task-id' },
    ];
    renderModal({ task: baseTask() });
    await screen.findByText(/Predecessor A/);
    fireEvent.click(screen.getByRole('button', { name: /Remove predecessor Predecessor A/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() =>
      expect(removeDependencyMutate).toHaveBeenCalledWith({
        id: 'dep-1',
        predecessor: 'pred-a',
        successor: 'edit-task-id',
      }),
    );
  });
});

// ----- Delete blast radius --------------------------------------------------

it('delete confirm quantifies the cascade of subtasks and dependency edges', () => {
  mockUserRole = 400;
  mockTasks = [
    { id: 'edit-task-id', wbs: '1.1', name: 'Existing task', isSubtask: false } as Partial<Task>,
    { id: 'sub-1', wbs: '1.1.1', name: 'Child A', isSubtask: true } as Partial<Task>,
    { id: 'sub-2', wbs: '1.1.2', name: 'Child B', isSubtask: true } as Partial<Task>,
  ];
  mockLinks = [{ sourceId: 'edit-task-id', targetId: 'other' }];
  renderModal({ task: baseTask({ name: 'Parent' }) });
  fireEvent.click(screen.getByRole('button', { name: 'Delete task' }));
  const dialog = screen.getByRole('alertdialog');
  expect(within(dialog).getByText(/2 subtasks and 1 dependency link/)).toBeInTheDocument();
});

// ----- Desktop scrim ------------------------------------------------------

describe('desktop backdrop', () => {
  it('closes immediately when the backdrop is clicked and the form is pristine', () => {
    const onClose = vi.fn();
    const { container } = renderModal({ onClose });
    const scrim = container.querySelector('div[aria-hidden="true"]');
    expect(scrim).not.toBeNull();
    fireEvent.pointerDown(scrim!);
    expect(onClose).toHaveBeenCalled();
  });

  it('prompts to discard when the backdrop is clicked and the form is dirty', () => {
    const onClose = vi.fn();
    const { container } = renderModal({ onClose });
    fireEvent.change(screen.getByLabelText('Task name *'), { target: { value: 'unsaved' } });
    const scrim = container.querySelector('div[aria-hidden="true"]');
    fireEvent.pointerDown(scrim!);
    expect(screen.getByText('Discard unsaved changes?')).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });
});

// ----- Mobile shell callbacks ---------------------------------------------

describe('mobile shell', () => {
  it('mobile: Cancel while dirty opens the discard dialog and Discard closes', () => {
    const onClose = vi.fn();
    renderModal({ isMobile: true, onClose });
    fireEvent.change(screen.getByLabelText('Task name *'), { target: { value: 'draft' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByText('Discard unsaved changes?')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Discard changes' }));
    expect(onClose).toHaveBeenCalled();
  });

  it('mobile: "Keep editing" on the discard dialog dismisses it and keeps the form open', () => {
    const onClose = vi.fn();
    renderModal({ isMobile: true, onClose });
    fireEvent.change(screen.getByLabelText('Task name *'), { target: { value: 'draft' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByText('Discard unsaved changes?')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(screen.queryByText('Discard unsaved changes?')).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('mobile: the delete dialog Cancel button dismisses without deleting', () => {
    mockUserRole = 400;
    renderModal({ task: baseTask(), isMobile: true });
    fireEvent.click(screen.getByRole('button', { name: 'Delete task' }));
    const dialog = screen.getByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(deleteMutate).not.toHaveBeenCalled();
  });

  it('mobile: confirming delete calls deleteTask and closes', async () => {
    mockUserRole = 400;
    const onClose = vi.fn();
    renderModal({ task: baseTask(), isMobile: true, onClose });
    fireEvent.click(screen.getByRole('button', { name: 'Delete task' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await Promise.resolve();
    await Promise.resolve();
    expect(deleteMutate).toHaveBeenCalledWith('edit-task-id');
    expect(onClose).toHaveBeenCalled();
  });
});

// ----- Multi-field 409 conflict banner -------------------------------------

function makeConflictError(overrides: Record<string, unknown> = {}): AxiosError {
  const err = new AxiosError('Conflict');
  err.response = {
    status: 409,
    statusText: 'Conflict',
    headers: {},
    config: { headers: new AxiosHeaders() },
    data: {
      code: 'sync_conflict',
      detail: 'Someone else changed this.',
      conflict_fields: ['name'],
      server_value: { name: 'Their name' },
      client_value: {},
      server_version: 9,
      ...overrides,
    },
  };
  return err;
}

it('conflict banner joins multiple fields, labels an unknown field, and omits blank server values', async () => {
  updateMutate.mockRejectedValueOnce(
    makeConflictError({
      conflict_fields: ['name', 'custom_widget'],
      server_value: { name: null, custom_widget: { nested: true } },
    }),
  );
  renderModal({ task: baseTask({ serverVersion: 3 }) });
  fireEvent.change(screen.getByLabelText('Task name *'), { target: { value: 'My edit' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));

  const banner = await screen.findByRole('alert');
  // Multiple fields → natural-language "A and B" list, unknown field humanized.
  expect(banner).toHaveTextContent(/Name and Custom widget/);
  // Neither a null nor an object server value renders a "now …" clause.
  expect(banner).not.toHaveTextContent(/now “/);
});

// ----- Footer Cancel while pristine closes directly (no discard prompt) -----

it('clicking Cancel on a pristine form closes immediately without a discard prompt', () => {
  const onClose = vi.fn();
  renderModal({ onClose });
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(onClose).toHaveBeenCalled();
  expect(screen.queryByText('Discard unsaved changes?')).not.toBeInTheDocument();
});

// ----- Predecessor add happy-path (syncPredecessors added loop) -------------
// The cycle suite only exercises the REJECT path of addDependency. This locks
// in the success path: a newly-picked predecessor is POSTed on save and the
// modal closes (line 580 happy branch).

it('adding a predecessor POSTs it through addDependency and closes on save', async () => {
  const onClose = vi.fn();
  renderModal({ task: baseTask(), onClose });
  fireEvent.click(screen.getByRole('button', { name: /link predecessor/i }));
  fireEvent.change(screen.getByLabelText(/search predecessor tasks/i), {
    target: { value: 'Predecessor A' },
  });
  fireEvent.click(await screen.findByRole('button', { name: /Predecessor A/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await waitFor(() =>
    expect(addDependencyMutate).toHaveBeenCalledWith({
      predecessor: 'pred-a',
      successor: 'edit-task-id',
    }),
  );
  await waitFor(() => expect(onClose).toHaveBeenCalled());
});

// ----- Sprint selection reaches the PATCH/POST payload (agile projects) -----
// The `agile_features ? { sprint } : {}` spread and the sprint <select>'s
// onChange (lines 630/656/996) only run on an agile project.

it('create mode: changing the Sprint select puts the sprint id in the create payload', async () => {
  mockProject = { agile_features: true };
  mockSprints = [
    { id: 's-plan', name: 'Sprint Plan', state: 'PLANNED' },
    { id: 's-active', name: 'Sprint Active', state: 'ACTIVE' },
  ];
  renderModal();
  fireEvent.change(screen.getByLabelText('Task name *'), { target: { value: 'Planned work' } });
  fireEvent.change(screen.getByLabelText('Sprint'), { target: { value: 's-plan' } });
  fireEvent.click(screen.getByRole('button', { name: 'Create task' }));
  await Promise.resolve();
  expect(createMutate).toHaveBeenCalledWith(expect.objectContaining({ sprint: 's-plan' }));
});

it('edit mode: clearing the Sprint select sends sprint:null on an agile project', async () => {
  mockProject = { agile_features: true };
  mockSprints = [{ id: 's-plan', name: 'Sprint Plan', state: 'PLANNED' }];
  renderModal({ task: baseTask({ sprintId: 's-plan' }) });
  const sprint = screen.getByLabelText<HTMLSelectElement>('Sprint');
  expect(sprint.value).toBe('s-plan');
  fireEvent.change(sprint, { target: { value: '' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await Promise.resolve();
  expect(updateMutate).toHaveBeenCalledWith(expect.objectContaining({ sprint: null }));
});

it('non-agile create omits the sprint key entirely from the payload', async () => {
  mockProject = { agile_features: false };
  renderModal();
  fireEvent.change(screen.getByLabelText('Task name *'), { target: { value: 'No sprint here' } });
  fireEvent.click(screen.getByRole('button', { name: 'Create task' }));
  await Promise.resolve();
  const payload = createMutate.mock.calls[0][0] as Record<string, unknown>;
  expect('sprint' in payload).toBe(false);
});

// ----- Duration flooring on keyboard submit (#1974) ------------------------
// A ⌘+S submit can fire while the Duration field holds a transient sub-1 value
// that never blurred; handleSubmit floors it to 1 before sending (line 611
// false branch). Edit mode is used because create mode's formIsValid gate
// blocks submit on a sub-1 duration.

it('edit mode: a sub-1 Duration is floored to 1 in the PATCH payload on ⌘+S (#1974)', async () => {
  renderModal({ task: baseTask({ duration: 5 }) });
  const dur = screen.getByLabelText<HTMLInputElement>(/Duration/);
  // Type "0" without blurring, then keyboard-submit — the field's own blur
  // normalizer never runs, so handleSubmit must floor it.
  fireEvent.change(dur, { target: { value: '0' } });
  expect(dur.value).toBe('0');
  fireEvent.keyDown(document, { key: 's', metaKey: true });
  await Promise.resolve();
  expect(updateMutate).toHaveBeenCalledWith(expect.objectContaining({ duration: 1 }));
});

// ----- Non-Error rejection fallback copy (outer catch, line 707) -----------

it('surfaces the generic save-error copy when create rejects with a non-Error value', async () => {
  createMutate.mockRejectedValueOnce('kaboom string');
  const onClose = vi.fn();
  renderModal({ onClose });
  fireEvent.change(screen.getByLabelText('Task name *'), { target: { value: 'Doomed' } });
  fireEvent.click(screen.getByRole('button', { name: 'Create task' }));
  await Promise.resolve();
  await Promise.resolve();
  expect(await screen.findByText(/Couldn.t save the task\. Try again\./)).toBeInTheDocument();
  expect(onClose).not.toHaveBeenCalled();
});

// #4841: a create under a parent that would make the parent a summary while it drives an
// SS/SF link. `POST /tasks/` reports it as a field error on `parent_id` with no `detail`.
it('shows the server sentence when a create under a parent is refused (summary_start_link)', async () => {
  const sentence = '“Phase” cannot become a summary task: it drives “Test” (SS).';
  const refusal = new AxiosError('Request failed with status code 400', undefined, undefined, undefined, {
    status: 400,
    data: { parent_id: [sentence], code: 'summary_start_link' },
  } as AxiosResponse);
  createMutate.mockRejectedValueOnce(refusal);
  const onClose = vi.fn();
  renderModal({ onClose });
  fireEvent.change(screen.getByLabelText('Task name *'), { target: { value: 'Child' } });
  fireEvent.click(screen.getByRole('button', { name: 'Create task' }));
  expect(await screen.findByText(sentence)).toBeInTheDocument();
  expect(screen.queryByText(/status code 400/)).not.toBeInTheDocument();
  expect(onClose).not.toHaveBeenCalled();
});

// ----- Predecessor hydration transient-failure guard #2 (#354, line 416) ---
// Once pristine holds real predecessors, a later empty resolve (a 401/transient
// refetch that returns []) must NOT wipe the working copy.

it('does not wipe hydrated predecessors when a later dependency resolve returns empty (#354)', async () => {
  mockServerPredecessors = [
    { id: 'dep-1', predecessorId: 'pred-a', successorId: 'edit-task-id' },
  ];
  const { rerender } = renderModal({ task: baseTask() });
  // First resolve hydrates the row.
  expect(await screen.findByText(/Predecessor A/)).toBeInTheDocument();
  // Simulate a transient empty refetch and force the hydration effect to re-run.
  mockServerPredecessors = [];
  rerender(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <TaskFormModal projectId="project-1" task={baseTask()} isMobile={false} onClose={vi.fn()} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  // Guard #2 skips the overwrite — the predecessor stays visible.
  expect(screen.getByText(/Predecessor A/)).toBeInTheDocument();
});

// ----- Dependent queries that have not resolved yet (#2459) ----------------
// `useScheduleTasks`, `useProjectResourcePool` and friends return undefined
// until their first response lands. The modal has to be usable in that window.

describe('unresolved dependent queries', () => {
  beforeEach(() => {
    mockTasks = undefined;
    mockLinks = undefined;
    mockPool = undefined;
  });

  it('create mode: renders without a parent picker until the schedule resolves', () => {
    renderModal();
    expect(screen.queryByLabelText(/Parent phase/)).not.toBeInTheDocument();
    // The rest of the form is still usable.
    expect(screen.getByLabelText('Task name *')).toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Predecessors' })).toBeInTheDocument();
  });

  it('edit mode: defers predecessor hydration until the task list is available', () => {
    mockServerPredecessors = [
      { id: 'dep-1', predecessorId: 'pred-a', successorId: 'edit-task-id' },
    ];
    renderModal({ task: baseTask() });
    // Hydration needs the task list to resolve names — nothing is seeded yet.
    expect(screen.queryByText(/Predecessor A/)).not.toBeInTheDocument();
  });

  it('edit mode: the assignee picker offers an empty pool rather than crashing', () => {
    renderModal({ task: baseTask() });
    expect(screen.getByLabelText('Search people to assign')).toBeInTheDocument();
  });

  // Until #3424 this test pinned the opposite: "claims no cascade when the
  // schedule cache holds nothing". An unresolved cache is not an empty one —
  // the confirm now says the counts are unavailable instead of claiming zero.
  it('delete confirm says the cascade counts are unavailable when the schedule cache holds nothing', () => {
    mockUserRole = 400;
    renderModal({ task: baseTask({ name: 'Orphan', wbs: '' }) });
    fireEvent.click(screen.getByRole('button', { name: 'Delete task' }));
    const dialog = screen.getByRole('alertdialog');
    expect(
      within(dialog).getByText(
        '“Orphan” will be permanently removed, along with any subtasks and dependency links on it (counts unavailable). This can’t be undone.',
      ),
    ).toBeInTheDocument();
    expect(within(dialog).queryByText(/\d+ (subtask|dependency link)/)).not.toBeInTheDocument();
  });
});

// ----- Predecessor whose task is not in the schedule cache ------------------

it('labels a hydrated predecessor by id when its task is missing from the schedule', async () => {
  mockServerPredecessors = [
    { id: 'dep-9', predecessorId: 'ghost-task-9999', successorId: 'edit-task-id' },
  ];
  renderModal({ task: baseTask() });
  expect(await screen.findByText(/Task ghost-/)).toBeInTheDocument();
});

// ----- Prefill fallbacks ---------------------------------------------------

it('edit mode: a task with no planned start opens with an empty date field', () => {
  renderModal({ task: baseTask({ plannedStart: null }) });
  expect(screen.getByLabelText<HTMLInputElement>('Planned start').value).toBe('');
});

it('edit mode: saving a task that never had a planned start sends planned_start: null', async () => {
  renderModal({ task: baseTask({ plannedStart: null }) });
  fireEvent.change(screen.getByLabelText('Task name *'), { target: { value: 'Still undated' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await Promise.resolve();
  expect(updateMutate).toHaveBeenCalledWith(expect.objectContaining({ planned_start: null }));
});

it('renders an empty type hint when the stored type is outside the catalog', () => {
  renderModal({ task: baseTask({ taskType: 'legacy_kind' as Task['taskType'] }) });
  const hint = document.getElementById('task-type-hint');
  expect(hint).not.toBeNull();
  expect(hint?.textContent).toBe('');
});

it('create mode: an explicitly null defaultSprintId leaves the sprint unset', () => {
  mockProject = { agile_features: true };
  mockSprints = [{ id: 'sprint-1', name: 'Sprint One', state: 'PLANNED' }];
  renderModal({ defaultSprintId: null });
  expect(screen.getByLabelText<HTMLSelectElement>('Sprint').value).toBe('');
});

// ----- Keyboard handler guards ---------------------------------------------

describe('document keydown guards', () => {
  it('⌘+S does nothing while the form is invalid', async () => {
    renderModal();
    fireEvent.keyDown(document, { key: 's', metaKey: true });
    await Promise.resolve();
    expect(createMutate).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('⌘+S does nothing for a read-only viewer', async () => {
    mockUserRole = ROLE_VIEWER;
    renderModal({ task: baseTask() });
    fireEvent.keyDown(document, { key: 's', metaKey: true });
    await Promise.resolve();
    expect(updateMutate).not.toHaveBeenCalled();
  });

  it('an unrelated key neither submits nor closes', async () => {
    const onClose = vi.fn();
    renderModal({ task: baseTask(), onClose });
    fireEvent.keyDown(document, { key: 'k' });
    await Promise.resolve();
    expect(onClose).not.toHaveBeenCalled();
    expect(updateMutate).not.toHaveBeenCalled();
  });
});

// ----- Save sequencer: rows that need no write ------------------------------

it('leaves an untouched assignee alone on save', async () => {
  renderModal({
    task: baseTask({ assignees: [{ resourceId: 'r1', name: 'Alice', units: 0.5 }] }),
  });
  fireEvent.change(screen.getByLabelText('Task name *'), { target: { value: 'Renamed only' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await waitFor(() => expect(updateMutate).toHaveBeenCalled());
  expect(addAssignmentMutate).not.toHaveBeenCalled();
  expect(updateAssignmentMutate).not.toHaveBeenCalled();
  expect(removeAssignmentMutate).not.toHaveBeenCalled();
});

it('leaves an untouched predecessor alone on save', async () => {
  mockServerPredecessors = [
    { id: 'dep-1', predecessorId: 'pred-a', successorId: 'edit-task-id' },
  ];
  const onClose = vi.fn();
  renderModal({ task: baseTask(), onClose });
  await screen.findByText(/Predecessor A/);
  fireEvent.change(screen.getByLabelText('Task name *'), { target: { value: 'Renamed only' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await waitFor(() => expect(onClose).toHaveBeenCalled());
  expect(addDependencyMutate).not.toHaveBeenCalled();
  expect(removeDependencyMutate).not.toHaveBeenCalled();
});

// ----- Invalid submits + non-Error delete rejection -------------------------

it('submitting the form while the name is empty is a guarded no-op', async () => {
  const onClose = vi.fn();
  const { container } = renderModal({ onClose });
  const form = container.ownerDocument.getElementById('task-form');
  expect(form).not.toBeNull();
  fireEvent.submit(form!);
  await Promise.resolve();
  expect(createMutate).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();
});

it('shows the server reason when a delete is refused (#5046)', async () => {
  mockUserRole = 400;
  const refusal = new AxiosError('Request failed with status code 400', undefined, undefined, undefined, {
    status: 400,
    data: { code: 'unschedulable_change', detail: 'The schedule cannot be recalculated.' },
  } as AxiosResponse);
  deleteMutate.mockRejectedValueOnce(refusal);
  renderModal({ task: baseTask() });
  fireEvent.click(screen.getByRole('button', { name: 'Delete task' }));
  fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
  expect(await screen.findByText('The schedule cannot be recalculated.')).toBeInTheDocument();
  expect(screen.queryByText(/status code 400/)).not.toBeInTheDocument();
});

it('shows the generic delete-failure copy when the rejection is not an Error', async () => {
  mockUserRole = 400;
  deleteMutate.mockRejectedValueOnce('nope');
  renderModal({ task: baseTask() });
  fireEvent.click(screen.getByRole('button', { name: 'Delete task' }));
  fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
  expect(await screen.findByText('Couldn’t delete the task.')).toBeInTheDocument();
  // The confirm dialog is dismissed so the form is reachable again.
  expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
});

// ----- Conflict banner without a field list ---------------------------------

it('conflict banner falls back to "this task" when the server names no fields', async () => {
  updateMutate.mockRejectedValueOnce(
    makeConflictError({ conflict_fields: [], server_value: {} }),
  );
  renderModal({ task: baseTask({ serverVersion: 3 }) });
  fireEvent.change(screen.getByLabelText('Task name *'), { target: { value: 'Mine' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  const banner = await screen.findByRole('alert');
  expect(banner).toHaveTextContent(/Someone else changed this task while you were editing/);
  expect(within(banner).queryByRole('listitem')).not.toBeInTheDocument();
});

// ----- Header fallback + pending submit labels ------------------------------

it('edit mode: an unnamed task falls back to the generic modal heading', () => {
  renderModal({ task: baseTask({ name: '' }) });
  expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent('Add task');
  expect(screen.getByText('EDIT TASK')).toBeInTheDocument();
});

describe('in-flight submit labels', () => {
  it('create mode reads "Creating…" and blocks a second submit', () => {
    mockCreatePending = true;
    renderModal();
    fireEvent.change(screen.getByLabelText('Task name *'), { target: { value: 'Anything' } });
    expect(screen.getByRole('button', { name: 'Creating…' })).toBeDisabled();
  });

  it('edit mode reads "Saving…" and blocks a second submit', () => {
    mockUpdatePending = true;
    renderModal({ task: baseTask() });
    expect(screen.getByRole('button', { name: 'Saving…' })).toBeDisabled();
  });

  it('milestone create mode also reads "Creating…" while in flight', () => {
    mockCreatePending = true;
    renderModal({ isMilestone: true });
    expect(screen.getByRole('button', { name: 'Creating…' })).toBeInTheDocument();
  });
});

// ----- Blast radius says "unavailable" while its source is unresolved (#3424)
// `allLinks` comes from a separate query BoardView never waits on; `?? []`
// there made the confirm silently drop the dependency clause mid-load.

it('delete confirm names dependency links as uncounted while the dependency query is unresolved', () => {
  mockUserRole = 400;
  mockTasks = [{ id: 'edit-task-id', wbs: '1.1', name: 'Existing task' } as Partial<Task>];
  mockLinks = undefined;
  renderModal({ task: baseTask() });
  fireEvent.click(screen.getByRole('button', { name: 'Delete task' }));
  const dialog = screen.getByRole('alertdialog');
  expect(
    within(dialog).getByText(/along with any dependency links on it \(count unavailable\)/),
  ).toBeInTheDocument();
  expect(within(dialog).queryByText(/\d+ dependency link/)).not.toBeInTheDocument();
});

// ----- Blast radius counts both edge directions ----------------------------

it('delete confirm counts dependency edges where the task is the successor', () => {
  mockUserRole = 400;
  mockTasks = [{ id: 'edit-task-id', wbs: '1.1', name: 'Existing task' } as Partial<Task>];
  mockLinks = [
    { sourceId: 'upstream', targetId: 'edit-task-id' },
    { sourceId: 'unrelated-a', targetId: 'unrelated-b' },
  ];
  renderModal({ task: baseTask() });
  fireEvent.click(screen.getByRole('button', { name: 'Delete task' }));
  const dialog = screen.getByRole('alertdialog');
  expect(within(dialog).getByText(/1 dependency link/)).toBeInTheDocument();
});

// #2760: the server clears the placeholder mark on any sent `duration`.
it.each([
  ['Task name *', 'Renamed'],
  ['Status', 'IN_PROGRESS'],
])('edit mode: changing only %s omits duration from the PATCH (#2760)', async (label, value) => {
  renderModal({ task: baseTask({ duration: 1, durationIsPlaceholder: true }) });
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
  fireEvent.keyDown(document, { key: 's', metaKey: true });
  await Promise.resolve();
  expect(updateMutate).toHaveBeenCalledTimes(1);
  expect(updateMutate.mock.calls[0][0]).not.toHaveProperty('duration');
});

it.each(['1', '3'])('edit mode: typing %s in Duration sends it (#2760)', async (typed) => {
  renderModal({ task: baseTask({ duration: 1, durationIsPlaceholder: true }) });
  fireEvent.input(screen.getByLabelText(/Duration/), { target: { value: typed } });
  fireEvent.keyDown(document, { key: 's', metaKey: true });
  await Promise.resolve();
  expect(updateMutate).toHaveBeenCalledWith(
    expect.objectContaining({ duration: Number(typed) }),
  );
});

it('can change an assignee it saved itself before a later write failed', async () => {
  mockPool = [
    { resource: { id: 'r-bob', name: 'Bob Stone' }, roleTitle: '' },
    { resource: { id: 'r-cara', name: 'Cara Diaz' }, roleTitle: '' },
  ];
  addAssignmentMutate
    .mockResolvedValueOnce({ assignment: { id: 'tr-new' }, warnings: [] })
    .mockRejectedValueOnce(new Error('assignment blew up'));
  updateAssignmentMutate.mockClear();
  renderModal();
  fireEvent.change(screen.getByLabelText('Task name *'), { target: { value: 'New one' } });
  for (const name of ['Bob', 'Cara']) {
    fireEvent.change(screen.getByLabelText('Search people to assign'), { target: { value: name } });
    fireEvent.click(await screen.findByRole('button', { name: new RegExp(name) }));
  }
  fireEvent.click(screen.getByRole('button', { name: 'Create task' }));
  await screen.findByText(/blew up/);
  fireEvent.change(screen.getByLabelText('Allocation percent for Bob Stone'), {
    target: { value: '50' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Create task' }));
  await waitFor(() =>
    expect(updateAssignmentMutate).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'tr-new', units: 0.5 }),
    ),
  );
});
