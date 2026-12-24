---
title: Signal privacy
description: Govern how far each team signal — velocity, throughput rollup, and the retro pulse — may travel, on a team-owned ladder with an authorized ceiling.
documentedFor: "0.5"
---

:::note[Added in 0.3]
The **Project Settings → Signal privacy** tab was added in 0.3 (the agile team release), available since the `0.3.0-alpha.1` pre-release (Jun 28, 2026).
:::

The **Project Settings → Signal privacy** tab is where a team decides how far its own metrics may travel. Agile signals — how fast the team goes, how much it finishes, how it feels — are honest only when the team trusts they will not be turned into a management gauge behind its back. This tab puts that trust under the team's control.

Open it at **Project → Settings → Signal privacy** (`/projects/:id/settings/signal-privacy`).

## What signals are governed

:::note[Ships in 0.5]
The capacity signal and the Flow metrics row on this tab land in 0.5. In the current release the per-person list in the Capacity preflight is visible to every project member, and flow metrics can be governed only through the API.
:::

Team signals that can be gated:

- **Velocity** — the per-sprint velocity series and its forecast range.
- **Throughput rollup** — the team's per-period throughput (completed work over time).
- **Retro pulse** — the team-sentiment trend captured at retrospectives.
- **Flow metrics** *(row on this tab from 0.5)* — cycle and lead-time distributions, the cumulative flow series and weekly throughput.
- **Sprint capacity per person** *(from 0.5)* — the per-person committed and available hours in the sprint [Capacity preflight](/features/capacity-preflight/). Only the per-person list is gated; the team total stays visible, and a reader outside the audience sees a "team-private" note in place of the names. The over-capacity warnings shown when a sprint is activated follow the same rule: outside the audience they give the number of warnings, not who or how many hours.

