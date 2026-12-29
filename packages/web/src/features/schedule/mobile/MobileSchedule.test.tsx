/**
 * MobileSchedule unit tests (#1671, ADR-0348).
 *
 * Covers:
 *  - scheduled tasks render as rows; a row tap sets scheduleStore.selectedTaskId
 *    (the shared TaskDetailDrawer open path)
 *  - one-tap complete issues the toggle PATCH { status: 'COMPLETE' }
 *  - loading / error / empty / not-scheduled states each render
 *  - a critical row exposes the critical state in its accessible name
 */
import type { ComponentProps } from 'react';
import { screen, fireEvent, waitFor } from '@testing-library/react';
import { renderWithProvidersAndRouter as render } from '@/test/utils';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Task } from '@/types';
import { useScheduleStore } from '@/stores/scheduleStore';
import { classifyScheduleRows } from '../scheduleRowFilter';
import { MobileSchedule } from './MobileSchedule';

const { patchMock, postMock } = vi.hoisted(() => ({
  patchMock: vi.fn().mockResolvedValue({ data: {} }),
  postMock: vi.fn().mockResolvedValue({ data: {} }),
}));

// The methodology action is withheld from a non-admin; these specs assert it, so they run as one.
vi.mock('@/hooks/useAdminSettingsAccess', () => ({
  useAdminSettingsAccess: () => ({ verdict: 'admin', refetch: () => {} }),
}));
vi.mock('@/api/client', () => ({
  apiClient: { patch: patchMock, post: postMock },
}));

let mockShowsPlanningDetail: boolean | undefined;
vi.mock('@/hooks/useProject', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/hooks/useProject')>()),
  useProject: () => ({ data: { shows_planning_detail: mockShowsPlanningDetail } }),
}));
let mockRosterFailed = false;
vi.mock('@/hooks/useCurrentUserResourceId', () => ({
  useCurrentUserResourceId: () => ({
    resourceId: mockRosterFailed ? null : 'me',
    resourceIds: new Set(mockRosterFailed ? [] : ['me']),
    isLoading: false,
    isError: mockRosterFailed,
  }),
}));

// Fixed forms — the methodology-hidden empty state (#2619) reads these, and no
// test here exercises relabeling, so a static mock keeps the default suite's
// existing assertions ("No items yet", etc.) untouched.
vi.mock('@/hooks/useIterationLabel', () => ({
  useIterationLabel: () => ({
    singular: 'Sprint',
    plural: 'Sprints',
    lower: 'sprint',
    lowerPlural: 'sprints',
    possessive: "Sprint's",
  }),
}));

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 't1',
    wbs: '1',
    name: 'Task',
    start: '2026-08-01',
    finish: '2026-08-08',
    plannedStart: '2026-08-01',
    duration: 7,
    progress: 40,
    parentId: null,
    isCritical: false,
    isComplete: false,
    isSummary: false,
    isMilestone: false,
    status: 'IN_PROGRESS',
    canEdit: true,
    assignees: [],
    notes: '',
    ...overrides,
  };
}

const noop = () => {};

function renderSchedule(props: Partial<ComponentProps<typeof MobileSchedule>> = {}) {
  return render(
    <MobileSchedule
      tasks={[]}
      projectId="p1"
      readOnly={false}
      readMode={false}
      isLoading={false}
      error={null}
      onAddTask={noop}
      effectiveMethodology="HYBRID"
      {...props}
    />,
  );
}

beforeEach(() => {
  patchMock.mockClear();
  postMock.mockClear();
  mockShowsPlanningDetail = undefined;
  mockRosterFailed = false;
  useScheduleStore.setState({ selectedTaskId: null });
});

