import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AxiosError, type AxiosResponse } from 'axios';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TimesheetReportRow, TimesheetReportWeek } from '@/api/types';
import { TimesheetApprovalQueue } from './TimesheetApprovalQueue';
import { localTodayIso, mondayOf } from './weekModel';
import { expectNoAxeViolations } from '@/test/a11y';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/api/client', () => ({ apiClient: api }));
vi.mock('@/components/Toast', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/Toast')>()),
  toast: { error: vi.fn(), success: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

const WEEK = mondayOf(localTodayIso());
const person = (id: number, name: string) => ({ id, username: name.toLowerCase(), name });

function row(id: number, name: string, status: TimesheetReportRow['status'], minutes: number | null): TimesheetReportRow {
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

function week(id: number, name: string, status: TimesheetReportWeek['status'], entries: Array<[number, 'task' | 'pto']>): TimesheetReportWeek {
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
  1: week(1, 'Ada Lovelace', 'submitted', [[660, 'task'], [60, 'pto']]),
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
    api.post.mockResolvedValue({ data: { ...weeks[1], status: 'returned', return_reason: 'Check Monday.' } });
    renderQueue();
    fireEvent.click(await screen.findByTestId('queue-row-1'));
    fireEvent.click(await screen.findByRole('button', { name: 'Return with reason' }));
    const dialog = screen.getByRole('dialog');
    await expectNoAxeViolations();
    const confirm = within(dialog).getByRole('button', { name: 'Return week' });
    expect(confirm).toBeDisabled();
    fireEvent.change(within(dialog).getByLabelText(/Reason/), { target: { value: '   ' } });
    expect(confirm).toBeDisabled();
    fireEvent.change(within(dialog).getByLabelText(/Reason/), { target: { value: 'Check Monday.' } });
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
      response: { status: 409, data: { detail: 'Entries changed after submit.', code: 'timesheet_changed_since_submit' } },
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
      response: { status: 409, data: { detail: 'Entries changed after submit.', code: 'timesheet_changed_since_submit' } },
    });
    renderQueue();
    fireEvent.click(await screen.findByTestId('queue-row-2'));
    fireEvent.click(await screen.findByRole('button', { name: 'Return with reason' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/Reason/), { target: { value: 'Check Monday.' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Return week' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Entries changed after submit.');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  // jsdom computes no layout, so the phone parity is asserted on the classes that carry it
  // (the cards' phone summary line, the 52px phone touch target); the rendered size at a
  // phone viewport is checked in e2e/timesheet-review.spec.ts.
  it('gives each queue row a phone summary line with the check flag, and 52px review controls', async () => {
    renderQueue();
    const ada = await screen.findByTestId('queue-row-1');
    await waitFor(() => expect(ada).toHaveTextContent('Check'));
    const summary = within(ada).getByText(/^Logged 12:00/);
    expect(summary).toHaveClass('md:hidden');
    expect(summary).toHaveTextContent('Non-project 1:00');
    expect(summary).toHaveTextContent('◆ Check');
    fireEvent.click(ada);
    for (const name of ['Approve', 'Return with reason']) {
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
          data: { results: rows.map((r) => (decided && r.user.id === 2 ? { ...r, status: 'approved' } : r)) },
        });
      }
      const m = /reports\/(\d+)\/timesheets/.exec(url);
      const w = weeks[Number(m?.[1])];
      return Promise.resolve({ data: decided && m?.[1] === '2' ? { ...w, status: 'approved' } : w });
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
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument());
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Grace Hopper' }));

    fireEvent.click(screen.getByTestId('queue-row-1'));
    fireEvent.click(await screen.findByRole('button', { name: 'Return with reason' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/Reason/), { target: { value: 'Check Monday.' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Return week' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Return with reason' })).not.toBeInTheDocument());
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Ada Lovelace' })),
    );
  });
});
