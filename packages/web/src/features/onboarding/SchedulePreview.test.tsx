import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { AxiosError, AxiosHeaders } from 'axios';
import { describe, expect, it, vi } from 'vitest';
import { MAX_ROWS } from './GanttPreview';
import { SchedulePreview, finishLine } from './SchedulePreview';
import { previewTask, templatePreview } from './firstProjectFixtures';

function httpError(status: number, data: unknown, headers: Record<string, string> = {}) {
  const config = { headers: new AxiosHeaders() };
  return new AxiosError('x', 'ERR', config, null, {
    status,
    data,
    headers,
    statusText: '',
    config,
  });
}

function show(props: Partial<Parameters<typeof SchedulePreview>[0]> = {}) {
  const onRetry = vi.fn();
  render(
    <SchedulePreview
      preview={templatePreview()}
      error={null}
      isStale={false}
      onRetry={onRetry}
      {...props}
    />,
  );
  return onRetry;
}

describe('SchedulePreview', () => {
  it('leads with the planned finish and explains the missing P80 for single durations', () => {
    show();
    expect(screen.getByText('Planned finish (CPM)')).toBeInTheDocument();
    expect(screen.getByText('Jan 15, 2027')).toBeInTheDocument();
    expect(screen.getByText('No P80 yet.')).toBeInTheDocument();
    expect(screen.getByText(/single duration/)).toHaveTextContent(/Add PERT estimates/);
    // The planned date is never restated as a percentile.
    expect(screen.queryByText(/P80 finish/)).not.toBeInTheDocument();
    expect(screen.queryByText('P50 finish')).not.toBeInTheDocument();
  });

  it('leads with P80, with P50 and CPM beside it, when the server has a range', () => {
    show({
      preview: templatePreview({
        p50: '2027-01-18',
        p80: '2027-01-22',
        p95: '2027-01-29',
        delta_vs_cpm: { p50: 3, p80: 7, p95: 14 },
        n_simulations: 1000,
      }),
    });
    expect(screen.getByText('Jan 22, 2027')).toBeInTheDocument();
    expect(screen.getByText('P50 finish').parentElement).toHaveTextContent(
      'Jan 18, 20273 calendar days after planned',
    );
    expect(screen.getByText('Planned finish (CPM)').parentElement).toHaveTextContent(
      'Jan 15, 2027',
    );
    expect(screen.queryByText('No P80 yet.')).not.toBeInTheDocument();
  });

  it('frames only critical bars in red and says critical in words', () => {
    show();
    const region = screen.getByRole('region', { name: 'Schedule preview' });
    const critical = within(region).getByRole('row', { name: /Pour footings/ });
    expect(critical).toHaveTextContent('Critical: Pour footings');
    expect(critical).toHaveTextContent('Jan 4 to Jan 8, 2027');
    expect(critical.querySelector('[data-critical="true"]')).toHaveClass(
      'border-semantic-critical',
    );
    const other = within(region).getByRole('row', { name: /Order steel/ });
    expect(other).not.toHaveTextContent('Critical');
    expect(other.querySelector('[data-critical="false"]')).not.toHaveClass(
      'border-semantic-critical',
    );
  });

  it('shows three-point durations, and caps the rows it draws', () => {
    const tasks = Array.from({ length: MAX_ROWS + 5 }, (_, i) =>
      previewTask({
        id: `r${i}`,
        name: `Task ${i}`,
        ...(i === 0 && {
          optimistic_duration: 3,
          most_likely_duration: 5,
          pessimistic_duration: 9,
        }),
      }),
    );
    show({ preview: templatePreview({ tasks }) });
    expect(screen.getByText('3/5/9d')).toBeInTheDocument();
    expect(screen.getAllByRole('row')).toHaveLength(MAX_ROWS + 1);
    expect(screen.getByText(/Showing the first 200 of 205 rows/)).toBeInTheDocument();
  });

  it('names the calendar and data date, and says when the start has passed', () => {
    show({ preview: templatePreview({ start: '2026-01-05' }) });
    expect(screen.getByText(/Monday to Friday, no holidays/)).toHaveTextContent(
      'As of Dec 24, 2026. That start date has passed, so work is scheduled from today.',
    );
  });

  it('counts down on a 429 and retries only when asked', () => {
    vi.useFakeTimers();
    try {
      const onRetry = show({
        preview: undefined,
        error: httpError(429, { detail: 'throttled' }, { 'retry-after': '3' }),
      });
      expect(screen.getByRole('alert')).toHaveTextContent('Try again in 3 seconds.');
      act(() => {
        vi.advanceTimersByTime(10_000);
      });
      expect(onRetry).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: 'Retry now' }));
      expect(onRetry).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives the server’s reason and no Retry for a 400, and a Retry for a busy server', () => {
    show({ preview: undefined, error: httpError(400, { start: ['Date is out of range.'] }) });
    expect(screen.getByRole('alert')).toHaveTextContent('Date is out of range.');
    expect(screen.queryByRole('button', { name: /Retry/ })).not.toBeInTheDocument();
    show({ preview: undefined, error: httpError(503, { code: 'schedule_busy', detail: 'busy' }) });
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('shows the demo note, not an error, when the read-only demo refuses', () => {
    show({ preview: undefined, error: httpError(403, { code: 'demo_read_only' }) });
    expect(screen.getByText('Not available in the read-only demo.')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

describe('finishLine', () => {
  it('leads with the P80, falls back to the planned finish, and says nothing without either', () => {
    const base = templatePreview();
    expect(finishLine({ ...base, p80: '2027-02-12' })).toBe('P80 finish Feb 12, 2027');
    expect(finishLine({ ...base, p80: null, cpm_finish: '2027-01-29' })).toBe(
      'Planned finish Jan 29, 2027',
    );
    expect(finishLine({ ...base, p80: null, cpm_finish: null })).toBeNull();
    expect(finishLine(undefined)).toBeNull();
  });
});
