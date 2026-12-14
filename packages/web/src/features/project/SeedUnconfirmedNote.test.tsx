import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';

import { SeedUnconfirmedNote } from './SeedUnconfirmedNote';

const renderNote = (unownedTasks?: number, unconfirmedMilestones?: number) =>
  render(
    <MemoryRouter>
      <SeedUnconfirmedNote
        projectId="p1"
        unownedTasks={unownedTasks}
        unconfirmedMilestones={unconfirmedMilestones}
      />
    </MemoryRouter>,
  );

describe('SeedUnconfirmedNote (#3086)', () => {
  it('states both counts and links to the Schedule', () => {
    renderNote(3, 1);
    expect(screen.getByRole('note')).toHaveTextContent(
      '3 tasks have no owner and 1 milestone is unconfirmed',
    );
    expect(screen.getByRole('link')).toHaveAttribute('href', '/projects/p1/schedule');
  });

  it('renders nothing when there is nothing to flag, or no counts', () => {
    renderNote(0, 0);
    renderNote();
    expect(screen.queryByRole('note')).toBeNull();
  });
});
