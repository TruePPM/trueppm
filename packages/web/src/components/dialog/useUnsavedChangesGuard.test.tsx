import { describe, it, expect, vi } from 'vitest';
import { act, render, renderHook, screen } from '@testing-library/react';
import { fireEvent } from '@testing-library/react';
import { requestLeave } from '@/features/schedule/leaveGuard';
import { UnsavedChangesDialog } from './UnsavedChangesDialog';
import { useUnsavedChangesGuard } from './useUnsavedChangesGuard';

// `onClose` is a new function on every render, as most callers pass it inline, so
// the hook's Escape effect re-subscribes while the prompt is open.
function Surface() {
  const guard = useUnsavedChangesGuard({ dirty: true, onClose: () => {} });
  return (
    <>
      <button type="button" onClick={guard.requestClose}>
        Close
      </button>
      {guard.guardOpen && (
        <UnsavedChangesDialog onKeepEditing={guard.keepEditing} onDiscard={guard.discard} />
      )}
    </>
  );
}

describe('useUnsavedChangesGuard', () => {
  it('closes immediately when clean', () => {
    const onClose = vi.fn();
    const { result } = renderHook(() => useUnsavedChangesGuard({ dirty: false, onClose }));

    act(() => result.current.requestClose());
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(result.current.guardOpen).toBe(false);
  });

  it('opens the guard instead of closing when dirty', () => {
    const onClose = vi.fn();
    const { result } = renderHook(() => useUnsavedChangesGuard({ dirty: true, onClose }));

    act(() => result.current.requestClose());
    expect(onClose).not.toHaveBeenCalled();
    expect(result.current.guardOpen).toBe(true);
  });

  it('keepEditing dismisses the prompt without closing', () => {
    const onClose = vi.fn();
    const { result } = renderHook(() => useUnsavedChangesGuard({ dirty: true, onClose }));

    act(() => result.current.requestClose());
    act(() => result.current.keepEditing());
    expect(result.current.guardOpen).toBe(false);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('discard closes the prompt and runs onClose', () => {
    const onClose = vi.fn();
    const { result } = renderHook(() => useUnsavedChangesGuard({ dirty: true, onClose }));

    act(() => result.current.requestClose());
    act(() => result.current.discard());
    expect(result.current.guardOpen).toBe(false);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('Escape routes through requestClose (opens guard when dirty)', () => {
    const onClose = vi.fn();
    const { result } = renderHook(() => useUnsavedChangesGuard({ dirty: true, onClose }));

    act(() => {
      fireEvent.keyDown(document, { key: 'Escape' });
    });
    expect(result.current.guardOpen).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('does not install an Escape listener when escapeToClose is false', () => {
    const onClose = vi.fn();
    const { result } = renderHook(() =>
      useUnsavedChangesGuard({ dirty: false, onClose, escapeToClose: false }),
    );

    act(() => {
      fireEvent.keyDown(document, { key: 'Escape' });
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(result.current.guardOpen).toBe(false);
  });

  it('Escape on the open prompt keeps editing instead of raising it again', () => {
    render(<Surface />);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    fireEvent.keyDown(screen.getByRole('alertdialog'), { key: 'Escape' });
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });

  // web-rule 479: a leave that is not a router navigation (the layout switch).
  it('parks a requested leave while dirty, and Discard closes then leaves', () => {
    const calls: string[] = [];
    const { result } = renderHook(() =>
      useUnsavedChangesGuard({ dirty: true, onClose: () => calls.push('close') }),
    );
    act(() => requestLeave(() => calls.push('leave')));
    expect(result.current.guardOpen).toBe(true);
    expect(calls).toEqual([]);

    act(() => result.current.discard());
    expect(result.current.guardOpen).toBe(false);
    expect(calls).toEqual(['close', 'leave']);
  });

  it('Keep editing drops a requested leave', () => {
    const leave = vi.fn();
    const onClose = vi.fn();
    const { result } = renderHook(() => useUnsavedChangesGuard({ dirty: true, onClose }));
    act(() => requestLeave(leave));
    act(() => result.current.keepEditing());
    expect(result.current.guardOpen).toBe(false);

    // A later close must not revive the dropped leave.
    act(() => result.current.requestClose());
    act(() => result.current.discard());
    expect(leave).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('lets a leave straight through when clean, without closing', () => {
    const leave = vi.fn();
    const onClose = vi.fn();
    renderHook(() => useUnsavedChangesGuard({ dirty: false, onClose }));
    act(() => requestLeave(leave));
    expect(leave).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('does not ask when the surface registers its own leave guard', () => {
    const leave = vi.fn();
    const { result } = renderHook(() =>
      useUnsavedChangesGuard({ dirty: true, onClose: vi.fn(), guardLeave: false }),
    );
    act(() => requestLeave(leave));
    expect(leave).toHaveBeenCalledTimes(1);
    expect(result.current.guardOpen).toBe(false);
  });
});
