// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastHost } from '@/components/Toast/ToastHost';
import { useToastStore } from '@/components/Toast/toastStore';
import { useScheduleStore } from '@/stores/scheduleStore';
import type { ApiSprint, Task } from '@/types';
import { newestUndoableEntry, useTrailStore } from './trail/trailStore';
import { UnscheduledGutter } from './UnscheduledGutter';
import { undoUnscheduledAct, useUnscheduledActs } from './unscheduled/unscheduledActs';
import type { Unscheduled } from './unscheduled/useUnscheduled';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/api/client', () => ({ apiClient: { get, post, patch: vi.fn() } }));

const PROJECT = 'proj-1';
const tasks = [
  { id: 'pred', wbs: '2.2', name: 'Elevator vendor install', status: 'NOT_STARTED' },
  { id: 'p1', wbs: '2.5', name: 'Elevator commissioning', status: 'NOT_STARTED' },
  { id: 'p2', wbs: '2.6', name: 'Fire alarm tie-in', status: 'NOT_STARTED' },
  { id: 'u1', wbs: '2.8', name: 'Signage order', status: 'NOT_STARTED' },
  { id: 'u2', wbs: '2.10', name: 'Parking striping', status: 'NOT_STARTED' },
  { id: 'g1', wbs: '4.1', name: 'Tenant survey', status: 'BACKLOG' },
] as Task[];
const sprint = {
  id: 's15',
  name: 'Sprint 15',
  state: 'ACTIVE',
  start_date: '2027-01-04',
  finish_date: '2027-01-17',
} as ApiSprint;

const provenance = {
  engine_version: '0.5.0',
  plan_version: 41,
  computed_at: '2027-01-04T09:38:00Z',
  stale: false,
  computable: true,
};
const placeable = ['p1', 'p2'].map((id) => ({
  id,
  predecessor_id: 'pred',
  dep_type: 'FS' as const,
  lag: 0,
  predecessor_count: 1,
  start: '2027-04-28',
  finish: '2027-05-07',
}));

function split(over: Partial<Unscheduled> = {}): Unscheduled {
  const data = {
    placeable,
    unlinked_ids: ['u1', 'u2'],
    successor_only_ids: ['u2'],
    targeted: {},
    cycle: null,
    _provenance: provenance,
    ...over,
  };
  return {
    counts: {
      placeable: data.placeable.length,
      unlinked: data.unlinked_ids.length,
      unlinked_with_resources: 1,
      backlog: 0,
      targeted: Object.values(data.targeted).flat().length,
    },
    ...data,
    ...(over.counts ? { counts: over.counts } : {}),
  };
}

let answer: Unscheduled | Error;
const bulkResponse = (over: Record<string, unknown> = {}) => ({
  data: {
    applied: [],
    rejected: [],
    skipped: [],
    dependencies: { applied: [], rejected: [], deleted: [] },
    ...over,
  },
});

function mount(over: Partial<Parameters<typeof UnscheduledGutter>[0]> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const onShowTasks = vi.fn();
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <UnscheduledGutter
          tasks={tasks}
          projectId={PROJECT}
          scaleData={null}
          canvasScrollRef={{ current: null }}
          sprints={[sprint]}
          canEdit
          canLink
          onShowTasks={onShowTasks}
          {...over}
        />
        <ToastHost />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { client, onShowTasks };
}

const strip = () => screen.findByRole('region', { name: 'Unscheduled tasks' });
const openPlaceable = async () =>
  userEvent.click(await screen.findByRole('button', { name: /^Review dates/ }));
const openUnlinked = async () =>
  userEvent.click(await screen.findByRole('button', { name: /^Link or date/ }));

beforeEach(() => {
  vi.clearAllMocks();
  answer = split();
  useTrailStore.getState().clear();
  useUnscheduledActs.setState({ acts: [] });
  useToastStore.setState({ action: null, pending: null });
  useScheduleStore.setState({ revealGutterSprint: null });
  get.mockImplementation((url: string) => {
    if (url.endsWith('/unscheduled/')) {
      return answer instanceof Error ? Promise.reject(answer) : Promise.resolve({ data: answer });
    }
    return Promise.resolve({ data: { id: PROJECT, server_date: '2027-01-05' } });
  });
});

