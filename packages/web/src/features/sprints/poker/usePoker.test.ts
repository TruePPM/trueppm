/**
 * usePoker unit tests (#784 coverage backfill, ADR-0179, issue 863).
 *
 * The planning-poker hooks drive a multi-mutation lifecycle (open → vote → reveal →
 * reopen / commit / cancel). The branches that carry real UI consequences and must not
 * silently regress are:
 *  - the request body shape each lifecycle endpoint depends on (task / value+comment / points);
 *  - the `['poker', sprintId]` invalidation that converges every participant's screen;
 *  - the optimistic vote: the caller's own card flips before the server responds, and the
 *    pre-vote snapshot is restored on error;
 *  - commit's extra `['sprint-backlog']` invalidate (the committed points land on the task).
 */
import { renderHook, waitFor, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AxiosError, type AxiosResponse } from 'axios';
import { vi, describe, it, expect, beforeEach } from 'vitest';
import type { ReactNode } from 'react';
import { createElement } from 'react';
import type { PokerSession } from '@/types';
import {
  pokerKey,
  useSprintPoker,
  useOpenPoker,
  useCastVote,
  useRevealPoker,
  useReopenPoker,
  useCancelPoker,
  useCommitPoker,
} from './usePoker';

const { getMock, postMock, toastErrorMock } = vi.hoisted(() => ({
  getMock: vi.fn(),
  postMock: vi.fn(),
  toastErrorMock: vi.fn(),
}));

vi.mock('@/api/client', () => ({
  apiClient: { get: getMock, post: postMock },
}));

vi.mock('@/components/Toast/toast', () => ({
  toast: { error: toastErrorMock },
}));

function makeSession(overrides: Partial<PokerSession> = {}): PokerSession {
  return {
    id: 's1',
    task: { id: 't1', name: 'Story' },
    state: 'open',
    committed_points: null,
    rationale: '',
    previous_round: null,
    started_by: null,
    started_at: '2026-06-25T00:00:00Z',
    my_vote: null,
    vote_count: 0,
    participant_count: 0,
    votes: [],
    ...overrides,
  };
}

function makeWrapper(qc: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return createElement(QueryClientProvider, { client: qc }, children);
  };
}

function makeQC() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, retryDelay: 0 },
      mutations: { retry: false },
    },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  getMock.mockResolvedValue({ data: [] });
  postMock.mockResolvedValue({ data: makeSession() });
});

describe('useSprintPoker', () => {
  it('reads the sprint rounds and exposes them as `sessions`', async () => {
    const rows = [makeSession({ id: 'a' }), makeSession({ id: 'b' })];
    getMock.mockResolvedValueOnce({ data: rows });
    const qc = makeQC();
    const { result } = renderHook(() => useSprintPoker('sp1'), { wrapper: makeWrapper(qc) });

    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(getMock).toHaveBeenCalledWith('/sprints/sp1/poker/');
    expect(result.current.sessions).toEqual(rows);
  });

  it('does not fetch while the sprintId is null (gated query)', () => {
    const qc = makeQC();
    const { result } = renderHook(() => useSprintPoker(null), { wrapper: makeWrapper(qc) });

    expect(getMock).not.toHaveBeenCalled();
    expect(result.current.sessions).toEqual([]);
  });

  it('does not fetch when `enabled` is false even with a real sprintId', () => {
    const qc = makeQC();
    renderHook(() => useSprintPoker('sp1', false), { wrapper: makeWrapper(qc) });

    expect(getMock).not.toHaveBeenCalled();
  });
});

describe('useOpenPoker', () => {
  it('posts { task } to the sprint poker endpoint', async () => {
    const qc = makeQC();
    const { result } = renderHook(() => useOpenPoker(), { wrapper: makeWrapper(qc) });

    result.current.mutate({ sprintId: 'sp1', taskId: 't9' });

    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
    expect(postMock).toHaveBeenCalledWith('/sprints/sp1/poker/', { task: 't9' });
  });

  it('invalidates the sprint poker query on success', async () => {
    const qc = makeQC();
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    const { result } = renderHook(() => useOpenPoker(), { wrapper: makeWrapper(qc) });

    result.current.mutate({ sprintId: 'sp1', taskId: 't9' });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: pokerKey('sp1') });
  });
});

