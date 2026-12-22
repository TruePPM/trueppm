/**
 * Structural undo hook — the sentences (ADR-0880, #2974).
 *
 * The copy is the thing under test. #2974's finding is that an undo which overstates
 * what it did is worse than none, so `describeStructuralUndo` must be derived from the
 * server's summary and must never drop `dependencies_skipped` — an edge whose other end
 * was deleted genuinely does not come back.
 */
import { createElement } from 'react';
import type { ReactNode } from 'react';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AxiosError, AxiosHeaders } from 'axios';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { StructuralUndoSummary } from './useStructuralUndo';
import {
  describeStructuralUndo,
  describeStructuralUndoRefusal,
  StructuralUndoRefused,
  useUndoStructuralOperation,
} from './useStructuralUndo';

const { postMock } = vi.hoisted(() => ({ postMock: vi.fn() }));
vi.mock('@/api/client', () => ({ apiClient: { post: postMock } }));

function http409(data: unknown): AxiosError {
  return new AxiosError('fail', 'ERR', undefined, undefined, {
    status: 409,
    statusText: '',
    headers: {},
    config: { headers: new AxiosHeaders() },
    data,
  });
}

function wrapper({ children }: { children: ReactNode }) {
  const qc = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  return createElement(QueryClientProvider, { client: qc }, children);
}

function summary(over: Partial<StructuralUndoSummary> = {}): StructuralUndoSummary {
  return {
    restored: 0,
    created_removed: 0,
    deleted_restored: 0,
    dependencies_restored: 0,
    dependencies_skipped: 0,
    ...over,
  };
}

describe('describeStructuralUndo', () => {
  it('names how many rows moved back', () => {
    expect(describeStructuralUndo(summary({ restored: 3 }))).toBe('Undone — moved 3 rows back.');
  });

  it('singularizes one row', () => {
    expect(describeStructuralUndo(summary({ restored: 1 }))).toBe('Undone — moved 1 row back.');
  });

  it('reports a restored phase, which is the #3006 case', () => {
    expect(describeStructuralUndo(summary({ deleted_restored: 1, restored: 2 }))).toBe(
      'Undone — restored 1 phase, moved 2 rows back.',
    );
  });

  it('reports a phase removed again after undoing a group', () => {
    expect(describeStructuralUndo(summary({ created_removed: 1, restored: 2 }))).toBe(
      'Undone — moved 2 rows back, removed 1 phase.',
    );
  });

  it('never hides an edge it could not restore', () => {
    const text = describeStructuralUndo(
      summary({ deleted_restored: 1, dependencies_restored: 1, dependencies_skipped: 2 }),
    );
    expect(text).toContain('2 links could not be restored');
    expect(text).toContain('the other task was deleted');
  });

  it('falls back to a bare confirmation rather than claiming a count of zero', () => {
    expect(describeStructuralUndo(summary())).toBe('Undone.');
  });
});

describe('describeStructuralUndoRefusal', () => {
  it('explains a shape change without naming an actor it cannot know', () => {
    // The server redacts the history actor below Project Manager, so a sentence naming
    // who moved the row would be a claim the API cannot back (ADR-0880 §2a).
    const text = describeStructuralUndoRefusal({ code: 'shape_changed', detail: 'x' });
    expect(text).toBe('The outline has changed here since — this can no longer be undone.');
    expect(text).not.toMatch(/\b(someone|somebody|another user)\b/i);
  });

  it('tells the user to unarchive when the project is archived', () => {
    expect(describeStructuralUndoRefusal({ code: 'project_archived', detail: 'x' })).toBe(
      'This project is archived. Unarchive it to undo changes.',
    );
  });

  it('points at the newer change when undo is out of order', () => {
    expect(
      describeStructuralUndoRefusal({
        code: 'not_top_of_stack',
        detail: 'x',
        blocking_operation_id: 'abc',
      }),
    ).toBe('Undo the more recent change first.');
  });

  it('says plainly that an oversized change cannot be reversed', () => {
    expect(describeStructuralUndoRefusal({ code: 'too_large', detail: 'x' })).toContain(
      'too many rows',
    );
  });

  it('treats an already-undone operation as spent, not failed', () => {
    expect(describeStructuralUndoRefusal({ code: 'already_undone', detail: 'x' })).toBe(
      'That change has already been undone.',
    );
  });
});

describe('useUndoStructuralOperation', () => {
  beforeEach(() => postMock.mockReset());

  it('resends after a deadlock 409 (`code: conflict`) instead of reporting a refusal', async () => {
    postMock
      .mockRejectedValueOnce(http409({ code: 'conflict', detail: 'retry' }))
      .mockResolvedValueOnce({ data: { undo: summary({ restored: 1 }) } });
    const { result } = renderHook(() => useUndoStructuralOperation('p1'), { wrapper });

    result.current.mutate('op-1');

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(postMock).toHaveBeenCalledTimes(2);
    expect(postMock.mock.calls[0][2]).toEqual({
      headers: { 'Idempotency-Key': expect.any(String) as unknown },
    });
    expect(postMock.mock.calls[1][2]).toEqual(postMock.mock.calls[0][2]);
  });

  it('still types a designed 409 as a refusal and does not resend it', async () => {
    postMock.mockRejectedValueOnce(http409({ code: 'shape_changed', detail: 'moved' }));
    const { result } = renderHook(() => useUndoStructuralOperation('p1'), { wrapper });

    result.current.mutate('op-1');

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.error).toBeInstanceOf(StructuralUndoRefused);
    expect(postMock).toHaveBeenCalledTimes(1);
  });
});
