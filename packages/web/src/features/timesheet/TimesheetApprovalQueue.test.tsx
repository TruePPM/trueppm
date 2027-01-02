import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AxiosError, type AxiosResponse } from 'axios';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TimesheetReportRow, TimesheetReportWeek } from '@/api/types';
import { TimesheetApprovalQueue } from './TimesheetApprovalQueue';
import { addDaysIso, localTodayIso, mondayOf } from './weekModel';
import { expectNoAxeViolations } from '@/test/a11y';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/api/client', () => ({ apiClient: api }));
vi.mock('@/components/Toast', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/Toast')>()),
  toast: { error: vi.fn(), success: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

const WEEK = mondayOf(localTodayIso());
const person = (id: number, name: string) => ({
  id,
  username: name.toLowerCase().replace(' ', '-'),
  name,
});

function row(
  id: number,
  name: string,
  status: TimesheetReportRow['status'],
  minutes: number | null,
): TimesheetReportRow {
  return {
    user: person(id, name),
    week_start: WEEK,
    status,
    submitted_at: status === 'draft' ? null : '2026-06-16T10:00:00Z',
    week_minutes: minutes,
    logged_minutes: minutes,
    external_minutes: minutes === null ? null : 0,
    may_double_count: minutes === null ? null : false,
    planned_minutes: null,
    planned_includes_estimate: status === 'draft' ? null : false,
    changed_after_submit: status === 'draft' ? null : false,
    projects: [],
  };
}

function week(
  id: number,
  name: string,
  status: TimesheetReportWeek['status'],
  entries: Array<[number, 'task' | 'pto']>,
): TimesheetReportWeek {
  return {
    user: person(id, name),
    week_start: WEEK,
    status,
    submitted_at: '2026-06-16T10:00:00Z',
    reviewed_at: null,
    return_reason: '',
    week_minutes: entries.reduce((s, [m]) => s + m, 0),
    logged_minutes: entries.reduce((s, [m]) => s + m, 0),
    external_minutes: 0,
    external_time: [],
    entries: entries.map(([minutes, category], i) => ({
      id: `e${id}-${i}`,
      entry_date: WEEK,
      minutes,
      category,
      restricted: false,
      task: 't',
      task_name: 'T',
      project: 'p',
      project_name: 'P',
      note: '',
    })),
    changes_after_submit: [],
  };
}

const rows = [
  row(1, 'Ada Lovelace', 'submitted', 720),
  row(2, 'Grace Hopper', 'submitted', 480),
  row(3, 'Alan Turing', 'draft', null),
];
const weeks: Record<number, TimesheetReportWeek> = {
  1: week(1, 'Ada Lovelace', 'submitted', [
    [660, 'task'],
    [60, 'pto'],
  ]),
  2: week(2, 'Grace Hopper', 'submitted', [[480, 'task']]),
};

function httpError(status: number, data: unknown): AxiosError {
  const err = new AxiosError(`Request failed with status code ${status}`);
  err.response = { status, data } as AxiosResponse;
  return err;
}

function renderQueue() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <TimesheetApprovalQueue />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  api.get.mockImplementation((url: string) => {
    if (url === '/me/reports/') return Promise.resolve({ data: { results: rows } });
    const m = /reports\/(\d+)\/timesheets/.exec(url);
    return Promise.resolve({ data: weeks[Number(m?.[1])] });
  });
});

