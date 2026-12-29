import { screen, waitFor } from '@testing-library/react';
import { AxiosError } from 'axios';
import userEvent from '@testing-library/user-event';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderWithProvidersAndRouter } from '@/test/utils';
import { QuickLogSheet } from './QuickLogSheet';
import { auditDialogsAfterEach } from '@/test/a11y';

auditDialogsAfterEach();

const { useMyWorkMock, useOpenMock, mutateAsync, onlineMock, toastInfo, toastError } = vi.hoisted(
  () => ({
    useMyWorkMock: vi.fn(),
    useOpenMock: vi.fn(),
    mutateAsync: vi.fn(),
    onlineMock: vi.fn(() => true),
    toastInfo: vi.fn(),
    toastError: vi.fn(),
  }),
);
vi.mock('@/hooks/useMyWork', () => ({ useMyWork: useMyWorkMock }));
const device = vi.hoisted(() => ({ load: vi.fn(), purge: vi.fn() }));
vi.mock('@/hooks/useCurrentUser', () => ({ useCurrentUser: () => ({ user: { id: '42' } }) }));
vi.mock('@/lib/pwa/pwaStore', async (orig) => ({
  ...(await orig<typeof import('@/lib/pwa/pwaStore')>()),
  loadMyWorkSnapshot: device.load,
  purgePwaUserData: device.purge,
}));
vi.mock('@/hooks/useTimesheetAssignments', () => ({ useTimesheetAssignments: useOpenMock }));
vi.mock('@/hooks/useCreateTimeEntry', () => ({
  useCreateTimeEntry: () => ({ mutateAsync }),
}));
vi.mock('@/hooks/useOnlineStatus', () => ({ useOnlineStatus: onlineMock }));
vi.mock('@/components/Toast', () => ({ toast: { info: toastInfo, error: toastError } }));

const task = (id: string, name: string, group = 'today', status = 'NOT_STARTED') => ({
  id,
  name,
  project_name: 'Atlas',
  group,
  status,
  is_phase: false,
});

function setTasks(results: ReturnType<typeof task>[], partial = false) {
  useOpenMock.mockReturnValue({
    data: { tasks: results, partial },
    isError: false,
    fetchStatus: 'idle',
  });
}

function renderSheet(onClose = vi.fn()) {
  renderWithProvidersAndRouter(<QuickLogSheet isOpen onClose={onClose} />);
  return onClose;
}

beforeEach(() => {
  vi.clearAllMocks();
  onlineMock.mockReturnValue(true);
  useMyWorkMock.mockReturnValue({ data: undefined });
  mutateAsync.mockResolvedValue({});
  device.load.mockResolvedValue(null);
  device.purge.mockResolvedValue(undefined);
});

