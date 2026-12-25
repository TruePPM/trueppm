import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router';
import { BoardLensBanners } from './BoardLensBanners';
import { BoardPhaseLanes } from './BoardPhaseLanes';

describe('My tasks cross-project link (#611)', () => {
  it('the active chip links to /me/work', () => {
    render(
      <MemoryRouter>
        <BoardLensBanners mineActive onClearMine={vi.fn()} debtOnly={false} onClearDebt={vi.fn()} />
      </MemoryRouter>,
    );
    expect(screen.getByRole('link', { name: 'See work across all projects →' })).toHaveAttribute(
      'href',
      '/me/work',
    );
  });

  it('the tech-debt chip does not carry it', () => {
    render(
      <MemoryRouter>
        <BoardLensBanners mineActive={false} onClearMine={vi.fn()} debtOnly onClearDebt={vi.fn()} />
      </MemoryRouter>,
    );
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });

  it('the My-tasks empty state links to /me/work', () => {
    render(
      <MemoryRouter>
        <BoardPhaseLanes
          lanes={[]}
          renderLane={() => null}
          mineActive
          onShowAllTasks={vi.fn()}
          filtered={false}
          onClearFilters={vi.fn()}
          canCreate={false}
          onAddTask={vi.fn()}
        />
      </MemoryRouter>,
    );
    expect(
      screen.getByRole('link', { name: 'See your work across all projects →' }),
    ).toHaveAttribute('href', '/me/work');
  });
});
