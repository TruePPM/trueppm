import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, screen, waitFor, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/utils';
import { useFieldWriteStore } from '@/stores/fieldWriteStore';
import type { Task } from '@/types';
import { StoryDetailDrawer } from './StoryDetailDrawer';
import type { ProductBacklog } from '../types';
import { axiosRefusal } from '@/test/axiosError';
import { auditDialogsAfterEach } from '@/test/a11y';

auditDialogsAfterEach();

// The write goes through the real `useUpdateTask`, so what is asserted is the request.
const api = vi.hoisted(() => ({ patch: vi.fn(), get: vi.fn(), delete: vi.fn(), post: vi.fn() }));
vi.mock('@/api/client', () => ({ apiClient: api }));
const dorMutate = vi.fn();
const updateCriterionMutate = vi.fn();

vi.mock('../hooks/useProductBacklog', async (original) => ({
  ...(await original<typeof import('../hooks/useProductBacklog')>()),
  useSetDor: () => ({ mutate: dorMutate, isPending: false }),
}));

vi.mock('../hooks/useStoryDetail', () => ({
  useCreateCriterion: () => ({ mutate: vi.fn() }),
  useUpdateCriterion: () => ({ mutate: updateCriterionMutate }),
  useDeleteCriterion: () => ({ mutate: vi.fn() }),
}));

/** The body of the one PATCH sent. */
const patched = () => api.patch.mock.calls.map((c) => (c as unknown[])[1]);

function makeStory(overrides: Partial<Task> = {}): Task {
  return {
    id: 'task-1',
    name: 'Add SSO login',
    notes: 'desc',
    // A real 8-hex-digit value, never a pretty fake like 'PROJ-1A2B' — that
    // shape is exactly what hid the #2671 raw-hex leak (it already looks like
    // a nice identifier, so a render bug dumping the raw field passed silently).
    shortId: '0000002A',
    shortIdDisplay: 'T-42',
    qualifiedId: 'PROJ-T-42',
    taskType: 'story',
    parentEpic: null,
    dor: 'idea',
    storyPoints: 5,
    businessValue: 8,
    timeCriticality: 5,
    riskReduction: 5,
    jobSize: 4,
    acMet: 2,
    acTotal: 2,
    acceptanceCriteria: [
      { id: 'ac-1', text: 'Signs in with Google', met: true, position: 0 },
      { id: 'ac-2', text: 'Session persists', met: true, position: 1 },
    ],
    ...overrides,
    // Minimal canonical Task surface for fields the drawer never reads.
  } as unknown as Task;
}

const backlog: ProductBacklog = {
  epics: [],
  ungrouped: [],
  health: {
    dorPct: 0,
    readyCount: 0,
    readyPoints: 0,
    capacityPoints: null,
    unestimated: 0,
    acMet: 0,
    acTotal: 0,
    storyCount: 0,
  },
  scoring: { model: 'wsjf' },
  truncated: false,
  limit: 500,
  offset: 0,
};

function renderDrawer(story: Task, canManageBacklog = true, onClose = vi.fn()) {
  return renderWithProviders(
    <StoryDetailDrawer
      projectId="p1"
      story={story}
      backlog={backlog}
      canManageBacklog={canManageBacklog}
      onClose={onClose}
    />,
  );
}

beforeEach(() => {
  useFieldWriteStore.setState({ writes: {} });
  api.patch.mockReset().mockResolvedValue({ data: { server_version: 2 } });
  // The project read never settles, so nothing re-renders behind a synchronous assert.
  api.get.mockReset().mockReturnValue(new Promise(() => {}));
  dorMutate.mockReset();
  updateCriterionMutate.mockReset();
});

