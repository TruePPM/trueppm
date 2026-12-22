import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, screen, waitFor, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/utils';
import type { Task } from '@/types';
import { StoryDetailDrawer } from './StoryDetailDrawer';
import type { ProductBacklog } from '../types';
import { axiosRefusal } from '@/test/axiosError';
import { auditDialogsAfterEach } from '@/test/a11y';

auditDialogsAfterEach();

const patchMutate = vi.fn();
// The real error object, not just `isError` — the drawer shapes the refusal
// itself now, so a boolean-only mock would exercise the slot and not the wiring.
let patchError: unknown = null;
const dorMutate = vi.fn();
const updateCriterionMutate = vi.fn();

vi.mock('../hooks/useProductBacklog', () => ({
  useSetDor: () => ({ mutate: dorMutate, isPending: false }),
}));

vi.mock('../hooks/useStoryDetail', () => ({
  usePatchStory: () => ({
    mutate: patchMutate,
    isPending: false,
    isError: patchError !== null,
    error: patchError,
    // Models TanStack's `reset`: it CLEARS the error (web-rule 376).
    reset: () => {
      patchError = null;
    },
  }),
  useCreateCriterion: () => ({ mutate: vi.fn() }),
  useUpdateCriterion: () => ({ mutate: updateCriterionMutate }),
  useDeleteCriterion: () => ({ mutate: vi.fn() }),
}));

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
  patchError = null;
  patchMutate.mockReset();
  dorMutate.mockReset();
  updateCriterionMutate.mockReset();
});

describe('StoryDetailDrawer (#1043)', () => {
  it('renders the story fields and shows no Save bar until dirty', () => {
    renderDrawer(makeStory());
    expect(screen.getByLabelText('Story title')).toHaveValue('Add SSO login');
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
  });

  it('renders the server-decoded reference in the header, never the raw hex short_id (#2671)', () => {
    renderDrawer(makeStory());
    expect(screen.getByText('PROJ-T-42')).toBeInTheDocument();
    expect(screen.queryByText('0000002A')).not.toBeInTheDocument();
  });

  it('shows the deferred Save bar once a scalar field changes, and batches the PATCH', async () => {
    const user = userEvent.setup();
    renderDrawer(makeStory());
    // The drawer's mount effect focuses the Close button ~50ms after render
    // (StoryDetailDrawer.tsx). On a loaded CI shard userEvent's inter-event
    // scheduling can stretch past that, so the timer fires mid-type and steals
    // focus before the keystroke lands — the flake behind the #1751 web:test 3/6
    // failures. Wait for that focus to settle so it can't race the type.
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Close story detail' })).toHaveFocus(),
    );
    await user.type(screen.getByLabelText('Story title'), '!');
    const save = await screen.findByRole('button', { name: 'Save' });
    await user.click(save);
    expect(patchMutate).toHaveBeenCalledTimes(1);
    const arg = patchMutate.mock.calls[0][0] as { patch: Record<string, unknown> };
    expect(arg.patch).toMatchObject({ name: 'Add SSO login!' });
  });

  it('an edit typed while the save is in flight stays dirty when the save lands (#3658)', async () => {
    const user = userEvent.setup();
    let landSave: (() => void) | undefined;
    patchMutate.mockImplementation((_vars: unknown, opts?: { onSuccess?: () => void }) => {
      landSave = opts?.onSuccess;
    });
    renderDrawer(makeStory());
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Close story detail' })).toHaveFocus(),
    );

    await user.type(screen.getByLabelText('Story title'), '!');
    await user.click(await screen.findByRole('button', { name: 'Save' }));
    // Typed after Save, before the PATCH resolved.
    await user.type(screen.getByLabelText('Story title'), '?');
    act(() => landSave?.());

    // The unsent edit keeps the bar up, and the next Save sends only it.
    await user.click(screen.getByRole('button', { name: 'Save' }));
    const second = patchMutate.mock.calls[1][0] as { patch: Record<string, unknown> };
    expect(second.patch).toEqual({ name: 'Add SSO login!?' });
  });

  it('recalculates the WSJF score preview live as an input changes', async () => {
    const user = userEvent.setup();
    renderDrawer(makeStory());
    // The drawer's mount effect focuses the Close button ~50ms after render
    // (StoryDetailDrawer.tsx). On a loaded CI shard userEvent's inter-event
    // scheduling can stretch past that, so the timer fires mid-type and steals
    // focus before a keystroke lands in "Job size" — the same #1751 mount-focus
    // race as the sibling Save-bar test, just manifesting as a wrong score
    // instead of a missing Save button. Wait for that focus to settle first.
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

  it('ticking a criterion fires an immediate update (outside the Save batch)', async () => {
    const user = userEvent.setup();
    renderDrawer(makeStory());
    await user.click(screen.getByLabelText('Mark "Signs in with Google" met'));
    expect(updateCriterionMutate).toHaveBeenCalledWith(
      expect.objectContaining({ criterionId: 'ac-1', patch: { met: false } }),
      expect.anything(),
    );
    expect(patchMutate).not.toHaveBeenCalled();
  });

  it('closing while dirty opens the discard dialog; Keep editing keeps the drawer open (issue 1357)', async () => {
    const onClose = vi.fn();
    const user = userEvent.setup();
    renderDrawer(makeStory(), true, onClose);

    await user.type(screen.getByLabelText('Story title'), '!');
    await user.click(screen.getByRole('button', { name: 'Close story detail' }));

    // The focus-trapped ConfirmDiscardDialog intercepts the close — not window.confirm.
    expect(screen.getByRole('alertdialog')).toHaveTextContent('Discard unsaved changes?');
    expect(onClose).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('closing while dirty then Discard changes closes the drawer (issue 1357)', async () => {
    const onClose = vi.fn();
    const user = userEvent.setup();
    renderDrawer(makeStory(), true, onClose);

    await user.type(screen.getByLabelText('Story title'), '!');
    await user.click(screen.getByRole('button', { name: 'Close story detail' }));
    await user.click(screen.getByRole('button', { name: 'Discard changes' }));

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closing while clean closes immediately without a discard dialog (issue 1357)', async () => {
    const onClose = vi.fn();
    const user = userEvent.setup();
    renderDrawer(makeStory(), true, onClose);

    await user.click(screen.getByRole('button', { name: 'Close story detail' }));

    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('StoryDetailDrawer — save refusal (#3332)', () => {
  it("shows the server's own reason and no retry advice on a 403", async () => {
    const user = userEvent.setup();
    // Dirty FIRST, then the refusal lands — an edit retires it (web-rule 376).
    const story = makeStory();
    const { rerender } = renderDrawer(story);
    await user.type(screen.getByLabelText('Story title'), '!');
    patchError = axiosRefusal(403, { detail: 'Only the Product Owner can rescore a story.' });
    rerender(
      <StoryDetailDrawer
        projectId="p1"
        story={story}
        backlog={backlog}
        canManageBacklog
        onClose={vi.fn()}
      />,
    );

    const alert = await screen.findByTestId('dialog-footer-error');
    expect(alert).toHaveAttribute('role', 'alert');
    expect(alert).toHaveTextContent('Only the Product Owner can rescore a story.');
    // The hardcoded "Save failed" this slot used to render.
    expect(alert).not.toHaveTextContent('Save failed');
  });

  it('renders no alert when the patch has not failed', async () => {
    const user = userEvent.setup();
    renderDrawer(makeStory());
    await user.type(screen.getByLabelText('Story title'), '!');
    expect(screen.queryByTestId('dialog-footer-error')).toBeNull();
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
