import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, fireEvent } from '@testing-library/react';
import { renderWithProviders } from '@/test/utils';
import { ComposerDirtyProvider } from '../ComposerDirtyContext';
import { RecurrenceSection } from './RecurrenceSection';
import type { TaskRecurrenceRule } from '@/hooks/useRecurrenceRule';
import { ROLE_VIEWER, ROLE_MEMBER, ROLE_OWNER } from '@/lib/roles';

// ---------------------------------------------------------------------------
// Module mocks (vitest requires the `mock` prefix to reference these in factories)
// ---------------------------------------------------------------------------

const mockRecurrence: { rule: TaskRecurrenceRule | null; isLoading: boolean; error: unknown } = {
  rule: null,
  isLoading: false,
  error: null,
};
const mockRole: { role: number | null; isLoading: boolean; isError?: boolean } = {
  role: 400,
  isLoading: false,
};
type MutateOptions = { onSuccess?: () => void; onError?: (error: unknown) => void };
const mockMutate = vi.fn<(vars: unknown, opts?: MutateOptions) => void>();
const mockCreate = { mutate: mockMutate, isPending: false };
const mockUpdate = { mutate: mockMutate, isPending: false };
type DeleteVars = { ruleId: string; taskId: string };
type DeleteOptions = { onSuccess?: () => void; onSettled?: () => void };
const mockRemove = {
  mutate: vi.fn<(vars: DeleteVars, opts?: DeleteOptions) => void>(),
  isPending: false,
  isError: false,
};

vi.mock('@/hooks/useRecurrenceRule', () => ({
  useRecurrenceRule: () => mockRecurrence,
  useCreateRecurrenceRule: () => mockCreate,
  useUpdateRecurrenceRule: () => mockUpdate,
  useDeleteRecurrenceRule: () => mockRemove,
}));

vi.mock('@/hooks/useCurrentUserRole', () => ({
  useCurrentUserRole: () => mockRole,
}));

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function fixtureRule(overrides: Partial<TaskRecurrenceRule> = {}): TaskRecurrenceRule {
  return {
    id: 'rule-1',
    server_version: 1,
    task: 't1',
    frequency: 'WEEKLY',
    interval: 1,
    weekdays: 1,
    day_of_month: null,
    time_of_day: '09:00:00',
    timezone: 'UTC',
    end_type: 'NEVER',
    end_date: null,
    end_count: null,
    inherit_assignee: true,
    inherit_subtasks: false,
    inherit_attachments: false,
    inherit_morning_notification: false,
    generated_through: null,
    occurrence_count: 0,
    ...overrides,
  };
}

const render = (canEdit = false) =>
  renderWithProviders(<RecurrenceSection taskId="t1" projectId="p1" canEdit={canEdit} />);

beforeEach(() => {
  mockRecurrence.rule = null;
  mockRecurrence.isLoading = false;
  mockRecurrence.error = null;
  mockRole.role = ROLE_OWNER;
  mockRole.isLoading = false;
  mockRole.isError = false;
  mockMutate.mockReset();
  mockCreate.isPending = false;
  mockUpdate.isPending = false;
  mockRemove.mutate.mockReset();
  mockRemove.isPending = false;
  mockRemove.isError = false;
});

describe('RecurrenceSection states', () => {
  it('shows a loading skeleton while the rule is loading', () => {
    mockRecurrence.isLoading = true;
    render();
    expect(screen.getByLabelText('Loading recurrence')).toBeInTheDocument();
  });

  it('shows an error message when the fetch fails', () => {
    mockRecurrence.error = new Error('boom');
    render();
    expect(screen.getByRole('alert')).toHaveTextContent(/Couldn't load the recurrence/i);
  });

  it('empty state for a Scheduler+ shows an Add recurrence button', () => {
    render(true);
    expect(screen.getByText(/doesn't repeat/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add recurrence' })).toBeInTheDocument();
  });

  it('empty state for a read-only member hides the Add button', () => {
    mockRole.role = ROLE_MEMBER;
    render();
    expect(screen.getByText(/doesn't repeat/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add recurrence' })).not.toBeInTheDocument();
  });

  it('leads the empty state with the repeat SVG, not the 🔁 emoji', () => {
    render();
    const note = screen.getByRole('note');
    expect(note.querySelector('svg')).toBeTruthy();
    expect(note.textContent).not.toContain('🔁');
  });
});

