import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ProjectWorkflowPage } from './ProjectWorkflowPage';
import { PHASE_SWATCHES } from '@/lib/identityColors';
import { ROLE_ADMIN, ROLE_MEMBER, ROLE_SCHEDULER } from '@/lib/roles';
import type { ProjectPhase } from '@/hooks/useProjectPhases';
import type {
  ProjectCustomField,
  CreateCustomFieldPayload,
  UpdateCustomFieldPayload,
} from '@/hooks/useProjectCustomFields';
import type { BoardColumnDef } from '@/hooks/useBoardConfig';
import { auditDialogsAfterEach } from '@/test/a11y';

auditDialogsAfterEach();

const useCurrentUserRole = vi.fn();
const useProjectPhases = vi.fn();
const useBoardConfig = vi.fn();
const useProjectCustomFields = vi.fn();
const useProject = vi.fn();
const useUpdateProject = vi.fn();
const useActiveSprint = vi.fn();
const cadenceMutate = vi.fn();

const phaseCreate = vi.fn();
const phaseUpdate = vi.fn();
const phaseRemove = vi.fn();
const phaseReorder = vi.fn();
const boardSave = vi.fn();
const fieldCreate = vi.fn<(payload: CreateCustomFieldPayload, opts?: unknown) => void>();
const fieldUpdate =
  vi.fn<(args: { id: string; payload: UpdateCustomFieldPayload }, opts?: unknown) => void>();
const fieldRemove = vi.fn<(id: string) => void>();

vi.mock('@/hooks/useCurrentUserRole', () => ({
  useCurrentUserRole: () => useCurrentUserRole() as { role: number | null; isLoading: boolean },
}));

vi.mock('@/hooks/useProjectPhases', () => ({
  useProjectPhases: () =>
    useProjectPhases() as {
      phases: ProjectPhase[];
      isLoading: boolean;
      error: Error | null;
      create: { mutate: typeof phaseCreate; isPending: boolean; error: unknown };
      update: { mutate: typeof phaseUpdate; isPending: boolean };
      remove: { mutate: typeof phaseRemove; isPending: boolean; error: unknown; variables: string | undefined };
      reorder: { mutate: typeof phaseReorder };
    },
}));

// The `projectId ?? null` argument is forwarded to every project-scoped hook so a
// test can assert what the page does when it is mounted outside a project route
// (useProjectId() === undefined → the hooks are called with null and stay idle).
vi.mock('@/hooks/useBoardConfig', () => ({
  useBoardConfig: (projectId: string | null) =>
    useBoardConfig(projectId) as {
      columns: BoardColumnDef[];
      isLoading: boolean;
      save: typeof boardSave;
    },
  COLUMN_SLA_DEFAULTS: { BACKLOG: 14, NOT_STARTED: 7, IN_PROGRESS: 10, REVIEW: 4 },
}));

vi.mock('@/hooks/useProject', () => ({
  useProject: (projectId: string | null) =>
    useProject(projectId) as { data: unknown; isLoading: boolean },
}));

vi.mock('@/hooks/useProjectMutations', () => ({
  useUpdateProject: (projectId: string | null) => useUpdateProject(projectId) as unknown,
}));

vi.mock('@/hooks/useSprints', () => ({
  useActiveSprint: (projectId: string | null) =>
    useActiveSprint(projectId) as { sprint: unknown; isLoading: boolean },
}));

vi.mock('@/hooks/useProjectCustomFields', () => ({
  useProjectCustomFields: () =>
    useProjectCustomFields() as {
      fields: ProjectCustomField[];
      isLoading: boolean;
      error: Error | null;
      create: { mutate: typeof fieldCreate; isPending: boolean; error: unknown };
      update: { mutate: typeof fieldUpdate; isPending: boolean; error: unknown };
      remove: { mutate: typeof fieldRemove; isPending: boolean };
    },
}));

function makePhase(o: Partial<ProjectPhase> = {}): ProjectPhase {
  return {
    id: 'phase-1',
    name: 'Engineering',
    color: '#3E8C6D',
    priorityRank: 10,
    wbsPath: '1',
    taskCount: 12,
    serverVersion: 1,
    ...o,
  };
}

function makeColumn(o: Partial<BoardColumnDef> = {}): BoardColumnDef {
  return {
    status: 'BACKLOG',
    label: 'Backlog',
    visible: true,
    wipLimit: null,
    color: '#94A3B8',
    ageThresholdDays: null,
    ...o,
  };
}

/** Mount the page on a route that carries no `:projectId` segment, so
 *  `useProjectId()` resolves to undefined and every project-scoped hook is
 *  called with null. */
function renderPageOutsideProjectRoute() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/settings/workflow']}>
        <Routes>
          <Route path="/settings/workflow" element={<ProjectWorkflowPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/projects/p1/settings/workflow']}>
        <Routes>
          <Route
            path="/projects/:projectId/settings/workflow"
            element={<ProjectWorkflowPage />}
          />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  // Defaults: Admin user (sees all controls), three phases, default board config,
  // one custom field. Tests override these as needed.
  useCurrentUserRole.mockReturnValue({ role: ROLE_ADMIN, isLoading: false });
  useProjectPhases.mockReturnValue({
    phases: [
      makePhase({ id: 'p1', name: 'Engineering', taskCount: 12 }),
      makePhase({ id: 'p2', name: 'Build', taskCount: 8, color: '#7C3AED' }),
    ],
    isLoading: false,
    error: null,
    create: { mutate: phaseCreate, isPending: false, error: null },
    update: { mutate: phaseUpdate, isPending: false },
    remove: { mutate: phaseRemove, isPending: false, error: null, variables: undefined },
    reorder: { mutate: phaseReorder },
  });
  useBoardConfig.mockReturnValue({
    columns: [
      makeColumn({ status: 'BACKLOG', label: 'Backlog' }),
      makeColumn({ status: 'IN_PROGRESS', label: 'Doing', color: '#3B82F6' }),
      makeColumn({ status: 'COMPLETE', label: 'Done', color: '#22C55E' }),
    ],
    isLoading: false,
    save: boardSave,
  });
  // CadenceSection (#410): AGILE project, sprint cadence, no active sprint by default.
  useProject.mockReturnValue({
    data: { board_cadence: 'sprint', methodology: 'AGILE' },
    isLoading: false,
  });
  useUpdateProject.mockReturnValue({
    mutate: cadenceMutate,
    isPending: false,
    isError: false,
    error: null,
  });
  useActiveSprint.mockReturnValue({ sprint: null, isLoading: false });
  useProjectCustomFields.mockReturnValue({
    fields: [
      {
        id: 'f1',
        name: 'Vendor',
        fieldType: 'SINGLE_SELECT',
        required: false,
        options: [{ value: 'siemens', label: 'Siemens' }],
        order: 1,
        serverVersion: 1,
      },
    ],
    isLoading: false,
    error: null,
    create: { mutate: fieldCreate, isPending: false, error: null },
    update: { mutate: fieldUpdate, isPending: false, error: null },
    remove: { mutate: fieldRemove, isPending: false },
  });
});

