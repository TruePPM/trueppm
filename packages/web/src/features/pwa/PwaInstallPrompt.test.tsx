import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { PwaInstallPrompt } from './PwaInstallPrompt';
import {
  INSTALL_NUDGE_STORAGE_KEY,
  isDismissed,
  readNudgeState,
  recordDismissal,
  shouldShowInstallNudge,
  SNOOZE_MS,
} from './installNudgePolicy';

const online = vi.hoisted(() => ({ value: true }));
vi.mock('@/hooks/useOnlineStatus', () => ({ useOnlineStatus: () => online.value }));

afterEach(() => {
  localStorage.clear();
  online.value = true;
});

describe('installNudgePolicy', () => {
  const fresh = { dismissCount: 0, lastDismissedAt: null };

  it('shows only on iOS Safari outside the installed app', () => {
    expect(shouldShowInstallNudge({ iosSafari: true, standalone: false, state: fresh })).toBe(true);
    expect(shouldShowInstallNudge({ iosSafari: true, standalone: true, state: fresh })).toBe(false);
    expect(shouldShowInstallNudge({ iosSafari: false, standalone: false, state: fresh })).toBe(
      false,
    );
  });

  it('snoozes for 30 days after one dismissal, then shows again', () => {
    const now = 1_000_000_000_000;
    const once = { dismissCount: 1, lastDismissedAt: now };
    expect(isDismissed(once, now + SNOOZE_MS - 1)).toBe(true);
    expect(isDismissed(once, now + SNOOZE_MS)).toBe(false);
  });

  it('hides for good after the second dismissal', () => {
    expect(isDismissed({ dismissCount: 2, lastDismissedAt: 0 }, Number.MAX_SAFE_INTEGER)).toBe(
      true,
    );
  });

  it('persists dismissals and survives unreadable storage', () => {
    recordDismissal(5);
    expect(readNudgeState()).toEqual({ dismissCount: 1, lastDismissedAt: 5 });
    localStorage.setItem(INSTALL_NUDGE_STORAGE_KEY, '{not json');
    expect(readNudgeState()).toEqual({ dismissCount: 0, lastDismissedAt: null });
  });
});

describe('PwaInstallPrompt', () => {
  it('renders nothing when not eligible', () => {
    const { container } = render(<PwaInstallPrompt eligible={false} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('stays out of the way while offline, without spending a dismissal', () => {
    online.value = false;
    const { container } = render(<PwaInstallPrompt eligible />);
    expect(container).toBeEmptyDOMElement();
    expect(readNudgeState().dismissCount).toBe(0);
  });

  it('sits below sheets and above the phone bar', () => {
    render(<PwaInstallPrompt eligible />);
    const card = screen.getByTestId('pwa-install-prompt');
    // jsdom has no layout: the class is the contract, the pixels are asserted in
    // e2e/pwa-install-nudge.spec.ts.
    expect(card.className).toContain('z-30');
    expect(card.className).toContain('var(--bottom-bar-height,0px)');
  });

  it('"Not now" hides the nudge and records the dismissal', async () => {
    render(<PwaInstallPrompt eligible />);
    expect(screen.getByRole('region', { name: 'Install TruePPM' })).toBeInTheDocument();
    expect(screen.getByText(/Share, then Add to Home Screen/)).toBeInTheDocument();
    // Claims only what ships: the offline copy, and nothing about time tracking here.
    expect(
      screen.getByText(/opens without a signal and shows your last My Work list/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/time tracking/i)).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Not now' }));
    expect(screen.queryByRole('region', { name: 'Install TruePPM' })).not.toBeInTheDocument();
    expect(readNudgeState().dismissCount).toBe(1);
  });

  it('"Show me how" reveals the steps, moves focus to them, and "Done" dismisses', async () => {
    render(<PwaInstallPrompt eligible />);
    await userEvent.click(screen.getByRole('button', { name: 'Show me how' }));
    const steps = screen.getByRole('list', { name: 'How to install' });
    expect(steps).toHaveFocus();
    expect(steps).toHaveTextContent('Add to Home Screen');
    expect(steps).toHaveTextContent(
      'Time you log and task status changes you make offline are saved and sent when you reconnect.',
    );
    expect(steps).not.toHaveTextContent('works offline');
    expect(screen.queryByRole('button', { name: 'Show me how' })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.queryByRole('region', { name: 'Install TruePPM' })).not.toBeInTheDocument();
  });
});
