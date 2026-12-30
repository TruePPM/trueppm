import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { useState } from 'react';

import type { Task } from '@/types';
import { registry, type DrawerSectionContext } from '@/lib/widget-registry';
import { useDrawerSectionStore } from '@/stores/drawerSectionStore';
import { TaskDetailDrawer, SectionList } from './TaskDetailDrawer';
import { useReportComposerDirty } from './ComposerDirtyContext';
import { NotesSection } from './sections/NotesSection';
import { useToastStore } from '@/components/Toast';
import { useFieldWriteStore } from '@/stores/fieldWriteStore';
import { useLastTaskStore } from '@/stores/lastTaskStore';
import { auditDialogsAfterEach } from '@/test/a11y';

auditDialogsAfterEach();

// `delay: null` dispatches keystrokes with no inter-event setTimeout so the
// whole `user.type()` resolves within one flush. With the default delay, the
// last keystroke's React 19 state commit can race the following synchronous
// assert/rerender on a CPU-loaded CI runner and the trailing character is
// silently dropped — the "web:test 6/6" flake (#2084). Assertions that snapshot
// the typed value additionally settle with `waitFor` before reading it.

// Capture the mutation call args so we can assert the drawer opts into ADR-0217
// field-level merge by declaring baseVersion (#2038).
type SavePayload = {
  id: string;
  projectId: string;
  baseVersion?: number;
  name?: string;
  notes?: string;
  fieldWrite?: { field: string; value: string; token?: number };
};
const mutate = vi.fn<(payload: SavePayload, opts?: { onSuccess?: () => void }) => void>();
// The view links read the project over TanStack Query; they have their own test.
vi.mock('./TaskViewLinks', () => ({ TaskViewLinks: () => null }));
vi.mock('@/hooks/useTaskMutations', () => ({ useUpdateTask: () => ({ mutate }) }));

// Spy on navigation so the Expand → full-page path is assertable while keeping
// the real MemoryRouter (imported below) for the surrounding route context.
const deleteTasks = vi.hoisted(() => vi.fn());
vi.mock('@/features/taskDelete/useTaskDelete', () => ({
  useTaskDelete: () => ({ deleteTasks }),
}));

const navigateSpy = vi.fn();
vi.mock('react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-router')>();
  return { ...actual, useNavigate: () => navigateSpy };
});

let TASKS: Partial<Task>[] | undefined = [];
// The real NotesSection (section 'test-notes') over one unflagged note.
vi.mock('@/hooks/useTaskNotes', () => {
  const idle = () => ({ mutate: vi.fn(), isPending: false, isError: false });
  const note = {
    id: 'n1',
    task: 'notestest',
    author: null,
    body: 'Use Postgres',
    pinned: false,
    decision: false,
    edited_at: null,
    created_at: '2026-05-19T00:00:00Z',
  };
  return {
    useTaskNotes: () => ({ notes: [note], isLoading: false, error: null }),
    useToggleDecision: () => ({
      mutate: (_vars: unknown, opts: { onSuccess: (n: unknown) => void }) =>
        opts.onSuccess({ ...note, decision: true }),
      isPending: false,
    }),
    usePinNote: idle,
    useDeleteNote: idle,
    useUpdateNote: idle,
    useCreateNote: idle,
  };
});
vi.mock('@/hooks/useCurrentUser', () => ({
  useCurrentUser: () => ({ user: null, isLoading: false }),
}));
vi.mock('@/hooks/useScheduleTasks', () => ({
  useScheduleTasks: () => ({ tasks: TASKS, isLoading: false }),
}));
// The drawer is a desktop non-modal inspector at `md`+ and a modal bottom sheet
// at `sm`; the breakpoint drives the focus-trap and the focus-restore ladder, so
// it is mutable per test rather than fixed at the jsdom default.
let mockBreakpoint: 'sm' | 'md' | 'lg' = 'lg';
vi.mock('@/hooks/useBreakpoint', () => ({ useBreakpoint: () => mockBreakpoint }));
vi.mock('@/hooks/useCurrentUserRole', () => ({
  // Scheduler (3) can edit — canEditTask(userRole) is true.
  useCurrentUserRole: () => ({ role: 3 }),
}));
let mockShowsPlanningDetail: boolean | undefined;
vi.mock('@/hooks/useProject', () => ({
  useProject: () => ({ data: { shows_planning_detail: mockShowsPlanningDetail } }),
}));
vi.mock('@/hooks/useIterationLabel', () => ({
  useIterationLabel: () => ({ singular: 'Sprint', plural: 'Sprints' }),
}));
// Keep the render a unit: no registered sections, stub the two heavy children.
vi.mock('./sections', () => ({ registerOssDrawerSections: () => {} }));
// The Why-critical section owns a TanStack query; this suite has no
// QueryClient, so stub it and record the props the drawer threads in (#4892).
const whyCriticalProps: Array<{ taskId: string; focusNonce: number }> = [];
vi.mock('./whyCritical/WhyCriticalSection', () => ({
  WhyCriticalSection: (props: { taskId: string; focusNonce: number }) => {
    whyCriticalProps.push(props);
    return <div data-testid="why-critical-stub">focus {props.focusNonce}</div>;
  },
}));
// The what-if section owns a query too (#3899); its behavior has its own suite.
vi.mock('./whatIf/WhatIfSection', () => ({
  WhatIfSection: ({ task }: { task: { id: string } }) => (
    <div data-testid="what-if-stub">{task.id}</div>
  ),
}));
vi.mock('./TaskScheduleStrip', () => ({ TaskScheduleStrip: () => <div /> }));
// A minimal controlled stand-in for the real field (which owns a read/edit mode
// plus scroll restoration, covered by its own suite). It keeps the ONE thing the
// drawer contract depends on — value in, change and blur out — so committing the
// description is exercisable here.
vi.mock('./TaskDescriptionField', () => ({
  TaskDescriptionField: ({
    value,
    onChange,
    onBlur,
    readOnly,
  }: {
    value: string;
    onChange: (v: string) => void;
    onBlur: () => void;
    readOnly?: boolean;
  }) => (
    <textarea
      aria-label="Description"
      value={value}
      readOnly={readOnly}
      onChange={(e) => onChange(e.target.value)}
      onBlur={onBlur}
    />
  ),
}));
// The header chip calls useProject (a real useQuery); this suite mocks data
// hooks rather than providing a QueryClient, so stub the chip like the strip.
vi.mock('./HeaderEstimateChip', () => ({ HeaderEstimateChip: () => <div /> }));
// Reads useTaskHistory (a real query); this suite mocks data hooks rather than
// providing a QueryClient, so stub it — but keep the "view all activity" handoff
// callable, since the drawer (not the digest) owns what that button does (#2448).
vi.mock('./DrawerRecentActivity', () => ({
  DrawerRecentActivity: ({ onViewActivity }: { onViewActivity: () => void }) => (
    <button type="button" onClick={onViewActivity}>
      view-all-activity
    </button>
  ),
}));

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 't1',
    name: 'Foundation',
    projectId: 'p1',
    serverVersion: 7,
    canEdit: true,
    ...overrides,
  } as Task;
}

function renderDrawer(
  task: Task,
  opts: { readOnly?: boolean; onReadOnlyRefusal?: () => void } = {},
) {
  return render(
    <MemoryRouter>
      <TaskDetailDrawer
        task={task}
        projectId="p1"
        onClose={() => {}}
        readOnly={opts.readOnly}
        onReadOnlyRefusal={opts.onReadOnlyRefusal}
      />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  // Not in afterEach: the unmount that follows it commits a field still being edited.
  mutate.mockClear();
  useFieldWriteStore.getState().reset();
});
afterEach(() => {
  TASKS = [];
  mockBreakpoint = 'lg';
  mockShowsPlanningDetail = undefined;
  // The section open/reveal store is module-global and session-scoped by design,
  // so clear it between cases or a reveal leaks into the next test.
  act(() => useDrawerSectionStore.setState({ overrides: {}, revealed: {} }));
  document.querySelectorAll('main').forEach((el) => el.remove());
  vi.clearAllMocks();
});