describe('the strip', () => {
  it('names each half with its word and count (AC5.6)', async () => {
    mount();
    expect(await screen.findByRole('group', { name: 'Can be placed, 2 tasks' })).toBeVisible();
    expect(screen.getByRole('group', { name: 'Not linked, 2 tasks' })).toBeVisible();
    expect(screen.queryByText(/Backlog/)).toBeNull();
  });

  it('is not in the DOM when both counts are zero, and takes the Backlog line with it (AC5.2)', async () => {
    answer = split({
      placeable: [],
      unlinked_ids: [],
      counts: { placeable: 0, unlinked: 0, unlinked_with_resources: 0, backlog: 36, targeted: 0 },
    });
    mount();
    await waitFor(() => expect(screen.queryByRole('region')).toBeNull());
    expect(screen.queryByText(/Backlog/)).toBeNull();
  });

  it('gives one diagnosis the whole width', async () => {
    answer = split({ placeable: [] });
    mount();
    expect(await screen.findByRole('group', { name: 'Not linked, 2 tasks' })).toBeVisible();
    expect(screen.queryByRole('group', { name: /Can be placed/ })).toBeNull();
  });

  it('renders the server’s counts, not the length of its lists (AC5.1)', async () => {
    answer = split({
      counts: { placeable: 3, unlinked: 20, unlinked_with_resources: 14, backlog: 0, targeted: 0 },
    });
    mount();
    expect(await screen.findByRole('group', { name: 'Not linked, 20 tasks' })).toBeVisible();
  });

  it('says what it leaves out, and opens the read-only sprint group', async () => {
    answer = split({
      targeted: { s15: ['g1'] },
      counts: { placeable: 2, unlinked: 2, unlinked_with_resources: 0, backlog: 36, targeted: 1 },
    });
    mount();
    expect(
      await screen.findByText(/\+ 36 Backlog items and 1 targeted to Sprint 15 aren't counted/),
    ).toBeVisible();
    expect(screen.getByRole('link', { name: 'Open Backlog' })).toHaveAttribute(
      'href',
      `/projects/${PROJECT}/product-backlog`,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Sprint 15' }));
    const group = screen.getByRole('region', { name: /Targeted for Sprint 15, active, read-only/ });
    expect(within(group).getByText('Tenant survey')).toBeVisible();
    expect(within(group).queryByRole('button')).toBeNull();
  });

  it('opens the sprint group from a phase badge even with no strip (#1798)', async () => {
    answer = split({ placeable: [], unlinked_ids: [], targeted: { s15: ['g1'] } });
    mount();
    await waitFor(() => expect(screen.queryByRole('region')).toBeNull());
    act(() => useScheduleStore.setState({ revealGutterSprint: { sprintId: 's15', nonce: 1 } }));
    expect(screen.getByRole('region', { name: /Targeted for Sprint 15/ })).toBeVisible();
  });

  it('shows skeletons, then an error with a Retry that works', async () => {
    answer = new Error('down');
    mount();
    expect(screen.getByRole('status', { name: 'Loading unscheduled counts' })).toBeVisible();
    const alert = await screen.findByText(/Counts couldn't load/);
    expect(alert).toHaveTextContent('Dated rows are unaffected.');
    answer = split();
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('group', { name: 'Can be placed, 2 tasks' })).toBeVisible();
  });

  it('offers no write while the rows are slim (#3382)', async () => {
    mount({ tasks: [{ ...tasks[0], isSlim: true }, ...tasks.slice(1)] });
    await openPlaceable();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByRole('button', { name: /Accept/ })).toBeNull();
  });

  it('opens one tray at a time', async () => {
    mount();
    await openPlaceable();
    expect(screen.getByRole('region', { name: /^Can be placed/ })).toBeVisible();
    await openUnlinked();
    expect(screen.queryByRole('region', { name: /^Can be placed/ })).toBeNull();
    expect(screen.getByRole('region', { name: /^Not linked/ })).toBeVisible();
  });

  it('refetches when the task list changes under it', async () => {
    const { client } = mount();
    await strip();
    const before = get.mock.calls.filter(([u]) => String(u).endsWith('/unscheduled/')).length;
    act(() => {
      client.setQueryData(['tasks', PROJECT], []);
    });
    await waitFor(() =>
      expect(
        get.mock.calls.filter(([u]) => String(u).endsWith('/unscheduled/')).length,
      ).toBeGreaterThan(before),
    );
  });
});

describe('Can be placed', () => {
  it('shows each date with the engine run it came from (AC5.5)', async () => {
    mount();
    await openPlaceable();
    const row = screen.getAllByRole('listitem')[0];
    expect(row).toHaveTextContent('FS after 2.2 Elevator vendor install');
    expect(row).toHaveTextContent(/Apr 28/);
    expect(row).toHaveTextContent(/engine run · /);
  });

  it('accepts the checked rows as one act that one Undo reverses (AC5.4)', async () => {
    post.mockResolvedValueOnce({
      data: {
        accepted: ['p1', 'p2'].map((id) => ({ id, planned_start: '2027-04-28' })),
        rejected: [],
      },
    });
    mount();
    await openPlaceable();
    expect(screen.queryByRole('button', { name: /^Accept \d/ })).toBeNull();
    await userEvent.click(screen.getByRole('checkbox', { name: /Select every task/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Accept 2 engine dates' }));

    expect(post).toHaveBeenCalledWith(`/projects/${PROJECT}/unscheduled/accept/`, {
      task_ids: ['p1', 'p2'],
      plan_version: 41,
      computed_at: '2027-01-04T09:38:00Z',
    });
    expect(await screen.findByText('Accepted the engine’s dates for 2 tasks.')).toBeVisible();
    expect(useTrailStore.getState().entries).toHaveLength(1);

    post.mockResolvedValueOnce(bulkResponse());
    await userEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(post).toHaveBeenCalledTimes(2);
    expect(post).toHaveBeenLastCalledWith(`/projects/${PROJECT}/tasks/bulk/`, {
      operations: ['p1', 'p2'].map((id) => ({
        op: 'update',
        id,
        data: { planned_start: null },
      })),
    });
    await waitFor(() => expect(useTrailStore.getState().entries[0].undone).toBe(true));
  });

  it('moves focus to the next row once the accepted one has left', async () => {
    post.mockImplementationOnce(() => {
      answer = split({ placeable: [placeable[1]] });
      return Promise.resolve({
        data: { accepted: [{ id: 'p1', planned_start: '2027-04-28' }], rejected: [] },
      });
    });
    mount();
    await openPlaceable();
    const [first] = screen.getAllByRole('button', { name: /^Accept / });
    await userEvent.click(first);
    await waitFor(() =>
      expect(screen.getByRole('checkbox', { name: 'Select Fire alarm tie-in' })).toHaveFocus(),
    );
  });

  it('takes the Undo toast down when the act is undone from the trail', async () => {
    post.mockResolvedValueOnce({
      data: { accepted: [{ id: 'p1', planned_start: '2027-04-28' }], rejected: [] },
    });
    mount();
    await openPlaceable();
    await userEvent.click(screen.getByRole('button', { name: 'Accept Fire alarm tie-in' }));
    await screen.findByRole('button', { name: 'Undo' });
    post.mockResolvedValueOnce(bulkResponse());
    const handle = useUnscheduledActs.getState().acts.at(-1)!.handle;
    act(() => useUnscheduledActs.getState().take(handle)?.());
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
    expect(await screen.findByText('Undone.')).toBeVisible();
  });

  it('keeps a failed undo on the stack, so the next ⌘Z sends it again', async () => {
    post.mockResolvedValueOnce({
      data: { accepted: [{ id: 'p1', planned_start: '2027-04-28' }], rejected: [] },
    });
    mount();
    await openPlaceable();
    await userEvent.click(screen.getByRole('button', { name: 'Accept Fire alarm tie-in' }));
    await screen.findByRole('button', { name: 'Undo' });
    // What ⌘Z does: undo the newest reversible trail entry.
    const commandZ = () => {
      const target = newestUndoableEntry(useTrailStore.getState().entries);
      act(() => {
        expect(undoUnscheduledAct(target!.operationId!)).toBeNull();
      });
    };

    post.mockRejectedValueOnce(new Error('offline'));
    commandZ();
    expect(await screen.findByText(/Couldn’t undo that/)).toBeVisible();
    expect(useTrailStore.getState().entries[0].undone).toBeUndefined();

    post.mockResolvedValueOnce(bulkResponse());
    commandZ();
    await waitFor(() => expect(post).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(useTrailStore.getState().entries[0].undone).toBe(true));
    expect(useUnscheduledActs.getState().acts).toHaveLength(0);
  });

  it('says so when an act is no longer held', () => {
    expect(undoUnscheduledAct('unscheduled-act:999')).toBe(
      'That change can’t be undone from here.',
    );
  });

  it('accepts one row from the row', async () => {
    post.mockResolvedValueOnce({ data: { accepted: [], rejected: [] } });
    mount();
    await openPlaceable();
    await userEvent.click(screen.getByRole('button', { name: 'Accept Fire alarm tie-in' }));
    expect(post.mock.calls[0][1]).toMatchObject({ task_ids: ['p2'] });
  });

  it('holds Accept while the dates are being recomputed (AC5.5)', async () => {
    answer = split({ _provenance: { ...provenance, stale: true } });
    mount();
    await openPlaceable();
    expect(screen.getAllByRole('listitem')[0]).toHaveTextContent('recomputing…');
    expect(screen.queryByText(/Apr 28/)).toBeNull();
    const accept = screen.getByRole('button', { name: 'Accept Fire alarm tie-in, recomputing…' });
    expect(accept).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(accept);
    expect(post).not.toHaveBeenCalled();
  });

  it('names a loop and shows its tasks', async () => {
    answer = split({
      cycle: ['p1', 'p2', 'p1'],
      _provenance: { ...provenance, computable: false },
    });
    const { onShowTasks } = mount();
    const half = await screen.findByRole('group', { name: 'Can be placed, 2 tasks' });
    expect(half).toHaveTextContent('The links 2.5 → 2.6 → 2.5 form a cycle.');
    await userEvent.click(screen.getByRole('button', { name: 'Show cycle' }));
    expect(onShowTasks).toHaveBeenCalledWith(['p1', 'p2']);
  });

  it('says why a refused accept changed nothing', async () => {
    post.mockRejectedValueOnce({
      isAxiosError: true,
      response: {
        status: 409,
        data: {
          code: 'stale_schedule',
          detail: 'The schedule changed since these dates were read.',
        },
      },
    });
    mount();
    await openPlaceable();
    await userEvent.click(screen.getByRole('button', { name: 'Accept Fire alarm tie-in' }));
    expect(
      await screen.findByText(/The schedule changed since these dates were read/),
    ).toBeVisible();
    expect(useTrailStore.getState().entries).toHaveLength(0);
  });
});

describe('Not linked', () => {
  it('never offers an engine date, and labels a row that only leads elsewhere (AC5.3)', async () => {
    mount();
    await openUnlinked();
    await userEvent.click(screen.getByRole('checkbox', { name: /Select every task/ }));
    expect(screen.getByRole('button', { name: 'Link 2 after…' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Set start for 2…' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Assign 2 to sprint…' })).toBeVisible();
    expect(screen.queryByRole('button', { name: /Accept/ })).toBeNull();
    expect(screen.getAllByRole('listitem')[1]).toHaveTextContent(
      'has successors only · still needs a start',
    );
    expect(screen.getByRole('region', { name: /^Not linked/ })).toHaveTextContent(
      '1 of these 2 has people assigned.',
    );
  });

  it('links the checked rows after one task, with a preview, and takes the links back', async () => {
    mount();
    await openUnlinked();
    await userEvent.click(screen.getByRole('checkbox', { name: /Select every task/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Link 2 after…' }));
    const dialog = screen.getByRole('dialog', { name: 'Link after a task' });
    const search = within(dialog).getByLabelText('Each of the 2 will start after…');
    expect(search).toHaveFocus();
    expect(within(dialog).getByRole('button', { name: 'Add 2 links' })).toBeDisabled();

    post.mockResolvedValueOnce({
      data: {
        starts: ['u1', 'u2'].map((task_id) => ({
          task_id,
          current_start: null,
          start: '2027-03-31',
          finish: '2027-04-01',
        })),
        finish_change: { current: '2027-12-28', whatif: '2027-12-28', delta_working_days: 0 },
        over_allocated: [],
        over_allocated_count: 0,
        reason: null,
      },
    });
    await userEvent.type(search, 'vendor');
    await userEvent.click(within(dialog).getByRole('radio', { name: /Elevator vendor install/ }));
    expect(
      await within(dialog).findByText(
        'Result: 2 tasks start Mar 31. Project finish unchanged (Dec 28).',
      ),
    ).toBeVisible();
    expect(post).toHaveBeenLastCalledWith(
      `/projects/${PROJECT}/dependencies/dry-run/`,
      { predecessor_id: 'pred', successor_ids: ['u1', 'u2'], type: 'FS', lag: 0 },
      expect.anything(),
    );

    post.mockResolvedValueOnce(
      bulkResponse({ dependencies: { applied: [{ id: 'd1' }, { id: 'd2' }], rejected: [] } }),
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'Add 2 links' }));
    expect(post).toHaveBeenLastCalledWith(`/projects/${PROJECT}/tasks/bulk/`, {
      dependencies: {
        created: ['u1', 'u2'].map((successor) => ({
          predecessor: 'pred',
          successor,
          dep_type: 'FS',
          lag: 0,
        })),
      },
    });
    post.mockResolvedValueOnce(bulkResponse());
    await userEvent.click(await screen.findByRole('button', { name: 'Undo' }));
    expect(post).toHaveBeenLastCalledWith(`/projects/${PROJECT}/tasks/bulk/`, {
      dependencies: { deleted: ['d1', 'd2'] },
    });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('still lets you link when the preview fails', async () => {
    post.mockRejectedValueOnce(new Error('busy'));
    mount();
    await openUnlinked();
    await userEvent.click(screen.getByRole('button', { name: 'Link… Signage order' }));
    await userEvent.click(screen.getByRole('radio', { name: /Elevator vendor install/ }));
    expect(await screen.findByText("Result can't be previewed.")).toBeVisible();
    expect(screen.getByRole('button', { name: 'Add 1 link' })).toBeEnabled();
  });

  it('warns about a past start in the form and does not start the task', async () => {
    post.mockResolvedValueOnce(bulkResponse({ applied: [{ id: 'u1' }] }));
    mount();
    await openUnlinked();
    await userEvent.click(screen.getByRole('button', { name: 'Set date Signage order' }));
    const field = await screen.findByLabelText('Start 1 task on');
    fireEvent.change(field, { target: { value: '2027-01-04' } });
    expect(screen.getByText(/This date is in the past/)).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'Set start' }));
    expect(post).toHaveBeenCalledWith(`/projects/${PROJECT}/tasks/bulk/`, {
      operations: [
        { op: 'update', id: 'u1', data: { planned_start: '2027-01-04', status: 'NOT_STARTED' } },
      ],
    });
  });

  it('keeps the form and the choice when the server refuses', async () => {
    post.mockRejectedValueOnce({
      isAxiosError: true,
      response: { status: 403, data: { detail: 'You may not date this task.' } },
    });
    mount();
    await openUnlinked();
    await userEvent.click(screen.getByRole('button', { name: 'Set date Signage order' }));
    const field = await screen.findByLabelText('Start 1 task on');
    fireEvent.change(field, { target: { value: '2027-02-01' } });
    await userEvent.click(screen.getByRole('button', { name: 'Set start' }));
    expect(await screen.findByText(/You may not date this task/)).toBeVisible();
    expect(screen.getByLabelText('Start 1 task on')).toHaveValue('2027-02-01');
  });

  it('keeps Tab inside the bulk act popover', async () => {
    mount();
    await openUnlinked();
    await userEvent.click(screen.getByRole('button', { name: 'Set date Signage order' }));
    const dialog = await screen.findByRole('dialog', { name: 'Set a start date' });
    await waitFor(() => expect(dialog).toContainElement(document.activeElement as HTMLElement));
    for (let i = 0; i < 5; i += 1) {
      await userEvent.tab();
      expect(dialog).toContainElement(document.activeElement as HTMLElement);
    }
  });

  it('says that a running sprint has to accept the work', async () => {
    post.mockResolvedValueOnce(bulkResponse({ applied: [{ id: 'u1' }] }));
    mount();
    await openUnlinked();
    await userEvent.click(screen.getByRole('button', { name: 'Sprint… Signage order' }));
    await userEvent.selectOptions(screen.getByLabelText('Assign 1 task to'), 's15');
    expect(screen.getByText(/already running, so this is a request/)).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'Assign' }));
    expect(post.mock.calls[0][1]).toEqual({
      operations: [{ op: 'update', id: 'u1', data: { sprint: 's15' } }],
    });
    expect(
      await screen.findByText('1 task proposed for Sprint 15, waiting to be accepted.'),
    ).toBeVisible();
  });

  it('reports rows the server kept', async () => {
    post.mockResolvedValueOnce(
      bulkResponse({
        applied: [{ id: 'u1' }],
        rejected: [
          { index: 1, id: 'u2', code: 'forbidden', message: 'You may not edit this task.' },
        ],
      }),
    );
    mount();
    await openUnlinked();
    await userEvent.click(screen.getByRole('checkbox', { name: /Select every task/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Set start for 2…' }));
    await userEvent.click(screen.getByRole('button', { name: 'Set start' }));
    expect(await screen.findByText(/1 task not changed. You may not edit this task/)).toBeVisible();
  });

  it('closes a form on Escape and returns focus to its button', async () => {
    mount();
    await openUnlinked();
    const opener = screen.getByRole('button', { name: 'Set date Signage order' });
    await userEvent.click(opener);
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(opener).toHaveFocus();
  });
});

describe('rights', () => {
  it('shows a viewer the counts and rows with nothing to press', async () => {
    mount({ canEdit: false, canLink: false });
    await openPlaceable();
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByRole('button', { name: /Accept/ })).toBeNull();
  });

  it('leaves out Link for someone who may edit but not link', async () => {
    mount({ canLink: false });
    await openUnlinked();
    expect(screen.queryByRole('button', { name: /^Link…/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Set date Signage order' })).toBeVisible();
  });
});
