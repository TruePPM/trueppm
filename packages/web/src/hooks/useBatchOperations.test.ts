import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { vi, describe, it, expect, beforeEach } from 'vitest';
import type { ReactNode } from 'react';
import { createElement } from 'react';
import {
  useUndoPasteManyOperation,
  useUndoCascadeClassificationOperation,
  useUndoImportFixOperation,
  useUndoBatchOperation,
  useUndoBulkEditOperation,
  describeUndo,
} from './useBatchOperations';

const { postMock } = vi.hoisted(() => ({ postMock: vi.fn() }));

vi.mock('@/api/client', () => ({ apiClient: { post: postMock } }));

function wrapper(queryClient: QueryClient) {
  function Wrapper({ children }: { children: ReactNode }) {
    return createElement(QueryClientProvider, { client: queryClient }, children);
  }
  return Wrapper;
}

describe('ADR-0810 undo hooks', () => {
  let queryClient: QueryClient;

  beforeEach(() => {
    vi.clearAllMocks();
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  it('useUndoPasteManyOperation POSTs an empty body to the operation route', async () => {
    postMock.mockResolvedValue({ data: { undo: { deleted: 3, kept: 0 } } });
    const { result } = renderHook(() => useUndoPasteManyOperation('proj-1'), {
      wrapper: wrapper(queryClient),
    });
    result.current.mutate('op-1');
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(postMock).toHaveBeenCalledWith('/paste-many-operations/op-1/undo/', {});
    expect(result.current.data?.undo).toEqual({ deleted: 3, kept: 0 });
  });

  it('useUndoPasteManyOperation invalidates the project task list on success', async () => {
    postMock.mockResolvedValue({ data: { undo: { deleted: 1, kept: 0 } } });
    const spy = vi.spyOn(queryClient, 'invalidateQueries');
    const { result } = renderHook(() => useUndoPasteManyOperation('proj-1'), {
      wrapper: wrapper(queryClient),
    });
    result.current.mutate('op-1');
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(spy).toHaveBeenCalledWith({ queryKey: ['tasks', 'proj-1'] });
  });

  it('useUndoCascadeClassificationOperation POSTs to the cascade operation route', async () => {
    postMock.mockResolvedValue({ data: { undo: { reverted: 2, kept: 1 } } });
    const { result } = renderHook(() => useUndoCascadeClassificationOperation('proj-1'), {
      wrapper: wrapper(queryClient),
    });
    result.current.mutate('op-2');
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(postMock).toHaveBeenCalledWith('/cascade-classification-operations/op-2/undo/', {});
    expect(result.current.data?.undo).toEqual({ reverted: 2, kept: 1 });
  });

  it('useUndoImportFixOperation POSTs to the project-nested csv import undo route', async () => {
    postMock.mockResolvedValue({ data: { status: 'undone', undo: { deleted: 7, kept: 0 } } });
    const { result } = renderHook(() => useUndoImportFixOperation('proj-1'), {
      wrapper: wrapper(queryClient),
    });
    result.current.mutate('import-req-1');
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(postMock).toHaveBeenCalledWith('/projects/proj-1/import/csv/import-req-1/undo/', {});
  });

  it('useUndoBulkEditOperation refreshes everything an edit can have changed', async () => {
    postMock.mockResolvedValue({ data: { undo: { reverted: 2, kept: 0, refused: 0 } } });
    const spy = vi.spyOn(queryClient, 'invalidateQueries');
    const { result } = renderHook(() => useUndoBulkEditOperation('proj-1'), {
      wrapper: wrapper(queryClient),
    });
    result.current.mutate('op-4');
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(postMock).toHaveBeenCalledWith('/bulk-edit-operations/op-4/undo/', {});
    for (const key of ['tasks', 'sprints', 'project-resource-pool', 'batch-operations']) {
      expect(spy).toHaveBeenCalledWith({ queryKey: [key, 'proj-1'] });
    }
  });

  it.each([
    ['paste', '/paste-many-operations/op-5/undo/'],
    ['bulk_edit', '/bulk-edit-operations/op-5/undo/'],
    ['classification', '/cascade-classification-operations/op-5/undo/'],
    ['template', '/template-applications/op-5/undo/'],
    ['csv_import', '/projects/proj-1/import/csv/op-5/undo/'],
  ] as const)('useUndoBatchOperation sends a %s batch to its own route', async (kind, url) => {
    postMock.mockResolvedValue({ data: { undo: { deleted: 1, kept: 0 } } });
    const { result } = renderHook(() => useUndoBatchOperation('proj-1'), {
      wrapper: wrapper(queryClient),
    });
    result.current.mutate({ kind, id: 'op-5' });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(postMock).toHaveBeenCalledWith(url, {});
  });

  it('useUndoBatchOperation refetches the list when the server refuses', async () => {
    postMock.mockRejectedValue(new Error('already undone'));
    const spy = vi.spyOn(queryClient, 'invalidateQueries');
    const { result } = renderHook(() => useUndoBatchOperation('proj-1'), {
      wrapper: wrapper(queryClient),
    });
    result.current.mutate({ kind: 'paste', id: 'op-6' });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(spy).toHaveBeenCalledWith({ queryKey: ['batch-operations', 'proj-1'] });
  });

  it('describeUndo keeps "changed since" apart from "a rule refused it"', () => {
    const text = describeUndo({ reverted: 2, kept: 1, refused: 1 });
    expect(text).toContain('reverted 2 rows');
    expect(text).toContain('Kept 1 changed since');
    expect(text).toContain("1 row can't go back");
  });

  it('describeUndo reports a clean revert without mentioning kept rows', () => {
    expect(describeUndo({ deleted: 3, kept: 0 })).toBe('Undone — removed 3 rows.');
    expect(describeUndo({ deleted: 1, kept: 0 })).toBe('Undone — removed 1 row.');
  });

  it('describeUndo does not claim every kept row of a delete undo was touched', () => {
    expect(describeUndo({ deleted: 2, kept: 1 })).toBe(
      'Undone — removed 2 rows, kept 1 row (changed since, or above a row that stays).',
    );
    expect(describeUndo({ deleted: 1, kept: 3 })).toBe(
      'Undone — removed 1 row, kept 3 rows (changed since, or above a row that stays).',
    );
  });

  it('describeUndo says a kept row of a classification revert was touched', () => {
    expect(describeUndo({ reverted: 2, kept: 1 })).toBe(
      "Undone — reverted 2 rows, kept 1 you'd already touched.",
    );
  });

  it('describeUndo uses "reverted" for a classification undo, not "removed"', () => {
    expect(describeUndo({ reverted: 4, kept: 0 })).toBe('Undone — reverted 4 rows.');
  });
});
