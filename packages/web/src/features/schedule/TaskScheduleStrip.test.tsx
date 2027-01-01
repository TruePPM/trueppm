import { useFieldWriteStore } from '@/stores/fieldWriteStore';
import { axiosRefusal } from '@/test/axiosError';
import { refuseFieldWrite } from '@/test/fieldWrites';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Task } from '@/types';
import { TaskScheduleStrip } from './TaskScheduleStrip';

// Mock the data hooks so the editable path needs no QueryClientProvider and we
// can assert on the exact PATCH payload / callback wiring (#2106).
type MutateOpts = { onSuccess?: () => void; onError?: (err: unknown) => void };
const mutate = vi.fn<(vars: unknown, opts?: MutateOpts) => void>();
const mutateAsync = vi.fn().mockResolvedValue(undefined);
vi.mock('@/hooks/useTaskMutations', () => ({
  useUpdateTask: () => ({ mutate, mutateAsync }),
}));
let policy = 'keep';
// The strip resolves the project's working-day length itself (#3042); it is only
// ever mounted under a QueryClient, so the hook is real in production and mocked
// here alongside the policy it already reads.
let projectHoursPerDay = 8;
// The server's own date, which the strip reads to disclose the date-gated
// NOT_STARTED → IN_PROGRESS promote before the user commits a start (#3075).
// `undefined` is the "project not loaded / older server" case, in which the labels
// must read exactly as they did before that disclosure existed.
let serverDate: string | undefined;
vi.mock('@/hooks/useProject', () => ({
  useEffectiveDurationPolicy: () => policy,
  useProjectHoursPerDay: () => projectHoursPerDay,
  useProject: () => ({ data: serverDate === undefined ? {} : { server_date: serverDate } }),
}));
let coarse = false;
vi.mock('@/hooks/useIsCoarsePointer', () => ({
  useIsCoarsePointer: () => coarse,
}));

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 't1',
    wbs: '1',
    name: 'Stakeholder interviews',
    start: '2026-01-13',
    finish: '2026-01-28',
    // Committed by default (the normal case) so the #2314 "no committed start"
    // advisory does not render unless a test opts into the flag with
    // `plannedStart: null` — keeping the unrelated duration tests single-`status`.
    plannedStart: '2026-01-13',
    duration: 12,
    progress: 40,
    parentId: null,
    isCritical: false,
    isComplete: false,
    isSummary: false,
    isMilestone: false,
    status: 'IN_PROGRESS',
    readiness: 'ready',
    assignees: [],
    notes: '',
    totalFloat: 3,
    ...overrides,
  };
}

