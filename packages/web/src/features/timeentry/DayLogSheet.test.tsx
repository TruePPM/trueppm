import { onlineManager } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { auditDialogsAfterEach } from '@/test/a11y';
import { axiosNetworkError, axiosRefusal } from '@/test/axiosError';
import { useOutboxStore } from '@/lib/pwa/outbox';
import { DayLogSheet } from './DayLogSheet';
import { goOffline, onPhone, renderLogTime, setUpLogTime, tearDownLogTime } from './logTimeTestKit';
import { entryPosts, PERMIT_TIMER, postsTo, server, TODAY } from './logTimeTestServer';

vi.mock('@/api/client', async () => {
  const { server: fake } = await import('./logTimeTestServer');
  return {
    apiClient: { get: fake.get, post: fake.post, patch: fake.patch, delete: fake.delete },
  };
});
const device = vi.hoisted(() => ({ load: vi.fn(), purge: vi.fn() }));
vi.mock('@/lib/pwa/pwaStore', async (original) => ({
  ...(await original<typeof import('@/lib/pwa/pwaStore')>()),
  loadMyWorkSnapshot: device.load,
  purgePwaUserData: device.purge,
}));
vi.mock('@/hooks/useCurrentUser', () => ({
  useCurrentUser: () => ({ user: { id: '7' } }),
  fetchCurrentUser: () => Promise.resolve({ id: '7' }),
}));

auditDialogsAfterEach();

let queue: ReturnType<typeof setUpLogTime>;
beforeEach(() => {
  queue = setUpLogTime();
  onPhone();
  device.load.mockReset().mockResolvedValue(null);
  device.purge.mockReset().mockResolvedValue(undefined);
});
afterEach(() => {
  tearDownLogTime();
  // One test takes the browser offline; the query client remembers that for the next.
  onlineManager.setOnline(true);
});

const task = (
  id: string,
  name: string,
  over: Record<string, unknown> = {},
): Record<string, unknown> => ({
  id,
  name,
  qualified_id: `MT-T-${id}`,
  project_id: 'proj-mt',
  project_name: 'Meridian Tower',
  group: 'today',
  status: 'NOT_STARTED',
  due: TODAY,
  is_phase: false,
  ...over,
});

const PERMIT = task('permit', 'Permit submission', { due: '2026-04-01' });
const REVIEW = task('review', 'Structural review', {
  group: 'upcoming',
  status: 'IN_PROGRESS',
  due: '2026-05-01',
});

interface Week {
  byCell?: Record<string, number>;
  status?: string;
  minutes?: number;
}

/** Answer the weekly read with `week`, for whichever Monday is asked. */
function serveWeek({ byCell = {}, status = 'draft', minutes = 705 }: Week) {
  const fallback = server.get.getMockImplementation() as (...args: unknown[]) => unknown;
  server.get.mockImplementation((url: string, config?: { params?: { start?: string } }) =>
    url === '/me/time-entries/'
      ? Promise.resolve({
          data: {
            results: [],
            totals: { by_day: {}, by_cell: byCell, today_minutes: 330, week_minutes: minutes },
            submission: {
              week_start: config?.params?.start,
              submitted: status === 'submitted' || status === 'approved',
              submitted_at: null,
              status,
            },
          },
        })
      : fallback(url, config),
  );
}

function renderSheet(tasks: Record<string, unknown>[] = [PERMIT, REVIEW]) {
  server.assigned = tasks;
  const onClose = vi.fn();
  const view = renderLogTime(<DayLogSheet onClose={onClose} />);
  return { onClose, user: userEvent.setup(), ...view };
}

const field = (name: string) => screen.getByRole('textbox', { name: `Time on ${name}` });
const more = (name: string) => screen.getByRole('button', { name: `Increase hours on ${name}` });
const less = (name: string) => screen.getByRole('button', { name: `Decrease hours on ${name}` });
const saveButton = () => screen.getByRole('button', { name: /^Save( \d+ .*)?$/ });
const row = (id: string) => within(screen.getByTestId(`daylog-row-${id}`));
const ready = () => screen.findByText('Permit submission');

