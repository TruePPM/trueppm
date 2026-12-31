import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';

import { HistogramChart } from './HistogramChart';

// Three-day buckets, each labeled with its last day: 1-3, 4-6 and 7-9 June.
const BUCKETS = [
  { weekStart: '2026-06-03', count: 4 },
  { weekStart: '2026-06-06', count: 9 },
  { weekStart: '2026-06-09', count: 2 },
];

describe('HistogramChart', () => {
  it('draws one bar per server bucket and names the bar holding each marker', () => {
    const { container } = render(
      <HistogramChart
        title="Finish dates"
        definition="Server sentence."
        buckets={BUCKETS}
        markers={[
          { key: 'p80', label: 'P80', date: '2026-06-05' },
          { key: 'p95', label: 'P95', date: '2026-06-07' },
        ]}
      />,
    );
    expect(container.querySelectorAll('svg[role="img"] rect')).toHaveLength(3);
    const rows = within(screen.getByRole('table')).getAllByRole('row').slice(1);
    expect(rows.map((r) => r.lastElementChild?.textContent)).toEqual(['', 'P80', 'P95']);
    expect(screen.getByRole('button', { name: 'What is Finish dates?' })).toBeInTheDocument();
  });

  it.each([
    ['before the first label', '2026-06-01', ['P50', '', '']],
    ['on a label', '2026-06-06', ['', 'P50', '']],
    ['on the last label', '2026-06-09', ['', '', 'P50']],
  ])('marks one bar for a percentile %s', (_, date, held) => {
    const { container } = render(
      <HistogramChart
        title="Finish dates"
        buckets={BUCKETS}
        markers={[{ key: 'p50', label: 'P50', date }]}
      />,
    );
    const rows = within(screen.getByRole('table')).getAllByRole('row').slice(1);
    expect(rows.map((r) => r.lastElementChild?.textContent)).toEqual(held);
    expect(container.querySelectorAll('rect[stroke-width="1.5"]')).toHaveLength(1);
    expect(screen.getByRole('columnheader', { name: 'Through' })).toBeInTheDocument();
  });

  it('shows a clicked bar’s date range, run count and percentile, and clears on a second click', async () => {
    const user = userEvent.setup();
    render(
      <HistogramChart
        title="Finish dates"
        buckets={BUCKETS}
        markers={[{ key: 'p80', label: 'P80', date: '2026-06-05' }]}
      />,
    );
    expect(screen.getByText('Select a bar to see its finish date.')).toBeInTheDocument();
    const bar = screen.getByRole('button', { name: 'Jun 4 – 6, 2026, 9 runs, holds P80' });
    await user.click(bar);
    expect(bar).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('Jun 4 – 6, 2026, 9 runs, holds P80')).toBeInTheDocument();
    expect(screen.getByTestId('histogram-selection')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Jun 7 – 9, 2026, 2 runs' }));
    expect(bar).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByText('Jun 7 – 9, 2026, 2 runs')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Jun 7 – 9, 2026, 2 runs' }));
    expect(screen.getByText('Select a bar to see its finish date.')).toBeInTheDocument();
    expect(screen.queryByTestId('histogram-selection')).not.toBeInTheDocument();
  });

  it('moves one tab stop with the arrow keys and commits only on activation', async () => {
    const user = userEvent.setup();
    render(<HistogramChart title="Finish dates" buckets={BUCKETS} />);
    const bars = within(screen.getByRole('group', { name: 'Finish dates: bars' })).getAllByRole(
      'button',
    );
    expect(bars.map((b) => b.tabIndex)).toEqual([0, -1, -1]);
    bars[0].focus();
    await user.keyboard('{ArrowRight}{End}{ArrowRight}');
    expect(bars[2]).toHaveFocus();
    expect(bars.map((b) => b.tabIndex)).toEqual([-1, -1, 0]);
    expect(screen.getByText('Select a bar to see its finish date.')).toBeInTheDocument();
    await user.keyboard('{Enter}');
    expect(screen.getByText('Jun 7 – 9, 2026, 2 runs')).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(screen.getByText('Select a bar to see its finish date.')).toBeInTheDocument();
    await user.keyboard('{Home}{ }');
    expect(screen.getByText('Through Jun 3, 2026, 4 runs')).toBeInTheDocument();
  });

  it.each([
    [
      'daily buckets give a single date, the first included, and empty days stay selectable',
      [
        { weekStart: '2026-06-01', count: 1 },
        { weekStart: '2026-06-02', count: 0 },
        { weekStart: '2026-06-03', count: 3 },
      ],
      ['Jun 1, 2026, 1 run', 'Jun 2, 2026, 0 runs', 'Jun 3, 2026, 3 runs'],
    ],
    [
      'a range crossing a year names both years',
      [
        { weekStart: '2026-12-29', count: 2 },
        { weekStart: '2027-01-02', count: 5 },
      ],
      ['Through Dec 29, 2026, 2 runs', 'Dec 30, 2026 – Jan 2, 2027, 5 runs'],
    ],
    ['a lone bar is a one-day spread', [BUCKETS[0]], ['Jun 3, 2026, 4 runs']],
  ])('%s', (_, buckets, names) => {
    render(<HistogramChart title="Finish dates" buckets={buckets} />);
    const bars = within(screen.getByRole('group')).getAllByRole('button');
    expect(bars.map((b) => b.getAttribute('aria-label'))).toEqual(names);
  });

  it('selects the bar that was clicked when two bars share a label', async () => {
    const user = userEvent.setup();
    render(
      <HistogramChart
        title="Finish dates"
        buckets={[
          { weekStart: '2026-06-01', count: 1 },
          { weekStart: '2026-06-01', count: 2 },
          { weekStart: '2026-06-02', count: 3 },
        ]}
      />,
    );
    const bars = within(screen.getByRole('group')).getAllByRole('button');
    await user.click(bars[1]);
    expect(bars.map((b) => b.getAttribute('aria-pressed'))).toEqual(['false', 'true', 'false']);
    expect(screen.getByText('Jun 1, 2026, 2 runs')).toBeInTheDocument();
  });

  it('renders an empty distribution without throwing', () => {
    render(<HistogramChart title="Finish dates" buckets={[]} />);
    expect(screen.queryByRole('group')).not.toBeInTheDocument();
    expect(screen.getByText('No finish-date distribution.')).toBeInTheDocument();
  });
});
