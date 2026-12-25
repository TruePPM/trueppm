import { describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { BuildModeCheatsheet } from './BuildModeCheatsheet';
import { auditDialogsAfterEach } from '@/test/a11y';

auditDialogsAfterEach();

describe('BuildModeCheatsheet — visibility', () => {
  it('renders nothing when closed', () => {
    render(<BuildModeCheatsheet open={false} onClose={vi.fn()} />);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('renders the dialog when open', () => {
    render(<BuildModeCheatsheet open={true} onClose={vi.fn()} />);
    expect(screen.getByRole('dialog', { name: 'Schedule shortcuts' })).toBeInTheDocument();
  });

  it('renders every section (#475+#477 added "Quick actions" and "Dependencies"; #2727 added "Creating rows")', () => {
    render(<BuildModeCheatsheet open={true} onClose={vi.fn()} />);
    expect(screen.getByText('Selecting rows')).toBeInTheDocument();
    expect(screen.getByText('Editing cells')).toBeInTheDocument();
    expect(screen.getByText('Creating rows')).toBeInTheDocument();
    expect(screen.getByText('Structuring (the WBS tree)')).toBeInTheDocument();
    expect(screen.getByText('Quick actions')).toBeInTheDocument();
    expect(screen.getByText('Dependencies')).toBeInTheDocument();
    expect(screen.getByText('Help')).toBeInTheDocument();
  });

  it('shows Space → Mark complete and ⌘D → Duplicate in Quick actions (#477)', () => {
    render(<BuildModeCheatsheet open={true} onClose={vi.fn()} />);
    expect(screen.getByText('Mark complete / un-complete focused row')).toBeInTheDocument();
    expect(screen.getByText('Duplicate row and its subtree')).toBeInTheDocument();
  });

  // #2727: Enter no longer opens the task drawer in build mode — it creates a
  // row. The cheatsheet previously still said "Open task drawer" (stale).
  it('documents the three Enter row-creation variants, not "Open task drawer"', () => {
    render(<BuildModeCheatsheet open={true} onClose={vi.fn()} />);
    expect(screen.getByText('New row below, same level')).toBeInTheDocument();
    expect(screen.getByText('New row above, same level')).toBeInTheDocument();
    expect(screen.getByText('New child row (one level deeper)')).toBeInTheDocument();
    expect(screen.queryByText('Open task drawer')).not.toBeInTheDocument();
  });

  it('documents Alt+Up/Down row move alongside indent/outdent', () => {
    render(<BuildModeCheatsheet open={true} onClose={vi.fn()} />);
    expect(screen.getByText('Move row (and its subtree) up')).toBeInTheDocument();
    expect(screen.getByText('Move row (and its subtree) down')).toBeInTheDocument();
  });

  it('teaches the three structure chords — the only route while the buttons ship off (#2955)', () => {
    // `displayOptions.structureButtons` defaults false, so for most users this sheet and
    // the selection hint strip are where Group / Ungroup are discoverable at all. And the
    // ⌥⌘P row is the only place the rebind off ⌘P is stated to a user.
    render(<BuildModeCheatsheet open={true} onClose={vi.fn()} />);
    expect(
      screen.getByText('Group the selected rows into a phase — name it last'),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        'Ungroup this phase — its rows come up one level, keeping links and owners',
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText('New phase, with its first task already in it'),
    ).toBeInTheDocument();
    expect(
      screen.getByText('Extend the selection to the row you click'),
    ).toBeInTheDocument();
  });

  it('describes hover chain reveal in the Dependencies section (#475)', () => {
    render(<BuildModeCheatsheet open={true} onClose={vi.fn()} />);
    expect(
      screen.getByText('Reveal predecessor (blue) and successor (green) chain'),
    ).toBeInTheDocument();
  });
});

describe('BuildModeCheatsheet — dismissal', () => {
  it('Esc closes', () => {
    const onClose = vi.fn();
    render(<BuildModeCheatsheet open={true} onClose={onClose} />);
    // useFocusTrap's Escape handler listens on `document`, not `window`.
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('? closes (toggles)', () => {
    const onClose = vi.fn();
    render(<BuildModeCheatsheet open={true} onClose={onClose} />);
    fireEvent.keyDown(window, { key: '?' });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('clicking the backdrop closes', () => {
    const onClose = vi.fn();
    render(<BuildModeCheatsheet open={true} onClose={onClose} />);
    // The backdrop is the role="presentation" wrapper; the dialog stops bubbling.
    const backdrop = document.querySelector('[role="presentation"]') as HTMLElement;
    fireEvent.click(backdrop);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('clicking inside the dialog does NOT close', () => {
    const onClose = vi.fn();
    render(<BuildModeCheatsheet open={true} onClose={onClose} />);
    fireEvent.click(screen.getByText('Schedule shortcuts'));
    expect(onClose).not.toHaveBeenCalled();
  });

  it('Close button calls onClose', () => {
    const onClose = vi.fn();
    render(<BuildModeCheatsheet open={true} onClose={onClose} />);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('X button calls onClose', () => {
    const onClose = vi.fn();
    render(<BuildModeCheatsheet open={true} onClose={onClose} />);
    fireEvent.click(screen.getByLabelText('Close shortcuts'));
    expect(onClose).toHaveBeenCalledOnce();
  });
});
