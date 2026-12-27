import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { type ComponentProps } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { SplitProgramDialog } from './SplitProgramDialog';
import { auditDialogsAfterEach } from '@/test/a11y';

auditDialogsAfterEach();

// Mutable, hoisted projects result so individual tests can flip to the empty
// case (vi.mock is hoisted above the file, so it cannot close over a plain let).
const { projectsState, draftsState } = vi.hoisted(() => ({
  projectsState: {
    current: {
      data: [] as { id: string; name: string }[] | undefined,
      isLoading: false,
      refetch: vi.fn(),
    },
  },
  draftsState: {
    current: {
      data: { projects: [] as { id: string; name: string }[], hidden_count: 0 },
      isLoading: false,
      refetch: vi.fn(),
    },
  },
}));

vi.mock('@/hooks/useProgramProjects', () => ({
  useProgramProjects: () => projectsState.current,
  useProgramSplitDrafts: () => draftsState.current,
}));

function setup(overrides: Partial<ComponentProps<typeof SplitProgramDialog>> = {}) {
  const onConfirm = vi.fn();
  const onCancel = vi.fn();
  render(
    <SplitProgramDialog
      programId="p-1"
      programName="Phase 2"
      onCancel={onCancel}
      onConfirm={onConfirm}
      {...overrides}
    />,
  );
  return { onConfirm, onCancel };
}

beforeEach(() => {
  draftsState.current = {
    data: { projects: [], hidden_count: 0 },
    isLoading: false,
    refetch: vi.fn(),
  };
  projectsState.current = {
    data: [
      { id: 'proj-a', name: 'Apollo' },
      { id: 'proj-b', name: 'Beacon' },
    ],
    isLoading: false,
    refetch: vi.fn(),
  };
});

