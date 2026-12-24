import { renderHook, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { renderWithRouter } from '@/test/utils';
import { useColumnWidths } from '@/hooks/useColumnWidths';
import type { Task } from '@/types';
import { TaskListRow } from './TaskListRow';

const base = {
  id: 't1',
  wbs: '1.1',
  name: 'Design',
  start: '2026-10-05',
  finish: '2026-10-15',
  duration: 10,
  progress: 50,
  parentId: null,
  isCritical: false,
  isComplete: false,
  isSummary: false,
  isMilestone: false,
  status: 'NOT_STARTED',
  assignees: [],
  notes: '',
} as Task;

function draw(over: Partial<Task>, state?: 'match' | 'context' | 'dim', note?: string) {
  const { widths, visible } = renderHook(() => useColumnWidths()).result.current;
  renderWithRouter(
    <TaskListRow
      task={{ ...base, ...over }}
      level={1}
      widths={widths}
      visible={visible}
      hasChildren={false}
      isExpanded={false}
      onToggleId={vi.fn()}
      filterState={state}
      filterNote={note}
    />,
  );
  return screen.getByTestId('row-task-name');
}

describe('a Schedule row under a filter', () => {
  it('is quieter and says why when it does not match, without fading its text', () => {
    const name = draw({}, 'dim', "doesn't match filter");
    expect(screen.getByRole('row')).toHaveAttribute('aria-description', "doesn't match filter");
    expect(name).toHaveClass('text-neutral-text-secondary');
    // Opacity on the row would take 12px text below 4.5:1.
    expect(screen.getByRole('row').className).not.toMatch(/opacity-/);
  });

  it('keeps critical red whether or not the row matches', () => {
    expect(draw({ isCritical: true }, 'dim', "doesn't match filter")).toHaveClass(
      'text-semantic-critical',
    );
  });

  it('marks a match with an accent, not with contrast alone', () => {
    const name = draw({}, 'match');
    expect(name).toHaveClass('text-neutral-text-primary');
    const cell = document.querySelector('[data-filter-state="match"]');
    expect(cell?.className).toContain('shadow-[inset_3px');
    expect(screen.getByRole('row')).not.toHaveAttribute('aria-description');
  });

  it('counts the matches inside a phase that does not match itself', () => {
    draw({ isSummary: true }, 'context', '1 of 4 match');
    expect(screen.getByTestId('row-filter-hint')).toHaveTextContent('1 of 4 match');
  });

  it('is unchanged when nothing is filtering', () => {
    expect(draw({})).toHaveClass('text-neutral-text-primary');
    expect(document.querySelector('[data-filter-state]')).toBeNull();
  });
});
