/**
 * Estimation poker card (ADR-0179, issue 863) — the sprint-planning right-rail surface that
 * sizes unestimated candidates in-place: open a round, vote on a card from the project's estimation scale, reveal
 * simultaneously, discuss the outlier, and commit the agreed Task.story_points.
 *
 * Renders only when the sprint is PLANNED and there is at least one unestimated candidate
 * or a live round. The facilitator (Scrum Master / Product Owner / Admin — `canFacilitate`)
 * sees the open/reveal/commit controls; every team member votes.
 */

import { WarningIcon } from '@/components/Icons';
import { useMemo, useState } from 'react';
import type { EstimationScale } from '@/api/types';
import { formatStoryPoints, storyPointsUnit } from '@/lib/storyPoints';
import type { PokerPreviousRound, PokerSession } from '@/types';
import { outlierValue } from './pokerOutlier';
import { PokerCardRow } from './PokerCardRow';
import {
  useCancelPoker,
  useCastVote,
  useCommitPoker,
  useOpenPoker,
  useReopenPoker,
  useRevealPoker,
  useSprintPoker,
} from './usePoker';

interface Candidate {
  id: string;
  name: string;
  story_points: number | null;
}

/** Most-common revealed numeric vote (the consensus default); ties resolve to the higher
 * card so the estimate errs toward caution. Returns a voted value or null. */
function consensusDefault(session: PokerSession): number | null {
  const counts = new Map<number, number>();
  for (const v of session.votes) {
    if (typeof v.value === 'number') counts.set(v.value, (counts.get(v.value) ?? 0) + 1);
  }
  let best: number | null = null;
  let bestCount = 0;
  for (const [card, c] of [...counts].sort((a, b) => a[0] - b[0])) {
    if (c >= bestCount) {
      best = card;
      bestCount = c;
    }
  }
  return best;
}

export function EstimationPokerCard({
  sprintId,
  candidates,
  canFacilitate,
  scale,
}: {
  scale: EstimationScale;
  sprintId: string;
  candidates: Candidate[];
  canFacilitate: boolean;
}) {
  const { sessions, isLoading } = useSprintPoker(sprintId);
  const open = useOpenPoker();
  const vote = useCastVote();
  const reveal = useRevealPoker();
  const reopen = useReopenPoker();
  const commit = useCommitPoker();
  const cancel = useCancelPoker();

  const liveSession = sessions[0] ?? null;
  const unestimated = useMemo(() => candidates.filter((c) => c.story_points == null), [candidates]);
  // The next candidate to size: the first unestimated task without a live round.
  const liveTaskIds = new Set(sessions.map((s) => s.task.id));
  const nextCandidate = unestimated.find((c) => !liveTaskIds.has(c.id)) ?? null;

  // Facilitator's chosen commit value (defaults to the consensus once revealed), tied to
  // its round: the card stays mounted when the live round changes under it.
  const [choice, setChoice] = useState<{ sessionId: string; value: number | null }>({
    sessionId: '',
    value: null,
  });
  const commitChoice = liveSession && choice.sessionId === liveSession.id ? choice.value : null;

  // The facilitator's draft "why", tied to its round so it never carries to the next
  // one, and held here so a re-vote does not throw it away.
  const [draft, setDraft] = useState({ sessionId: '', text: '' });
  const rationale = liveSession && draft.sessionId === liveSession.id ? draft.text : '';

  // Hide entirely when there's nothing to do (no unestimated candidates and no live round).
  if (!liveSession && unestimated.length === 0) return null;

  return (
    <section
      aria-label="Estimation poker"
      className="rounded border border-neutral-border bg-neutral-surface-raised p-4 flex flex-col gap-3"
    >
      <h3 className="text-sm font-semibold text-neutral-text-primary">Estimation poker</h3>

      {isLoading ? (
        <div
          className="h-16 rounded bg-neutral-surface motion-safe:animate-pulse"
          role="status"
          aria-label="Loading estimation session"
          aria-busy="true"
        />
      ) : !liveSession ? (
        <IdleBody
          unestimatedCount={unestimated.length}
          canFacilitate={canFacilitate}
          nextCandidate={nextCandidate}
          starting={open.isPending}
          onStart={(taskId) => open.mutate({ sprintId, taskId })}
        />
      ) : liveSession.state === 'open' ? (
        <OpenVotingBody
          scale={scale}
          session={liveSession}
          canFacilitate={canFacilitate}
          onVote={(card) => vote.mutate({ sprintId, sessionId: liveSession.id, value: card })}
          onReveal={() => reveal.mutate({ sprintId, sessionId: liveSession.id })}
          onCancel={() => cancel.mutate({ sprintId, sessionId: liveSession.id })}
          revealDisabled={reveal.isPending || liveSession.vote_count === 0}
          cancelDisabled={cancel.isPending}
        />
      ) : (
        <RevealBody
          scale={scale}
          session={liveSession}
          canFacilitate={canFacilitate}
          commitChoice={commitChoice ?? consensusDefault(liveSession)}
          onPick={(value) => setChoice({ sessionId: liveSession.id, value })}
          rationale={rationale}
          onRationaleChange={(text) => setDraft({ sessionId: liveSession.id, text })}
          onCommit={(points) => {
            commit.mutate(
              { sprintId, sessionId: liveSession.id, points, rationale },
              { onSuccess: () => setChoice({ sessionId: '', value: null }) },
            );
          }}
          onReopen={() => reopen.mutate({ sprintId, sessionId: liveSession.id })}
          committing={commit.isPending}
        />
      )}
      {liveSession?.previous_round?.rationale && (
        <PreviousRationale
          // Remount on a state change so the default open/closed applies again.
          key={`${liveSession.id}:${liveSession.state}`}
          previous={liveSession.previous_round}
          scale={scale}
          defaultOpen={liveSession.state === 'revealed'}
        />
      )}
    </section>
  );
}