describe('SplitProgramDialog', () => {
  it('gates the review until every sub-program is named', async () => {
    const user = userEvent.setup();
    setup();
    const confirm = screen.getByRole('button', { name: 'Review split' });
    expect(confirm).toBeDisabled();

    await user.type(screen.getByLabelText('Sub-program 1 name'), 'Alpha');
    await waitFor(() => expect(confirm).toBeEnabled());
  });

  it('groups projects by their target sub-program in the payload', async () => {
    const user = userEvent.setup();
    const { onConfirm } = setup();

    await user.type(screen.getByLabelText('Sub-program 1 name'), 'Alpha');
    await user.click(screen.getByRole('button', { name: '+ Add sub-program' }));
    await user.type(screen.getByLabelText('Sub-program 2 name'), 'Beta');

    await user.selectOptions(screen.getByLabelText('Assign project Apollo to'), 'sub-0');
    await user.selectOptions(screen.getByLabelText('Assign project Beacon to'), 'sub-1');

    await user.click(screen.getByRole('button', { name: 'Review split' }));
    await user.click(screen.getByRole('button', { name: 'Split program' }));
    expect(onConfirm).toHaveBeenCalledWith([
      { name: 'Alpha', project_ids: ['proj-a'] },
      { name: 'Beta', project_ids: ['proj-b'] },
    ]);
  });

  it('leaves unassigned projects out of the payload (they stay on the original)', async () => {
    const user = userEvent.setup();
    const { onConfirm } = setup();

    await user.type(screen.getByLabelText('Sub-program 1 name'), 'Alpha');
    await user.selectOptions(screen.getByLabelText('Assign project Apollo to'), 'sub-0');
    // Beacon is left on "Stays on Phase 2".

    await user.click(screen.getByRole('button', { name: 'Review split' }));
    await user.click(screen.getByRole('button', { name: 'Split program' }));
    expect(onConfirm).toHaveBeenCalledWith([{ name: 'Alpha', project_ids: ['proj-a'] }]);
  });

  it('returns a removed sub-program’s projects to the original', async () => {
    const user = userEvent.setup();
    const { onConfirm } = setup();

    await user.type(screen.getByLabelText('Sub-program 1 name'), 'Alpha');
    await user.click(screen.getByRole('button', { name: '+ Add sub-program' }));
    await user.type(screen.getByLabelText('Sub-program 2 name'), 'Beta');
    await user.selectOptions(screen.getByLabelText('Assign project Apollo to'), 'sub-1');

    await user.click(screen.getByRole('button', { name: 'Remove sub-program 2' }));
    await user.click(screen.getByRole('button', { name: 'Review split' }));
    await user.click(screen.getByRole('button', { name: 'Split program' }));

    // Apollo fell back to the original; Alpha keeps no projects.
    expect(onConfirm).toHaveBeenCalledWith([{ name: 'Alpha', project_ids: [] }]);
  });

  it('allows splitting a program with no projects into empty shells', async () => {
    projectsState.current = { data: [], isLoading: false, refetch: vi.fn() };
    const user = userEvent.setup();
    const { onConfirm } = setup();

    expect(screen.getByRole('note')).toHaveTextContent(/no projects/i);

    await user.type(screen.getByLabelText('Sub-program 1 name'), 'Alpha');
    await user.click(screen.getByRole('button', { name: 'Review split' }));
    await user.click(screen.getByRole('button', { name: 'Split program' }));
    expect(onConfirm).toHaveBeenCalledWith([{ name: 'Alpha', project_ids: [] }]);
  });

  it('shows the full mapping and the staying count before anything is sent', async () => {
    const user = userEvent.setup();
    const { onConfirm } = setup();

    await user.type(screen.getByLabelText('Sub-program 1 name'), '  Alpha ');
    await user.click(screen.getByRole('button', { name: '+ Add sub-program' }));
    await user.type(screen.getByLabelText('Sub-program 2 name'), 'Beta');
    await user.selectOptions(screen.getByLabelText('Assign project Apollo to'), 'sub-0');
    expect(screen.queryByRole('button', { name: 'Split program' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Review split' }));

    expect(screen.getByRole('heading', { name: 'Review the split' })).toHaveFocus();
    const [alpha, beta] = within(
      screen.getByRole('list', { name: 'New sub-programs' }),
    ).getAllByText(/^(Alpha|Beta)$/);
    expect(alpha.closest('li')).toHaveTextContent('Alpha1 projectApollo');
    expect(beta.closest('li')).toHaveTextContent('Beta0 projectsNo projects.');
    expect(screen.getByRole('list', { name: 'Not assigned' })).toHaveTextContent(
      'Stays on Phase 2 (closed)1 projectBeacon',
    );
    expect(screen.getByText(/cannot be undone/)).toBeInTheDocument();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('Back returns to the form with every choice kept', async () => {
    const user = userEvent.setup();
    const { onConfirm } = setup();
    await user.type(screen.getByLabelText('Sub-program 1 name'), 'Alpha');
    await user.selectOptions(screen.getByLabelText('Assign project Apollo to'), 'sub-0');
    await user.click(screen.getByRole('button', { name: 'Review split' }));
    await user.click(screen.getByRole('button', { name: 'Back' }));

    expect(screen.getByLabelText('Sub-program 1 name')).toHaveValue('Alpha');
    expect(screen.getByLabelText('Assign project Apollo to')).toHaveValue('sub-0');
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('ignores the second press of a double-click on "Review split"', async () => {
    // The confirm button can appear under the pointer, so that press reaches it.
    const user = userEvent.setup();
    const { onConfirm } = setup();
    await user.type(screen.getByLabelText('Sub-program 1 name'), 'Alpha');
    await user.click(screen.getByRole('button', { name: 'Review split' }));

    fireEvent.click(screen.getByRole('button', { name: 'Split program' }), { detail: 2 });
    expect(onConfirm).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Split program' }), { detail: 1 });
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('lists drafts, assigns them, and never claims every project moves', async () => {
    const user = userEvent.setup();
    draftsState.current.data = { projects: [{ id: 'proj-d', name: 'Delta' }], hidden_count: 1 };
    const { onConfirm } = setup();
    await user.type(screen.getByLabelText('Sub-program 1 name'), 'Alpha');
    for (const name of ['Apollo', 'Beacon', 'Delta (draft)']) {
      await user.selectOptions(screen.getByLabelText(`Assign project ${name} to`), 'sub-0');
    }
    await user.click(screen.getByRole('button', { name: 'Review split' }));
    expect(screen.queryByText('Every project moves to a sub-program.')).not.toBeInTheDocument();
    expect(
      screen.getByText('1 draft project you are not a member of stays on Phase 2.'),
    ).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Split program' }));
    expect(onConfirm).toHaveBeenCalledWith([
      { name: 'Alpha', project_ids: ['proj-a', 'proj-b', 'proj-d'] },
    ]);
  });

  it('blocks the review when the projects could not be read', async () => {
    // "No projects" would be a false statement about an irreversible action.
    const refetch = vi.fn();
    projectsState.current = { data: undefined, isLoading: false, refetch };
    const user = userEvent.setup();
    setup();
    await user.type(screen.getByLabelText('Sub-program 1 name'), 'Alpha');

    expect(screen.queryByRole('note')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Review split' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Retry loading projects' }));
    expect(refetch).toHaveBeenCalled();
  });

  it('surfaces the server error verbatim', () => {
    setup({ error: 'Project X is not a project of this program.' });
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Project X is not a project of this program.',
    );
  });

  it('Cancel invokes onCancel without confirming', async () => {
    const user = userEvent.setup();
    const { onCancel, onConfirm } = setup();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onCancel).toHaveBeenCalled();
    expect(onConfirm).not.toHaveBeenCalled();
  });
});
