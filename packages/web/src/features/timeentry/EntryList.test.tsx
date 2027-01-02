import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AxiosError } from 'axios';
import { useRef, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from '@/components/Toast';
import { buildRows, cellAt, type WeeklyEntry } from '@/features/timesheet/weekModel';
import { useWeekTimesheet } from '@/hooks/useWeekTimesheet';
import { setOutboxOwner, useOutboxStore } from '@/lib/pwa/outbox';
import { EntryList } from './EntryList';
import { goOffline, renderLogTime, setUpLogTime, tearDownLogTime } from './logTimeTestKit';
import { server, TODAY } from './logTimeTestServer';

vi.mock('@/api/client', async () => {
  const { server: fake } = await import('./logTimeTestServer');
  return {
    apiClient: { get: fake.get, post: fake.post, patch: fake.patch, delete: fake.delete },
  };
});
// The clock times as the server sent them, so the test does not depend on the runner's zone.
vi.mock('@/hooks/useUserDateFormat', () => ({
  useUserDateFormat: () => ({
    formatInstantTime: (iso: string) => iso.slice(11, 16).replace(/^0/, ''),
  }),
}));

const MONDAY = '2026-04-06';

const BASE = {
  task: 'task-review',
  task_short_id: '00000002',
  task_name: 'Structural review',
  project: 'proj-mt',
  project_code: 'MT',
  project_name: 'Meridian Tower',
  entry_date: TODAY,
  category: 'task' as const,
  server_version: 3,
};

/** Ran 7:30 to 8:35, then typed over with 1:15. */
const TIMER: WeeklyEntry = {
  ...BASE,
  id: 'e-timer',
  minutes: 75,
  note: 'Checked load tables',
  source: 'timer',
  created_at: '2026-04-07T08:35:00Z',
  edited_at: '2026-04-07T09:00:00Z',
  written_by: 'person',
  original: {
    minutes: 65,
    entry_date: TODAY,
    note: 'Checked load tables',
    note_withheld: false,
  },
};
const HAND: WeeklyEntry = {
  ...BASE,
  id: 'e-hand',
  minutes: 45,
  note: '',
  source: 'manual',
  written_by: 'person',
  created_at: '2026-04-07T10:00:00Z',
};

let store: WeeklyEntry[] = [];
let timerLimit: number | undefined = 600;
const idIn = (url: string) => url.split('/')[3];

beforeEach(() => {
  setUpLogTime();
  // The queue's store outlives a test; reset it while nothing is mounted to re-render.
  useOutboxStore.setState({ entries: [] });
  setOutboxOwner(null);
  store = [TIMER, HAND];
  timerLimit = 600;
  const fallback = server.get.getMockImplementation() as (
    url: string,
    config?: { params?: Record<string, string> },
  ) => Promise<unknown>;
  server.get.mockImplementation((url: string, config?: { params?: Record<string, string> }) =>
    url === '/me/time-entries/'
      ? Promise.resolve({
          data: {
            results: store,
            totals: { by_day: {}, by_cell: {}, today_minutes: 0, week_minutes: 0 },
            submission: { week_start: config?.params?.start, submitted: false, submitted_at: null },
            timer_max_minutes: timerLimit,
          },
        })
      : fallback(url, config),
  );
  server.patch.mockImplementation((url: string, changes: Partial<WeeklyEntry>) => {
    store = store.map((e) => (e.id === idIn(url) ? { ...e, ...changes } : e));
    return Promise.resolve({ data: store.find((e) => e.id === idIn(url)) });
  });
  server.delete.mockImplementation((url: string) => {
    store = store.filter((e) => e.id !== idIn(url));
    return Promise.resolve({ data: undefined });
  });
});
afterEach(tearDownLogTime);

function Cell({ locked, onClose }: { locked?: 'submitted' | 'approved'; onClose: () => void }) {
  const { data } = useWeekTimesheet(MONDAY);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(true);
  const row = buildRows(data?.results ?? [])[0];
  return (
    <>
      <button ref={anchorRef} type="button">
        cell
      </button>
      {open && row && (
        <EntryList
          meta={row}
          date={TODAY}
          entries={cellAt(row, TODAY).entries}
          locked={locked}
          canAdd
          timerLimit={data?.timer_max_minutes}
          anchorRef={anchorRef}
          onClose={() => {
            setOpen(false);
            onClose();
          }}
        />
      )}
    </>
  );
}

const dialog = () => screen.getByRole('dialog', { name: 'Structural review' });
const rows = () => within(dialog()).getAllByRole('listitem');
const field = (n: number) => within(dialog()).getByRole('textbox', { name: `Time of entry ${n}` });
const summary = () => within(dialog()).getByRole('status');

async function open(locked?: 'submitted' | 'approved') {
  const user = userEvent.setup();
  const onClose = vi.fn();
  renderLogTime(<Cell locked={locked} onClose={onClose} />);
  await screen.findByRole('dialog', { name: 'Structural review' });
  return { user, onClose };
}

async function retype(user: ReturnType<typeof userEvent.setup>, n: number, text: string) {
  await user.clear(field(n));
  await user.type(field(n), text);
}

const patched = (id: string, changes: Record<string, unknown>) =>
  waitFor(() =>
    expect(server.patch).toHaveBeenCalledExactlyOnceWith(
      `/me/time-entries/${id}/`,
      changes,
      expect.anything(),
    ),
  );

describe('EntryList', () => {
  it('says where each entry came from and what it was before (AC4.14)', async () => {
    await open();
    expect(summary()).toHaveTextContent('Tue, Apr 7 · 2 entries · 2:00');
    expect(rows()[0]).toHaveTextContent('Checked load tables');
    expect(rows()[0]).toHaveTextContent('Timer · 7:30 to 8:35 · edited, was 1:05');
    expect(rows()[1]).toHaveTextContent('No note');
    expect(rows()[1]).toHaveTextContent('Logged by hand');
    expect(rows()[1]).not.toHaveTextContent('edited');
  });

  it.each([
    ['a lower server limit cut it', 480, { minutes: 480, original: null, edited_at: null }],
    ['the server does not say its limit', undefined, { original: null, edited_at: null }],
  ])('shows no clock times when %s (AC4.14)', async (_when, limit, over) => {
    timerLimit = limit;
    store = [{ ...TIMER, ...over }, HAND];
    await open();
    expect(rows()[0]).toHaveTextContent('Timer');
    expect(rows()[0]).not.toHaveTextContent(/\d to \d/);
  });

  it.each([
    ['it ran to the limit', { minutes: 600, original: null, edited_at: null }],
    [
      'it was cut short days after it started',
      { created_at: '2026-04-10T09:00:00Z', original: null, edited_at: null },
    ],
  ])('shows no clock times for a timer entry when %s', async (_when, over) => {
    store = [{ ...TIMER, ...over }, HAND];
    await open();
    expect(rows()[0]).toHaveTextContent('Timer');
    expect(rows()[0]).not.toHaveTextContent(/\d to \d/);
  });

  it('does not say a token’s entry was logged by hand', async () => {
    store = [TIMER, { ...HAND, written_by: 'token', written_by_token_name: 'CI bot' }];
    await open();
    expect(rows()[1]).toHaveTextContent('Logged by the API token “CI bot”');
    expect(rows()[1]).not.toHaveTextContent('by hand');
  });

  it('saves a new time on Enter, once, and updates the total', async () => {
    const { user } = await open();
    await retype(user, 2, '1:00{Enter}');
    await patched('e-hand', { minutes: 60 });
    await waitFor(() => expect(summary()).toHaveTextContent('2 entries · 2:15'));
    await user.tab();
    expect(server.patch).toHaveBeenCalledTimes(1);
  });

  it('saves nothing for 15 until hours or minutes is picked (AC4.4)', async () => {
    const { user } = await open();
    await retype(user, 2, '15{Enter}');
    expect(server.patch).not.toHaveBeenCalled();
    await user.click(within(dialog()).getByRole('button', { name: '15 minutes' }));
    await patched('e-hand', { minutes: 15 });
  });

  it('saves what was typed when the list is dismissed by a press outside', async () => {
    const { user, onClose } = await open();
    await retype(user, 2, '1:00');
    await user.click(document.body);
    expect(onClose).toHaveBeenCalled();
    await patched('e-hand', { minutes: 60 });
  });

  it('says a number left without its unit was not saved when the list closes', async () => {
    const info = vi.spyOn(toast, 'info');
    const { user, onClose } = await open();
    await retype(user, 2, '15');
    await user.click(document.body);
    expect(onClose).toHaveBeenCalled();
    await waitFor(() =>
      expect(info).toHaveBeenCalledWith(
        'Time of entry 2 wasn’t saved: hours or minutes weren’t chosen.',
      ),
    );
    expect(server.patch).not.toHaveBeenCalled();
    info.mockRestore();
  });

  it('takes back typed text on Escape, and closes on the next one', async () => {
    const { user, onClose } = await open();
    await retype(user, 2, '9');
    await user.keyboard('{Escape}');
    expect(field(2)).toHaveValue('0:45');
    expect(onClose).not.toHaveBeenCalled();
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalled();
    expect(server.patch).not.toHaveBeenCalled();
  });

  it('deletes an entry and moves focus to the next one', async () => {
    const { user } = await open();
    await user.click(within(dialog()).getByRole('button', { name: 'Delete entry 1, 1:15' }));
    await waitFor(() =>
      expect(server.delete).toHaveBeenCalledExactlyOnceWith(
        '/me/time-entries/e-timer/',
        expect.anything(),
      ),
    );
    await waitFor(() => expect(summary()).toHaveTextContent('1 entry · 0:45'));
    expect(field(1)).toHaveValue('0:45');
    expect(field(1)).toHaveFocus();
  });

  it('deletes an entry typed down to 0, and keeps one left blank', async () => {
    const { user } = await open();
    await retype(user, 2, '{Enter}');
    expect(server.delete).not.toHaveBeenCalled();
    expect(field(2)).toHaveValue('0:45');
    await retype(user, 2, '0{Enter}');
    await waitFor(() => expect(rows()).toHaveLength(1));
    expect(server.delete).toHaveBeenCalledTimes(1);
  });

  it('keeps the saved time and shows the server’s reason when a change is refused', async () => {
    server.patch.mockRejectedValueOnce(
      new AxiosError('refused', '400', undefined, undefined, {
        status: 400,
        data: { minutes: ['That is more than this task allows.'] },
      } as never),
    );
    const { user } = await open();
    await retype(user, 2, '1:00{Enter}');
    expect(await within(dialog()).findByRole('alert')).toHaveTextContent(
      'That is more than this task allows.',
    );
    await user.tab();
    expect(field(2)).toHaveValue('0:45');
  });

  it('keeps a change made offline on the device and says it is waiting', async () => {
    const { user } = await open();
    // The shell's replayer names the queue's owner; nothing queued is shown before that.
    setOutboxOwner('7');
    goOffline();
    await retype(user, 2, '1:00{Enter}');
    await waitFor(() => expect(rows()[1]).toHaveTextContent('Waiting to sync'));
    expect(server.patch).not.toHaveBeenCalled();
    expect(summary()).toHaveTextContent('2:15');
  });

  it('queues both ways of deleting with the time each entry held (#3358)', async () => {
    const { user } = await open();
    setOutboxOwner('7');
    goOffline();
    await user.click(within(dialog()).getByRole('button', { name: 'Delete entry 1, 1:15' }));
    await waitFor(() => expect(rows()).toHaveLength(1));
    await retype(user, 1, '0{Enter}');
    await waitFor(() =>
      expect(useOutboxStore.getState().entries.map((e) => e.payload)).toMatchObject([
        { entryId: 'e-timer', minutes: 75, taskName: 'Structural review' },
        { minutes: 45, taskName: 'Structural review' },
      ]),
    );
  });

  it.each([
    ['submitted', 'Withdraw it to change these.'],
    ['approved', 'This week is approved and read-only.'],
  ] as const)('is read-only in a %s week (AC4.9)', async (locked, why) => {
    await open(locked);
    expect(dialog()).toHaveTextContent(why);
    expect(rows()[0]).toHaveTextContent('1:15');
    expect(rows()[0]).toHaveTextContent('edited, was 1:05');
    expect(within(dialog()).queryByRole('textbox')).not.toBeInTheDocument();
    expect(
      within(dialog()).queryByRole('button', { name: /Delete|Add time|Edit note/ }),
    ).not.toBeInTheDocument();
  });

  it('shows a Jira worklog in the cell as read-only', async () => {
    store = [
      {
        ...BASE,
        id: 'j1',
        minutes: 90,
        note: '',
        source: 'jira',
        read_only: true,
        created_at: '2026-04-07T09:00:00Z',
        external: { key: 'MT-118', title: 'Anchor spec', title_withheld: false, url: '' },
      },
      HAND,
    ];
    await open();
    expect(rows()[0]).toHaveTextContent('MT-118 Anchor spec');
    expect(rows()[0]).toHaveTextContent('In Jira');
    expect(within(rows()[0]).queryByRole('textbox')).not.toBeInTheDocument();
    expect(within(rows()[0]).queryByRole('button')).not.toBeInTheDocument();
    expect(field(2)).toHaveValue('0:45');
  });

  it('opens the log time form to add time to the day, then comes back to the list', async () => {
    const { user } = await open();
    await user.click(within(dialog()).getByRole('button', { name: 'Add time to this day' }));
    const form = screen.getByRole('dialog', { name: 'Log time' });
    expect(within(form).getByLabelText('Date')).toHaveValue(TODAY);
    expect(within(form).getByText('Structural review')).toBeInTheDocument();
    await user.click(within(form).getByRole('button', { name: 'Close' }));
    expect(dialog()).toBeInTheDocument();
  });

  it('opens the entry in the form to change its note or date', async () => {
    const { user } = await open();
    await user.click(
      within(dialog()).getByRole('button', { name: /Edit note or date of entry 1/ }),
    );
    const form = screen.getByRole('dialog', { name: 'Change time' });
    expect(within(form).getByRole('textbox', { name: 'Time' })).toHaveValue('1:15');
    expect(within(form).getByRole('textbox', { name: 'Note, optional' })).toHaveValue(
      'Checked load tables',
    );
  });
});
