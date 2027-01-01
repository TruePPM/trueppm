// @vitest-environment jsdom
import { useState, type ComponentProps, type FormEvent } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { parseTypedTime } from '@/lib/parseHours';
import { TimeField } from './TimeField';

type FieldProps = Partial<ComponentProps<typeof TimeField>>;

/** A minimal parent, holding the text and saving only what the parser calls loggable. */
function Harness({ onSave, ...props }: FieldProps & { onSave?: (minutes: number) => void }) {
  const [value, setValue] = useState('');
  const parsed = parseTypedTime(value);
  const loggable = parsed.kind === 'minutes' && parsed.minutes > 0 ? parsed.minutes : null;
  return (
    <form
      onSubmit={(event: FormEvent) => {
        event.preventDefault();
        if (loggable !== null) onSave?.(loggable);
      }}
    >
      <TimeField {...props} value={value} onChange={setValue} />
      <button type="submit" disabled={loggable === null}>
        Log
      </button>
    </form>
  );
}

const field = () => screen.getByRole('textbox', { name: 'Time' });
const choice = (name: string) => screen.queryByRole('button', { name });

describe('TimeField', () => {
  it('reads the typed value back in words and describes the field with it', async () => {
    const user = userEvent.setup();
    render(<Harness />);

    await user.type(field(), '1');
    expect(field()).toHaveAccessibleDescription('= 1 hour');
    await user.clear(field());
    await user.type(field(), '1:30');
    expect(screen.getByText('= 1 hour 30 minutes')).toBeInTheDocument();
    await user.clear(field());
    await user.type(field(), '0:01');
    expect(screen.getByText('= 1 minute')).toBeInTheDocument();
    await user.clear(field());
    expect(screen.queryByText(/^=/)).not.toBeInTheDocument();
  });

  it('asks hours or minutes on 15 and saves nothing before a choice', async () => {
    const user = userEvent.setup();
    const onSave = vi.fn();
    const onChoose = vi.fn();
    render(<Harness onSave={onSave} onChoose={onChoose} />);

    await user.type(field(), '15{Enter}');

    expect(screen.getByRole('group', { name: 'Is that hours or minutes?' })).toBeInTheDocument();
    expect(choice('15 minutes')).toBeInTheDocument();
    expect(choice('15 hours')).toBeInTheDocument();
    expect(field()).toHaveAccessibleDescription('Is that hours or minutes?');
    expect(field()).not.toHaveAttribute('aria-invalid');
    expect(screen.getByRole('button', { name: 'Log' })).toBeDisabled();
    expect(onChoose).not.toHaveBeenCalled();
    expect(onSave).not.toHaveBeenCalled();
  });

  it.each([
    ['{Enter}', '15 minutes', '0:15', 15],
    [' ', '15 hours', '15:00', 900],
  ])('takes a choice from the keyboard (%j on %s)', async (key, name, text, expected) => {
    const user = userEvent.setup();
    const onSave = vi.fn();
    const onChoose = vi.fn();
    render(<Harness onSave={onSave} onChoose={onChoose} />);
    await user.type(field(), '15');

    await user.tab();
    if (name === '15 hours') await user.tab();
    expect(choice(name)).toHaveFocus();
    await user.keyboard(key);

    expect(field()).toHaveValue(text);
    expect(field()).toHaveFocus();
    expect(onChoose).toHaveBeenCalledExactlyOnceWith(expected);
    expect(screen.queryByRole('group')).not.toBeInTheDocument();
    expect(onSave).not.toHaveBeenCalled();
    await user.keyboard('{Enter}');
    expect(onSave).toHaveBeenCalledExactlyOnceWith(expected);
  });

  it('offers only minutes when that many hours is more than a day', async () => {
    const user = userEvent.setup();
    render(<Harness />);

    await user.type(field(), '90');

    expect(
      screen.getByRole('group', { name: '90 hours is more than a day. Did you mean minutes?' }),
    ).toBeInTheDocument();
    expect(choice('90 hours')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '90 minutes' }));
    expect(field()).toHaveValue('1:30');
  });

  it('offers no choice to a disabled field', () => {
    render(<TimeField value="15" onChange={vi.fn()} disabled />);
    expect(choice('15 minutes')).toBeDisabled();
    expect(choice('15 hours')).toBeDisabled();
  });

  it('does not blur the field on a pointer pick, so a cell cannot commit early', async () => {
    const user = userEvent.setup();
    const onBlur = vi.fn();
    render(<Harness compact hideLabel onBlur={onBlur} />);
    await user.type(field(), '15');

    await user.click(screen.getByRole('button', { name: '15 minutes' }));

    expect(onBlur).not.toHaveBeenCalled();
    expect(field()).toHaveValue('0:15');
  });

  it('calls a half-typed value wrong only once the person leaves it or presses Enter', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    const message = 'Type a time like 1:30, 1.5 or 90m.';

    await user.type(field(), '1:');
    expect(screen.queryByText(message)).not.toBeInTheDocument();
    await user.keyboard('{Enter}');
    expect(screen.getByText(message)).toBeInTheDocument();
    expect(field()).toHaveAttribute('aria-invalid', 'true');
    expect(field()).toHaveAccessibleDescription(message);
    await user.keyboard('3');
    expect(screen.queryByText(message)).not.toBeInTheDocument();
    await user.keyboard('x');
    await user.tab();
    expect(screen.getByText(message)).toBeInTheDocument();
  });

  it('says at once that more than a day cannot be logged', async () => {
    const user = userEvent.setup();
    render(<Harness />);

    await user.type(field(), '25:00');

    expect(field()).toHaveAttribute('aria-invalid', 'true');
    expect(field()).toHaveAccessibleDescription('More than 24:00 can’t be logged on one day.');
    expect(screen.getByRole('button', { name: 'Log' })).toBeDisabled();
  });
});
