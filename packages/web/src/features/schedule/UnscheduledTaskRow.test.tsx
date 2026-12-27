import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { Task } from '@/types';
import { UnscheduledTaskRow } from './UnscheduledTaskRow';

const task = { id: 't1', wbs: '2.8', name: 'Signage order' } as Task;

function move(to: number) {
  fireEvent.pointerMove(window, { clientX: to, clientY: 10 });
}

describe('UnscheduledTaskRow', () => {
  it('starts a drag only past the threshold, and only once', () => {
    const onDragStart = vi.fn();
    render(<UnscheduledTaskRow task={task} onDragStart={onDragStart} />);
    fireEvent.pointerDown(screen.getByText('Signage order'), {
      button: 0,
      clientX: 10,
      clientY: 10,
    });
    move(12);
    expect(onDragStart).not.toHaveBeenCalled();
    move(20);
    move(40);
    expect(onDragStart).toHaveBeenCalledTimes(1);
    expect(onDragStart).toHaveBeenCalledWith(task, 20, 10);
  });

  it('does not drag from a control in the row', () => {
    const onDragStart = vi.fn();
    render(
      <UnscheduledTaskRow task={task} onDragStart={onDragStart}>
        <button type="button">Set date</button>
      </UnscheduledTaskRow>,
    );
    fireEvent.pointerDown(screen.getByRole('button'), { button: 0, clientX: 10, clientY: 10 });
    move(60);
    expect(onDragStart).not.toHaveBeenCalled();
  });

  it('forgets a press that was released before it became a drag', () => {
    const onDragStart = vi.fn();
    render(<UnscheduledTaskRow task={task} onDragStart={onDragStart} />);
    fireEvent.pointerDown(screen.getByText('Signage order'), {
      button: 0,
      clientX: 10,
      clientY: 10,
    });
    fireEvent.pointerUp(window);
    move(60);
    expect(onDragStart).not.toHaveBeenCalled();
  });

  it('says a note beside the name', () => {
    render(<UnscheduledTaskRow task={task} note="has successors only" />);
    expect(screen.getByRole('listitem')).toHaveTextContent('Signage orderhas successors only');
  });
});
