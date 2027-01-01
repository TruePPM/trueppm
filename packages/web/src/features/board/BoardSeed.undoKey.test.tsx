import { act, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useDeleteSession } from '@/features/taskDelete/deleteSession';
import { makeReceipt } from '@/features/taskDelete/testReceipt';
import { useDeleteUndoKey, useTaskDelete } from '@/features/taskDelete/useTaskDelete';
import { BoardSeed } from './BoardSeed';

/**
 * ⌘Z with the real template banner and the real delete key on the board. The key is
 * the delete's alone there: no press may fall through to undoing the whole template.
 */
const api = vi.hoisted(() => ({ delete: vi.fn(), post: vi.fn(), get: vi.fn() }));
vi.mock('@/api/client', () => ({ apiClient: api }));
vi.mock('@/hooks/useProjectId', () => ({ useProjectId: () => 'p' }));
vi.mock('@/hooks/useCurrentUserRole', () => ({ useCurrentUserRole: () => ({ role: 400 }) }));
vi.mock('@/hooks/useScheduleTasks', () => ({
  useScheduleTasks: () => ({ tasks: [{ id: 't2' }] }),
}));

const RESTORE = '/tasks/restore/';
const posted = () => api.post.mock.calls.map(([url]) => url as string);

function Board() {
  const { undo } = useTaskDelete('p');
  useDeleteUndoKey('p', undo);
  return <p>the board</p>;
}

async function open({ deleted }: { deleted: boolean }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/projects/p/board?templateApplication=app-1']}>
        <BoardSeed fill={false}>
          <Board />
        </BoardSeed>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  await screen.findByTestId('seed-banner');
  if (deleted) {
    act(() =>
      useDeleteSession
        .getState()
        .remember({ projectId: 'p', receipt: makeReceipt([{ name: 'Lift' }]) }),
    );
  }
}

const press = async () => {
  fireEvent.keyDown(document.body, { key: 'z', ctrlKey: true });
  await act(async () => new Promise((done) => setTimeout(done, 5)));
};

beforeEach(() => {
  vi.clearAllMocks();
  useDeleteSession.setState({ deletes: [], trashProjectId: null });
  api.get.mockImplementation((url: string) =>
    Promise.resolve({
      data: url.includes('/template-applications/')
        ? { id: 'app-1', status: 'success', template_name: 'Scrum', result_summary: {} }
        : {},
    }),
  );
  api.post.mockResolvedValue({ data: { undo: { deleted: 1, kept: 0 } } });
});

describe('⌘Z on a board opened from a template (#5650)', () => {
  it('restores the deleted card on one press', async () => {
    await open({ deleted: true });
    await press();
    expect(posted()).toEqual([RESTORE]);
  });

  it('keeps the template on a second press while the restore is pending', async () => {
    api.post.mockReturnValue(new Promise(() => {}));
    await open({ deleted: true });
    await press();
    await press();
    expect(posted()).toEqual([RESTORE]);
  });

  it('keeps the template on a second press after the restore is refused', async () => {
    api.post.mockRejectedValue(new Error('refused'));
    await open({ deleted: true });
    await press();
    await press();
    expect(posted()).toEqual([RESTORE]);
  });

  it('never undoes the template when nothing was deleted', async () => {
    await open({ deleted: false });
    await press();
    expect(posted()).toEqual([]);
  });

  it('still undoes the template from the banner button, which names no shortcut', async () => {
    await open({ deleted: false });
    const button = screen.getByTestId('seed-banner-undo');
    expect(button.textContent).toBe('Undo apply');
    fireEvent.click(button);
    await act(async () => new Promise((done) => setTimeout(done, 5)));
    expect(posted()).toEqual(['/template-applications/app-1/undo/']);
  });
});