describe('MobileSchedule', () => {
  it('renders scheduled tasks as rows and opens the drawer on row tap', () => {
    const task = makeTask({ id: 'row-1', name: 'Wire cladding panels' });
    renderSchedule({ tasks: [task] });

    // Row's accessible name carries name + status + dates.
    const row = screen.getByRole('button', { name: /Wire cladding panels, In progress/ });
    fireEvent.click(row);

    expect(useScheduleStore.getState().selectedTaskId).toBe('row-1');
  });

  it('one-tap complete issues the toggle PATCH', async () => {
    const task = makeTask({ id: 'row-2', name: 'Excavate', status: 'IN_PROGRESS' });
    renderSchedule({ tasks: [task] });

    fireEvent.click(screen.getByRole('button', { name: /Mark Excavate complete/i }));

    await waitFor(() =>
      expect(patchMock).toHaveBeenCalledWith('/tasks/row-2/', { status: 'COMPLETE' }),
    );
    // The row-open path must NOT fire when the complete control is tapped.
    expect(useScheduleStore.getState().selectedTaskId).toBeNull();
  });

  it('surfaces the critical state in the row accessible name', () => {
    renderSchedule({ tasks: [makeTask({ name: 'Pour foundation', isCritical: true })] });
    expect(
      screen.getByRole('button', { name: /Pour foundation.*on the critical path/ }),
    ).toBeInTheDocument();
  });

  it('does not announce a computed phase status as a committed one (#3531)', () => {
    renderSchedule({
      tasks: [
        makeTask({
          id: 'e',
          name: 'Empty phase',
          status: 'NOT_STARTED',
          statusSource: 'none',
          statusRollupCount: 0,
        }),
        makeTask({
          id: 'd',
          name: 'Busy phase',
          status: 'IN_PROGRESS',
          statusSource: 'derived',
          statusRollupCount: 4,
        }),
      ],
    });
    const empty = screen.getByRole('button', { name: /^Empty phase/ });
    expect(empty.getAttribute('aria-label')).not.toContain('Not started');
    expect(empty.getAttribute('aria-label')).toContain('no status');
    expect(
      screen.getByRole('button', { name: /^Busy phase, In progress, rolled up from 4 tasks/ }),
    ).toBeInTheDocument();
  });

  it('renders the loading skeleton while the query is in flight', () => {
    renderSchedule({ isLoading: true });
    expect(screen.getByLabelText('Loading schedule')).toBeInTheDocument();
  });

  it('renders the error state', () => {
    renderSchedule({ error: new Error('boom') });
    expect(screen.getByText("Couldn't load the schedule")).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Try again/i })).toBeInTheDocument();
  });

  it('renders the empty state when there are no tasks', () => {
    renderSchedule({ tasks: [] });
    expect(screen.getByText('No items yet')).toBeInTheDocument();
  });

  // #3312: a project just created from a template is empty for a moment while
  // the apply writes its rows. "No items yet" over that window reads as "the
  // apply failed" — the one screen where the ordinary empty state is a lie.
  it('shows the seeding state instead of "No items yet" while a template apply runs', () => {
    renderSchedule({ tasks: [], seeding: true });
    expect(screen.getByRole('status', { name: 'Setting up your schedule' })).toBeInTheDocument();
    expect(screen.queryByText('No items yet')).not.toBeInTheDocument();
  });

  it('lets a real fetch error outrank the seeding wait', () => {
    renderSchedule({ tasks: [], seeding: true, error: new Error('boom') });
    expect(screen.getByText("Couldn't load the schedule")).toBeInTheDocument();
    expect(screen.queryByRole('status', { name: 'Setting up your schedule' })).toBeNull();
  });

  it('lets the seeding wait outrank the agile empty state', () => {
    renderSchedule({ tasks: [], seeding: true, effectiveMethodology: 'AGILE' });
    expect(screen.queryByText('No dated work to show yet')).toBeNull();
    expect(screen.getByRole('status', { name: 'Setting up your schedule' })).toBeInTheDocument();
  });

  // #2619: AGILE hides this view's nav entry (methodologyTabs.ts), but the
  // route stays reachable by direct URL on purpose — the mobile surface must
  // show the same explanatory state the desktop canvas does, not "No items yet".
  it('shows the methodology-mismatch empty state on an AGILE project', () => {
    renderSchedule({ tasks: [], effectiveMethodology: 'AGILE' });
    expect(screen.getByText('No dated work to show yet')).toBeInTheDocument();
    expect(screen.queryByText('No items yet')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Go to Sprints' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Go to Grid' })).toBeInTheDocument();
  });

  // #2619 finding A: the AGILE empty state above was the ONLY mismatch signal
  // here, so a phone user on a project with a real schedule saw nothing. The
  // desktop half of this fix without the mobile half would recreate the exact
  // emptiness-gated blind spot on the smaller screen.
  it('warns on a POPULATED schedule under AGILE, and still lists the rows', () => {
    renderSchedule({ tasks: [makeTask()], effectiveMethodology: 'AGILE' });
    expect(
      screen.getByText(/This project is configured as Agile, but it already has a schedule/),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Review methodology' })).toBeInTheDocument();
    // Disjointness: the banner and the empty state never co-occur.
    expect(screen.queryByText('No dated work to show yet')).not.toBeInTheDocument();
  });

  it('shows no banner on a populated schedule under HYBRID', () => {
    renderSchedule({ tasks: [makeTask()], effectiveMethodology: 'HYBRID' });
    expect(screen.queryByRole('button', { name: 'Review methodology' })).not.toBeInTheDocument();
  });

  it("shows no banner on an EMPTY schedule under AGILE — that is the empty state's job", () => {
    renderSchedule({ tasks: [], effectiveMethodology: 'AGILE' });
    expect(screen.getByText('No dated work to show yet')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Review methodology' })).not.toBeInTheDocument();
  });

  // Rule 392 — the banner renders OUTSIDE the `body` branch that owns loading
  // and error, so it carries its own guard. `tasks: []` while in flight or after
  // a failure is "unknown", never "no schedule to warn about".
  it('shows no banner while the task query is in flight under AGILE', () => {
    renderSchedule({ tasks: [], isLoading: true, effectiveMethodology: 'AGILE' });
    expect(screen.queryByRole('button', { name: 'Review methodology' })).not.toBeInTheDocument();
  });

  it('shows no banner after the task query failed under AGILE', () => {
    renderSchedule({ tasks: [], error: new Error('boom'), effectiveMethodology: 'AGILE' });
    expect(screen.queryByRole('button', { name: 'Review methodology' })).not.toBeInTheDocument();
  });

  it('renders the not-scheduled state when every task is unscheduled', () => {
    const unscheduled = makeTask({
      id: 'u',
      status: 'NOT_STARTED',
      plannedStart: null,
      start: '',
      finish: '',
    });
    renderSchedule({ tasks: [unscheduled] });
    expect(screen.getByText('Not scheduled yet')).toBeInTheDocument();
  });

  it('hides the "+ Task" action for read-only members', () => {
    renderSchedule({ tasks: [makeTask()], readOnly: true });
    expect(screen.queryByRole('button', { name: /^Task$/ })).not.toBeInTheDocument();
  });

  describe('shell v2 on a phone (#5106)', () => {
    const v2 = (over: Partial<NonNullable<ComponentProps<typeof MobileSchedule>['v2']>> = {}) => ({
      milestonesOnly: false,
      onlyMatching: false,
      rowFilter: classifyScheduleRows([], null),
      todaySignal: 0,
      legend: <ul aria-label="Schedule legend" />,
      ...over,
    });
    const tasks = [
      makeTask({ id: 'a', wbs: '1', name: 'Pour footings', isCritical: true }),
      makeTask({ id: 'b', wbs: '2', name: 'Paint fence' }),
      makeTask({ id: 'c', wbs: '3', name: 'Handover', isMilestone: true }),
    ];

    it('draws the legend above the list and leaves Add task to the toolbar', () => {
      renderSchedule({ tasks, v2: v2() });
      expect(screen.getByRole('list', { name: 'Schedule legend' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /^Task$/ })).not.toBeInTheDocument();
    });

    it('dims what the filter does not match, and removes it only on request', () => {
      const rowFilter = classifyScheduleRows(tasks, new Set(['a']));
      const { rerender } = renderSchedule({ tasks, v2: v2({ rowFilter }) });
      const open = (name: string) => screen.getByRole('button', { name: new RegExp(`^${name},`) });
      expect(open('Paint fence')).toHaveAccessibleDescription("doesn't match filter");
      expect(open('Pour footings')).not.toHaveAttribute('aria-description');
      const bar = open('Paint fence').closest('li')!.querySelector('.ring-inset');
      expect(bar).toHaveClass('opacity-[0.42]');
      const view = (over: Parameters<typeof v2>[0]) => (
        <MobileSchedule
          tasks={tasks}
          projectId="p1"
          readOnly={false}
          readMode={false}
          isLoading={false}
          error={null}
          onAddTask={noop}
          effectiveMethodology="HYBRID"
          v2={v2(over)}
        />
      );
      rerender(view({ rowFilter, onlyMatching: true }));
      expect(screen.getByText('Pour footings')).toBeInTheDocument();
      expect(screen.queryByText('Paint fence')).not.toBeInTheDocument();
    });

    it('never fades a critical bar’s outline', () => {
      const rowFilter = classifyScheduleRows(tasks, new Set(['b']));
      renderSchedule({ tasks, v2: v2({ rowFilter }) });
      const bar = screen
        .getByRole('button', { name: /^Pour footings,/ })
        .closest('li')!
        .querySelector('.ring-semantic-critical');
      expect(bar).not.toHaveClass('opacity-[0.42]');
    });

    it('Milestones only narrows the rows', () => {
      const { rerender } = renderSchedule({ tasks, v2: v2() });
      rerender(
        <MobileSchedule
          tasks={tasks}
          projectId="p1"
          readOnly={false}
          readMode={false}
          isLoading={false}
          error={null}
          onAddTask={noop}
          effectiveMethodology="HYBRID"
          v2={v2({ milestonesOnly: true })}
        />,
      );
      expect(screen.getByText('Handover')).toBeInTheDocument();
      expect(screen.queryByText('Pour footings')).not.toBeInTheDocument();
    });

    it('says so when the filter leaves no row', () => {
      renderSchedule({ tasks: [tasks[1]], v2: v2({ milestonesOnly: true }) });
      expect(screen.getByTestId('mobile-filter-empty')).toHaveTextContent(
        'No rows match the filter.',
      );
    });

    it('Today scrolls to and focuses the first row still running on or after today', () => {
      const scrolled: string[] = [];
      const spy = vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(function (
        this: HTMLElement,
      ) {
        scrolled.push(this.getAttribute('data-task-id') ?? '');
      });
      const future = makeTask({
        id: 'f',
        wbs: '2',
        name: 'Future work',
        start: '2999-01-01',
        finish: '2999-01-09',
      });
      const past = makeTask({
        id: 'p',
        wbs: '1',
        name: 'Past work',
        start: '2000-01-01',
        finish: '2000-01-09',
      });
      const base = {
        tasks: [past, future],
        projectId: 'p1',
        readOnly: false,
        readMode: false,
        isLoading: false,
        error: null,
        onAddTask: noop,
        effectiveMethodology: 'HYBRID' as const,
      };
      const { rerender } = renderSchedule({ ...base, v2: v2() });
      expect(scrolled).toEqual([]);
      rerender(<MobileSchedule {...base} v2={v2({ todaySignal: 1 })} />);
      expect(scrolled).toEqual(['f']);
      expect(screen.getByRole('button', { name: /^Future work,/ })).toHaveFocus();
      spy.mockRestore();
    });
  });
});

