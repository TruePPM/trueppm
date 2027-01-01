import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProvidersAndRouter } from '@/test/utils';
import { makeVerdict } from '@/test/allocationFixtures';
import type { BulkUnitsProject } from '@/api/types';
import type { ResourceAssignment } from '@/hooks/useResourceAssignments';
import { ResourceAssignmentsSection } from './ResourceAssignmentsSection';

const { post, get } = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn() }));
vi.mock('@/api/client', () => ({ apiClient: { post, get } }));
vi.mock('@/hooks/useCurrentUser', () => ({
  useCurrentUser: () => ({ user: { workspace_role: 300 } }),
}));
const rows = vi.hoisted(() => ({ current: [] as ResourceAssignment[] }));
vi.mock('@/hooks/useResourceAssignments', () => ({
  useResourceAssignments: () => ({ data: rows.current, isLoading: false, isError: false }),
}));

function row(id: string, project: string, over: Partial<ResourceAssignment> = {}) {
  return {
    id,
    taskId: `t-${id}`,
    taskName: `Task ${id}`,
    projectId: project.toLowerCase(),
    projectName: project,
    status: 'NOT_STARTED' as const,
    percentComplete: 0,
    units: 0.5,
    canEditUnits: true,
    ...over,
  };
}

function answer(project: string, over: Partial<BulkUnitsProject> = {}): BulkUnitsProject {
  return {
    project: project.toLowerCase(),
    project_name: project,
    changing: 1,
    fits: true,
    not_judged_reasons: [],
    verdict: null,
    ...over,
  };
}

/** What the server found for one project that ends up at `load` percent. */
function at(project: string, load: number) {
  const verdict = { ...makeVerdict(load), resolutions: null };
  return answer(project, { fits: verdict.fits, verdict: verdict.fits ? null : verdict });
}

const isDry = (call: unknown[]) => Boolean(call[2]);
const saves = () => post.mock.calls.filter((c) => !isDry(c)).map((c) => c[1] as object);

function serve(projects: BulkUnitsProject[]) {
  post.mockImplementation((...call: unknown[]) =>
    Promise.resolve({
      data: { dry_run: isDry(call), saved: !isDry(call), changed: projects.length, projects },
    }),
  );
}

async function open(pct: string, select: string[] = []) {
  const user = userEvent.setup();
  renderWithProvidersAndRouter(<ResourceAssignmentsSection resourceId="r1" personName="Dana" />);
  await user.click(screen.getByRole('button', { name: 'Edit allocations' }));
  for (const name of select) await user.click(screen.getByRole('checkbox', { name }));
  if (pct) await user.type(screen.getByLabelText('New allocation (%)'), pct);
  return user;
}

const SAVE = { name: 'Save' };
const BOTH = ['Select Task a, Atlas', 'Select Task b, Borealis'];

beforeEach(() => {
  post.mockReset();
  rows.current = [row('a', 'Atlas'), row('b', 'Borealis')];
});

