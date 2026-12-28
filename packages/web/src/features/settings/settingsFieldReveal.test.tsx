import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FieldRow } from './SettingsShell';
import { revealSettingsField } from './settingsFields';

afterEach(() => {
  vi.useRealTimers();
});

describe('revealSettingsField (#2324)', () => {
  it('waits for a late field, focuses its control and rings it for a moment', async () => {
    vi.useFakeTimers();
    const root = document.body.appendChild(document.createElement('div'));
    const done = vi.fn();
    revealSettingsField(root, 'Run history limit', done);
    await vi.advanceTimersByTimeAsync(200);
    expect(done).not.toHaveBeenCalled();

    render(
      <FieldRow label="Run history limit">
        <input aria-label="limit" />
      </FieldRow>,
      { container: root },
    );
    await vi.advanceTimersByTimeAsync(0);

    expect(done).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('textbox', { name: 'limit' })).toHaveFocus();
    const row = root.querySelector('[data-settings-field="Run history limit"]');
    expect(row).toHaveClass('outline-2');
    await vi.advanceTimersByTimeAsync(3000);
    expect(row).not.toHaveClass('outline-2');
    root.remove();
  });

  it('gives up quietly when the field never renders', async () => {
    vi.useFakeTimers();
    const done = vi.fn();
    revealSettingsField(document.body, 'Nope', done);
    await vi.advanceTimersByTimeAsync(9000);
    expect(done).toHaveBeenCalledTimes(1);
  });
});
