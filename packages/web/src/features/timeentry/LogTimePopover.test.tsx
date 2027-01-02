import { fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useRef, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LogTimeButton } from './LogTimeButton';
import { LogTimePopover } from './LogTimePopover';
import { onPhone, renderLogTime, setUpLogTime, tearDownLogTime } from './logTimeTestKit';
import { REVIEW } from './logTimeTestServer';

vi.mock('@/api/client', async () => {
  const { server: fake } = await import('./logTimeTestServer');
  return {
    apiClient: { get: fake.get, post: fake.post, patch: fake.patch, delete: fake.delete },
  };
});

beforeEach(() => {
  setUpLogTime();
});
afterEach(tearDownLogTime);

const trigger = () => screen.getByRole('button', { name: 'Log time' });
const dialog = () => screen.queryByRole('dialog', { name: 'Log time' });

async function open() {
  const user = userEvent.setup();
  renderLogTime(<LogTimeButton task={REVIEW} />);
  await user.click(trigger());
  expect(dialog()).toBeInTheDocument();
  return user;
}

describe.each([
  ['anchored', () => undefined],
  ['bottom sheet', onPhone],
])('LogTimePopover, %s', (_name, size) => {
  beforeEach(size);

  it('returns focus to what opened it after Escape, Close and logging', async () => {
    const user = await open();
    await user.keyboard('{Escape}');
    expect(dialog()).not.toBeInTheDocument();
    expect(trigger()).toHaveFocus();

    await user.click(trigger());
    await user.click(screen.getByRole('button', { name: 'Close' }));
    expect(trigger()).toHaveFocus();

    await user.click(trigger());
    await user.click(screen.getByRole('button', { name: '1h' }));
    await user.click(screen.getByRole('button', { name: 'Log 1:00' }));
    await waitFor(() => expect(dialog()).not.toBeInTheDocument());
    expect(trigger()).toHaveFocus();
  });

  it('leaves focus alone when the person goes to the timesheet', async () => {
    const user = await open();
    await user.click(screen.getByRole('link', { name: 'Open timesheet' }));
    expect(dialog()).not.toBeInTheDocument();
    expect(trigger()).not.toHaveFocus();
  });

  it('keeps its Escape from a surface underneath', async () => {
    const user = await open();
    const underneath = vi.fn();
    document.addEventListener('keydown', underneath);
    await user.keyboard('{Escape}');
    document.removeEventListener('keydown', underneath);
    expect(underneath).not.toHaveBeenCalled();
  });
});

describe('LogTimePopover', () => {
  it('is a sheet with a scrim on a phone and an anchored panel above', async () => {
    onPhone();
    await open();
    expect(screen.getByTestId('bottom-sheet-scrim')).toBeInTheDocument();
  });

  it('closes on a press outside', async () => {
    await open();
    expect(screen.queryByTestId('bottom-sheet-scrim')).not.toBeInTheDocument();
    fireEvent.pointerDown(document.body);
    expect(dialog()).not.toBeInTheDocument();
  });

  it('sends focus to the page when what opened it is gone', async () => {
    function Vanishing() {
      const ref = useRef<HTMLButtonElement>(null);
      const [state, setState] = useState<'idle' | 'open' | 'done'>('idle');
      return (
        <>
          {state !== 'done' && (
            <button ref={ref} type="button" onClick={() => setState('open')}>
              Open
            </button>
          )}
          {state === 'open' && (
            <LogTimePopover task={REVIEW} anchorRef={ref} onClose={() => setState('done')} />
          )}
        </>
      );
    }
    const user = userEvent.setup();
    renderLogTime(<Vanishing />);
    await user.click(screen.getByRole('button', { name: 'Open' }));
    await user.keyboard('{Escape}');
    expect(screen.getByRole('main')).toHaveFocus();
  });
});