describe('ProjectWorkflowPage — Phases section', () => {
  it('lists phases with their task counts', () => {
    renderPage();
    const phasesSection = screen.getByRole('region', { name: /Phases/i });
    expect(within(phasesSection).getByText('Engineering')).toBeInTheDocument();
    expect(within(phasesSection).getByText('12 tasks')).toBeInTheDocument();
    expect(within(phasesSection).getByText('8 tasks')).toBeInTheDocument();
  });

  it('offers no way to manufacture an empty phase from settings (#2952)', () => {
    // The button created a childless container literally named "New phase" —
    // the exact defect the creation-coherence work exists to remove, and why
    // the board used to render the same object as a lane and a card
    // (ADR-0843). A phase now comes from the authoring gesture, where it
    // arrives with work in it. Nothing replaces the button.
    renderPage();
    expect(screen.queryByRole('button', { name: /\+ Add phase/i })).not.toBeInTheDocument();
    expect(phaseCreate).not.toHaveBeenCalled();
  });

  it('names the inline rename field for assistive tech (issue 2199)', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole('button', { name: /^Engineering$/ }));
    // The autoFocus text box would otherwise announce as an unnamed edit box.
    expect(screen.getByRole('textbox', { name: 'Rename Engineering' })).toBeInTheDocument();
  });

  it('inline rename submits a PATCH on Enter', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole('button', { name: /^Engineering$/ }));
    const input = screen.getByDisplayValue('Engineering');
    await user.clear(input);
    await user.type(input, 'Engineering & Design{Enter}');
    expect(phaseUpdate).toHaveBeenCalledWith({
      id: 'p1',
      payload: { name: 'Engineering & Design' },
    });
  });

  it('hides edit controls for MEMBER role', () => {
    useCurrentUserRole.mockReturnValue({ role: ROLE_MEMBER, isLoading: false });
    renderPage();
    // The rename affordance is the edit control that remains here now that
    // "+ Add phase" is gone for everyone (#2952).
    expect(screen.queryByRole('button', { name: /^Engineering$/ })).not.toBeInTheDocument();
  });

  it('the empty state says where phases actually come from (#2952)', () => {
    // Deleting the create button without saying where phases come from would
    // dead-end the page — the wayfinding failure class in #2864.
    useProjectPhases.mockReturnValue({
      phases: [],
      isLoading: false,
      create: { mutate: phaseCreate, isPending: false },
      update: { mutate: phaseUpdate },
      remove: { mutate: vi.fn() },
      reorder: { mutate: vi.fn() },
    });
    renderPage();
    expect(screen.getByRole('link', { name: 'schedule' })).toBeInTheDocument();
    expect(screen.getByText(/indenting a task under another/)).toBeInTheDocument();
  });

  it('shows empty state when there are no phases', () => {
    useProjectPhases.mockReturnValue({
      phases: [],
      isLoading: false,
      error: null,
      create: { mutate: phaseCreate, isPending: false, error: null },
      update: { mutate: phaseUpdate, isPending: false },
      remove: { mutate: phaseRemove, isPending: false, error: null, variables: undefined },
      reorder: { mutate: phaseReorder },
    });
    renderPage();
    expect(screen.getByText(/No phases yet/i)).toBeInTheDocument();
  });
});

describe('ProjectWorkflowPage — Statuses section', () => {
  it('renders the columns returned by useBoardConfig', () => {
    renderPage();
    const statusSection = screen.getByRole('region', { name: /Statuses/i });
    expect(within(statusSection).getByText('Backlog')).toBeInTheDocument();
    expect(within(statusSection).getByText('Doing')).toBeInTheDocument();
    expect(within(statusSection).getByText('Done')).toBeInTheDocument();
  });

  it('offers no edit, only a retry, when the columns could not be read', () => {
    const retry = vi.fn();
    useBoardConfig.mockReturnValue({
      columns: [makeColumn({ status: 'BACKLOG', label: 'Backlog' })],
      isLoading: false,
      loadFailed: true,
      retry,
      save: boardSave,
    });
    renderPage();
    const statusSection = screen.getByRole('region', { name: /Statuses/i });
    // The stand-in defaults must not be on screen as if they were this project's.
    expect(within(statusSection).queryByText('Backlog')).not.toBeInTheDocument();
    expect(within(statusSection).queryByRole('button', { name: /Rename/ })).not.toBeInTheDocument();
    fireEvent.click(within(statusSection).getByRole('button', { name: /retry|try again/i }));
    expect(retry).toHaveBeenCalledOnce();
    expect(boardSave).not.toHaveBeenCalled();
  });

  it('hides edit controls for MEMBER role and reads "Visible"/"Hidden" instead of a toggle', () => {
    useCurrentUserRole.mockReturnValue({ role: ROLE_MEMBER, isLoading: false });
    renderPage();
    expect(screen.queryByRole('button', { name: /Hide column/i })).not.toBeInTheDocument();
    expect(screen.getAllByText('Visible').length).toBeGreaterThan(0);
  });

  it('toggling visibility persists the full column array via save()', async () => {
    useCurrentUserRole.mockReturnValue({ role: ROLE_SCHEDULER, isLoading: false });
    boardSave.mockResolvedValue(undefined);
    const user = userEvent.setup();
    renderPage();
    const statusSection = screen.getByRole('region', { name: /Statuses/i });
    const hideButtons = within(statusSection).getAllByRole('button', { name: /Hide column/i });
    await user.click(hideButtons[0]);
    expect(boardSave).toHaveBeenCalled();
    const next = boardSave.mock.calls[0][0] as BoardColumnDef[];
    expect(next.find((c) => c.status === 'BACKLOG')?.visible).toBe(false);
  });

  it('committing a per-column age limit persists ageThresholdDays via save() (#410)', async () => {
    useCurrentUserRole.mockReturnValue({ role: ROLE_SCHEDULER, isLoading: false });
    boardSave.mockResolvedValue(undefined);
    const user = userEvent.setup();
    renderPage();
    const statusSection = screen.getByRole('region', { name: /Statuses/i });
    const input = within(statusSection).getByRole('spinbutton', {
      name: /Age limit in days for Backlog/i,
    });
    await user.type(input, '6');
    await user.tab(); // blur commits
    expect(boardSave).toHaveBeenCalled();
    const next = boardSave.mock.calls[0][0] as BoardColumnDef[];
    expect(next.find((c) => c.status === 'BACKLOG')?.ageThresholdDays).toBe(6);
  });
});