describe('useCastVote', () => {
  it('posts { value, comment } to the vote endpoint, defaulting comment to ""', async () => {
    const qc = makeQC();
    const { result } = renderHook(() => useCastVote(), { wrapper: makeWrapper(qc) });

    result.current.mutate({ sprintId: 'sp1', sessionId: 's1', value: 5 });

    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
    expect(postMock).toHaveBeenCalledWith('/poker/s1/vote/', { value: 5, comment: '' });
  });

  it('passes an explicit comment through verbatim', async () => {
    const qc = makeQC();
    const { result } = renderHook(() => useCastVote(), { wrapper: makeWrapper(qc) });

    result.current.mutate({ sprintId: 'sp1', sessionId: 's1', value: 8, comment: 'risky' });

    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
    expect(postMock).toHaveBeenCalledWith('/poker/s1/vote/', { value: 8, comment: 'risky' });
  });

  it('optimistically flips the caller’s own card before the server responds', async () => {
    // Never-resolving POST proves the cache reflects the vote BEFORE the server replies.
    postMock.mockReturnValueOnce(new Promise(() => {}));
    const qc = makeQC();
    qc.setQueryData<PokerSession[]>(pokerKey('sp1'), [
      makeSession({ id: 's1', my_vote: null }),
      makeSession({ id: 's2', my_vote: null }),
    ]);
    const { result } = renderHook(() => useCastVote(), { wrapper: makeWrapper(qc) });

    act(() => {
      result.current.mutate({ sprintId: 'sp1', sessionId: 's1', value: 13, comment: 'big' });
    });

    await waitFor(() => {
      const cached = qc.getQueryData<PokerSession[]>(pokerKey('sp1'));
      expect(cached?.[0].my_vote).toEqual({ value: 13, comment: 'big' });
    });
    // Only the targeted session's card flips; the sibling row is untouched.
    const cached = qc.getQueryData<PokerSession[]>(pokerKey('sp1'));
    expect(cached?.[1].my_vote).toBeNull();
  });

  it('rolls the optimistic vote back to the pre-vote snapshot on error', async () => {
    postMock.mockRejectedValueOnce(new Error('boom'));
    const qc = makeQC();
    const snapshot = [makeSession({ id: 's1', my_vote: null })];
    qc.setQueryData<PokerSession[]>(pokerKey('sp1'), snapshot);
    const { result } = renderHook(() => useCastVote(), { wrapper: makeWrapper(qc) });

    result.current.mutate({ sprintId: 'sp1', sessionId: 's1', value: 3 });

    await waitFor(() => expect(result.current.isError).toBe(true));
    const cached = qc.getQueryData<PokerSession[]>(pokerKey('sp1'));
    expect(cached?.[0].my_vote).toBeNull();
  });

  it('invalidates on settle so every participant converges on the server row', async () => {
    const qc = makeQC();
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    const { result } = renderHook(() => useCastVote(), { wrapper: makeWrapper(qc) });

    result.current.mutate({ sprintId: 'sp1', sessionId: 's1', value: 5 });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: pokerKey('sp1') });
  });

  it('still invalidates on settle after a failed vote (rollback + refetch)', async () => {
    postMock.mockRejectedValueOnce(new Error('boom'));
    const qc = makeQC();
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    const { result } = renderHook(() => useCastVote(), { wrapper: makeWrapper(qc) });

    result.current.mutate({ sprintId: 'sp1', sessionId: 's1', value: 5 });

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: pokerKey('sp1') });
  });

  it('leaves an absent round cache absent instead of writing [] (#2862)', async () => {
    // A `poker_session_updated` broadcast invalidates this exact key, and
    // `cancelQueries` is awaited — so `onMutate` can find the entry gone.
    // Mapping over a manufactured [] wrote an empty table over the live one.
    postMock.mockReturnValueOnce(new Promise(() => {}));
    const qc = makeQC();
    const { result } = renderHook(() => useCastVote(), { wrapper: makeWrapper(qc) });

    act(() => {
      result.current.mutate({ sprintId: 'sp1', sessionId: 's1', value: 8 });
    });

    await waitFor(() => expect(postMock).toHaveBeenCalled());
    expect(qc.getQueryData<PokerSession[]>(pokerKey('sp1'))).toBeUndefined();
  });

  it('does not empty the table when an invalidation lands mid-onMutate (#2862)', async () => {
    postMock.mockReturnValueOnce(new Promise(() => {}));
    const qc = makeQC();
    qc.setQueryData<PokerSession[]>(pokerKey('sp1'), [
      makeSession({ id: 's1' }),
      makeSession({ id: 's2' }),
    ]);

    const realCancel = qc.cancelQueries.bind(qc);
    qc.cancelQueries = (async (...args: Parameters<typeof realCancel>) => {
      await realCancel(...args);
      qc.removeQueries({ queryKey: pokerKey('sp1') });
    }) as typeof qc.cancelQueries;

    const { result } = renderHook(() => useCastVote(), { wrapper: makeWrapper(qc) });
    act(() => {
      result.current.mutate({ sprintId: 'sp1', sessionId: 's1', value: 8 });
    });

    await waitFor(() => expect(postMock).toHaveBeenCalled());
    // Absent, never an empty table written over the live one.
    expect(qc.getQueryData<PokerSession[]>(pokerKey('sp1'))).toBeUndefined();
  });
});