describe('DayLogSheet, what it lists', () => {
  it('lists tasks due today, overdue and in progress, and says which', async () => {
    renderSheet([PERMIT, REVIEW, task('later', 'Later thing', { group: 'upcoming' })]);
    await ready();
    expect(screen.getByTestId('daylog-row-permit')).toHaveTextContent('Overdue');
    expect(screen.getByTestId('daylog-row-review')).toHaveTextContent('In progress');
    expect(screen.queryByText('Later thing')).not.toBeInTheDocument();
    // One project: its name would only be noise.
    expect(screen.queryByText('Meridian Tower')).not.toBeInTheDocument();
  });

  it('names the project when the list spans more than one', async () => {
    renderSheet([PERMIT, task('x', 'Order anchors', { project_id: 'p2', project_name: 'Depot' })]);
    await ready();
    expect(row('permit').getByText('Meridian Tower')).toBeInTheDocument();
    expect(row('x').getByText('Depot')).toBeInTheDocument();
  });

  it('shows what is already logged today, a stopped timer included', async () => {
    serveWeek({ byCell: { [`permit|${TODAY}`]: 210, [`review|2026-04-06`]: 60 } });
    renderSheet();
    await ready();
    await waitFor(() =>
      expect(screen.getByTestId('daylog-row-permit')).toHaveTextContent('3:30 logged today'),
    );
    expect(screen.getByTestId('daylog-row-review')).toHaveTextContent('Nothing today');
    expect(screen.getByTestId('daylog-totals')).toHaveTextContent('Today 5:30 · week 11:45');
  });

  it('fills the time last logged with one tap, and saves nothing by itself', async () => {
    server.recent = [{ task: 'review', last_minutes: 90 }];
    const { user } = renderSheet();
    await ready();
    const last = await screen.findByRole('button', { name: /Last 1:30/ });
    expect(server.get).toHaveBeenCalledWith('/me/time-entries/recent-tasks/', {
      params: { limit: 50 },
    });
    await user.click(last);
    expect(field('Structural review')).toHaveValue('1:30');
    expect(saveButton()).toHaveTextContent('Save 1 entry · 1:30');
    expect(server.post).not.toHaveBeenCalled();
  });

  it('shows placeholders while the tasks load', () => {
    server.get.mockImplementation(() => new Promise(() => undefined));
    renderLogTime(<DayLogSheet onClose={vi.fn()} />);
    expect(screen.getByTestId('daylog-loading')).toBeInTheDocument();
    expect(screen.queryByTestId('daylog-empty')).not.toBeInTheDocument();
  });

  it('says so when nothing is due, and still offers another task', async () => {
    const { user, onClose } = renderSheet([]);
    expect(await screen.findByTestId('daylog-empty')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Another task…' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Save/ })).not.toBeInTheDocument();
    await user.click(screen.getByRole('link', { name: 'Open timesheet' }));
    // Leaving for the timesheet: focus belongs to the new page.
    expect(onClose).toHaveBeenCalledWith(false);
  });

  it('after an offline restart, lists the copy saved on this device', async () => {
    device.load.mockResolvedValue({
      key: 'me',
      userId: '7',
      savedAt: Date.now(),
      data: { pages: [{ results: [PERMIT] }], pageParams: [null] },
    });
    server.get.mockRejectedValue(axiosNetworkError());
    goOffline();
    renderLogTime(<DayLogSheet onClose={vi.fn()} />);
    expect(await ready()).toBeInTheDocument();
    expect(screen.getByTestId('daylog-partial')).toBeInTheDocument();
    // Nothing is known about what is logged, so the row claims neither time nor none.
    expect(screen.getByTestId('daylog-row-permit')).not.toHaveTextContent(/logged|Nothing/);
  });

  it("ignores and removes another user's saved copy", async () => {
    device.load.mockResolvedValue({
      key: 'me',
      userId: '8',
      savedAt: Date.now(),
      data: { pages: [{ results: [PERMIT] }], pageParams: [null] },
    });
    server.get.mockRejectedValue(axiosNetworkError());
    renderLogTime(<DayLogSheet onClose={vi.fn()} />);
    expect(await screen.findByText('Could not load your tasks.')).toBeInTheDocument();
    expect(screen.queryByText('Permit submission')).not.toBeInTheDocument();
    expect(device.purge).toHaveBeenCalledWith({ keepOutbox: true });
  });
});

describe('DayLogSheet, typing and stepping', () => {
  it('steps by half an hour and stops at nothing', async () => {
    const { user } = renderSheet();
    await ready();
    expect(less('Permit submission')).toHaveAttribute('aria-disabled', 'true');
    await user.click(more('Permit submission'));
    await user.click(more('Permit submission'));
    expect(field('Permit submission')).toHaveValue('1:00');
    await user.click(less('Permit submission'));
    expect(field('Permit submission')).toHaveValue('0:30');
  });

  it('asks hours or minutes, and saves nothing until it is answered', async () => {
    const { user, onClose } = renderSheet();
    await ready();
    await user.click(more('Structural review'));
    await user.type(field('Permit submission'), '15');
    // A press would throw the typed number away.
    expect(more('Permit submission')).toHaveAttribute('aria-disabled', 'true');
    expect(saveButton()).toHaveAttribute('aria-disabled', 'true');
    await user.click(saveButton());
    expect(screen.getByText('Check the time on Permit submission first.')).toBeInTheDocument();
    expect(field('Permit submission')).toHaveFocus();
    expect(server.post).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: '15 minutes' }));
    expect(field('Permit submission')).toHaveValue('0:15');
    await user.click(screen.getByRole('button', { name: 'Save 2 entries · 0:45' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledWith(true));
    expect(entryPosts().map((c) => (c[1] as { minutes: number }).minutes)).toEqual([15, 30]);
  });
});