describe('TaskScheduleStrip', () => {
  it('renders Start / Finish / Duration / Float cells for a normal task', () => {
    render(<TaskScheduleStrip task={makeTask()} />);
    for (const label of ['Start', 'Finish', 'Duration', 'Float']) {
      expect(screen.getByRole('group', { name: label })).toBeInTheDocument();
    }
    expect(screen.getByText('12d')).toBeInTheDocument();
    expect(
      within(screen.getByRole('group', { name: 'Float' })).getByText('3d'),
    ).toBeInTheDocument();
  });

  it('shows the critical-path banner and CP marker only for a critical task', () => {
    const { rerender } = render(<TaskScheduleStrip task={makeTask({ isCritical: false })} />);
    expect(screen.queryByText(/On the critical path/i)).not.toBeInTheDocument();

    rerender(<TaskScheduleStrip task={makeTask({ isCritical: true, totalFloat: 0 })} />);
    expect(screen.getByText(/On the critical path/i)).toBeInTheDocument();
    expect(
      within(screen.getByRole('group', { name: 'Float' })).getByText(/CP/),
    ).toBeInTheDocument();
  });

  it('relabels Start as "Date" and drops Finish/Duration for a milestone', () => {
    render(<TaskScheduleStrip task={makeTask({ isMilestone: true })} />);
    expect(screen.getByRole('group', { name: 'Date' })).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Start' })).not.toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Finish' })).not.toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Duration' })).not.toBeInTheDocument();
  });

  it('renders an em dash when the task has no schedule or float', () => {
    render(<TaskScheduleStrip task={makeTask({ start: '', finish: '', totalFloat: null })} />);
    const startCell = screen.getByRole('group', { name: 'Start' });
    expect(within(startCell).getByText('—')).toBeInTheDocument();
  });

  it('surfaces the computed-start explanation via Tooltip, not a bare title (#2454)', () => {
    render(<TaskScheduleStrip task={makeTask({ plannedStart: null, status: 'NOT_STARTED' })} />);
    const computed = screen.getByTestId('computed-start-value');
    expect(computed).not.toHaveAttribute('title');
    fireEvent.focus(computed);
    // describe={false}: the tooltip restates the sr-only reading, so the panel
    // is aria-hidden and must be queried directly rather than via getByRole.
    expect(document.querySelector('[role="tooltip"]')).toHaveTextContent('not a committed start');
  });

  describe('soft deadline row (#690)', () => {
    beforeEach(() => {
      mutate.mockReset();
      // Dates print without a year only in the current one: pin the fixtures' year.
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-01-15T12:00:00Z'));
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('hides the row for a read-only viewer when no deadline is set', () => {
      render(<TaskScheduleStrip task={makeTask({ deadline: null })} />);
      expect(screen.queryByRole('group', { name: 'Deadline' })).not.toBeInTheDocument();
    });

    it('shows the deadline read-only, with no slip when the finish is earlier', () => {
      render(<TaskScheduleStrip task={makeTask({ deadline: '2026-02-06' })} />);
      const row = screen.getByRole('group', { name: 'Deadline' });
      expect(within(row).getByText('Feb 6')).toBeInTheDocument();
      expect(within(row).queryByText(/past deadline/)).not.toBeInTheDocument();
      expect(within(row).queryByRole('textbox')).not.toBeInTheDocument();
    });

    it('says how many days the forecast finish lands past the deadline', () => {
      render(<TaskScheduleStrip task={makeTask({ deadline: '2026-01-23' })} />);
      expect(screen.getByText('5 days past deadline')).toBeInTheDocument();
    });

    it('an editor gets a date input even with no deadline, and a change PATCHes it', () => {
      render(<TaskScheduleStrip task={makeTask({ deadline: null })} projectId="p1" canEdit />);
      const input = screen.getByLabelText('Deadline', { selector: 'input' });
      expect(input).toHaveValue('');
      fireEvent.change(input, { target: { value: '2026-02-06' } });
      expect(mutate).toHaveBeenCalledWith(
        {
          fieldWrite: expect.anything() as unknown,
          id: 't1',
          projectId: 'p1',
          deadline: '2026-02-06',
        },
        expect.anything(),
      );
    });

    it('clearing the input sends null', () => {
      render(
        <TaskScheduleStrip task={makeTask({ deadline: '2026-02-06' })} projectId="p1" canEdit />,
      );
      fireEvent.change(screen.getByLabelText('Deadline', { selector: 'input' }), {
        target: { value: '' },
      });
      expect(mutate.mock.calls[0][0]).toEqual({
        fieldWrite: expect.anything() as unknown,
        id: 't1',
        projectId: 'p1',
        deadline: null,
      });
    });

    it('a failed write surfaces an inline alert', () => {
      mutate.mockImplementation((vars) => refuseFieldWrite(vars, axiosRefusal(500, {})));
      render(<TaskScheduleStrip task={makeTask({ deadline: null })} projectId="p1" canEdit />);
      fireEvent.change(screen.getByLabelText('Deadline', { selector: 'input' }), {
        target: { value: '2026-02-06' },
      });
      expect(screen.getByRole('alert')).toHaveTextContent("Couldn't save deadline.");
    });
  });

  describe('planned start', () => {
    const input = () => screen.getByLabelText('Planned start');
    beforeEach(() => {
      mutate.mockReset();
      useFieldWriteStore.setState({ writes: {} });
    });

    it('saves once the user leaves it, not on each date typed through', () => {
      render(<TaskScheduleStrip task={makeTask()} projectId="p1" canEdit />);
      expect(input()).toHaveValue('2026-01-13');
      fireEvent.change(input(), { target: { value: '2026-02-01' } });
      fireEvent.change(input(), { target: { value: '2026-02-12' } });
      expect(mutate).not.toHaveBeenCalled();
      fireEvent.blur(input());
      expect(mutate).toHaveBeenCalledTimes(1);
      expect(mutate.mock.calls[0][0]).toMatchObject({ id: 't1', planned_start: '2026-02-12' });
    });

    it('clearing it sends null', () => {
      render(<TaskScheduleStrip task={makeTask()} projectId="p1" canEdit />);
      fireEvent.change(input(), { target: { value: '' } });
      fireEvent.blur(input());
      expect(mutate.mock.calls[0][0]).toMatchObject({ planned_start: null });
    });

    it('is disabled with the reason when sprint planning owns the dates', () => {
      render(
        <TaskScheduleStrip
          task={makeTask({ datesLockedBySprint: true, plannedStart: null })}
          projectId="p1"
          canEdit
        />,
      );
      expect(input()).toBeDisabled();
      expect(input()).toHaveAccessibleDescription(/Sprint planning sets the dates/);
    });

    it('a milestone sets its date here; a phase and a reader are not offered one', () => {
      const { unmount } = render(
        <TaskScheduleStrip task={makeTask({ isMilestone: true })} projectId="p1" canEdit />,
      );
      expect(screen.getByLabelText('Set date')).toHaveValue('2026-01-13');
      unmount();
      const phase = render(
        <TaskScheduleStrip task={makeTask({ isSummary: true })} projectId="p1" canEdit />,
      );
      expect(screen.queryByLabelText('Planned start')).toBeNull();
      phase.unmount();
      render(<TaskScheduleStrip task={makeTask()} projectId="p1" />);
      expect(screen.queryByLabelText('Planned start')).toBeNull();
    });
  });

  describe('summary duration is rolled up', () => {
    it.each([
      ['an editor', { projectId: 'p1', canEdit: true }],
      ['a viewer', { projectId: 'p1' }],
    ])('shows %s a rolled-up value and no duration control', (_who, props) => {
      render(<TaskScheduleStrip task={makeTask({ isSummary: true })} {...props} />);
      const cell = screen.getByRole('group', { name: 'Duration (rolled up)' });
      expect(cell).toHaveTextContent('12');
      expect(within(cell).queryByRole('button')).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /^Duration/ })).not.toBeInTheDocument();
    });
  });

  describe('free float inside the Float cell (#3344)', () => {
    const floatCell = () => within(screen.getByRole('group', { name: 'Float' }));

    it('shows free float beside total float when the two DIFFER', () => {
      render(<TaskScheduleStrip task={makeTask({ totalFloat: 5, freeFloat: 2 })} />);
      expect(floatCell().getByText('5d')).toBeInTheDocument();
      expect(floatCell().getByText('free 2d')).toBeInTheDocument();
    });

    it('says nothing when free float EQUALS total float', () => {
      // The equal case is a task with no successor, which is the common shape of
      // a leaf row. "3d · free 3d" states one fact twice in the narrowest cell on
      // the strip (web rule 284) and teaches the reader to stop looking at it.
      render(<TaskScheduleStrip task={makeTask({ totalFloat: 3, freeFloat: 3 })} />);
      expect(floatCell().getByText('3d')).toBeInTheDocument();
      expect(floatCell().queryByText(/free /)).toBeNull();
    });

    it('says nothing when free float is absent from an older payload', () => {
      render(<TaskScheduleStrip task={makeTask({ totalFloat: 3, freeFloat: null })} />);
      expect(floatCell().queryByText(/free /)).toBeNull();
    });

    it('shows a NEGATIVE free float, which is a real and different fact', () => {
      // Total float positive, free float negative: this row has slack against
      // the project finish and is ALREADY late against its own successor. That
      // is the case the pair exists to make visible.
      render(<TaskScheduleStrip task={makeTask({ totalFloat: 4, freeFloat: -1 })} />);
      expect(floatCell().getByText('free -1d')).toBeInTheDocument();
    });

    it("folds free float into the cell's spoken text, not only its pixels", () => {
      // The chip carries its own `aria-label` (#2454, rule 287 — it is no
      // longer `aria-hidden`, since a Tooltip trigger cannot sit inside a
      // decorative aria-hidden container), so a screen-reader user reaches the
      // full reading rather than only the total.
      render(<TaskScheduleStrip task={makeTask({ totalFloat: 5, freeFloat: 2 })} />);
      expect(screen.getByLabelText('free float 2 working days')).toBeInTheDocument();
    });

    it('surfaces the free-float definition via Tooltip, not a bare title (#2454)', () => {
      render(<TaskScheduleStrip task={makeTask({ totalFloat: 5, freeFloat: 2 })} />);
      const chip = screen.getByLabelText('free float 2 working days');
      expect(chip).not.toHaveAttribute('title');
      fireEvent.focus(chip);
      // describe={false}: the tooltip restates the aria-label, so the panel is
      // aria-hidden and must be queried directly rather than via getByRole.
      expect(document.querySelector('[role="tooltip"]')).toHaveTextContent('Free float');
    });

    it('renders NO free float at all when total float itself is missing', () => {
      render(<TaskScheduleStrip task={makeTask({ totalFloat: null, freeFloat: 2 })} />);
      expect(floatCell().getByText('—')).toBeInTheDocument();
      expect(floatCell().queryByText(/free /)).toBeNull();
    });
  });

  describe('remaining-duration qualifier chip (ADR-0752 §9)', () => {
    it('shows "Nd left" when remaining work has shrunk below the full estimate', () => {
      render(<TaskScheduleStrip task={makeTask({ duration: 4, remainingDuration: 1 })} />);
      const durationCell = screen.getByRole('group', { name: 'Duration' });
      expect(within(durationCell).getByText('4d')).toBeInTheDocument();
      expect(within(durationCell).getByText('1d left')).toBeInTheDocument();
    });

    it('omits the chip for a not-started task (remaining equals full duration)', () => {
      render(<TaskScheduleStrip task={makeTask({ duration: 4, remainingDuration: 4 })} />);
      const durationCell = screen.getByRole('group', { name: 'Duration' });
      expect(within(durationCell).queryByText(/left/)).not.toBeInTheDocument();
    });

    it('omits the chip for a complete task', () => {
      render(
        <TaskScheduleStrip
          task={makeTask({ duration: 4, remainingDuration: 0, isComplete: true })}
        />,
      );
      const durationCell = screen.getByRole('group', { name: 'Duration' });
      expect(within(durationCell).queryByText(/left/)).not.toBeInTheDocument();
    });

    it('omits the chip when remainingDuration is absent (pre-ADR-0752 payload)', () => {
      render(<TaskScheduleStrip task={makeTask({ duration: 4, remainingDuration: undefined })} />);
      const durationCell = screen.getByRole('group', { name: 'Duration' });
      expect(within(durationCell).queryByText(/left/)).not.toBeInTheDocument();
    });

    it('the chip is aria-hidden with an sr-only long form (rule 276)', () => {
      render(<TaskScheduleStrip task={makeTask({ duration: 4, remainingDuration: 1 })} />);
      const chip = screen.getByText('1d left');
      expect(chip).toHaveAttribute('aria-hidden', 'true');
      expect(screen.getByText(/1 day of work remaining/)).toBeInTheDocument();
    });

    it("folds the remaining-days fact into the editable button's aria-label", () => {
      render(
        <TaskScheduleStrip
          task={makeTask({ duration: 4, remainingDuration: 1 })}
          projectId="p1"
          canEdit={true}
        />,
      );
      expect(
        screen.getByRole('button', { name: 'Duration, 4 days, 1 day left. Edit.' }),
      ).toBeInTheDocument();
      expect(screen.getByText('1d left')).toHaveAttribute('aria-hidden', 'true');
    });
  });

  describe('editable Duration (#2106)', () => {
    beforeEach(() => {
      mutate.mockReset();
      mutateAsync.mockReset().mockResolvedValue(undefined);
      policy = 'keep';
      coarse = false;
      projectHoursPerDay = 8;
    });
    afterEach(() => vi.restoreAllMocks());

    const editableProps = { projectId: 'p1', canEdit: true };

    it('renders Duration as an edit button only when projectId + canEdit are supplied', () => {
      const { rerender } = render(<TaskScheduleStrip task={makeTask()} />);
      // Read-only: a group, not a button.
      expect(screen.queryByRole('button', { name: /Duration/i })).not.toBeInTheDocument();

      rerender(<TaskScheduleStrip task={makeTask()} {...editableProps} />);
      expect(
        screen.getByRole('button', { name: /Duration, 12 days\. Edit\./ }),
      ).toBeInTheDocument();
    });

    it('a Viewer (canEdit false) sees the read-only Duration cell', () => {
      render(<TaskScheduleStrip task={makeTask()} projectId="p1" canEdit={false} />);
      expect(screen.queryByRole('button', { name: /Duration/i })).not.toBeInTheDocument();
      expect(
        within(screen.getByRole('group', { name: 'Duration' })).getByText('12d'),
      ).toBeInTheDocument();
    });

    it('milestones never render an editable duration even when editable', () => {
      render(<TaskScheduleStrip task={makeTask({ isMilestone: true })} {...editableProps} />);
      expect(screen.queryByRole('button', { name: /Duration/i })).not.toBeInTheDocument();
      expect(screen.queryByRole('group', { name: 'Duration' })).not.toBeInTheDocument();
    });

    it('typing a new value and pressing Enter commits duration via PATCH', async () => {
      const user = userEvent.setup();
      mutate.mockImplementation((_vars, opts) => opts?.onSuccess?.());
      render(<TaskScheduleStrip task={makeTask()} {...editableProps} />);

      await user.click(screen.getByRole('button', { name: /Duration, 12 days/ }));
      const input = screen.getByRole('textbox', { name: 'Duration in days' });
      await user.clear(input);
      await user.type(input, '20');
      await user.keyboard('{Enter}');

      expect(mutate).toHaveBeenCalledTimes(1);
      expect(mutate.mock.calls[0][0]).toEqual({
        fieldWrite: expect.anything() as unknown,
        id: 't1',
        projectId: 'p1',
        duration: 20,
      });
      // Commit announced on the live region.
      expect(screen.getByRole('status')).toHaveTextContent('Duration set to 20 days');
    });

    it('converts an hours entry through the project calendar, not a fixed 8h day', async () => {
      // #3042 (completing #2975). 7h at 4h/day is 1.75 days → 2. At the 8h default
      // it would be 1, so this pair fails if the strip stops reading the calendar.
      // The `#Nh` token asserts the same pair in `buildMode/authoringTokens.test.ts`;
      // the two paths agreeing on a non-8h calendar is the whole point of the fix.
      const user = userEvent.setup();
      projectHoursPerDay = 4;
      mutate.mockImplementation((_vars, opts) => opts?.onSuccess?.());
      render(<TaskScheduleStrip task={makeTask({ durationUnit: 'hours' })} {...editableProps} />);

      await user.click(screen.getByRole('button', { name: /Duration/ }));
      // The input announces the unit it is actually read in (#3211). It said
      // "Duration in days" on an hours-authored cell, which told a screen-reader
      // user to type days — a 4x error on this test's own 4h/day calendar.
      const input = screen.getByRole('textbox', { name: 'Duration in hours' });
      await user.clear(input);
      await user.type(input, '7');
      await user.keyboard('{Enter}');

      expect(mutate).toHaveBeenCalledTimes(1);
      expect(mutate.mock.calls[0][0]).toEqual({
        fieldWrite: expect.anything() as unknown,
        id: 't1',
        projectId: 'p1',
        duration: 2,
      });
    });

    it('names the duration input for the unit it is read in, not always days', async () => {
      // Pins the corrected contract from both sides so neither can silently
      // regress to the old always-"days" label.
      const user = userEvent.setup();
      const { unmount } = render(
        <TaskScheduleStrip task={makeTask({ durationUnit: 'hours' })} {...editableProps} />,
      );
      await user.click(screen.getByRole('button', { name: /Duration/ }));
      expect(screen.getByRole('textbox', { name: 'Duration in hours' })).toBeInTheDocument();
      expect(screen.queryByRole('textbox', { name: 'Duration in days' })).not.toBeInTheDocument();
      unmount();

      render(<TaskScheduleStrip task={makeTask({ durationUnit: 'days' })} {...editableProps} />);
      await user.click(screen.getByRole('button', { name: /Duration/ }));
      expect(screen.getByRole('textbox', { name: 'Duration in days' })).toBeInTheDocument();
    });

    it('accepts the "2w" weeks shorthand (reuses parseDurationInput → 10)', async () => {
      const user = userEvent.setup();
      mutate.mockImplementation((_vars, opts) => opts?.onSuccess?.());
      render(<TaskScheduleStrip task={makeTask()} {...editableProps} />);

      await user.click(screen.getByRole('button', { name: /Duration, 12 days/ }));
      const input = screen.getByRole('textbox', { name: 'Duration in days' });
      await user.clear(input);
      await user.type(input, '2w{Enter}');

      expect(mutate.mock.calls[0][0]).toEqual({
        fieldWrite: expect.anything() as unknown,
        id: 't1',
        projectId: 'p1',
        duration: 10,
      });
    });

    it('rejects invalid input inline without committing (rule 225)', async () => {
      const user = userEvent.setup();
      render(<TaskScheduleStrip task={makeTask()} {...editableProps} />);

      await user.click(screen.getByRole('button', { name: /Duration, 12 days/ }));
      const input = screen.getByRole('textbox', { name: 'Duration in days' });
      await user.clear(input);
      await user.type(input, 'abc{Enter}');

      expect(mutate).not.toHaveBeenCalled();
      expect(screen.getByRole('alert')).toHaveTextContent(/whole number of days/i);
      // Stays in edit mode so the user can fix it.
      expect(screen.getByRole('textbox', { name: 'Duration in days' })).toBeInTheDocument();
    });

    it('Escape cancels the edit without committing', async () => {
      const user = userEvent.setup();
      render(<TaskScheduleStrip task={makeTask()} {...editableProps} />);

      await user.click(screen.getByRole('button', { name: /Duration, 12 days/ }));
      const input = screen.getByRole('textbox', { name: 'Duration in days' });
      await user.clear(input);
      await user.type(input, '99');
      await user.keyboard('{Escape}');

      expect(mutate).not.toHaveBeenCalled();
      expect(screen.getByRole('button', { name: /Duration, 12 days/ })).toBeInTheDocument();
    });

    it('surfaces the server span-cap message inline on a rejected PATCH (#1862)', async () => {
      const user = userEvent.setup();
      mutate.mockImplementation((vars) =>
        refuseFieldWrite(vars, axiosRefusal(400, { duration: ['Exceeds the project span.'] })),
      );
      render(<TaskScheduleStrip task={makeTask()} {...editableProps} />);

      await user.click(screen.getByRole('button', { name: /Duration, 12 days/ }));
      const input = screen.getByRole('textbox', { name: 'Duration in days' });
      await user.clear(input);
      await user.type(input, '9999{Enter}');

      expect(screen.getByRole('alert')).toHaveTextContent('Exceeds the project span.');
    });

    it('raises the Recalc %? prompt under the confirm policy when the task has progress', async () => {
      const user = userEvent.setup();
      policy = 'confirm';
      mutate.mockImplementation((_vars, opts) => opts?.onSuccess?.());
      render(<TaskScheduleStrip task={makeTask({ progress: 50 })} {...editableProps} />);

      await user.click(screen.getByRole('button', { name: /Duration, 12 days/ }));
      await user.clear(screen.getByRole('textbox', { name: 'Duration in days' }));
      await user.type(screen.getByRole('textbox', { name: 'Duration in days' }), '20{Enter}');

      expect(screen.getByTestId('recalc-percent-chip')).toBeInTheDocument();
    });

    it('suppresses the Recalc %? prompt on a coarse pointer (ADR-0151 confirm→keep on touch)', async () => {
      const user = userEvent.setup();
      policy = 'confirm';
      coarse = true;
      mutate.mockImplementation((_vars, opts) => opts?.onSuccess?.());
      render(<TaskScheduleStrip task={makeTask({ progress: 50 })} {...editableProps} />);

      await user.click(screen.getByRole('button', { name: /Duration, 12 days/ }));
      await user.clear(screen.getByRole('textbox', { name: 'Duration in days' }));
      await user.type(screen.getByRole('textbox', { name: 'Duration in days' }), '20{Enter}');

      expect(mutate).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId('recalc-percent-chip')).not.toBeInTheDocument();
    });
  });

  describe('no-committed-start advisory (#2314)', () => {
    beforeEach(() => {
      mutate.mockReset();
      policy = 'keep';
      coarse = false;
    });
    afterEach(() => vi.restoreAllMocks());

    const editableProps = { projectId: 'p1', canEdit: true };
    // Flagged: IN_PROGRESS with no PM-committed plannedStart (CPM fills start).
    const flagged = () => makeTask({ status: 'IN_PROGRESS', plannedStart: null });

    it('renders the advisory with both remediations for an editable flagged task', () => {
      render(<TaskScheduleStrip task={flagged()} {...editableProps} />);
      expect(screen.getByText('No committed start')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /Set committed start/i })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Move to To Do' })).toBeInTheDocument();
    });

    it('carries the same docs deep-link as the row chip (#2484)', () => {
      render(<TaskScheduleStrip task={flagged()} {...editableProps} />);
      const help = screen.getByRole('link', { name: /how dates work/i });
      // One condition, one explanation — the chip popover and this advisory
      // must resolve to the identical anchor (web-rule 212).
      expect(help).toHaveAttribute(
        'href',
        'https://docs.trueppm.com/features/schedule/dates/#committed-vs-computed-start-dates',
      );
      expect(help).toHaveAttribute('rel', 'noopener noreferrer');
    });

    it('"Set committed start" PATCHes planned_start = the computed start', async () => {
      render(<TaskScheduleStrip task={flagged()} {...editableProps} />);
      await userEvent.click(screen.getByRole('button', { name: /Set committed start/i }));
      expect(mutate).toHaveBeenCalledTimes(1);
      expect(mutate).toHaveBeenCalledWith(
        { id: 't1', projectId: 'p1', planned_start: '2026-01-13' },
        expect.anything(),
      );
    });

    it('"Move to To Do" PATCHes status NOT_STARTED', async () => {
      render(<TaskScheduleStrip task={flagged()} {...editableProps} />);
      await userEvent.click(screen.getByRole('button', { name: 'Move to To Do' }));
      expect(mutate).toHaveBeenCalledWith(
        { id: 't1', projectId: 'p1', status: 'NOT_STARTED' },
        expect.anything(),
      );
    });

    it('explains the missing bar on a COMPLETE task without offering a fix (#5356)', () => {
      render(
        <TaskScheduleStrip
          task={makeTask({ status: 'COMPLETE', plannedStart: null })}
          {...editableProps}
        />,
      );
      expect(screen.queryByText('No committed start')).not.toBeInTheDocument();
      expect(screen.getByText('Not on the timeline')).toBeInTheDocument();
      expect(screen.getByText('Finished without a committed start.')).toBeInTheDocument();
      expect(screen.queryByText(/whenever a predecessor moves/)).not.toBeInTheDocument();
      expect(
        screen.queryByRole('button', { name: /Set committed start|Move to To Do/i }),
      ).not.toBeInTheDocument();
    });

    it('does not render the advisory when the task is not flagged', () => {
      // NOT_STARTED (no flag) and IN_PROGRESS-but-committed both suppress it.
      const { rerender } = render(
        <TaskScheduleStrip
          task={makeTask({ status: 'NOT_STARTED', plannedStart: null })}
          {...editableProps}
        />,
      );
      expect(screen.queryByText('No committed start')).not.toBeInTheDocument();
      rerender(
        <TaskScheduleStrip
          task={makeTask({ status: 'IN_PROGRESS', plannedStart: '2026-01-13' })}
          {...editableProps}
        />,
      );
      expect(screen.queryByText('No committed start')).not.toBeInTheDocument();
    });

    it('marks the Start value as computed (sr-only qualifier) when flagged, in the read-only path too', () => {
      const { rerender } = render(<TaskScheduleStrip task={flagged()} />);
      expect(screen.getByText('(computed, not committed)')).toBeInTheDocument();
      // Committed start → no computed cue.
      rerender(<TaskScheduleStrip task={makeTask({ plannedStart: '2026-01-13' })} />);
      expect(screen.queryByText('(computed, not committed)')).not.toBeInTheDocument();
    });

    it('renders the visible "computed" qualifier chip beside a flagged Start date', () => {
      // #2379 — the design's visible qualifier. The chip is aria-hidden so the
      // sr-only "(computed, not committed)" stays the single accessible channel
      // (web-rule 216); assert the visible text and the hidden-from-AT state.
      // Scoped to the Start cell: since #2424 the Float cell carries its own
      // `computed` chip, so an unscoped query matches two nodes.
      const { rerender } = render(<TaskScheduleStrip task={flagged()} />);
      const chip = within(screen.getByRole('group', { name: 'Start' })).getByText('computed');
      expect(chip).toBeInTheDocument();
      expect(chip).toHaveAttribute('aria-hidden', 'true');
      // Committed start → plain date, no chip.
      rerender(<TaskScheduleStrip task={makeTask({ plannedStart: '2026-01-13' })} />);
      expect(
        within(screen.getByRole('group', { name: 'Start' })).queryByText('computed'),
      ).not.toBeInTheDocument();
    });

    it('marks Float as computed and turns the cell critical on negative float (#2424)', () => {
      // Float is a metric, not a flag — it belongs beside the other server-computed
      // schedule values and must not read as editable. Negative float is the
      // exception the FLAGS band raises separately.
      const { rerender } = render(<TaskScheduleStrip task={makeTask({ totalFloat: 5 })} />);
      const float = screen.getByRole('group', { name: 'Float' });
      expect(within(float).getByText('computed')).toHaveAttribute('aria-hidden', 'true');
      expect(within(float).getByText('5d')).toBeInTheDocument();

      rerender(<TaskScheduleStrip task={makeTask({ totalFloat: -3 })} />);
      const negative = screen.getByRole('group', { name: 'Float' });
      expect(within(negative).getByText('-3d')).toBeInTheDocument();
      expect(negative.querySelector('.text-semantic-critical')).not.toBeNull();
    });

    it('says how far behind a deadline a critical task is (#804)', () => {
      const { rerender } = render(
        <TaskScheduleStrip task={makeTask({ isCritical: true, totalFloat: -3 })} />,
      );
      expect(screen.getByText(/^Behind a deadline by 3 working days\./)).toBeInTheDocument();
      expect(screen.queryByText(/zero float/)).not.toBeInTheDocument();

      rerender(<TaskScheduleStrip task={makeTask({ isCritical: true, totalFloat: -1 })} />);
      expect(screen.getByText(/^Behind a deadline by 1 working day\./)).toBeInTheDocument();
      rerender(<TaskScheduleStrip task={makeTask({ isCritical: true, totalFloat: 0 })} />);
      expect(screen.getByText(/zero float/)).toBeInTheDocument();
    });

    it('never marks a milestone Date as computed', () => {
      render(
        <TaskScheduleStrip
          task={makeTask({ isMilestone: true, status: 'IN_PROGRESS', plannedStart: null })}
        />,
      );
      expect(screen.queryByText('(computed, not committed)')).not.toBeInTheDocument();
    });
  });

  describe('uncommitted-start note for work not yet in progress (#3063)', () => {
    beforeEach(() => {
      mutate.mockReset();
      policy = 'keep';
      coarse = false;
    });
    afterEach(() => vi.restoreAllMocks());

    const editableProps = { projectId: 'p1', canEdit: true };
    // The gutter case: NOT_STARTED, no committed start, CPM has filled `start`.
    // This task draws no bar on the canvas and sits in the Unscheduled tray.
    const uncommitted = () => makeTask({ status: 'NOT_STARTED', plannedStart: null });

    it('marks the Start value as computed — the regression #3063 fixes', () => {
      // Before the predicate split this rendered as a plain, committed-looking
      // date: the cue was gated on isMissingCommittedStart, which excludes
      // NOT_STARTED, i.e. exactly the status with no bar to explain.
      render(<TaskScheduleStrip task={uncommitted()} {...editableProps} />);
      expect(screen.getByText('(computed, not committed)')).toBeInTheDocument();
      expect(
        within(screen.getByRole('group', { name: 'Start' })).getByText('computed'),
      ).toBeInTheDocument();
    });

    it('marks it computed on the read-only path too', () => {
      render(<TaskScheduleStrip task={uncommitted()} />);
      expect(screen.getByText('(computed, not committed)')).toBeInTheDocument();
    });

    it('explains the blank row and offers the commit', () => {
      render(<TaskScheduleStrip task={uncommitted()} {...editableProps} />);
      expect(screen.getByText('Not on the timeline')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /Set committed start/i })).toBeInTheDocument();
    });

    it('does not scold — no amber advisory and no no-op demotion', () => {
      // NOT_STARTED without a committed start is ordinary unplanned work, not the
      // data-integrity defect the #2314 advisory marks. "Move to To Do" would be
      // a no-op here (the task is already To Do).
      render(<TaskScheduleStrip task={uncommitted()} {...editableProps} />);
      expect(screen.queryByText('No committed start')).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Move to To Do' })).not.toBeInTheDocument();
    });

    it('commits the CPM-computed start as planned_start', async () => {
      render(<TaskScheduleStrip task={uncommitted()} {...editableProps} />);
      await userEvent.click(screen.getByRole('button', { name: /Set committed start/i }));
      expect(mutate).toHaveBeenCalledTimes(1);
      expect(mutate).toHaveBeenCalledWith(
        { id: 't1', projectId: 'p1', planned_start: '2026-01-13' },
        expect.anything(),
      );
    });

    it('names the date it will commit, so the button is not a blind write', () => {
      render(<TaskScheduleStrip task={uncommitted()} {...editableProps} />);
      expect(
        screen.getByRole('button', { name: /Set committed start \(Jan 13\)/i }),
      ).toBeInTheDocument();
    });

    it('carries the same docs deep-link as the advisory and the row chip', () => {
      render(<TaskScheduleStrip task={uncommitted()} {...editableProps} />);
      expect(screen.getByRole('link', { name: /how dates work/i })).toHaveAttribute(
        'href',
        'https://docs.trueppm.com/features/schedule/dates/#committed-vs-computed-start-dates',
      );
    });

    it('disappears entirely once a start is committed', () => {
      render(
        <TaskScheduleStrip
          task={makeTask({ status: 'NOT_STARTED', plannedStart: '2026-01-13' })}
          {...editableProps}
        />,
      );
      expect(screen.queryByText('Not on the timeline')).not.toBeInTheDocument();
      expect(screen.queryByText('(computed, not committed)')).not.toBeInTheDocument();
    });

    it('never renders alongside the #2314 advisory — the two branches are exclusive', () => {
      render(
        <TaskScheduleStrip
          task={makeTask({ status: 'IN_PROGRESS', plannedStart: null })}
          {...editableProps}
        />,
      );
      expect(screen.getByText('No committed start')).toBeInTheDocument();
      expect(screen.queryByText('Not on the timeline')).not.toBeInTheDocument();
    });

    it('announces the commit — the write is otherwise silent to a screen reader', async () => {
      // The visible proof of success is the note DISAPPEARING, which announces
      // nothing. The strip already owns an aria-live region that the duration
      // commit writes into; the start commit must reach it too.
      render(<TaskScheduleStrip task={uncommitted()} {...editableProps} />);
      await userEvent.click(screen.getByRole('button', { name: /Set committed start/i }));
      // Drive the mutation's success path the way the hook's caller would.
      const opts = mutate.mock.calls[0][1] as { onSuccess?: () => void };
      opts.onSuccess?.();
      expect(
        await screen.findByText(
          /Committed start set to Jan 13\. This task is now on the timeline\./,
        ),
      ).toBeInTheDocument();
    });

    it('still marks the date computed for a sprint-assigned task, but claims no missing bar', () => {
      // A sprint IS a commitment to the canvas: drawTaskBar gates on
      // `!plannedStart && !sprintId`, so this row draws a bar (floored to the
      // sprint window, ADR-0168) and useUnscheduledTasks leaves it out of the
      // gutter. The date is still CPM-derived, so the cue is right — but "Not on
      // the timeline" would be false, and the commit would overwrite the floor.
      render(
        <TaskScheduleStrip
          task={makeTask({ status: 'NOT_STARTED', plannedStart: null, sprintId: 's1' })}
          {...editableProps}
        />,
      );
      expect(screen.getByText('(computed, not committed)')).toBeInTheDocument();
      expect(screen.queryByText('Not on the timeline')).not.toBeInTheDocument();
    });

    it('stays silent for a summary row, whose dates roll up from children', () => {
      render(
        <TaskScheduleStrip
          task={makeTask({ status: 'NOT_STARTED', plannedStart: null, isSummary: true })}
          {...editableProps}
        />,
      );
      expect(screen.queryByText('Not on the timeline')).not.toBeInTheDocument();
      expect(screen.queryByText('(computed, not committed)')).not.toBeInTheDocument();
    });
  });
});

