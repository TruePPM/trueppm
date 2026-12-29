import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderWithProvidersAndRouter } from '@/test/utils';
import type { Task } from '@/types';
import type { ProductBacklog } from '@/features/project/backlog/types';
import { StoryPickerModal } from './StoryPickerModal';
import { makeSprint } from './sprintTestFixtures';
import { makeMilestoneForecast, notComputedForecast } from '@/test/milestoneForecast';
import { auditDialogsAfterEach } from '@/test/a11y';

auditDialogsAfterEach();

const demoModeMock = vi.hoisted(() => ({ isDemoReadOnly: false }));
vi.mock('@/hooks/useDemoMode', () => ({
  useDemoMode: () => ({ ...demoModeMock, loginHint: null, resetSchedule: null, isLoading: false }),
}));

const mutateAsyncMock = vi.fn();
vi.mock('@/hooks/useTaskMutations', () => ({
  useBulkUpdateTasks: () => ({ mutateAsync: mutateAsyncMock }),
}));

/** A 207 body with the buckets the picker reads (`task_bulk.py::BulkOutcome`). */
function bulk207(over: {
  applied?: { index: number; id: string }[];
  rejected?: { index: number; id: string | null; code: string; message: string }[];
  skipped?: { index: number; id: string | null; code: string; message: string }[];
}) {
  return {
    applied: (over.applied ?? []).map((a) => ({ ...a, op: 'update', outcome: 'updated' })),
    rejected: over.rejected ?? [],
    skipped: over.skipped ?? [],
    operation_id: null,
  };
}

const { toastSuccessMock, toastErrorMock } = vi.hoisted(() => ({
  toastSuccessMock: vi.fn(),
  toastErrorMock: vi.fn(),
}));
vi.mock('@/components/Toast/toast', () => ({
  toast: { success: toastSuccessMock, error: toastErrorMock },
}));

const useProductBacklogMock = vi.fn();
const loadMoreMutate = vi.fn();
vi.mock('@/features/project/backlog/hooks/useProductBacklog', () => ({
  useProductBacklog: () => useProductBacklogMock() as unknown,
  useLoadMoreProductBacklog: () => ({ mutate: loadMoreMutate, isPending: false }),
}));

function story(overrides: Partial<Task>): Task {
  return {
    id: overrides.id ?? 'story-1',
    name: overrides.name ?? 'Pay with card',
    dor: overrides.dor ?? 'ready',
    dorBlockers: overrides.dorBlockers,
    storyPoints: overrides.storyPoints ?? 3,
    sprintId: null,
    sprintPending: false,
    assignees: [],
    ...overrides,
  } as unknown as Task;
}

function backlog(overrides: Partial<ProductBacklog> = {}): ProductBacklog {
  return {
    epics: [],
    ungrouped: [
      story({ id: 's1', name: 'Ready story A', dor: 'ready', storyPoints: 3 }),
      story({ id: 's2', name: 'Ready story B', dor: 'ready', storyPoints: 5 }),
      story({
        id: 's3',
        name: 'Unrefined story C',
        dor: 'refine',
        storyPoints: null,
        dorBlockers: ['unestimated', 'no_acceptance_criteria'],
      }),
    ],
    health: {
      dorPct: 67,
      readyCount: 2,
      readyPoints: 8,
      capacityPoints: 20,
      unestimated: 1,
      acMet: 0,
      acTotal: 0,
      storyCount: 3,
    },
    scoring: { model: 'none' },
    truncated: false,
    limit: 500,
    offset: 0,
    ...overrides,
  };
}

const SPRINT = makeSprint({
  id: 'sp-1',
  short_id_display: 'SP-A1',
  qualified_id: 'PLAT-SP-A1',
  capacity_points: 20,
});

beforeEach(() => {
  demoModeMock.isDemoReadOnly = false;
  mutateAsyncMock.mockReset();
  mutateAsyncMock.mockResolvedValue(
    bulk207({
      applied: [
        { index: 0, id: 's1' },
        { index: 1, id: 's2' },
      ],
    }),
  );
  toastSuccessMock.mockReset();
  toastErrorMock.mockReset();
  useProductBacklogMock.mockReset();
  useProductBacklogMock.mockReturnValue({ data: backlog(), isLoading: false, isError: false });
});

