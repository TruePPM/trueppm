---
title: Estimation poker
documentedFor: "0.5"
description: Size unestimated stories together during sprint planning — card voting, simultaneous reveal, outlier surfacing, and a one-click commit to story points.
---

Size the backlog where you plan it. Estimation poker is a right-rail card on the **planning**
sprint that lets a team resolve unestimated stories in-place — no tabbing out to a separate
poker app and copying numbers back by hand.

:::note[Ships in 0.5]
In the current release the deck is always Fibonacci. From 0.5 the deck will follow the
project's estimation scale.
:::

## How it works

When a planned sprint has at least one candidate without story points, the **Estimation
poker** card appears in the planning workspace.

1. **Open a round.** A facilitator — a Scrum Master, Product Owner, or project admin —
   starts poker on the next unestimated candidate.
2. **Vote.** Each team member picks a card from the project's estimation scale
   (Fibonacci, Linear, or T-shirt sizes), or "?" for unsure. Votes are **hidden** while the round is open — you see only how many people
   have voted, never who voted what, so nobody anchors on the first number called out.
3. **Reveal.** The facilitator reveals all votes at once. Every card is shown side by side.
4. **Discuss the outlier.** When the spread is wide — the highest and lowest votes differ by
   at least twice the step between cards at the median vote on the project's scale — the card
   surfaces an **outlier** prompt, the cue to ask "why are we 3 versus 13?" before settling.
   On T-shirt sizes, M against XL does not trigger it.
5. **Commit.** The facilitator commits the agreed value (defaulting to the team's
   most-common vote). Committing writes the number straight to the story's **story points**
   and closes the round, and the card advances to the next unestimated candidate.

If the team can't agree, the facilitator can **re-vote** — reopening the round keeps the
existing votes so people adjust rather than start over.

## Keeping the reason with the number

:::note[Ships in 0.5]
The commit rationale ships in 0.5.
:::

When committing, the facilitator will be able to add an optional **Why this estimate?** note
of up to 1,000 characters: the assumptions, the risk, or the reason for 8 rather than 3. The
note is stored on the committed round with its points.

The next time the same item is put to poker in the same project, the card will offer that
note under **Why the last estimate**. The web card only starts a round on an item that has no
story points, so you will see the note only after the item's points are cleared. It stays
closed while voting is open, so the earlier number does not anchor anyone, and opens after
the reveal.

Only what the facilitator types is kept. Vote comments are not copied into the note and stay
with their own round. Every project member who can read a poker round can read the note. It is
not exported with the project and is not available through the MCP server (Refs #5578).

In the API, `POST /api/v1/poker/{id}/commit/` takes an optional `rationale`. A round carries
`rationale`, and `previous_round` (`committed_points`, `rationale`, `committed_at`) for the
item's latest earlier committed round. There is no endpoint that lists past rounds: you read
the previous one by opening a new round for the item.

## Live and team-owned

Poker is a live team ceremony: everyone votes at once from their own screen, and
the room stays in sync in real time. The estimate belongs to the team — it feeds
the team's own **velocity** (how many story points the team typically finishes per
sprint), and individual votes are never aggregated into a per-person history.

## Notes

- Poker runs on a **planning** sprint, before activation, so committing an estimate sets the
  story's initial size rather than changing scope mid-sprint.
- T-shirt cards show sizes (XS to XL); the recorded value is the mapped number.
- A vote must be a card on the project's current scale. If the scale changes during a
  round, votes already cast are kept, and after the reveal the facilitator can commit
  any value the team voted, even one off the new scale.
- The committed value is the story's actual story-points value — the same number
  the [sprint backlog](/features/sprint-backlog/) and [velocity](/features/velocity/)
  read, so there's no separate re-entry step.