// ---------------------------------------------------------------------------
// Date-gated promote disclosure (#3075)
// ---------------------------------------------------------------------------

describe('the drawer discloses the date-gated promote', () => {
  // Pinned, and every date below is derived from it — the label under test is a
  // comparison against the *server's* date, so a literal would silently start
  // testing a different branch on a different day.
  const SERVER_TODAY = '2026-01-13';

  function shift(days: number): string {
    const [y, m, d] = SERVER_TODAY.split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
  }

  const editableProps = { projectId: 'p1', canEdit: true };

  function uncommittedStartingOn(start: string): Task {
    return makeTask({ status: 'NOT_STARTED', plannedStart: null, start });
  }

  afterEach(() => {
    serverDate = undefined;
  });

  it('names the status change when the start has already arrived', () => {
    serverDate = SERVER_TODAY;
    render(<TaskScheduleStrip task={uncommittedStartingOn(SERVER_TODAY)} {...editableProps} />);
    expect(
      screen.getByRole('button', { name: /also marks this task In progress/i }),
    ).toBeInTheDocument();
  });

  it('names the backdating for a start in the past', () => {
    serverDate = SERVER_TODAY;
    render(<TaskScheduleStrip task={uncommittedStartingOn(shift(-3))} {...editableProps} />);
    expect(
      screen.getByRole('button', { name: /In progress, backdated to that day/i }),
    ).toBeInTheDocument();
  });

  it('stays silent for a start that has not arrived', () => {
    serverDate = SERVER_TODAY;
    render(<TaskScheduleStrip task={uncommittedStartingOn(shift(5))} {...editableProps} />);
    expect(screen.getByRole('button', { name: /Set committed start/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /In progress/i })).not.toBeInTheDocument();
  });

  it('stays silent when the project has not loaded, rather than guessing', () => {
    // The label is a promise about what the click will do. With no server date there
    // is nothing to base one on, and the browser's clock is exactly the substitute
    // this must not make.
    serverDate = undefined;
    render(<TaskScheduleStrip task={uncommittedStartingOn(shift(-3))} {...editableProps} />);
    expect(screen.queryByRole('button', { name: /In progress/i })).not.toBeInTheDocument();
  });

  it('gives the visible label and the accessible name the same text', () => {
    serverDate = SERVER_TODAY;
    render(<TaskScheduleStrip task={uncommittedStartingOn(SERVER_TODAY)} {...editableProps} />);
    const button = screen.getByRole('button', { name: /also marks this task In progress/i });
    expect(button.getAttribute('aria-label')).toBe(button.textContent);
  });
});