describe('RecurrenceSection configured rule', () => {
  it('read-only member sees the CPM banner, a summary, and the preview but no edit button', () => {
    mockRole.role = ROLE_MEMBER;
    mockRecurrence.rule = fixtureRule();
    render();
    expect(screen.getByText(/CPM compute/i)).toBeInTheDocument();
    expect(screen.getByText('Next 4 occurrences')).toBeInTheDocument();
    expect(screen.getByText(/Every week on Mon at 09:00/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Edit recurrence/i })).not.toBeInTheDocument();
  });

  it('Scheduler+ sees an Edit recurrence button on a configured rule', () => {
    mockRecurrence.rule = fixtureRule();
    render(true);
    expect(screen.getByRole('button', { name: 'Edit recurrence' })).toBeInTheDocument();
  });
});

describe('RecurrenceSection form', () => {
  it('opening the create form shows the banner and renders deferred toggles disabled + labeled', () => {
    render(true);
    fireEvent.click(screen.getByRole('button', { name: 'Add recurrence' }));

    // Banner is always present in the editor.
    expect(screen.getByText(/CPM compute/i)).toBeInTheDocument();

    // Active toggles are enabled; deferred ones are disabled and flagged.
    expect(screen.getByRole('checkbox', { name: /Inherit assignees/i })).toBeEnabled();
    expect(screen.getByRole('checkbox', { name: /Inherit subtasks/i })).toBeDisabled();
    expect(
      screen.getByRole('checkbox', { name: /Notify assignees the morning of/i }),
    ).toBeDisabled();
    expect(screen.getAllByText('Not active yet')).toHaveLength(2);
  });

  it('weekly default selects the weekday picker and shows a live preview', () => {
    render(true);
    fireEvent.click(screen.getByRole('button', { name: 'Add recurrence' }));
    // Weekly is the default → the weekday group renders.
    expect(screen.getByRole('group', { name: 'Days of week' })).toBeInTheDocument();
    expect(screen.getByText('Next 4 occurrences')).toBeInTheDocument();
  });

  it('selected frequency pill uses navy-on-sage fill, not white-on-sage (#1025, WCAG 1.4.3)', () => {
    render(true);
    fireEvent.click(screen.getByRole('button', { name: 'Add recurrence' }));
    const freqGroup = screen.getByRole('group', { name: 'Repeat frequency' });
    const selected = freqGroup.querySelector('button[aria-pressed="true"]');
    expect(selected).not.toBeNull();
    // The active toggle fill flips to sage-400 in dark mode; navy ink keeps it
    // ≈ 6.8:1 (the old white-on-sage-400 was ≈ 1.8:1).
    expect(selected!.className).toContain('text-navy-900');
    expect(selected!.className).toContain('dark:bg-sage-400');
    expect(selected!.className).not.toContain('text-white');
  });

  it('blocks save and surfaces a message when a weekly rule has no weekday', () => {
    render(true);
    fireEvent.click(screen.getByRole('button', { name: 'Add recurrence' }));
    // Deselect the only selected weekday (today's). Toggle every set day off by
    // clicking the pressed ones, then attempt save.
    const dayButtons = screen
      .getByRole('group', { name: 'Days of week' })
      .querySelectorAll('button');
    dayButtons.forEach((btn) => {
      if (btn.getAttribute('aria-pressed') === 'true') fireEvent.click(btn);
    });
    expect(screen.getByRole('button', { name: 'Add recurrence' })).toBeDisabled();
    expect(mockMutate).not.toHaveBeenCalled();
  });

  it('saves a valid rule via the create mutation', () => {
    render(true);
    fireEvent.click(screen.getByRole('button', { name: 'Add recurrence' }));
    // Switch to Daily — no weekday needed, always valid.
    fireEvent.click(screen.getByRole('button', { name: 'Daily' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add recurrence' }));
    expect(mockMutate).toHaveBeenCalledTimes(1);
    expect(mockMutate.mock.calls[0][0]).toMatchObject({ task: 't1', frequency: 'DAILY' });
  });
});

// ---------------------------------------------------------------------------
// Extended coverage: frequency switching, interval, end conditions,
// timezone/time, toggles, update/delete flows, error handling, and the
// read-only summary variants.
// ---------------------------------------------------------------------------

function openCreateForm() {
  render(true);
  fireEvent.click(screen.getByRole('button', { name: 'Add recurrence' }));
}

describe('RecurrenceForm — frequency switching', () => {
  it('DAILY hides the interval row (every day is fixed to interval 1)', () => {
    openCreateForm();
    // Weekly shows the interval row by default.
    expect(screen.getByLabelText(/Interval in weeks/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Daily' }));
    expect(screen.queryByLabelText(/Interval in days/i)).not.toBeInTheDocument();
    // The weekday picker also disappears when leaving Weekly.
    expect(screen.queryByRole('group', { name: 'Days of week' })).not.toBeInTheDocument();
  });

  it('MONTHLY reveals a day-of-month input and hides the weekday picker', () => {
    openCreateForm();
    fireEvent.click(screen.getByRole('button', { name: 'Monthly' }));
    expect(screen.getByLabelText('Day of month')).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Days of week' })).not.toBeInTheDocument();
    // Interval unit relabels to "months".
    expect(screen.getByLabelText(/Interval in months/i)).toBeInTheDocument();
  });

  it('CUSTOM keeps the interval row labeled in days and hides weekday/day-of-month', () => {
    openCreateForm();
    fireEvent.click(screen.getByRole('button', { name: 'Custom' }));
    expect(screen.getByLabelText(/Interval in days/i)).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Days of week' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Day of month')).not.toBeInTheDocument();
  });

  it('interval input clamps sub-1 values back to 1', () => {
    openCreateForm();
    const interval = screen.getByLabelText<HTMLInputElement>(/Interval in weeks/i);
    fireEvent.change(interval, { target: { value: '3' } });
    expect(interval.value).toBe('3');
    fireEvent.change(interval, { target: { value: '0' } });
    expect(interval.value).toBe('1');
  });
});

describe('RecurrenceForm — end conditions', () => {
  it('selecting "On" enables the date input and disabling save until a date is chosen', () => {
    openCreateForm();
    // Switch to daily so the only client error can be the missing end date.
    fireEvent.click(screen.getByRole('button', { name: 'Daily' }));
    const dateInput = screen.getByLabelText<HTMLInputElement>('End date');
    expect(dateInput).toBeDisabled();

    fireEvent.click(screen.getByRole('radio', { name: 'On' }));
    expect(dateInput).toBeEnabled();
    // ON_DATE without a date is invalid → save disabled.
    expect(screen.getByRole('button', { name: 'Add recurrence' })).toBeDisabled();

    fireEvent.change(dateInput, { target: { value: '2027-05-31' } });
    expect(dateInput.value).toBe('2027-05-31');
    expect(screen.getByRole('button', { name: 'Add recurrence' })).toBeEnabled();
  });

  it('selecting "After" seeds a default count of 12 and enables the occurrence input', () => {
    openCreateForm();
    fireEvent.click(screen.getByRole('button', { name: 'Daily' }));
    const countInput = screen.getByLabelText<HTMLInputElement>('Number of occurrences');
    expect(countInput).toBeDisabled();

    fireEvent.click(screen.getByRole('radio', { name: 'After' }));
    expect(countInput).toBeEnabled();
    expect(countInput.value).toBe('12');
    expect(screen.getByRole('button', { name: 'Add recurrence' })).toBeEnabled();
  });

  it('clearing the "After" count invalidates the rule and disables save', () => {
    openCreateForm();
    fireEvent.click(screen.getByRole('button', { name: 'Daily' }));
    fireEvent.click(screen.getByRole('radio', { name: 'After' }));
    const countInput = screen.getByLabelText<HTMLInputElement>('Number of occurrences');
    fireEvent.change(countInput, { target: { value: '' } });
    expect(screen.getByRole('button', { name: 'Add recurrence' })).toBeDisabled();
  });

  it('switching back to "Never" clears the end date and re-enables save', () => {
    openCreateForm();
    fireEvent.click(screen.getByRole('button', { name: 'Daily' }));
    fireEvent.click(screen.getByRole('radio', { name: 'On' }));
    fireEvent.change(screen.getByLabelText('End date'), { target: { value: '2027-05-31' } });
    fireEvent.click(screen.getByRole('radio', { name: 'Never' }));
    const dateInput = screen.getByLabelText<HTMLInputElement>('End date');
    expect(dateInput).toBeDisabled();
    expect(dateInput.value).toBe('');
    expect(screen.getByRole('button', { name: 'Add recurrence' })).toBeEnabled();
  });

  it('saving an AFTER_N daily rule sends the end fields to the create mutation', () => {
    openCreateForm();
    fireEvent.click(screen.getByRole('button', { name: 'Daily' }));
    fireEvent.click(screen.getByRole('radio', { name: 'After' }));
    fireEvent.change(screen.getByLabelText('Number of occurrences'), { target: { value: '5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add recurrence' }));
    expect(mockMutate.mock.calls[0][0]).toMatchObject({
      frequency: 'DAILY',
      end_type: 'AFTER_N',
      end_count: 5,
    });
  });
});

describe('RecurrenceForm — time, timezone, monthly day, and toggles', () => {
  it('editing the time of day updates the control value', () => {
    openCreateForm();
    const time = screen.getByLabelText<HTMLInputElement>('Time of day');
    fireEvent.change(time, { target: { value: '14:30' } });
    expect(time.value).toBe('14:30');
  });

  it('a monthly day-of-month can be cleared and re-entered', () => {
    openCreateForm();
    fireEvent.click(screen.getByRole('button', { name: 'Monthly' }));
    const dom = screen.getByLabelText<HTMLInputElement>('Day of month');
    fireEvent.change(dom, { target: { value: '' } });
    // Empty day-of-month is invalid for MONTHLY → save disabled.
    expect(screen.getByRole('button', { name: 'Add recurrence' })).toBeDisabled();
    fireEvent.change(dom, { target: { value: '15' } });
    expect(dom.value).toBe('15');
    expect(screen.getByRole('button', { name: 'Add recurrence' })).toBeEnabled();
  });

  it('an out-of-range monthly day (>31) disables save', () => {
    openCreateForm();
    fireEvent.click(screen.getByRole('button', { name: 'Monthly' }));
    fireEvent.change(screen.getByLabelText('Day of month'), { target: { value: '40' } });
    expect(screen.getByRole('button', { name: 'Add recurrence' })).toBeDisabled();
  });

  it('toggling the active "Inherit assignees" checkbox flips it off', () => {
    openCreateForm();
    const assignees = screen.getByRole<HTMLInputElement>('checkbox', {
      name: /Inherit assignees/i,
    });
    expect(assignees.checked).toBe(true);
    fireEvent.click(assignees);
    expect(assignees.checked).toBe(false);
  });

  it('a deferred toggle is disabled and carries a "Not active yet" pill', () => {
    openCreateForm();
    const subtasks = screen.getByRole<HTMLInputElement>('checkbox', { name: /Inherit subtasks/i });
    expect(subtasks).toBeDisabled();
    expect(subtasks.checked).toBe(false);
    // The deferred badge sits alongside it.
    const badges = screen.getAllByText('Not active yet');
    expect(badges.length).toBeGreaterThan(0);
    // Tooltip, not a bare `title` (#2454, rule 287).
    expect(badges[0]).not.toHaveAttribute('title');
    fireEvent.focus(badges[0]);
    expect(screen.getByRole('tooltip')).toHaveTextContent('Stored for a future release');
  });
});

describe('RecurrenceForm — save/cancel lifecycle', () => {
  it('Cancel returns to the empty state without mutating', () => {
    render(true);
    fireEvent.click(screen.getByRole('button', { name: 'Add recurrence' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    // Back to the empty-state note + Add button.
    expect(screen.getByText(/doesn't repeat/i)).toBeInTheDocument();
    expect(mockMutate).not.toHaveBeenCalled();
  });

  it('shows the saving spinner label and disables the button while a create is pending', () => {
    mockCreate.isPending = true;
    openCreateForm();
    const saveBtn = screen.getByRole('button', { name: 'Saving…' });
    expect(saveBtn).toBeDisabled();
  });

  it('a successful create closes the form back to the empty state', () => {
    mockMutate.mockImplementation((_vars, opts) => opts?.onSuccess?.());
    openCreateForm();
    fireEvent.click(screen.getByRole('button', { name: 'Daily' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add recurrence' }));
    // onSuccess → onClose → editing false → empty state (rule still null in mock).
    expect(screen.getByRole('button', { name: 'Add recurrence' })).toBeInTheDocument();
  });

  it('a create server error surfaces the joined DRF message', () => {
    mockMutate.mockImplementation((_vars, opts) =>
      opts?.onError?.({
        response: { data: { weekdays: ['Pick a weekday.'], detail: 'Bad input' } },
      }),
    );
    openCreateForm();
    fireEvent.click(screen.getByRole('button', { name: 'Daily' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add recurrence' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Pick a weekday. Bad input');
  });

  it('leaves the refusal code out of the surfaced server message', () => {
    mockMutate.mockImplementation((_vars, opts) =>
      opts?.onError?.({ response: { data: { detail: 'X', code: 'unschedulable_change' } } }),
    );
    openCreateForm();
    fireEvent.click(screen.getByRole('button', { name: 'Daily' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add recurrence' }));
    expect(screen.getByRole('alert').textContent?.trim()).toBe('X');
    expect(screen.getByRole('alert')).not.toHaveTextContent('unschedulable_change');
  });

  it('falls back to a generic message when the error has no readable body', () => {
    mockMutate.mockImplementation((_vars, opts) => opts?.onError?.(new Error('network')));
    openCreateForm();
    fireEvent.click(screen.getByRole('button', { name: 'Daily' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add recurrence' }));
    expect(screen.getByRole('alert')).toHaveTextContent(/Could not save the recurrence/i);
  });
});

describe('RecurrenceForm — unsaved-changes report (#2153)', () => {
  function renderGuarded() {
    const onDirtyChange = vi.fn<(dirty: boolean) => void>();
    renderWithProviders(
      <ComposerDirtyProvider onDirtyChange={onDirtyChange}>
        <RecurrenceSection taskId="t1" projectId="p1" canEdit />
      </ComposerDirtyProvider>,
    );
    return onDirtyChange;
  }

  it('is dirty only while the draft differs, and clean after Cancel', () => {
    const onDirtyChange = renderGuarded();
    fireEvent.click(screen.getByRole('button', { name: 'Add recurrence' }));
    expect(onDirtyChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Daily' }));
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    fireEvent.click(screen.getByRole('button', { name: 'Weekly' }));
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
    fireEvent.click(screen.getByRole('button', { name: 'Daily' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
  });

  it('is clean after a successful save', () => {
    mockMutate.mockImplementation((_vars, opts) => opts?.onSuccess?.());
    const onDirtyChange = renderGuarded();
    fireEvent.click(screen.getByRole('button', { name: 'Add recurrence' }));
    fireEvent.click(screen.getByRole('button', { name: 'Daily' }));
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    fireEvent.click(screen.getByRole('button', { name: 'Add recurrence' }));
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
  });
});

describe('RecurrenceForm — editing an existing rule', () => {
  it('opens with the rule draft and a "Save recurrence" label, then PATCHes via update', () => {
    mockUpdate.mutate = mockMutate;
    mockRecurrence.rule = fixtureRule({ frequency: 'WEEKLY', weekdays: 1 });
    render(true);
    fireEvent.click(screen.getByRole('button', { name: 'Edit recurrence' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save recurrence' }));
    expect(mockMutate).toHaveBeenCalledTimes(1);
    expect(mockMutate.mock.calls[0][0]).toMatchObject({
      ruleId: 'rule-1',
      taskId: 't1',
      patch: expect.objectContaining({ frequency: 'WEEKLY' }) as unknown,
    });
  });
});

describe('RecurrenceForm — stop / delete flow', () => {
  function openEditForm() {
    mockRecurrence.rule = fixtureRule();
    render(true);
    fireEvent.click(screen.getByRole('button', { name: 'Edit recurrence' }));
  }

  it('"Stop recurring" reveals an inline confirm with a keep-occurrences note', () => {
    openEditForm();
    fireEvent.click(screen.getByRole('button', { name: 'Stop recurring' }));
    expect(screen.getByText(/Existing occurrences are kept/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Confirm stop' })).toBeInTheDocument();
  });

  it('confirming stop calls the delete mutation with the rule and task ids', () => {
    openEditForm();
    fireEvent.click(screen.getByRole('button', { name: 'Stop recurring' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm stop' }));
    expect(mockRemove.mutate).toHaveBeenCalledTimes(1);
    expect(mockRemove.mutate.mock.calls[0][0]).toMatchObject({ ruleId: 'rule-1', taskId: 't1' });
  });

  it('"Keep" dismisses the confirm without deleting', () => {
    openEditForm();
    fireEvent.click(screen.getByRole('button', { name: 'Stop recurring' }));
    fireEvent.click(screen.getByRole('button', { name: 'Keep' }));
    expect(screen.queryByRole('button', { name: 'Confirm stop' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Stop recurring' })).toBeInTheDocument();
    expect(mockRemove.mutate).not.toHaveBeenCalled();
  });

  it('Escape on the focused confirm button cancels the delete', () => {
    openEditForm();
    fireEvent.click(screen.getByRole('button', { name: 'Stop recurring' }));
    fireEvent.keyDown(screen.getByRole('button', { name: 'Confirm stop' }), { key: 'Escape' });
    expect(screen.queryByRole('button', { name: 'Confirm stop' })).not.toBeInTheDocument();
    expect(mockRemove.mutate).not.toHaveBeenCalled();
  });

  it('shows the pending "Stopping…" label while the delete is in flight', () => {
    mockRemove.isPending = true;
    openEditForm();
    fireEvent.click(screen.getByRole('button', { name: 'Stop recurring' }));
    expect(screen.getByRole('button', { name: 'Stopping…' })).toBeDisabled();
  });

  it('surfaces a delete-error alert when the mutation failed', () => {
    mockRemove.isError = true;
    openEditForm();
    expect(screen.getByRole('alert')).toHaveTextContent(/Couldn't stop the recurrence/i);
  });
});

describe('RecurrenceReadOnly — human summary variants', () => {
  const showSummary = (overrides: Partial<TaskRecurrenceRule>) => {
    mockRole.role = ROLE_MEMBER;
    mockRecurrence.rule = fixtureRule(overrides);
    render();
  };

  it('describes a daily rule', () => {
    showSummary({ frequency: 'DAILY', weekdays: 0 });
    expect(screen.getByText(/Every day at 09:00/i)).toBeInTheDocument();
  });

  it('describes a multi-week rule with plural weeks and multiple days', () => {
    showSummary({ frequency: 'WEEKLY', interval: 2, weekdays: 1 | 4 });
    expect(screen.getByText(/Every 2 weeks on Mon, Wed at 09:00/i)).toBeInTheDocument();
  });

  it('describes a monthly rule with its day-of-month', () => {
    showSummary({ frequency: 'MONTHLY', weekdays: 0, day_of_month: 15 });
    expect(screen.getByText(/Every month on day 15 at 09:00/i)).toBeInTheDocument();
  });

  it('describes a custom every-N-days rule', () => {
    showSummary({ frequency: 'CUSTOM', interval: 3, weekdays: 0 });
    expect(screen.getByText(/Every 3 days at 09:00/i)).toBeInTheDocument();
  });

  it('appends the end date for an ON_DATE rule', () => {
    showSummary({ frequency: 'DAILY', weekdays: 0, end_type: 'ON_DATE', end_date: '2027-05-31' });
    expect(screen.getByText(/ends May 31, 2027/i)).toBeInTheDocument();
  });

  it('appends the occurrence count for an AFTER_N rule', () => {
    showSummary({ frequency: 'DAILY', weekdays: 0, end_type: 'AFTER_N', end_count: 5 });
    expect(screen.getByText(/5 occurrences/i)).toBeInTheDocument();
  });

  it('shows the empty-preview message for a rule that never fires', () => {
    showSummary({ frequency: 'WEEKLY', weekdays: 0 });
    expect(screen.getByText(/doesn't produce any upcoming occurrences/i)).toBeInTheDocument();
  });
});

describe('RecurrenceSection — role gating edge cases', () => {
  it('a configured rule with the role still null renders read-only (pessimistic gate)', () => {
    mockRole.role = null;
    mockRecurrence.rule = fixtureRule();
    render(true);
    // canEdit=true but role unresolved → not editable → no Edit button.
    expect(screen.queryByRole('button', { name: 'Edit recurrence' })).not.toBeInTheDocument();
    expect(screen.getByText(/Every week on Mon at 09:00/i)).toBeInTheDocument();
  });

  it('canEdit=false denies editing even for an Owner (server verdict wins)', () => {
    mockRole.role = ROLE_OWNER;
    mockRecurrence.rule = fixtureRule();
    render(false);
    expect(screen.queryByRole('button', { name: 'Edit recurrence' })).not.toBeInTheDocument();
  });

  // #2998 — a FAILED role read is not "no role". `retry: false` makes one blip
  // terminal, so treating it as denial silently strips a Scheduler's own controls
  // with nothing on screen to explain it. Unknown is unsettled, not denied (#2961):
  // the server-derived verdict still gates, and the server refuses on save if the
  // role really was too low.
  it('keeps the edit control when the role read failed and the server verdict allows', () => {
    mockRole.role = null;
    mockRole.isError = true;
    mockRecurrence.rule = fixtureRule();
    render(true);
    expect(screen.getByRole('button', { name: 'Edit recurrence' })).toBeInTheDocument();
  });

  it('a failed role read does not override a server verdict of canEdit=false', () => {
    // The regression guard: unknown-is-unsettled must not become a blanket bypass.
    mockRole.role = null;
    mockRole.isError = true;
    mockRecurrence.rule = fixtureRule();
    render(false);
    expect(screen.queryByRole('button', { name: 'Edit recurrence' })).not.toBeInTheDocument();
  });

  it('still gates on the ordinal when the role read succeeded', () => {
    mockRole.role = ROLE_MEMBER;
    mockRole.isError = false;
    mockRecurrence.rule = fixtureRule();
    render(true);
    expect(screen.queryByRole('button', { name: 'Edit recurrence' })).not.toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// Environment fallbacks: the timezone probes degrade to UTC / the local zone
// when the JS engine gives us nothing useful.
// ---------------------------------------------------------------------------

type DateTimeFormatCtor = typeof Intl.DateTimeFormat;
type IntlWithSupported = { supportedValuesOf?: (key: string) => string[] };

function withDateTimeFormat(stub: DateTimeFormatCtor, run: () => void) {
  const real = Intl.DateTimeFormat;
  Object.defineProperty(Intl, 'DateTimeFormat', { value: stub, configurable: true });
  try {
    run();
  } finally {
    Object.defineProperty(Intl, 'DateTimeFormat', { value: real, configurable: true });
  }
}

describe('RecurrenceForm — timezone environment fallbacks', () => {
  it('falls back to UTC when the engine reports no resolved time zone', () => {
    const blank = (() => ({
      resolvedOptions: () => ({ timeZone: '' }),
    })) as unknown as DateTimeFormatCtor;
    withDateTimeFormat(blank, () => {
      render(true);
      fireEvent.click(screen.getByRole('button', { name: 'Add recurrence' }));
      expect(screen.getByLabelText<HTMLSelectElement>('Timezone').value).toBe('UTC');
    });
  });

  it('falls back to UTC when resolving the time zone throws', () => {
    const boom = (() => {
      throw new Error('Intl unavailable');
    }) as unknown as DateTimeFormatCtor;
    withDateTimeFormat(boom, () => {
      render(true);
      fireEvent.click(screen.getByRole('button', { name: 'Add recurrence' }));
      expect(screen.getByLabelText<HTMLSelectElement>('Timezone').value).toBe('UTC');
    });
  });

  it('offers only the local zone when the engine cannot enumerate IANA zones', () => {
    const intl = Intl as unknown as IntlWithSupported;
    const real = intl.supportedValuesOf;
    delete intl.supportedValuesOf;
    try {
      render(true);
      fireEvent.click(screen.getByRole('button', { name: 'Add recurrence' }));
      const select = screen.getByLabelText<HTMLSelectElement>('Timezone');
      expect(select.options).toHaveLength(1);
      expect(select.value).toBe(select.options[0].value);
    } finally {
      if (real) intl.supportedValuesOf = real;
    }
  });

  it('lists the full IANA set and lets the zone be changed', () => {
    render(true);
    fireEvent.click(screen.getByRole('button', { name: 'Add recurrence' }));
    const select = screen.getByLabelText<HTMLSelectElement>('Timezone');
    expect(select.options.length).toBeGreaterThan(1);
    // Pick any offered zone other than the one the draft already holds.
    const other = Array.from(select.options).find((o) => o.value !== select.value);
    expect(other).toBeDefined();
    fireEvent.change(select, { target: { value: other!.value } });
    expect(select.value).toBe(other!.value);
  });
});

// ---------------------------------------------------------------------------
// Validation + error-message branches not reachable from the happy path.
// ---------------------------------------------------------------------------

describe('RecurrenceForm — interval validation on a stored rule', () => {
  it('blocks the save when an existing rule carries a sub-1 interval', () => {
    mockRecurrence.rule = fixtureRule({ frequency: 'DAILY', weekdays: 0, interval: 0 });
    render(true);
    fireEvent.click(screen.getByRole('button', { name: 'Edit recurrence' }));
    expect(screen.getByRole('button', { name: 'Save recurrence' })).toBeDisabled();
    expect(mockMutate).not.toHaveBeenCalled();
  });

  it('allows the save once the interval is at least 1', () => {
    mockRecurrence.rule = fixtureRule({ frequency: 'DAILY', weekdays: 0, interval: 1 });
    render(true);
    fireEvent.click(screen.getByRole('button', { name: 'Edit recurrence' }));
    expect(screen.getByRole('button', { name: 'Save recurrence' })).toBeEnabled();
  });
});

describe('RecurrenceForm — unreadable server error bodies', () => {
  it('falls back to the generic message when the body holds no strings or lists', () => {
    mockMutate.mockImplementation((_vars, opts) =>
      opts?.onError?.({ response: { data: { retry_after: 30, meta: { nested: true } } } }),
    );
    render(true);
    fireEvent.click(screen.getByRole('button', { name: 'Add recurrence' }));
    fireEvent.click(screen.getByRole('button', { name: 'Daily' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add recurrence' }));
    expect(screen.getByRole('alert')).toHaveTextContent(/Could not save the recurrence/i);
  });

  it('falls back to the generic message when the body is not an object at all', () => {
    mockMutate.mockImplementation((_vars, opts) =>
      opts?.onError?.({ response: { data: 'plain text' } }),
    );
    render(true);
    fireEvent.click(screen.getByRole('button', { name: 'Add recurrence' }));
    fireEvent.click(screen.getByRole('button', { name: 'Daily' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add recurrence' }));
    expect(screen.getByRole('alert')).toHaveTextContent(/Could not save the recurrence/i);
  });
});

// ---------------------------------------------------------------------------
// Remaining form controls / lifecycle branches.
// ---------------------------------------------------------------------------

describe('RecurrenceForm — additional controls', () => {
  function openCreate() {
    render(true);
    fireEvent.click(screen.getByRole('button', { name: 'Add recurrence' }));
  }

  it('clearing a chosen end date re-invalidates the ON_DATE rule', () => {
    openCreate();
    fireEvent.click(screen.getByRole('button', { name: 'Daily' }));
    fireEvent.click(screen.getByRole('radio', { name: 'On' }));
    const dateInput = screen.getByLabelText<HTMLInputElement>('End date');
    fireEvent.change(dateInput, { target: { value: '2027-05-31' } });
    expect(screen.getByRole('button', { name: 'Add recurrence' })).toBeEnabled();
    fireEvent.change(dateInput, { target: { value: '' } });
    expect(dateInput.value).toBe('');
    expect(screen.getByRole('button', { name: 'Add recurrence' })).toBeDisabled();
  });

  it('toggling "Inherit attachments" on is carried into the create payload', () => {
    openCreate();
    fireEvent.click(screen.getByRole('button', { name: 'Daily' }));
    const attachments = screen.getByRole<HTMLInputElement>('checkbox', {
      name: /Inherit attachments/i,
    });
    expect(attachments.checked).toBe(false);
    fireEvent.click(attachments);
    expect(attachments.checked).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Add recurrence' }));
    expect(mockMutate.mock.calls[0][0]).toMatchObject({ inherit_attachments: true });
  });
});

describe('RecurrenceForm — stop flow completion', () => {
  function openEdit() {
    mockRecurrence.rule = fixtureRule();
    render(true);
    fireEvent.click(screen.getByRole('button', { name: 'Edit recurrence' }));
  }

  it('a successful stop closes the editor back to the configured view', () => {
    mockRemove.mutate.mockImplementation((_vars, opts) => {
      opts?.onSuccess?.();
      opts?.onSettled?.();
    });
    openEdit();
    fireEvent.click(screen.getByRole('button', { name: 'Stop recurring' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm stop' }));
    expect(screen.getByRole('button', { name: 'Edit recurrence' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Confirm stop' })).not.toBeInTheDocument();
  });

  it('a non-Escape key on the confirm button leaves the confirm in place', () => {
    openEdit();
    fireEvent.click(screen.getByRole('button', { name: 'Stop recurring' }));
    const confirm = screen.getByRole('button', { name: 'Confirm stop' });
    fireEvent.keyDown(confirm, { key: 'Enter' });
    expect(screen.getByRole('button', { name: 'Confirm stop' })).toBeInTheDocument();
    expect(mockRemove.mutate).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// describeRule branches the existing summary suite doesn't reach.
// ---------------------------------------------------------------------------

describe('RecurrenceReadOnly — further summary variants', () => {
  const showSummary = (overrides: Partial<TaskRecurrenceRule>) => {
    mockRole.role = ROLE_MEMBER;
    mockRecurrence.rule = fixtureRule(overrides);
    render();
  };

  it('pluralizes months and dashes an absent day-of-month', () => {
    showSummary({ frequency: 'MONTHLY', interval: 2, weekdays: 0, day_of_month: null });
    expect(screen.getByText(/Every 2 months on day — at 09:00/i)).toBeInTheDocument();
  });

  it('keeps "day" singular for a custom every-1-day rule', () => {
    showSummary({ frequency: 'CUSTOM', interval: 1, weekdays: 0 });
    expect(screen.getByText(/Every 1 day at 09:00/i)).toBeInTheDocument();
  });

  it('omits the weekday clause for a weekly rule with no days set', () => {
    showSummary({ frequency: 'WEEKLY', interval: 1, weekdays: 0 });
    expect(screen.getByText(/^Every week at 09:00$/i)).toBeInTheDocument();
  });

  it('falls back to a bare "Recurring" label for an unrecognized frequency', () => {
    showSummary({
      frequency: 'YEARLY' as unknown as TaskRecurrenceRule['frequency'],
      weekdays: 0,
    });
    expect(screen.getByText(/^Recurring at 09:00$/i)).toBeInTheDocument();
  });

  it('drops the end clause when ON_DATE carries no date', () => {
    showSummary({ frequency: 'DAILY', weekdays: 0, end_type: 'ON_DATE', end_date: null });
    expect(screen.getByText(/^Every day at 09:00$/i)).toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// The client-role fallback used when the drawer passes no server verdict.
// ---------------------------------------------------------------------------

describe('RecurrenceSection — client role fallback (canEdit absent)', () => {
  const renderWithRole = (userRole: number | null) =>
    renderWithProviders(<RecurrenceSection taskId="t1" projectId="p1" userRole={userRole} />);

  it('an Owner may edit when no server verdict was threaded down', () => {
    mockRole.role = ROLE_OWNER;
    renderWithRole(ROLE_OWNER);
    expect(screen.getByRole('button', { name: 'Add recurrence' })).toBeInTheDocument();
  });

  it('a Viewer may not edit when no server verdict was threaded down', () => {
    mockRole.role = ROLE_OWNER;
    renderWithRole(ROLE_VIEWER);
    expect(screen.queryByRole('button', { name: 'Add recurrence' })).not.toBeInTheDocument();
    expect(screen.getByText(/doesn't repeat/i)).toBeInTheDocument();
  });

  it('shows the skeleton while the viewer role is still resolving', () => {
    mockRole.isLoading = true;
    render(true);
    expect(screen.getByLabelText('Loading recurrence')).toBeInTheDocument();
  });
});