describe('ProjectWorkflowPage — Board cadence section (#410)', () => {
  it('renders both cadence options for an AGILE project', () => {
    renderPage();
    const region = screen.getByRole('region', { name: /Board cadence/i });
    expect(within(region).getByRole('radio', { name: /Sprint-based/i })).toBeInTheDocument();
    expect(within(region).getByRole('radio', { name: /Continuous flow/i })).toBeInTheDocument();
  });

  it('selecting Continuous flow persists board_cadence', async () => {
    useCurrentUserRole.mockReturnValue({ role: ROLE_SCHEDULER, isLoading: false });
    const user = userEvent.setup();
    renderPage();
    const region = screen.getByRole('region', { name: /Board cadence/i });
    await user.click(within(region).getByRole('radio', { name: /Continuous flow/i }));
    expect(cadenceMutate).toHaveBeenCalledWith({ board_cadence: 'continuous' });
  });

  it('arrow keys move focus within the radiogroup without committing (rule 167)', async () => {
    useCurrentUserRole.mockReturnValue({ role: ROLE_SCHEDULER, isLoading: false });
    const user = userEvent.setup();
    renderPage();
    const region = screen.getByRole('region', { name: /Board cadence/i });
    const sprint = within(region).getByRole('radio', { name: /Sprint-based/i });
    const continuous = within(region).getByRole('radio', { name: /Continuous flow/i });
    sprint.focus();
    await user.keyboard('{ArrowRight}');
    expect(continuous).toHaveFocus();
    // Arrow navigation moves focus only — it must NOT trigger a save.
    expect(cadenceMutate).not.toHaveBeenCalled();
  });

  it('shows the active-sprint reassurance note when continuous with an active sprint', () => {
    useProject.mockReturnValue({
      data: { board_cadence: 'continuous', methodology: 'AGILE' },
      isLoading: false,
    });
    useActiveSprint.mockReturnValue({ sprint: { id: 's1', state: 'ACTIVE' }, isLoading: false });
    renderPage();
    const region = screen.getByRole('region', { name: /Board cadence/i });
    expect(within(region).getByText(/active sprint/i)).toBeInTheDocument();
    expect(within(region).getByText(/preserved and return/i)).toBeInTheDocument();
  });

  it('renders the cadence read-only (no radios) for a below-Scheduler MEMBER', () => {
    useCurrentUserRole.mockReturnValue({ role: ROLE_MEMBER, isLoading: false });
    renderPage();
    const region = screen.getByRole('region', { name: /Board cadence/i });
    expect(within(region).queryByRole('radio')).not.toBeInTheDocument();
    expect(
      within(region).getByLabelText(
        'Board cadence: Sprint-based, managed by the project scheduler. View only.',
      ),
    ).toBeInTheDocument();
  });

  it('does not render the cadence picker for a WATERFALL project', () => {
    useProject.mockReturnValue({
      data: { board_cadence: 'sprint', methodology: 'WATERFALL' },
      isLoading: false,
    });
    renderPage();
    const region = screen.getByRole('region', { name: /Board cadence/i });
    expect(within(region).queryByRole('radio')).not.toBeInTheDocument();
    expect(within(region).getByText(/doesn.+apply/i)).toBeInTheDocument();
  });
});

