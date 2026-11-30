import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { RadioDot } from './RadioDot';

describe('RadioDot (#4621)', () => {
  it('is hidden from assistive tech and draws a token-colored dot only when checked', () => {
    const { rerender } = render(<RadioDot checked={false} />);
    const dot = screen.getByTestId('radio-dot');
    expect(dot).toHaveAttribute('aria-hidden', 'true');
    expect(dot.firstElementChild).toBeNull();

    rerender(<RadioDot checked />);
    expect(dot.className).toContain('bg-brand-primary');
    expect(dot.firstElementChild?.className).toContain('bg-neutral-text-inverse');
    expect(dot.firstElementChild?.className).not.toContain('bg-white');
  });
});