describe('session actions (reveal / reopen / cancel)', () => {
  const cases: Array<['reveal' | 'reopen' | 'cancel', () => ReturnType<typeof useRevealPoker>]> = [
    ['reveal', useRevealPoker],
    ['reopen', useReopenPoker],
    ['cancel', useCancelPoker],
  ];

  it.each(cases)('use%sPoker posts to /poker/{id}/%s/ and invalidates', async (action, hook) => {
    const qc = makeQC();
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    const { result } = renderHook(() => hook(), { wrapper: makeWrapper(qc) });

    result.current.mutate({ sprintId: 'sp1', sessionId: 's1' });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(postMock).toHaveBeenCalledWith(`/poker/s1/${action}/`);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: pokerKey('sp1') });
  });
});

describe('useCommitPoker', () => {
  it('posts the agreed { points } to the commit endpoint', async () => {
    const qc = makeQC();
    const { result } = renderHook(() => useCommitPoker(), { wrapper: makeWrapper(qc) });

    result.current.mutate({ sprintId: 'sp1', sessionId: 's1', points: 5 });

    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
    expect(postMock).toHaveBeenCalledWith('/poker/s1/commit/', { points: 5 });
  });

  it('sends a trimmed rationale, and leaves a blank one out', async () => {
    const qc = makeQC();
    const { result } = renderHook(() => useCommitPoker(), { wrapper: makeWrapper(qc) });

    result.current.mutate({ sprintId: 'sp1', sessionId: 's1', points: 5, rationale: ' new auth ' });
    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
    result.current.mutate({ sprintId: 'sp1', sessionId: 's1', points: 5, rationale: '   ' });
    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(2));

    expect(postMock.mock.calls[0]).toEqual([
      '/poker/s1/commit/',
      { points: 5, rationale: 'new auth' },
    ]);
    expect(postMock.mock.calls[1]).toEqual(['/poker/s1/commit/', { points: 5 }]);
  });

  it('invalidates BOTH the poker round and the sprint backlog on success', async () => {
    const qc = makeQC();
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    const { result } = renderHook(() => useCommitPoker(), { wrapper: makeWrapper(qc) });

    result.current.mutate({ sprintId: 'sp1', sessionId: 's1', points: 5 });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    // The committed story_points lands on the task → both the round and the planning backlog refresh.
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: pokerKey('sp1') });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['sprint-backlog'] });
  });
});

/** The 400 the server sends for a card that is not on the project's scale. */
function cardRefused(field: string) {
  return new AxiosError('Bad Request', 'ERR_BAD_REQUEST', undefined, undefined, {
    status: 400,
    data: { [field]: ["13 is not a card on this project's estimation scale."] },
  } as AxiosResponse);
}