describe('ProjectWorkflowPage — Fields section', () => {
  it('renders both built-in and custom fields', () => {
    renderPage();
    const fieldsSection = screen.getByRole('region', { name: /Fields/i });
    expect(within(fieldsSection).getByText('Phase')).toBeInTheDocument();
    expect(within(fieldsSection).getByText('Owner')).toBeInTheDocument();
    expect(within(fieldsSection).getByText('Critical-path')).toBeInTheDocument();
    expect(within(fieldsSection).getByText('Vendor')).toBeInTheDocument();
  });

  it('opens the create modal and submits a TEXT field', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole('button', { name: /\+ New field/i }));
    const dialog = screen.getByRole('dialog');
    const nameInput = within(dialog).getByDisplayValue('');
    await user.type(nameInput, 'Compliance gate');
    await user.click(within(dialog).getByRole('button', { name: /Add field/i }));
    expect(fieldCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Compliance gate',
        fieldType: 'TEXT',
        required: false,
      }),
      expect.any(Object),
    );
  });

  it('requires at least one option when type is SINGLE_SELECT', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole('button', { name: /\+ New field/i }));
    const dialog = screen.getByRole('dialog');
    await user.type(within(dialog).getByDisplayValue(''), 'Vendor');
    await user.selectOptions(
      within(dialog).getByRole('combobox'),
      'SINGLE_SELECT',
    );
    expect(within(dialog).getByRole('button', { name: /Add field/i })).toBeDisabled();
  });

  it('disables the type selector in edit mode (field_type is immutable)', async () => {
    const user = userEvent.setup();
    renderPage();
    const fieldsSection = screen.getByRole('region', { name: /Fields/i });
    await user.click(within(fieldsSection).getByRole('button', { name: /Edit Vendor/i }));
    const dialog = screen.getByRole('dialog');
    const typeSelect = within(dialog).getByRole('combobox');
    expect(typeSelect).toBeDisabled();
  });

  it('hides new-field button for MEMBER role', () => {
    useCurrentUserRole.mockReturnValue({ role: ROLE_MEMBER, isLoading: false });
    renderPage();
    expect(screen.queryByRole('button', { name: /\+ New field/i })).not.toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// Board cadence — loading, keyboard nav, error, and no-op selection
// ---------------------------------------------------------------------------

describe('ProjectWorkflowPage — Board cadence extras', () => {
  it('renders a loading skeleton while the project is loading', () => {
    useProject.mockReturnValue({ data: undefined, isLoading: true });
    renderPage();
    const region = screen.getByRole('region', { name: /Board cadence/i });
    expect(within(region).queryByRole('radio')).not.toBeInTheDocument();
  });

  it('clicking the already-selected cadence does not persist', async () => {
    useCurrentUserRole.mockReturnValue({ role: ROLE_SCHEDULER, isLoading: false });
    const user = userEvent.setup();
    renderPage();
    const region = screen.getByRole('region', { name: /Board cadence/i });
    // Sprint is already selected by default — re-clicking must not mutate.
    await user.click(within(region).getByRole('radio', { name: /Sprint-based/i }));
    expect(cadenceMutate).not.toHaveBeenCalled();
  });

  it('ArrowLeft/Home/End move focus within the radiogroup without committing', async () => {
    useCurrentUserRole.mockReturnValue({ role: ROLE_SCHEDULER, isLoading: false });
    const user = userEvent.setup();
    renderPage();
    const region = screen.getByRole('region', { name: /Board cadence/i });
    const sprint = within(region).getByRole('radio', { name: /Sprint-based/i });
    const continuous = within(region).getByRole('radio', { name: /Continuous flow/i });

    continuous.focus();
    await user.keyboard('{Home}');
    expect(sprint).toHaveFocus();

    await user.keyboard('{End}');
    expect(continuous).toHaveFocus();

    await user.keyboard('{ArrowLeft}');
    expect(sprint).toHaveFocus();

    await user.keyboard('{ArrowUp}');
    expect(sprint).toHaveFocus(); // clamped at index 0

    // A non-navigation key is ignored (no focus change, no commit).
    await user.keyboard('a');
    expect(sprint).toHaveFocus();
    expect(cadenceMutate).not.toHaveBeenCalled();
  });

  it('keyboard navigation is inert for a read-only viewer', async () => {
    useCurrentUserRole.mockReturnValue({ role: ROLE_MEMBER, isLoading: false });
    const user = userEvent.setup();
    renderPage();
    // No radiogroup rendered at all for a viewer, so nothing to key through.
    const region = screen.getByRole('region', { name: /Board cadence/i });
    expect(within(region).queryByRole('radiogroup')).not.toBeInTheDocument();
    await user.keyboard('{ArrowRight}');
    expect(cadenceMutate).not.toHaveBeenCalled();
  });

  it('shows a server error detail when the cadence update fails', () => {
    useUpdateProject.mockReturnValue({
      mutate: cadenceMutate,
      isPending: false,
      isError: true,
      error: { response: { data: { detail: 'Board is locked' } } },
    });
    renderPage();
    const region = screen.getByRole('region', { name: /Board cadence/i });
    expect(within(region).getByText('Board is locked')).toBeInTheDocument();
  });

  it('falls back to a generic message when the error has no detail', () => {
    useUpdateProject.mockReturnValue({
      mutate: cadenceMutate,
      isPending: false,
      isError: true,
      error: {},
    });
    renderPage();
    const region = screen.getByRole('region', { name: /Board cadence/i });
    expect(within(region).getByText('Could not update board cadence.')).toBeInTheDocument();
  });

  it('surfaces a raw string error body from the server', () => {
    useUpdateProject.mockReturnValue({
      mutate: cadenceMutate,
      isPending: false,
      isError: true,
      error: { response: { data: 'Service Unavailable' } },
    });
    renderPage();
    const region = screen.getByRole('region', { name: /Board cadence/i });
    expect(within(region).getByText('Service Unavailable')).toBeInTheDocument();
  });

  it('surfaces a per-field string error when there is no top-level detail', () => {
    useUpdateProject.mockReturnValue({
      mutate: cadenceMutate,
      isPending: false,
      isError: true,
      error: { response: { data: { board_cadence: 'Invalid choice' } } },
    });
    renderPage();
    const region = screen.getByRole('region', { name: /Board cadence/i });
    expect(within(region).getByText('Invalid choice')).toBeInTheDocument();
  });

  it('disables cadence radios while an update is pending', () => {
    useUpdateProject.mockReturnValue({
      mutate: cadenceMutate,
      isPending: true,
      isError: false,
      error: null,
    });
    renderPage();
    const region = screen.getByRole('region', { name: /Board cadence/i });
    expect(within(region).getByRole('radio', { name: /Sprint-based/i })).toBeDisabled();
  });
});

// ---------------------------------------------------------------------------
// Board cadence — failed project GET (#3542)
// ---------------------------------------------------------------------------

describe('ProjectWorkflowPage — Board cadence failed GET (#3542)', () => {
  const refetchProject = vi.fn();

  // Before the fix, `isLoading || !project` never cleared on a failed GET
  // (`isLoading` settles to false on a terminal failure, but `!project` stays
  // true forever) — the section pulsed a skeleton placeholder with no error
  // and no retry.
  it('renders an error with Retry, not a perpetual skeleton, when the project GET fails', () => {
    useProject.mockReturnValue({
      data: undefined,
      isLoading: false,
      isError: true,
      refetch: refetchProject,
    });
    renderPage();
    const region = screen.getByRole('region', { name: /Board cadence/i });
    expect(within(region).getByText("Couldn't load board cadence.")).toBeInTheDocument();
    const retry = within(region).getByRole('button', { name: 'Retry' });
    expect(retry).toBeInTheDocument();
    expect(within(region).queryByRole('radiogroup')).not.toBeInTheDocument();
  });

  it('retries the project query on click', async () => {
    const user = userEvent.setup();
    useProject.mockReturnValue({
      data: undefined,
      isLoading: false,
      isError: true,
      refetch: refetchProject,
    });
    renderPage();
    const region = screen.getByRole('region', { name: /Board cadence/i });
    await user.click(within(region).getByRole('button', { name: 'Retry' }));
    expect(refetchProject).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// PhaseRow — color picker, delete, rename revert, delete error
// ---------------------------------------------------------------------------

describe('ProjectWorkflowPage — PhaseRow interactions', () => {
  it('offers every shared phase swatch', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole('button', { name: /Change color for Engineering/i }));
    for (const { name } of PHASE_SWATCHES) {
      expect(screen.getByRole('button', { name: `Set phase color to ${name}` })).toBeVisible();
    }
  });

  it('recolors a phase through the swatch picker', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole('button', { name: /Change color for Engineering/i }));
    await user.click(screen.getByRole('button', { name: /Set phase color to Violet/i }));
    expect(phaseUpdate).toHaveBeenCalledWith({ id: 'p1', payload: { color: '#7C3AED' } });
  });

  it('clears a phase color to inherit the default', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole('button', { name: /Change color for Engineering/i }));
    const picker = screen.getByRole('button', { name: /Set phase color to Sage/i }).parentElement!;
    await user.click(within(picker).getByRole('button', { name: /^Clear$/ }));
    expect(phaseUpdate).toHaveBeenCalledWith({ id: 'p1', payload: { color: null } });
  });

  it('deletes a phase', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole('button', { name: /Delete phase Engineering/i }));
    expect(phaseRemove).toHaveBeenCalledWith('p1');
  });

  it('reverts an unchanged rename on blur without a PATCH', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole('button', { name: /^Engineering$/ }));
    const input = screen.getByDisplayValue('Engineering');
    await user.tab(); // blur with no change
    expect(phaseUpdate).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /^Engineering$/ })).toBeInTheDocument();
    expect(input).not.toBeInTheDocument();
  });

  it('Escape cancels an in-flight rename', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole('button', { name: /^Engineering$/ }));
    const input = screen.getByDisplayValue('Engineering');
    await user.clear(input);
    await user.type(input, 'Discarded{Escape}');
    expect(phaseUpdate).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /^Engineering$/ })).toBeInTheDocument();
  });

  it('surfaces a delete error inline for the failed phase only', () => {
    useProjectPhases.mockReturnValue({
      phases: [makePhase({ id: 'p1', name: 'Engineering', taskCount: 12 })],
      isLoading: false,
      error: null,
      create: { mutate: phaseCreate, isPending: false, error: null },
      update: { mutate: phaseUpdate, isPending: false },
      remove: {
        mutate: phaseRemove,
        isPending: false,
        error: { response: { data: { detail: 'Phase has tasks' } } },
        variables: 'p1',
      },
      reorder: { mutate: phaseReorder },
    });
    renderPage();
    expect(screen.getByText('Phase has tasks')).toBeInTheDocument();
  });

  it('shows a loading placeholder for phases', () => {
    useProjectPhases.mockReturnValue({
      phases: [],
      isLoading: true,
      error: null,
      create: { mutate: phaseCreate, isPending: false, error: null },
      update: { mutate: phaseUpdate, isPending: false },
      remove: { mutate: phaseRemove, isPending: false, error: null, variables: undefined },
      reorder: { mutate: phaseReorder },
    });
    renderPage();
    const region = screen.getByRole('region', { name: /Phases/i });
    // Rule 248: a skeleton ghost with a named status node, never bare text (#2431).
    expect(within(region).getByRole('status', { name: /Loading phases/i })).toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// StatusRow — color picker, age threshold commit branches, label edit
// ---------------------------------------------------------------------------

describe('ProjectWorkflowPage — StatusRow interactions', () => {
  beforeEach(() => {
    useCurrentUserRole.mockReturnValue({ role: ROLE_SCHEDULER, isLoading: false });
    boardSave.mockResolvedValue(undefined);
  });

  it('recolors a status column through the swatch picker', async () => {
    const user = userEvent.setup();
    renderPage();
    const section = screen.getByRole('region', { name: /Statuses/i });
    await user.click(within(section).getByRole('button', { name: /Change color for Backlog/i }));
    await user.click(within(section).getByRole('button', { name: /Set status color to Red/i }));
    expect(boardSave).toHaveBeenCalled();
    const next = boardSave.mock.calls[0][0] as BoardColumnDef[];
    expect(next.find((c) => c.status === 'BACKLOG')?.color).toBe('#DC2626');
  });

  it('clears a status color to null', async () => {
    const user = userEvent.setup();
    renderPage();
    const section = screen.getByRole('region', { name: /Statuses/i });
    await user.click(within(section).getByRole('button', { name: /Change color for Backlog/i }));
    const picker = within(section)
      .getByRole('button', { name: /Set status color to Sage/i })
      .parentElement!;
    await user.click(within(picker).getByRole('button', { name: /^Clear$/ }));
    const next = boardSave.mock.calls[0][0] as BoardColumnDef[];
    expect(next.find((c) => c.status === 'BACKLOG')?.color).toBeNull();
  });

  it('renames a status column and persists the new label', async () => {
    const user = userEvent.setup();
    renderPage();
    const section = screen.getByRole('region', { name: /Statuses/i });
    await user.click(within(section).getByRole('button', { name: /^Backlog$/ }));
    const input = screen.getByDisplayValue('Backlog');
    await user.clear(input);
    await user.type(input, 'Intake{Enter}');
    const next = boardSave.mock.calls[0][0] as BoardColumnDef[];
    expect(next.find((c) => c.status === 'BACKLOG')?.label).toBe('Intake');
  });

  it('Escape abandons a status rename without saving', async () => {
    const user = userEvent.setup();
    renderPage();
    const section = screen.getByRole('region', { name: /Statuses/i });
    await user.click(within(section).getByRole('button', { name: /^Backlog$/ }));
    const input = screen.getByDisplayValue('Backlog');
    await user.type(input, 'X{Escape}');
    expect(boardSave).not.toHaveBeenCalled();
    expect(within(section).getByRole('button', { name: /^Backlog$/ })).toBeInTheDocument();
  });

  it('clearing an existing age threshold persists null', async () => {
    useBoardConfig.mockReturnValue({
      columns: [makeColumn({ status: 'BACKLOG', label: 'Backlog', ageThresholdDays: 5 })],
      isLoading: false,
      save: boardSave,
    });
    const user = userEvent.setup();
    renderPage();
    const input = screen.getByRole('spinbutton', { name: /Age limit in days for Backlog/i });
    await user.clear(input);
    await user.tab();
    const next = boardSave.mock.calls[0][0] as BoardColumnDef[];
    expect(next.find((c) => c.status === 'BACKLOG')?.ageThresholdDays).toBeNull();
  });

  it('reverts an invalid (zero) age entry instead of persisting garbage', async () => {
    const user = userEvent.setup();
    renderPage();
    const input = screen.getByRole('spinbutton', { name: /Age limit in days for Backlog/i });
    await user.type(input, '0');
    await user.tab();
    expect(boardSave).not.toHaveBeenCalled();
    expect(input).toHaveValue(null); // reverted to the empty (inherit) state
  });

  it('commits a valid age threshold on Enter', async () => {
    const user = userEvent.setup();
    renderPage();
    const input = screen.getByRole('spinbutton', { name: /Age limit in days for Backlog/i });
    await user.type(input, '12{Enter}');
    const next = boardSave.mock.calls[0][0] as BoardColumnDef[];
    expect(next.find((c) => c.status === 'BACKLOG')?.ageThresholdDays).toBe(12);
  });

  it('Escape reverts the age draft without committing', async () => {
    useBoardConfig.mockReturnValue({
      columns: [makeColumn({ status: 'BACKLOG', label: 'Backlog', ageThresholdDays: 5 })],
      isLoading: false,
      save: boardSave,
    });
    const user = userEvent.setup();
    renderPage();
    const input = screen.getByRole('spinbutton', { name: /Age limit in days for Backlog/i });
    await user.clear(input);
    await user.type(input, '99{Escape}');
    expect(boardSave).not.toHaveBeenCalled();
    expect(input).toHaveValue(5); // reverted to the saved threshold
  });

  it('shows the board loading state', () => {
    useBoardConfig.mockReturnValue({ columns: [], isLoading: true, save: boardSave });
    renderPage();
    const section = screen.getByRole('region', { name: /Statuses/i });
    // Rule 248: a skeleton ghost with a named status node, never bare text (#2431).
    expect(within(section).getByRole('status', { name: /Loading statuses/i })).toBeInTheDocument();
  });

  it('read-only viewers see the resolved default age, not an input', () => {
    useCurrentUserRole.mockReturnValue({ role: ROLE_MEMBER, isLoading: false });
    useBoardConfig.mockReturnValue({
      columns: [makeColumn({ status: 'BACKLOG', label: 'Backlog', ageThresholdDays: null })],
      isLoading: false,
      save: boardSave,
    });
    renderPage();
    const section = screen.getByRole('region', { name: /Statuses/i });
    // COLUMN_SLA_DEFAULTS.BACKLOG === 14 from the mock.
    expect(within(section).getByText('14d')).toBeInTheDocument();
    expect(
      within(section).queryByRole('spinbutton', { name: /Age limit/i }),
    ).not.toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// Fields — remove, edit modal, and the custom-field modal internals
// ---------------------------------------------------------------------------

describe('ProjectWorkflowPage — Fields extras', () => {
  it('deletes a custom field', async () => {
    const user = userEvent.setup();
    renderPage();
    const section = screen.getByRole('region', { name: /Fields/i });
    await user.click(within(section).getByRole('button', { name: /Delete Vendor/i }));
    expect(fieldRemove).toHaveBeenCalledWith('f1');
  });

  it('shows a loading row while custom fields load', () => {
    useProjectCustomFields.mockReturnValue({
      fields: [],
      isLoading: true,
      error: null,
      create: { mutate: fieldCreate, isPending: false, error: null },
      update: { mutate: fieldUpdate, isPending: false, error: null },
      remove: { mutate: fieldRemove, isPending: false },
    });
    renderPage();
    expect(screen.getByText(/Loading custom fields/i)).toBeInTheDocument();
  });

  it('canceling the create modal closes it without submitting', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole('button', { name: /\+ New field/i }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: /Cancel/i }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(fieldCreate).not.toHaveBeenCalled();
  });

  it('toggling Required and choosing NUMBER submits the expected payload', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole('button', { name: /\+ New field/i }));
    const dialog = screen.getByRole('dialog');
    await user.type(within(dialog).getByDisplayValue(''), 'Cost');
    await user.selectOptions(within(dialog).getByRole('combobox'), 'NUMBER');
    await user.click(within(dialog).getByRole('checkbox'));
    await user.click(within(dialog).getByRole('button', { name: /Add field/i }));
    expect(fieldCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Cost',
        fieldType: 'NUMBER',
        required: true,
        options: [],
      }),
      expect.any(Object),
    );
  });

  it('edits an existing custom field and submits name/required/options', async () => {
    const user = userEvent.setup();
    renderPage();
    const section = screen.getByRole('region', { name: /Fields/i });
    await user.click(within(section).getByRole('button', { name: /Edit Vendor/i }));
    const dialog = screen.getByRole('dialog');
    const nameInput = within(dialog).getByDisplayValue('Vendor');
    await user.clear(nameInput);
    await user.type(nameInput, 'Supplier');
    await user.click(within(dialog).getByRole('button', { name: /^Save$/i }));
    const [updateArg] = fieldUpdate.mock.calls[0];
    expect(updateArg.id).toBe('f1');
    expect(updateArg.payload).toMatchObject({ name: 'Supplier', required: false });
  });

  it('shows a submit error inside the create modal', async () => {
    useProjectCustomFields.mockReturnValue({
      fields: [],
      isLoading: false,
      error: null,
      create: {
        mutate: fieldCreate,
        isPending: false,
        error: { response: { data: { name: ['A field with this name exists'] } } },
      },
      update: { mutate: fieldUpdate, isPending: false, error: null },
      remove: { mutate: fieldRemove, isPending: false },
    });
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole('button', { name: /\+ New field/i }));
    expect(screen.getByText('A field with this name exists')).toBeInTheDocument();
  });

  it('a form submit while the name is empty is a no-op (guarded)', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole('button', { name: /\+ New field/i }));
    const dialog = screen.getByRole('dialog');
    // Submit the form via Enter in the empty name field — canSubmit is false,
    // so submit() must return without calling create.
    const nameInput = within(dialog).getByRole('textbox');
    nameInput.focus();
    await user.keyboard('{Enter}');
    expect(fieldCreate).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('shows "Saving…" and disables submit while a create is pending', async () => {
    useProjectCustomFields.mockReturnValue({
      fields: [],
      isLoading: false,
      error: null,
      create: { mutate: fieldCreate, isPending: true, error: null },
      update: { mutate: fieldUpdate, isPending: false, error: null },
      remove: { mutate: fieldRemove, isPending: false },
    });
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole('button', { name: /\+ New field/i }));
    const dialog = screen.getByRole('dialog');
    await user.type(within(dialog).getByDisplayValue(''), 'Anything');
    expect(within(dialog).getByRole('button', { name: /Saving…/i })).toBeDisabled();
  });
});

