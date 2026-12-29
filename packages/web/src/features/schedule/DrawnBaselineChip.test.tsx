import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { ApiBaseline, DrawnBaseline } from '@/hooks/useBaselines';
import { DrawnBaselineChip } from './DrawnBaselineChip';

const named = (name: string) => ({ name }) as ApiBaseline;

function drawn(over: Partial<DrawnBaseline> = {}): DrawnBaseline {
  return {
    baseline: named('Baseline 1'),
    activeBaseline: named('Baseline 2'),
    isNonActive: true,
    dates: new Map(),
    isLoading: false,
    isError: false,
    retry: vi.fn(),
    unknownId: null,
    ...over,
  };
}

describe('DrawnBaselineChip', () => {
  it('names the drawn baseline and the one health uses', () => {
    const onShow = vi.fn();
    render(<DrawnBaselineChip drawn={drawn()} onShowActive={onShow} />);
    expect(screen.getByText(/Showing|Loading|Couldn't load/)).toHaveTextContent(
      'Showing Baseline 1 · health uses Baseline 2',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Show active baseline' }));
    expect(onShow).toHaveBeenCalled();
  });

  it('offers to hide it when there is no active baseline', () => {
    render(<DrawnBaselineChip drawn={drawn({ activeBaseline: null })} onShowActive={vi.fn()} />);
    expect(screen.getByText(/Showing|Loading|Couldn't load/)).toHaveTextContent('no active baseline');
    expect(screen.getByRole('button', { name: 'Hide baseline' })).toBeInTheDocument();
  });

  it('says it is loading, then offers Retry on failure', () => {
    const retry = vi.fn();
    const { rerender } = render(
      <DrawnBaselineChip drawn={drawn({ isLoading: true })} onShowActive={vi.fn()} />,
    );
    expect(screen.getByText(/Showing|Loading|Couldn't load/)).toHaveTextContent('Loading Baseline 1…');
    rerender(<DrawnBaselineChip drawn={drawn({ isError: true, retry })} onShowActive={vi.fn()} />);
    expect(screen.getByText(/Showing|Loading|Couldn't load/)).toHaveTextContent("Couldn't load Baseline 1");
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(retry).toHaveBeenCalled();
  });
});
