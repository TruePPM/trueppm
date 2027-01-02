import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AxiosError } from 'axios';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { axiosRefusal } from '@/test/axiosError';
import { buildRows, cellAt, mondayOf } from '@/features/timesheet/weekModel';
import { useTimeRollup } from '@/hooks/useTimeEntry';
import { useWeekTimesheet } from '@/hooks/useWeekTimesheet';
import { LogTimeForm, type LogTimeFormProps } from './LogTimeForm';
import { weekTimesheetKey } from './timeQueryKeys';
import { goOffline, onPhone, renderLogTime, setUpLogTime, tearDownLogTime } from './logTimeTestKit';
import { entryPosts, PERMIT_TIMER, postsTo, REVIEW, server, TODAY } from './logTimeTestServer';

vi.mock('@/api/client', async () => {
  const { server: fake } = await import('./logTimeTestServer');
  return {
    apiClient: { get: fake.get, post: fake.post, patch: fake.patch, delete: fake.delete },
  };
});

let device: ReturnType<typeof setUpLogTime>;
beforeEach(() => {
  device = setUpLogTime();
});
afterEach(tearDownLogTime);

function renderForm(props: Partial<LogTimeFormProps> = {}) {
  const onClose = vi.fn();
  const view = renderLogTime(<LogTimeForm task={REVIEW} onClose={onClose} {...props} />);
  return { onClose, user: userEvent.setup(), ...view };
}

const timeField = () => screen.getByRole('textbox', { name: 'Time' });
const logButton = () => screen.getByRole('button', { name: /^(Log|Save)( \d+:\d\d)?$/ });
const timerButton = () => screen.getByRole('button', { name: /^(Start|Switch) timer$/ });
const off = (button: HTMLElement) => expect(button).toHaveAttribute('aria-disabled', 'true');
const on = (button: HTMLElement) => expect(button).toHaveAttribute('aria-disabled', 'false');

const RECENT = ['Structural review', 'Facade mockup', 'Order anchors'].map((name, i) => ({
  task: `task-${i}`,
  name,
  ref: `MT-T-${i}`,
  project: 'proj-mt',
  project_name: 'Meridian Tower',
  last_minutes: 60,
  last_entry_date: TODAY,
}));

describe('LogTimeForm, no task yet', () => {
  it('puts the picker first, focused, with the recent tasks, and nothing to log', async () => {
    server.recent = RECENT;
    renderForm({ task: undefined });
    expect(screen.getByRole('combobox', { name: 'Task' })).toHaveFocus();
    const list = await screen.findByRole('listbox', { name: 'Recent tasks' });
    await waitFor(() => expect(within(list).getAllByRole('option')).toHaveLength(3));
    expect(server.get).toHaveBeenCalledWith('/me/time-entries/recent-tasks/', {
      params: { limit: 5 },
    });
    off(logButton());
    off(timerButton());
  });

  it('does not raise the keyboard on a phone', () => {
    onPhone();
    renderForm({ task: undefined });
    expect(screen.getByRole('combobox', { name: 'Task' })).not.toHaveFocus();
  });

  it('lands a pick on the first preset on a phone, leaving the keyboard down', async () => {
    onPhone();
    server.recent = RECENT;
    const { user } = renderForm({ task: undefined });
    await user.click(await screen.findByRole('option', { name: /Facade mockup/ }));
    const presets = screen.getByRole('group', { name: 'Common times' });
    expect(within(presets).getAllByRole('button')[0]).toHaveFocus();
    expect(timeField()).not.toHaveFocus();
    // The name gets two lines: a tooltip can't be opened by touch.
    expect(screen.getByTitle('Facade mockup')).toHaveClass('line-clamp-2', 'break-words');
  });

  it('asks for two characters before saying nothing matches', async () => {
    const { user } = renderForm({ task: undefined });
    await user.type(screen.getByRole('combobox'), 'q');
    expect(
      screen.getByText('Type 2 or more characters to search your projects.'),
    ).toBeInTheDocument();
    expect(screen.queryByText(/No tasks match/)).not.toBeInTheDocument();
  });

  it('selects the time on focus, so typing replaces it', async () => {
    const { user } = renderForm();
    await user.type(timeField(), '2:00');
    await user.tab();
    await user.click(timeField());
    const input = timeField() as HTMLInputElement;
    await waitFor(() => expect(input.selectionEnd! - input.selectionStart!).toBe(4));
  });

  it('picks with the keyboard, moves to the time, and logs to that task', async () => {
    server.recent = RECENT;
    const { user, onClose } = renderForm({ task: undefined });
    await screen.findByRole('option', { name: /Facade mockup/ });
    // Enter with nothing typed or chosen must not pick a task nobody looked at.
    await user.keyboard('{Enter}');
    expect(screen.getByRole('combobox')).toBeInTheDocument();
    await user.keyboard('{ArrowDown}{ArrowDown}{Enter}');
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    expect(timeField()).toHaveFocus();
    await user.keyboard('1:30{Enter}');
    await waitFor(() => expect(onClose).toHaveBeenCalledWith('logged'));
    expect(entryPosts()).toHaveLength(1);
    expect(entryPosts()[0][0]).toBe('/tasks/task-1/time-entries/');
    expect(entryPosts()[0][1]).toMatchObject({ minutes: 90, entry_date: TODAY });
  });

  it('searches every project for a task that is not recent', async () => {
    server.recent = RECENT;
    server.hits = [
      { id: 'task-x', title: 'Survey access route', project_id: 'p9', project_name: 'Clinic' },
    ];
    const { user } = renderForm({ task: undefined });
    await user.type(screen.getByRole('combobox'), 'survey');
    await user.click(await screen.findByRole('option', { name: /Survey access route/ }));
    expect(screen.getByText('Survey access route')).toBeInTheDocument();
  });

  it('offers assigned tasks to someone who never logged time, and phases never', async () => {
    const mine = { project_id: 'p', project_name: 'Clinic', is_phase: false };
    server.assigned = [
      { ...mine, id: 'a', name: 'First job' },
      { ...mine, id: 'b', name: 'Phase one', is_phase: true },
    ];
    renderForm({ task: undefined });
    expect(await screen.findByRole('option', { name: /First job/ })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /Phase one/ })).not.toBeInTheDocument();
  });

  it('starts from a suggested task that can be changed', async () => {
    const { user } = renderForm({ task: undefined, initialTask: REVIEW });
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Change task' }));
    expect(screen.getByRole('combobox')).toHaveFocus();
  });
});

