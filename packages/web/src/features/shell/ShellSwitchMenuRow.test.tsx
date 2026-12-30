import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useToastStore } from '@/components/Toast';
import { useLeaveGuard } from '@/features/schedule/leaveGuard';
import { useSettingsSaveStore } from '@/features/settings/hooks/useSettingsSaveStore';
import { SHELL_V2_FLAG } from '@/features/shell2/shellFlag';
import { isFeatureFlagEnabled } from '@/lib/featureFlags';

import { ShellSwitchMenuRow } from './ShellSwitchMenuRow';

const onClose = vi.fn();
const message = () => useToastStore.getState().transient?.message;

// Stands in for the task drawer holding unsent composer text.
function DirtyHost() {
  const guard = useLeaveGuard({ dirty: true });
  return guard.guardOpen ? (
    <>
      <button type="button" onClick={guard.keepEditing}>
        Keep editing
      </button>
      <button type="button" onClick={guard.discard}>
        Discard
      </button>
    </>
  ) : null;
}

function renderRow() {
  render(
    <>
      <main id="main-content" tabIndex={-1} />
      <ShellSwitchMenuRow onClose={onClose} className="" />
    </>,
  );
}

beforeEach(() => {
  localStorage.clear();
  onClose.mockReset();
  useToastStore.setState({ transient: null });
});
afterEach(() => act(() => useSettingsSaveStore.getState().reset()));

describe('ShellSwitchMenuRow', () => {
  it('offers the previous layout by default, saves the choice, and offers the way back', () => {
    renderRow();
    fireEvent.click(screen.getByRole('button', { name: 'Switch to previous layout' }));
    expect(onClose).toHaveBeenCalledOnce();
    expect(JSON.parse(localStorage.getItem('trueppm.featureFlags') ?? '{}')).toEqual({
      [SHELL_V2_FLAG]: false,
    });
    expect(screen.getByRole('main')).toHaveFocus();
    expect(message()).toMatch(/which 0\.6 removes/);

    fireEvent.click(screen.getByRole('button', { name: 'Switch to new layout' }));
    expect(isFeatureFlagEnabled(SHELL_V2_FLAG)).toBe(true);
    expect(screen.getByRole('button', { name: 'Switch to previous layout' })).toBeInTheDocument();
  });

  it('refuses while a settings form is unsaved, because switching would drop the edits', () => {
    act(() =>
      useSettingsSaveStore
        .getState()
        .register('general', { dirty: true, apiReady: true, onSave: vi.fn(), onReset: vi.fn() }),
    );
    renderRow();
    fireEvent.click(screen.getByRole('button', { name: 'Switch to previous layout' }));
    expect(isFeatureFlagEnabled(SHELL_V2_FLAG)).toBe(true);
    expect(message()).toBe('Save or discard your settings changes, then switch layouts.');
  });

  it('asks whoever holds unsent text first, and switches only on Discard', () => {
    render(<DirtyHost />);
    renderRow();
    fireEvent.click(screen.getByRole('button', { name: 'Switch to previous layout' }));
    expect(isFeatureFlagEnabled(SHELL_V2_FLAG)).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(isFeatureFlagEnabled(SHELL_V2_FLAG)).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Switch to previous layout' }));
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(isFeatureFlagEnabled(SHELL_V2_FLAG)).toBe(false);
    expect(message()).toMatch(/which 0\.6 removes/);
  });
});