describe('MobileSchedule quick-add (#1634)', () => {
  const nameField = () => screen.getByRole('textbox', { name: 'Item name' });
  const durationField = () => screen.getByRole('textbox', { name: 'Duration' });
  const submit = () => fireEvent.submit(screen.getByRole('form', { name: 'Quick add item' }));

  it('posts name and duration, then clears and refocuses for the next row', async () => {
    renderSchedule();
    fireEvent.change(nameField(), { target: { value: ' Pour footings ' } });
    fireEvent.change(durationField(), { target: { value: '2w' } });
    submit();

    await waitFor(() =>
      expect(postMock).toHaveBeenCalledWith('/tasks/', {
        project: 'p1',
        name: 'Pour footings',
        duration: 10,
      }),
    );
    expect(nameField()).toHaveValue('');
    expect(durationField()).toHaveValue('');
    expect(nameField()).toHaveFocus();
    expect(await screen.findByText('Added Pour footings')).toBeInTheDocument();
  });

  it('defaults a blank duration to one day and ignores a blank name', async () => {
    renderSchedule();
    submit();
    expect(postMock).not.toHaveBeenCalled();
    fireEvent.change(nameField(), { target: { value: 'Survey' } });
    submit();
    await waitFor(() =>
      expect(postMock).toHaveBeenCalledWith('/tasks/', expect.objectContaining({ duration: 1 })),
    );
  });

  it.each(['abc', '0'])('refuses the duration %s and keeps the text', (bad) => {
    renderSchedule();
    fireEvent.change(nameField(), { target: { value: 'Survey' } });
    fireEvent.change(durationField(), { target: { value: bad } });
    submit();
    expect(screen.getByRole('alert')).toHaveTextContent('at least 1 day');
    expect(nameField()).toHaveValue('Survey');
    expect(postMock).not.toHaveBeenCalled();
  });

  it('keeps the text and says so when offline', () => {
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    renderSchedule();
    fireEvent.change(nameField(), { target: { value: 'Survey' } });
    submit();
    expect(screen.getByRole('alert')).toHaveTextContent('offline');
    expect(nameField()).toHaveValue('Survey');
    expect(postMock).not.toHaveBeenCalled();
    online.mockRestore();
  });

  it('gives the name back when the create fails', async () => {
    postMock.mockRejectedValueOnce(new Error('403'));
    renderSchedule();
    fireEvent.change(nameField(), { target: { value: 'Survey' } });
    submit();
    await waitFor(() => expect(nameField()).toHaveValue('Survey'));
  });

  it('is absent for a reader who cannot author', () => {
    renderSchedule({ readOnly: true });
    expect(screen.queryByRole('form', { name: 'Quick add item' })).not.toBeInTheDocument();
  });
});