function renderModal(props: Partial<Parameters<typeof StoryPickerModal>[0]> = {}) {
  return renderWithProvidersAndRouter(
    <StoryPickerModal
      projectId="proj-1"
      sprint={SPRINT}
      committedPoints={0}
      readyOnlyDefault={true}
      onClose={vi.fn()}
      {...props}
    />,
  );
}

describe('StoryPickerModal — read-only demo (#4115)', () => {
  it('says up front that committing is unavailable and disables the commit control', async () => {
    demoModeMock.isDemoReadOnly = true;
    const user = userEvent.setup();
    renderModal();
    const note = screen.getByTestId('story-picker-demo-note');
    expect(note).toHaveTextContent('Not available in the read-only demo.');
    await user.click(screen.getByRole('button', { name: 'Ready story A' }));
    const commit = screen.getByRole('button', { name: /Commit 1 story/i });
    expect(commit).toBeDisabled();
    expect(commit.getAttribute('aria-describedby')).toBe(note.id);
    await user.click(commit);
    expect(mutateAsyncMock).not.toHaveBeenCalled();
  });

  it('shows no demo note on a normal install', () => {
    renderModal();
    expect(screen.queryByTestId('story-picker-demo-note')).toBeNull();
  });
});

describe('StoryPickerModal', () => {
  it('shows the truncation notice with load-more so stories past the cap can be picked (#2344)', async () => {
    const b = backlog();
    useProductBacklogMock.mockReturnValue({
      data: { ...b, truncated: true, limit: 2, health: { ...b.health, storyCount: 40 } },
      isLoading: false,
      isError: false,
    });
    const user = userEvent.setup();
    renderModal();
    const notice = screen.getByRole('complementary', { name: 'Backlog truncated' });
    expect(notice).toHaveTextContent(/of 40 stories by rank/);
    await user.click(within(notice).getByRole('button', { name: 'Load next 2' }));
    expect(loadMoreMutate).toHaveBeenCalledTimes(1);
  });

  it('qualifies the empty-search copy as loaded-only on a truncated backlog (#2344)', async () => {
    const b = backlog();
    useProductBacklogMock.mockReturnValue({
      data: { ...b, truncated: true, limit: 3, health: { ...b.health, storyCount: 40 } },
      isLoading: false,
      isError: false,
    });
    const user = userEvent.setup();
    renderModal({ readyOnlyDefault: false });
    await user.type(screen.getByRole('textbox', { name: /search backlog stories/i }), 'zzzz');
    expect(
      screen.getByText('No backlog stories match your search among the 3 loaded stories.'),
    ).toBeInTheDocument();
  });

  it('qualifies the Ready-only empty state as loaded-only on a truncated backlog (#2344)', () => {
    const b = backlog();
    useProductBacklogMock.mockReturnValue({
      data: {
        ...b,
        ungrouped: b.ungrouped.filter((s) => s.dor !== 'ready'),
        truncated: true,
        limit: 1,
        health: { ...b.health, storyCount: 40 },
      },
      isLoading: false,
      isError: false,
    });
    renderModal({ readyOnlyDefault: true });
    expect(screen.getByText('No Ready stories among the 1 loaded stories.')).toBeInTheDocument();
    expect(screen.queryByText('No Ready stories to pull.')).not.toBeInTheDocument();
  });

  it('renders as a dialog naming the target sprint', () => {
    renderModal();
    expect(
      screen.getByRole('dialog', { name: /Pull stories into PLAT-SP-A1/i }),
    ).toBeInTheDocument();
  });

  it('defaults to Ready only, hiding the not-ready story with a "Show all" escape hatch', () => {
    renderModal({ readyOnlyDefault: true });
    expect(screen.getByText('Ready story A')).toBeInTheDocument();
    expect(screen.getByText('Ready story B')).toBeInTheDocument();
    expect(screen.queryByText('Unrefined story C')).not.toBeInTheDocument();
    expect(screen.getByText(/1 not-ready story is hidden/i)).toBeInTheDocument();
  });

  it('"Show all" reveals the not-ready story dimmed, with its blocker reasons', async () => {
    const user = userEvent.setup();
    renderModal({ readyOnlyDefault: true });
    await user.click(screen.getByRole('button', { name: 'Show all' }));
    expect(screen.getByText('Unrefined story C')).toBeInTheDocument();
    expect(screen.getByText(/needs an estimate/i)).toBeInTheDocument();
    expect(screen.getByText(/add at least one acceptance criterion/i)).toBeInTheDocument();
  });

  it('respects readyOnlyDefault=false, showing everything ready-first by default', () => {
    renderModal({ readyOnlyDefault: false });
    expect(screen.getByText('Ready story A')).toBeInTheDocument();
    expect(screen.getByText('Unrefined story C')).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Show all' })).toBeChecked();
  });

  it('updates the selection count, points, and live capacity chip as stories are picked', async () => {
    const user = userEvent.setup();
    renderModal({ committedPoints: 2 });
    await user.click(screen.getByRole('button', { name: 'Ready story A' }));
    expect(screen.getByText(/1 selected/i)).toBeInTheDocument();
    expect(screen.getByText(/3 pts/i)).toBeInTheDocument();
    // committedPoints (2) + selected (3) = 5 of 20 capacity.
    expect(screen.getByText(/If committed: 5\/20 pts/i)).toBeInTheDocument();
  });

  it('warns advisory-only when a not-ready story is selected — commit stays enabled (OSS never hard-blocks)', async () => {
    const user = userEvent.setup();
    renderModal({ readyOnlyDefault: false });
    await user.click(screen.getByRole('button', { name: /Unrefined story C/i }));
    expect(
      screen.getByText(/1 selected story is not marked Ready — you can still pull it/i),
    ).toBeInTheDocument();
    const commitButton = screen.getByRole('button', { name: /Commit 1 story/i });
    expect(commitButton).toBeEnabled();
  });

  it('commits the selection as ONE tasks/bulk batch and closes on a fully-applied 207 (golden path)', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    renderModal({ onClose });
    await user.click(screen.getByRole('button', { name: 'Ready story A' }));
    await user.click(screen.getByRole('button', { name: 'Ready story B' }));
    await user.click(screen.getByRole('button', { name: /Commit 2 stories/i }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    // One request, not N: this is the whole point of #2914.
    expect(mutateAsyncMock).toHaveBeenCalledTimes(1);
    expect(mutateAsyncMock).toHaveBeenCalledWith([
      { op: 'update', id: 's1', data: { sprint: 'sp-1' } },
      { op: 'update', id: 's2', data: { sprint: 'sp-1' } },
    ]);
    expect(toastSuccessMock).toHaveBeenCalledWith(expect.stringContaining('2 stories'));
  });

  it('renders the 207 buckets per row on a partial commit — committed count, rejected row, reason', async () => {
    const user = userEvent.setup();
    mutateAsyncMock.mockResolvedValue(
      bulk207({
        applied: [{ index: 0, id: 's1' }],
        rejected: [
          { index: 1, id: 's2', code: 'forbidden', message: 'You may not edit this task.' },
        ],
      }),
    );
    const onClose = vi.fn();
    renderModal({ onClose });
    await user.click(screen.getByRole('button', { name: 'Ready story A' }));
    await user.click(screen.getByRole('button', { name: 'Ready story B' }));
    await user.click(screen.getByRole('button', { name: /Commit 2 stories/i }));

    const result = await screen.findByTestId('story-picker-result');
    expect(result).toHaveTextContent(/Committed 1 of 2 stories to PLAT-SP-A1/i);
    expect(result).toHaveTextContent('Ready story B');
    expect(result).toHaveTextContent('You may not edit this task.');
    expect(onClose).not.toHaveBeenCalled();
    // The picker table is gone — the dialog is reconciling, not still picking.
    expect(screen.queryByRole('button', { name: /Commit 2 stories/i })).not.toBeInTheDocument();
  });

  it('retries only the rejected rows, never the ones that already landed', async () => {
    const user = userEvent.setup();
    mutateAsyncMock.mockResolvedValueOnce(
      bulk207({
        applied: [{ index: 0, id: 's1' }],
        rejected: [{ index: 1, id: 's2', code: 'conflict', message: 'Try again.' }],
      }),
    );
    const onClose = vi.fn();
    renderModal({ onClose });
    await user.click(screen.getByRole('button', { name: 'Ready story A' }));
    await user.click(screen.getByRole('button', { name: 'Ready story B' }));
    await user.click(screen.getByRole('button', { name: /Commit 2 stories/i }));

    mutateAsyncMock.mockResolvedValueOnce(bulk207({ applied: [{ index: 0, id: 's2' }] }));
    await user.click(await screen.findByRole('button', { name: /Retry 1 story/i }));

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(mutateAsyncMock).toHaveBeenLastCalledWith([
      { op: 'update', id: 's2', data: { sprint: 'sp-1' } },
    ]);
  });

  it('lists a skipped row as left-unchanged and offers no retry for it', async () => {
    const user = userEvent.setup();
    mutateAsyncMock.mockResolvedValue(
      bulk207({
        applied: [{ index: 0, id: 's1' }],
        skipped: [
          {
            index: 1,
            id: 's2',
            code: 'tombstoned',
            message: 'That id belongs to a deleted row; not re-created.',
          },
        ],
      }),
    );
    renderModal();
    await user.click(screen.getByRole('button', { name: 'Ready story A' }));
    await user.click(screen.getByRole('button', { name: 'Ready story B' }));
    await user.click(screen.getByRole('button', { name: /Commit 2 stories/i }));

    const result = await screen.findByTestId('story-picker-result');
    expect(result).toHaveTextContent(/1 left unchanged/i);
    expect(result).toHaveTextContent('That id belongs to a deleted row');
    expect(screen.queryByRole('button', { name: /Retry/i })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Done' })).toBeInTheDocument();
  });

  it('states that NOTHING was committed when the request itself fails, keeping the selection', async () => {
    const user = userEvent.setup();
    mutateAsyncMock.mockRejectedValue(new Error('network error'));
    const onClose = vi.fn();
    renderModal({ onClose });
    await user.click(screen.getByRole('button', { name: 'Ready story A' }));
    await user.click(screen.getByRole('button', { name: 'Ready story B' }));
    await user.click(screen.getByRole('button', { name: /Commit 2 stories/i }));

    // The batch is one transaction, so a failed request wrote nothing — say so
    // rather than leaving the user to guess which half landed.
    expect(await screen.findByRole('alert')).toHaveTextContent(
      /no stories were pulled into PLAT-SP-A1/i,
    );
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByText(/2 selected/i)).toBeInTheDocument();
    expect(screen.queryByTestId('story-picker-result')).not.toBeInTheDocument();
  });

  it('shows an empty state with a link to the full backlog when there is nothing to pull', () => {
    useProductBacklogMock.mockReturnValue({
      data: backlog({ ungrouped: [] }),
      isLoading: false,
      isError: false,
    });
    renderModal();
    expect(screen.getByText(/The backlog is empty/i)).toBeInTheDocument();
    const link = screen.getByRole('link', { name: /Manage full backlog/i });
    expect(link).toHaveAttribute('href', '/projects/proj-1/product-backlog');
  });

  it('filters visible stories by search query', async () => {
    const user = userEvent.setup();
    renderModal({ readyOnlyDefault: false });
    await user.type(screen.getByRole('textbox', { name: /search backlog stories/i }), 'Story A');
    expect(screen.getByText('Ready story A')).toBeInTheDocument();
    expect(screen.queryByText('Ready story B')).not.toBeInTheDocument();
    expect(screen.queryByText('Unrefined story C')).not.toBeInTheDocument();
  });

  it('closes on Escape', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    renderModal({ onClose });
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('StoryPickerModal — list states and selection (#3106 characterization)', () => {
  it('shows a named loading skeleton and no list while the backlog is loading', () => {
    useProductBacklogMock.mockReturnValue({ data: undefined, isLoading: true, isError: false });
    renderModal();
    expect(screen.getByRole('status', { name: 'Loading backlog stories…' })).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(screen.queryByText('The backlog is empty.')).not.toBeInTheDocument();
  });

  it('shows an alert when the backlog fails to load, not an empty state', () => {
    useProductBacklogMock.mockReturnValue({ data: undefined, isLoading: false, isError: true });
    renderModal();
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load the backlog");
    expect(screen.queryByText('The backlog is empty.')).not.toBeInTheDocument();
  });

  it('words the three untruncated empty states apart', async () => {
    const user = userEvent.setup();
    useProductBacklogMock.mockReturnValue({
      data: backlog({ ungrouped: [story({ id: 's3', name: 'Unrefined story C', dor: 'refine' })] }),
      isLoading: false,
      isError: false,
    });
    renderModal({ readyOnlyDefault: true });
    expect(screen.getByText('No Ready stories to pull.')).toBeInTheDocument();
    expect(
      screen.getByText('Refine a story to Ready, or switch to "Show all" to pull one anyway.'),
    ).toBeInTheDocument();
    await user.click(screen.getByRole('radio', { name: 'Show all' }));
    await user.type(screen.getByRole('textbox', { name: /search backlog stories/i }), 'zzzz');
    expect(screen.getByText('No backlog stories match your search.')).toBeInTheDocument();
    expect(screen.getByText('Try a different search term, or clear it.')).toBeInTheDocument();
  });

  it('explains how to add stories when the backlog is empty', () => {
    useProductBacklogMock.mockReturnValue({
      data: backlog({ ungrouped: [] }),
      isLoading: false,
      isError: false,
    });
    renderModal();
    expect(
      screen.getByText(
        'Add stories from the Product Backlog, or create a new task from this sprint.',
      ),
    ).toBeInTheDocument();
  });

  it('seats focus on the search box and matches a story by its epic name', async () => {
    const user = userEvent.setup();
    useProductBacklogMock.mockReturnValue({
      data: backlog({
        epics: [
          {
            epic: { id: 'e1', name: 'Checkout epic' },
            stories: [story({ id: 'e1s', name: 'Card form' })],
          },
        ] as unknown as ProductBacklog['epics'],
      }),
      isLoading: false,
      isError: false,
    });
    renderModal();
    const search = screen.getByRole('textbox', { name: /search backlog stories/i });
    expect(search).toHaveFocus();
    await user.type(search, 'checkout');
    expect(screen.getByText('Card form')).toBeInTheDocument();
    expect(screen.getByText('Checkout epic')).toBeInTheDocument();
    expect(screen.queryByText('Ready story A')).not.toBeInTheDocument();
  });

  it('selects and deselects every visible story from the header checkbox', async () => {
    const user = userEvent.setup();
    renderModal();
    await user.click(screen.getByRole('checkbox', { name: 'Select all visible stories' }));
    expect(screen.getByText(/2 selected/)).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Select Ready story A' })).toBeChecked();
    await user.click(screen.getByRole('checkbox', { name: 'Deselect all visible stories' }));
    expect(screen.getByText(/0 selected/)).toBeInTheDocument();
  });

  it('renders each row readiness, points and fallback blocker copy', () => {
    useProductBacklogMock.mockReturnValue({
      data: backlog({
        ungrouped: [
          story({ id: 'r', name: 'Refined', dor: 'ready', storyPoints: 8 }),
          {
            ...story({ id: 'i', name: 'Raw idea' }),
            dor: undefined,
            storyPoints: null,
          } as Task,
        ],
      }),
      isLoading: false,
      isError: false,
    });
    renderModal({ readyOnlyDefault: false });
    const [, readyRow, ideaRow] = screen.getAllByRole('row');
    expect(readyRow).toHaveTextContent(/Refined.*8.*Ready/);
    expect(readyRow.className).not.toContain('opacity-70');
    expect(ideaRow).toHaveTextContent('Not ready — needs refinement');
    expect(ideaRow).toHaveTextContent('—idea');
    expect(ideaRow.className).toContain('opacity-70');
  });

  it('counts hidden and selected not-ready stories in the plural', async () => {
    useProductBacklogMock.mockReturnValue({
      data: backlog({
        ungrouped: [
          story({ id: 'a', name: 'Idea one', dor: 'idea' }),
          story({ id: 'b', name: 'Idea two', dor: 'idea' }),
        ],
      }),
      isLoading: false,
      isError: false,
    });
    const user = userEvent.setup();
    renderModal();
    expect(screen.getByText(/2 not-ready stories are hidden/)).toBeInTheDocument();
    await user.click(screen.getByRole('radio', { name: 'Show all' }));
    await user.click(screen.getByRole('checkbox', { name: 'Select all visible stories' }));
    expect(
      screen.getByText(/2 selected stories are not marked Ready — you can still pull them into/),
    ).toBeInTheDocument();
  });

  it.each(['Close', 'Cancel', 'Close dialog'])('closes from the "%s" control', async (name) => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    renderModal({ onClose });
    await user.click(screen.getByRole('button', { name }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('target milestone (#3606)', () => {
  const MILESTONE = {
    id: 'm1',
    name: 'Beta launch',
    predecessor_ids: ['s1', 's3', 'elsewhere'],
    forecast: makeMilestoneForecast(),
  };

  function renderFor(target_milestone_detail: typeof MILESTONE | null) {
    useProductBacklogMock.mockReturnValue({ data: backlog(), isLoading: false, isError: false });
    renderWithProvidersAndRouter(
      <StoryPickerModal
        projectId="p1"
        sprint={{ ...SPRINT, target_milestone_detail }}
        committedPoints={0}
        readyOnlyDefault
        onClose={vi.fn()}
      />,
    );
    return screen.getByTestId('story-picker-milestone');
  }

  it('names the milestone and its last forecast, labeled as not live', () => {
    const panel = renderFor(MILESTONE);
    expect(panel).toHaveTextContent('Target milestone: Beta launch');
    expect(panel).toHaveTextContent(
      'Last forecast: Medium confidence, est. Jul 1 – Jul 8 (velocity estimate) · as of Sprint 13, 3 days ago. It does not change as you pick.',
    );
  });

  it('counts the selected stories that lead to the milestone, live', async () => {
    const user = userEvent.setup();
    const panel = renderFor(MILESTONE);
    expect(panel).toHaveTextContent('Your selection has 0 of the 3 tasks');
    await user.click(screen.getByRole('checkbox', { name: 'Select Ready story A' }));
    expect(panel).toHaveTextContent('Your selection has 1 of the 3 tasks');
    // Not a predecessor: the count must not move for it.
    await user.click(screen.getByRole('checkbox', { name: 'Select Ready story B' }));
    expect(panel).toHaveTextContent('Your selection has 1 of the 3 tasks');
    await user.click(screen.getByRole('checkbox', { name: 'Select Ready story A' }));
    expect(panel).toHaveTextContent('Your selection has 0 of the 3 tasks');
  });

  it('says when the forecast is out of date', () => {
    const forecast = makeMilestoneForecast({ is_stale: true, stale_reason: 'aged' });
    expect(renderFor({ ...MILESTONE, forecast })).toHaveTextContent(
      'Out of date: more than one sprint old',
    );
  });

  it('gives the reason when there is no forecast', () => {
    const forecast = notComputedForecast('no_forecast_yet');
    const panel = renderFor({ ...MILESTONE, forecast });
    expect(panel).toHaveTextContent(
      'No forecast: no forecast has been made since its sprint was bound.',
    );
    expect(panel).not.toHaveTextContent('Last forecast');
  });

  it('says so when no task leads to the milestone', () => {
    expect(renderFor({ ...MILESTONE, predecessor_ids: [] })).toHaveTextContent(
      'No task leads directly to this milestone yet.',
    );
  });

  it('has a defined state for a sprint with no milestone', () => {
    const panel = renderFor(null);
    expect(panel).toHaveTextContent('No target milestone. This sprint is not bound to one');
    expect(panel).not.toHaveTextContent('Last forecast');
  });
});
