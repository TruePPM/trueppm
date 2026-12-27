import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { ModeCell, ModeChip, ModeFootLine, ModeGutter } from './RowModeIndicators';

describe('ModeGutter', () => {
  it("draws nothing for the project's default mode", () => {
    // What keeps a 400-row plan from carrying 400 identical marks.
    const { container } = render(
      <ModeGutter mode={{ kind: 'waterfall', parts: ['waterfall'], isDefault: true }} />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('draws nothing when the row has no resolved mode', () => {
    const { container } = render(<ModeGutter mode={undefined} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('draws a solid band for a single mode', () => {
    render(<ModeGutter mode={{ kind: 'scrum', parts: ['scrum'] }} />);
    const gutter = screen.getByTestId('mode-gutter');
    expect(gutter).toHaveAttribute('data-mode', 'scrum');
    expect(gutter.style.background).toContain('var(--agile)');
  });

  it('splits the band across the modes a mixed subtree actually contains', () => {
    render(<ModeGutter mode={{ kind: 'mixed', parts: ['scrum', 'kanban'] }} />);
    const style = screen.getByTestId('mode-gutter').style.background;
    expect(style).toContain('linear-gradient');
    expect(style).toContain('var(--agile)');
    expect(style).toContain('var(--kanban)');
  });

  it('is decorative and never intercepts a row click', () => {
    // The chip carries the same fact as text; the gutter must not become a
    // second, silent tab stop or swallow the click that focuses the row.
    render(<ModeGutter mode={{ kind: 'kanban', parts: ['kanban'] }} />);
    const gutter = screen.getByTestId('mode-gutter');
    expect(gutter).toHaveAttribute('aria-hidden', 'true');
    expect(gutter.className).toContain('pointer-events-none');
  });
});

describe('ModeChip', () => {
  it("draws nothing for the project's default mode", () => {
    const { container } = render(
      <ModeChip mode={{ kind: 'waterfall', parts: ['waterfall'], isDefault: true }} />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('renders the mode token', () => {
    render(<ModeChip mode={{ kind: 'scrum', parts: ['scrum'] }} />);
    expect(screen.getByTestId('mode-chip')).toHaveTextContent('◷ Scrum');
  });

  it('reads Mixed on a parent whose subtree disagrees', () => {
    render(<ModeChip mode={{ kind: 'mixed', parts: ['waterfall', 'scrum'] }} />);
    expect(screen.getByTestId('mode-chip')).toHaveTextContent('◐ Mixed');
  });

  it('carries a sentence as its accessible name, not the bare token', () => {
    render(<ModeChip mode={{ kind: 'kanban', parts: ['kanban'] }} />);
    expect(screen.getByLabelText(/item throughput/i)).toBeInTheDocument();
  });
});

describe('ModeCell', () => {
  const inDefault = { kind: 'scrum', parts: ['scrum'], isDefault: true } as const;

  it('is blank but spoken in the default mode', () => {
    render(<ModeCell mode={{ ...inDefault, parts: ['scrum'] }} selected={false} widthPx={96} />);
    expect(screen.queryByTestId('mode-chip')).toBeNull();
    expect(screen.getByTestId('mode-default-word')).toHaveClass('invisible');
    expect(screen.getByText('Scrum delivery')).toHaveClass('sr-only');
  });

  it('is a skeleton, not blank, while the mode is unknown', () => {
    render(<ModeCell mode={undefined} selected={false} widthPx={96} />);
    expect(screen.getByTestId('mode-loading')).toBeInTheDocument();
  });

  it('names the default mode on the selected row', () => {
    render(<ModeCell mode={{ ...inDefault, parts: ['scrum'] }} selected widthPx={96} />);
    const word = screen.getByTestId('mode-default-word');
    expect(word).toHaveTextContent('Scrum');
    expect(word).not.toHaveClass('invisible');
  });

  it('shows a Waterfall chip where Waterfall is not the default', () => {
    render(
      <ModeCell mode={{ kind: 'waterfall', parts: ['waterfall'] }} selected={false} widthPx={96} />,
    );
    expect(screen.getByTestId('mode-chip')).toHaveTextContent('▬ Waterfall');
  });
});

describe('ModeFootLine', () => {
  it('says what a blank means, and that the column is hidden when it is', () => {
    const { rerender, container } = render(<ModeFootLine defaultMode="scrum" />);
    expect(container).toHaveTextContent("A blank Mode cell means Scrum, this project's default.");
    rerender(<ModeFootLine defaultMode="scrum" columnHidden />);
    expect(container).toHaveTextContent('Mode column hidden');
    rerender(<ModeFootLine defaultMode={undefined} />);
    expect(container).toBeEmptyDOMElement();
  });
});