// #5579 — the phone and Agile empty states offer "Apply a template" to whoever
// `ScheduleView` hands the sheet's props to; a refused reader gets none.
describe('MobileSchedule — apply a template', () => {
  const templateApply = {
    projectId: 'p1',
    projectName: 'Atlas',
    programId: null,
    onApplied: () => {},
  };
  const offer = () => screen.queryByRole('button', { name: 'Apply a template' });

  it.each(['HYBRID', 'AGILE'] as const)('offers it on an empty %s project', (methodology) => {
    renderSchedule({ effectiveMethodology: methodology, templateApply });
    expect(offer()).toHaveClass('max-md:min-h-11');
  });

  it.each(['HYBRID', 'AGILE'] as const)(
    'offers nothing on an empty %s project without the props',
    (methodology) => {
      renderSchedule({ effectiveMethodology: methodology });
      expect(offer()).not.toBeInTheDocument();
    },
  );

  it('offers nothing once there are rows', () => {
    renderSchedule({ tasks: [makeTask()], templateApply });
    expect(offer()).not.toBeInTheDocument();
  });
});

describe('MobileSchedule for a contributor (#2863)', () => {
  const MINE = [{ resourceId: 'me', name: 'Priya', units: 1 }];

  it('My tasks narrows the list to the reader and says how many of how many', () => {
    renderSchedule({
      tasks: [
        makeTask({ id: 'a', wbs: '1', name: 'Mine', assignees: MINE }),
        makeTask({ id: 'b', wbs: '2', name: 'Theirs' }),
      ],
    });
    const toggle = screen.getByRole('button', { name: 'My tasks' });
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('button', { name: /^Theirs,/ })).toBeInTheDocument();

    fireEvent.click(toggle);
    expect(screen.getByRole('button', { name: /^Mine,/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Theirs,/ })).toBeNull();
    expect(screen.getByText('1 of 2 tasks')).toBeInTheDocument();
  });

  it('says so when none of the tasks are theirs', () => {
    renderSchedule({ tasks: [makeTask({ name: 'Theirs' })] });
    fireEvent.click(screen.getByRole('button', { name: 'My tasks' }));
    expect(screen.getByTestId('mobile-filter-empty')).toHaveTextContent(
      'No scheduled tasks are assigned to you in this project.',
    );
  });

  it('keeps the whole list and says so when the roster read failed', () => {
    mockRosterFailed = true;
    renderSchedule({ tasks: [makeTask({ name: 'Theirs' })] });
    fireEvent.click(screen.getByRole('button', { name: 'My tasks' }));
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load the project roster");
    expect(screen.getByRole('button', { name: /^Theirs,/ })).toBeInTheDocument();
    expect(screen.queryByText(/No scheduled tasks are assigned to you/)).toBeNull();
    expect(screen.getByText('1 task')).toBeInTheDocument();
  });

  it('a tap opens the quick-edit sheet, which leads on to the full drawer', () => {
    mockShowsPlanningDetail = false;
    renderSchedule({ tasks: [makeTask({ id: 'q', name: 'Wire panels', assignees: MINE })] });
    fireEvent.click(screen.getByRole('button', { name: /^Wire panels,/ }));

    expect(screen.getByRole('dialog', { name: 'Wire panels' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Task status' })).toBeInTheDocument();
    expect(useScheduleStore.getState().selectedTaskId).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Open full details' }));
    expect(screen.queryByRole('dialog', { name: 'Wire panels' })).toBeNull();
    expect(useScheduleStore.getState().selectedTaskId).toBe('q');
  });

  it.each([
    ['a row they may not edit', false, false],
    ['someone who runs the plan', true, true],
  ])('opens the drawer directly for %s', (_label, shows, canEdit) => {
    mockShowsPlanningDetail = shows;
    renderSchedule({ tasks: [makeTask({ id: 'd', name: 'Wire panels', canEdit })] });
    fireEvent.click(screen.getByRole('button', { name: /^Wire panels,/ }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(useScheduleStore.getState().selectedTaskId).toBe('d');
  });

  it('in Read mode opens the drawer, not the live quick-edit form', () => {
    mockShowsPlanningDetail = false;
    renderSchedule({
      tasks: [makeTask({ id: 'r', name: 'Wire panels', assignees: MINE })],
      readOnly: true,
      readMode: true,
    });
    fireEvent.click(screen.getByRole('button', { name: /^Wire panels,/ }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('button', { name: /Mark Wire panels complete/i })).toBeNull();
    expect(useScheduleStore.getState().selectedTaskId).toBe('r');
  });

  it('keeps both controls on an editable row for someone who cannot author the plan', () => {
    mockShowsPlanningDetail = false;
    renderSchedule({
      tasks: [makeTask({ id: 's', name: 'Wire panels', assignees: MINE })],
      readOnly: true,
    });
    expect(screen.getByRole('button', { name: /Mark Wire panels complete/i })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^Wire panels,/ }));
    expect(screen.getByRole('dialog', { name: 'Wire panels' })).toBeInTheDocument();
  });
});