// Register drawer sections into the real registry singleton, gated so they only
// surface for tasks whose id is 'tabtest' — this keeps the Subtasks/Activity
// tabs (and their badges) exercisable without leaking into the other suites
// (which all use id 't1'/'t2', for which canRender returns false).
beforeAll(() => {
  const onlyTabTest = (ctx: unknown): boolean =>
    (ctx as DrawerSectionContext).task != null &&
    ((ctx as DrawerSectionContext).task as Task).id === 'tabtest';
  registry.register('task_detail.section', {
    id: 'test-subtasks',
    priority: 10,
    title: 'Subtasks',
    tab: 'subtasks',
    component: () => <div>subtasks-panel-body</div>,
    canRender: onlyTabTest,
  });
  registry.register('task_detail.section', {
    id: 'test-activity',
    priority: 20,
    title: 'Activity',
    tab: 'activity',
    component: () => <div>activity-panel-body</div>,
    canRender: onlyTabTest,
  });
  // A composer stand-in (#2153): reports unstaged text via ComposerDirtyContext,
  // exactly as CommentComposer / NotesComposer do, so the drawer's guard wiring
  // can be exercised without mounting the full composer + its hooks. Scoped to
  // task id 'composertest'.
  // Progressive-disclosure fixtures (ADR-0605), scoped to task id 'disclosure':
  // an Overview section (rendered inline, not behind an accordion), one populated
  // section, one section with no `tab` (the backward-compatible default), and two
  // EMPTY optional sections — one of which is 'sprint', whose label resolves to
  // the configured iteration label rather than its static registered title.
  const onlyDisclosure = (ctx: unknown): boolean =>
    (ctx as DrawerSectionContext).task != null &&
    ((ctx as DrawerSectionContext).task as Task).id === 'disclosure';
  registry.register('task_detail.section', {
    id: 'overview',
    priority: 100,
    title: 'Overview',
    tab: 'details',
    component: ({ canEdit }: { canEdit?: boolean }) => (
      <div>overview-body:{canEdit ? 'editable' : 'readonly'}</div>
    ),
    canRender: onlyDisclosure,
  });
  registry.register('task_detail.section', {
    id: 'dependencies',
    priority: 200,
    title: 'Dependencies',
    tab: 'details',
    planningDetail: true,
    component: () => <div>dependencies-body</div>,
    canRender: onlyDisclosure,
    isPopulated: () => true,
  });
  registry.register('task_detail.section', {
    id: 'untabbed',
    priority: 250,
    title: 'Untabbed',
    // No `tab` — must fall into `details` (the extension-point default).
    component: () => <div>untabbed-body</div>,
    canRender: onlyDisclosure,
  });
  registry.register('task_detail.section', {
    id: 'sprint',
    priority: 300,
    title: 'Static sprint title (ignored)',
    tab: 'details',
    component: () => <div>sprint-body</div>,
    canRender: onlyDisclosure,
    isPopulated: () => false,
  });
  registry.register('task_detail.section', {
    id: 'recurring',
    priority: 700,
    title: 'Recurring',
    tab: 'details',
    component: () => <div>recurring-body</div>,
    canRender: onlyDisclosure,
    isPopulated: () => false,
  });
  registry.register('task_detail.section', {
    id: 'test-notes',
    priority: 6,
    title: 'Notes',
    tab: 'details',
    component: NotesSection,
    canRender: (ctx: unknown) =>
      (ctx as DrawerSectionContext).task != null &&
      ((ctx as DrawerSectionContext).task as Task).id === 'notestest',
  });
  registry.register('task_detail.section', {
    id: 'test-composer',
    priority: 5,
    title: 'Discussion',
    tab: 'details',
    component: () => <ComposerProbe />,
    canRender: (ctx: unknown) =>
      (ctx as DrawerSectionContext).task != null &&
      ((ctx as DrawerSectionContext).task as Task).id === 'composertest',
  });
});

function ComposerProbe() {
  const [text, setText] = useState('');
  useReportComposerDirty(text.trim().length > 0);
  return (
    <button type="button" onClick={() => setText('a half-written comment')}>
      type-comment
    </button>
  );
}

/**
 * Wait out the drawer's 50ms move-to-Close before typing. jsdom applies no CSS, so
 * the hidden mobile sheet's Close takes focus and blurs a field being typed in; a
 * slow runner reaches that timer mid-word, and a blur is a save (#3261).
 */
async function openFocusSettled() {
  await waitFor(() =>
    expect(document.activeElement).toHaveAttribute('aria-label', 'Close task detail'),
  );
}

