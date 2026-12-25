import type { ComponentProps } from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import type { Task } from '@/types';
import { SprintCommitButton } from './SprintCommitButton';
import { expectNoAxeViolations } from '@/test/a11y';

const mutateMock = vi.fn();
const mutationState = { isPending: false, isPaused: false };
vi.mock('@/hooks/useTaskMutations', () => ({
  useUpdateTask: () => ({ mutate: mutateMock, ...mutationState }),
}));

const { toastErrorMock } = vi.hoisted(() => ({ toastErrorMock: vi.fn() }));
vi.mock('@/components/Toast/toast', () => ({ toast: { action: toastErrorMock } }));

function makeStory(over: Partial<Task>): Task {
  return {
    id: 'story-1',
    name: 'Pay with card',
    sprintId: null,
    sprintPending: false,
    assignees: [],
    ...over,
  } as unknown as Task;
}

// short_id_display is server-decoded (#2671) — always `SP-<int>`, never a
// value with a letter like the old 'SP-A1' fixture (a shape the real,
// now-fixed serializer can never produce).
const PLANNED = { id: 'sp-1', short_id_display: 'SP-3', qualified_id: 'SP-3' };

function renderBtn(props: Partial<ComponentProps<typeof SprintCommitButton>> = {}) {
  const client = new QueryClient();
  return render(
    <QueryClientProvider client={client}>
      <SprintCommitButton
        story={makeStory({})}
        projectId="p1"
        plannedSprint={PLANNED}
        canManage
        {...props}
      />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  mutateMock.mockReset();
  toastErrorMock.mockReset();
  mutationState.isPending = false;
  mutationState.isPaused = false;
});

describe('SprintCommitButton', () => {
  it('shows "+ Add" for an uncommitted story and commits it into the planned sprint on click', () => {
    renderBtn({ story: makeStory({ sprintId: null }) });
    fireEvent.click(screen.getByRole('button', { name: /Add Pay with card to SP-3/i }));
    expect(mutateMock).toHaveBeenCalledWith(
      { id: 'story-1', projectId: 'p1', sprint: 'sp-1' },
      expect.anything(),
    );
  });

  it('shows the committed state for a story in the planned sprint and removes it on click', () => {
    renderBtn({ story: makeStory({ sprintId: 'sp-1' }) });
    fireEvent.click(screen.getByRole('button', { name: /Remove Pay with card from SP-3/i }));
    expect(mutateMock).toHaveBeenCalledWith(
      { id: 'story-1', projectId: 'p1', sprint: null },
      expect.anything(),
    );
  });

  it('falls back to the read-only chip when there is no planned sprint', () => {
    renderBtn({ plannedSprint: null });
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('falls back to read-only when the reader cannot manage the backlog', () => {
    renderBtn({ canManage: false });
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('stays read-only for a story committed to a different sprint', () => {
    renderBtn({ story: makeStory({ sprintId: 'other-sprint' }) });
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('toasts a generic error when a non-conflict write fails (#2150)', () => {
    renderBtn({ story: makeStory({ sprintId: null }) });
    fireEvent.click(screen.getByRole('button', { name: /Add Pay with card to SP-3/i }));
    // useUpdateTask already handles the 409 toast; the call-site fallback covers
    // the 403/500/network case that otherwise rolled back silently.
    const opts = mutateMock.mock.calls[0][1] as { onError: (e: unknown) => void };
    opts.onError(new Error('network'));
    expect(toastErrorMock).toHaveBeenCalledWith(
      "Couldn't add the story.",
      expect.objectContaining({ label: 'Retry' }),
      { variant: 'error' },
    );
    // Retry re-issues the same write.
    const action = toastErrorMock.mock.calls[0][1] as { onClick: () => void };
    action.onClick();
    expect(mutateMock).toHaveBeenCalledTimes(2);
    expect(mutateMock.mock.calls[1][0]).toEqual({ id: 'story-1', projectId: 'p1', sprint: 'sp-1' });
  });

  it('shows a per-row pending indicator while saving and "Waiting to sync" while paused offline', () => {
    mutationState.isPending = true;
    const { unmount } = renderBtn({ story: makeStory({ sprintId: null }) });
    expect(screen.getByRole('status')).toHaveTextContent('Saving…');
    unmount();
    mutationState.isPaused = true;
    renderBtn({ story: makeStory({ sprintId: null }) });
    expect(screen.getByRole('status')).toHaveTextContent('Waiting to sync');
  });

  it('does NOT double-toast when the write fails with a sync conflict (409)', () => {
    renderBtn({ story: makeStory({ sprintId: null }) });
    fireEvent.click(screen.getByRole('button', { name: /Add Pay with card to SP-3/i }));
    const opts = mutateMock.mock.calls[0][1] as { onError: (e: unknown) => void };
    // Shape of a sync-conflict axios error (useUpdateTask owns that toast).
    opts.onError({
      isAxiosError: true,
      response: { status: 409, data: { code: 'sync_conflict' } },
    });
    expect(toastErrorMock).not.toHaveBeenCalled();
  });

  it('asks before committing a story not marked Ready, then commits on confirm (#2699)', async () => {
    renderBtn({ story: makeStory({ dor: 'idea', dorBlockers: ['unestimated'] }) });
    fireEvent.click(screen.getByRole('button', { name: /Add Pay with card to SP-3/i }));
    expect(mutateMock).not.toHaveBeenCalled();
    expect(screen.getByRole('alertdialog')).toHaveTextContent('needs an estimate');
    await expectNoAxeViolations();
    fireEvent.click(screen.getByRole('button', { name: 'Add anyway' }));
    expect(mutateMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('commits nothing when the not-ready check is canceled (#2699)', () => {
    renderBtn({ story: makeStory({ dor: 'refine' }) });
    fireEvent.click(screen.getByRole('button', { name: /Add Pay with card to SP-3/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(mutateMock).not.toHaveBeenCalled();
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('does not ask for a Ready story, or when removing an unready one (#2699)', () => {
    const { unmount } = renderBtn({ story: makeStory({ dor: 'ready' }) });
    fireEvent.click(screen.getByRole('button', { name: /Add Pay with card to SP-3/i }));
    unmount();
    renderBtn({ story: makeStory({ dor: 'idea', sprintId: 'sp-1' }) });
    fireEvent.click(screen.getByRole('button', { name: /Remove Pay with card from SP-3/i }));
    expect(mutateMock).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });
});
