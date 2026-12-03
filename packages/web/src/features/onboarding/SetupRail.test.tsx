import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { SetupRail } from './SetupRail';

describe('SetupRail brand and texture (#5248)', () => {
  it('shows the reversed brand lockup in place of the plain name', () => {
    render(<SetupRail stage="workspace" />);
    const logo = screen.getByRole('img', { name: 'TruePPM' });
    // Reversed in BOTH themes: no light-mode navy, no `dark:` condition.
    expect(logo.querySelectorAll('circle.fill-reversed')).toHaveLength(2);
    expect(logo.querySelector('.fill-navy-700')).toBeNull();
    expect(screen.getByText('True')).toHaveClass('text-reversed');
    expect(screen.getByText('PPM')).toHaveClass('text-sage-400');
  });

  it('carries the grid texture on the rail surface', () => {
    render(<SetupRail stage="workspace" />);
    expect(screen.getByRole('complementary', { name: 'Setup progress' })).toHaveClass(
      'tppm-rail-grid',
    );
  });
});