describe('LogTimeForm, for a task', () => {
  it('shows no picker, names the task, and shows the totals', async () => {
    renderForm();
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    expect(screen.getByText('Meridian Tower · MT-T-2')).toBeInTheDocument();
    expect(timeField()).toHaveFocus();
    expect(await screen.findByText('5:30')).toBeInTheDocument();
    expect(screen.getByText('11:45')).toBeInTheDocument();
  });

  it('updates the My Work total, the timesheet cell and its own totals without a reload (AC4.5)', async () => {
    const answer = server.get.getMockImplementation()!;
    server.get.mockImplementation((url: string, config?: { params?: Record<string, string> }) => {
      if (url !== '/me/time-entries/') return answer(url, config) as Promise<unknown>;
      const minutes = entryPosts().length * 60;
      const results = minutes
        ? [{ id: 'new', task: REVIEW.id, minutes, entry_date: TODAY, source: 'manual' }]
        : [];
      return Promise.resolve({
        data: {
          results,
          totals: {
            by_day: {},
            by_cell: minutes ? { [`${REVIEW.id}|${TODAY}`]: minutes } : {},
            today_minutes: 330 + minutes,
            week_minutes: 705 + minutes,
          },
          submission: { week_start: config?.params?.start, submitted: false, submitted_at: null },
        },
      });
    });
    function Elsewhere() {
      // My Work's header and row chip, and the timesheet's cell, each read as they do.
      const rollup = useTimeRollup();
      const week = useWeekTimesheet(mondayOf(TODAY));
      const row = buildRows(week.data?.results ?? [])[0];
      return (
        <p data-testid="elsewhere">
          {`week ${rollup.weekMinutes}, task ${rollup.loggedTodayForTask(REVIEW.id)}, `}
          {`cell ${row ? cellAt(row, TODAY).minutes : 0}`}
        </p>
      );
    }
    const user = userEvent.setup();
    renderLogTime(
      <>
        <LogTimeForm task={REVIEW} onClose={vi.fn()} />
        <Elsewhere />
      </>,
    );
    expect(await screen.findByText('11:45')).toBeInTheDocument();
    expect(screen.getByTestId('elsewhere')).toHaveTextContent('week 705, task 0, cell 0');
    await user.type(timeField(), '1:00{Enter}');
    await waitFor(() =>
      expect(screen.getByTestId('elsewhere')).toHaveTextContent('week 765, task 60, cell 60'),
    );
    expect(await screen.findByText('12:45')).toBeInTheDocument();
  });

  it('a preset fills the time, which can still be typed over', async () => {
    const { user } = renderForm();
    await user.click(screen.getByRole('button', { name: '1h' }));
    expect(timeField()).toHaveValue('1:00');
    expect(screen.getByRole('button', { name: '1h' })).toHaveAttribute('aria-pressed', 'true');
    expect(logButton()).toHaveAccessibleName('Log 1:00');
    await user.clear(timeField());
    await user.type(timeField(), '90m');
    expect(logButton()).toHaveAccessibleName('Log 1:30');
  });

  it('asks hours or minutes and logs nothing until it is answered', async () => {
    const { user } = renderForm();
    await user.type(timeField(), '15{Enter}');
    expect(screen.getByText('Is that hours or minutes?')).toBeInTheDocument();
    off(logButton());
    expect(entryPosts()).toHaveLength(0);
    await user.click(screen.getByRole('button', { name: '15 minutes' }));
    expect(logButton()).toHaveAccessibleName('Log 0:15');
    on(logButton());
  });

  it('does not log 0', async () => {
    const { user } = renderForm();
    await user.type(timeField(), '0{Enter}');
    expect(screen.getByText('Type more than 0:00 to log it.')).toBeInTheDocument();
    expect(entryPosts()).toHaveLength(0);
  });

  it('does not log on a day that has not come', async () => {
    const { user } = renderForm();
    await user.type(timeField(), '1');
    fireEvent.change(screen.getByLabelText('Date'), { target: { value: '2026-04-08' } });
    expect(screen.getByText(/a day that hasn’t come yet/)).toBeInTheDocument();
    await user.click(logButton());
    expect(entryPosts()).toHaveLength(0);
  });

  it('sends one entry for a double press', async () => {
    const { user, onClose } = renderForm();
    await user.type(timeField(), '1');
    fireEvent.click(logButton());
    fireEvent.click(logButton());
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(entryPosts()).toHaveLength(1);
  });
});

