/**
 * A refused `[parent]` token (#4841): the build-mode name cell reparents through
 * `POST /projects/:id/tasks/:id/reparent/`, which answers 400 `summary_start_link` when
 * the new parent would become a summary while it drives an SS/SF link. The server's
 * sentence must reach the user; any other failure stays as it was (silent here).
 *
 * Runs the real `useReparentTask` over a real QueryClient on purpose: the edit cell
 * unmounts on commit, which drops a per-call `mutate(…, {onError})` callback before the
 * refusal lands. A hand-called `onError` could not have caught that.
 */
import { useMemo } from 'react';
import { screen, render, act, waitFor } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { describe, expect, it, beforeEach, vi } from 'vitest';
import { MemoryRouter, Routes, Route } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AxiosError } from 'axios';
import { useScheduleStore } from '@/stores/scheduleStore';
import type { ProjectResource, Task } from '@/types';
import type { ColumnWidths } from '@/hooks/useColumnWidths';

const mocks = vi.hoisted(() => ({
  post: vi.fn(),
  toastError: vi.fn(),
  toastInfo: vi.fn(),
  updateMutate: vi.fn(),
  updateMutateAsync: vi.fn(() => Promise.resolve()),
}));

// Real `useCreateDependency` over a real QueryClient: the per-call-callback bug lives in
// TanStack's observer, so a hand-called `onError` could never have caught it.
vi.mock('@/api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/client')>();
  return { ...actual, apiClient: { ...actual.apiClient, post: mocks.post } };
});

vi.mock('@/components/Toast', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/Toast')>();
  return { ...actual, toast: { ...actual.toast, error: mocks.toastError, info: mocks.toastInfo } };
});

vi.mock('@/hooks/useCurrentUserRole', () => ({
  // Member: this file commits names, owners and allocations, and since #2961
  // the row renders text rather than fields without edit rights (rule 302).
  useCurrentUserRole: () => ({ role: 100, roleLabel: null, isLoading: false }),
}));

vi.mock('@/hooks/useTaskMutations', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/useTaskMutations')>();
  return {
    ...actual,
    useUpdateTask: () =>
      ({ mutate: mocks.updateMutate, mutateAsync: mocks.updateMutateAsync }) as never,
    useReorderTasks: () => ({ mutate: vi.fn() }) as never,
    useToggleComplete: () => ({ mutate: vi.fn() }) as never,
    useDuplicateTask: () => ({ mutate: vi.fn() }) as never,
  };
});

// The Name cell opens the sprint prompt on commit; stub it so this suite does not stand
// up the real picker's fetches.
vi.mock('./buildMode', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./buildMode')>();
  return { ...actual, SprintPrompt: () => null };
});

const { TaskListRow } = await import('./TaskListRow');
const { BuildModeProvider } = await import('./buildMode/BuildModeContext');
const { useScheduleFocus } = await import('./buildMode');
type BuildModeApi = import('./buildMode').BuildModeApi;
type FocusApi = import('./buildMode').UseScheduleFocusReturn;

const widths: ColumnWidths['widths'] = {
  wbs: 48,
  task: 220,
  mode: 96,
  links: 76,
  dur: 60,
  start: 80,
  finish: 80,
  progress: 50,
  owner: 72,
  totalFloat: 64,
  freeFloat: 64,
};
const visible: ColumnWidths['visible'] = {
  wbs: true,
  task: true,
  mode: false,
  links: true,
  dur: true,
  start: true,
  finish: true,
  progress: true,
  owner: true,
  totalFloat: true,
  freeFloat: true,
};

const base: Task = {
  id: 't1',
  wbs: '1.2',
  name: 'Design Phase',
  start: '2026-10-05',
  finish: '2026-10-15',
  duration: 10,
  progress: 50,
  parentId: 't0',
  isCritical: false,
  isComplete: false,
  isSummary: false,
  isMilestone: false,
  status: 'NOT_STARTED',
  assignees: [],
  notes: '',
};

interface HarnessProps {
  task?: Task;
  resourcePool?: ProjectResource[];
  authoringCandidates?: { tasks: { id: string; name: string; wbs: string }[]; phases: never[] };
  nameSuggestions?: string[];
  focusRef: { current: FocusApi | null };
}

