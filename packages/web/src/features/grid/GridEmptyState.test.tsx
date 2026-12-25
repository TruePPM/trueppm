import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import { GridEmptyState, GridFilteredEmptyState } from './GridEmptyState';

describe('GridEmptyState', () => {
  it('renders the zero-task empty state without a CTA when no handler is given', () => {
    render(<GridEmptyState />);
    expect(screen.getByText('No tasks yet')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '+ Add task' })).not.toBeInTheDocument();
  });

  it('renders the add-task CTA and calls it', () => {
    const onAddTask = vi.fn();
    render(<GridEmptyState onAddTask={onAddTask} />);
    fireEvent.click(screen.getByRole('button', { name: '+ Add task' }));
    expect(onAddTask).toHaveBeenCalledOnce();
  });
});

describe('GridFilteredEmptyState', () => {
  it('says nothing matched and clears the filters', () => {
    const onClear = vi.fn();
    render(<GridFilteredEmptyState onClear={onClear} />);
    expect(screen.getByText('No tasks match these filters')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(onClear).toHaveBeenCalledOnce();
  });
});
