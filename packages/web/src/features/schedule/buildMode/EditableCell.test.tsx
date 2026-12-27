// @vitest-environment jsdom
import type { FieldWrite } from '@/stores/fieldWriteStore';
import { describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { EditableCell, parseDurationInput, parsePercentInput } from './EditableCell';

describe('parseDurationInput', () => {
  it.each([
    ['5', 5],
    ['5d', 5],
    ['12d', 12],
    ['2w', 10],
    ['  3  ', 3],
    ['0', 0],
  ])('parses %s → %i', (input, expected) => {
    expect(parseDurationInput(input)).toBe(expected);
  });

  it.each(['', '-1', '5x', 'abc', '1.5', '5dd'])('rejects %s as null', (input) => {
    expect(parseDurationInput(input)).toBeNull();
  });
});

describe('parsePercentInput', () => {
  it.each([
    ['0', 0],
    ['100', 100],
    ['65', 65],
    ['50%', 50],
    ['  75  ', 75],
  ])('parses %s → %i', (input, expected) => {
    expect(parsePercentInput(input)).toBe(expected);
  });

  it.each(['', '-1', '101', '50.5', 'half'])('rejects %s', (input) => {
    expect(parsePercentInput(input)).toBeNull();
  });
});

const baseProps = {
  value: 'Initial name',
  inputType: 'text' as const,
  ariaLabel: 'Task name',
  column: 'name' as const,
  onStartEdit: vi.fn(),
  onCommit: vi.fn(),
  onRollback: vi.fn(),
  onTabForward: vi.fn(),
  onTabBackward: vi.fn(),
};

describe('EditableCell — static state', () => {
  it('renders the display value', () => {
    render(<EditableCell {...baseProps} isEditing={false} display="Display label" />);
    expect(screen.getByText('Display label')).toBeInTheDocument();
  });

  it('falls back to value when display is omitted', () => {
    render(<EditableCell {...baseProps} isEditing={false} />);
    expect(screen.getByText('Initial name')).toBeInTheDocument();
  });

  it('calls onStartEdit when clicked', () => {
    const onStartEdit = vi.fn();
    render(<EditableCell {...baseProps} isEditing={false} onStartEdit={onStartEdit} />);
    fireEvent.click(screen.getByText('Initial name'));
    expect(onStartEdit).toHaveBeenCalledOnce();
  });

  // Web rule 324. A plain click must be swallowed here — the cell owns it, and letting
  // it reach the row would re-set RowFocused a tick after this handler moved to CellEdit.
  // A SHIFT-click must not be: shift is a selection gesture, the cell occupies most of a
  // row's width, and swallowing it is what left the outline's shift-click-to-extend range
  // unreachable by pointer while every keyboard path worked (#2955).
  it('swallows a plain click so the row cannot undo the transition to cell-edit', () => {
    const onStartEdit = vi.fn();
    const onRowClick = vi.fn();
    // The ancestor stands in for the outline ROW, so it is written as one: `role="row"`
    // with a keyboard handler, which is what the real element has and what keeps
    // jsx-a11y satisfied without an escape hatch. It has to be a React ancestor —
    // `stopPropagation` on a synthetic event does not stop the NATIVE event, so a
    // listener added to the RTL container would fire either way and the test would pass
    // against the broken code.
    render(
      <div role="row" tabIndex={0} onClick={onRowClick} onKeyDown={() => {}}>
        <EditableCell {...baseProps} isEditing={false} onStartEdit={onStartEdit} />
      </div>,
    );
    fireEvent.click(screen.getByText('Initial name'));
    expect(onStartEdit).toHaveBeenCalledOnce();
    expect(onRowClick).not.toHaveBeenCalled();
  });

  it('lets a SHIFT-click through to the row, and does NOT start an edit', () => {
    const onStartEdit = vi.fn();
    const onRowClick = vi.fn();
    render(
      <div role="row" tabIndex={0} onClick={onRowClick} onKeyDown={() => {}}>
        <EditableCell {...baseProps} isEditing={false} onStartEdit={onStartEdit} />
      </div>,
    );
    fireEvent.click(screen.getByText('Initial name'), { shiftKey: true });
    expect(onStartEdit).not.toHaveBeenCalled();
    expect(onRowClick).toHaveBeenCalledOnce();
  });
});

describe('EditableCell — keyboard entry is row-level, not cell-level (#4397)', () => {
  it('the static cell is not focusable and has no key handler of its own', () => {
    const onStartEdit = vi.fn();
    render(<EditableCell {...baseProps} isEditing={false} onStartEdit={onStartEdit} />);
    const cell = screen.getByText(baseProps.value).closest('[data-column]') as HTMLElement;
    expect(cell).not.toHaveAttribute('tabindex');
    cell.focus();
    expect(document.activeElement).not.toBe(cell);
    fireEvent.keyDown(cell, { key: 'Enter' });
    fireEvent.keyDown(cell, { key: ' ' });
    expect(onStartEdit).not.toHaveBeenCalled();
  });
});

describe('EditableCell — editing state', () => {
  it('renders an input with the current value', () => {
    render(<EditableCell {...baseProps} isEditing={true} />);
    const input = screen.getByLabelText<HTMLInputElement>('Task name');
    expect(input.tagName).toBe('INPUT');
    expect(input.value).toBe('Initial name');
  });

  it('Enter commits the draft and reports parsed value', () => {
    const onCommit = vi.fn();
    render(<EditableCell {...baseProps} isEditing={true} onCommit={onCommit} />);
    const input = screen.getByLabelText('Task name');
    fireEvent.change(input, { target: { value: 'Renamed' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onCommit).toHaveBeenCalledWith('Renamed');
  });

  it('Enter on unchanged value does not call onCommit', () => {
    const onCommit = vi.fn();
    render(<EditableCell {...baseProps} isEditing={true} onCommit={onCommit} />);
    const input = screen.getByLabelText('Task name');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onCommit).not.toHaveBeenCalled();
  });

  it('Esc rolls back and reports rollback', () => {
    const onRollback = vi.fn();
    render(<EditableCell {...baseProps} isEditing={true} onRollback={onRollback} />);
    const input = screen.getByLabelText('Task name');
    fireEvent.change(input, { target: { value: 'Discarded' } });
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(onRollback).toHaveBeenCalledOnce();
  });

  it('Tab commits and advances forward', () => {
    const onCommit = vi.fn();
    const onTabForward = vi.fn();
    render(
      <EditableCell
        {...baseProps}
        isEditing={true}
        onCommit={onCommit}
        onTabForward={onTabForward}
      />,
    );
    const input = screen.getByLabelText('Task name');
    fireEvent.change(input, { target: { value: 'Tabbed' } });
    fireEvent.keyDown(input, { key: 'Tab' });
    expect(onCommit).toHaveBeenCalledWith('Tabbed');
    expect(onTabForward).toHaveBeenCalledOnce();
  });

  it('Shift-Tab commits and retreats', () => {
    const onTabBackward = vi.fn();
    render(<EditableCell {...baseProps} isEditing={true} onTabBackward={onTabBackward} />);
    const input = screen.getByLabelText('Task name');
    fireEvent.keyDown(input, { key: 'Tab', shiftKey: true });
    expect(onTabBackward).toHaveBeenCalledOnce();
  });

  it('blur with changed value commits silently', () => {
    const onCommit = vi.fn();
    render(<EditableCell {...baseProps} isEditing={true} onCommit={onCommit} />);
    const input = screen.getByLabelText('Task name');
    fireEvent.change(input, { target: { value: 'Lost focus' } });
    fireEvent.blur(input);
    expect(onCommit).toHaveBeenCalledWith('Lost focus');
  });

  it('blur with unchanged value does not commit', () => {
    const onCommit = vi.fn();
    render(<EditableCell {...baseProps} isEditing={true} onCommit={onCommit} />);
    fireEvent.blur(screen.getByLabelText('Task name'));
    expect(onCommit).not.toHaveBeenCalled();
  });

  it('invalid duration triggers error flash and discards edit', () => {
    const onCommit = vi.fn();
    render(
      <EditableCell
        {...baseProps}
        value="5"
        inputType="duration"
        isEditing={true}
        onCommit={onCommit}
      />,
    );
    const input = screen.getByLabelText('Task name');
    fireEvent.change(input, { target: { value: 'garbage' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onCommit).not.toHaveBeenCalled();
  });

  it('valid duration in week form commits as days', () => {
    const onCommit = vi.fn();
    render(
      <EditableCell
        {...baseProps}
        value="5"
        inputType="duration"
        isEditing={true}
        onCommit={onCommit}
      />,
    );
    const input = screen.getByLabelText('Task name');
    fireEvent.change(input, { target: { value: '2w' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onCommit).toHaveBeenCalledWith(10);
  });

  it('percent rejects out-of-range values', () => {
    const onCommit = vi.fn();
    render(
      <EditableCell
        {...baseProps}
        value="50"
        inputType="number"
        isEditing={true}
        onCommit={onCommit}
      />,
    );
    const input = screen.getByLabelText('Task name');
    fireEvent.change(input, { target: { value: '150' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onCommit).not.toHaveBeenCalled();
  });
});

describe('EditableCell — commit-and-continue / blank guard (#1666)', () => {
  it('fires onEnterCommit after a successful Enter-commit', () => {
    const onCommit = vi.fn();
    const onEnterCommit = vi.fn();
    render(
      <EditableCell
        {...baseProps}
        isEditing={true}
        onCommit={onCommit}
        onEnterCommit={onEnterCommit}
      />,
    );
    const input = screen.getByLabelText('Task name');
    fireEvent.change(input, { target: { value: 'Design' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onCommit).toHaveBeenCalledWith('Design');
    expect(onEnterCommit).toHaveBeenCalledOnce();
  });

  it('passes the Enter keydown modifiers to onEnterCommit (#2727)', () => {
    const onEnterCommit = vi.fn();
    render(<EditableCell {...baseProps} isEditing={true} onEnterCommit={onEnterCommit} />);
    const input = screen.getByLabelText('Task name');
    fireEvent.change(input, { target: { value: 'Design' } });
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
    expect(onEnterCommit).toHaveBeenCalledWith({
      shiftKey: true,
      metaKey: false,
      ctrlKey: false,
    });
  });

  it('fires onEnterCommit even when the name is unchanged (Enter always continues)', () => {
    const onEnterCommit = vi.fn();
    render(<EditableCell {...baseProps} isEditing={true} onEnterCommit={onEnterCommit} />);
    // No change — tryCommit is a no-op success, but Enter still continues.
    fireEvent.keyDown(screen.getByLabelText('Task name'), { key: 'Enter' });
    expect(onEnterCommit).toHaveBeenCalledOnce();
  });

  it('blank Enter with emptyIsNoop is a calm no-op — no commit, no continue, no error flash', () => {
    const onCommit = vi.fn();
    const onEnterCommit = vi.fn();
    render(
      <EditableCell
        {...baseProps}
        value=""
        isEditing={true}
        emptyIsNoop
        onCommit={onCommit}
        onEnterCommit={onEnterCommit}
      />,
    );
    const input = screen.getByLabelText('Task name');
    // Empty draft (the freshly-created blank row) + Enter = double-Enter guard:
    // no new row is spawned and the cursor stays put (cell remains in edit mode).
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onCommit).not.toHaveBeenCalled();
    expect(onEnterCommit).not.toHaveBeenCalled();
    expect(input.closest('[data-editing="true"]')).toBeTruthy();
  });
});

describe('EditableCell — empty-Backspace merge and caret positioning (#2727)', () => {
  it('fires onEmptyBackspace when Backspace is pressed on an already-empty draft', () => {
    const onEmptyBackspace = vi.fn();
    render(
      <EditableCell {...baseProps} value="" isEditing={true} onEmptyBackspace={onEmptyBackspace} />,
    );
    fireEvent.keyDown(screen.getByLabelText('Task name'), { key: 'Backspace' });
    expect(onEmptyBackspace).toHaveBeenCalledOnce();
  });

  it('does NOT fire onEmptyBackspace when the draft still has text', () => {
    const onEmptyBackspace = vi.fn();
    render(
      <EditableCell
        {...baseProps}
        value="Something"
        isEditing={true}
        onEmptyBackspace={onEmptyBackspace}
      />,
    );
    fireEvent.keyDown(screen.getByLabelText('Task name'), { key: 'Backspace' });
    expect(onEmptyBackspace).not.toHaveBeenCalled();
  });

  it('does NOT fire onEmptyBackspace for a duration/number cell (text-only)', () => {
    const onEmptyBackspace = vi.fn();
    render(
      <EditableCell
        {...baseProps}
        inputType="duration"
        value=""
        isEditing={true}
        onEmptyBackspace={onEmptyBackspace}
      />,
    );
    fireEvent.keyDown(screen.getByLabelText('Task name'), { key: 'Backspace' });
    expect(onEmptyBackspace).not.toHaveBeenCalled();
  });

  it('caretPosition="end" places the caret after the last character instead of selecting all', () => {
    render(
      <EditableCell {...baseProps} value="Design Phase" isEditing={true} caretPosition="end" />,
    );
    const input = screen.getByLabelText<HTMLInputElement>('Task name');
    expect(input.selectionStart).toBe('Design Phase'.length);
    expect(input.selectionEnd).toBe('Design Phase'.length);
  });

  it('caretPosition="select-all" (the default) selects the whole value', () => {
    render(<EditableCell {...baseProps} value="Design Phase" isEditing={true} />);
    const input = screen.getByLabelText<HTMLInputElement>('Task name');
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe('Design Phase'.length);
  });
});

describe('EditableCell — outside-driven value updates', () => {
  it('updates draft when value changes externally and not editing', () => {
    const { rerender } = render(<EditableCell {...baseProps} isEditing={false} />);
    rerender(<EditableCell {...baseProps} value="Updated" isEditing={false} />);
    expect(screen.getByText('Updated')).toBeInTheDocument();
  });

  it('does NOT update draft mid-edit when value changes externally', () => {
    const { rerender } = render(<EditableCell {...baseProps} isEditing={true} />);
    const input = screen.getByLabelText<HTMLInputElement>('Task name');
    fireEvent.change(input, { target: { value: 'Local edit in progress' } });
    rerender(<EditableCell {...baseProps} value="WS push" isEditing={true} />);
    expect(input.value).toBe('Local edit in progress');
  });
});

describe('EditableCell — cursor affordance', () => {
  it('static cell uses cursor-text', () => {
    const { container } = render(<EditableCell {...baseProps} isEditing={false} />);
    expect(container.firstChild).toHaveClass('cursor-text');
  });
});

// #2760: a resent duration clears the server's placeholder mark.
describe('EditableCell — numeric cell resend (#2760)', () => {
  const renderDuration = (onCommit: () => void) => {
    render(
      <EditableCell
        {...baseProps}
        value="1"
        inputType="duration"
        isEditing={true}
        onCommit={onCommit}
      />,
    );
    return screen.getByLabelText('Task name');
  };

  it('Enter without typing does not commit', () => {
    const onCommit = vi.fn();
    fireEvent.keyDown(renderDuration(onCommit), { key: 'Enter' });
    expect(onCommit).not.toHaveBeenCalled();
  });

  it('retyping the same value commits it', () => {
    const onCommit = vi.fn();
    const input = renderDuration(onCommit);
    fireEvent.input(input, { target: { value: '1' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onCommit).toHaveBeenCalledWith(1);
  });
});

describe('EditableCell — retype on blur (#2760)', () => {
  const cell = (onCommit: () => void) =>
    render(
      <EditableCell
        {...baseProps}
        inputType="duration"
        value="1"
        isEditing={true}
        onCommit={onCommit}
      />,
    );

  it('commits the same value retyped, then blurred', () => {
    const onCommit = vi.fn();
    cell(onCommit);
    const input = screen.getByRole('textbox');
    fireEvent.input(input, { target: { value: '1' } });
    fireEvent.blur(input);
    expect(onCommit).toHaveBeenCalledTimes(1);
  });

  it('sends nothing on an untouched blur', () => {
    const onCommit = vi.fn();
    cell(onCommit);
    fireEvent.blur(screen.getByRole('textbox'));
    expect(onCommit).not.toHaveBeenCalled();
  });

  it.each([
    ['Enter', 1],
    ['Tab', 1],
    ['Escape', 0],
  ])('does not send again on the blur after %s', (key, sends) => {
    const onCommit = vi.fn();
    cell(onCommit);
    const input = screen.getByRole('textbox');
    fireEvent.input(input, { target: { value: '1' } });
    fireEvent.keyDown(input, { key });
    fireEvent.blur(input);
    expect(onCommit).toHaveBeenCalledTimes(sends);
  });
});

describe('EditableCell write state (#3261)', () => {
  const failed: FieldWrite = {
    taskId: 't1',
    projectId: 'p1',
    taskName: 'Pour slab',
    field: 'duration',
    label: 'Duration',
    value: '9',
    display: '9',
    fromCell: true,
    status: 'failed',
    token: 1,
    retrying: false,
    refusal: { message: 'Duration is locked.', detail: null, retryable: false },
    retry: vi.fn(),
    next: null,
  };
  const cell = (write?: FieldWrite) => (
    <EditableCell
      column="duration"
      value={write?.value ?? '5'}
      display={`${write?.value ?? '5'}d`}
      write={write}
      isEditing={false}
      inputType="duration"
      ariaLabel="Duration"
      onStartEdit={onStartEdit}
      onCommit={vi.fn()}
      onRollback={vi.fn()}
      onTabForward={vi.fn()}
      onTabBackward={vi.fn()}
    />
  );
  const onStartEdit = vi.fn();

  it('keeps the refused value and offers the reason, Retry and Revert without starting an edit', () => {
    const { rerender } = render(cell({ ...failed, status: 'pending' }));
    rerender(cell(failed));
    expect(screen.getByRole('gridcell')).toHaveTextContent('9d');
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Duration of Pour slab not saved. Duration is locked.',
    );
    // Nobody is typing, so the panel is already open.
    const panel = screen.getByRole('group', { name: 'Duration not saved' });
    expect(panel).toHaveTextContent('Not saved. Duration is locked.');
    fireEvent.click(screen.getByRole('button', { name: 'Retry Duration of Pour slab' }));
    expect(failed.retry).toHaveBeenCalledTimes(1);
    expect(onStartEdit).not.toHaveBeenCalled();
  });

  it('stays quiet for a refusal it did not send, or that it mounts with', () => {
    const { rerender } = render(cell({ ...failed, status: 'pending' }));
    rerender(cell({ ...failed, fromCell: false }));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('group')).toBeNull();
    // The ✕ still explains it on request.
    fireEvent.click(screen.getByRole('button', { name: /Show why/ }));
    expect(screen.getByRole('group', { name: 'Duration not saved' })).toBeInTheDocument();
    rerender(<div />);
    // A virtualized row scrolling back into view.
    rerender(cell(failed));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('group')).toBeNull();
  });

  it('does not cover what the user is typing: the panel waits for the ✕', () => {
    const { rerender } = render(
      <>
        <input aria-label="next row" />
        {cell()}
      </>,
    );
    screen.getByLabelText('next row').focus();
    rerender(
      <>
        <input aria-label="next row" />
        {cell(failed)}
      </>,
    );
    expect(screen.queryByRole('group')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /not saved\. Show why/ }));
    expect(screen.getByRole('group', { name: 'Duration not saved' })).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole('button', { name: /^Revert/ }), { key: 'Escape' });
    expect(screen.queryByRole('group')).toBeNull();
    expect(screen.getByRole('button', { name: /Show why/ })).toHaveFocus();
  });
});
