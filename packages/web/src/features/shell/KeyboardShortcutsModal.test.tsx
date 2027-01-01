import { render, screen, fireEvent, within } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import { KeyboardShortcutsModal } from './KeyboardShortcutsModal';
import { auditDialogsAfterEach } from '@/test/a11y';

auditDialogsAfterEach();

describe('KeyboardShortcutsModal', () => {
  it('focuses the close button on open', () => {
    render(<KeyboardShortcutsModal onClose={() => {}} />);
    expect(screen.getByRole('button', { name: /close keyboard shortcuts/i })).toHaveFocus();
  });

  it('traps focus inside the dialog — Tab cannot escape behind the scrim', () => {
    render(<KeyboardShortcutsModal onClose={() => {}} />);
    const button = screen.getByRole('button', { name: /close keyboard shortcuts/i });
    button.focus();
    expect(button).toHaveFocus();
    // The close button is the sole focusable, so the trap must cancel Tab /
    // Shift+Tab at the boundary (fireEvent returns false when the event is
    // defaultPrevented) and keep focus contained.
    expect(fireEvent.keyDown(document, { key: 'Tab' })).toBe(false);
    expect(button).toHaveFocus();
    expect(fireEvent.keyDown(document, { key: 'Tab', shiftKey: true })).toBe(false);
    expect(button).toHaveFocus();
  });

  it('lists the real, wired shortcuts (not a "coming soon" placeholder)', () => {
    render(<KeyboardShortcutsModal onClose={vi.fn()} />);
    // The dead-end placeholder must be gone (#1556).
    expect(screen.queryByText(/coming soon/i)).toBeNull();
    // Section groupings — including the new Editing group (#2058).
    expect(screen.getByRole('heading', { name: 'Global' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Command palette' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Editing' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Board' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Sprints' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Schedule (Gantt)' })).toBeInTheDocument();
    // The rebound sprint create shortcut is documented (#2162).
    expect(screen.getByText('Add a task to the active sprint')).toBeInTheDocument();
    // A representative binding from each group.
    expect(screen.getByText('Open the command palette')).toBeInTheDocument();
    expect(screen.getByText('Show or hide the sidebar')).toBeInTheDocument();
    expect(screen.getByText('Run the selected action')).toBeInTheDocument();
    expect(screen.getByText('Next card in column')).toBeInTheDocument();
    // The keyboard-reschedule bindings are documented (#1742). Enter opens
    // details; Shift+Enter / R reschedules (#2205).
    expect(screen.getByText('Open the focused task details')).toBeInTheDocument();
    expect(screen.getByText('Reschedule the selected task (or R)')).toBeInTheDocument();
    expect(screen.getByText('Nudge by one working day')).toBeInTheDocument();
  });

  it('documents the previously-omitted wired bindings (#2058)', () => {
    render(<KeyboardShortcutsModal onClose={vi.fn()} />);
    // The global `?` hotkey is self-documenting.
    expect(screen.getByText('Show keyboard shortcuts')).toBeInTheDocument();
    // ⌘S save (SettingsShell + TaskDetailDrawer, rules 115/217).
    expect(screen.getByText('Save your changes')).toBeInTheDocument();
    // Continuous zoom / fit (rules 127/129).
    expect(screen.getByText('Zoom in or out')).toBeInTheDocument();
    expect(screen.getByText('Fit the schedule to the project')).toBeInTheDocument();
    // Drag-to-pan (rules 130/131).
    expect(screen.getByText('Hold and drag to pan (or middle-drag)')).toBeInTheDocument();
    // Build-mode sibling reorder (#347) — the schedule reorder binding.
    expect(screen.getByText('Reorder a task among siblings (build mode)')).toBeInTheDocument();
  });

  it('cross-links the Schedule build cheatsheet (#2058)', () => {
    render(<KeyboardShortcutsModal onClose={vi.fn()} />);
    expect(screen.getByText(/Schedule build mode has more editing keys/i)).toBeInTheDocument();
  });

  it('lists My Work and author-mode bindings (#1783)', () => {
    render(<KeyboardShortcutsModal onClose={vi.fn()} />);
    expect(screen.getByRole('heading', { name: 'My Work' })).toBeInTheDocument();
    expect(screen.getByText('Log time on the focused task row')).toBeInTheDocument();
    expect(screen.getByText('Toggle Read mode')).toBeInTheDocument();
    expect(screen.getByText('Show dependencies')).toBeInTheDocument();
  });

  it.each([
    ['Command palette', 'Pin or unpin the highlighted project or program', ['Alt', 'P']],
    ['Board', 'Hold and drag to pan the board', ['Space']],
    ['Board (new layout)', 'Move between cards', ['↑', '↓', '←', '→']],
    ['Board (new layout)', 'Pick up the focused card, or drop it', ['Space']],
    ['Board (new layout)', 'Choose a column for the picked-up card', ['←', '→']],
    ['Board (new layout)', 'Put the picked-up card back', ['Esc']],
    ['Board (new layout)', 'Delete the focused card', ['⌫', 'Del']],
    ['Board (new layout)', 'Undo the last card delete, or applying a template', ['CtrlZ']],
    ['Schedule (Gantt)', 'Export the schedule', ['Ctrl⇧E']],
    ['Schedule (Gantt)', 'Give a reason for your latest change to a committed plan', ['Alt', 'W']],
    ['Schedule (Gantt)', 'Undo applying a template to the schedule', ['CtrlZ']],
    ['Product backlog', 'Undo the last paste or delete, or applying a template', ['CtrlZ']],
    ['Program backlog', 'Search the program backlog', ['/']],
    ['Program backlog', 'Pull the selected item into a project', ['P']],
    ['Program backlog', 'Move the focused item up or down the ranking', ['Alt', '↑', '↓']],
    ['Grid', 'Rename the focused row', ['F2']],
    ['Grid', 'Delete selected rows', ['⌫', 'Del']],
    ['Grid', 'Undo the last row delete', ['CtrlZ']],
    ['Grid', 'Move between rows (outline)', ['↑', '↓']],
    ['Grid', 'Outdent or indent the selected row (outline)', ['Alt', '←', '→']],
    ['Grid', 'Move the selected row among its siblings (outline)', ['Alt', '↑', '↓']],
  ])('lists under %s: %s (#1783)', (heading, label, keys) => {
    render(<KeyboardShortcutsModal onClose={vi.fn()} />);
    const group = screen.getByRole('heading', { name: heading }).closest('section')!;
    const row = within(group).getByText(label).closest('div')!;
    expect([...row.querySelectorAll('kbd')].map((k) => k.textContent)).toEqual(keys);
  });

  it('renders the OS modifier chip for the command palette shortcut', () => {
    render(<KeyboardShortcutsModal onClose={vi.fn()} />);
    // jsdom is not a Mac → modifierKeyLabel() resolves to "Ctrl".
    expect(screen.getByText('CtrlK')).toBeInTheDocument();
    expect(screen.getByText('CtrlB')).toBeInTheDocument();
    // ⌘S save chip resolves to Ctrl too.
    expect(screen.getByText('CtrlS')).toBeInTheDocument();
  });

  it('calls onClose when Escape is pressed', () => {
    const onClose = vi.fn();
    render(<KeyboardShortcutsModal onClose={onClose} />);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('calls onClose when the close button is clicked', () => {
    const onClose = vi.fn();
    render(<KeyboardShortcutsModal onClose={onClose} />);
    fireEvent.click(screen.getByRole('button', { name: /close keyboard shortcuts/i }));
    expect(onClose).toHaveBeenCalledOnce();
  });
});
