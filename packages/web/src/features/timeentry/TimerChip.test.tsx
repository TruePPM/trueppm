import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderLogTime, setUpLogTime, tearDownLogTime } from './logTimeTestKit';
import { PERMIT_TIMER, postsTo, server } from './logTimeTestServer';
import { TimerChip } from './TimerChip';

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

const chip = () => screen.queryByRole('group', { name: 'Running timer' });
const said = () => screen.getByTestId('timer-announcement');
const stop = () =>
  screen.getByRole('button', { name: 'Stop timer and log time on MT-T-1 · Permit submission' });

describe('TimerChip', () => {
  it('shows nothing without a timer, with its live region ready', async () => {
    renderLogTime(<TimerChip />);
    await waitFor(() => expect(server.get).toHaveBeenCalledWith('/me/timer/'));
    expect(chip()).not.toBeInTheDocument();
    expect(said()).toHaveAttribute('aria-live', 'polite');
    expect(said()).toBeEmptyDOMElement();
  });

  it('shows the time and the task, in no status color', async () => {
    server.timer = PERMIT_TIMER;
    renderLogTime(<TimerChip />);
    expect(await screen.findByText('0:42')).toBeInTheDocument();
    expect(screen.getByText('Permit submission')).toBeInTheDocument();
    expect(chip()?.className).not.toMatch(/risk|critical/);
  });

  it('turns amber and asks when it has run too long, never the critical color', async () => {
    server.timer = { ...PERMIT_TIMER, started_at: '2026-04-07T00:40:00Z', stale: true };
    renderLogTime(<TimerChip />);
    expect(await screen.findByText('Still running?')).toBeInTheDocument();
    expect(chip()).toHaveClass('bg-p1-risk-tint', 'text-p1-risk-text');
    expect(chip()?.outerHTML).not.toContain('critical');
    expect(said()).toHaveTextContent('Still running?');
  });

  it('is announced once when it starts and once when it stops, not as it ticks', async () => {
    server.timer = PERMIT_TIMER;
    renderLogTime(<TimerChip />);
    const heard: string[] = [];
    const observer = new MutationObserver(() => heard.push(said().textContent ?? ''));
    observer.observe(said(), { childList: true, characterData: true, subtree: true });

    await screen.findByText('0:42');
    vi.setSystemTime(new Date('2026-04-07T12:03:00Z'));
    await screen.findByText('0:45', undefined, { timeout: 3000 });
    fireEvent.click(stop());
    await waitFor(() => expect(said()).toHaveTextContent('Timer stopped.'));
    observer.disconnect();
    expect(heard).toEqual(['Timer running on MT-T-1 · Permit submission.', 'Timer stopped.']);
  });

  it('stops with one request for a double press, and keeps the keyboard on the page', async () => {
    server.timer = PERMIT_TIMER;
    renderLogTime(<TimerChip />);
    await screen.findByText('0:42');
    const button = stop();
    button.focus();
    act(() => {
      button.click();
      button.click();
    });
    expect(await screen.findByText('Logged 42m on MT-T-1 · Permit submission')).toBeInTheDocument();
    expect(postsTo('/me/timer/stop/')).toHaveLength(1);
    expect(screen.getByRole('main')).toHaveFocus();
  });

  it('opens the form on its task, which outlives the chip while it stops the timer', async () => {
    server.timer = PERMIT_TIMER;
    renderLogTime(<TimerChip />);
    const user = userEvent.setup();
    await user.click(
      await screen.findByRole('button', { name: 'Permit submission: open the running timer' }),
    );
    expect(screen.getByRole('dialog', { name: 'Log time' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Stop and log' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(chip()).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit' })).toBeInTheDocument();
  });
});
