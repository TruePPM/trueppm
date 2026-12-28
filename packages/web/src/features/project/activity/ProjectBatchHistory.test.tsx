import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderWithProvidersAndRouter } from '@/test/utils';
import { ProjectBatchHistory, describeBatch, describeBatchState } from './ProjectBatchHistory';
import type { ProjectBatchOperation } from './useProjectBatchOperations';

const { getMock, postMock, demo } = vi.hoisted(() => ({
  getMock: vi.fn(),
  postMock: vi.fn(),
  demo: { isDemoReadOnly: false },
}));
vi.mock('@/api/client', () => ({ apiClient: { get: getMock, post: postMock } }));
vi.mock('@/hooks/useDemoMode', () => ({ useDemoMode: () => demo }));

function op(over: Partial<ProjectBatchOperation> = {}): ProjectBatchOperation {
  return {
    id: 'op-1',
    kind: 'bulk_edit',
    label: '',
    created_at: new Date(Date.now() - 3 * 86_400_000).toISOString(),
    applied_by: { id: 1, display_name: 'Alice' },
    task_count: 3,
    would_keep_count: 0,
    changed_fields: ['duration', 'owners'],
    is_undoable: true,
    undo_blocked_reason: '',
    undone_at: null,
    undo_result: null,
    ...over,
  };
}

function serve(...pages: ProjectBatchOperation[][]) {
  getMock.mockImplementation((_url: string, config: { params: { cursor?: string } }) => {
    const index = Number(config.params.cursor ?? 0);
    return Promise.resolve({
      data: {
        results: pages[index],
        next_cursor: index + 1 < pages.length ? String(index + 1) : null,
      },
    });
  });
}

const show = () => renderWithProvidersAndRouter(<ProjectBatchHistory projectId="p1" />);

beforeEach(() => {
  vi.clearAllMocks();
  demo.isDemoReadOnly = false;
});

describe('describeBatch / describeBatchState', () => {
  it.each([
    [op({ kind: 'paste', task_count: 1 }), 'Pasted 1 task'],
    [op(), 'Edited 3 tasks: Duration, Owners'],
    [op({ kind: 'classification' }), 'Changed the classification of 3 tasks'],
    [op({ kind: 'template', label: 'Kitchen' }), 'Applied the template “Kitchen”: 3 tasks'],
    [op({ kind: 'csv_import', label: 'plan.csv' }), 'Imported “plan.csv”: 3 tasks'],
    [op({ kind: 'csv_import' }), 'Imported a spreadsheet: 3 tasks'],
  ])('names what the batch did', (row, text) => {
    expect(describeBatch(row)).toBe(text);
  });

  it('gives a reason in words for every verdict the server can return', () => {
    const reasons = [
      'already_undone',
      'not_completed',
      'project_archived',
      'rows_changed',
      'forbidden',
    ];
    for (const reason of reasons as ProjectBatchOperation['undo_blocked_reason'][]) {
      expect(describeBatchState(op({ undo_blocked_reason: reason }))).not.toBe('');
    }
    expect(describeBatchState(op())).toBe('');
  });

  it('says a task was changed only where that is the one reason to keep it', () => {
    const blocked = { undo_blocked_reason: 'rows_changed' } as const;
    expect(describeBatchState(op({ would_keep_count: 1 }))).toBe(
      '1 of 3 tasks changed since and will be kept',
    );
    expect(describeBatchState(op(blocked))).toBe(
      'Every task has changed since, so there is nothing left to undo',
    );
    for (const kind of ['paste', 'template', 'csv_import'] as const) {
      expect(describeBatchState(op({ kind, would_keep_count: 1 }))).toBe(
        '1 of 3 tasks will be kept: changed since, or above a task that stays',
      );
      expect(describeBatchState(op({ kind, ...blocked, task_count: 1 }))).toBe(
        'Nothing left to undo: the task has changed since or has a task under it that stays',
      );
    }
  });
});