/** Why the team chose its last estimate for this item (issue 3307). Closed while voting
 *  is open, so the earlier number does not anchor anyone who has not asked for it. */
function PreviousRationale({
  previous,
  scale,
  defaultOpen,
}: {
  previous: PokerPreviousRound;
  scale: EstimationScale;
  defaultOpen: boolean;
}) {
  return (
    <details open={defaultOpen} className="text-sm text-neutral-text-secondary">
      <summary
        className="cursor-pointer min-h-6 rounded focus-visible:outline-none
          focus-visible:ring-2 focus-visible:ring-brand-primary"
      >
        Why the last estimate
      </summary>
      <p className="mt-1 whitespace-pre-wrap break-words">
        <span className="font-medium text-neutral-text-primary">
          {commitLabel(previous.committed_points, scale)}
        </span>
        {' · '}
        {previous.rationale}
      </p>
    </details>
  );
}

/** Idle state — nothing being sized right now. Shows the remaining-candidate count and,
 *  for a facilitator, the "start poker" button for the next unestimated task. */
function IdleBody({
  unestimatedCount,
  canFacilitate,
  nextCandidate,
  starting,
  onStart,
}: {
  unestimatedCount: number;
  canFacilitate: boolean;
  nextCandidate: Candidate | null;
  starting: boolean;
  onStart: (taskId: string) => void;
}) {
  return (
    <div className="flex flex-col gap-2">
      <p className="text-sm text-neutral-text-secondary">
        {unestimatedCount === 0
          ? 'All selected candidates estimated · poker idle.'
          : `${unestimatedCount} candidate${unestimatedCount === 1 ? '' : 's'} still unestimated.`}
      </p>
      {canFacilitate && nextCandidate && (
        <button
          type="button"
          onClick={() => onStart(nextCandidate.id)}
          disabled={starting}
          // not a placeholder (rule 122 scope): disabled while the request is pending
          className="self-start rounded-full bg-brand-primary text-neutral-text-inverse px-4 h-8 text-sm font-medium
            focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1
            disabled:opacity-50"
        >
          Start poker · {nextCandidate.name}
        </button>
      )}
    </div>
  );
}

/** Open-voting state — the card row plus the live vote tally, and the
 *  facilitator's Reveal / Cancel controls. */