describe('TaskDetailDrawer commits each field when the user leaves it (#3261)', () => {
  const tasks = () => {
    const a = makeTask({ notes: 'Old notes' });
    const b = makeTask({ id: 't2', name: 'Framing', serverVersion: 3 });
    TASKS = [a, b];
    return { a, b };
  };

  it('renders no Save, Cancel or unsaved marker while a field is being edited', async () => {
    const user = userEvent.setup({ delay: null });
    renderDrawer(tasks().a);
    await openFocusSettled();
    await user.type(desktop().getByLabelText('Task name'), ' edit');
    expect(screen.queryByRole('button', { name: /^(Save|Cancel|Discard)/ })).toBeNull();
    expect(screen.queryByText(/unsaved/i)).toBeNull();
    expect(mutate).not.toHaveBeenCalled();
  });

  it('sends exactly one PATCH, carrying only that field and the version it was read at', async () => {
    const user = userEvent.setup({ delay: null });
    renderDrawer(tasks().a);
    await openFocusSettled();
    const name = desktop().getByLabelText('Task name');
    await user.clear(name);
    await user.type(name, 'Foundation reworked');
    await user.tab();
    expect(mutate).toHaveBeenCalledTimes(1);
    const { fieldWrite, ...payload } = mutate.mock.calls[0][0];
    expect(payload).toEqual({
      id: 't1',
      projectId: 'p1',
      baseVersion: 7,
      name: 'Foundation reworked',
    });
    expect(fieldWrite).toMatchObject({ field: 'name', value: 'Foundation reworked' });
  });

  it('sends the name and the description as two writes', async () => {
    const user = userEvent.setup({ delay: null });
    renderDrawer(tasks().a);
    await openFocusSettled();
    await user.type(desktop().getByLabelText('Task name'), '!');
    await user.type(desktop().getByLabelText('Description'), '!');
    await user.tab();
    expect(mutate.mock.calls.map(([p]) => [p.name, p.notes])).toEqual([
      ['Foundation!', undefined],
      [undefined, 'Old notes!'],
    ]);
  });

  it('writes nothing when a field is entered and left untouched, or left blank', async () => {
    const user = userEvent.setup({ delay: null });
    renderDrawer(tasks().a);
    await openFocusSettled();
    const name = desktop().getByLabelText('Task name');
    await user.click(name);
    await user.tab();
    await user.clear(name);
    await user.tab();
    expect(mutate).not.toHaveBeenCalled();
    expect(name).toHaveValue('Foundation');
  });

  it('Escape reverts the field and keeps the drawer open; the next Escape closes it', async () => {
    const user = userEvent.setup({ delay: null });
    const onClose = vi.fn();
    render(
      <MemoryRouter>
        <TaskDetailDrawer task={tasks().a} projectId="p1" onClose={onClose} />
      </MemoryRouter>,
    );
    await openFocusSettled();
    const name = desktop().getByLabelText('Task name');
    await user.type(name, ' edit');
    await user.keyboard('{Escape}');
    expect(name).toHaveValue('Foundation');
    expect(onClose).not.toHaveBeenCalled();
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(mutate).not.toHaveBeenCalled();
  });

  it('commits half-typed text to the OLD task when the host swaps tasks without a blur', async () => {
    const user = userEvent.setup({ delay: null });
    const { a, b } = tasks();
    const view = (task: Task | null) => (
      <MemoryRouter>
        <TaskDetailDrawer task={task} projectId="p1" onClose={() => {}} />
      </MemoryRouter>
    );
    const { rerender } = render(view(a));
    await openFocusSettled();
    await user.type(desktop().getByLabelText('Task name'), ' v2');
    rerender(view(b));
    expect(mutate).toHaveBeenCalledTimes(1);
    expect(mutate.mock.calls[0][0]).toMatchObject({ id: 't1', name: 'Foundation v2' });
    expect(desktop().getByLabelText('Task name')).toHaveValue('Framing');
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it("keeps a refused value under its own field, and never on another task's", async () => {
    const user = userEvent.setup({ delay: null });
    const { a, b } = tasks();
    const view = (task: Task) => (
      <MemoryRouter>
        <TaskDetailDrawer task={task} projectId="p1" onClose={() => {}} />
      </MemoryRouter>
    );
    const { rerender } = render(view(a));
    await openFocusSettled();
    await user.type(desktop().getByLabelText('Task name'), ' v2');
    await user.tab();
    const token = mutate.mock.calls[0][0].fieldWrite?.token ?? -1;
    const retry = vi.fn();
    act(() =>
      useFieldWriteStore
        .getState()
        .failed(
          't1:name',
          token,
          { message: 'Name is taken.', detail: null, retryable: false },
          retry,
        ),
    );
    expect(desktop().getByLabelText('Task name')).toHaveValue('Foundation v2');
    expect(desktop().getByText('Not saved. Name is taken.')).toBeInTheDocument();
    expect(desktop().getByTestId('task-save-readout')).toHaveTextContent('1 not saved');

    rerender(view(b));
    expect(desktop().getByLabelText('Task name')).toHaveValue('Framing');
    expect(desktop().queryByText(/Name is taken/)).toBeNull();
    expect(desktop().queryByTestId('task-save-readout')).toBeNull();

    // Reopening the first task shows the value and the reason again.
    rerender(view(a));
    // A swap restarts the move-to-Close timer. Drop focus first, so the wait below sees
    // that move and not a Close that was already focused.
    act(() => (document.activeElement as HTMLElement).blur());
    await openFocusSettled();
    await user.click(desktop().getByRole('button', { name: 'Retry Name of Foundation' }));
    expect(retry).toHaveBeenCalledTimes(1);
    await user.click(desktop().getByRole('button', { name: 'Revert Name of Foundation' }));
    expect(desktop().getByLabelText('Task name')).toHaveValue('Foundation');
    expect(desktop().getByLabelText('Task name')).toHaveFocus();
  });

  it('refuses the write in Read mode, says so, and keeps the text', async () => {
    const user = userEvent.setup({ delay: null });
    const onReadOnlyRefusal = vi.fn();
    renderDrawer(tasks().a, { readOnly: true, onReadOnlyRefusal });
    await openFocusSettled();
    await user.type(desktop().getByLabelText('Task name'), ' edit');
    await user.tab();
    expect(onReadOnlyRefusal).toHaveBeenCalledTimes(1);
    expect(mutate).not.toHaveBeenCalled();
    expect(desktop().getByLabelText('Task name')).toHaveValue('Foundation edit');
  });

  it('still asks before an unsent comment is thrown away by a swap', async () => {
    const user = userEvent.setup({ delay: null });
    const composer = makeTask({ id: 'composertest', name: 'Composer' });
    const { b } = tasks();
    TASKS = [composer, b];
    const view = (task: Task) => (
      <MemoryRouter>
        <TaskDetailDrawer task={task} projectId="p1" onClose={() => {}} />
      </MemoryRouter>
    );
    const { rerender } = render(view(composer));
    await user.click(desktop().getByText('Discussion'));
    await user.click(desktop().getByText('type-comment'));
    rerender(view(b));
    const guard = screen.getByRole('alertdialog');
    expect(within(guard).queryByRole('button', { name: /Save/ })).toBeNull();
    await user.click(within(guard).getByRole('button', { name: 'Discard & open' }));
    expect(desktop().getByLabelText('Task name')).toHaveValue('Framing');
  });
});

describe('TaskDetailDrawer changed-elsewhere signal across all staged fields (#2172)', () => {
  it('reseeds an UNTOUCHED draft when the stored value arrives after the first seed (#3382)', async () => {
    // The host should never hand the drawer a slim bootstrap row, but if a row gains
    // its `notes` after the seed and nothing was typed, the draft and its baseline
    // follow it: the old code kept '' for the session, raised a false "Description
    // changed elsewhere" once any field was dirty, and saved '' over the stored notes.
    const user = userEvent.setup({ delay: null });
    const first = makeTask({ notes: '' });
    TASKS = [first];
    const { rerender } = renderDrawer(first);
    await openFocusSettled();
    const dialog = within(screen.getAllByRole('dialog')[0]);
    expect(dialog.getByLabelText('Description')).toHaveValue('');

    const full = makeTask({ notes: 'Pour footings before the frost' });
    TASKS = [full];
    rerender(
      <MemoryRouter>
        <TaskDetailDrawer task={full} projectId="p1" onClose={() => {}} />
      </MemoryRouter>,
    );
    await waitFor(() =>
      expect(dialog.getByLabelText('Description')).toHaveValue('Pour footings before the frost'),
    );
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    // Dirty another field: the baseline moved with the reseed, so no false conflict.
    await user.type(dialog.getByLabelText('Task name'), ' reworked');
    await waitFor(() =>
      expect(dialog.getByLabelText('Task name')).toHaveValue('Foundation reworked'),
    );
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(dialog.getByLabelText('Description')).toHaveValue('Pour footings before the frost');
  });
});

describe('TaskDetailDrawer deleted-while-dirty guard (#2054)', () => {
  const bannerText = /deleted by someone else/i;

  it('keeps a dirty draft on screen with a rescue banner when the task is deleted', async () => {
    const user = userEvent.setup({ delay: null });
    const task = makeTask({ id: 't1', name: 'Foundation' });
    const sibling = makeTask({ id: 't2', name: 'Framing' });
    TASKS = [task, sibling];
    const { rerender } = renderDrawer(task);
    await openFocusSettled();

    const dialog = within(screen.getAllByRole('dialog')[0]);
    await user.type(dialog.getByLabelText('Task name'), ' reworked'); // draft is now dirty
    // Let the draft fully commit before the delete rerender snapshots it.
    await waitFor(() =>
      expect(dialog.getByLabelText('Task name')).toHaveValue('Foundation reworked'),
    );

    // Someone else deletes t1: it drops from the cache and the host prop goes null.
    TASKS = [sibling];
    rerender(
      <MemoryRouter>
        <TaskDetailDrawer task={null} projectId="p1" onClose={() => {}} />
      </MemoryRouter>,
    );

    // Two shells (desktop + mobile bottom-sheet) each render the banner.
    expect((await screen.findAllByRole('alert'))[0]).toHaveTextContent(bannerText);
    // The edited value is still on screen — nothing was discarded.
    expect(screen.getAllByLabelText('Task name')[0]).toHaveValue('Foundation reworked');
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Copy my text' })[0]).toBeInTheDocument();
  });

  it('closes silently (no banner) when a clean drawer loses its task', () => {
    const task = makeTask({ id: 't1', name: 'Foundation' });
    const sibling = makeTask({ id: 't2', name: 'Framing' });
    TASKS = [task, sibling];
    const { rerender } = renderDrawer(task);

    // No edits → not dirty. Deleting the task should just close, no rescue banner.
    TASKS = [sibling];
    rerender(
      <MemoryRouter>
        <TaskDetailDrawer task={null} projectId="p1" onClose={() => {}} />
      </MemoryRouter>,
    );

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('does not fire the banner on a deliberate deselect (task still exists)', async () => {
    const user = userEvent.setup({ delay: null });
    const task = makeTask({ id: 't1', name: 'Foundation' });
    TASKS = [task];
    const { rerender } = renderDrawer(task);
    await openFocusSettled();

    await user.type(within(screen.getAllByRole('dialog')[0]).getByLabelText('Task name'), ' x');

    // Prop goes null but the task is STILL in the cache — a deselect, not a
    // delete. (In production the unsaved-changes guard has already reset the
    // draft on this path; the cache-presence check is the belt-and-suspenders.)
    rerender(
      <MemoryRouter>
        <TaskDetailDrawer task={null} projectId="p1" onClose={() => {}} />
      </MemoryRouter>,
    );

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('copies the dirty draft to the clipboard from the banner', async () => {
    // userEvent.setup() installs a functional clipboard stub; let the component
    // write through it and assert on what landed there.
    const user = userEvent.setup({ delay: null });
    const task = makeTask({ id: 't1', name: 'Foundation' });
    const sibling = makeTask({ id: 't2', name: 'Framing' });
    TASKS = [task, sibling];
    const { rerender } = renderDrawer(task);
    await openFocusSettled();

    await user.clear(within(screen.getAllByRole('dialog')[0]).getByLabelText('Task name'));
    await user.type(
      within(screen.getAllByRole('dialog')[0]).getByLabelText('Task name'),
      'Rescue me',
    );
    // Let the draft fully commit before the delete rerender snapshots it.
    await waitFor(() =>
      expect(within(screen.getAllByRole('dialog')[0]).getByLabelText('Task name')).toHaveValue(
        'Rescue me',
      ),
    );

    TASKS = [sibling];
    rerender(
      <MemoryRouter>
        <TaskDetailDrawer task={null} projectId="p1" onClose={() => {}} />
      </MemoryRouter>,
    );

    await screen.findAllByRole('alert');
    await user.click(screen.getAllByRole('button', { name: 'Copy my text' })[0]);
    expect(await navigator.clipboard.readText()).toContain('Rescue me');
  });

  it('copies notes and estimates into the rescued text, not just the name', async () => {
    const user = userEvent.setup({ delay: null });
    const task = makeTask({
      id: 't1',
      name: 'Foundation',
      notes: 'pour the slab',
      optimisticDuration: 2,
      mostLikelyDuration: 4,
      pessimisticDuration: 6,
    } as Partial<Task>);
    const sibling = makeTask({ id: 't2', name: 'Framing' });
    TASKS = [task, sibling];
    const { rerender } = renderDrawer(task);
    await openFocusSettled();

    // Dirty the draft (name) so the delete path arms the rescue banner.
    await user.type(within(screen.getAllByRole('dialog')[0]).getByLabelText('Task name'), '!');
    await waitFor(() =>
      expect(within(screen.getAllByRole('dialog')[0]).getByLabelText('Task name')).toHaveValue(
        'Foundation!',
      ),
    );

    TASKS = [sibling];
    rerender(
      <MemoryRouter>
        <TaskDetailDrawer task={null} projectId="p1" onClose={() => {}} />
      </MemoryRouter>,
    );

    await screen.findAllByRole('alert');
    await user.click(screen.getAllByRole('button', { name: 'Copy my text' })[0]);
    const copied = await navigator.clipboard.readText();
    // The seeded notes and the full estimate triple all round-trip into the rescue text.
    expect(copied).toContain('pour the slab');
    expect(copied).toContain('Optimistic: 2');
    expect(copied).toContain('Most likely: 4');
    expect(copied).toContain('Pessimistic: 6');
    // Button flips to the "Copied" confirmation after a successful write.
    expect(screen.getAllByRole('button', { name: 'Copied' })[0]).toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// Extended coverage (#2235): chips / permission gate, save-bar branches,
// close & expand guards, swap-while-dirty verbs, tab visibility + keyboard,
// and the exported SectionList.
// ---------------------------------------------------------------------------

interface DrawerHarness {
  onClose: ReturnType<typeof vi.fn>;
  onSwapCanceled: ReturnType<typeof vi.fn>;
  rerenderTask: (t: Task | null) => void;
}

function renderDrawerHarness(task: Task | null): DrawerHarness {
  const onClose = vi.fn();
  const onSwapCanceled = vi.fn();
  const ui = (t: Task | null) => (
    <MemoryRouter>
      <TaskDetailDrawer task={t} projectId="p1" onClose={onClose} onSwapCanceled={onSwapCanceled} />
    </MemoryRouter>
  );
  const { rerender } = render(ui(task));
  return { onClose, onSwapCanceled, rerenderTask: (t) => rerender(ui(t)) };
}

function desktop() {
  return within(screen.getAllByRole('dialog')[0]);
}

describe('TaskDetailDrawer header chips and permission gate', () => {
  it('renders the WBS, critical-path chip and the WBS-prefixed dialog title', () => {
    const task = makeTask({ wbs: '1.2', isCritical: true });
    TASKS = [task];
    renderDrawer(task);

    expect(screen.getAllByRole('dialog')[0]).toHaveAttribute('aria-label', '1.2 — Foundation');
    expect(desktop().getByText('1.2')).toBeInTheDocument();
    const cpBadge = desktop().getByText('CP');
    expect(cpBadge).toBeInTheDocument();
    expect(desktop().getByRole('img', { name: 'On the critical path' })).toBe(cpBadge);
    // No "View only" chip for an editable task.
    expect(desktop().queryByText('View only')).not.toBeInTheDocument();
  });

  it('surfaces the critical-path explanation via Tooltip, not a bare title (#2454)', () => {
    const task = makeTask({ wbs: '1.2', isCritical: true });
    TASKS = [task];
    renderDrawer(task);

    const cpBadge = desktop().getByText('CP');
    expect(cpBadge).not.toHaveAttribute('title');
    fireEvent.focus(cpBadge);
    expect(screen.getByRole('tooltip')).toHaveTextContent('critical path');
  });

  it('shows the View-only chip and a read-only name for a non-editable task', () => {
    const task = makeTask({ canEdit: false, isCritical: false });
    TASKS = [task];
    renderDrawer(task);

    expect(desktop().getByText('View only')).toBeInTheDocument();
    expect(desktop().getByRole('img', { name: /view|read/i })).toHaveTextContent('View only');
    expect(desktop().getByLabelText('Task name')).toHaveAttribute('readonly');
    // Not on the critical path → no CP chip (the false branch).
    expect(desktop().queryByText('CP')).not.toBeInTheDocument();
  });

  it('shows the Esc-to-close hint and says how edits save', () => {
    const task = makeTask();
    TASKS = [task];
    renderDrawer(task);

    expect(desktop().getByText(/to close/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
  });
});

describe('TaskDetailDrawer read mode (#3812, ADR-0776 §5, web rule 302)', () => {
  it('shows a Read-mode chip distinct from the RBAC View-only chip when the reader has edit rights', () => {
    const task = makeTask({ canEdit: true });
    TASKS = [task];
    renderDrawer(task, { readOnly: true });

    const chip = desktop().getByText('View only');
    expect(chip).toBeInTheDocument();
    // Distinct copy from the RBAC reason (#3812 acceptance criteria) — names
    // Read mode and the way out, never the RBAC "ask an admin" sentence.
    expect(chip).toHaveAttribute('aria-label', expect.stringContaining('Read mode'));
    expect(chip).not.toHaveAttribute('aria-label', expect.stringContaining('admin'));
  });

  it('still shows the RBAC View-only chip and its own copy when the reader has no edit rights', () => {
    const task = makeTask({ canEdit: false });
    TASKS = [task];
    renderDrawer(task, { readOnly: false });

    const chip = desktop().getByText('View only');
    expect(chip).toHaveAttribute('aria-label', expect.stringContaining('admin'));
  });

  it('keeps the name field reachable and typeable in Read mode instead of disabling it up front', async () => {
    const user = userEvent.setup({ delay: null });
    const task = makeTask({ canEdit: true });
    TASKS = [task];
    renderDrawer(task, { readOnly: true });
    await openFocusSettled();

    const name = desktop().getByLabelText('Task name');
    expect(name).not.toHaveAttribute('readonly');
    await user.type(name, ' edited');
    await waitFor(() => expect(name).toHaveValue('Foundation edited'));
  });
});

describe('TaskDetailDrawer close guard', () => {
  it('closes immediately when clean', async () => {
    const user = userEvent.setup({ delay: null });
    const task = makeTask();
    TASKS = [task];
    const { onClose } = renderDrawerHarness(task);

    await user.click(screen.getAllByRole('button', { name: 'Close task detail' })[0]);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });

  // #2153: unstaged composer text must raise the same guard on close, without
  // masquerading as a field edit.
  it('raises the guard on close when only a composer has unstaged text', async () => {
    const user = userEvent.setup({ delay: null });
    const task = makeTask({ id: 'composertest' });
    TASKS = [task];
    const { onClose } = renderDrawerHarness(task);

    // Clean start: close is unguarded.
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();

    // Details-tab registry sections start collapsed — expand the probe's section.
    await user.click(desktop().getByRole('button', { name: /Discussion/i }));
    await user.click(desktop().getByRole('button', { name: 'type-comment' }));
    // Composer text is not a field edit, so nothing offers to save it.
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();

    // Closing now prompts the guard instead of silently destroying the text.
    await user.click(screen.getAllByRole('button', { name: 'Close task detail' })[0]);
    const guard = screen.getByRole('alertdialog');
    expect(within(guard).getByText('Discard unsaved changes?')).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();

    // Keep editing returns to the drawer with the composer intact.
    await user.click(within(guard).getByRole('button', { name: 'Keep editing' }));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('TaskDetailDrawer delete with unsent text', () => {
  it('asks before deleting, and Keep editing keeps the task', async () => {
    const user = userEvent.setup({ delay: null });
    deleteTasks.mockClear();
    const task = makeTask({ id: 'notestest', canDelete: true });
    TASKS = [task];
    const { onClose } = renderDrawerHarness(task);
    await user.click(desktop().getByRole('button', { name: /^Notes/ }));
    await user.type(desktop().getByRole('textbox', { name: /Note body/ }), 'half a note');
    const chooseDelete = async () => {
      await user.click(desktop().getByRole('button', { name: /^Actions for/ }));
      await user.click(screen.getByRole('menuitem', { name: /Delete/ }));
    };

    await chooseDelete();
    await user.click(
      within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Keep editing' }),
    );
    expect(deleteTasks).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    await chooseDelete();
    await user.click(
      within(screen.getByRole('alertdialog')).getByRole('button', { name: /Discard/ }),
    );
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(deleteTasks).toHaveBeenCalledTimes(1);
  });
});

// The board, schedule and global drawers are this one component and differ only
// in `onClose`, so the harness covers each (#1783).
describe('TaskDetailDrawer "View Decisions" leave guard', () => {
  async function flagThenView(typeDraft: boolean) {
    const user = userEvent.setup({ delay: null });
    const task = makeTask({ id: 'notestest' });
    TASKS = [task];
    useToastStore.setState({ action: null });
    const harness = renderDrawerHarness(task);
    await user.click(desktop().getByRole('button', { name: /^Notes/ }));
    if (typeDraft) {
      await user.type(desktop().getByRole('textbox', { name: /Note body/ }), 'half a note');
    }
    await user.click(desktop().getByRole('button', { name: 'Mark as decision' }));
    act(() => useToastStore.getState().action?.action?.onClick());
    return { user, ...harness };
  }

  it('holds navigation behind the discard prompt while a note is unsent', async () => {
    const { user, onClose } = await flagThenView(true);
    const guard = screen.getByRole('alertdialog');
    expect(within(guard).getByText('Discard unsaved changes?')).toBeInTheDocument();
    expect(navigateSpy).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    await user.click(within(guard).getByRole('button', { name: 'Keep editing' }));
    expect(navigateSpy).not.toHaveBeenCalled();
    expect(desktop().getByRole('textbox', { name: /Note body/ })).toHaveValue('half a note');

    act(() => useToastStore.getState().action?.action?.onClick());
    await user.click(
      within(screen.getByRole('alertdialog')).getByRole('button', { name: /Discard/ }),
    );
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(navigateSpy).toHaveBeenCalledWith('/projects/p1/reports?tab=decisions');
  });

  it('closes the drawer and navigates at once when clean', async () => {
    const { onClose } = await flagThenView(false);
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(navigateSpy).toHaveBeenCalledWith('/projects/p1/reports?tab=decisions');
  });
});

describe('TaskDetailDrawer expand', () => {
  it('surfaces its label via Tooltip, not a bare title (#2454)', () => {
    const task = makeTask({ id: 't1' });
    TASKS = [task];
    renderDrawerHarness(task);

    const expandBtn = screen.getAllByRole('button', { name: 'Expand to full page' })[0];
    expect(expandBtn).not.toHaveAttribute('title');
    fireEvent.focus(expandBtn);
    // describe={false}: the tooltip restates the aria-label, so the panel is
    // aria-hidden and must be queried directly rather than via getByRole.
    expect(document.querySelector('[role="tooltip"]')).toHaveTextContent('Expand to full page');
  });

  it('navigates to the full-page task view and closes when clean', async () => {
    const user = userEvent.setup({ delay: null });
    const task = makeTask({ id: 't1' });
    TASKS = [task];
    const { onClose } = renderDrawerHarness(task);

    await user.click(screen.getAllByRole('button', { name: 'Expand to full page' })[0]);
    expect(navigateSpy).toHaveBeenCalledWith('/projects/p1/tasks/t1');
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('TaskDetailDrawer tabs', () => {
  it('shows only the Details tab for a task with no registered sections', () => {
    const task = makeTask({ id: 't1' });
    TASKS = [task];
    renderDrawer(task);

    expect(desktop().getByRole('tab', { name: 'Details' })).toBeInTheDocument();
    expect(desktop().queryByRole('tab', { name: /Subtasks/ })).not.toBeInTheDocument();
    expect(desktop().queryByRole('tab', { name: /Activity/ })).not.toBeInTheDocument();
  });

  it('reveals the Subtasks/Activity tabs, the done/total badge, and switches panels', async () => {
    const user = userEvent.setup({ delay: null });
    const task = makeTask({ id: 'tabtest', name: 'Phase' });
    const done = makeTask({ id: 'c1', parentId: 'tabtest', isSubtask: true, status: 'COMPLETE' });
    const open = makeTask({
      id: 'c2',
      parentId: 'tabtest',
      isSubtask: true,
      status: 'IN_PROGRESS',
    } as Partial<Task>);
    TASKS = [task, done, open];
    renderDrawer(task);

    const subtasksTab = desktop().getByRole('tab', { name: /Subtasks/ });
    expect(subtasksTab).toBeInTheDocument();
    expect(desktop().getByRole('tab', { name: /Activity/ })).toBeInTheDocument();
    // 1 of the 2 subtasks is COMPLETE.
    expect(within(subtasksTab).getByText('1/2')).toBeInTheDocument();

    await user.click(subtasksTab);
    expect(desktop().getAllByText('subtasks-panel-body')[0]).toBeInTheDocument();
  });

  it('moves selection across tabs with the arrow keys (WAI-ARIA tab pattern)', async () => {
    const user = userEvent.setup({ delay: null });
    const task = makeTask({ id: 'tabtest', name: 'Phase' });
    const child = makeTask({ id: 'c1', parentId: 'tabtest', isSubtask: true, status: 'COMPLETE' });
    TASKS = [task, child];
    renderDrawer(task);

    const detailsTab = desktop().getByRole('tab', { name: 'Details' });
    detailsTab.focus();
    await user.keyboard('{ArrowRight}');

    expect(desktop().getByRole('tab', { name: /Subtasks/ })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(detailsTab).toHaveAttribute('aria-selected', 'false');
  });
});

describe('SectionList', () => {
  it('renders the empty-state copy when there are no sections', () => {
    render(<SectionList sections={[]} taskId="t1" projectId="p1" />);
    expect(screen.getByText('Nothing here yet.')).toBeInTheDocument();
  });

  it('renders a section header and, for the sprint section, the configured iteration label', () => {
    render(
      <SectionList
        sections={[
          {
            id: 'sprint',
            priority: 1,
            title: 'Static sprint title (ignored)',
            component: () => <div>sprint-section-body</div>,
          },
        ]}
        taskId="t1"
        projectId="p1"
      />,
    );
    // The static 'sprint' title is replaced by the resolved iteration label.
    expect(screen.getByRole('button', { name: /Sprint/ })).toBeInTheDocument();
    // firstOpen defaults true → the first section is expanded and its body mounts.
    expect(screen.getByText('sprint-section-body')).toBeInTheDocument();
  });

  it('uses the registered title for a non-sprint section', () => {
    render(
      <SectionList
        sections={[
          {
            id: 'dependencies',
            priority: 1,
            title: 'Dependencies',
            component: () => <div>deps-body</div>,
          },
        ]}
        taskId="t1"
        projectId="p1"
      />,
    );
    expect(screen.getByRole('button', { name: /Dependencies/ })).toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// Branch coverage (#2459): the deferred notes/estimate draft keys, the conflict
// wording, the focus-restore ladder, the mobile sheet, progressive disclosure,
// and the remaining guard early-returns.
// ---------------------------------------------------------------------------

function renderDrawerWith(
  task: Task,
  props: {
    onClose?: () => void;
    getRestoreTarget?: (taskId: string) => HTMLElement | null;
  } = {},
) {
  return render(
    <MemoryRouter>
      <TaskDetailDrawer
        task={task}
        projectId="p1"
        onClose={props.onClose ?? (() => {})}
        getRestoreTarget={props.getRestoreTarget}
      />
    </MemoryRouter>,
  );
}

/** jsdom performs no layout, so `offsetParent` is always null — the drawer's
 *  "is this node still usable as a focus target" probe needs it stubbed. */
function makeVisible(el: HTMLElement): HTMLElement {
  Object.defineProperty(el, 'offsetParent', { value: document.body, configurable: true });
  return el;
}

describe('TaskDetailDrawer description (deferred notes draft)', () => {
  it('renders the description read-only for a non-editable task', () => {
    const task = makeTask({ canEdit: false });
    TASKS = [task];
    renderDrawer(task);
    expect(desktop().getByLabelText('Description')).toHaveAttribute('readonly');
  });
});

describe('TaskDetailDrawer focus restore on close (web-rule 264d)', () => {
  it('returns focus to the element that opened the drawer', async () => {
    const user = userEvent.setup({ delay: null });
    const opener = makeVisible(document.createElement('button'));
    opener.textContent = 'opener';
    document.body.appendChild(opener);
    opener.focus();

    const task = makeTask();
    TASKS = [task];
    renderDrawerWith(task);

    await user.click(screen.getAllByRole('button', { name: 'Close task detail' })[0]);
    expect(opener).toHaveFocus();
    opener.remove();
  });

  it('falls back to the host-provided restore target when there is no usable opener', async () => {
    const user = userEvent.setup({ delay: null });
    const hostTarget = makeVisible(document.createElement('button'));
    document.body.appendChild(hostTarget);
    const getRestoreTarget = vi.fn<(taskId: string) => HTMLElement | null>(() => hostTarget);

    const task = makeTask({ id: 't1' });
    TASKS = [task];
    renderDrawerWith(task, { getRestoreTarget });

    await user.click(screen.getAllByRole('button', { name: 'Close task detail' })[0]);
    expect(getRestoreTarget).toHaveBeenCalledWith('t1');
    expect(hostTarget).toHaveFocus();
    hostTarget.remove();
  });

  it('falls back to <main> and makes it programmatically focusable', async () => {
    const user = userEvent.setup({ delay: null });
    const main = document.createElement('main');
    document.body.appendChild(main);

    const task = makeTask();
    TASKS = [task];
    renderDrawerWith(task, { getRestoreTarget: () => null });

    await user.click(screen.getAllByRole('button', { name: 'Close task detail' })[0]);
    expect(main).toHaveAttribute('tabindex', '-1');
    expect(main).toHaveFocus();
  });

  it('leaves an already-focusable <main> tabindex untouched', async () => {
    const user = userEvent.setup({ delay: null });
    const main = document.createElement('main');
    main.setAttribute('tabindex', '0');
    document.body.appendChild(main);

    const task = makeTask();
    TASKS = [task];
    renderDrawerWith(task);

    await user.click(screen.getAllByRole('button', { name: 'Close task detail' })[0]);
    expect(main).toHaveAttribute('tabindex', '0');
    expect(main).toHaveFocus();
  });

  it('does not run the desktop ladder on mobile — the sheet trap owns restore', async () => {
    mockBreakpoint = 'sm';
    const user = userEvent.setup({ delay: null });
    const main = document.createElement('main');
    document.body.appendChild(main);

    const task = makeTask();
    TASKS = [task];
    renderDrawerWith(task);

    await user.click(screen.getAllByRole('button', { name: 'Close task detail' })[0]);
    expect(main).not.toHaveAttribute('tabindex');
  });
});

describe('TaskDetailDrawer keyboard details', () => {
  it('blurs the name input on Enter instead of submitting anything', async () => {
    const user = userEvent.setup({ delay: null });
    const task = makeTask();
    TASKS = [task];
    renderDrawer(task);

    const name = desktop().getByLabelText('Task name');
    name.focus();
    await user.keyboard('{Enter}');
    expect(name).not.toHaveFocus();
    expect(mutate).not.toHaveBeenCalled();
  });

  it('ignores non-arrow keys on the tab strip', async () => {
    const user = userEvent.setup({ delay: null });
    const task = makeTask({ id: 'tabtest' });
    TASKS = [task];
    renderDrawer(task);

    const details = desktop().getByRole('tab', { name: 'Details' });
    details.focus();
    await user.keyboard('{End}');
    expect(details).toHaveAttribute('aria-selected', 'true');
  });

  it('wraps to the last tab on ArrowLeft from the first', async () => {
    const user = userEvent.setup({ delay: null });
    const task = makeTask({ id: 'tabtest' });
    TASKS = [task];
    renderDrawer(task);

    desktop().getByRole('tab', { name: 'Details' }).focus();
    await user.keyboard('{ArrowLeft}');
    expect(desktop().getByRole('tab', { name: /Activity/ })).toHaveAttribute(
      'aria-selected',
      'true',
    );
  });
});

describe('TaskDetailDrawer deleted-banner verbs (#2054)', () => {
  async function deleteUnderDirtyDraft(
    user: ReturnType<typeof userEvent.setup>,
    name = ' x',
    overrides: Partial<Task> = {},
    nameLabel = 'Task name',
  ) {
    const task = makeTask({ id: 't1', name: 'Foundation', ...overrides });
    const sibling = makeTask({ id: 't2', name: 'Framing' });
    TASKS = [task, sibling];
    const onClose = vi.fn();
    const ui = (t: Task | null) => (
      <MemoryRouter>
        <TaskDetailDrawer task={t} projectId="p1" onClose={onClose} />
      </MemoryRouter>
    );
    const { rerender } = render(ui(task));
    if (name === '') {
      await user.clear(desktop().getByLabelText(nameLabel));
      await waitFor(() => expect(desktop().getByLabelText(nameLabel)).toHaveValue(''));
    } else {
      await user.type(desktop().getByLabelText(nameLabel), name);
      await waitFor(() =>
        expect(desktop().getByLabelText(nameLabel)).toHaveValue(`Foundation${name}`),
      );
    }
    TASKS = [sibling];
    rerender(ui(null));
    await screen.findAllByRole('alert');
    return onClose;
  }

  it('tears the orphaned drawer down on Dismiss', async () => {
    const user = userEvent.setup({ delay: null });
    const onClose = await deleteUnderDirtyDraft(user);

    await user.click(screen.getAllByRole('button', { name: 'Dismiss' })[0]);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('labels an empty name draft with the NEUTRAL noun in the rescued text', async () => {
    const user = userEvent.setup({ delay: null });
    await deleteUnderDirtyDraft(user, '');

    await user.click(screen.getAllByRole('button', { name: 'Copy my text' })[0]);
    // "Untitled item", not "Untitled task" (#3031): this drawer opens for
    // whatever row was clicked and has no milestone or phase handling at all,
    // so a blank-named row must not be rescued under a type it may not hold.
    // Pinned in both directions — the retired word must be ABSENT, or the
    // assertion would still pass if the noun regressed alongside it.
    const rescued = await navigator.clipboard.readText();
    expect(rescued).toContain('Untitled item');
    expect(rescued).not.toContain('Untitled task');
  });

  it.each([
    ['milestone', { isMilestone: true }, 'Milestone'],
    ['phase', { isPhase: true, isSummary: true }, 'Phase'],
    ['task', {}, 'Task'],
  ] as const)(
    'prefixes the rescued text with the row kind: %s (#3051)',
    async (kind, overrides, label) => {
      const user = userEvent.setup({ delay: null });
      await deleteUnderDirtyDraft(user, ' x', overrides as Partial<Task>, `${label} name`);

      await user.click(screen.getAllByRole('button', { name: 'Copy my text' })[0]);
      const rescued = await navigator.clipboard.readText();
      expect(rescued).toContain(`${label}: Foundation x`);
      // Pinned both ways: the other kinds' prefixes must be absent.
      for (const other of ['Milestone', 'Phase', 'Task'].filter((n) => n !== label)) {
        expect(rescued).not.toContain(`${other}: `);
      }
      expect(desktop().getByRole('button', { name: `Close ${kind} detail` })).toBeInTheDocument();
    },
  );

  it.each([
    ['milestone', { isMilestone: true }, 'Milestone'],
    ['phase', { isPhase: true, isSummary: true }, 'Phase'],
    ['task', {}, 'Task'],
  ] as const)('names the row kind in the tablist label: %s', (_kind, overrides, label) => {
    const task = makeTask(overrides as Partial<Task>);
    TASKS = [task];
    renderDrawer(task);
    expect(
      desktop().getByRole('tablist', { name: `${label} detail sections` }),
    ).toBeInTheDocument();
  });

  it('keeps the banner usable when the clipboard write is blocked', async () => {
    const user = userEvent.setup({ delay: null });
    await deleteUnderDirtyDraft(user);
    const writeText = vi
      .spyOn(navigator.clipboard, 'writeText')
      .mockRejectedValue(new Error('blocked'));

    await user.click(screen.getAllByRole('button', { name: 'Copy my text' })[0]);
    // No crash, no false "Copied" confirmation — the text stays on screen.
    await waitFor(() => expect(writeText).toHaveBeenCalled());
    expect(screen.getAllByRole('button', { name: 'Copy my text' })[0]).toBeInTheDocument();
    writeText.mockRestore();
  });
});

describe('TaskDetailDrawer swap guard edges (#1978)', () => {
  it('reseeds without a PATCH when only composer text was dirty', async () => {
    const user = userEvent.setup({ delay: null });
    const task = makeTask({ id: 'composertest', name: 'Foundation' });
    const next = makeTask({ id: 't2', name: 'Framing' });
    TASKS = [task, next];
    const { rerenderTask } = renderDrawerHarness(task);

    await user.click(desktop().getByRole('button', { name: /Discussion/i }));
    await user.click(desktop().getByRole('button', { name: 'type-comment' }));
    rerenderTask(next);

    await user.click(
      within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Discard & open' }),
    );
    // Nothing scalar changed, so there is nothing to persist — just adopt the task.
    expect(mutate).not.toHaveBeenCalled();
    expect(screen.getAllByLabelText('Task name')[0]).toHaveValue('Framing');
  });
});

describe('TaskDetailDrawer progressive disclosure (ADR-0605)', () => {
  it('shows populated sections and folds empty ones under Add detail', () => {
    const task = makeTask({ id: 'disclosure' });
    TASKS = [task];
    renderDrawer(task);

    // Populated + always-shown (no predicate) sections keep their headers…
    expect(desktop().getByRole('button', { name: /Dependencies/ })).toBeInTheDocument();
    expect(desktop().getByRole('button', { name: /Untabbed/ })).toBeInTheDocument();
    // …the empty ones are offered under "Add detail" instead of empty headers.
    const addDetail = within(desktop().getByRole('region', { name: 'Add detail' }));
    expect(addDetail.getByRole('button', { name: 'Sprint' })).toBeInTheDocument();
    expect(addDetail.getByRole('button', { name: 'Recurring' })).toBeInTheDocument();
  });

  it('renders the Overview section inline with the effective edit verdict', () => {
    const task = makeTask({ id: 'disclosure', canEdit: true });
    TASKS = [task];
    renderDrawer(task);
    expect(desktop().getByText('overview-body:editable')).toBeInTheDocument();
  });

  it('re-adds a revealed section to the main flow and opens it', async () => {
    const user = userEvent.setup({ delay: null });
    const task = makeTask({ id: 'disclosure' });
    TASKS = [task];
    renderDrawer(task);

    await user.click(
      within(desktop().getByRole('region', { name: 'Add detail' })).getByRole('button', {
        name: 'Sprint',
      }),
    );

    // It leaves the Add-detail row and mounts expanded — no second click needed.
    expect(desktop().getByText('sprint-body')).toBeInTheDocument();
    expect(
      within(desktop().getByRole('region', { name: 'Add detail' })).queryByRole('button', {
        name: 'Sprint',
      }),
    ).not.toBeInTheDocument();
  });
});

describe('TaskDetailDrawer activity handoff (#2448)', () => {
  it('switches to the Activity tab from the recent-activity digest', async () => {
    const user = userEvent.setup({ delay: null });
    const task = makeTask({ id: 'tabtest' });
    TASKS = [task];
    renderDrawer(task);

    expect(desktop().getByRole('tab', { name: /Activity/ })).toHaveAttribute(
      'aria-selected',
      'false',
    );
    await user.click(desktop().getByRole('button', { name: 'view-all-activity' }));

    expect(desktop().getByRole('tab', { name: /Activity/ })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(desktop().getByText('activity-panel-body')).toBeInTheDocument();
  });
});

describe('TaskDetailDrawer open / cache edges', () => {
  it('seeds the draft when the drawer opens from closed', () => {
    TASKS = [];
    const { rerenderTask } = renderDrawerHarness(null);
    expect(screen.queryByLabelText('Task name')).not.toBeInTheDocument();

    const task = makeTask({ name: 'Foundation' });
    TASKS = [task];
    rerenderTask(task);
    expect(screen.getAllByLabelText('Task name')[0]).toHaveValue('Foundation');
  });

  it('renders with an unloaded task cache (no subtask badge, no crash)', () => {
    TASKS = undefined;
    const task = makeTask({ id: 'tabtest' });
    renderDrawer(task);
    // Sections still register; the derived done/total badge simply has nothing to count.
    expect(desktop().getByRole('tab', { name: 'Subtasks' })).toBeInTheDocument();
  });

  it('closes instead of raising the rescue banner when the task cache is unavailable', async () => {
    const user = userEvent.setup({ delay: null });
    const task = makeTask({ id: 't1' });
    TASKS = [task];
    const { rerender } = renderDrawer(task);
    await openFocusSettled();

    await user.type(desktop().getByLabelText('Task name'), ' x');
    await waitFor(() => expect(desktop().getByLabelText('Task name')).toHaveValue('Foundation x'));

    // Without a loaded list we cannot prove the task was deleted, so the drawer
    // must not claim it was — it takes the ordinary close path.
    TASKS = undefined;
    rerender(
      <MemoryRouter>
        <TaskDetailDrawer task={null} projectId="p1" onClose={() => {}} />
      </MemoryRouter>,
    );

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Task name')).not.toBeInTheDocument();
  });

  it('exposes no dialog role while closed, but stays mounted for the rescue latch (#3545)', () => {
    TASKS = [];
    render(
      <MemoryRouter>
        <TaskDetailDrawer task={null} projectId="p1" onClose={() => {}} />
      </MemoryRouter>,
    );

    // Both halves matter. The element must stay in the DOM — unmounting it would
    // destroy `renderedTask`, the dirty-swap rescue latch (#1978) — but it must
    // leave the accessibility tree, or ScheduleView (which mounts this on
    // `projectId` alone) puts a permanent nameless `role="dialog"` on every
    // schedule route, and any `getByRole('dialog')` absence assertion there can
    // only pass by sampling before the render.
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    const shells = document.querySelectorAll('[role="dialog"]');
    expect(shells).toHaveLength(2); // desktop + mobile, both closed
    shells.forEach((shell) => expect(shell).toHaveAttribute('aria-hidden', 'true'));
  });

  it('falls back to the client role rule when the task carries no canEdit verdict', () => {
    const task = makeTask({ canEdit: undefined });
    TASKS = [task];
    renderDrawer(task);
    // The mocked role is below MEMBER, so the client rule denies the edit.
    expect(desktop().getByText('View only')).toBeInTheDocument();
  });
});

describe('TaskDetailDrawer last-opened task hand-off (#1211)', () => {
  it('records the opened task for the ⌘K "Log time on <last task>" action', () => {
    const task = makeTask({ qualifiedId: 'PRJ-T-1' });
    TASKS = [task];
    renderDrawer(task);
    expect(useLastTaskStore.getState().opened).toEqual({
      taskId: task.id,
      projectId: 'p1',
      name: task.name,
      ref: 'PRJ-T-1',
    });
  });
});

describe('Why critical wiring (#4892)', () => {
  function renderSchedule(task: Task, url = '/schedule') {
    TASKS = [task];
    return render(
      <MemoryRouter initialEntries={[url]}>
        <TaskDetailDrawer task={task} projectId="p1" onClose={() => {}} showWhyCritical />
      </MemoryRouter>,
    );
  }

  it('replaces the CP chip with the badge button and mounts the section first in Details', () => {
    renderSchedule(makeTask({ isCritical: true, totalFloat: 0 }));
    expect(desktop().queryByText('CP')).not.toBeInTheDocument();
    const badge = desktop().getByRole('button', {
      name: "Critical, 0 working days float. Show why it's critical.",
    });
    expect(badge).toHaveTextContent('Critical · 0 wd float');
    expect(desktop().getByTestId('why-critical-stub')).toBeInTheDocument();
  });

  it('badge activation selects Details and bumps the focus request', () => {
    renderSchedule(makeTask({ isCritical: true, totalFloat: 0 }));
    fireEvent.click(desktop().getByRole('button', { name: /Show why it's critical/ }));
    expect(desktop().getByRole('tab', { name: 'Details' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(desktop().getByTestId('why-critical-stub')).toHaveTextContent('focus 1');
  });

  it('does not render the section for a non-critical task without a deep link', () => {
    renderSchedule(makeTask({ isCritical: false }));
    expect(desktop().queryByTestId('why-critical-stub')).not.toBeInTheDocument();
    expect(desktop().queryByRole('button', { name: /Show why/ })).not.toBeInTheDocument();
  });

  it('a deep link mounts the section whatever the band and requests focus', () => {
    renderSchedule(makeTask({ isCritical: false }), '/schedule?task=t1&drawerSection=why-critical');
    expect(desktop().getByTestId('why-critical-stub')).toHaveTextContent('focus 1');
  });

  it('a non-critical task within the near-critical threshold shows the section and a near-critical badge', () => {
    const task = makeTask({ isCritical: false, totalFloat: 3 });
    TASKS = [task];
    render(
      <MemoryRouter initialEntries={['/schedule']}>
        <TaskDetailDrawer
          task={task}
          projectId="p1"
          onClose={() => {}}
          showWhyCritical
          nearCriticalThresholdDays={5}
        />
      </MemoryRouter>,
    );
    expect(desktop().getByTestId('why-critical-stub')).toBeInTheDocument();
    expect(
      desktop().getByRole('button', {
        name: "Near-critical, 3 working days float. Show why it's near-critical.",
      }),
    ).toHaveTextContent('Near-critical · 3 wd float');
  });

  it('a task with float above the near-critical threshold gets neither section nor badge', () => {
    const task = makeTask({ isCritical: false, totalFloat: 6 });
    TASKS = [task];
    render(
      <MemoryRouter initialEntries={['/schedule']}>
        <TaskDetailDrawer
          task={task}
          projectId="p1"
          onClose={() => {}}
          showWhyCritical
          nearCriticalThresholdDays={5}
        />
      </MemoryRouter>,
    );
    expect(desktop().queryByTestId('why-critical-stub')).not.toBeInTheDocument();
    expect(desktop().queryByRole('button', { name: /Show why/ })).not.toBeInTheDocument();
  });

  it('a leftover deep-link param does not mount the section for a different task', () => {
    const a = makeTask({ id: 't1', isCritical: false });
    const b = makeTask({ id: 't2', isCritical: false, name: 'Other' });
    TASKS = [a, b];
    const { rerender } = render(
      <MemoryRouter initialEntries={['/schedule?task=t1&drawerSection=why-critical']}>
        <TaskDetailDrawer task={a} projectId="p1" onClose={() => {}} showWhyCritical />
      </MemoryRouter>,
    );
    expect(desktop().getByTestId('why-critical-stub')).toBeInTheDocument();
    rerender(
      <MemoryRouter initialEntries={['/schedule?task=t1&drawerSection=why-critical']}>
        <TaskDetailDrawer task={b} projectId="p1" onClose={() => {}} showWhyCritical />
      </MemoryRouter>,
    );
    expect(desktop().queryByTestId('why-critical-stub')).not.toBeInTheDocument();
  });

  it('keeps the CP chip outside the Schedule view (board, My Tasks)', () => {
    TASKS = [makeTask({ isCritical: true })];
    renderDrawer(makeTask({ isCritical: true }));
    expect(desktop().getByText('CP')).toBeInTheDocument();
    expect(desktop().queryByTestId('why-critical-stub')).not.toBeInTheDocument();
  });
});

describe('Downstream what-if wiring (#3899)', () => {
  function renderOne(task: Task, showWhyCritical = true, children: Task[] = []) {
    TASKS = [task, ...children];
    return render(
      <MemoryRouter initialEntries={['/schedule']}>
        <TaskDetailDrawer
          task={task}
          projectId="p1"
          onClose={() => {}}
          showWhyCritical={showWhyCritical}
        />
      </MemoryRouter>,
    );
  }

  it('sits directly below Why critical and mounts in one shell only', () => {
    renderOne(makeTask({ isCritical: true, totalFloat: 0 }));
    const stub = screen.getByTestId('what-if-stub');
    expect(stub.previousElementSibling).toBe(desktop().getByTestId('why-critical-stub'));
  });

  it('is offered on a task that is not critical, and in Read mode', () => {
    const task = makeTask({ isCritical: false });
    TASKS = [task];
    render(
      <MemoryRouter initialEntries={['/schedule']}>
        <TaskDetailDrawer
          task={task}
          projectId="p1"
          onClose={() => {}}
          showWhyCritical
          readOnly
          onReadOnlyRefusal={() => {}}
        />
      </MemoryRouter>,
    );
    expect(screen.getByTestId('what-if-stub')).toHaveTextContent('t1');
  });

  it('is absent on a phase with committed work below it, which the server refuses', () => {
    const kid = makeTask({ id: 'kid', parentId: 't1' });
    renderOne(makeTask({ isSummary: true }), true, [kid]);
    expect(screen.queryByTestId('what-if-stub')).not.toBeInTheDocument();
  });

  it('is offered on a parent whose only children are outside the schedule', () => {
    const kid = makeTask({ id: 'kid', parentId: 't1', status: 'BACKLOG' });
    renderOne(makeTask({ isSummary: true }), true, [kid]);
    expect(screen.getByTestId('what-if-stub')).toHaveTextContent('t1');
  });

  it.each([
    ['a milestone', { isMilestone: true }],
    ['a completed task', { isComplete: true, progress: 100 }],
    ['a backlog item', { status: 'BACKLOG' as const }],
  ])('is absent on %s, which the server refuses', (_name, extra) => {
    renderOne(makeTask(extra));
    expect(screen.queryByTestId('what-if-stub')).not.toBeInTheDocument();
  });

  it('is absent outside the Schedule view', () => {
    renderOne(makeTask({}), false);
    expect(screen.queryByTestId('what-if-stub')).not.toBeInTheDocument();
  });
});

describe('planning detail for a contributor (#2863)', () => {
  it('folds planning sections under a closed Advanced, one press away', async () => {
    mockShowsPlanningDetail = false;
    renderDrawer(makeTask({ id: 'disclosure' }));
    const drawer = desktop();
    expect(drawer.queryByRole('button', { name: 'Dependencies' })).toBeNull();
    const advanced = drawer.getByRole('button', { name: /^Advanced/ });
    expect(advanced).toHaveAttribute('aria-expanded', 'false');
    // The closed row names what it holds, so nothing folded is a secret.
    expect(advanced).toHaveTextContent('Dependencies');
    // The rest of the task is untouched.
    expect(drawer.getByText('overview-body:editable')).toBeInTheDocument();

    await userEvent.click(advanced);
    await userEvent.click(drawer.getByRole('button', { name: 'Dependencies' }));
    expect(drawer.getByText('dependencies-body')).toBeInTheDocument();
  });

  it.each([true, undefined])('leaves them in place when the server says %s', (shows) => {
    mockShowsPlanningDetail = shows;
    renderDrawer(makeTask({ id: 'disclosure' }));
    expect(desktop().getByRole('button', { name: 'Dependencies' })).toBeInTheDocument();
    expect(desktop().queryByRole('button', { name: /^Advanced/ })).toBeNull();
  });
});