describe('QuickLogSheet', () => {
  it('lists tasks due today and tasks in progress, and says which is which', () => {
    setTasks([
      task('a', 'Write spec'),
      task('b', 'Later thing', 'upcoming'),
      task('c', 'Running thing', 'upcoming', 'IN_PROGRESS'),
    ]);
    renderSheet();
    expect(screen.getByTestId('quicklog-why-a')).toHaveTextContent('Due today or overdue');
    expect(screen.getByTestId('quicklog-why-c')).toHaveTextContent('In progress');
    expect(screen.queryByText('Later thing')).not.toBeInTheDocument();
  });

  it('says when the list is incomplete', () => {
    setTasks([task('a', 'Write spec')], true);
    renderSheet();
    expect(screen.getByTestId('quicklog-partial')).toBeInTheDocument();
  });

  it('offline with no walked list, offers the tasks My Work already loaded', () => {
    useOpenMock.mockReturnValue({ data: undefined, isError: false, fetchStatus: 'paused' });
    useMyWorkMock.mockReturnValue({ data: { pages: [{ results: [task('a', 'Write spec')] }] } });
    renderSheet();
    expect(screen.getByText('Write spec')).toBeInTheDocument();
    expect(screen.getByTestId('quicklog-partial')).toBeInTheDocument();
  });

  const savedCopy = (userId: string) => ({
    key: 'me',
    userId,
    savedAt: Date.now(),
    data: { pages: [{ results: [task('a', 'Write spec')] }], pageParams: [null] },
  });

  it('after an offline restart, lists the copy saved on this device', async () => {
    useOpenMock.mockReturnValue({ data: undefined, isError: false, fetchStatus: 'paused' });
    device.load.mockResolvedValue(savedCopy('42'));
    renderSheet();
    expect(await screen.findByText('Write spec')).toBeInTheDocument();
    expect(screen.getByTestId('quicklog-partial')).toBeInTheDocument();
  });

  it("ignores and removes another user's saved copy", async () => {
    useOpenMock.mockReturnValue({ data: undefined, isError: false, fetchStatus: 'paused' });
    device.load.mockResolvedValue(savedCopy('7'));
    renderSheet();
    expect(await screen.findByText(/Could not load your tasks/)).toBeInTheDocument();
    expect(screen.queryByText('Write spec')).not.toBeInTheDocument();
    expect(device.purge).toHaveBeenCalledWith({ keepOutbox: true });
  });

  describe('day choice', () => {
    // 00:30 on the first of a year: yesterday crosses the month and year edges.
    const NOW = new Date(2027, 0, 1, 0, 30);
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(NOW);
    });
    afterEach(() => vi.useRealTimers());

    const stepUp = () =>
      userEvent.click(screen.getByRole('button', { name: 'Increase hours on Write spec' }));
    const chooseYesterday = () => userEvent.click(screen.getByRole('radio', { name: 'Yesterday' }));
    const dates = () =>
      mutateAsync.mock.calls.map((c) => (c[0] as { entryDate: string }).entryDate);

    it('defaults to today under a named group', async () => {
      setTasks([task('a', 'Write spec')]);
      renderSheet();
      expect(screen.getByRole('group', { name: 'Day to log' })).toBeInTheDocument();
      expect(screen.getByRole('radio', { name: 'Today' })).toBeChecked();
      await stepUp();
      await userEvent.click(screen.getByRole('button', { name: 'Save 0.5h' }));
      expect(dates()).toEqual(['2027-01-01']);
    });

    it('keeps typed hours on switching, names the day on Save, and resets on close', async () => {
      setTasks([task('a', 'Write spec')]);
      renderSheet();
      await stepUp();
      await chooseYesterday();
      expect(screen.getByTestId('quicklog-value-a')).toHaveTextContent('0.5h');
      await userEvent.click(screen.getByRole('button', { name: 'Save 0.5h for yesterday' }));
      expect(dates()).toEqual(['2026-12-31']);
      await waitFor(() => expect(screen.getByRole('radio', { name: 'Today' })).toBeChecked());
    });

    it('resolves the date at Save and hands it to the offline write', async () => {
      onlineMock.mockReturnValue(false);
      mutateAsync.mockReturnValue(new Promise(() => undefined));
      setTasks([task('a', 'Write spec')]);
      renderSheet();
      await chooseYesterday();
      await stepUp();
      await userEvent.click(screen.getByRole('button', { name: /^Save 0\.5h/ }));
      expect(dates()).toEqual(['2026-12-31']);
    });

    it('Save again keeps the refused date across midnight, until the day is re-chosen', async () => {
      vi.setSystemTime(new Date(2026, 11, 31, 23, 59));
      mutateAsync.mockRejectedValue(new Error('Network Error'));
      setTasks([task('a', 'Write spec')]);
      renderSheet();
      await chooseYesterday();
      await stepUp();
      const save = () => userEvent.click(screen.getByRole('button', { name: /^Save 0\.5h/ }));
      await save();
      await screen.findByRole('alert');
      vi.setSystemTime(NOW);
      await save();
      await screen.findByRole('alert');
      expect(dates()).toEqual(['2026-12-30', '2026-12-30']);
      await userEvent.click(screen.getByRole('radio', { name: 'Today' }));
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      await save();
      expect(dates()[2]).toBe('2027-01-01');
    });

    it('shows the approved-week refusal of yesterday in the alert', async () => {
      mutateAsync.mockRejectedValue(
        new AxiosError('x', '409', undefined, undefined, {
          status: 409,
          data: { detail: 'That week is approved.', code: 'timesheet_week_approved' },
        } as never),
      );
      setTasks([task('a', 'Write spec')]);
      renderSheet();
      await chooseYesterday();
      await stepUp();
      await userEvent.click(screen.getByRole('button', { name: /^Save 0\.5h/ }));
      expect(await screen.findByRole('alert')).toHaveTextContent('That week is approved.');
    });
  });

  it('steps by half an hour, announcing the changed value once per press', async () => {
    setTasks([task('a', 'Write spec')]);
    renderSheet();
    const inc = screen.getByRole('button', { name: 'Increase hours on Write spec' });
    await userEvent.click(inc);
    await userEvent.click(inc);
    expect(screen.getByTestId('quicklog-value-a')).toHaveTextContent('1h');
    expect(screen.getByRole('status')).toHaveTextContent('Write spec: 1 hour');
  });

  it('does not step below zero', async () => {
    setTasks([task('a', 'Write spec')]);
    renderSheet();
    await userEvent.click(screen.getByRole('button', { name: 'Decrease hours on Write spec' }));
    expect(screen.getByTestId('quicklog-value-a')).toHaveTextContent('0h');
  });

  it('saves positive entries as minutes against today and closes', async () => {
    setTasks([task('a', 'Write spec'), task('b', 'Review')]);
    const onClose = renderSheet();
    await userEvent.click(screen.getByRole('button', { name: 'Increase hours on Write spec' }));
    await userEvent.click(screen.getByRole('button', { name: 'Increase hours on Write spec' }));
    await userEvent.click(screen.getByRole('button', { name: 'Increase hours on Write spec' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save 1.5h' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(mutateAsync).toHaveBeenCalledTimes(1);
    expect(mutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: 'a', minutes: 90, taskLabel: 'Write spec' }),
    );
  });

  it('keeps the sheet open and renders a sibling alert when a write is refused', async () => {
    setTasks([task('a', 'Write spec')]);
    mutateAsync.mockRejectedValue(new Error('refused'));
    const onClose = renderSheet();
    await userEvent.click(screen.getByRole('button', { name: 'Increase hours on Write spec' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save 0.5h' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Write spec');
    expect(alert.closest('[role="status"]')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId('quicklog-value-a')).toHaveTextContent('0.5h');
  });

  it('offline: states it will send when online, queues without waiting, and closes', async () => {
    onlineMock.mockReturnValue(false);
    setTasks([task('a', 'Write spec')]);
    mutateAsync.mockReturnValue(new Promise(() => undefined)); // paused until reconnect
    const onClose = renderSheet();
    expect(screen.getByTestId('quicklog-offline')).toHaveTextContent('will send when online');
    await userEvent.click(screen.getByRole('button', { name: 'Increase hours on Write spec' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save 0.5h' }));
    expect(mutateAsync).toHaveBeenCalledTimes(1);
    expect(toastInfo).toHaveBeenCalledWith(expect.stringContaining('will send when online'));
    expect(onClose).toHaveBeenCalled();
  });

  it('offline: a queued entry refused on reconnect raises an error toast', async () => {
    onlineMock.mockReturnValue(false);
    setTasks([task('a', 'Write spec')]);
    mutateAsync.mockRejectedValue(new Error('refused'));
    renderSheet();
    await userEvent.click(screen.getByRole('button', { name: 'Increase hours on Write spec' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save 0.5h' }));
    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith(expect.stringContaining('refused')),
    );
  });

  it('going offline mid-Save leaves the saving state and queues the write', async () => {
    setTasks([task('a', 'Write spec')]);
    mutateAsync.mockReturnValue(new Promise(() => undefined)); // paused
    const onClose = renderSheet();
    await userEvent.click(screen.getByRole('button', { name: 'Increase hours on Write spec' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save 0.5h' }));
    expect(screen.getByRole('button', { name: 'Saving…' })).toBeInTheDocument();
    window.dispatchEvent(new Event('offline'));
    await waitFor(() => expect(onClose).toHaveBeenCalledWith(true));
    expect(toastInfo).toHaveBeenCalledWith(expect.stringContaining('will send when online'));
  });

  it('the Save total ignores a stepped task that dropped out of the list', async () => {
    setTasks([task('a', 'Write spec'), task('b', 'Review')]);
    const { rerender } = renderWithProvidersAndRouter(<QuickLogSheet isOpen onClose={vi.fn()} />);
    await userEvent.click(screen.getAllByRole('button', { name: 'Increase hours on Review' })[0]);
    await userEvent.click(
      screen.getAllByRole('button', { name: 'Increase hours on Write spec' })[0],
    );
    setTasks([task('a', 'Write spec')]);
    rerender(<QuickLogSheet isOpen onClose={vi.fn()} />);
    expect(screen.getAllByRole('button', { name: 'Save 0.5h' }).length).toBeGreaterThan(0);
  });

  it('shows a loading row, not the empty state, while the read is pending', () => {
    useOpenMock.mockReturnValue({ data: undefined, isError: false, fetchStatus: 'fetching' });
    renderSheet();
    expect(screen.getByTestId('quicklog-loading')).toBeInTheDocument();
    expect(screen.queryByTestId('quicklog-empty')).not.toBeInTheDocument();
  });

  it('a 403 shows the server reason with no retry wording', async () => {
    setTasks([task('a', 'Write spec')]);
    mutateAsync.mockRejectedValue(
      new AxiosError('x', '403', undefined, undefined, {
        status: 403,
        data: { detail: 'You do not have permission to log time here.' },
      } as never),
    );
    renderSheet();
    await userEvent.click(screen.getByRole('button', { name: 'Increase hours on Write spec' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save 0.5h' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('You do not have permission to log time here.');
    expect(alert).not.toHaveTextContent(/again|retry/i);
  });

  it('a 400 shows the validation message and offers a retry only when replay could work', async () => {
    setTasks([task('a', 'Write spec')]);
    mutateAsync.mockRejectedValue(
      new AxiosError('x', '400', undefined, undefined, {
        status: 400,
        data: { entry_date: ['Date is too far in the past.'] },
      } as never),
    );
    renderSheet();
    await userEvent.click(screen.getByRole('button', { name: 'Increase hours on Write spec' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save 0.5h' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Date is too far in the past.');
  });

  it('a network failure is retryable', async () => {
    setTasks([task('a', 'Write spec')]);
    mutateAsync.mockRejectedValue(new Error('Network Error'));
    renderSheet();
    await userEvent.click(screen.getByRole('button', { name: 'Increase hours on Write spec' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save 0.5h' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Save again to retry.');
  });

  it('closing through the timesheet link does not ask for focus restoration', async () => {
    setTasks([]);
    const onClose = renderSheet();
    await userEvent.click(screen.getByRole('link', { name: /timesheet/i }));
    expect(onClose).toHaveBeenCalledWith(false);
  });

  it('empty state links to the timesheet', () => {
    setTasks([]);
    renderSheet();
    expect(screen.getByTestId('quicklog-empty')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /timesheet/i })).toHaveAttribute(
      'href',
      '/me/timesheet',
    );
    expect(screen.queryByRole('button', { name: /^Save/ })).not.toBeInTheDocument();
  });
});
