import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { ScheduleLegend } from './ScheduleLegend';

const STORAGE_KEY = 'trueppm.schedule.legend.collapsed.v1';

describe('ScheduleLegend', () => {
  beforeEach(() => {
    localStorage.clear();
    // Closed by default (#5358); these cases exercise a user who opened it.
    localStorage.setItem('trueppm.schedule.legend.collapsed.v1', 'false');
  });

  it('renders all ten entries once opened', () => {
    render(<ScheduleLegend taskListWidth={240} canLink />);
    expect(screen.getByTestId('schedule-legend-body')).toBeInTheDocument();
    // Row 1 — bar variants
    expect(screen.getByText('Summary rollup')).toBeInTheDocument();
    expect(screen.getByText('Task (progress)')).toBeInTheDocument();
    expect(screen.getByText('Complete')).toBeInTheDocument();
    // Row 2 — state markers
    expect(screen.getByText('Critical path')).toBeInTheDocument();
    expect(screen.getByText('Milestone')).toBeInTheDocument();
    expect(screen.getByText('Today')).toBeInTheDocument();
    // Row 3 — delivery mode (#2727 pt.7)
    expect(screen.getByText('Scrum')).toBeInTheDocument();
    expect(screen.getByText('Kanban')).toBeInTheDocument();
    // Row 4 — lines & arrows
    expect(screen.getByText('Finish-to-start')).toBeInTheDocument();
    expect(screen.getByText('Merged trunk')).toBeInTheDocument();
  });

  it('draws the Critical path swatch with a dashed frame, a non-hue cue (WCAG 1.4.1, #4397)', () => {
    const { container } = render(<ScheduleLegend taskListWidth={240} canLink />);
    expect(container.querySelector('span.border-dashed.border-semantic-critical')).not.toBeNull();
  });

  it('does not name a "Planned baseline" mark the canvas never draws (ADR-0376)', () => {
    // The stray swatch was removed in #2696; the baseline row now exists only as
    // "Baseline (planned)" and only while the canvas draws it (#3821).
    render(<ScheduleLegend taskListWidth={240} canLink />);
    expect(screen.queryByText('Planned baseline')).not.toBeInTheDocument();
  });

  it('renders the Task (progress) swatch in the brand info blue that matches the canvas bar (#1700)', () => {
    // The normal-task swatch fill is now var(--info) (== COLOR.barNormal), so the
    // legend describes the actual blue bars — it no longer shows sage, which never
    // matched the canvas normal-task fill.
    const { container } = render(<ScheduleLegend taskListWidth={240} canLink />);
    expect(container.querySelector('span[style*="var(--info)"]')).not.toBeNull();
  });

  it('surfaces the interaction hints (pan + open details) in the legend body', () => {
    // The bar cursor is `grab`, so the timeline reads as drag-only; these two
    // quiet lines are the discoverability surface for pan and "open details"
    // (the legend is the established affordance-explanation surface, rule 132).
    render(<ScheduleLegend taskListWidth={240} canLink />);
    expect(screen.getByText('Hold Space + drag, or middle-drag, to pan')).toBeInTheDocument();
    expect(screen.getByText('Double-click a task to open its details')).toBeInTheDocument();
  });

  it('has a close control that hides the whole panel — not just the body (#3614)', () => {
    render(<ScheduleLegend taskListWidth={240} canLink />);
    const close = screen.getByTestId('schedule-legend-close');
    expect(close.tagName).toBe('BUTTON');
    expect(close).toHaveAccessibleName('Close legend');
    fireEvent.click(close);
    // Unmounts entirely — a chip-only remainder would still occlude the
    // canvas corner this issue was filed against.
    expect(screen.queryByTestId('schedule-legend')).not.toBeInTheDocument();
    expect(screen.queryByTestId('schedule-legend-body')).not.toBeInTheDocument();
  });

  it('persists the closed state to localStorage', () => {
    render(<ScheduleLegend taskListWidth={240} canLink />);
    fireEvent.click(screen.getByTestId('schedule-legend-close'));
    expect(localStorage.getItem(STORAGE_KEY)).toBe('true');
  });

  it('renders nothing when the persisted state is closed on mount', () => {
    localStorage.setItem(STORAGE_KEY, 'true');
    render(<ScheduleLegend taskListWidth={240} canLink />);
    expect(screen.queryByTestId('schedule-legend')).not.toBeInTheDocument();
  });

  it('positions horizontally based on taskListWidth prop', () => {
    const { rerender } = render(<ScheduleLegend taskListWidth={240} canLink />);
    expect(screen.getByTestId('schedule-legend')).toHaveStyle({ left: '256px' });
    rerender(<ScheduleLegend taskListWidth={320} canLink />);
    expect(screen.getByTestId('schedule-legend')).toHaveStyle({ left: '336px' });
  });

  it('body is suppressed on small viewports via Tailwind (hidden lg:block)', () => {
    render(<ScheduleLegend taskListWidth={240} canLink />);
    expect(screen.getByTestId('schedule-legend').className).toContain('hidden');
    expect(screen.getByTestId('schedule-legend').className).toContain('lg:block');
  });

  // Standing copy follows the affordance (#3053). Since the engine stopped
  // painting the link handle for a reader who may not author dependency edges,
  // leaving this line up sends them hunting for a dot that is genuinely not
  // there — and the conclusion they reach is "the canvas failed to render",
  // not "I lack a permission". Withheld instructions, not just a withheld dot.
  it('names the drag-to-link handle when the gesture is on offer', () => {
    render(<ScheduleLegend taskListWidth={240} canLink />);
    expect(screen.getByText(/handle at a bar’s right edge/)).toBeInTheDocument();
  });

  it('drops the drag-to-link line when the gesture is withheld', () => {
    render(<ScheduleLegend taskListWidth={240} canLink={false} />);
    expect(screen.queryByText(/handle at a bar’s right edge/)).not.toBeInTheDocument();
    // The rest of the legend is unaffected — this withholds one line, not the panel.
    expect(screen.getByTestId('schedule-legend')).toBeInTheDocument();
    expect(screen.getByText(/Double-click a task to open its details/)).toBeInTheDocument();
  });

  it('groups entries under Bars, Lines and Gestures headings, each swatch keeping its text label (#4067)', () => {
    render(<ScheduleLegend taskListWidth={240} canLink />);
    const group = (name: string) => screen.getByRole('group', { name });
    expect(group('Bars')).toHaveTextContent('Summary rollup');
    expect(group('Bars')).toHaveTextContent('Sprint window');
    expect(group('Lines')).toHaveTextContent('Today');
    expect(group('Lines')).toHaveTextContent('Finish-to-start');
    expect(group('Lines')).toHaveTextContent('Merged trunk');
    expect(group('Gestures')).toHaveTextContent('Hold Space + drag');
    expect(group('Gestures')).toHaveTextContent('Double-click a task');
    expect(group('Gestures')).toHaveTextContent('handle at a bar’s right edge');
  });
});

describe('ScheduleLegend baseline slip row (#5065)', () => {
  it('names the slip mark only while a summary or milestone mark is drawn', () => {
    const { rerender } = render(<ScheduleLegend taskListWidth={0} canLink={false} baselineShown />);
    expect(screen.queryByText('Baseline slip')).not.toBeInTheDocument();
    rerender(<ScheduleLegend taskListWidth={0} canLink={false} baselineShown baselineSlipShown />);
    expect(screen.getByText('Baseline slip')).toBeInTheDocument();
    rerender(<ScheduleLegend taskListWidth={0} canLink={false} baselineSlipShown />);
    expect(screen.queryByText('Baseline slip')).not.toBeInTheDocument();
  });
});

describe('ScheduleLegend baseline row (#3821)', () => {
  it('names the baseline mark only while the canvas draws it', () => {
    const { rerender } = render(<ScheduleLegend taskListWidth={0} canLink={false} />);
    expect(screen.queryByText('Baseline (planned)')).not.toBeInTheDocument();
    rerender(<ScheduleLegend taskListWidth={0} canLink={false} baselineShown />);
    expect(screen.getByText('Baseline (planned)')).toBeInTheDocument();
  });
});