describe('StoryDetailDrawer (#1043)', () => {
  it('renders the story fields and never a Save button', () => {
    renderDrawer(makeStory());
    expect(screen.getByLabelText('Story title')).toHaveValue('Add SSO login');
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
  });

  it('renders the server-decoded reference in the header, never the raw hex short_id (#2671)', () => {
    renderDrawer(makeStory());
    expect(screen.getByText('PROJ-T-42')).toBeInTheDocument();
    expect(screen.queryByText('0000002A')).not.toBeInTheDocument();
  });

  it('recalculates the WSJF score preview live as an input changes', async () => {
    const user = userEvent.setup();
    renderDrawer(makeStory());
    // The drawer's mount effect focuses the Close button ~50ms after render
    // (StoryDetailDrawer.tsx). On a loaded CI shard userEvent's inter-event
    // scheduling can stretch past that, so the timer fires mid-type and steals
    // focus before a keystroke lands in "Job size" — the same #1751 mount-focus
    // race, manifesting as a wrong score. Wait for that focus to settle first.
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Close story detail' })).toHaveFocus(),
    );
    // (8 + 5 + 5) / 4 = 4.5
    expect(screen.getByText('4.5')).toBeInTheDocument();
    const jobSize = screen.getByLabelText('Job size');
    await user.clear(jobSize);
    await user.type(jobSize, '2');
    // (8 + 5 + 5) / 2 = 9.0
    expect(await screen.findByText('9.0')).toBeInTheDocument();
    // The preview moved before anything was sent; leaving the field sends it once.
    expect(api.patch).not.toHaveBeenCalled();
    await user.tab();
    await waitFor(() => expect(patched()).toEqual([{ job_size: 2 }]));
  });

  it('saves the title when the user leaves it, and only the title', async () => {
    renderDrawer(makeStory());
    const title = screen.getByLabelText('Story title');
    fireEvent.change(title, { target: { value: 'Add SSO' } });
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
    fireEvent.blur(title);
    await waitFor(() => expect(patched()).toEqual([{ name: 'Add SSO' }]));
  });

  it('saves points and epic on the choice itself', async () => {
    renderDrawer(makeStory());
    fireEvent.change(screen.getByRole('combobox', { name: 'Story points' }), {
      target: { value: '8' },
    });
    await waitFor(() => expect(patched()).toEqual([{ story_points: 8 }]));
    expect(screen.getByRole('combobox', { name: 'Story points' })).toHaveValue('8');
  });

  it('closing with typed text asks nothing and still saves it', async () => {
    const onClose = vi.fn();
    const { unmount } = renderDrawer(makeStory(), true, onClose);
    fireEvent.change(screen.getByLabelText('Story description'), { target: { value: 'New' } });
    fireEvent.click(screen.getByRole('button', { name: 'Close story detail' }));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(onClose).toHaveBeenCalledTimes(1);
    unmount();
    await waitFor(() => expect(patched()).toEqual([{ notes: 'New' }]));
  });

  it('Escape reverts the field first, and closes on the next press', () => {
    const onClose = vi.fn();
    renderDrawer(makeStory(), true, onClose);
    const title = screen.getByLabelText('Story title');
    fireEvent.change(title, { target: { value: 'Oops' } });
    fireEvent.keyDown(title, { key: 'Escape' });
    expect(title).toHaveValue('Add SSO login');
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(title, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(api.patch).not.toHaveBeenCalled();
  });

  it('keeps a refused value in its field with the server’s reason', async () => {
    api.patch.mockRejectedValue(
      axiosRefusal(403, { detail: 'Only the Product Owner can rescore a story.' }),
    );
    renderDrawer(makeStory());
    const size = screen.getByLabelText('Job size');
    fireEvent.change(size, { target: { value: '2' } });
    fireEvent.blur(size);
    expect(
      await screen.findByText(/Only the Product Owner can rescore a story\./),
    ).toBeInTheDocument();
    expect(size).toHaveValue(2);
  });

  it('offers Delete only when the server allows it', () => {
    renderDrawer(makeStory({ canDelete: true }));
    expect(screen.getByRole('button', { name: 'Actions for Add SSO login' })).toBeInTheDocument();
    cleanup();
    renderDrawer(makeStory({ canDelete: false }));
    expect(screen.queryByRole('button', { name: /^Actions for/ })).not.toBeInTheDocument();
  });

  it('disables Ready with a plain-English reason when an estimate is missing', () => {
    renderDrawer(makeStory({ storyPoints: null }));
    const ready = screen.getByRole('radio', { name: 'Ready' });
    expect(ready).toBeDisabled();
    expect(screen.getByText(/needs an estimate/i)).toBeInTheDocument();
  });

  it('enables Ready when estimated and all criteria are met', () => {
    renderDrawer(makeStory());
    expect(screen.getByRole('radio', { name: 'Ready' })).toBeEnabled();
  });

  it('renders scoring read-only (no inputs) for a caller without backlog-manage rights', () => {
    renderDrawer(makeStory(), false);
    expect(screen.queryByLabelText('Job size')).not.toBeInTheDocument();
    expect(screen.getByText(/managed by the Product Owner/i)).toBeInTheDocument();
  });

  it('ticking a criterion fires an immediate update', async () => {
    const user = userEvent.setup();
    renderDrawer(makeStory());
    await user.click(screen.getByLabelText('Mark "Signs in with Google" met'));
    expect(updateCriterionMutate).toHaveBeenCalledWith(
      expect.objectContaining({ criterionId: 'ac-1', patch: { met: false } }),
      expect.anything(),
    );
    expect(api.patch).not.toHaveBeenCalled();
  });
});

describe('initial focus (#2917)', () => {
  it('lands on story points for a just-created item, and on Close otherwise', async () => {
    renderDrawer(makeStory());
    await vi.waitFor(() =>
      expect(screen.getByRole('button', { name: 'Close story detail' })).toHaveFocus(),
    );
    cleanup();
    renderWithProviders(
      <StoryDetailDrawer
        projectId="p1"
        story={makeStory()}
        backlog={backlog}
        canManageBacklog
        onClose={vi.fn()}
        focusPoints
      />,
    );
    await vi.waitFor(() =>
      expect(screen.getByRole('combobox', { name: 'Story points' })).toHaveFocus(),
    );
  });
});