describe('DayLogSheet, one Save', () => {
  it('posts one entry a row, and offers one Undo for all of them', async () => {
    const { user, onClose } = renderSheet();
    await ready();
    await user.type(field('Permit submission'), '1.5');
    await user.click(more('Structural review'));
    await user.click(screen.getByRole('button', { name: 'Save 2 entries · 2:00' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledWith(true));
    expect(postsTo('/tasks/permit/time-entries/')).toHaveLength(1);
    expect(postsTo('/tasks/review/time-entries/')).toHaveLength(1);
    expect(entryPosts()[0][1]).toMatchObject({ minutes: 90, entry_date: TODAY });
    expect(await screen.findByText('Logged 2:00 on 2 tasks')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Undo logging 2:00 on 2 tasks' }));
    await waitFor(() => expect(server.delete).toHaveBeenCalledTimes(2));
  });

  it('keeps a refused row with its reason, and sends only that one again', async () => {
    server.post.mockImplementationOnce(() =>
      Promise.reject(axiosRefusal(400, { entry_date: ['Date is too far in the past.'] })),
    );
    const { user, onClose } = renderSheet();
    await ready();
    await user.click(more('Permit submission'));
    await user.click(more('Structural review'));
    await user.click(screen.getByRole('button', { name: 'Save 2 entries · 1:00' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Permit submission: Date is too far in the past.');
    expect(field('Permit submission')).toHaveValue('0:30');
    expect(field('Permit submission')).toHaveFocus();
    expect(field('Structural review')).toHaveValue('');
    expect(screen.getByText('Logged 0:30 to Structural review')).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Save 1 entry · 0:30' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledWith(true));
    expect(postsTo('/tasks/permit/time-entries/')).toHaveLength(2);
    expect(postsTo('/tasks/review/time-entries/')).toHaveLength(1);
  });

  it('offers no retry wording for a refusal that a retry cannot change', async () => {
    server.post.mockImplementationOnce(() =>
      Promise.reject(axiosRefusal(403, { detail: 'You cannot log time here.' })),
    );
    const { user } = renderSheet();
    await ready();
    await user.click(more('Permit submission'));
    await user.click(saveButton());
    expect(await screen.findByRole('alert')).toHaveTextContent('You cannot log time here.');
    expect(screen.queryByText('Save again to retry.')).not.toBeInTheDocument();
  });

  it('opens no form while a Save runs, and its Undo outlives the sheet', async () => {
    let answer: () => void = () => undefined;
    server.post.mockImplementationOnce(
      (_url: string, body: Record<string, unknown>) =>
        new Promise((resolve) => {
          answer = () => resolve({ data: { ...body, task: 'permit', server_version: 1 } });
        }),
    );
    const { user, onClose, rerender } = renderSheet();
    await ready();
    await user.click(more('Permit submission'));
    await user.click(saveButton());
    expect(screen.getByRole('button', { name: 'Saving…' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Structural review' }));
    expect(screen.queryByRole('button', { name: 'Start timer' })).not.toBeInTheDocument();

    act(() => answer());
    await waitFor(() => expect(onClose).toHaveBeenCalledWith(true));
    rerender(<p>closed</p>);
    await user.click(screen.getByRole('button', { name: /^Undo logging/ }));
    await waitFor(() => expect(server.delete).toHaveBeenCalledTimes(1));
    expect(screen.getByText('Time entry removed.')).toBeInTheDocument();
  });

  it('logs for yesterday when that day is chosen', async () => {
    serveWeek({ byCell: { 'permit|2026-04-06': 45 } });
    const { user, onClose } = renderSheet();
    await ready();
    expect(screen.getByRole('radio', { name: 'Today' })).toBeChecked();
    await user.click(screen.getByRole('radio', { name: 'Yesterday' }));
    await waitFor(() =>
      expect(screen.getByTestId('daylog-row-permit')).toHaveTextContent('0:45 logged yesterday'),
    );
    await user.click(more('Permit submission'));
    await user.click(screen.getByRole('button', { name: 'Save 1 entry · 0:30 for yesterday' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(entryPosts()[0][1]).toMatchObject({ entry_date: '2026-04-06' });
  });

  it('offline: says time waits up to 7 days, and queues every row on the device', async () => {
    const { user, onClose } = renderSheet();
    await ready();
    goOffline();
    act(() => void window.dispatchEvent(new Event('offline')));
    const notice = await screen.findByTestId('daylog-offline');
    expect(notice).toHaveTextContent('saves on this device');
    expect(notice).toHaveTextContent('for up to 7 days');
    // Above Save, so it is read before the press.
    expect(
      notice.compareDocumentPosition(saveButton()) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    await user.click(more('Permit submission'));
    await user.click(more('Structural review'));
    await user.click(screen.getByRole('button', { name: 'Save 2 entries · 1:00' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledWith(true));
    expect([...queue.rows.values()].map((r) => r.kind)).toEqual(['log_time', 'log_time']);
    expect(server.post).not.toHaveBeenCalled();
    expect(
      screen.getByText('Saved 1:00 on this device for 2 tasks. It syncs when you’re back online.'),
    ).toBeInTheDocument();
  });

  it('blocks an approved week before anything is sent', async () => {
    serveWeek({ status: 'approved' });
    const { user } = renderSheet();
    await ready();
    expect(await screen.findByText(/The week of Apr 6 is approved/)).toBeInTheDocument();
    await user.click(more('Permit submission'));
    expect(saveButton()).toHaveAttribute('aria-disabled', 'true');
    await user.click(saveButton());
    expect(server.post).not.toHaveBeenCalled();
  });
});

describe('DayLogSheet, submitting the week', () => {
  const FRIDAY = new Date('2026-04-10T12:00:00Z');
  const submit = () => screen.queryByRole('button', { name: /(Submit|Resubmit) (last )?week/ });

  it('is not offered before the last working day', async () => {
    serveWeek({});
    renderSheet();
    await ready();
    await waitFor(() => expect(screen.getByTestId('daylog-totals')).toHaveTextContent('11:45'));
    expect(submit()).not.toBeInTheDocument();
  });

  it('is offered from Friday with the total, and submits that week', async () => {
    vi.setSystemTime(FRIDAY);
    serveWeek({});
    const { user } = renderSheet();
    const button = await screen.findByRole('button', { name: 'Submit week · 11:45' });
    await user.click(button);
    await waitFor(() => expect(postsTo('/me/timesheets/2026-04-06/submit/')).toHaveLength(1));
  });

  it('waits for what was typed to be saved first', async () => {
    vi.setSystemTime(FRIDAY);
    serveWeek({});
    const { user } = renderSheet();
    const button = await screen.findByRole('button', { name: 'Submit week · 11:45' });
    await ready();
    await user.click(more('Permit submission'));
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByText('Save what you typed before submitting.')).toBeInTheDocument();
    await user.click(button);
    expect(server.post).not.toHaveBeenCalled();
  });

  afterEach(() => act(() => useOutboxStore.setState({ entries: [] })));

  const queuedRow = (state: 'pending' | 'failed' | 'expired' | 'conflict') =>
    useOutboxStore.setState({
      entries: [
        {
          id: 'q1',
          kind: 'log_time',
          userId: '7',
          createdAt: 1,
          state,
          attempts: 1,
          error: 'That week is approved.',
          payload: {
            entryId: 'q1',
            taskId: 'permit',
            taskName: 'Permit submission',
            minutes: 60,
            entryDate: '2026-04-10',
            note: '',
            idempotencyKey: 'k1',
          },
        },
      ],
    });

  it.each([
    ['pending', 'still syncing'],
    ['failed', 'Settle it on My Work'],
    ['expired', 'Settle it on My Work'],
    ['conflict', 'Settle it on My Work'],
  ] as const)('holds Submit while time on this device is %s', async (state, why) => {
    vi.setSystemTime(FRIDAY);
    serveWeek({});
    queuedRow(state);
    const { user } = renderSheet();
    await ready();
    const button = await screen.findByRole('button', { name: /^Submit week/ });
    expect(screen.getByText(new RegExp(why))).toBeInTheDocument();
    expect(button).toHaveAttribute('aria-disabled', 'true');
    await user.click(button);
    expect(server.post).not.toHaveBeenCalled();
  });

  it('does not count refused time as logged', async () => {
    vi.setSystemTime(FRIDAY);
    serveWeek({});
    queuedRow('failed');
    renderSheet();
    await ready();
    // The server's figures stand: drawn as logged, the refused hour would replace both.
    expect(await screen.findByRole('button', { name: 'Submit week · 11:45' })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('daylog-totals')).toHaveTextContent('11:45'));
    expect(row('permit').queryByText(/1:00 logged/)).not.toBeInTheDocument();
  });

  it('offers last week when yesterday was last week', async () => {
    vi.setSystemTime(new Date('2026-04-06T12:00:00Z'));
    serveWeek({});
    const { user } = renderSheet();
    await ready();
    await user.click(screen.getByRole('radio', { name: 'Yesterday' }));
    expect(
      await screen.findByRole('button', { name: 'Submit last week · 11:45' }),
    ).toBeInTheDocument();
  });

  it('moves focus to the submitted line, which takes the button’s place', async () => {
    vi.setSystemTime(FRIDAY);
    let status = 'draft';
    serveWeek({});
    const draft = server.get.getMockImplementation() as (...args: unknown[]) => Promise<unknown>;
    server.get.mockImplementation((url: string, ...rest: unknown[]) =>
      url === '/me/time-entries/' && status === 'submitted'
        ? draft(url, ...rest).then((response) => {
            const { data } = response as { data: { submission: object } };
            return { data: { ...data, submission: { ...data.submission, status } } };
          })
        : draft(url, ...rest),
    );
    const { user } = renderSheet();
    const button = await screen.findByRole('button', { name: 'Submit week · 11:45' });
    status = 'submitted';
    await user.click(button);
    await waitFor(() => expect(screen.getByTestId('daylog-submitted')).toHaveFocus());
  });

  it('says a submitted week is submitted instead', async () => {
    vi.setSystemTime(FRIDAY);
    serveWeek({ status: 'submitted' });
    renderSheet();
    expect(await screen.findByTestId('daylog-submitted')).toHaveTextContent('Apr 6');
    expect(submit()).not.toBeInTheDocument();
  });
});

describe('DayLogSheet, time from Jira', () => {
  const external = {
    source: 'jira',
    enabled: true,
    status: 'ok',
    as_of: '2026-04-07T11:58:00Z',
    skipped_issues: 0,
    range_minutes: 180,
    changed_since_submit: false,
  };
  const entry = (id: string, taskId: string | null, minutes: number, source = 'jira') => ({
    id,
    task: taskId,
    task_name: taskId ? 'Permit submission' : null,
    category: 'task',
    minutes,
    entry_date: TODAY,
    note: '',
    source,
    server_version: source === 'jira' ? 0 : 1,
    created_at: '2026-04-07T11:00:00Z',
    ...(source === 'jira'
      ? {
          read_only: true,
          external: { key: 'MT-118', title: 'Anchor spec', title_withheld: false, url: '' },
        }
      : {}),
  });

  function serveJira(asOf = external.as_of) {
    const fallback = server.get.getMockImplementation() as (...args: unknown[]) => unknown;
    server.get.mockImplementation((url: string, config?: { params?: { start?: string } }) =>
      url === '/me/time-entries/'
        ? Promise.resolve({
            data: {
              results: [
                entry('j1', 'permit', 90),
                entry('m1', 'permit', 120, 'manual'),
                entry('j2', null, 45),
              ],
              totals: {
                by_day: {},
                by_cell: { [`permit|${TODAY}`]: 210 },
                today_minutes: 255,
                week_minutes: 255,
              },
              submission: {
                week_start: config?.params?.start,
                submitted: false,
                submitted_at: null,
                status: 'draft',
              },
              external: { ...external, as_of: asOf },
            },
          })
        : fallback(url, config),
    );
  }

  it('marks the Jira part of a task and lists an issue with no task', async () => {
    serveJira();
    renderSheet([PERMIT]);
    expect(await screen.findByText(/3:30 logged today, 1:30 in Jira/)).toBeInTheDocument();
    const lines = screen.getByRole('list', { name: 'Time in Jira' });
    expect(lines).toHaveTextContent('MT-118 Anchor spec');
    expect(lines).toHaveTextContent('in Jira 0:45');
    expect(screen.getByRole('note', { name: 'Time from Jira' })).toHaveTextContent(
      'Jira time read 2m ago.',
    );
    expect(postsTo('/me/connections/jira/sync/')).toHaveLength(0);
  });

  it('opens the entries of a task with time in both places, to delete ours', async () => {
    serveJira();
    renderSheet([PERMIT]);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /2:00 here and 1:30 in Jira/ }));
    const list = await screen.findByRole('dialog', { name: 'Permit submission' });
    expect(list).toHaveTextContent('2:00 entered here and 1:30 in Jira on this day.');
    // Ours can be deleted; the Jira row has no control.
    expect(within(list).getByRole('button', { name: 'Delete entry 2, 2:00' })).toBeInTheDocument();
    expect(within(list).queryByRole('button', { name: /Delete entry 1/ })).not.toBeInTheDocument();
    await user.click(within(list).getByRole('button', { name: 'Close' }));
    expect(await screen.findByRole('heading', { name: 'Log time' })).toBeInTheDocument();
  });

  it('asks for a fresh read when the copy is over five minutes old', async () => {
    serveJira('2026-04-07T11:00:00Z');
    renderSheet([PERMIT]);
    await waitFor(() => expect(postsTo('/me/connections/jira/sync/')).toHaveLength(1));
  });
});

describe('DayLogSheet, the single form', () => {
  it('opens on the named task, with the timer, and keeps what the list held', async () => {
    const { user } = renderSheet();
    await ready();
    await user.click(more('Structural review'));
    await user.click(screen.getByRole('button', { name: 'Permit submission' }));

    const form = within(screen.getByRole('dialog', { name: 'Log time' }));
    expect(form.getByText('Meridian Tower · MT-T-permit')).toBeInTheDocument();
    expect(form.getByRole('button', { name: 'Start timer' })).toBeInTheDocument();
    expect(form.queryByRole('combobox', { name: 'Task' })).not.toBeInTheDocument();
    // One sheet at a time.
    expect(screen.getAllByRole('dialog')).toHaveLength(1);

    await user.click(form.getByRole('button', { name: 'Close' }));
    expect(field('Structural review')).toHaveValue('0:30');
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Permit submission' })).toHaveFocus(),
    );
  });

  it('“Another task…” opens the form on its task picker', async () => {
    const { user } = renderSheet();
    await ready();
    await user.click(screen.getByRole('button', { name: 'Another task…' }));
    expect(screen.getByRole('combobox', { name: 'Task' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Another task…' })).toHaveFocus(),
    );
  });

  it('closes altogether once a timer starts', async () => {
    server.timer = null;
    const { user, onClose } = renderSheet();
    await ready();
    await user.click(screen.getByRole('button', { name: PERMIT_TIMER.task_name }));
    await user.click(screen.getByRole('button', { name: 'Start timer' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledWith(true));
  });
});
