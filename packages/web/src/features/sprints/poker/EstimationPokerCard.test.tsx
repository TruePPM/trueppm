import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import type { PokerSession } from '@/types';
import { EstimationPokerCard } from './EstimationPokerCard';

const useSprintPokerMock = vi.hoisted(() => vi.fn());
const openMock = vi.hoisted(() => vi.fn());
const voteMock = vi.hoisted(() => vi.fn());
const revealMock = vi.hoisted(() => vi.fn());
const reopenMock = vi.hoisted(() => vi.fn());
const commitMock = vi.hoisted(() => vi.fn());
const cancelMock = vi.hoisted(() => vi.fn());

vi.mock('./usePoker', () => ({
  useSprintPoker: useSprintPokerMock,
  useOpenPoker: () => ({ mutate: openMock, isPending: false }),
  useCastVote: () => ({ mutate: voteMock, isPending: false }),
  useRevealPoker: () => ({ mutate: revealMock, isPending: false }),
  useReopenPoker: () => ({ mutate: reopenMock, isPending: false }),
  useCommitPoker: () => ({ mutate: commitMock, isPending: false }),
  useCancelPoker: () => ({ mutate: cancelMock, isPending: false }),
}));

function session(overrides: Partial<PokerSession> = {}): PokerSession {
  return {
    id: 's1',
    task: { id: 't1', name: 'Login redesign' },
    state: 'open',
    committed_points: null,
    rationale: '',
    previous_round: null,
    started_by: null,
    started_at: '2026-02-01T00:00:00Z',
    my_vote: null,
    vote_count: 0,
    participant_count: 5,
    votes: [],
    ...overrides,
  };
}

const CANDIDATES = [
  { id: 't1', name: 'Login redesign', story_points: null },
  { id: 't2', name: 'Estimated thing', story_points: 5 },
];

beforeEach(() => {
  vi.clearAllMocks();
  useSprintPokerMock.mockReturnValue({ sessions: [], isLoading: false, error: null });
});

