import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { LogTimeTask } from '@/features/timeentry/timeEditStore';
import { LogTimeSection } from './LogTimeSection';

const demo = vi.hoisted(() => ({ isDemoReadOnly: false }));
vi.mock('@/hooks/useDemoMode', () => ({ useDemoMode: () => demo }));
vi.mock('@/hooks/useProject', () => ({ useProject: () => ({ data: { name: 'Apollo' } }) }));
vi.mock('@/hooks/useScheduleTasks', () => ({
  useScheduleTasks: () => ({
    tasks: [{ id: 't1', name: 'Pour slab', shortId: '00A1', qualifiedId: 'PLAT-T-1' }],
  }),
}));
// The shared form has its own tests; this section only chooses the task and shows it.
vi.mock('@/features/timeentry/InlineLogTimeForm', () => ({
  InlineLogTimeForm: ({ task, onCancel }: { task: LogTimeTask; onCancel: () => void }) => (
    <button type="button" data-ref={task.ref} data-project={task.projectName} onClick={onCancel}>
      form for {task.name}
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
    const form = screen.getByRole('button', { name: 'form for Pour slab' });
    expect(form).toHaveAttribute('data-ref', 'PLAT-T-1');
    expect(form).toHaveAttribute('data-project', 'Apollo');
  });

  it('is disabled with a note in the read-only demo', () => {
    demo.isDemoReadOnly = true;
    render(<LogTimeSection taskId="t1" projectId="p1" />);
    expect(screen.getByRole('button', { name: 'Log hours' })).toBeDisabled();
  });
});