describe('LogTimeForm, an approved week', () => {
  it('blocks logging before anything is sent, and still starts a timer for today', async () => {
    server.approved.add('2026-03-30');
    const { user } = renderForm({ date: '2026-04-03' });
    await user.type(timeField(), '1');
    expect(
      await screen.findByText('The week of Mar 30 is approved, so time can’t be added to it.'),
    ).toBeInTheDocument();
    off(logButton());
    await user.type(timeField(), '{Enter}');
    expect(entryPosts()).toHaveLength(0);
    on(timerButton());
  });

  it('starts no timer when this week is the approved one', async () => {
    server.approved.add('2026-04-06');
    const { user } = renderForm();
    await screen.findByText(/The week of Apr 6 is approved/);
    off(timerButton());
    expect(timerButton()).toHaveAccessibleDescription(/is approved/);
    await user.click(timerButton());
    expect(postsTo('/me/timer/start/')).toHaveLength(0);
  });

  it('shows the server’s message when it refuses anyway, and keeps what was typed', async () => {
    server.post.mockImplementation(() => {
      // Approved between the read and the save.
      server.approved.add('2026-04-06');
      return Promise.reject(
        axiosRefusal(409, { code: 'time_week_locked', detail: 'The week is approved.' }),
      );
    });
    const { user, onClose } = renderForm();
    await user.type(timeField(), '1:15');
    await user.type(screen.getByLabelText('Note, optional'), 'Anchors');
    await user.click(logButton());
    expect(await screen.findByRole('alert')).toHaveTextContent('The week is approved.');
    expect(timeField()).toHaveValue('1:15');
    expect(screen.getByLabelText('Note, optional')).toHaveValue('Anchors');
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('LogTimeForm timers', () => {
  it('starts one with the note and not the time', async () => {
    const { user, onClose } = renderForm();
    await user.type(timeField(), '2');
    await user.type(screen.getByLabelText('Note, optional'), 'Anchors');
    await user.click(timerButton());
    await waitFor(() => expect(onClose).toHaveBeenCalledWith('timer'));
    expect(postsTo('/me/timer/start/')[0][1]).toEqual({ task: REVIEW.id, note: 'Anchors' });
    expect(entryPosts()).toHaveLength(0);
  });

  it('names the timer it would stop, and switches with one request', async () => {
    server.timer = PERMIT_TIMER;
    const { onClose } = renderForm();
    expect(await screen.findByText(/Permit submission is running/)).toHaveTextContent('0:42');
    expect(
      screen.getByText('Starting this timer stops that one and logs its 0:42.'),
    ).toBeInTheDocument();
    expect(timerButton()).toHaveAccessibleName('Switch timer');
    fireEvent.click(timerButton());
    fireEvent.click(timerButton());
    await waitFor(() => expect(onClose).toHaveBeenCalledWith('timer'));
    expect(postsTo('/me/timer/start/')).toHaveLength(1);
    expect(screen.getByText('Logged 42m on MT-T-1 · Permit submission')).toBeInTheDocument();
  });

  it('on the task being timed, shows the clock and stops and logs', async () => {
    server.timer = { ...PERMIT_TIMER, task: REVIEW.id, task_name: REVIEW.name };
    const { user, onClose } = renderForm();
    expect(await screen.findByText('0:42:00')).toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: 'Time' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Stop and log' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledWith('logged'));
    expect(postsTo('/me/timer/stop/')).toHaveLength(1);
    expect(screen.getByText(/Logged 42m/)).toBeInTheDocument();
  });
});

describe('LogTimeForm offline', () => {
  it('saves on this device, and says why there is no timer', async () => {
    goOffline();
    const { user, onClose } = renderForm();
    off(timerButton());
    expect(timerButton()).toHaveAccessibleDescription(
      /for up to 7 days\. Timers need a connection\./,
    );
    await user.click(timerButton());
    await user.type(timeField(), '1');
    expect(logButton()).toHaveAccessibleName('Save 1:00');
    await user.click(logButton());
    await waitFor(() => expect(onClose).toHaveBeenCalledWith('logged'));
    expect(server.post).not.toHaveBeenCalled();
    expect([...device.rows.values()]).toMatchObject([
      { kind: 'log_time', payload: { taskId: REVIEW.id, minutes: 60 } },
    ]);
    expect(screen.getByText(/Saved 1:00 on this device for Structural review/)).toBeInTheDocument();
  });

  it('queues a changed date with the day the entry came from (#3358)', async () => {
    goOffline();
    const entry = { id: 'e1', minutes: 60, date: '2026-04-06', note: '', baseVersion: 3 };
    const { user } = renderForm({ entry });
    fireEvent.change(screen.getByLabelText('Date'), { target: { value: '2026-04-03' } });
    await user.click(logButton());
    await waitFor(() =>
      expect([...device.rows.values()]).toMatchObject([
        {
          kind: 'edit_time',
          payload: {
            entryDate: '2026-04-03',
            fromDate: '2026-04-06',
            changes: { entry_date: '2026-04-03' },
          },
        },
      ]),
    );
  });

  it('claims no totals for a week it has no saved copy of (#3358)', async () => {
    goOffline();
    server.get.mockImplementation(() => Promise.reject(new AxiosError('Network Error')));
    const { client } = renderForm();
    await waitFor(() =>
      expect(client.getQueryState(weekTimesheetKey('2026-04-06'))?.status).toBe('error'),
    );
    // The saved copy is looked for after the read fails.
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(screen.queryByText(/· week/)).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open timesheet' })).toBeInTheDocument();
  });
});

describe('after logging', () => {
  async function logAnHour() {
    const view = renderForm();
    await view.user.type(timeField(), '1{Enter}');
    await screen.findByText('Logged 1:00 to Structural review');
    view.rerender(<p>Another page</p>);
    return view;
  }
  const createdId = () => (entryPosts()[0][1] as { id: string }).id;

  it('undoes it', async () => {
    const { user } = await logAnHour();
    await user.click(screen.getByRole('button', { name: /Undo logging 1:00/ }));
    await waitFor(() => expect(server.delete).toHaveBeenCalledTimes(1));
    expect(server.delete.mock.calls[0][0]).toBe(`/me/time-entries/${createdId()}/`);
  });

  it('opens it to change, from wherever the person is, and sends only what changed', async () => {
    const { user } = await logAnHour();
    await user.click(screen.getByRole('button', { name: 'Edit' }));
    const dialog = screen.getByRole('dialog', { name: 'Change time' });
    expect(timeField()).toHaveValue('1:00');
    expect(within(dialog).queryByRole('button', { name: /timer/ })).not.toBeInTheDocument();
    await user.clear(timeField());
    await user.type(timeField(), '1:30{Enter}');
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    expect(server.patch.mock.calls[0].slice(0, 2)).toEqual([
      `/me/time-entries/${createdId()}/`,
      { minutes: 90 },
    ]);
    expect(screen.getByText('Changed to 1:30 on Structural review')).toBeInTheDocument();
  });

  it('says a refusal that comes back after the form was closed', async () => {
    let refuse: (error: unknown) => void = () => undefined;
    server.post.mockImplementation(() => new Promise((_, reject) => (refuse = reject)));
    const { user, rerender } = renderForm();
    await user.type(timeField(), '1{Enter}');
    await waitFor(() => expect(entryPosts()).toHaveLength(1));
    rerender(<p>Another page</p>);
    act(() => refuse(axiosRefusal(403, { detail: 'This project is archived.' })));
    expect(await screen.findByText('This project is archived.')).toBeInTheDocument();
  });
});
