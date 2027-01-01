import { describe, expect, it } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { LEGEND_ENTRIES, ScheduleLegendV2 } from './ScheduleLegendV2';
import { COLOR, COLOR_DARK } from '../engine/GanttRenderer';

describe('ScheduleLegendV2 (#4796)', () => {
  it('lists Critical, Near-critical, Baseline and Today, each as swatch + word', () => {
    render(<ScheduleLegendV2 placement="bar" baselineShown />);
    const list = screen.getByRole('list', { name: 'Schedule legend' });
    const items = within(list).getAllByRole('listitem');
    expect(items.map((li) => li.textContent?.replace(/\s+/g, ' ').trim())).toEqual([
      'Critical',
      'Near-critical',
      'Baseline',
      'Today',
    ]);
    for (const li of items) {
      expect(li.querySelector('[data-swatch]')).not.toBeNull();
      // No glyph is keyed until the canvas or a column prints one (#4796 G3).
      expect(li.querySelector('[data-glyph]')).toBeNull();
    }
  });

  it('keeps critical and near-critical distinguishable without hue (grayscale)', () => {
    const critical = LEGEND_ENTRIES.find((e) => e.key === 'critical')!;
    const near = LEGEND_ENTRIES.find((e) => e.key === 'near-critical')!;
    // Line pattern differs…
    expect(critical.swatch).toContain('border-solid');
    expect(near.swatch).toContain('border-dashed');
    // Both are frames, as on the canvas, where the bar's fill still shows its
    // state: a filled swatch would key a mark the canvas never draws.
    expect(critical.swatch).toContain('bg-transparent');
    expect(near.swatch).toContain('bg-transparent');
    expect(critical.swatch).not.toMatch(/\bbg-critical/);
  });

  it("draws its frames in the canvas renderer's own colors, light and dark", () => {
    render(<ScheduleLegendV2 placement="bar" baselineShown={false} />);
    const swatch = (key: string) =>
      document.querySelector<HTMLElement>(`[data-legend="${key}"] [data-swatch]`)!;
    expect(swatch('critical').style.getPropertyValue('--legend-light')).toBe(COLOR.barCritical);
    expect(swatch('critical').style.getPropertyValue('--legend-dark')).toBe(COLOR_DARK.barCritical);
    expect(swatch('near-critical').style.getPropertyValue('--legend-light')).toBe(
      COLOR.barNearCritical,
    );
    expect(swatch('near-critical').style.getPropertyValue('--legend-dark')).toBe(
      COLOR_DARK.barNearCritical,
    );
    expect(swatch('near-critical').className).toContain('border-[color:var(--legend-light)]');
    expect(swatch('near-critical').className).toContain('dark:border-[color:var(--legend-dark)]');
  });

  it('names sprint windows only while they are painted', () => {
    const { rerender } = render(<ScheduleLegendV2 placement="bar" baselineShown={false} />);
    expect(screen.queryByText(/window/)).toBeNull();
    rerender(<ScheduleLegendV2 placement="bar" baselineShown={false} sprintWindowWord="PI" />);
    expect(screen.getByText('PI window')).toBeInTheDocument();
  });

  it('names only marks on screen: no Baseline entry when no baseline is drawn', () => {
    render(<ScheduleLegendV2 placement="timeline-header" baselineShown={false} />);
    const list = screen.getByRole('list', { name: 'Schedule legend' });
    expect(list).toHaveAttribute('data-placement', 'timeline-header');
    expect(within(list).queryByText('Baseline')).toBeNull();
    expect(within(list).getAllByRole('listitem')).toHaveLength(3);
  });
});

describe('ScheduleLegendV2 baseline slip (#5065)', () => {
  it('lists Baseline slip only when both baseline and slip marks are drawn', () => {
    const { rerender } = render(<ScheduleLegendV2 placement="bar" baselineShown />);
    expect(screen.queryByText('Baseline slip')).not.toBeInTheDocument();
    rerender(<ScheduleLegendV2 placement="bar" baselineShown baselineSlipShown />);
    expect(screen.getByText('Baseline slip')).toBeInTheDocument();
    rerender(<ScheduleLegendV2 placement="bar" baselineShown={false} baselineSlipShown />);
    expect(screen.queryByText('Baseline slip')).not.toBeInTheDocument();
  });

  it('explains a blank Mode cell, then names only the other modes in the plan', async () => {
    render(
      <ScheduleLegendV2
        placement="bar"
        baselineShown={false}
        modes={{
          defaultMode: 'scrum',
          present: [
            { kind: 'waterfall', parts: ['waterfall'] },
            { kind: 'milestone', parts: [] },
          ],
        }}
      />,
    );
    const words = within(screen.getByRole('list', { name: 'Schedule legend' }))
      .getAllByRole('listitem')
      .map((li) => li.textContent);
    expect(words.slice(3)).toEqual(['Blank = Scrum', '▬ Waterfall', '◆ Milestone']);

    await userEvent.tab();
    expect(screen.getByRole('tooltip')).toHaveTextContent('the mode new tasks in this project');
  });

  it('drops "Blank = X" when the Mode column is hidden, keeping the modes present (#4503)', () => {
    render(
      <ScheduleLegendV2
        placement="bar"
        baselineShown={false}
        modes={{
          defaultMode: 'waterfall',
          present: [{ kind: 'milestone', parts: [] }],
          blankShown: false,
        }}
      />,
    );
    expect(screen.queryByText(/Blank =/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Milestone' })).toBeInTheDocument();
  });
});

describe('ScheduleLegendV2 density entry (ADR-1485)', () => {
  it('says what is not drawn, and how to draw it', async () => {
    render(
      <ScheduleLegendV2
        placement="bar"
        baselineShown={false}
        density={{ hiddenLinks: 12, labelsOff: true }}
      />,
    );
    const entry = screen.getByRole('button', { name: '12 links not drawn · Bar labels off' });
    await userEvent.hover(entry);
    expect(await screen.findByRole('tooltip')).toHaveTextContent(
      'turn on All links and labels in the More menu. Long and bundled links keep their short form.',
    );
  });

  it('has no density entry while everything is drawn', () => {
    render(<ScheduleLegendV2 placement="bar" baselineShown={false} density={null} />);
    expect(document.querySelector('[data-legend="density"]')).toBeNull();
  });
});