describe('TimesheetApprovalQueue', () => {
  it('lists reports with logged, non-project, check and a glyph-and-word state chip', async () => {
    renderQueue();
    const ada = await screen.findByTestId('queue-row-1');
    await waitFor(() => expect(ada).toHaveTextContent('Check'));
    expect(ada).toHaveTextContent('Ada Lovelace');
    expect(ada).toHaveTextContent('12:00');
    expect(ada).toHaveTextContent('Submitted');
    expect(screen.getByTestId('queue-row-2')).not.toHaveTextContent('Check');
    // A draft week is the person's own: no time shown, neutral "Not submitted".
    expect(screen.getByTestId('queue-row-3')).toHaveTextContent('Not submitted');
  });

  it('keeps Return disabled until a reason is typed, then posts it', async () => {
    api.post.mockResolvedValue({
      data: { ...weeks[1], status: 'returned', return_reason: 'Check Monday.' },
    });
    renderQueue();
    fireEvent.click(await screen.findByTestId('queue-row-1'));
    fireEvent.click(await screen.findByRole('button', { name: 'Return with reason' }));
    const dialog = screen.getByRole('dialog');
    await expectNoAxeViolations();
    const confirm = within(dialog).getByRole('button', { name: 'Return week' });
    expect(confirm).toBeDisabled();
    fireEvent.change(within(dialog).getByLabelText(/Reason/), { target: { value: '   ' } });
    expect(confirm).toBeDisabled();
    fireEvent.change(within(dialog).getByLabelText(/Reason/), {
      target: { value: 'Check Monday.' },
    });
    expect(confirm).toBeEnabled();
    fireEvent.click(confirm);
    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith(`/me/reports/1/timesheets/${WEEK}/return/`, {
        reason: 'Check Monday.',
      }),
    );
  });

  it('approves one week at a time and offers no bulk approve', async () => {
    api.post.mockResolvedValue({ data: { ...weeks[2], status: 'approved' } });
    renderQueue();
    expect(screen.queryByRole('button', { name: /approve all/i })).not.toBeInTheDocument();
    fireEvent.click(await screen.findByTestId('queue-row-2'));
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith(`/me/reports/2/timesheets/${WEEK}/approve/`),
    );
  });

  it('shows the day total over 10h as a diamond-marked, outlined cell in the detail', async () => {
    renderQueue();
    fireEvent.click(await screen.findByTestId('queue-row-1'));
    const flagged = await screen.findByLabelText(/over 10 hours: check/);
    expect(flagged).toHaveAttribute('data-flagged', 'true');
    expect(flagged).toHaveTextContent('◆');
  });

  it('says so when the week changed since submit (409) instead of failing silently', async () => {
    api.post.mockRejectedValue({
      isAxiosError: true,
      response: {
        status: 409,
        data: { detail: 'Entries changed after submit.', code: 'timesheet_changed_since_submit' },
      },
    });
    renderQueue();
    fireEvent.click(await screen.findByTestId('queue-row-2'));
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Entries changed after submit.');
    // The week is still reviewable: Approve stays offered and is no longer pending.
    expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Return with reason' })).toBeEnabled();
  });

  it('closes the Return dialog and shows the message when Return gets a 409', async () => {
    api.post.mockRejectedValue({
      isAxiosError: true,
      response: {
        status: 409,
        data: { detail: 'Entries changed after submit.', code: 'timesheet_changed_since_submit' },
      },
    });
    renderQueue();
    fireEvent.click(await screen.findByTestId('queue-row-2'));
    fireEvent.click(await screen.findByRole('button', { name: 'Return with reason' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/Reason/), {
      target: { value: 'Check Monday.' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Return week' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Entries changed after submit.');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  // jsdom computes no layout, so the touch target is asserted on the class that carries it;
  // the rendered size at a phone viewport is checked in e2e/timesheet-review.spec.ts.
  it('gives each queue row one figures line and the review controls 52px on a phone', async () => {
    renderQueue();
    const ada = await screen.findByTestId('queue-row-1');
    await waitFor(() => expect(ada).toHaveTextContent('Check'));
    expect(ada).toHaveTextContent('12:00 logged · planned hours not available · Non-project 1:00');
    fireEvent.click(ada);
    for (const name of ['Approve', 'Return with reason', 'Export week (CSV)']) {
      expect(await screen.findByRole('button', { name })).toHaveClass('max-md:min-h-[52px]');
    }
  });

  it('shows an empty state for someone nobody reports to, and an error with Retry', async () => {
    api.get.mockResolvedValueOnce({ data: { results: [] } });
    const { unmount } = renderQueue();
    expect(await screen.findByText('No one reports to you')).toBeInTheDocument();
    unmount();
    api.get.mockRejectedValueOnce(new Error('boom'));
    renderQueue();
    expect(await screen.findByText(/couldn.t load your reports/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('shows an error with Retry, not a skeleton, when a report week 404s', async () => {
    let fail = true;
    api.get.mockImplementation((url: string) => {
      if (url === '/me/reports/') return Promise.resolve({ data: { results: rows } });
      const m = /reports\/(\d+)\/timesheets/.exec(url);
      if (fail && m?.[1] === '2') return Promise.reject(httpError(404, {}));
      return Promise.resolve({ data: weeks[Number(m?.[1])] });
    });
    renderQueue();
    fireEvent.click(await screen.findByTestId('queue-row-2'));
    expect(await screen.findByText(/couldn.t load grace hopper.s week/i)).toBeInTheDocument();
    expect(screen.queryByText('Loading week…')).not.toBeInTheDocument();
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('button', { name: 'Approve' })).toBeInTheDocument();
  });

  it('re-reads the queue on a 409 so the row stops saying Submitted and Approve goes away', async () => {
    let decided = false;
    api.get.mockImplementation((url: string) => {
      if (url === '/me/reports/') {
        return Promise.resolve({
          data: {
            results: rows.map((r) =>
              decided && r.user.id === 2 ? { ...r, status: 'approved' } : r,
            ),
          },
        });
      }
      const m = /reports\/(\d+)\/timesheets/.exec(url);
      const w = weeks[Number(m?.[1])];
      return Promise.resolve({
        data: decided && m?.[1] === '2' ? { ...w, status: 'approved' } : w,
      });
    });
    api.post.mockImplementation(() => {
      decided = true;
      return Promise.reject(httpError(409, { detail: 'Already approved.' }));
    });
    renderQueue();
    fireEvent.click(await screen.findByTestId('queue-row-2'));
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Already approved.');
    await waitFor(() => expect(screen.getByTestId('queue-row-2')).toHaveTextContent('Approved'));
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
  });

  it('moves focus to the detail heading after Approve and after Return, not <body>', async () => {
    api.post.mockImplementation((url: string) => {
      const status = url.endsWith('/approve/') ? 'approved' : 'returned';
      const id = /reports\/(\d+)\//.exec(url)?.[1];
      return Promise.resolve({ data: { ...weeks[Number(id)], status } });
    });
    renderQueue();
    fireEvent.click(await screen.findByTestId('queue-row-2'));
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument(),
    );
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Grace Hopper' }));

    fireEvent.click(screen.getByTestId('queue-row-1'));
    fireEvent.click(await screen.findByRole('button', { name: 'Return with reason' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/Reason/), {
      target: { value: 'Check Monday.' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Return week' }));
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Return with reason' })).not.toBeInTheDocument(),
    );
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Ada Lovelace' })),
    );
  });

  describe('planned beside logged, Jira apart (AC4.19)', () => {
    const line = (over: Partial<TimesheetReportRow['projects'][number]>) => ({
      kind: 'project',
      project: 'p',
      name: 'Riverside',
      planned_minutes: 1920,
      logged_minutes: 1680,
      external_minutes: 0,
      may_double_count: false,
      ...over,
    });
    const jonRow: TimesheetReportRow = {
      ...row(1, 'Jon Bell', 'submitted', 2760),
      logged_minutes: 2220,
      external_minutes: 540,
      may_double_count: true,
      changed_after_submit: true,
      planned_minutes: 1920,
      projects: [
        line({ external_minutes: 420, may_double_count: true }),
        line({
          kind: 'other_projects',
          project: null,
          name: null,
          planned_minutes: 0,
          logged_minutes: 540,
        }),
        line({
          kind: 'external_unmatched',
          project: null,
          name: null,
          planned_minutes: 0,
          logged_minutes: 0,
          external_minutes: 120,
        }),
      ],
    };
    const side = (minutes: number, note: string | null = '') => ({
      minutes,
      entry_date: WEEK,
      note,
      category: 'task' as const,
    });
    const change = (over: Partial<TimesheetReportWeek['changes_after_submit'][number]>) => ({
      id: 'c1',
      entry: 'e1',
      kind: 'edited' as const,
      at: '2026-06-17T10:00:00Z',
      restricted: false,
      task: 't',
      task_name: 'Facade mockup',
      project: 'p',
      project_name: 'Riverside',
      moved: null,
      old: side(60),
      new: side(120),
      written_by: 'person' as const,
      after_first_submit: true,
      note_withheld: false,
      ...over,
    });
    const jonWeek: TimesheetReportWeek = {
      ...week(1, 'Jon Bell', 'submitted', [[540, 'task']]),
      week_minutes: 2760,
      logged_minutes: 2220,
      external_minutes: 540,
      external_time: [
        {
          source: 'jira',
          entry_date: WEEK,
          minutes: 90,
          restricted: false,
          task: 't',
          task_name: 'Anchor spec',
          project: 'p',
          project_name: 'Riverside',
          may_double_count: true,
        },
        {
          source: 'jira',
          entry_date: WEEK,
          minutes: 120,
          restricted: false,
          task: null,
          task_name: null,
          project: null,
          project_name: null,
          may_double_count: false,
        },
      ],
      changes_after_submit: [
        change({}),
        change({
          id: 'c2',
          kind: 'deleted',
          restricted: true,
          task_name: null,
          project_name: null,
          new: null,
          old: side(45, null),
          written_by: 'token',
          note_withheld: true,
        }),
      ],
    };

    beforeEach(() => {
      api.get.mockImplementation((url: string) => {
        if (url === '/me/reports/')
          return Promise.resolve({ data: { results: [jonRow, rows[2]] } });
        return Promise.resolve({ data: jonWeek });
      });
    });

    it('shows the total against the plan with the Jira part named, and nothing for a draft', async () => {
      renderQueue();
      const jon = await screen.findByTestId('queue-row-1');
      expect(jon).toHaveTextContent('46:00 of 32:00 planned · 37:00 logged here · 9:00 in Jira');
      expect(jon).toHaveTextContent('May count the same work twice');
      expect(jon).toHaveTextContent('Changed after submit');
      expect(screen.getByTestId('queue-row-3')).toHaveTextContent(/^Alan Turing●Not submitted$/);
    });

    it('opens to the split by project, the Jira time and the changes', async () => {
      renderQueue();
      fireEvent.click(await screen.findByTestId('queue-row-1'));
      const split = await screen.findByRole('table', { name: 'Jon Bell by project' });
      expect(within(split).getByRole('columnheader', { name: 'In Jira' })).toBeInTheDocument();
      expect(within(split).getByRole('row', { name: /Riverside/ })).toHaveTextContent(
        /May count the same work twice32:0028:007:00/,
      );
      expect(within(split).getByRole('row', { name: /Other projects/ })).toHaveTextContent(
        '0:009:00—',
      );
      expect(within(split).getByRole('row', { name: /Jira, no matching task/ })).toHaveTextContent(
        '2:00',
      );

      const jira = screen.getByRole('list', { name: 'Time from Jira' });
      const [matched, unmatched] = within(jira).getAllByRole('listitem');
      expect(matched).toHaveTextContent('Anchor spec · Riverside1:30 in Jira');
      expect(matched).toHaveTextContent('May count the same work twice');
      expect(unmatched).toHaveTextContent('No matching task2:00 in Jira');
      expect(unmatched).not.toHaveTextContent('twice');

      // 9h logged plus 3h30 in Jira on Monday: the day total and its check count both.
      expect(screen.getByLabelText(/12:30, over 10 hours: check/)).toBeInTheDocument();
      expect(screen.getByTestId('review-detail')).toHaveTextContent(
        '46:00 in all: 37:00 logged here and 9:00 in Jira',
      );

      const changes = screen.getByRole('list', { name: 'Changed after it was first submitted' });
      const [edited, deleted] = within(changes).getAllByRole('listitem');
      expect(edited).toHaveTextContent('Facade mockup · Riverside');
      expect(edited).toHaveTextContent('Time 1:00 → 2:00');
      expect(deleted).toHaveTextContent('A project you can’t open');
      expect(deleted).toHaveTextContent(/Deleted: 0:45 on/);
      expect(deleted).toHaveTextContent('by an API or agent token · Note not shown');
      await expectNoAxeViolations();
    });
  });

  describe('CSV exports', () => {
    function watchDownloads() {
      const names: string[] = [];
      const spies = [
        vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:csv'),
        vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {}),
        vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
          this: HTMLAnchorElement,
        ) {
          names.push(this.download);
        }),
      ];
      return { names, restore: () => spies.forEach((spy) => spy.mockRestore()) };
    }

    function serve(exportResponse: () => Promise<unknown>) {
      api.get.mockImplementation((url: string) => {
        if (url.endsWith('/export/')) return exportResponse();
        if (url === '/me/reports/') return Promise.resolve({ data: { results: rows } });
        const m = /reports\/(\d+)\/timesheets/.exec(url);
        return Promise.resolve({ data: weeks[Number(m?.[1])] });
      });
    }
    const csv = () => Promise.resolve({ data: new Blob(['person,week_start']) });

    it('downloads up to 13 weeks and refuses a longer range before asking', async () => {
      serve(csv);
      const downloads = watchDownloads();
      renderQueue();
      fireEvent.click(await screen.findByRole('button', { name: 'Export CSV' }));
      const dialog = screen.getByRole('dialog');
      const from = within(dialog).getByLabelText('From');
      const to = within(dialog).getByLabelText('To');
      expect(from).toHaveValue(addDaysIso(WEEK, -21));
      expect(within(dialog).getByRole('status')).toHaveTextContent('4 whole weeks');

      fireEvent.change(from, { target: { value: addDaysIso(WEEK, -7 * 13) } });
      expect(within(dialog).getByRole('status')).toHaveTextContent('This range covers 14.');
      expect(within(dialog).getByRole('button', { name: 'Download CSV' })).toBeDisabled();

      fireEvent.change(from, { target: { value: addDaysIso(WEEK, -7 * 12) } });
      expect(within(dialog).getByRole('status')).toHaveTextContent('13 whole weeks');
      await expectNoAxeViolations();
      fireEvent.click(within(dialog).getByRole('button', { name: 'Download CSV' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
      expect(api.get).toHaveBeenCalledWith(
        '/me/reports/export/',
        expect.objectContaining({
          params: { start: addDaysIso(WEEK, -7 * 12), end: (to as HTMLInputElement).value },
          responseType: 'blob',
        }),
      );
      expect(downloads.names).toEqual([`timesheets-${addDaysIso(WEEK, -7 * 12)}-to-${WEEK}.csv`]);
      downloads.restore();
    });

    it('reads the refusal out of the blob and keeps the dialog open', async () => {
      serve(() =>
        Promise.reject(
          httpError(
            400,
            new Blob([JSON.stringify({ end: ['An export covers at most 13 weeks.'] })]),
          ),
        ),
      );
      renderQueue();
      fireEvent.click(await screen.findByRole('button', { name: 'Export CSV' }));
      fireEvent.click(screen.getByRole('button', { name: 'Download CSV' }));
      expect(await screen.findByRole('alert')).toHaveTextContent(
        'An export covers at most 13 weeks.',
      );
      expect(screen.getByRole('dialog')).toBeInTheDocument();
    });

    it('downloads one report’s week, and says so when it cannot', async () => {
      serve(csv);
      const downloads = watchDownloads();
      renderQueue();
      fireEvent.click(await screen.findByTestId('queue-row-2'));
      fireEvent.click(await screen.findByRole('button', { name: 'Export week (CSV)' }));
      await waitFor(() => expect(downloads.names).toHaveLength(1));
      expect(downloads.names[0]).toBe(`timesheet-grace-hopper-${WEEK}.csv`);
      expect(api.get).toHaveBeenCalledWith(
        `/me/reports/2/timesheets/${WEEK}/export/`,
        expect.objectContaining({ responseType: 'blob' }),
      );
      downloads.restore();

      serve(() => Promise.reject(httpError(404, {})));
      fireEvent.click(await screen.findByRole('button', { name: 'Export week (CSV)' }));
      expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t export this week.');
    });
  });
});