These are the team-private *details*. Aggregate, outward-facing readings — milestone health, schedule confidence — are **not** on this tab and stay visible to everyone (see [Suppressed, not blocked](#suppressed-not-blocked) below).

## The ladder and the ceiling

Each signal travels along one **ordered ladder** of audiences:

1. **Team only**
2. **Team + Scrum Master**
3. **Team + Scrum Master + PM**
4. **Shared to program rollup**

Two values govern each signal:

- the **audience** — how far the signal currently travels, and
- the **ceiling** — the highest audience the team has authorized.

The audience can move freely *up to* the ceiling; it can never exceed it. The split exists so the day-to-day visibility choice (where the Scrum Master sets the audience) is separate from the deliberate trust decision (where the team raises how far the signal is *allowed* to go).

A signal set to **Shared to program rollup** opts that signal into a cross-team program rollup. The rollup that consumes shared signals is an enterprise feature; on its own this setting simply marks the signal as eligible to be shared upward.

## Who can change what

| Action | Who |
|--------|-----|
| View the tab and the "Who sees what" matrix | Any project member (read-only) |
| Move a signal's **audience** within the ceiling | **Scrum Master** or project **Admin** |
| **Lower** a ceiling | Scrum Master or project Admin |
| **Propose raising** a ceiling | Scrum Master or project Admin — the team then ratifies (see below) |
| **Vote** on a raise proposal | Any team member |
| **Withdraw** a raise proposal | The proposer (Member or above), Scrum Master, or project Admin |

The Scrum Master facet works regardless of project role, so a Scrum Master can withdraw any proposal even if their project role is Viewer. A proposer who has since been demoted to Viewer, and no longer holds the facet, can no longer withdraw their own proposal.

:::note[Ships in 0.5]
The Member-or-above requirement on the proposer's Withdraw ships in 0.5. In the current release, a proposer can withdraw their own proposal even after being demoted to Viewer.
:::

Everyone else sees the tab read-only. They can see the current audience and ceiling for each signal; they just cannot change them. The API enforces the same gate server-side regardless of what the UI shows, and a non-member can never read a team signal.

### Moving the audience

Within the authorized ceiling, the Scrum Master moves a signal's audience up or down freely — no confirmation, no audit ceremony. This is the routine "open the velocity chart to the PM this sprint, pull it back next sprint" choice, and it stays lightweight on purpose.

### Raising the ceiling is a team act

**Lowering a ceiling is always allowed** — a team can always decide a signal should travel less far, with no friction.

**Raising a ceiling is a team decision, not one person's.** Letting a signal travel *further* than the team has previously authorized is a trust decision the team owns. A facilitator or Admin can *propose* a raise, but it does not take effect until the team **ratifies** it — a strict majority of the team's members must approve. A lone facilitator, or a PM, can never widen a team signal's exposure alone.

While a proposal is open, any team member can approve or reject it, and the proposal together with every vote is a **team-readable audit trail**: who proposed the raise, who voted, and how it resolved. A proposal that is not ratified within 72 hours simply expires with the ceiling unchanged — silence is never read as consent to share more widely. Lowering the ceiling while a raise is pending supersedes the proposal, so a tightened baseline always wins.

There is deliberately **no management override**: nobody outside the team — not a PM, not the PMO — can raise a ceiling or bypass the vote. That is the whole point of the model.

### Who counts toward the majority

The majority is measured against the team's **current** members — the people on the project's team who still have access to the project. Two consequences are worth knowing before you read a tally:

- **Someone who leaves the project stops counting**, both toward the majority and toward the number of approvals needed. A team of six that loses two needs the majority of four, not of six. The bar recalculates on every read, so a proposal never gets stranded above a threshold that the people still present cannot reach.
- **A project Admin or PM who is not on the team has no vote at all**, and never counted toward the majority. Being able to manage the project is not the same as being able to decide what the team shares about itself.

If a member votes and then leaves the project, their vote stops counting at the same moment their seat does — so a raise is never ratified on the strength of someone who is no longer there. The vote itself is kept in the audit trail, and it comes back if they rejoin. A raise that has **already** been ratified stays ratified: a later departure does not undo a decision the team made while everyone was present. To take a signal back, lower the ceiling, which anyone with the Scrum Master facet or the Project Manager role or above can do immediately.

:::note[Ships in 0.5]
The frozen tally on a resolved proposal, and the note about votes that are not counted, ship in 0.5. In the current release a resolved proposal's counts are recalculated against today's team.
:::

While a proposal is open, the vote control will say when a cast vote is left out, for example "1 vote not counted: the voter is no longer on the team." Once a proposal is resolved (ratified, rejected, expired, withdrawn or superseded), its counts and threshold will be frozen as they stood at that moment, so the decision history keeps matching the outcome after the team changes. Proposals resolved before 0.5 have no stored tally and will still be counted against the current team.

## One-click ratchet

The Scrum Master can pull **every** signal back to **Team only** in one action — the **"Make everything team-only"** button. It is the fast path for "we want to talk freely this retro" or "stop sharing now, sort it out later." Because lowering is always allowed, this needs no special authorization, and the team can re-open signals afterward up to their existing ceilings.

## Suppressed, not blocked

Gating a signal **suppresses** the team-private detail; it does not blank out the project. When a signal is set to **Team only**:

- **Milestone health and schedule confidence stay visible to everyone** — the aggregate readings the rest of the project depends on are never hidden.
- Only the team-private detail is gated — the **velocity series**, the **pulse trend** and the **per-person capacity list** — and only for people above the current audience.

A PM who is outside a signal's audience still sees that the schedule is on track; they just do not see the team's raw velocity numbers behind it. The signal is suppressed for them, not the whole view.

## The "Who sees what" matrix

A read-only **matrix view** on the tab lays out, at a glance, every signal against every audience tier — which signals each role can currently see, and where each signal's ceiling sits. It is visible to any project member so the whole team can confirm exactly how far each signal travels without having to interpret per-signal settings one by one.

## Where this appears

The Signal privacy tab is shown on **agile** and **hybrid** projects. It is **hidden on Waterfall** projects, where these team signals do not apply — consistent with how the [methodology preset](/features/methodology-preset/) hides tabs that do not fit the project's planning model.

## Related ADRs

- [ADR-0104](/architecture/decisions/) — Signal privacy: the team-owned visibility ladder with an authorized ceiling; Amendment A adds team ratification for raising a ceiling

## Related

- [Project team & agile roles](/features/settings/project-team/) — who holds the Scrum Master facet that can govern signals
- [Velocity panel](/features/velocity/) — the velocity signal this tab governs
- [Retrospective](/features/retrospective/) — where the retro pulse is captured
- [Project methodology preset](/features/methodology-preset/) — which tabs appear per planning model
