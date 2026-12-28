import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { useScheduleStore } from '@/stores/scheduleStore';
import { RecurringSeriesToggle } from './RecurringSeriesToggle';
import { useRecurringRowsStore } from './recurringRowsStore';

const group = (over = {}) =>
  new Map([['tpl', { templateId: 'tpl', count: 12, isOpen: false, jumpToId: null, ...over }]]);

describe('RecurringSeriesToggle', () => {
  beforeEach(() => {
    useRecurringRowsStore.getState().reset();
    useScheduleStore.setState({ scrollToTaskId: null });
  });

  it('renders nothing on a row that stands for no series', () => {
    render(<RecurringSeriesToggle taskId="tpl" name="Standup" />);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('names what the next press does, and opens the series', () => {
    act(() => useRecurringRowsStore.getState().setGroups(group()));
    render(<RecurringSeriesToggle taskId="tpl" name="Standup" />);
    const button = screen.getByRole('button', { name: 'Show 12 repeats of Standup' });
    expect(button).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(button);
    expect([...useRecurringRowsStore.getState().openIds]).toEqual(['tpl']);
    expect(useScheduleStore.getState().scrollToTaskId).toBeNull();
    act(() => useRecurringRowsStore.getState().setGroups(group({ isOpen: true })));
    expect(screen.getByRole('button', { name: 'Hide 12 repeats of Standup' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
  });

  it('scrolls to the first occurrence only when opening one listed elsewhere', () => {
    act(() => useRecurringRowsStore.getState().setGroups(group({ jumpToId: 'o1' })));
    render(<RecurringSeriesToggle taskId="tpl" name="Standup" />);
    fireEvent.click(screen.getByRole('button'));
    expect(useScheduleStore.getState().scrollToTaskId).toBe('o1');
    act(() => {
      useScheduleStore.setState({ scrollToTaskId: null });
      useRecurringRowsStore.getState().setGroups(group({ jumpToId: 'o1', isOpen: true }));
    });
    fireEvent.click(screen.getByRole('button'));
    expect(useScheduleStore.getState().scrollToTaskId).toBeNull();
  });

  it('keeps its click from the row', () => {
    act(() => useRecurringRowsStore.getState().setGroups(group()));
    const onClick = vi.fn();
    render(
      // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions
      <div onClick={onClick}>
        <RecurringSeriesToggle taskId="tpl" name="Standup" />
      </div>,
    );
    fireEvent.click(screen.getByRole('button'));
    expect(onClick).not.toHaveBeenCalled();
  });
});