function OpenVotingBody({
  scale,
  session,
  canFacilitate,
  onVote,
  onReveal,
  onCancel,
  revealDisabled,
  cancelDisabled,
}: {
  scale: EstimationScale;
  session: PokerSession;
  canFacilitate: boolean;
  onVote: (card: number | null) => void;
  onReveal: () => void;
  onCancel: () => void;
  revealDisabled: boolean;
  cancelDisabled: boolean;
}) {
  return (
    <div className="flex flex-col gap-3">
      <p className="text-sm text-neutral-text-primary">
        Sizing: <span className="font-medium">{session.task.name}</span>
      </p>
      <PokerCardRow
        scale={scale}
        value={session.my_vote ? session.my_vote.value : undefined}
        onSelect={onVote}
      />
      <p className="text-xs text-neutral-text-secondary tppm-mono" role="status" aria-live="polite">
        {session.vote_count} of {session.participant_count} voted
      </p>
      {canFacilitate && (
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onReveal}
            disabled={revealDisabled}
            // not a placeholder (rule 122 scope): disabled until there is a vote to reveal (boundary), or while the request is pending
            className="rounded border border-brand-primary/40 text-brand-primary bg-brand-primary/10 px-3 h-7 text-xs font-medium
              focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1
              disabled:opacity-50"
          >
            Reveal
          </button>
          <button
            type="button"
            onClick={onCancel}
            disabled={cancelDisabled}
            className="rounded border border-neutral-border text-neutral-text-secondary px-3 h-7 text-xs font-medium
              hover:bg-neutral-surface
              focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1"
          >
            Cancel
          </button>
        </div>
      )}
    </div>
  );
}

/** "M" under T-shirt, "5 points" otherwise (including off-scale values). */
function commitLabel(value: number | null, scale: EstimationScale): string {
  if (value === null) return '—';
  const text = formatStoryPoints(value, scale);
  return storyPointsUnit(value, scale) === '' ? text : `${text} points`;
}

function RevealBody({
  scale,
  session,
  canFacilitate,
  commitChoice,
  onPick,
  rationale,
  onRationaleChange,
  onCommit,
  onReopen,
  committing,
}: {
  scale: EstimationScale;
  session: PokerSession;
  canFacilitate: boolean;
  commitChoice: number | null;
  onPick: (v: number | null) => void;
  rationale: string;
  onRationaleChange: (text: string) => void;
  onCommit: (points: number) => void;
  onReopen: () => void;
  committing: boolean;
}) {
  const outlier = outlierValue(
    session.votes.map((v) => v.value),
    scale,
  );
  return (
    <div className="flex flex-col gap-3">
      <p className="text-sm text-neutral-text-primary">
        Revealed: <span className="font-medium">{session.task.name}</span>
      </p>
      <ul className="flex flex-col gap-1 list-none p-0">
        {session.votes.map((v, i) => (
          <li key={i} className="flex items-baseline gap-2 text-sm">
            <span className="tppm-mono w-8 shrink-0 text-neutral-text-primary">
              {v.value === null ? '?' : formatStoryPoints(v.value, scale)}
            </span>
            <span className="text-neutral-text-secondary">
              {v.voter?.display_name ?? 'Unknown'}
            </span>
            {v.comment && (
              <span className="text-xs text-neutral-text-secondary italic truncate">
                — {v.comment}
              </span>
            )}
          </li>
        ))}
      </ul>
      {outlier !== null && (
        <p className="text-xs text-semantic-critical italic">
          <WarningIcon aria-hidden="true" className="inline-block h-3 w-3 align-[-0.125em]" />{' '}
          Outlier at {formatStoryPoints(outlier, scale)} — worth a quick conversation before
          committing.
        </p>
      )}
      {canFacilitate ? (
        <div className="flex flex-col gap-2">
          <PokerCardRow
            scale={scale}
            value={commitChoice}
            onSelect={onPick}
            groupLabel="Agreed estimate"
          />
          <label className="flex flex-col gap-1 text-xs text-neutral-text-secondary">
            Why this estimate? (optional)
            <textarea
              value={rationale}
              onChange={(e) => onRationaleChange(e.target.value)}
              rows={2}
              maxLength={1000}
              className="rounded border border-neutral-border bg-neutral-surface px-2 py-1 text-sm
                text-neutral-text-primary focus-visible:outline-none focus-visible:ring-2
                focus-visible:ring-brand-primary"
            />
          </label>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={committing || commitChoice == null}
              onClick={() => commitChoice != null && onCommit(commitChoice)}
              // not a placeholder (rule 122 scope): disabled with no estimate chosen or while the request is pending
              className="rounded-full bg-brand-primary text-neutral-text-inverse px-4 h-8 text-sm font-medium
                focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1
                disabled:opacity-50"
            >
              {committing ? 'Committing…' : `Commit · ${commitLabel(commitChoice, scale)}`}
            </button>
            <button
              type="button"
              onClick={onReopen}
              className="rounded border border-neutral-border text-neutral-text-secondary px-3 h-8 text-sm font-medium
                hover:bg-neutral-surface
                focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1"
            >
              Re-vote
            </button>
          </div>
        </div>
      ) : (
        <p className="text-xs text-neutral-text-secondary">
          Waiting for the facilitator to commit.
        </p>
      )}
    </div>
  );
}