function Harness({
  task = base,
  resourcePool,
  nameSuggestions,
  authoringCandidates,
  focusRef,
}: HarnessProps) {
  const focus = useScheduleFocus();
  focusRef.current = focus;
  const api = useMemo<BuildModeApi>(
    () => ({
      focus,
      indent: vi.fn(),
      outdent: vi.fn(),
      insertBelow: vi.fn(),
      insertAbove: vi.fn(),
      insertChild: vi.fn(),
      mergeIntoPreviousRow: vi.fn(),
      isCaretAtEndRow: () => false,
      clearCaretAtEndRow: vi.fn(),
      convertToMilestone: vi.fn(),
      convertToTask: vi.fn(),
      duplicateSubtree: vi.fn(),
      deleteTask: vi.fn(),
      isMutationPending: () => false,
    }),
    [focus],
  );
  return (
    <BuildModeProvider api={api}>
      <TaskListRow
        task={task}
        level={2}
        widths={widths}
        visible={visible}
        resourcePool={resourcePool}
        authoringCandidates={authoringCandidates}
        nameSuggestions={nameSuggestions}
      />
    </BuildModeProvider>
  );
}

function renderBuild(props: Omit<HarnessProps, 'focusRef'> = {}) {
  const focusRef: { current: FocusApi | null } = { current: null };
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <MemoryRouter initialEntries={['/projects/p1/schedule']}>
      <QueryClientProvider client={qc}>
        <Routes>
          <Route
            path="/projects/:projectId/schedule"
            element={<Harness {...props} focusRef={focusRef} />}
          />
        </Routes>
      </QueryClientProvider>
    </MemoryRouter>,
  );
  return { focus: () => focusRef.current as FocusApi };
}

function startEditing(focus: () => FocusApi) {
  act(() => {
    focus().focusRow('t1');
    focus().enterCellEdit('t1', 'name');
  });
  return screen.getByLabelText('Rename item Design Phase');
}

beforeEach(() => {
  vi.clearAllMocks();
  useScheduleStore.setState({
    selectedTaskId: null,
    scheduleError: null,
    scheduleActionToast: null,
  });
});

const CANDIDATES = {
  tasks: [] as { id: string; name: string; wbs: string }[],
  phases: [{ id: 'p-alpha', name: 'Alpha' }] as never[],
};

function axiosRefusal(status: number, data: unknown) {
  return new AxiosError('refused', 'ERR_BAD_REQUEST', undefined, undefined, {
    status,
    data,
    statusText: '',
    headers: {},
    config: { headers: {} } as never,
  });
}

const DETAIL =
  '“Alpha” cannot become a summary task: it drives “Closeout” (SS) with a Start-to-Start link.';

describe('[parent] token — refused reparent (#4841)', () => {
  it('toasts the server sentence for a summary_start_link refusal', async () => {
    mocks.post.mockImplementation((url: string) =>
      url.endsWith('/reparent/')
        ? Promise.reject(
            axiosRefusal(400, {
              code: 'summary_start_link',
              detail: DETAIL,
              blocking_dependencies: [{ id: 'dep-1', dep_type: 'SS', successor_id: 'close' }],
            }),
          )
        : Promise.resolve({ data: {} }),
    );
    const user = userEvent.setup();
    const { focus } = renderBuild({ authoringCandidates: CANDIDATES });
    const input = startEditing(focus);
    await user.clear(input);
    // `[[` is user-event's escape for a literal `[`.
    await user.type(input, 'Review [[Alpha]{Enter}');

    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith(DETAIL, expect.any(Number)));
    expect(mocks.post).toHaveBeenCalledWith(
      '/projects/p1/tasks/t1/reparent/',
      expect.objectContaining({ new_parent_id: 'p-alpha' }),
    );
  });

  it('stays silent for a refusal with any other code', async () => {
    mocks.post.mockImplementation((url: string) =>
      url.endsWith('/reparent/')
        ? Promise.reject(axiosRefusal(400, { detail: 'Nope.' }))
        : Promise.resolve({ data: {} }),
    );
    const user = userEvent.setup();
    const { focus } = renderBuild({ authoringCandidates: CANDIDATES });
    const input = startEditing(focus);
    await user.clear(input);
    await user.type(input, 'Review [[Alpha]{Enter}');

    await waitFor(() =>
      expect(mocks.post).toHaveBeenCalledWith('/projects/p1/tasks/t1/reparent/', expect.anything()),
    );
    expect(mocks.toastError).not.toHaveBeenCalled();
  });
});

describe('#Nd token on a summary row', () => {
  it.each([true, false])(
    'drops the duration only for a summary (summary=%s)',
    async (isSummary) => {
      const user = userEvent.setup();
      const { focus } = renderBuild({ task: { ...base, isSummary } });
      const input = startEditing(focus);
      await user.clear(input);
      await user.type(input, 'Design #5d{Enter}');

      await waitFor(() => expect(mocks.updateMutate).toHaveBeenCalled());
      const payload = mocks.updateMutate.mock.calls[0][0] as { name: string; duration?: number };
      expect(payload.name).toBe('Design');
      expect(payload.duration).toBe(isSummary ? undefined : 5);
      expect(mocks.toastInfo).toHaveBeenCalledTimes(isSummary ? 1 : 0);
    },
  );
});
