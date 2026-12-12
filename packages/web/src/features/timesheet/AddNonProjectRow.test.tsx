import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { AddNonProjectRow, availableNonProjectCategories } from './AddNonProjectRow';
import { nonProjectRowMeta, type TimesheetRow } from './weekModel';

const row = (category: 'pto' | 'admin' | 'training'): TimesheetRow => ({
  ...nonProjectRowMeta(category),
  cells: {},
});

describe('AddNonProjectRow (#5243)', () => {
  it('offers all three categories and adds a task-less row for the picked one', async () => {
    const onAdd = vi.fn();
    render(<AddNonProjectRow rows={[]} onAdd={onAdd} />);
    const select = screen.getByLabelText('Add non-project time');
    expect(Array.from((select as HTMLSelectElement).options).map((o) => o.text)).toEqual([
      'Paid time off',
      'Admin',
      'Training',
    ]);
    await userEvent.selectOptions(select, 'training');
    // Choosing an option commits nothing on its own (WCAG 3.2.2).
    expect(onAdd).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Add row' }));
    expect(onAdd).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: '', category: 'training' }),
    );
  });

  it('does not offer a category that already has a task-less row', () => {
    expect(availableNonProjectCategories([row('pto')])).toEqual(['admin', 'training']);
    // A legacy PTO row on a task does not use up the task-less PTO row.
    const legacy: TimesheetRow = { ...row('pto'), taskId: 'task-a' };
    expect(availableNonProjectCategories([legacy])).toEqual(['pto', 'admin', 'training']);
  });

  it('renders nothing once every category is a row', () => {
    const { container } = render(
      <AddNonProjectRow rows={[row('pto'), row('admin'), row('training')]} onAdd={vi.fn()} />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});
