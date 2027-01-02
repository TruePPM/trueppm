import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import { ComposerDirtyProvider } from '@/features/schedule/ComposerDirtyContext';
import { CardPopoverLogTime } from './CardPopoverLogTime';

vi.mock('@/hooks/useTimeEntry', () => ({
  todayIso: () => '2026-05-10',
  useDeleteTimeEntry: () => ({ mutate: vi.fn() }),
}));
vi.mock('@/hooks/useCreateTimeEntry', () => ({
  useCreateTimeEntry: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));

function renderForm() {
  const onDirtyChange = vi.fn();
  const view = render(
    <ComposerDirtyProvider onDirtyChange={onDirtyChange}>
      <CardPopoverLogTime
        taskId="t1"
        taskName="Pour slab"
        taskShortId="T-1"
        projectId="p1"
        projectName="Apollo"
        onLogged={vi.fn()}
        onCancel={vi.fn()}
      />
    </ComposerDirtyProvider>,
  );
  return { ...view, onDirtyChange };
}

describe('CardPopoverLogTime unsaved text (#1669, #2153)', () => {
  it.each(['Hours', 'Note (optional)'])('reports %s as unsaved until it is emptied', (label) => {
    const { onDirtyChange } = renderForm();
    expect(onDirtyChange).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText(label), { target: { value: '2' } });
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);

    fireEvent.change(screen.getByLabelText(label), { target: { value: '' } });
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
  });

  it('clears its contribution when the form unmounts', () => {
    const { onDirtyChange, unmount } = renderForm();
    fireEvent.change(screen.getByLabelText('Hours'), { target: { value: '2' } });
    unmount();
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
  });
});