describe('a card refused as off the scale', () => {
  const REFUSED = "That card isn't on this project's estimation scale. Pick another card.";

  it('vote: asks for another card, refetches the project, and rolls back', async () => {
    postMock.mockRejectedValueOnce(cardRefused('value'));
    const qc = makeQC();
    qc.setQueryData<PokerSession[]>(pokerKey('sp1'), [makeSession({ id: 's1', my_vote: null })]);
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    const { result } = renderHook(() => useCastVote(), { wrapper: makeWrapper(qc) });

    result.current.mutate({ sprintId: 'sp1', sessionId: 's1', value: 13 });

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(toastErrorMock.mock.calls).toEqual([[REFUSED]]);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['project'] });
    expect(qc.getQueryData<PokerSession[]>(pokerKey('sp1'))?.[0].my_vote).toBeNull();
  });

  it('commit: asks for another card and refetches the project', async () => {
    postMock.mockRejectedValueOnce(cardRefused('points'));
    const qc = makeQC();
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    const { result } = renderHook(() => useCommitPoker(), { wrapper: makeWrapper(qc) });

    result.current.mutate({ sprintId: 'sp1', sessionId: 's1', points: 13 });

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(toastErrorMock.mock.calls).toEqual([[REFUSED]]);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['project'] });
  });
});

describe('a refused facilitator write refetches the rounds', () => {
  // The round on screen may be gone: its task was deleted, or someone else acted first.
  const cases: Array<[string, () => { mutate: (vars: never) => void; isError: boolean }, object]> =
    [
      ['open', useOpenPoker, { taskId: 't9' }],
      ['reveal', useRevealPoker, { sessionId: 's1' }],
      ['reopen', useReopenPoker, { sessionId: 's1' }],
      ['cancel', useCancelPoker, { sessionId: 's1' }],
      ['commit', useCommitPoker, { sessionId: 's1', points: 5 }],
    ];

  it.each(cases)('%s', async (_name, hook, vars) => {
    postMock.mockRejectedValueOnce(new Error('gone'));
    const qc = makeQC();
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    const { result } = renderHook(() => hook(), { wrapper: makeWrapper(qc) });

    result.current.mutate({ sprintId: 'sp1', ...vars } as never);

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: pokerKey('sp1') });
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['sprint-backlog'] });
  });
});

describe('silent-write feedback (#2150)', () => {
  it('useOpenPoker toasts when opening a round fails', async () => {
    postMock.mockRejectedValueOnce(new Error('boom'));
    const qc = makeQC();
    const { result } = renderHook(() => useOpenPoker(), { wrapper: makeWrapper(qc) });

    result.current.mutate({ sprintId: 'sp1', taskId: 't9' });

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(toastErrorMock).toHaveBeenCalledWith("Couldn't open the estimation round — try again.");
  });

  it('useCastVote toasts (alongside the rollback) when the vote fails', async () => {
    postMock.mockRejectedValueOnce(new Error('boom'));
    const qc = makeQC();
    qc.setQueryData<PokerSession[]>(pokerKey('sp1'), [makeSession({ id: 's1', my_vote: null })]);
    const { result } = renderHook(() => useCastVote(), { wrapper: makeWrapper(qc) });

    result.current.mutate({ sprintId: 'sp1', sessionId: 's1', value: 3 });

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(toastErrorMock).toHaveBeenCalledWith("Couldn't record your vote — try again.");
    // Rollback still happened (regression guard).
    expect(qc.getQueryData<PokerSession[]>(pokerKey('sp1'))?.[0].my_vote).toBeNull();
  });

  const actionCases: Array<
    ['reveal' | 'reopen' | 'cancel', () => ReturnType<typeof useRevealPoker>, string]
  > = [
    ['reveal', useRevealPoker, "Couldn't reveal the estimates — try again."],
    ['reopen', useReopenPoker, "Couldn't reopen the round — try again."],
    ['cancel', useCancelPoker, "Couldn't cancel the round — try again."],
  ];

  it.each(actionCases)(
    'use%sPoker toasts the action-specific message on failure',
    async (_action, hook, message) => {
      postMock.mockRejectedValueOnce(new Error('boom'));
      const qc = makeQC();
      const { result } = renderHook(() => hook(), { wrapper: makeWrapper(qc) });

      result.current.mutate({ sprintId: 'sp1', sessionId: 's1' });

      await waitFor(() => expect(result.current.isError).toBe(true));
      expect(toastErrorMock).toHaveBeenCalledWith(message);
    },
  );

  it('useCommitPoker toasts when committing the estimate fails', async () => {
    postMock.mockRejectedValueOnce(new Error('boom'));
    const qc = makeQC();
    const { result } = renderHook(() => useCommitPoker(), { wrapper: makeWrapper(qc) });

    result.current.mutate({ sprintId: 'sp1', sessionId: 's1', points: 5 });

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(toastErrorMock).toHaveBeenCalledWith("Couldn't commit the estimate — try again.");
  });
});
