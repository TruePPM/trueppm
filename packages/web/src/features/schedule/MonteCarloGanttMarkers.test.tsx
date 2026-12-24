import { createRef } from 'react';
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { MonteCarloGanttMarkers } from './MonteCarloGanttMarkers';
import { FIXTURE_MC_RESULT } from '@/fixtures/monteCarlo';
import type { GanttScaleData } from './engine';

// dateToLeft is called inside a scroll-event handler (useEffect). jsdom has no
// real layout, so we just verify the markers are in the DOM and aria-hidden.
vi.mock('./engine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./engine')>();
  return {
    ...actual,
    dateToLeft: vi.fn(() => 100),
  };
});

const MOCK_SCALE_DATA: GanttScaleData = {
  start: new Date('2026-01-01T00:00:00.000Z'),
  end: new Date('2027-01-01T00:00:00.000Z'),
  totalWidth: 2000,
  zoomLevel: 'week',
  pxPerMs: 2000 / (365 * 24 * 60 * 60 * 1000),
} as unknown as GanttScaleData;

describe('MonteCarloGanttMarkers', () => {
  it('renders nothing when result is null', () => {
    const ref = createRef<HTMLDivElement>();
    const { container } = render(
      <MonteCarloGanttMarkers result={null} scaleData={MOCK_SCALE_DATA} canvasScrollRef={ref} />,
    );
    expect(container.firstChild).toBeNull();
  });

  it('renders nothing when scaleData is null', () => {
    const ref = createRef<HTMLDivElement>();
    const { container } = render(
      <MonteCarloGanttMarkers result={FIXTURE_MC_RESULT} scaleData={null} canvasScrollRef={ref} />,
    );
    expect(container.firstChild).toBeNull();
  });

  it('renders all three markers when result and scaleData are provided', () => {
    const ref = createRef<HTMLDivElement>();
    render(
      <MonteCarloGanttMarkers
        result={FIXTURE_MC_RESULT}
        scaleData={MOCK_SCALE_DATA}
        canvasScrollRef={ref}
      />,
    );
    expect(screen.getByTestId('mc-marker-p50')).toBeInTheDocument();
    expect(screen.getByTestId('mc-marker-p80')).toBeInTheDocument();
    expect(screen.getByTestId('mc-marker-p95')).toBeInTheDocument();
  });

  it('marks all markers as aria-hidden (decorative overlays)', () => {
    const ref = createRef<HTMLDivElement>();
    render(
      <MonteCarloGanttMarkers
        result={FIXTURE_MC_RESULT}
        scaleData={MOCK_SCALE_DATA}
        canvasScrollRef={ref}
      />,
    );
    expect(screen.getByTestId('mc-marker-p50')).toHaveAttribute('aria-hidden', 'true');
    expect(screen.getByTestId('mc-marker-p80')).toHaveAttribute('aria-hidden', 'true');
    expect(screen.getByTestId('mc-marker-p95')).toHaveAttribute('aria-hidden', 'true');
  });

  it('renders label chips with colon-separated date text', () => {
    const ref = createRef<HTMLDivElement>();
    render(
      <MonteCarloGanttMarkers
        result={FIXTURE_MC_RESULT}
        scaleData={MOCK_SCALE_DATA}
        canvasScrollRef={ref}
      />,
    );
    // P50 and P95 chips stay here; the P80 label moved to the timescale marker
    // lane (#4068) so a percentile renders once (ADR-0144, rule 189) — only its
    // line is drawn by this overlay.
    expect(screen.getByText(/P50:/)).toBeInTheDocument();
    expect(screen.queryByText(/P80:/)).not.toBeInTheDocument();
    expect(screen.getByText(/P95:/)).toBeInTheDocument();
  });

  it('markers have pointer-events-none so they do not block Gantt interaction', () => {
    const ref = createRef<HTMLDivElement>();
    render(
      <MonteCarloGanttMarkers
        result={FIXTURE_MC_RESULT}
        scaleData={MOCK_SCALE_DATA}
        canvasScrollRef={ref}
      />,
    );
    const p80 = screen.getByTestId('mc-marker-p80');
    expect(p80.className).toContain('pointer-events-none');
  });

  // Rule 8b: the /40 opacity modifier applies alpha to the token RGB and will
  // not match the pre-computed dark-mode RGBA, so marker lines must use the
  // -bg tokens (issue #1030).
  it('renders marker lines with the -bg semantic tokens, not /40 opacity', () => {
    const ref = createRef<HTMLDivElement>();
    const { container } = render(
      <MonteCarloGanttMarkers
        result={FIXTURE_MC_RESULT}
        scaleData={MOCK_SCALE_DATA}
        canvasScrollRef={ref}
      />,
    );
    const html = container.innerHTML;
    expect(html).toContain('bg-semantic-on-track-bg');
    expect(html).toContain('bg-semantic-at-risk-bg');
    expect(html).toContain('bg-semantic-critical-bg');
    expect(html).not.toContain('bg-semantic-on-track/40');
    expect(html).not.toContain('bg-semantic-at-risk/40');
    expect(html).not.toContain('bg-semantic-critical/40');
  });

  describe('as-of date (shell v2)', () => {
    const draw = (shellV2: boolean, lastRunAt: string) =>
      render(
        <MonteCarloGanttMarkers
          shellV2={shellV2}
          result={{ ...FIXTURE_MC_RESULT, lastRunAt }}
          scaleData={MOCK_SCALE_DATA}
          canvasScrollRef={createRef<HTMLDivElement>()}
        />,
      );

    it('puts the run date beside P50 and P95, and says it to a screen reader', () => {
      draw(true, '2026-03-09T14:00:00Z');
      for (const key of ['p50', 'p95']) {
        expect(screen.getByTestId(`mc-marker-${key}`)).toHaveTextContent(/as of Mar 9/);
      }
      const spoken = screen.getByRole('list', { name: 'Forecast range' });
      expect(spoken).toHaveTextContent(/P50 finish: .*As of March 9, 2026\./);
      expect(spoken).toHaveTextContent(/P95 finish: .*As of March 9, 2026\./);
    });

    it('is absent from v1', () => {
      draw(false, '2026-03-09T14:00:00Z');
      expect(screen.getByTestId('mc-marker-p50')).not.toHaveTextContent(/as of/);
      expect(screen.queryByRole('list')).toBeNull();
    });
  });
});
