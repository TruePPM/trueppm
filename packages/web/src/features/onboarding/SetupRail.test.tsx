import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { CompactProgress, SetupRail } from './SetupRail';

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

describe('CompactProgress', () => {
  it.each([
    ['workspace', 'Workspace', 1, ['active', 'upcoming', 'upcoming']],
    ['first_project', 'First project', 2, ['done', 'active', 'upcoming']],
    ['invite', 'Invite', 3, ['done', 'done', 'active']],
  ] as const)('on %s fills one segment per stage reached', (stage, label, step, states) => {
    const { container } = render(<CompactProgress stage={stage} />);
    const strip = screen.getByRole('group', { name: 'Setup progress' });
    expect(within(strip).getByText(label)).toBeInTheDocument();
    expect(within(strip).getByText(`Step ${step} of 3`)).toBeInTheDocument();
    const segments = [...container.querySelectorAll('[data-state]')];
    expect(segments.map((s) => s.getAttribute('data-state'))).toEqual(states);
    expect(segments.map((s) => s.classList.contains('bg-gantt-semantic-on-track'))).toEqual(
      states.map((s) => s !== 'upcoming'),
    );
  });
});
