import { screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import { renderWithProviders } from '@/test/utils';
import { ComposerDirtyProvider } from '../ComposerDirtyContext';
import { GuardrailNotice } from './GuardrailNotice';
import { SubtasksSection } from './SubtasksSection';

/**
 * Drawer inputs report unsaved text so a close or task swap asks first (#2153).
 */
vi.mock('@/hooks/useScheduleTasks', () => ({
  useScheduleTasks: () => ({ tasks: [{ id: 't1', name: 'Pour slab', isSubtask: false }] }),
}));
vi.mock('@/hooks/useTaskMutations', () => ({
  useCreateTask: () => ({ mutate: vi.fn(), isPending: false }),
}));

describe('drawer inputs and unsaved text', () => {
  it('reports a typed subtask name', () => {
    const onDirtyChange = vi.fn();
    renderWithProviders(
      <ComposerDirtyProvider onDirtyChange={onDirtyChange}>
        <SubtasksSection taskId="t1" projectId="p1" canEdit />
      </ComposerDirtyProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: /add subtask/i }));
    expect(onDirtyChange).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('New subtask name'), { target: { value: 'Cure' } });
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
  });

  it('reports a typed guardrail override note', () => {
    const onDirtyChange = vi.fn();
    renderWithProviders(
      <ComposerDirtyProvider onDirtyChange={onDirtyChange}>
        <GuardrailNotice
          warnings={[{ rule: 'phase_work', detail: 'Phases group work.' } as never]}
          onUndo={vi.fn()}
          onKeep={vi.fn()}
        />
      </ComposerDirtyProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: /note|reason/i }));
    fireEvent.change(screen.getByLabelText(/Override note/i), { target: { value: 'ok' } });
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
  });
});
