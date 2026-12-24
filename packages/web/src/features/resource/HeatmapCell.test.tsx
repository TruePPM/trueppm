import { screen } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';
import { HeatmapCell } from './HeatmapCell';

describe('HeatmapCell', () => {
  it('renders the utilization percentage', () => {
    render(
      <HeatmapCell
        util={80}
        overallocated={false}
        resourceName="Anna Khoury"
        weekLabel="2026-W18"
        onClick={vi.fn()}
      />,
    );
    expect(screen.getByText('80%')).toBeInTheDocument();
  });

  it('renders nothing (empty) when util is 0', () => {
    render(
      <HeatmapCell
        util={0}
        overallocated={false}
        resourceName="Anna Khoury"
        weekLabel="2026-W18"
        onClick={vi.fn()}
      />,
    );
    // Should render button with empty text
    const btn = screen.getByRole('button');
    expect(btn.textContent).toBe('');
  });

  it('has accessible aria-label including resource, week, and percent', () => {
    render(
      <HeatmapCell
        util={95}
        overallocated={false}
        resourceName="Jordan Mehta"
        weekLabel="2026-W20"
        onClick={vi.fn()}
      />,
    );
    expect(
      screen.getByRole('button', { name: /Jordan Mehta, W20, 95% utilized/i }),
    ).toBeInTheDocument();
  });

  it('calls onClick when clicked', async () => {
    const onClick = vi.fn();
    render(
      <HeatmapCell
        util={80}
        overallocated={false}
        resourceName="Sam Reyes"
        weekLabel="2026-W18"
        onClick={onClick}
      />,
    );
    await userEvent.click(screen.getByRole('button'));
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('applies green-tinted background for util < 100', () => {
    render(
      <HeatmapCell
        util={70}
        overallocated={false}
        resourceName="Emily Lin"
        weekLabel="2026-W18"
        onClick={vi.fn()}
      />,
    );
    const btn = screen.getByRole('button');
    // cellColor for 70% returns a green-ish rgba; just check it's not red
    expect(btn.style.backgroundColor).not.toContain('185, 28, 28');
  });

  it('applies red-tinted background for util > 100', () => {
    render(
      <HeatmapCell
        util={120}
        overallocated={true}
        resourceName="Devon Wright"
        weekLabel="2026-W21"
        onClick={vi.fn()}
      />,
    );
    const btn = screen.getByRole('button');
    // cellColor for 120% returns rgba(185, 28, 28, ...)
    expect(btn.style.backgroundColor).toContain('185, 28, 28');
  });
});

describe('HeatmapCell — over-allocation mark (#1235)', () => {
  it('says over-allocated in the accessible name at 101% and not at 100%', () => {
    const { unmount } = render(
      <HeatmapCell
        util={101}
        overallocated={true}
        resourceName="A"
        weekLabel="2026-W18"
        onClick={vi.fn()}
      />,
    );
    expect(screen.getByRole('button')).toHaveAccessibleName(
      'A, W18, 101% utilized, over-allocated',
    );
    unmount();
    render(
      <HeatmapCell
        util={100}
        overallocated={false}
        resourceName="A"
        weekLabel="2026-W18"
        onClick={vi.fn()}
      />,
    );
    expect(screen.getByRole('button')).toHaveAccessibleName('A, W18, 100% utilized');
  });

  it.each([
    [101, 1],
    [100, 0],
  ])('at %i%% draws %i glyph(s)', (util, count) => {
    render(
      <HeatmapCell
        util={util}
        overallocated={util > 100}
        resourceName="A"
        weekLabel="2026-W18"
        onClick={vi.fn()}
      />,
    );
    expect(screen.queryAllByTestId('overalloc-glyph')).toHaveLength(count);
  });
});