describe('BulkUnitsForm (#3463)', () => {
  it('offers a checkbox only on the rows the server says may be changed', async () => {
    rows.current = [row('a', 'Atlas'), row('b', 'Borealis', { canEditUnits: false })];
    await open('');
    expect(screen.getAllByRole('checkbox')).toHaveLength(1);
    expect(screen.getByText(/Rows without a checkbox/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Select all 1' })).toBeInTheDocument();
  });

  it('offers no editing to a reader who may change none of them', () => {
    rows.current = [row('a', 'Atlas', { canEditUnits: false })];
    renderWithProvidersAndRouter(<ResourceAssignmentsSection resourceId="r1" personName="Dana" />);
    expect(screen.queryByRole('button', { name: 'Edit allocations' })).toBeNull();
  });

  it('checks the whole selection once, then saves it in one request', async () => {
    serve([at('Atlas', 80), at('Borealis', 80)]);
    const user = await open('40', BOTH);
    expect(screen.getByRole('button', SAVE)).toBeDisabled();
    await waitFor(() => expect(screen.getByRole('button', SAVE)).toBeEnabled());
    const body = { assignments: ['a', 'b'], units: '0.40' };
    expect(post.mock.calls.map((c) => c[1] as object)).toEqual([body]);

    await user.click(screen.getByRole('button', SAVE));
    expect(await screen.findByText('Saved. 2 assignments changed to 40%.')).toBeInTheDocument();
    expect(saves()).toEqual([{ ...body, accept_overages: [] }]);
    expect(screen.getByRole('button', { name: 'Edit allocations' })).toHaveFocus();
    expect(screen.queryByRole('checkbox')).toBeNull();
  });

  it.each([
    [99, false],
    [100, false],
    [130, true],
  ])('at a load of %i against a ceiling of 100, warns: %s', async (load, warns) => {
    serve([at('Atlas', load)]);
    await open('70', BOTH.slice(0, 1));
    if (warns) {
      expect(await screen.findByRole('alert')).toHaveTextContent(
        'This change takes Dana to 130% against a ceiling of 100%.',
      );
      expect(screen.getByText('Selected work on this project')).toBeInTheDocument();
      expect(screen.getByRole('button', SAVE)).toBeDisabled();
    } else {
      expect(await screen.findByText(/Nothing goes over the ceiling/)).toBeInTheDocument();
      expect(screen.queryByRole('alert')).toBeNull();
    }
  });

  it('asks for a reason on each project that breaks, and saves only after the last', async () => {
    serve([at('Atlas', 130), at('Borealis', 130)]);
    const user = await open('70', BOTH);
    await screen.findByText('Atlas (1 of 2 projects over the ceiling)');
    await user.type(screen.getByLabelText(/why is this OK/), 'Launch');
    await user.click(screen.getByRole('button', { name: 'Accept and review next' }));

    expect(screen.getByText('Borealis (2 of 2 projects over the ceiling)')).toHaveFocus();
    expect(screen.getByLabelText(/why is this OK/)).toHaveValue('');
    expect(saves()).toEqual([]);
    await user.type(screen.getByLabelText(/why is this OK/), 'Cover');
    await user.click(screen.getByRole('button', { name: 'Save over the ceiling' }));

    await waitFor(() => expect(saves()).toHaveLength(1));
    expect(saves()[0]).toMatchObject({
      accept_overages: [
        { project: 'atlas', reason: 'Launch' },
        { project: 'borealis', reason: 'Cover' },
      ],
    });
  });

  it('drops a given reason when the change it was given for changes', async () => {
    serve([at('Atlas', 130), at('Borealis', 130)]);
    const user = await open('70', BOTH);
    await screen.findByText(/^Atlas \(1 of 2/);
    await user.type(screen.getByLabelText(/why is this OK/), 'Launch');
    await user.click(screen.getByRole('button', { name: 'Accept and review next' }));
    await user.clear(screen.getByLabelText('New allocation (%)'));
    await user.type(screen.getByLabelText('New allocation (%)'), '90');
    expect(await screen.findByText(/^Atlas \(1 of 2/)).toBeInTheDocument();
  });

  it('shows a save refused after a clean check as the same warning', async () => {
    serve([at('Atlas', 80)]);
    const user = await open('70', BOTH.slice(0, 1));
    await waitFor(() => expect(screen.getByRole('button', SAVE)).toBeEnabled());
    post.mockRejectedValue({
      isAxiosError: true,
      response: {
        status: 409,
        data: { code: 'allocation_over_ceiling', projects: [at('Atlas', 130)] },
      },
    });
    await user.click(screen.getByRole('button', SAVE));
    expect(await screen.findByText(/takes Dana to 130%/)).toBeInTheDocument();
    expect(screen.queryByText(/No allocation was changed/)).toBeNull();
  });

  it('says a load that was not checked is not checked, and still lets it save', async () => {
    serve([answer('Atlas', { fits: null, not_judged_reasons: ['no_upcoming_dates'] })]);
    await open('70', BOTH.slice(0, 1));
    expect(
      await screen.findByText(/Atlas: Load not checked for Dana: this task has no scheduled days/),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', SAVE)).toBeEnabled();
  });

  it('holds the change when the check fails, and when the save does', async () => {
    post.mockRejectedValue({ isAxiosError: true, response: { status: 503, data: {} } });
    const user = await open('70', BOTH.slice(0, 1));
    expect(await screen.findByRole('alert')).toHaveTextContent(/Nothing was saved/);
    expect(screen.getByRole('button', SAVE)).toBeDisabled();

    serve([at('Atlas', 80)]);
    await user.click(screen.getByRole('button', { name: 'Check again' }));
    await waitFor(() => expect(screen.getByRole('button', SAVE)).toBeEnabled());
    post.mockRejectedValue(new Error('down'));
    await user.click(screen.getByRole('button', SAVE));
    expect(await screen.findByRole('alert')).toHaveTextContent('No allocation was changed.');
    expect(screen.getByLabelText('New allocation (%)')).toHaveValue(70);
  });

  it.each(['0', '201'])('refuses %s%% without asking the server', async (pct) => {
    await open(pct, BOTH);
    expect(screen.getByText('Enter a whole number from 1 to 200.')).toBeInTheDocument();
    expect(screen.getByRole('button', SAVE)).toBeDisabled();
    expect(post).not.toHaveBeenCalled();
  });

  it('has nothing to save when every selected row is already there', async () => {
    serve([answer('Atlas', { changing: 0 })]);
    await open('50', BOTH.slice(0, 1));
    expect(await screen.findByText(/already at 50%/)).toBeInTheDocument();
    expect(screen.getByRole('button', SAVE)).toBeDisabled();
  });

  it('forgets the selection on cancel', async () => {
    const user = await open('', BOTH);
    const form = screen.getByRole('form', { name: 'Edit allocations for Dana' });
    await user.click(within(form).getByRole('button', { name: 'Cancel' }));
    await user.click(screen.getByRole('button', { name: 'Edit allocations' }));
    for (const box of screen.getAllByRole('checkbox')) expect(box).not.toBeChecked();
  });
});
