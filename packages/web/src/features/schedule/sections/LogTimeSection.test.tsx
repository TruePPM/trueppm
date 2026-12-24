import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { LogTimeSection } from './LogTimeSection';

const demo = vi.hoisted(() => ({ isDemoReadOnly: false }));
vi.mock('@/hooks/useDemoMode', () => ({ useDemoMode: () => demo }));
vi.mock('@/hooks/useProject', () => ({ useProject: () => ({ data: { name: 'Apollo' } }) }));
vi.mock('@/hooks/useScheduleTasks', () => ({
  useScheduleTasks: () => ({
    tasks: [{ id: 't1', name: 'Pour slab', shortId: '00A1', qualifiedId: 'PLAT-T-1' }],
  }),
}));
vi.mock('@/features/board/BoardCardPopover/CardPopoverLogTime', () => ({
  CardPopoverLogTime: ({
    taskName,
    taskShortId,
    onCancel,
  }: {
    taskName: string;
    taskShortId: string;
    onCancel: () => void;
  }) => (
    <button type="button" data-short-id={taskShortId} onClick={onCancel}>
      form for {taskName}
    </button>
  ),
}));

beforeEach(() => {
  demo.isDemoReadOnly = false;
});

describe('LogTimeSection', () => {
  it('expands the form for this task and collapses on cancel', () => {
    render(<LogTimeSection taskId="t1" projectId="p1" />);
    fireEvent.click(screen.getByRole('button', { name: 'Log hours' }));
    fireEvent.click(screen.getByRole('button', { name: 'form for Pour slab' }));
    expect(screen.queryByRole('button', { name: 'form for Pour slab' })).toBeNull();
  });

  it('passes the qualified id to the form, never the raw short id', () => {
    render(<LogTimeSection taskId="t1" projectId="p1" />);
    fireEvent.click(screen.getByRole('button', { name: 'Log hours' }));
    expect(screen.getByRole('button', { name: 'form for Pour slab' })).toHaveAttribute(
      'data-short-id',
      'PLAT-T-1',
    );
  });

  it('is disabled with a note in the read-only demo', () => {
    demo.isDemoReadOnly = true;
    render(<LogTimeSection taskId="t1" projectId="p1" />);
    expect(screen.getByRole('button', { name: 'Log hours' })).toBeDisabled();
  });
});