describe('TaskScheduleStrip read-only hours at the project rate (#3062)', () => {
  afterEach(() => {
    projectHoursPerDay = 8;
  });

  it('a viewer under a provider reads a 2-day task as 8h on a 4h/day calendar', () => {
    projectHoursPerDay = 4;
    const qc = new QueryClient();
    render(
      <QueryClientProvider client={qc}>
        <TaskScheduleStrip
          task={makeTask({ duration: 2, durationUnit: 'hours' })}
          projectId="p1"
          canEdit={false}
        />
      </QueryClientProvider>,
    );
    expect(screen.getByText('8h')).toBeInTheDocument();
  });

  it('renders with no QueryClientProvider, falling back to the 8h day', () => {
    projectHoursPerDay = 4;
    render(
      <TaskScheduleStrip
        task={makeTask({ duration: 2, durationUnit: 'hours' })}
        projectId="p1"
        canEdit={false}
      />,
    );
    expect(screen.getByText('16h')).toBeInTheDocument();
  });

  it('an explicit hoursPerDay prop wins over the project rate', () => {
    projectHoursPerDay = 4;
    const qc = new QueryClient();
    render(
      <QueryClientProvider client={qc}>
        <TaskScheduleStrip
          task={makeTask({ duration: 2, durationUnit: 'hours' })}
          projectId="p1"
          hoursPerDay={6}
        />
      </QueryClientProvider>,
    );
    expect(screen.getByText('12h')).toBeInTheDocument();
  });
});

describe('TaskScheduleStrip — retyped duration (#2760)', () => {
  beforeEach(() => {
    mutate.mockReset();
  });

  const open = async () => {
    const user = userEvent.setup();
    render(<TaskScheduleStrip task={makeTask({ duration: 1 })} projectId="p1" canEdit />);
    await user.click(screen.getByRole('button', { name: /Duration, 1 day/ }));
    return screen.getByRole('textbox', { name: /Duration in/ });
  };

  it('PATCHes the same value when it was typed again', async () => {
    const input = await open();
    fireEvent.input(input, { target: { value: '1' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(mutate).toHaveBeenCalledTimes(1);
    expect(mutate.mock.calls[0][0]).toEqual({
      fieldWrite: expect.anything() as unknown,
      id: 't1',
      projectId: 'p1',
      duration: 1,
    });
  });

  it('sends nothing when the value was not touched', async () => {
    const input = await open();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(mutate).not.toHaveBeenCalled();
  });
});
