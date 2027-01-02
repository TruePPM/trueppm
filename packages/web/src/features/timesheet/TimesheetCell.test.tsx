import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import { TimesheetCell } from './TimesheetCell';

function renderCell(overrides: Partial<Parameters<typeof TimesheetCell>[0]> = {}) {
  const onSave = vi.fn();
  render(
    <TimesheetCell
      minutes={120}
      editable
      entryCount={1}
      isWeekend={false}
      isToday={false}
      ariaLabel="ENG-1 Build, Mon 15"
      onSave={onSave}
      {...overrides}
    />,
  );
  return { onSave };
}

describe('TimesheetCell', () => {
  it('shows the committed value as h:mm in the editable input', () => {
    renderCell({ minutes: 150 });
    expect(screen.getByRole('textbox')).toHaveValue('2:30');
  });

  it('parses typed hours and commits the new minutes on Enter', () => {
    const { onSave } = renderCell({ minutes: 120 });
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: '2:30' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSave).toHaveBeenCalledExactlyOnceWith(150);
  });

  it('reverts and does not save on Escape', () => {
    const { onSave } = renderCell({ minutes: 120 });
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: '9' } });
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(onSave).not.toHaveBeenCalled();
    expect(input).toHaveValue('2:00');
  });

  it('reverts unparseable input without saving', () => {
    const { onSave } = renderCell({ minutes: 120 });
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'not-hours' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSave).not.toHaveBeenCalled();
    expect(input).toHaveValue('2:00');
  });

  it('does not save when the value is unchanged', () => {
    const { onSave } = renderCell({ minutes: 120 });
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: '2:00' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSave).not.toHaveBeenCalled();
  });

  it('commits the edited value on blur', () => {
    const { onSave } = renderCell({ minutes: 120 });
    const input = screen.getByRole('textbox');
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: '4' } });
    fireEvent.blur(input);
    expect(onSave).toHaveBeenCalledExactlyOnceWith(240);
  });

  it('renders an inline validation reason and marks the input invalid (#1945)', () => {
    renderCell({ errorText: 'Entry date cannot be in the future.' });
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('Entry date cannot be in the future.');
    const input = screen.getByRole('textbox');
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(input.getAttribute('aria-describedby')?.split(' ')).toContain(alert.id);
  });

  it('shows no alert when there is no error', () => {
    renderCell();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('textbox')).not.toHaveAttribute('aria-invalid');
  });

  it('renders a cell with several entries as a button that opens them (ADR-1810)', () => {
    const onOpenList = vi.fn();
    renderCell({ editable: false, entryCount: 3, minutes: 180, onOpenList });
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    const button = screen.getByRole('button', { name: /3:00, 3 entries — open the list/ });
    expect(button).toHaveAttribute('aria-haspopup', 'dialog');
    expect(button).toHaveAttribute('aria-expanded', 'false');
    expect(button).toHaveTextContent('3:00· 3');
    fireEvent.click(button);
    expect(onOpenList).toHaveBeenCalledOnce();
  });

  it('says "1 entry", with no count, for one entry that cannot be typed over', () => {
    renderCell({ editable: false, entryCount: 1, minutes: 60, onOpenList: vi.fn() });
    const button = screen.getByRole('button', { name: /1 entry — open the list/ });
    expect(button).not.toHaveAccessibleName(/1 entries/);
    expect(button).toHaveTextContent('1:00');
    expect(button).not.toHaveTextContent('·');
  });

  it('a submitted cell with time names the Withdraw remedy, not My Work (#2174)', () => {
    renderCell({ editable: false, entryCount: 1, minutes: 300, readOnlyReason: 'submitted' });
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    const cell = screen.getByRole('gridcell');
    expect(cell).toHaveAttribute('aria-readonly', 'true');
    // Correct remedy, correct value; no "N entries" grammar and no "edit on My Work".
    expect(cell).toHaveAccessibleName(
      /5:00 — week submitted, withdraw to edit \(Withdraw, in the banner above\)/,
    );
    expect(cell).not.toHaveAccessibleName(/entries/);
    expect(cell).not.toHaveAccessibleName(/My Work/);
    expect(cell).toHaveTextContent('5:00');
    // A cell that carries time stays reachable so the guidance is heard in focus mode.
    expect(cell).toHaveAttribute('tabindex', '0');
  });

  it('a submitted empty cell is inert, non-focusable, and not announced as "0 entries" (#2174)', () => {
    renderCell({ editable: false, entryCount: 0, minutes: 0, readOnlyReason: 'submitted' });
    const cell = screen.getByRole('gridcell');
    expect(cell).toHaveAttribute('aria-readonly', 'true');
    expect(cell).toHaveAccessibleName(/week submitted/);
    expect(cell).not.toHaveAccessibleName(/entries/);
    expect(cell).not.toHaveAccessibleName(/withdraw to edit/);
    // No extra tab stop per blank day on a submitted week.
    expect(cell).not.toHaveAttribute('tabindex');
  });

  it('asks hours or minutes for 15, saving only what is picked (ADR-1810)', () => {
    const { onSave } = renderCell({ minutes: 0, entryCount: 0 });
    const input = screen.getByRole('textbox');
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: '15' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: '15 hours' })).toBeInTheDocument();
    // The question and its choices are one float below the cell (web rule 260).
    const panel = screen.getByRole('group').parentElement;
    expect(panel).toHaveClass('absolute', 'top-full');
    expect(panel).toContainElement(screen.getByText('Is that hours or minutes?'));
    fireEvent.click(screen.getByRole('button', { name: '15 minutes' }));
    expect(onSave).toHaveBeenCalledExactlyOnceWith(15);
    expect(input).toHaveValue('0:15');
  });

  it('offers only minutes for 90, which is more than a day of hours', () => {
    renderCell({ minutes: 0, entryCount: 0 });
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: '90' } });
    expect(screen.getByRole('button', { name: '90 minutes' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '90 hours' })).not.toBeInTheDocument();
  });

  it('keeps an unanswered number unsaved when the cell is left, and saves no blur to a choice', () => {
    const { onSave } = renderCell({ minutes: 120 });
    const input = screen.getByRole('textbox');
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: '15' } });
    // Tab to a choice: the field has not been left.
    fireEvent.blur(input, { relatedTarget: screen.getByRole('button', { name: '15 minutes' }) });
    expect(onSave).not.toHaveBeenCalled();
    fireEvent.blur(input);
    expect(onSave).not.toHaveBeenCalled();
    expect(input).toHaveValue('15');
    expect(screen.getByRole('gridcell')).toHaveAttribute(
      'title',
      'Not saved: choose hours or minutes',
    );
  });

  it.each(['0', ''])('clears the cell on %j', (typed) => {
    const { onSave } = renderCell({ minutes: 120 });
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: typed } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSave).toHaveBeenCalledExactlyOnceWith(0);
  });

  it.each([
    ['90m', 90],
    ['1h 30m', 90],
    ['1.5', 90],
    ['2', 120],
  ])('reads %s like the log time form does', (typed, minutes) => {
    const { onSave } = renderCell({ minutes: 0, entryCount: 0 });
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: typed } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSave).toHaveBeenCalledExactlyOnceWith(minutes);
  });

  it('says what a single edited entry was before', () => {
    renderCell({ editedNote: 'edited, was 1:05' });
    const input = screen.getByRole('textbox');
    const note = screen.getByText('edited, was 1:05');
    expect(input.getAttribute('aria-describedby')?.split(' ')).toContain(note.id);
  });

  it('renders a future-day cell inert and non-editable (#1926)', () => {
    // A future day is not loggable — no input to POST a doomed future entry_date.
    renderCell({ isFuture: true, editable: true, entryCount: 0, minutes: 0 });
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    const cell = screen.getByRole('gridcell');
    expect(cell).toHaveAttribute('aria-readonly', 'true');
    expect(cell).toHaveAccessibleName(/future date, not loggable/);
  });
});

describe('TimesheetCell, a number still waiting for hours or minutes', () => {
  it('says Not saved once focus has left, and describes the field with it', () => {
    renderCell({ minutes: 0, entryCount: 0 });
    const input = screen.getByRole('textbox');
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: '15' } });
    expect(screen.queryByText(/Not saved/)).not.toBeInTheDocument();
    fireEvent.blur(input);
    expect(screen.getByText(/Not saved/)).toBeVisible();
    expect(input).toHaveAccessibleDescription(/Not saved/);
  });

  it('puts back a value it is given, and reports it until it is answered', () => {
    const onUnanswered = vi.fn();
    renderCell({ minutes: 0, entryCount: 0, unansweredText: '15', onUnanswered });
    expect(screen.getByRole('textbox')).toHaveValue('15');
    expect(screen.getByText(/Not saved/)).toBeVisible();
    expect(onUnanswered).toHaveBeenLastCalledWith('15');
    fireEvent.click(screen.getByRole('button', { name: '15 minutes' }));
    expect(onUnanswered).toHaveBeenLastCalledWith(null);
    expect(screen.queryByText(/Not saved/)).not.toBeInTheDocument();
  });
});