// ---------------------------------------------------------------------------
// OptionsEditor — add / update / remove option rows (SINGLE_SELECT flow)
// ---------------------------------------------------------------------------

describe('ProjectWorkflowPage — OptionsEditor', () => {
  it('adds, edits, and removes options for a select-type field', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole('button', { name: /\+ New field/i }));
    const dialog = screen.getByRole('dialog');
    await user.type(within(dialog).getByDisplayValue(''), 'Region');
    await user.selectOptions(within(dialog).getByRole('combobox'), 'MULTI_SELECT');

    // Empty-options hint is visible and submit is blocked.
    expect(within(dialog).getByText(/No options yet/i)).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: /Add field/i })).toBeDisabled();

    // Add one option row, then fill its label.
    await user.click(within(dialog).getByRole('button', { name: /\+ Add option/i }));
    const labelInput = within(dialog).getByRole('textbox', { name: /Option 1 label/i });
    await user.type(labelInput, 'North');
    expect(within(dialog).getByRole('button', { name: /Add field/i })).toBeEnabled();

    // Add a second, edit its value, then remove the first.
    await user.click(within(dialog).getByRole('button', { name: /\+ Add option/i }));
    const value2 = within(dialog).getByRole('textbox', { name: /Option 2 value/i });
    await user.clear(value2);
    await user.type(value2, 'south');
    await user.click(within(dialog).getByRole('button', { name: /Remove option option-1/i }));
    expect(within(dialog).queryByRole('textbox', { name: /Option 2 value/i })).not.toBeInTheDocument();

    await user.click(within(dialog).getByRole('button', { name: /Add field/i }));
    const [payload] = fieldCreate.mock.calls[0];
    expect(payload.fieldType).toBe('MULTI_SELECT');
    expect(payload.options).toHaveLength(1);
    expect(payload.options?.[0]?.value).toBe('south');
  });

  it('switching a select type back to a scalar type discards options', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole('button', { name: /\+ New field/i }));
    const dialog = screen.getByRole('dialog');
    await user.type(within(dialog).getByDisplayValue(''), 'Flag');
    await user.selectOptions(within(dialog).getByRole('combobox'), 'SINGLE_SELECT');
    await user.click(within(dialog).getByRole('button', { name: /\+ Add option/i }));
    expect(within(dialog).getByRole('textbox', { name: /Option 1 value/i })).toBeInTheDocument();

    // Switch to BOOLEAN — the options editor disappears and options are cleared.
    await user.selectOptions(within(dialog).getByRole('combobox'), 'BOOLEAN');
    expect(within(dialog).queryByRole('textbox', { name: /Option 1 value/i })).not.toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: /Add field/i }));
    const [payload] = fieldCreate.mock.calls[0];
    expect(payload.fieldType).toBe('BOOLEAN');
    expect(payload.options).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Contextual help (web-rule 263 FieldHelp) on jargon/policy fields (#2266)
// ---------------------------------------------------------------------------

describe('ProjectWorkflowPage — contextual help', () => {
  it('renders help triggers on the cadence, statuses, and field-type/required affordances', () => {
    renderPage();
    expect(
      screen.getByRole('button', { name: /About the Board cadence options/i }),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /About the Statuses options/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /About the Field type options/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /About the Required options/i })).toBeInTheDocument();
  });

  it('opens the field-type help and shows the enumerated types plus a docs link', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole('button', { name: /About the Field type options/i }));
    const dialog = screen.getByRole('dialog', { name: /Field type/i });
    expect(within(dialog).getByText('Single-select')).toBeInTheDocument();
    expect(within(dialog).getByText('Boolean')).toBeInTheDocument();
    expect(within(dialog).getByRole('link', { name: /Learn more/i })).toBeInTheDocument();
  });

  it('exposes contextual help to a read-only MEMBER viewer', () => {
    useCurrentUserRole.mockReturnValue({ role: ROLE_MEMBER, isLoading: false });
    renderPage();
    // The help triggers live in the section headers / table header, not behind an
    // edit-only control, so read-only viewers still reach them (#2266).
    expect(
      screen.getByRole('button', { name: /About the Board cadence options/i }),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /About the Field type options/i })).toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// Mounted outside a project route (#2459)
