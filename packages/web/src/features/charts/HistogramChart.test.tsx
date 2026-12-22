import { render, screen, within } from '@testing-library/react';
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

  it('renders an empty distribution without throwing', () => {
    render(<HistogramChart title="Finish dates" buckets={[]} />);
    expect(screen.getByText('No finish-date distribution.')).toBeInTheDocument();
  });
});
