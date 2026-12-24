import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { BACKLOG_PASTE_MAX_ROWS, useBacklogPaste } from './useBacklogPaste';

interface Op {
  data: Record<string, unknown>;
}

const h = vi.hoisted(() => ({
  create: vi.fn(),
  undo: vi.fn(),
  error: vi.fn(),
}));

vi.mock('@/hooks/useTaskMutations', () => ({
  useBulkCreateTasks: () => ({ mutate: h.create, isPending: false }),
}));
vi.mock('@/hooks/useBatchOperations', () => ({
  useUndoPasteManyOperation: () => ({ mutate: h.undo, isPending: false }),
  describeUndo: () => 'undone',
}));
vi.mock('@/components/Toast', () => ({ toast: { error: h.error, info: vi.fn() } }));

function setup() {
  const qc = new QueryClient();
  return renderHook(() => useBacklogPaste('proj-1'), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    ),
  });
}

function respond(canUndo: boolean) {
  h.create.mockImplementation((ops: Op[], opts: { onSuccess: (res: unknown) => void }) =>
    opts.onSuccess({
      applied: ops.map((_, index) => ({ index, id: `t${index}`, op: 'create' })),
      rejected: [],
      operation_id: 'op-1',
      can_undo: canUndo,
    }),
  );
}

beforeEach(() => vi.clearAllMocks());

describe('useBacklogPaste (#2917)', () => {
  it('leaves a single line to the input', () => {
    const { result } = setup();
    expect(result.current.handlePaste('One title\n', 'story')).toBe(false);
    expect(h.create).not.toHaveBeenCalled();
  });

  it('creates one typed backlog item per line, reading only the title cell', () => {
    respond(true);
    const { result } = setup();
    act(() => {
      result.current.handlePaste('Title\tOwner\nName the release\tAna\n  Second\t\n', 'bug');
    });
    const ops = h.create.mock.calls[0]?.[0] as Op[];
    expect(ops.map((o) => o.data)).toEqual([
      { name: 'Name the release', type: 'bug', status: 'BACKLOG' },
      { name: 'Second', type: 'bug', status: 'BACKLOG' },
    ]);
    expect(result.current.receipt?.summary).toMatchObject({
      rowCount: 2,
      ignoredColumnCount: 1,
      ignoredColumnNames: ['Owner'],
    });
  });

  it('refuses a paste past the bulk cap', () => {
    const { result } = setup();
    const text = Array.from({ length: BACKLOG_PASTE_MAX_ROWS + 1 }, (_, i) => `s${i}`).join('\n');
    expect(result.current.handlePaste(text, 'story')).toBe(true);
    expect(h.create).not.toHaveBeenCalled();
    expect(h.error).toHaveBeenCalled();
  });

  it('undoes only when the server says this caller may', () => {
    respond(false);
    const { result } = setup();
    act(() => {
      result.current.handlePaste('a\nb', 'story');
    });
    act(() => result.current.undo());
    expect(h.undo).not.toHaveBeenCalled();

    respond(true);
    act(() => {
      result.current.handlePaste('a\nb', 'story');
    });
    act(() => result.current.undo());
    expect(h.undo).toHaveBeenCalledWith('op-1', expect.anything());
  });
});
