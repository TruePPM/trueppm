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
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { MemoryRouter } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AxiosError, type AxiosResponse } from 'axios';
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

function renderModal(props: Partial<Parameters<typeof TaskFormModal>[0]> = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const merged: Parameters<typeof TaskFormModal>[0] = {
    projectId: 'project-1',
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

// ----- Member read-only (server verdict) ------------------------------------

// ----- Assignee diff (syncAssignments) -------------------------------------

describe('assignee save sequencer', () => {
  it('adding a new assignee POSTs it through addAssignment on save', async () => {
    mockPool = [{ resource: { id: 'r-bob', name: 'Bob Stone' }, roleTitle: 'Engineer' }];
    const { props } = renderModal({});
    fireEvent.change(screen.getByLabelText(/Task name/), { target: { value: 'New' } });
    fireEvent.change(screen.getByLabelText('Search people to assign'), { target: { value: 'Bob' } });
    fireEvent.click(await screen.findByRole('button', { name: /Bob Stone/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Create task' }));
    await waitFor(() => expect(props.onClose).toHaveBeenCalled());
    expect(addAssignmentMutate).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: 'new-task-id', resourceId: 'r-bob', units: 1 }),
    );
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
    renderModal({ onClose });
    fireEvent.change(screen.getByLabelText(/Task name/), { target: { value: 'New' } });
    fireEvent.change(screen.getByLabelText('Search people to assign'), { target: { value: 'Bob' } });
    fireEvent.click(await screen.findByRole('button', { name: /Bob Stone/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Create task' }));
    expect(
      await screen.findByText(/Saved task, but updating assignments or dependencies failed: assignment blew up/),
    ).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('shows the generic tail-failure copy when the rejection is not an Error', async () => {
    mockPool = [{ resource: { id: 'r-bob', name: 'Bob Stone' }, roleTitle: '' }];
    addAssignmentMutate.mockRejectedValueOnce('just a string');
    renderModal({});
    fireEvent.change(screen.getByLabelText(/Task name/), { target: { value: 'New' } });
    fireEvent.change(screen.getByLabelText('Search people to assign'), { target: { value: 'Bob' } });
    fireEvent.click(await screen.findByRole('button', { name: /Bob Stone/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Create task' }));
    expect(
      await screen.findByText('Saved task, but updating assignments or dependencies failed.'),
    ).toBeInTheDocument();
  });
});

// ----- Predecessor hydration + removal (syncPredecessors) ------------------

// ----- Delete blast radius --------------------------------------------------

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

});

// ----- Multi-field 409 conflict banner -------------------------------------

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
  renderModal({ onClose });
  fireEvent.change(screen.getByLabelText(/Task name/), { target: { value: 'New' } });
  fireEvent.click(screen.getByRole('button', { name: /link predecessor/i }));
  fireEvent.change(screen.getByLabelText(/search predecessor tasks/i), {
    target: { value: 'Predecessor A' },
  });
  fireEvent.click(await screen.findByRole('button', { name: /Predecessor A/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Create task' }));
  await waitFor(() =>
    expect(addDependencyMutate).toHaveBeenCalledWith({
      predecessor: 'pred-a',
      successor: 'new-task-id',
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

});

// ----- Predecessor whose task is not in the schedule cache ------------------

// ----- Prefill fallbacks ---------------------------------------------------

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
    renderModal({});
    fireEvent.change(screen.getByLabelText(/Task name/), { target: { value: 'New' } });
    fireEvent.keyDown(document, { key: 's', metaKey: true });
    await Promise.resolve();
    expect(updateMutate).not.toHaveBeenCalled();
  });

  it('an unrelated key neither submits nor closes', async () => {
    const onClose = vi.fn();
    renderModal({ onClose });
    fireEvent.change(screen.getByLabelText(/Task name/), { target: { value: 'New' } });
    fireEvent.keyDown(document, { key: 'k' });
    await Promise.resolve();
    expect(onClose).not.toHaveBeenCalled();
    expect(updateMutate).not.toHaveBeenCalled();
  });
});

// ----- Save sequencer: rows that need no write ------------------------------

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

// ----- Conflict banner without a field list ---------------------------------

// ----- Header fallback + pending submit labels ------------------------------

describe('in-flight submit labels', () => {
  it('create mode reads "Creating…" and blocks a second submit', () => {
    mockCreatePending = true;
    renderModal();
    fireEvent.change(screen.getByLabelText('Task name *'), { target: { value: 'Anything' } });
    expect(screen.getByRole('button', { name: 'Creating…' })).toBeDisabled();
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

// ----- Blast radius counts both edge directions ----------------------------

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