describe('ProjectBatchHistory', () => {
  it('undoes a days-old batch after one confirmation, and says what happened', async () => {
    serve([op({ would_keep_count: 1 })]);
    postMock.mockResolvedValue({ data: { undo: { reverted: 2, kept: 1, refused: 0 } } });
    show();
    await userEvent.click(await screen.findByRole('button', { name: /^Undo: Edited 3 tasks/ }));
    expect(postMock).not.toHaveBeenCalled();
    expect(screen.getByText('This puts 2 tasks back as before.')).toBeInTheDocument();
    const confirm = screen.getByRole('button', { name: 'Undo now' });
    expect(confirm).toHaveFocus();

    serve([
      op({
        is_undoable: false,
        undo_blocked_reason: 'already_undone',
        undone_at: new Date().toISOString(),
        undo_result: { reversed: 2, kept: 1 },
      }),
    ]);
    await userEvent.click(confirm);
    expect(postMock).toHaveBeenCalledWith('/bulk-edit-operations/op-1/undo/', {});
    const row = screen.getByTestId('batch-row-op-1');
    await waitFor(() => expect(row).toHaveTextContent('Undone just now, 1 task kept'));
    expect(within(row).queryByRole('button')).toBeNull();
    expect(row).toHaveFocus();
    expect(screen.getByTestId('batch-undo-announcement')).toHaveTextContent('reverted 2 rows');
  });

  it('cancel returns focus to Undo and writes nothing', async () => {
    serve([op({ kind: 'paste' })]);
    show();
    await userEvent.click(await screen.findByRole('button', { name: /^Undo: Pasted/ }));
    expect(screen.getByText('This removes 3 tasks.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('button', { name: /^Undo: Pasted/ })).toHaveFocus();
    expect(postMock).not.toHaveBeenCalled();
  });

  it.each([
    ['already_undone', 'Undone'],
    ['rows_changed', 'Every task has changed since'],
    ['forbidden', 'needs the Project Manager role'],
    ['project_archived', 'The project is archived'],
  ] as const)('offers no undo on a %s row and says why', async (reason, text) => {
    serve([op({ is_undoable: false, undo_blocked_reason: reason, applied_by: null })]);
    show();
    const row = await screen.findByTestId('batch-row-op-1');
    expect(row).toHaveTextContent(text);
    expect(within(row).queryByRole('button')).toBeNull();
  });

  it('shows a refusal on its row and leaves the undo available', async () => {
    serve([op()]);
    postMock.mockRejectedValue(new Error('network'));
    show();
    await userEvent.click(await screen.findByRole('button', { name: /^Undo:/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Undo now' }));
    expect(await screen.findByTestId('batch-undo-error-op-1')).toHaveTextContent(
      'Couldn’t undo this batch.',
    );
    expect(screen.getByRole('button', { name: /^Undo:/ })).toHaveFocus();
  });

  it('withholds undo on a read-only demo', async () => {
    demo.isDemoReadOnly = true;
    serve([op()]);
    show();
    const row = await screen.findByTestId('batch-row-op-1');
    expect(within(row).queryByRole('button')).toBeNull();
  });

  it('pages older batches in', async () => {
    serve([op()], [op({ id: 'op-2', kind: 'paste' })]);
    show();
    await userEvent.click(await screen.findByRole('button', { name: 'Show older' }));
    expect(await screen.findByTestId('batch-row-op-2')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Show older' })).toBeNull();
  });

  it('separates an empty list from one that failed to load', async () => {
    serve([]);
    const { unmount } = show();
    expect(await screen.findByText('No batches yet')).toBeInTheDocument();
    unmount();
    getMock.mockRejectedValue(new Error('down'));
    show();
    expect(await screen.findByText("Couldn't load batches.")).toBeInTheDocument();
    expect(screen.queryByText('No batches yet')).toBeNull();
  });
});