//
// `useProjectId()` returns undefined for a component rendered outside the
// `/projects/:projectId/` tree. Every project-scoped hook is then called with
// null and stays idle, so the page must degrade to its loading shells rather
// than rendering controls bound to a project that isn't there.
// ---------------------------------------------------------------------------

describe('ProjectWorkflowPage — no project in the route', () => {
  beforeEach(() => {
    // Idle hooks: null project id → no data.
    useProject.mockImplementation((projectId: string | null) =>
      projectId === null
        ? { data: undefined, isLoading: false }
        : { data: { board_cadence: 'sprint', methodology: 'AGILE' }, isLoading: false },
    );
    useBoardConfig.mockImplementation((projectId: string | null) =>
      projectId === null
        ? { columns: [], isLoading: true, save: boardSave }
        : { columns: [makeColumn()], isLoading: false, save: boardSave },
    );
  });

  it('renders the cadence and status shells instead of their controls', () => {
    renderPageOutsideProjectRoute();
    const cadence = screen.getByRole('region', { name: /Board cadence/i });
    expect(within(cadence).queryByRole('radio')).not.toBeInTheDocument();
    const statuses = screen.getByRole('region', { name: /Statuses/i });
    expect(within(statuses).getByRole('status', { name: /Loading statuses/i })).toBeInTheDocument();
  });

  it('still renders the section headings so the page is not blank', () => {
    renderPageOutsideProjectRoute();
    expect(screen.getByRole('region', { name: /Phases/i })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: /Fields/i })).toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// Cadence — value the picker does not know about, and error-shape fallbacks
// ---------------------------------------------------------------------------

describe('ProjectWorkflowPage — unrecognized board cadence', () => {
  beforeEach(() => {
    useProject.mockReturnValue({
      data: { board_cadence: 'experimental', methodology: 'AGILE' },
      isLoading: false,
    });
  });

  it('shows the raw stored value to a read-only viewer when no option matches', () => {
    useCurrentUserRole.mockReturnValue({ role: ROLE_MEMBER, isLoading: false });
    renderPage();
    const region = screen.getByRole('region', { name: /Board cadence/i });
    expect(
      within(region).getByLabelText(
        'Board cadence: experimental, managed by the project scheduler. View only.',
      ),
    ).toBeInTheDocument();
  });

  it('leaves both radios unchecked and starts arrow navigation at the first option', async () => {
    useCurrentUserRole.mockReturnValue({ role: ROLE_SCHEDULER, isLoading: false });
    const user = userEvent.setup();
    renderPage();
    const region = screen.getByRole('region', { name: /Board cadence/i });
    const sprint = within(region).getByRole('radio', { name: /Sprint-based/i });
    const continuous = within(region).getByRole('radio', { name: /Continuous flow/i });
    expect(sprint).toHaveAttribute('aria-checked', 'false');
    expect(continuous).toHaveAttribute('aria-checked', 'false');
    // focusIdx falls back to 0 when the stored value matches no option, so the
    // first ArrowRight lands on the second card.
    sprint.focus();
    await user.keyboard('{ArrowRight}');
    expect(continuous).toHaveFocus();
    expect(cadenceMutate).not.toHaveBeenCalled();
  });
});

describe('ProjectWorkflowPage — cadence error shapes', () => {
  function failWith(error: unknown) {
    useUpdateProject.mockReturnValue({
      mutate: cadenceMutate,
      isPending: false,
      isError: true,
      error,
    });
  }

  it('shows a plain Error message when the failure carries no response body', () => {
    failWith(new Error('Network unreachable'));
    renderPage();
    const region = screen.getByRole('region', { name: /Board cadence/i });
    expect(within(region).getByText('Network unreachable')).toBeInTheDocument();
  });

  it('falls back to the generic message when the response body is not an object', () => {
    failWith({ response: { data: 503 } });
    renderPage();
    const region = screen.getByRole('region', { name: /Board cadence/i });
    expect(within(region).getByText('Could not update board cadence.')).toBeInTheDocument();
  });

  it('falls back to the generic message when no field error is a string', () => {
    failWith({ response: { data: { board_cadence: [], methodology: { nested: true } } } });
    renderPage();
    const region = screen.getByRole('region', { name: /Board cadence/i });
    expect(within(region).getByText('Could not update board cadence.')).toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// Statuses — no-op age commits and the read-only read-out
// ---------------------------------------------------------------------------

describe('ProjectWorkflowPage — age threshold no-ops', () => {
  beforeEach(() => {
    useCurrentUserRole.mockReturnValue({ role: ROLE_SCHEDULER, isLoading: false });
    boardSave.mockResolvedValue(undefined);
  });

  it('blurring an already-blank age field does not persist anything', async () => {
    useBoardConfig.mockReturnValue({
      columns: [makeColumn({ status: 'BACKLOG', label: 'Backlog', ageThresholdDays: null })],
      isLoading: false,
      save: boardSave,
    });
    const user = userEvent.setup();
    renderPage();
    const input = screen.getByRole('spinbutton', { name: /Age limit in days for Backlog/i });
    await user.click(input);
    await user.tab();
    expect(boardSave).not.toHaveBeenCalled();
  });

  it('re-entering the value already saved does not persist a redundant write', async () => {
    useBoardConfig.mockReturnValue({
      columns: [makeColumn({ status: 'BACKLOG', label: 'Backlog', ageThresholdDays: 5 })],
      isLoading: false,
      save: boardSave,
    });
    const user = userEvent.setup();
    renderPage();
    const input = screen.getByRole('spinbutton', { name: /Age limit in days for Backlog/i });
    await user.clear(input);
    await user.type(input, '5');
    await user.tab();
    expect(boardSave).not.toHaveBeenCalled();
    expect(input).toHaveValue(5);
  });

  it('read-only viewers see the column override, not the inherited default', () => {
    useCurrentUserRole.mockReturnValue({ role: ROLE_MEMBER, isLoading: false });
    useBoardConfig.mockReturnValue({
      columns: [makeColumn({ status: 'BACKLOG', label: 'Backlog', ageThresholdDays: 3 })],
      isLoading: false,
      save: boardSave,
    });
    renderPage();
    const section = screen.getByRole('region', { name: /Statuses/i });
    // The override (3d) wins over COLUMN_SLA_DEFAULTS.BACKLOG (14d).
    expect(within(section).getByText('3d')).toBeInTheDocument();
    expect(within(section).queryByText('14d')).not.toBeInTheDocument();
  });

  it('read-only viewers see "Hidden" for a hidden column', () => {
    useCurrentUserRole.mockReturnValue({ role: ROLE_MEMBER, isLoading: false });
    useBoardConfig.mockReturnValue({
      columns: [makeColumn({ status: 'BACKLOG', label: 'Backlog', visible: false })],
      isLoading: false,
      save: boardSave,
    });
    renderPage();
    const section = screen.getByRole('region', { name: /Statuses/i });
    expect(within(section).getByText('Hidden')).toBeInTheDocument();
    expect(within(section).queryByText('Visible')).not.toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// Phases — singular task count
// ---------------------------------------------------------------------------

it('pluralizes the phase task count, using the singular for exactly one task', () => {
  useProjectPhases.mockReturnValue({
    phases: [
      makePhase({ id: 'p1', name: 'Solo', taskCount: 1 }),
      makePhase({ id: 'p2', name: 'Many', taskCount: 4 }),
    ],
    isLoading: false,
    error: null,
    create: { mutate: phaseCreate, isPending: false, error: null },
    update: { mutate: phaseUpdate, isPending: false },
    remove: { mutate: phaseRemove, isPending: false, error: null, variables: undefined },
    reorder: { mutate: phaseReorder },
  });
  renderPage();
  const region = screen.getByRole('region', { name: /Phases/i });
  expect(within(region).getByText('1 task')).toBeInTheDocument();
  expect(within(region).getByText('4 tasks')).toBeInTheDocument();
});

// ---------------------------------------------------------------------------
// Fields — required chip, unknown type label, show-on-card, modal close paths
// ---------------------------------------------------------------------------

describe('ProjectWorkflowPage — custom field rows', () => {
  function withField(field: Partial<ProjectCustomField>) {
    useProjectCustomFields.mockReturnValue({
      fields: [
        {
          id: 'f1',
          name: 'Vendor',
          fieldType: 'TEXT',
          required: false,
          options: [],
          order: 1,
          serverVersion: 1,
          showOnCard: false,
          ...field,
        },
      ],
      isLoading: false,
      error: null,
      create: { mutate: fieldCreate, isPending: false, error: null },
      update: { mutate: fieldUpdate, isPending: false, error: null },
      remove: { mutate: fieldRemove, isPending: false },
    });
  }

  it('marks a required custom field with the Required chip', () => {
    withField({ required: true });
    renderPage();
    const section = screen.getByRole('region', { name: /Fields/i });
    // Two rows carry the chip: the built-in catalog and this custom field.
    expect(within(section).getAllByText('Required').length).toBeGreaterThan(1);
  });

  it('falls back to the raw type code when the field type is not in the catalog', () => {
    withField({ fieldType: 'GEO_POINT' as ProjectCustomField['fieldType'] });
    renderPage();
    const section = screen.getByRole('region', { name: /Fields/i });
    expect(within(section).getByText('GEO_POINT')).toBeInTheDocument();
  });

  it('toggling show-on-card persists the new value', async () => {
    withField({ showOnCard: false });
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole('switch', { name: /Show Vendor on board cards/i }));
    expect(fieldUpdate).toHaveBeenCalledWith({ id: 'f1', payload: { showOnCard: true } });
  });

  /** The Vendor custom-field row (the table header also says "On card"). */
  function vendorRow(): HTMLElement {
    const section = screen.getByRole('region', { name: /Fields/i });
    const row = within(section).getByText('Vendor').closest('li');
    if (!row) throw new Error('Vendor row not rendered');
    return row;
  }

  it('read-only viewers read "On card" in the row instead of getting a switch', () => {
    useCurrentUserRole.mockReturnValue({ role: ROLE_MEMBER, isLoading: false });
    withField({ showOnCard: true });
    renderPage();
    expect(within(vendorRow()).getByText('On card')).toBeInTheDocument();
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
  });

  it('read-only viewers see a dash, and no row actions, when the field is off the card', () => {
    useCurrentUserRole.mockReturnValue({ role: ROLE_MEMBER, isLoading: false });
    withField({ showOnCard: false });
    renderPage();
    const row = vendorRow();
    expect(within(row).queryByText('On card')).not.toBeInTheDocument();
    expect(within(row).queryByRole('button', { name: /Edit Vendor/i })).not.toBeInTheDocument();
    expect(within(row).queryByRole('button', { name: /Delete Vendor/i })).not.toBeInTheDocument();
  });
});

describe('ProjectWorkflowPage — custom field modal lifecycle', () => {
  it('closes the create modal once the server accepts the new field', async () => {
    fieldCreate.mockImplementationOnce((_payload, opts) => {
      (opts as { onSuccess?: () => void } | undefined)?.onSuccess?.();
    });
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole('button', { name: /\+ New field/i }));
    const dialog = screen.getByRole('dialog');
    await user.type(within(dialog).getByRole('textbox'), 'Compliance gate');
    await user.click(within(dialog).getByRole('button', { name: /Add field/i }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('closes the edit modal once the update succeeds', async () => {
    fieldUpdate.mockImplementationOnce((_args, opts) => {
      (opts as { onSuccess?: () => void } | undefined)?.onSuccess?.();
    });
    const user = userEvent.setup();
    renderPage();
    const section = screen.getByRole('region', { name: /Fields/i });
    await user.click(within(section).getByRole('button', { name: /Edit Vendor/i }));
    const dialog = screen.getByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: /^Save$/i }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('canceling the edit modal closes it without an update', async () => {
    const user = userEvent.setup();
    renderPage();
    const section = screen.getByRole('region', { name: /Fields/i });
    await user.click(within(section).getByRole('button', { name: /Edit Vendor/i }));
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: /Cancel/i }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(fieldUpdate).not.toHaveBeenCalled();
  });

  it('submitting the form while the payload is incomplete is a guarded no-op', async () => {
    const user = userEvent.setup();
    const { container } = renderPage();
    await user.click(screen.getByRole('button', { name: /\+ New field/i }));
    const dialog = screen.getByRole('dialog');
    await user.type(within(dialog).getByRole('textbox'), 'Region');
    // A select-type field with zero options can never be valid.
    await user.selectOptions(within(dialog).getByRole('combobox'), 'SINGLE_SELECT');
    const form = container.ownerDocument.querySelector('form');
    expect(form).not.toBeNull();
    fireEvent.submit(form!);
    expect(fieldCreate).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('shows no error paragraph when the failure body has no readable message', async () => {
    useProjectCustomFields.mockReturnValue({
      fields: [],
      isLoading: false,
      error: null,
      create: { mutate: fieldCreate, isPending: false, error: { response: { data: { name: [] } } } },
      update: { mutate: fieldUpdate, isPending: false, error: null },
      remove: { mutate: fieldRemove, isPending: false },
    });
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole('button', { name: /\+ New field/i }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('button', { name: /Add field/i })).toBeInTheDocument();
    expect(within(dialog).queryByText(/exists|invalid|error/i)).not.toBeInTheDocument();
  });
});