describe('EstimationPokerCard', () => {
  it('renders nothing when no unestimated candidates and no live round', () => {
    const { container } = render(
      <EstimationPokerCard
        scale="fibonacci"
        sprintId="sp1"
        candidates={[{ id: 't2', name: 'Done', story_points: 5 }]}
        canFacilitate
      />,
    );
    expect(container.firstChild).toBeNull();
  });

  it('idle: facilitator gets a Start poker button for the next unestimated task', () => {
    render(
      <EstimationPokerCard
        scale="fibonacci"
        sprintId="sp1"
        candidates={CANDIDATES}
        canFacilitate
      />,
    );
    const btn = screen.getByRole('button', { name: /Start poker · Login redesign/ });
    fireEvent.click(btn);
    expect(openMock).toHaveBeenCalledWith({ sprintId: 'sp1', taskId: 't1' });
  });

  it('idle: a non-facilitator sees the count but no Start button', () => {
    render(
      <EstimationPokerCard
        scale="fibonacci"
        sprintId="sp1"
        candidates={CANDIDATES}
        canFacilitate={false}
      />,
    );
    expect(screen.getByText(/1 candidate still unestimated/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Start poker/ })).toBeNull();
  });

  it('open: shows the card row + tally and lets a member vote', () => {
    useSprintPokerMock.mockReturnValue({
      sessions: [session({ vote_count: 2 })],
      isLoading: false,
      error: null,
    });
    render(
      <EstimationPokerCard
        scale="fibonacci"
        sprintId="sp1"
        candidates={CANDIDATES}
        canFacilitate={false}
      />,
    );
    expect(screen.getByText('2 of 5 voted')).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: '8 points' }));
    expect(voteMock).toHaveBeenCalledWith({ sprintId: 'sp1', sessionId: 's1', value: 8 });
  });

  it('open: a facilitator can reveal once a vote exists', () => {
    useSprintPokerMock.mockReturnValue({
      sessions: [session({ vote_count: 1 })],
      isLoading: false,
      error: null,
    });
    render(
      <EstimationPokerCard
        scale="fibonacci"
        sprintId="sp1"
        candidates={CANDIDATES}
        canFacilitate
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Reveal' }));
    expect(revealMock).toHaveBeenCalledWith({ sprintId: 'sp1', sessionId: 's1' });
  });

  it('open: a non-facilitator sees no Reveal/Cancel controls', () => {
    useSprintPokerMock.mockReturnValue({
      sessions: [session({ vote_count: 1 })],
      isLoading: false,
      error: null,
    });
    render(
      <EstimationPokerCard
        scale="fibonacci"
        sprintId="sp1"
        candidates={CANDIDATES}
        canFacilitate={false}
      />,
    );
    expect(screen.queryByRole('button', { name: 'Reveal' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
  });

  it('revealed: shows votes, the outlier line, and commits the consensus default', () => {
    const revealed = session({
      state: 'revealed',
      votes: [
        { voter: { id: 'u1', username: 'a', display_name: 'Alice' }, value: 3, comment: '' },
        { voter: { id: 'u2', username: 'b', display_name: 'Bob' }, value: 3, comment: '' },
        { voter: { id: 'u3', username: 'c', display_name: 'Cara' }, value: 13, comment: 'infra' },
      ],
    });
    useSprintPokerMock.mockReturnValue({ sessions: [revealed], isLoading: false, error: null });
    render(
      <EstimationPokerCard
        scale="fibonacci"
        sprintId="sp1"
        candidates={CANDIDATES}
        canFacilitate
      />,
    );
    // Outlier surfaced (spread 3..13 → outlier at 13).
    expect(screen.getByText(/Outlier at 13/)).toBeTruthy();
    // Consensus default is the mode (3) → the commit pill offers 3.
    const commitBtn = screen.getByRole('button', { name: /Commit · 3 points/ });
    fireEvent.click(commitBtn);
    expect(commitMock).toHaveBeenCalledWith(
      { sprintId: 'sp1', sessionId: 's1', points: 3, rationale: '' },
      expect.anything(),
    );
  });

  it('revealed: a non-facilitator sees the votes but no commit control', () => {
    const revealed = session({
      state: 'revealed',
      votes: [{ voter: { id: 'u1', username: 'a', display_name: 'Alice' }, value: 5, comment: '' }],
    });
    useSprintPokerMock.mockReturnValue({ sessions: [revealed], isLoading: false, error: null });
    render(
      <EstimationPokerCard
        scale="fibonacci"
        sprintId="sp1"
        candidates={CANDIDATES}
        canFacilitate={false}
      />,
    );
    expect(screen.getByText(/Waiting for the facilitator/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Commit/ })).toBeNull();
  });

  it('T-shirt: revealed votes, outlier and commit use size labels, commit sends the integer', () => {
    const voter = { id: 'u1', username: 'bo', display_name: 'Bo' };
    useSprintPokerMock.mockReturnValue({
      sessions: [
        session({
          state: 'revealed',
          votes: [
            { voter, value: 2, comment: '' },
            { voter, value: 2, comment: '' },
            { voter, value: 8, comment: '' },
          ],
        }),
      ],
      isLoading: false,
      error: null,
    });
    render(
      <EstimationPokerCard scale="tshirt" sprintId="sp1" candidates={CANDIDATES} canFacilitate />,
    );
    expect(screen.getByText(/Outlier at XL/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Commit · S' }));
    expect(commitMock.mock.calls[0][0]).toMatchObject({ points: 2 });
  });

  const revealed = (over: Partial<PokerSession> = {}) =>
    session({
      state: 'revealed',
      votes: [{ voter: null, value: 3, comment: 'vote note' }],
      vote_count: 1,
      ...over,
    });

  function renderCard(canFacilitate = true) {
    return render(
      <EstimationPokerCard
        scale="fibonacci"
        sprintId="sp1"
        candidates={CANDIDATES}
        canFacilitate={canFacilitate}
      />,
    );
  }

  it('commits the typed rationale, never prefilled from vote comments', () => {
    useSprintPokerMock.mockReturnValue({ sessions: [revealed()], isLoading: false, error: null });
    renderCard();
    const box = screen.getByRole<HTMLTextAreaElement>('textbox', { name: /Why this estimate/ });
    expect(box.value).toBe('');
    fireEvent.change(box, { target: { value: 'auth is new' } });
    fireEvent.click(screen.getByRole('button', { name: /Commit · 3 points/ }));
    expect(commitMock.mock.calls[0][0]).toMatchObject({ points: 3, rationale: 'auth is new' });
  });

  it('a non-facilitator gets no rationale field', () => {
    useSprintPokerMock.mockReturnValue({ sessions: [revealed()], isLoading: false, error: null });
    renderCard(false);
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('previous rationale is collapsed while voting and open once revealed', () => {
    const previous_round = {
      committed_points: 8,
      rationale: 'vendor API unknown',
      committed_at: '2026-01-01T00:00:00Z',
    };
    useSprintPokerMock.mockReturnValue({
      sessions: [session({ previous_round })],
      isLoading: false,
      error: null,
    });
    const { container, unmount } = renderCard(false);
    expect(container.querySelector('details')?.open).toBe(false);
    expect(screen.getByText(/vendor API unknown/)).toBeTruthy();
    unmount();

    useSprintPokerMock.mockReturnValue({
      sessions: [revealed({ previous_round })],
      isLoading: false,
      error: null,
    });
    const second = renderCard(false);
    expect(second.container.querySelector('details')?.open).toBe(true);
  });

  it('shows nothing about the previous round when it had no rationale', () => {
    useSprintPokerMock.mockReturnValue({
      sessions: [
        session({
          previous_round: {
            committed_points: 8,
            rationale: '',
            committed_at: '2026-01-01T00:00:00Z',
          },
        }),
      ],
      isLoading: false,
      error: null,
    });
    const { container } = renderCard();
    expect(container.querySelector('details')).toBeNull();
  });

  it('a value picked on one round is not pre-selected on the next', () => {
    useSprintPokerMock.mockReturnValue({ sessions: [revealed()], isLoading: false, error: null });
    const card = (
      <EstimationPokerCard scale="fibonacci" sprintId="sp1" candidates={CANDIDATES} canFacilitate />
    );
    const { rerender } = render(card);
    fireEvent.click(screen.getByRole('radio', { name: '8 points' }));
    expect(screen.getByRole('button', { name: /Commit · 8 points/ })).toBeTruthy();

    useSprintPokerMock.mockReturnValue({ sessions: [], isLoading: false, error: null });
    rerender(<EstimationPokerCard {...card.props} />);
    useSprintPokerMock.mockReturnValue({
      sessions: [revealed({ id: 's2' })],
      isLoading: false,
      error: null,
    });
    rerender(<EstimationPokerCard {...card.props} />);

    fireEvent.click(screen.getByRole('button', { name: /Commit · 3 points/ }));
    expect(commitMock.mock.calls[0][0]).toMatchObject({ sessionId: 's2', points: 3 });
  });
});
