#!/usr/bin/env python3
"""Generate the remaining bundled sample seeds (#617/#618/#619).

Developer tool (not run at runtime). Emits three committed, schema-validated
JSON seeds alongside Atlas (#620):

- Aurora Mobile App — agile-only (sprints, velocity, board; no CPM/estimates).
- Bayside Civic Center — waterfall-only (CPM, all 4 dep types, three-point
  estimates, a baseline, a resource calendar, a risk register).
- Helios CRM Replacement — hybrid-small (a completed waterfall planning phase +
  an agile build phase, with a cross-phase dependency).

    python scripts/seeds/build_samples.py
"""

from __future__ import annotations

import json
import sys
from pathlib import Path


# Kanban board configuration (#3093). ``board_columns`` used to be a list of
# label strings that the importer ignored; it now mirrors BoardColumnConfig,
# which is keyed on the canonical status a label list cannot carry. Labels stay
# the team's own vocabulary — the status underneath is what every downstream
# reader (burndown, WIP, velocity) uses.
def board_columns(
    *,
    labels: dict[str, str] | None = None,
    wip: dict[str, int] | None = None,
    lanes: dict[str, list[dict[str, object]]] | None = None,
) -> list[dict[str, object]]:
    """Build a full five-status board config, overriding labels/WIP/lanes by status."""
    defaults = {
        "BACKLOG": "Backlog",
        "NOT_STARTED": "To Do",
        "IN_PROGRESS": "In Progress",
        "REVIEW": "In Review",
        "COMPLETE": "Done",
    }
    labels = labels or {}
    wip = wip or {}
    lanes = lanes or {}
    out: list[dict[str, object]] = []
    for status, default_label in defaults.items():
        column: dict[str, object] = {
            "status": status,
            "label": labels.get(status, default_label),
            "visible": True,
        }
        if status in wip:
            column["wip_limit"] = wip[status]
        if status in lanes:
            column["lanes"] = lanes[status]
        out.append(column)
    return out


# Anchor-relative dates (ADR-0114, seed v2). Dates are emitted as offsets from
# the import-day anchor "A" so each demo always reads as a program in flight; the
# event-replay importer replays the authored event timeline (and synthesizes the
# unauthored fill) so the backdated history — status moves, reassignments,
# comments, burndown, velocity — reads up to "today". A per-sample anchor places
# "today" so the *active* work straddles it: completed sprints/phases sit in the
# recent past, the in-flight sprint/phase brackets today, and planned work is
# ahead. A sample whose "active" sprint resolves entirely into the past reads as
# a museum piece, not a live program — the anchor is tuned to avoid that (#1253).
ANCHOR_OFFSET = 90


def d(offset: int, anchor: int = ANCHOR_OFFSET) -> str:
    return f"A{offset - anchor:+d}"


def ts(
    offset: int, hour: int = 10, minute: int = 0, anchor: int = ANCHOR_OFFSET
) -> str:
    """An anchor-relative event timestamp (``A±NTHH:MM``); never weekend-snapped.

    Keep ``offset <= anchor`` so a beat never lands in the future relative to the
    import-day "today" — backdated history only, never forward-dated.
    """
    return f"{d(offset, anchor)}T{hour:02d}:{minute:02d}"


def _ev(
    at: str, action: str, target: str = "", actor: str = "", **extra: object
) -> dict:
    """One timeline event. ``target`` qualifies what is mutated; ``actor`` is the
    account slug whose name the backdated history row is attributed to."""
    event: dict = {"at": at, "action": action}
    if target:
        event["target"] = target
    if actor:
        event["actor"] = actor
    event.update(extra)
    return event


def three_point(ml: int) -> dict:
    return {
        "optimistic": max(1, round(ml * 0.7)),
        "most_likely": ml,
        "pessimistic": round(ml * 1.9),
    }


def _accounts(rows: list[tuple[str, str, str]]) -> list[dict]:
    # rows: (slug, display, role). Usernames are namespaced so loading a demo
    # never reuses a real account sharing a common first name.
    return [
        {
            "slug": s,
            "username": f"{ns}-{s}",
            "display_name": dn,
            "email": f"{s}@{ns}.example",
            "role": r,
        }
        for ns, (s, dn, r) in ((ns, row) for ns, row in rows)
    ]


# ---------------------------------------------------------------------------
# #617 Aurora Mobile App — agile-only
# ---------------------------------------------------------------------------


def _aurora_sprints(
    states: list[str],
    committed: list,
    completed: list,
    capacity: list[int],
    goals: list[str],
    date_fn,
) -> list[dict]:
    """Aurora's sprint dicts; point aggregates are omitted when unset.

    Capacity is per-sprint rather than a constant. A team's capacity moves with
    leave, holidays and ramp-up, and a flat number makes every velocity change
    look like a performance change — which is the opposite of what a sprint
    review is for (#3096).
    """
    sprints = []
    for i, (state, com, vel) in enumerate(zip(states, committed, completed)):
        sp = {
            "slug": f"au-sprint-{i + 1}",
            "name": f"Sprint {i + 1}",
            "goal": goals[i],
            "state": state,
            "start_date": date_fn(i * 14),
            "finish_date": date_fn(i * 14 + 13),
            "capacity_points": capacity[i],
        }
        if com is not None:
            sp["committed_points"] = com
        if vel is not None:
            sp["completed_points"] = vel
        sprints.append(sp)
    return sprints


def _aurora_epic_story_tasks(
    epics: list,
    states: list[str],
    points: list[int],
    overrides: dict[str, dict[str, object]],
    story_labels: dict[str, list[str]],
    devs: list[str],
    wbs: dict[str, str],
    descoped: frozenset[str] = frozenset(),
    day_zero_points: dict[str, int] | None = None,
) -> list[dict]:
    """Epic grouping nodes plus their stories; ``wbs`` is filled name -> wbs_path.

    A global story index (identical to the old flat index) drives the sprint /
    point / assignee placement so the authored event timeline still lands on the
    right work regardless of how the epic grouping is sliced.
    """
    tasks: list[dict] = []
    story_idx = 0
    for e_idx, (epic_name, feats) in enumerate(epics, start=1):
        epic_wbs = str(e_idx)
        tasks.append(
            {
                "wbs_path": epic_wbs,
                "name": epic_name,
                "type": "epic",
                "delivery_mode": "scrum",
                "governance_class": "flow",
            }
        )
        for s_idx, name in enumerate(feats, start=1):
            sprint_idx = story_idx % 5
            state = states[sprint_idx]
            status = {
                "COMPLETED": "COMPLETE",
                "ACTIVE": "IN_PROGRESS",
                "PLANNED": "BACKLOG",
            }[state]
            story_wbs = f"{e_idx}.{s_idx}"
            wbs[name] = story_wbs
            story = {
                "wbs_path": story_wbs,
                "name": name,
                "type": "story",
                "status": status,
                "percent_complete": {
                    "COMPLETE": 100.0,
                    "IN_PROGRESS": 50.0,
                    "BACKLOG": 0.0,
                }[status],
                "story_points": points[story_idx % len(points)],
                "parent_epic": epic_wbs,
                # Spread each sprint's stories across the whole team rather than
                # one dev per sprint (story_idx // 4 advances once per sprint-row,
                # so the four devs round-robin *within* every sprint). The event
                # timeline then reassigns a few of these as the program plays out.
                "assignee": devs[(story_idx // len(devs)) % len(devs)],
                "sprint": f"au-sprint-{sprint_idx + 1}",
                "delivery_mode": "scrum",
                "governance_class": "flow",
                "dor": "ready" if state != "PLANNED" else "idea",
            }
            if name in descoped:
                # Descoped by the Sprint 3 pivot: back to the backlog, out of its
                # sprint entirely. Leaving the `sprint` key set would keep the
                # story counted in that sprint's membership, so the velocity dip
                # the pivot caused would not actually show up anywhere.
                story["status"] = "BACKLOG"
                story["percent_complete"] = 0.0
                story["dor"] = "refine"
                story.pop("sprint", None)
            # Recorded BEFORE overrides, so the sprint-zero baseline holds the
            # points the team planned with rather than the ones they later
            # re-pointed to — otherwise every baseline row matches the current
            # plan and the variance view is a column of zeroes.
            if day_zero_points is not None:
                day_zero_points[name] = points[story_idx % len(points)]
            story.update(overrides.get(name, {}))
            if name in story_labels:
                story["labels"] = story_labels[name]
            tasks.append(story)
            story_idx += 1
    return tasks


def _aurora_backlog_tasks(wbs: dict[str, str]) -> list[dict]:
    """A real unassigned backlog (#1784): stories refined under their epics but
    committed to no sprint and owned by nobody yet, so the Backlog view has
    actual intake to groom instead of rendering empty. ``wbs`` is filled with
    each backlog story's name -> wbs_path."""
    tasks: list[dict] = []
    # The first two carry `sprint`: they are the scope folded forward out of the
    # cancelled Sprint 6, so the PLANNED sprint is not an empty container. The
    # rest stay unowned and uncommitted — a backlog with nothing loose in it is
    # not a backlog.
    for epic_wbs, slot, name, pts, dor, sprint_slug in [
        ("1", 6, "App shortcuts", 3, "refine", "au-sprint-7"),
        ("2", 6, "Contact import", 5, "refine", "au-sprint-7"),
        ("3", 6, "Video capture", 8, "idea", None),
        ("5", 6, "Promo codes", 3, "idea", None),
        ("6", 6, "Sound design", 2, "idea", None),
    ]:
        story_wbs = f"{epic_wbs}.{slot}"
        wbs[name] = story_wbs
        tasks.append(
            {
                "wbs_path": story_wbs,
                "name": name,
                "type": "story",
                "status": "BACKLOG",
                "percent_complete": 0.0,
                "story_points": pts,
                "parent_epic": epic_wbs,
                "delivery_mode": "scrum",
                "governance_class": "flow",
                "dor": dor,
            }
        )
        if sprint_slug:
            tasks[-1]["sprint"] = sprint_slug
    return tasks


def _build_aurora_v20() -> dict:
    ns = "aurora"
    people = [
        ("priya", "Priya Nair", "OWNER"),
        ("sam", "Sam Okafor", "ADMIN"),
        ("raj", "Raj Mehta", "SCHEDULER"),
        ("mei", "Mei Tanaka", "MEMBER"),
        ("diego", "Diego Santos", "MEMBER"),
        ("nadia", "Nadia Hassan", "MEMBER"),
        ("tom", "Tom Becker", "MEMBER"),
        ("clara", "Clara Mendes", "MEMBER"),
        ("ada", "Ada Boyega", "VIEWER"),
    ]
    devs = ["mei", "diego", "nadia", "tom"]

    # Categorical label palette (ADR-0400) + attachments by story name.
    labels_catalog = [
        {"slug": "must-have", "name": "Must-have", "color": "rose", "position": 0},
        {"slug": "growth", "name": "Growth", "color": "green", "position": 1},
        {"slug": "polish", "name": "Polish", "color": "teal", "position": 2},
        {"slug": "a11y", "name": "Accessibility", "color": "blue", "position": 3},
    ]
    story_labels = {
        "Biometric login": ["must-have"],
        "Push notifications": ["must-have"],
        "Offline cache": ["must-have"],
        "Payment sheet": ["growth"],
        "Referral program": ["growth"],
        "Accessibility pass": ["a11y"],
        "Dark mode": ["polish"],
        "Haptics": ["polish"],
        "Widget gallery": ["polish"],
    }

    # Anchor placed inside the active sprint (#1253). Four completed sprints sit
    # in the recent past, Sprint 5 brackets "today", and two sit ahead. 14-day
    # sprints, so Sprint 5 starts on day 56 and "today" at day 63 lands a week in.
    #
    # Four *closed* sprints is the point, not padding: a velocity dip and its
    # recovery cannot both be read off a chart with two closed sprints on it,
    # and the pivot this pack exists to show is only legible as a dip that the
    # team then climbs out of (#3096).
    anchor = 63

    def D(offset: int) -> str:
        return d(offset, anchor)

    def T(offset: int, hour: int = 10, minute: int = 0) -> str:
        return ts(offset, hour, minute, anchor)

    states = [
        "COMPLETED",
        "COMPLETED",
        "COMPLETED",
        "COMPLETED",
        "ACTIVE",
        "CANCELLED",
        "PLANNED",
    ]
    # Capacity is not a constant. Sprint 3 runs short with Nadia on leave, Sprint 4
    # with a new joiner still ramping, and Sprint 6 lands on a holiday week — which
    # is why Sprint 6 was cancelled outright rather than run at a quarter strength
    # (see the sprint.close/cancel narration in the events below).
    capacity = [28, 28, 24, 26, 30, 8, 30]
    goals = [
        "Ship a usable first run: onboarding, media upload and localization.",
        "Make the app dependable — push, search, maps and the accessibility pass.",
        "Land the monetization increment end to end.",
        "Rebuild the run rate on core polish after the re-plan.",
        "Close out first-run quality: biometrics, settings sync and crash reporting.",
        "Ship the ratings prompt and the empty-state pass.",
        "Sprint 6's folded-forward scope plus the promoted spike work.",
    ]

    # The backlog is grouped into epics so the board and timeline read as themed
    # initiatives, not a flat 30-story list — the epic → story hierarchy an agile
    # team actually plans in (#617). Stories keep their original order, so a global
    # story index (identical to the old flat index) still drives sprint / point /
    # assignee placement and the authored event timeline below lands on the right
    # work. Epics are grouping nodes only — excluded from velocity and CPM.
    epics = [
        (
            "Core app experience",
            [
                "Onboarding flow",
                "Push notifications",
                "Offline cache",
                "Dark mode",
                "Biometric login",
            ],
        ),
        (
            "Profile & social",
            ["Profile editor", "Search", "Share sheet", "In-app chat", "Settings sync"],
        ),
        (
            "Media & navigation",
            [
                "Photo upload",
                "Map view",
                "Calendar widget",
                "Deep links",
                "Crash reporting",
            ],
        ),
        (
            "Platform polish",
            [
                "Localization",
                "Accessibility pass",
                "Tablet layout",
                "Widget gallery",
                "App rating prompt",
            ],
        ),
        (
            "Growth & monetization",
            [
                "Referral program",
                "Payment sheet",
                "Receipt export",
                "Activity feed",
                "Bookmark sync",
            ],
        ),
        (
            "Delight & interactions",
            [
                "Voice search",
                "Haptics",
                "Pull-to-refresh",
                "Skeleton loaders",
                "Empty states",
            ],
        ),
    ]
    # The Sprint 3 pivot. Beta feedback said the monetization bet was premature,
    # so the unshipped half of the "Growth & monetization" epic went back to the
    # backlog mid-sprint. Referral program and Payment sheet had already shipped
    # in Sprints 1 and 2 and stay shipped — a pivot that retroactively unships
    # delivered work is not a pivot, it is a rewrite of history.
    descoped = frozenset({"Receipt export", "Activity feed", "Bookmark sync"})

    # Final-state overrides by story name (#1784), applied on top of the formula
    # placement. Sprint aggregates are derived from actual membership further
    # down, so these only have to describe the board — the numbers follow.
    overrides: dict[str, dict[str, object]] = {
        # Carried out of Sprint 1 into Sprint 2 (sprint membership is final; the
        # carry itself is narrated in the events).
        "Profile editor": {"sprint": "au-sprint-2"},
        # Sprint 2 rebalance so the commitment fits the 28-point capacity.
        "Map view": {"story_points": 5},
        # Re-planned out of the gutted Sprint 3 and into the current sprint.
        "Share sheet": {
            "sprint": "au-sprint-5",
            "status": "IN_PROGRESS",
            "percent_complete": 30.0,
            "story_points": 3,
            "remaining_points": 2,
        },
        "Pull-to-refresh": {
            "sprint": "au-sprint-5",
            "status": "NOT_STARTED",
            "percent_complete": 0.0,
            "story_points": 3,
        },
        # Sprint 5 (ACTIVE) reads as a mid-flight board: a story done, one in
        # review, ragged in-progress percentages, and untouched work.
        "Biometric login": {"status": "COMPLETE", "percent_complete": 100.0},
        "Settings sync": {"percent_complete": 40.0, "remaining_points": 1},
        "Crash reporting": {
            "status": "REVIEW",
            "percent_complete": 80.0,
            "remaining_points": 1,
        },
        "App rating prompt": {
            "status": "NOT_STARTED",
            "percent_complete": 0.0,
            "story_points": 2,
        },
        "Empty states": {"percent_complete": 60.0, "remaining_points": 2},
    }
    # Story name -> wbs_path, so the event/risk authoring below references a story
    # by name and stays correct regardless of how the epic grouping is sliced.
    wbs: dict[str, str] = {}
    points = [2, 3, 5, 8, 3, 5, 2, 8]
    day_zero_points: dict[str, int] = {}
    tasks: list[dict] = _aurora_epic_story_tasks(
        epics,
        states,
        points,
        overrides,
        story_labels,
        devs,
        wbs,
        descoped,
        day_zero_points,
    )
    tasks.extend(_aurora_backlog_tasks(wbs))

    # Sprint aggregates are DERIVED from the stories that actually sit in each
    # sprint, never hand-authored. test_sprint_points_reconcile_with_member_stories
    # requires completed_points to equal the member COMPLETE points exactly and
    # committed_points to stay within capacity, and hand-tuned constants drift out
    # of agreement with the board the moment a story is re-pointed or re-placed.
    def _members(slug: str) -> list[dict]:
        return [t for t in tasks if t.get("sprint") == slug]

    def _pts(rows: list[dict], complete_only: bool = False) -> int:
        return sum(
            t.get("story_points") or 0
            for t in rows
            if not complete_only or t.get("status") == "COMPLETE"
        )

    descoped_points = _pts([t for t in tasks if t["name"] in descoped])
    # What each closed sprint committed *over* what it delivered: Sprint 1 carried
    # Profile editor out, and Sprint 3 committed the whole monetization increment
    # that the pivot then took away.
    over_commitment = {0: 5, 2: descoped_points}
    committed: list[int | None] = []
    completed: list[int | None] = []
    for i, state in enumerate(states):
        members = _members(f"au-sprint-{i + 1}")
        if state == "COMPLETED":
            done = _pts(members, complete_only=True)
            completed.append(done)
            committed.append(done + over_commitment.get(i, 0))
        elif state == "ACTIVE":
            completed.append(None)
            committed.append(_pts(members))
        else:
            completed.append(None)
            committed.append(None)
        assert committed[i] is None or committed[i] <= capacity[i], (
            f"au-sprint-{i + 1}: committed {committed[i]} over capacity {capacity[i]}"
        )
    sprints = _aurora_sprints(states, committed, completed, capacity, goals, D)
    # Sprint 6 was cancelled rather than run; the reason belongs on the sprint.
    sprints[5]["notes"] = (
        "Cancelled at Sprint 5 planning. The holiday week left 8 points of "
        "capacity against a 30-point cadence, so the scope was folded forward "
        "into Sprint 7 rather than run a token sprint."
    )

    # Informational task-to-task relations (ADR-0455): non-scheduling "see also"
    # cross-references. Authored by story name (resolved to wbs) and attached to
    # the built task dicts. Kept few and meaningful.
    aurora_links = {
        "In-app chat": [
            {
                "target": wbs["Push notifications"],
                "link_type": "relates_to",
                "note": "Rides the same third-party messaging API as push — the "
                "vendor-instability risk spans both.",
            }
        ],
        "Referral program": [
            {
                "target": wbs["Payment sheet"],
                "link_type": "relates_to",
                "note": "Referral rewards settle through the payment sheet — align the flows.",
            }
        ],
    }
    _by_name = {t["name"]: t for t in tasks if "name" in t}
    for _src_name, _links in aurora_links.items():
        if _src_name in _by_name:
            _by_name[_src_name]["links"] = _links

    # --- event timeline ----------------------------------------------------
    # Authored beats layer the human story on top of the synthesizer's status
    # fill: dated reassignments, review rework, standup comments, a mid-sprint
    # scope injection, sprint goal verdicts, and risk-status lifecycles. Targets
    # are project-qualified (``task:aurora:<wbs>``). Offsets stay <= the anchor
    # (35) so nothing is forward-dated.
    def task(path: str) -> str:
        return f"task:aurora:{path}"

    def sprint(slug: str) -> str:
        return f"sprint:aurora:{slug}"

    # retro.promote matches a retro action item by exact body text, so the
    # promoted item's wording lives in one place.
    promoted_action = (
        "Spike unfamiliar integrations before committing them — the biometric "
        "work stalled two days on the secure-enclave path."
    )
    pivot_action = (
        "Validate demand with the beta cohort before committing a whole "
        "increment to it — three monetization stories went back to the backlog "
        "after we had already planned around them."
    )

    events: list[dict] = [
        # Sprint 1 — activate, run, and close with an honest "partially met".
        _ev(T(0, 9, 0), "sprint.activate", sprint("au-sprint-1"), "sam"),
        # Hero: Onboarding flow (wbs 1, Mei) takes a non-linear path the linear
        # synthesizer can't produce — built, reviewed, bounced for a real defect,
        # reworked, re-reviewed, shipped. Tom reviews without taking ownership.
        _ev(
            T(1, 9, 30),
            "task.comment",
            task(wbs["Onboarding flow"]),
            "mei",
            body="Starting onboarding — carousel plus the first-run empty state.",
        ),
        _ev(
            T(2, 10, 0),
            "task.status",
            task(wbs["Onboarding flow"]),
            "mei",
            to="IN_PROGRESS",
        ),
        _ev(
            T(5, 15, 0),
            "task.comment",
            task(wbs["Onboarding flow"]),
            "mei",
            body="PR up for review (!142). First-run flow is feature-complete.",
        ),
        _ev(
            T(5, 15, 30),
            "task.status",
            task(wbs["Onboarding flow"]),
            "mei",
            to="REVIEW",
        ),
        _ev(
            T(6, 11, 0),
            "task.comment",
            task(wbs["Onboarding flow"]),
            "tom",
            body="Review: the skip button doesn't persist the 'seen' flag on a cold "
            "start, so onboarding re-shows. Sending it back. @aurora-mei",
        ),
        _ev(
            T(6, 11, 30),
            "task.status",
            task(wbs["Onboarding flow"]),
            "tom",
            to="IN_PROGRESS",
        ),
        _ev(
            T(8, 14, 0),
            "task.comment",
            task(wbs["Onboarding flow"]),
            "mei",
            body="Fixed — onboarding-complete now persists to secure storage. "
            "Re-requesting review.",
        ),
        _ev(
            T(8, 14, 30),
            "task.status",
            task(wbs["Onboarding flow"]),
            "mei",
            to="REVIEW",
        ),
        _ev(
            T(9, 16, 0),
            "task.comment",
            task(wbs["Onboarding flow"]),
            "tom",
            body="QA pass on iOS and Android. Merging.",
        ),
        _ev(
            T(9, 16, 30),
            "task.status",
            task(wbs["Onboarding flow"]),
            "tom",
            to="COMPLETE",
        ),
        # Reassignment: Biometric login (wbs 5) started with Diego, but the
        # secure-enclave expertise sits with Mei — the key-person risk in action.
        _ev(
            T(2, 9, 0),
            "task.comment",
            task(wbs["Biometric login"]),
            "diego",
            body="Spiking biometric auth; the secure-enclave path is unfamiliar to me.",
        ),
        _ev(
            T(4, 13, 0),
            "task.comment",
            task(wbs["Biometric login"]),
            "priya",
            body="Biometric know-how is concentrated in Mei — @aurora-mei reassigning "
            "so we don't bottleneck a launch-critical story on a single spike.",
        ),
        _ev(
            T(4, 13, 5),
            "task.assign",
            task(wbs["Biometric login"]),
            "priya",
            assignee="mei",
        ),
        _ev(
            T(4, 13, 15),
            "risk.note",
            "risk:key-person",
            "priya",
            body="This is the risk showing up in real time — Diego's spike "
            "stalled on the secure-enclave path and the story moved to "
            "Mei, the only other engineer who has done biometric work "
            "here. Accepting the concentration for launch; pairing Diego "
            "with Mei on the next biometric story is the actual fix, and "
            "it's backlogged for after 1.0.",
        ),
        _ev(
            T(7, 10, 0),
            "task.comment",
            task(wbs["Biometric login"]),
            "mei",
            body="Took over biometrics — Face ID and fingerprint enrolled behind a flag.",
        ),
        # Sprint 1 closes PARTIAL: Profile editor (5 pts, Diego, finishing in
        # Sprint 2) misses the boundary — the shortfall behind 20-of-25.
        _ev(
            T(13, 16, 0),
            "task.comment",
            task(wbs["Profile editor"]),
            "diego",
            body="The avatar cropper is still fighting me — this won't clear "
            "review before the boundary. Carrying it into Sprint 2.",
        ),
        _ev(
            T(13, 17, 0),
            "sprint.close",
            sprint("au-sprint-1"),
            "sam",
            goal_outcome="PARTIAL",
        ),
        # Retro after the PARTIAL close: one action about the carryover, one the
        # team later promotes into a real backlog story (the retro -> task loop).
        _ev(
            T(13, 17, 30),
            "retro.action",
            sprint("au-sprint-1"),
            "sam",
            assignee="sam",
            points=1,
            body="Right-size sprint commitments to recent velocity — Profile "
            "editor carried after we committed 26 against a 21-point run rate.",
        ),
        _ev(
            T(13, 17, 40),
            "retro.action",
            sprint("au-sprint-1"),
            "sam",
            assignee="mei",
            points=3,
            notes="Sprint 1 closed PARTIAL. Two things drove it: we "
            "committed 26 points against a 21-point run rate with no "
            "discount for a first sprint, and the biometric-auth spike "
            "stalled two days on a secure-enclave path Diego hadn't "
            "touched before. Right-sizing commitments and spiking "
            "unfamiliar integrations ahead of commitment are the two "
            "changes going into Sprint 2.",
            body=promoted_action,
        ),
        _ev(
            T(14, 10, 0),
            "retro.promote",
            sprint("au-sprint-1"),
            "priya",
            body=promoted_action,
        ),
        # Sprint 2 — vendor outage and a coverage reassignment while Mei is out.
        _ev(T(14, 9, 0), "sprint.activate", sprint("au-sprint-2"), "sam"),
        _ev(
            T(16, 9, 0),
            "task.comment",
            task(wbs["Push notifications"]),
            "mei",
            body="Push vendor had an overnight outage — integration tests are flaky. "
            "Watching their status page before I trust the happy path.",
        ),
        _ev(
            T(16, 11, 45),
            "risk.note",
            "risk:external-api",
            "sam",
            body="Vendor had another overnight outage — on top of the two "
            "already logged this quarter. Mei's watching their status page "
            "before trusting the happy path. Raising to mitigating; the "
            "retry-with-backoff work below is the actual mitigation.",
        ),
        _ev(T(16, 12, 0), "risk.status", "risk:external-api", "sam", to="MITIGATING"),
        _ev(
            T(19, 10, 0),
            "task.comment",
            task(wbs["Push notifications"]),
            "sam",
            body="Mei is out for two days — @aurora-nadia to cover push notifications "
            "so the increment goal holds.",
        ),
        _ev(
            T(19, 10, 5),
            "task.assign",
            task(wbs["Push notifications"]),
            "sam",
            assignee="nadia",
        ),
        _ev(
            T(23, 14, 0),
            "task.comment",
            task(wbs["Push notifications"]),
            "nadia",
            body="Vendor is back; added retry with backoff so a future outage degrades "
            "gracefully instead of failing sends. Handing back to Mei.",
        ),
        _ev(
            T(23, 14, 5),
            "task.assign",
            task(wbs["Push notifications"]),
            "nadia",
            assignee="mei",
        ),
        # Store-review risk resolves over the sprint as the checklist lands.
        _ev(T(15, 11, 0), "risk.status", "risk:store-review", "sam", to="MITIGATING"),
        _ev(
            T(26, 15, 45),
            "risk.note",
            "risk:store-review",
            "sam",
            body="Pre-review checklist caught the two things that sank our "
            "last submission — the missing privacy-nutrition labels and an "
            "undeclared background-location entitlement. First submission "
            "with the checklist applied was approved on the first pass. "
            "Closing this out.",
        ),
        _ev(T(26, 16, 0), "risk.status", "risk:store-review", "sam", to="RESOLVED"),
        _ev(
            T(27, 17, 0),
            "sprint.close",
            sprint("au-sprint-2"),
            "sam",
            goal_outcome="MET",
        ),
        # --- Sprint 3: the pivot -------------------------------------------
        # The sprint this pack exists for. The team commits the monetization
        # increment, the beta cohort says it is premature, and three stories go
        # back to the backlog mid-sprint — so the sprint closes MISSED with a
        # velocity of 11 against a run rate of 27, and the next sprint has to
        # climb back out. The dip is not a number typed into the fixture: the
        # stories genuinely leave the sprint, and the aggregate follows.
        _ev(T(28, 9, 0), "sprint.activate", sprint("au-sprint-3"), "sam"),
        _ev(
            T(29, 9, 30),
            "task.comment",
            task(wbs["Offline cache"]),
            "mei",
            body="Cache invalidation strategy settled — wiring the sync journal now.",
        ),
        _ev(
            T(32, 11, 0),
            "task.comment",
            task(wbs["Receipt export"]),
            "priya",
            body="Beta cohort numbers are in and they are not good — 4% of the "
            "group opened the paywall at all, and nobody completed a purchase. "
            "Holding receipt export until we understand why.",
        ),
        _ev(
            T(33, 10, 0),
            "task.comment",
            task(wbs["Activity feed"]),
            "priya",
            body="Same call on the rest of the monetization slice. We are pulling "
            "receipt export, activity feed and bookmark sync back to the backlog "
            "rather than finish building on a bet the beta just disproved.",
        ),
        _ev(
            T(33, 10, 30),
            "task.status",
            task(wbs["Receipt export"]),
            "priya",
            to="BACKLOG",
        ),
        _ev(
            T(33, 10, 35),
            "task.status",
            task(wbs["Activity feed"]),
            "priya",
            to="BACKLOG",
        ),
        _ev(
            T(33, 10, 40),
            "task.status",
            task(wbs["Bookmark sync"]),
            "priya",
            to="BACKLOG",
        ),
        _ev(
            T(33, 14, 0),
            "task.comment",
            task(wbs["Share sheet"]),
            "sam",
            body="With the monetization work pulled there is no way to refill the "
            "sprint this late. Share sheet and pull-to-refresh move to the "
            "re-plan rather than get half-started here.",
        ),
        _ev(
            T(33, 14, 30),
            "risk.note",
            "risk:scope-creep",
            "priya",
            body="The monetization descope above is this risk, not a "
            "separate problem — three 'must-have' stories arrived "
            "mid-sprint after the beta data said otherwise, and we pulled "
            "them rather than protect the original plan. Raising to "
            "mitigating; re-planning from the surviving backlog is the "
            "retro action below.",
        ),
        _ev(T(34, 9, 0), "risk.status", "risk:scope-creep", "priya", to="MITIGATING"),
        _ev(
            T(36, 15, 0),
            "task.comment",
            task(wbs["Offline cache"]),
            "mei",
            body="Offline cache is green on the device farm. Merging — at least "
            "the increment ships something.",
        ),
        _ev(
            T(41, 17, 0),
            "sprint.close",
            sprint("au-sprint-3"),
            "sam",
            goal_outcome="MISSED",
        ),
        _ev(
            T(41, 17, 30),
            "retro.action",
            sprint("au-sprint-3"),
            "sam",
            assignee="priya",
            points=2,
            body=pivot_action,
        ),
        _ev(
            T(41, 17, 40),
            "retro.action",
            sprint("au-sprint-3"),
            "sam",
            assignee="sam",
            points=1,
            notes="Sprint 3 goal MISSED. The monetization increment we "
            "planned around turned out to be a bad bet — the beta "
            "cohort's 4% paywall open rate and zero completed purchases "
            "surfaced mid-sprint, and pulling receipt export, activity "
            "feed, and bookmark sync back to the backlog left nothing to "
            "refill the sprint with this late. Validating demand before "
            "committing, and re-planning from the surviving backlog rather "
            "than defaulting to the old plan, are both going into "
            "Sprint 4.",
            body="Re-plan the next sprint from the surviving backlog before "
            "committing, instead of carrying the old plan forward by default.",
        ),
        _ev(
            T(42, 10, 0),
            "retro.promote",
            sprint("au-sprint-3"),
            "priya",
            body=pivot_action,
        ),
        # --- Sprint 4: the recovery ----------------------------------------
        # Smaller capacity (a new joiner still ramping), a commitment sized to
        # the surviving backlog, and it lands. This is the half of a pivot that
        # samples usually leave out — without it the dip reads as decline.
        _ev(T(42, 9, 0), "sprint.activate", sprint("au-sprint-4"), "sam"),
        _ev(
            T(43, 9, 30),
            "task.comment",
            task(wbs["Dark mode"]),
            "diego",
            body="Re-planned sprint is core polish only. Dark mode first — it is "
            "the most-asked-for thing in the beta feedback we just acted on.",
        ),
        _ev(
            T(45, 9, 30),
            "task.comment",
            task(wbs["Widget gallery"]),
            "priya",
            body="Marketing needs the widget gallery in this increment for launch — "
            "pulling it into the sprint.",
        ),
        _ev(
            T(45, 9, 35),
            "sprint.scope_inject",
            task(wbs["Widget gallery"]),
            "priya",
            goal_impact=True,
        ),
        _ev(
            T(46, 11, 0),
            "task.comment",
            task(wbs["Widget gallery"]),
            "sam",
            body="We have the room this time — the re-plan left us under capacity "
            "on purpose. Accepting the injection.",
        ),
        _ev(
            T(46, 11, 5),
            "sprint.scope_resolve",
            task(wbs["Widget gallery"]),
            "sam",
            to="ACCEPTED",
        ),
        _ev(
            T(55, 17, 0),
            "sprint.close",
            sprint("au-sprint-4"),
            "sam",
            goal_outcome="MET",
        ),
        _ev(
            T(55, 17, 30),
            "retro.action",
            sprint("au-sprint-4"),
            "sam",
            assignee="sam",
            points=1,
            notes="Sprint 4 goal MET — 23 committed, 23 delivered, no "
            "carryover. Coming off a MISSED sprint, the re-plan from the "
            "surviving backlog held: dark mode landed first per the beta "
            "feedback, and the marketing widget-gallery injection was "
            "absorbed on purpose because the re-plan had left intentional "
            "headroom. Keep sizing to the trailing two-sprint average "
            "rather than the best one — this is the pattern to repeat.",
            body="Keep sizing to the trailing two-sprint average rather than the "
            "best one — 23 committed and 23 delivered is the pattern to repeat.",
        ),
        # --- Sprint 5: in flight, and the decision to cancel Sprint 6 -------
        _ev(T(56, 9, 0), "sprint.activate", sprint("au-sprint-5"), "sam"),
        _ev(
            T(57, 10, 0),
            "task.status",
            task(wbs["Biometric login"]),
            "mei",
            to="IN_PROGRESS",
        ),
        _ev(
            T(58, 14, 0),
            "task.comment",
            task(wbs["Biometric login"]),
            "mei",
            body="Secure-enclave path worked first try this time — the spike we "
            "promoted out of the Sprint 1 retro paid for itself.",
        ),
        _ev(
            T(59, 15, 30),
            "task.status",
            task(wbs["Biometric login"]),
            "mei",
            to="COMPLETE",
        ),
        _ev(
            T(60, 11, 0),
            "task.comment",
            task(wbs["App shortcuts"]),
            "sam",
            body="Sprint 6 falls entirely inside the holiday week — 8 points of "
            "capacity against a 30-point cadence. Cancelling it and folding the "
            "scope into Sprint 7 rather than running a sprint that cannot finish "
            "anything.",
        ),
        _ev(
            T(61, 14, 0),
            "task.comment",
            task(wbs["Crash reporting"]),
            "nadia",
            body="Crash reporting is wired to the symbolication service — PR up "
            "for review.",
        ),
        _ev(
            T(61, 14, 30),
            "task.status",
            task(wbs["Crash reporting"]),
            "nadia",
            to="REVIEW",
        ),
        _ev(
            T(62, 9, 30),
            "task.comment",
            task(wbs["Settings sync"]),
            "diego",
            body="Settings sync conflict resolution is the fiddly part — "
            "last-write-wins is wrong for the notification prefs.",
        ),
    ]

    return {
        "schema_version": "2.0",
        "program": {
            "slug": "aurora-mobile-app",
            "name": "Aurora Mobile App",
            "description": "Agile-only sample — a mobile product team running the sprint lifecycle.",
            "methodology": "AGILE",
            "color": "#7A3FB0",
            "lead": "priya",
        },
        "accounts": _accounts([(ns, p) for p in people]),
        "calendars": [
            {"slug": "aurora-core", "name": "Aurora core hours", "working_days": 31},
            {
                "slug": "aurora-flex",
                "name": "Aurora advisor (Mon/Wed/Fri)",
                "working_days": 21,
                "hours_per_day": 6.0,
            },
        ],
        # Capacity profiles (#621): full-time devs, a part-time Scrum Master, and
        # a 10% advisor on a non-default 3-day calendar.
        "resources": [
            {
                "slug": s,
                "name": dn,
                "job_role": role,
                "max_units": u,
                "calendar": cal,
                "account": s,
            }
            for s, dn, role, u, cal in [
                ("priya", "Priya Nair", "Product Owner", 1.0, "aurora-core"),
                ("sam", "Sam Okafor", "Scrum Master", 0.5, "aurora-core"),
                ("raj", "Raj Mehta", "Delivery Scheduler", 1.0, "aurora-core"),
                ("mei", "Mei Tanaka", "Engineer", 1.0, "aurora-core"),
                ("diego", "Diego Santos", "Engineer", 1.0, "aurora-core"),
                ("nadia", "Nadia Hassan", "Engineer", 1.0, "aurora-core"),
                ("tom", "Tom Becker", "QA Engineer", 1.0, "aurora-core"),
                ("ada", "Ada Boyega", "Accessibility Advisor", 0.1, "aurora-flex"),
            ]
        ],
        "projects": [
            {
                "slug": "aurora",
                "name": "Aurora App",
                "code": "AURORA",
                "methodology": "AGILE",
                "start_date": D(0),
                "calendar": "aurora-core",
                "default_view": "BOARD",
                "board_columns": board_columns(
                    labels={"NOT_STARTED": "Ready", "REVIEW": "In Review"},
                    wip={"IN_PROGRESS": 4, "REVIEW": 2},
                ),
                "labels": labels_catalog,
                "tasks": tasks,
                # Aurora had no baseline at all, so its burn-up had no commitment
                # line and the pivot showed up only as a smaller bar. Captured on
                # day zero over the whole planned backlog: the descoped stories
                # are in it, which is the point — the variance view is where a
                # reviewer sees that the plan lost 12 points of scope.
                "baselines": [
                    {
                        "name": "Sprint-zero baseline",
                        "is_active": True,
                        "captured_at": D(0),
                        "tasks": [
                            {"task": wbs[name], "story_points": pts}
                            for name, pts in day_zero_points.items()
                        ],
                    }
                ],
                "sprints": sprints,
                "risks": [
                    {
                        "slug": "scope-creep",
                        "title": "Stakeholder scope creep on the launch increment",
                        "description": "New 'must-have' stories keep arriving mid-sprint, threatening the goal.",
                        "status": "OPEN",
                        "probability": 4,
                        "impact": 3,
                        "category": "ORGANIZATIONAL",
                        "response": "MITIGATE",
                        "mitigation_due_date": D(38),
                        "owner": "priya",
                        "tasks": [wbs["Share sheet"], wbs["Widget gallery"]],
                    },
                    {
                        "slug": "external-api",
                        "title": "Push/notifications vendor API instability",
                        "description": "The third-party messaging API has had two outages this quarter.",
                        "status": "MITIGATING",
                        "probability": 3,
                        "impact": 4,
                        "category": "EXTERNAL",
                        "response": "MITIGATE",
                        "mitigation_due_date": D(23),
                        "owner": "sam",
                        # Linked to the vendor's blast radius: push delivery and
                        # the in-app chat that rides the same messaging API.
                        "tasks": [wbs["Push notifications"], wbs["In-app chat"]],
                    },
                    {
                        "slug": "key-person",
                        "title": "Biometric-auth expertise concentrated in one engineer",
                        "status": "OPEN",
                        "probability": 2,
                        "impact": 4,
                        "category": "ORGANIZATIONAL",
                        "response": "ACCEPT",
                        "owner": "priya",
                        "tasks": [wbs["Biometric login"]],
                    },
                    {
                        "slug": "store-review",
                        "title": "App-store review rejection delays release",
                        # Declared at its starting state; the risk.status timeline
                        # walks it OPEN → MITIGATING → RESOLVED so its History reads
                        # as a lifecycle, not a single frozen verdict (#1253).
                        "status": "OPEN",
                        "probability": 2,
                        "impact": 3,
                        "category": "EXTERNAL",
                        "response": "MITIGATE",
                        "owner": "sam",
                        "notes": "Pre-review checklist added; first submission approved on time.",
                        "tasks": [wbs["App rating prompt"]],
                    },
                ],
            }
        ],
        "events": events,
    }


# ---------------------------------------------------------------------------
# #618 Bayside Civic Center — waterfall-only
# ---------------------------------------------------------------------------

# The trades crew that round-robins across every waterfall task.
BAYSIDE_CREW = ["diego", "tom", "nadia", "omar"]


def _bayside_done_wbs(phases, execution_front: str | None) -> set[str]:
    """The wbs paths a project is "done through" — everything strictly before its
    execution front (COMPLETE before it, IN_PROGRESS at it, NOT_STARTED after).
    An ``execution_front`` of ``None`` means an all-future project (nothing done).
    """
    done: set[str] = set()
    if execution_front is None:
        return done
    ef_phase, ef_task = (int(x) for x in execution_front.split("."))
    for p_i, (_ph, items) in enumerate(phases, start=1):
        for t_i, _ in enumerate(items, start=1):
            if (p_i, t_i) < (ef_phase, ef_task):
                done.add(f"{p_i}.{t_i}")
    return done


def _bayside_task_entry(
    p_idx: int,
    t_idx: int,
    item: tuple,
    *,
    base_day: int,
    slug: str,
    execution_front: str | None,
    done_wbs: set[str],
    mezzanine_shift,
    crew: list[str],
) -> tuple[dict, list[dict], list[dict], list[dict]]:
    """Build one waterfall task with its baseline and dependency rows.

    Returns ``(task, contract_rows, rebaseline_rows, dep_rows)``. The baseline row
    lists are empty for a milestone — only real tasks get baselined. The contract
    baseline is the plan at award (no slip); the rebaseline captures the change
    order; both keep ORIGINAL vs. re-baselined dates so each shows drift against
    the current plan.
    """
    name, ml, dep_list = item[0], item[1], item[2]
    labels = item[3] if len(item) > 3 else []
    wbs = f"{p_idx}.{t_idx}"
    rebase_shift, cur_shift = mezzanine_shift(wbs)
    is_done = wbs in done_wbs
    in_prog = wbs == execution_front
    status = "COMPLETE" if is_done else ("IN_PROGRESS" if in_prog else "NOT_STARTED")
    is_ms = ml == 0
    # Two tasks carry a re-estimate against the contract plan. Floor decking
    # (3.2) absorbed the mezzanine change-order rework, 6 -> 8. Excavate footings
    # (2.1) absorbed the soil contingency, 5 -> 8, when the geotech mitigation
    # failed and the east footing had to be over-excavated (#3097). Both leave
    # the contract baseline row at the original ``ml``, so the overrun reads as
    # baseline variance rather than quietly becoming the plan.
    _reestimated = {("bayside-sitework", "3.2"): 8, ("bayside-sitework", "2.1"): 8}
    duration = _reestimated.get((slug, wbs), ml)
    task = {
        "wbs_path": wbs,
        "name": name,
        "status": status,
        "governance_class": "gated",
        "delivery_mode": "waterfall",
        "assignee": crew[(p_idx + t_idx) % len(crew)],
    }
    if labels:
        task["labels"] = labels
    # NOT_STARTED work carries no percent_complete — an honest ragged front, not
    # a wall of zeros.
    if is_done:
        task["percent_complete"] = 100.0
    elif in_prog:
        task["percent_complete"] = 55.0

    contract_rows: list[dict] = []
    rebaseline_rows: list[dict] = []
    if is_ms:
        task["is_milestone"] = True
        task["delivery_mode"] = "milestone"
        task["planned_start"] = d(base_day + cur_shift)
    else:
        task["duration"] = duration
        task["planned_start"] = d(base_day + cur_shift)
        task["estimate"] = three_point(duration)
        contract_rows.append(
            {
                "task": wbs,
                "start": d(base_day),
                "finish": d(base_day + ml),
                "duration": ml,
            }
        )
        rebaseline_rows.append(
            {
                "task": wbs,
                "start": d(base_day + rebase_shift),
                "finish": d(base_day + rebase_shift + duration),
                "duration": duration,
            }
        )
    dep_rows = [
        {
            "predecessor": dep[0],
            "successor": wbs,
            "dep_type": dep[1],
            "lag": dep[2] if len(dep) > 2 else 0,
        }
        for dep in dep_list
    ]
    return task, contract_rows, rebaseline_rows, dep_rows


def _emit_bayside_project(
    phases, *, cursor, slug, execution_front, mezzanine_shift, crew=BAYSIDE_CREW
):
    """Generate one waterfall project's tasks/deps/baseline rows.

    ``execution_front`` names the single in-flight wbs (COMPLETE before it,
    IN_PROGRESS at it, NOT_STARTED after) or is ``None`` for an all-future
    project. ``mezzanine_shift`` is a callable ``wbs -> (rebaseline_days,
    current_days)`` giving the change-order slip captured by the active
    rebaseline vs. the further slip on the current plan — so the contract
    baseline (0), the rebaseline, and the current plan can each diverge.
    """
    tasks: list[dict] = []
    deps: list[dict] = []
    contract_rows: list[dict] = []
    rebaseline_rows: list[dict] = []
    done_wbs = _bayside_done_wbs(phases, execution_front)
    for p_idx, (phase, items) in enumerate(phases, start=1):
        tasks.append(
            {
                "wbs_path": str(p_idx),
                "name": phase,
                "governance_class": "gated",
                "delivery_mode": "waterfall",
            }
        )
        for t_idx, item in enumerate(items, start=1):
            base_day = cursor[0] * 2
            task, c_rows, r_rows, dep_rows = _bayside_task_entry(
                p_idx,
                t_idx,
                item,
                base_day=base_day,
                slug=slug,
                execution_front=execution_front,
                done_wbs=done_wbs,
                mezzanine_shift=mezzanine_shift,
                crew=crew,
            )
            tasks.append(task)
            contract_rows.extend(c_rows)
            rebaseline_rows.extend(r_rows)
            deps.extend(dep_rows)
            cursor[0] += max(item[1], 1)
    return tasks, deps, contract_rows, rebaseline_rows


# Change-order slip model. The mezzanine change order pushed the structure from
# Floor decking (3.2) onward +7 of the contract; a subsequent weather delay added
# +2 to the roof/inspection tail on the *current* plan only, so it drifts past
# even the rebaseline. Building work inherits the full slip.
def _bayside_sitework_shift(wbs: str) -> tuple[int, int]:
    if wbs in ("3.3", "3.4"):  # roof + framing inspection caught the weather slip
        return 7, 9
    if wbs == "3.2":  # floor decking: change order only
        return 7, 7
    return 0, 0  # phases 1-2 and steel erection predate the change order


def _bayside_building_shift(_wbs: str) -> tuple[int, int]:
    # Building has a single Contract baseline (no rebaseline); pass the same value
    # for rebaseline/current so its rebaseline rows are unused. Current plan
    # carries the full +9 cross-project slip from the structure.
    return 9, 9


def _build_bayside_v20() -> dict:
    """Bayside Civic Center — a two-project waterfall PROGRAM (#2003).

    Split from a single project into a program of two phased waterfall projects
    joined by hard cross-project dependencies — the pure-waterfall cross-project
    showcase:

    - **Sitework & Structure** (``bayside-sitework``): Site Prep → Foundation →
      Framing, ending at the "Structure topped out" milestone. The execution
      front lives here (steel erection is in flight).
    - **Building & Fit-out** (``bayside-building``): MEP → Finish-out → the
      "Certificate of occupancy" milestone. Every interior task is gated on the
      structure passing framing inspection, so the whole project is future work
      whose start floats against the sitework critical path.

    The program exercises all four dependency types and both lead/lag: FS/SS/FF
    within a project, an SF and a negative-lag *lead* on the cross-project MEP
    mobilization, and a +7 curing lag on the foundation. It also tells a real
    baseline story: a Contract baseline captured at award, and a Rebaseline
    authored as a live ``baseline.capture`` beat (#3495) the moment the owner's
    mezzanine change order pushes the structure right — a dated, attributed act
    in Change History, not a second static row — plus a further two-day weather
    slip that lands on the current plan after the rebaseline captures.
    """
    ns = "bayside"

    # Categorical label palette (ADR-0400): colors are enum keys, never hex.
    SITEWORK_LABELS = [
        {
            "slug": "critical-path",
            "name": "Critical path",
            "color": "rose",
            "position": 0,
        },
        {
            "slug": "inspection",
            "name": "Inspection gate",
            "color": "amber",
            "position": 1,
        },
        {
            "slug": "weather",
            "name": "Weather-sensitive",
            "color": "cyan",
            "position": 2,
        },
        {
            "slug": "change-order",
            "name": "Change order",
            "color": "purple",
            "position": 3,
        },
    ]
    BUILDING_LABELS = [
        {
            "slug": "critical-path",
            "name": "Critical path",
            "color": "rose",
            "position": 0,
        },
        {
            "slug": "long-lead",
            "name": "Long-lead procurement",
            "color": "amber",
            "position": 1,
        },
        {
            "slug": "inspection",
            "name": "Inspection gate",
            "color": "teal",
            "position": 2,
        },
        {
            "slug": "commissioning",
            "name": "Commissioning",
            "color": "green",
            "position": 3,
        },
    ]

    # phase -> [(task, most_likely, [(dep_wbs, dep_type[, lag])], [labels])]. Each
    # project keeps its own wbs tree starting at "1". A shared day cursor advances
    # across both projects so absolute planned_start dates stay sequential — the
    # building work naturally lands in the future, after the structure.
    sitework_phases = [
        (
            "Site Prep",
            [
                ("Mobilize site", 4, [], []),
                ("Clear & grade", 6, [("1.1", "FS")], ["critical-path"]),
                ("Temporary utilities", 3, [("1.1", "SS")], []),
                (
                    "Site survey sign-off",
                    2,
                    [("1.2", "FS"), ("1.3", "FS")],
                    ["inspection"],
                ),
            ],
        ),
        (
            "Foundation",
            [
                ("Excavate footings", 5, [("1.4", "FS")], ["critical-path"]),
                (
                    "Rebar & formwork",
                    6,
                    [("2.1", "FS")],
                    ["critical-path", "inspection"],
                ),
                ("Pour east footing", 3, [("2.2", "FS")], ["weather"]),
                (
                    "Pour west footing",
                    3,
                    [("2.2", "SS")],
                    ["weather"],
                ),  # parallel pours
                (
                    # East pour cures a week before forms strip (+7 curing lag on
                    # the FS edge); the west pour's forms strip together with it (FF).
                    "Cure & strip forms",
                    4,
                    [("2.3", "FS", 7), ("2.4", "FF")],
                    ["critical-path"],
                ),
            ],
        ),
        (
            "Framing",
            [
                ("Steel erection", 8, [("2.5", "FS")], ["critical-path"]),
                ("Floor decking", 6, [("3.1", "FS")], ["change-order"]),
                ("Roof structure", 7, [("3.1", "FS")], ["weather"]),
                (
                    "Framing inspection",
                    2,
                    [("3.2", "FF"), ("3.3", "FF")],
                    ["critical-path", "inspection"],
                ),
            ],
        ),
    ]
    building_phases = [
        (
            "MEP",
            [
                # Cross-project lead (negative lag): electrical rough-in mobilizes
                # three days before the sitework framing inspection certifies — the
                # trades overlap the inspection window across the project boundary.
                (
                    "Rough-in electrical",
                    7,
                    [("bayside-sitework:3.4", "FS", -3)],
                    ["critical-path"],
                ),
                ("Rough-in plumbing", 6, [("bayside-sitework:3.4", "FS")], []),
                ("HVAC ductwork", 8, [("bayside-sitework:3.4", "FS")], []),
                ("MEP equipment delivery", 5, [], ["long-lead"]),
                (
                    "MEP inspection",
                    3,
                    [("1.1", "FS"), ("1.2", "FS"), ("1.3", "FS")],
                    ["inspection"],
                ),
            ],
        ),
        (
            "Finish-out",
            [
                ("Drywall & paint", 8, [("1.5", "FS")], ["critical-path"]),
                ("Flooring", 6, [("2.1", "FS")], []),
                ("Fixtures & casework", 5, [("2.1", "FS")], []),
                # SF: commissioning must start no later than flooring finishes.
                ("Commissioning start", 0, [("2.2", "SF")], ["commissioning"]),
                (
                    "Final inspection & handover",
                    3,
                    [("2.2", "FS"), ("2.3", "FS")],
                    ["critical-path", "inspection"],
                ),
            ],
        ),
    ]

    cursor = [0]
    # The rebaseline rows are no longer hand-computed and declared — the
    # rebaseline is now a `baseline.capture` beat (#3495) that snapshots the
    # live `planned_start`, which lands on the same dates this function used
    # to hand-compute via `mezzanine_shift`'s `cur_shift`.
    sw_tasks, sw_deps, sw_contract, _sw_rebaseline = _emit_bayside_project(
        sitework_phases,
        cursor=cursor,
        slug="bayside-sitework",
        execution_front="3.1",
        mezzanine_shift=_bayside_sitework_shift,
    )
    # "Structure topped out" — the program marker gating all interior work.
    _topped = cursor[0] * 2
    sw_tasks.append(
        {
            "wbs_path": "4",
            "name": "Structure topped out",
            "is_milestone": True,
            "delivery_mode": "milestone",
            "governance_class": "gated",
            "planned_start": d(_topped + 9),
            "labels": ["critical-path"],
        }
    )
    sw_deps.append({"predecessor": "3.4", "successor": "4", "dep_type": "FS", "lag": 0})

    bd_tasks, bd_deps, bd_contract, _bd_rebaseline = _emit_bayside_project(
        building_phases,
        cursor=cursor,
        slug="bayside-building",
        execution_front=None,
        mezzanine_shift=_bayside_building_shift,
    )
    # "Certificate of occupancy" — the program finish milestone.
    _co = cursor[0] * 2
    bd_tasks.append(
        {
            "wbs_path": "3",
            "name": "Certificate of occupancy",
            "is_milestone": True,
            "delivery_mode": "milestone",
            "governance_class": "gated",
            "planned_start": d(_co + 9),
            "labels": ["critical-path"],
        }
    )
    bd_deps.append({"predecessor": "2.5", "successor": "3", "dep_type": "FS", "lag": 0})
    bd_deps.append({"predecessor": "2.4", "successor": "3", "dep_type": "FS", "lag": 0})

    # Informational relations (ADR-0455) on the fit-out project — non-scheduling
    # cross-references. The electrical rough-in points back at the structural gate
    # it mobilizes against (also a hard cross-project dependency); the standalone
    # MEP inspection is flagged as a duplicate of the combined final walk.
    bd_links = {
        "1.1": [
            {
                "target": "bayside-sitework:3.4",
                "link_type": "relates_to",
                "note": "Electrical rough-in mobilizes three days ahead of this framing "
                "inspection — see the structural gate for the cert date.",
            }
        ],
        "1.5": [
            {
                "target": "2.5",
                "link_type": "duplicates",
                "note": "If the AHJ allows a combined walk, the standalone MEP inspection "
                "folds into final handover — dedupe before scheduling.",
            }
        ],
    }
    for _t in bd_tasks:
        _wl = bd_links.get(_t.get("wbs_path"))
        if _wl:
            _t["links"] = _wl

    # --- event timeline ----------------------------------------------------
    # Waterfall history across both projects: an inspection-fail-and-rework loop
    # the synthesizer can't produce, a crew reassignment, permit/weather field
    # notes, the change-order re-baseline, and dated risk lifecycles. Offsets are
    # in days from program start; all stay <= the anchor (90 = "today").
    def sw(wbs: str) -> str:
        return f"task:bayside-sitework:{wbs}"

    def bd(wbs: str) -> str:
        return f"task:bayside-building:{wbs}"

    events: list[dict] = [
        # Permit gates the site-prep sign-off (1.4) — a field note plus the risk
        # moving from identified to actively mitigated.
        _ev(
            ts(22, 9, 0),
            "task.comment",
            sw("1.4"),
            "tom",
            body="Survey package is ready, but the municipal permit is still in "
            "review — that's gating the site-prep sign-off.",
        ),
        _ev(
            ts(23, 9, 45),
            "risk.note",
            "risk:permit-delay",
            "sam",
            body="Permit office confirmed still in review this week, and "
            "it's now the long pole ahead of site-prep sign-off — the "
            "survey package itself has been ready since last week. Raising "
            "to mitigating; the partial foundation-only permit in the "
            "contingency is what we'd request if this runs 10 more working "
            "days.",
        ),
        _ev(ts(24, 10, 0), "risk.status", "risk:permit-delay", "sam", to="MITIGATING"),
        # The realized risk (#3097). The mitigation — a spot geotech survey ahead
        # of rebar — finds the soft layer but cannot prevent it, so the
        # contingency fires and excavation is re-estimated 5 -> 8 against a
        # contract baseline that still says 5. This is the only arc in the tree
        # where a mitigation is tried and does not hold.
        _ev(
            ts(31, 9, 0),
            "task.comment",
            sw("2.1"),
            "tom",
            body="Hit a soft layer at the east footing — ordering a geotech survey "
            "before we set rebar.",
        ),
        _ev(
            ts(31, 9, 30), "risk.status", "risk:soil-conditions", "tom", to="MITIGATING"
        ),
        _ev(
            ts(33, 16, 0),
            "risk.note",
            "risk:soil-conditions",
            "tom",
            body="Geotech is back and it is not what we wanted: 1,800 psf allowable "
            "against a 2,500 psf design assumption, over about a third of the east "
            "footing. The survey did its job — we know exactly what is down there — "
            "but knowing does not make it buildable as drawn. Mitigation has not "
            "held; firing the contingency.",
        ),
        _ev(
            ts(34, 8, 0),
            "task.comment",
            sw("2.1"),
            "tom",
            body="Over-excavating the soft zone and backfilling with engineered fill "
            "to take the east footing to competent strata. Re-estimating excavation "
            "at 8 days against the 5 we contracted — the delta comes out of the "
            "foundation contingency allowance, not a change order.",
        ),
        _ev(ts(34, 8, 30), "task.estimate", sw("2.1"), "tom", estimate=three_point(8)),
        _ev(
            ts(38, 13, 30),
            "risk.note",
            "risk:soil-conditions",
            "tom",
            body="Plate-load re-test passed at depth. Three crew-days and the fill "
            "cost, all inside the allowance. Closing it — and the trigger stays on "
            "the register for the west footing, which sits off the same channel.",
        ),
        _ev(ts(38, 14, 0), "risk.status", "risk:soil-conditions", "tom", to="CLOSED"),
        # Hero: Rebar & formwork (2.2) fails inspection on bar spacing, is re-tied,
        # and passes re-inspection — a non-linear Review -> rework -> Review path.
        _ev(
            ts(40, 8, 0),
            "task.comment",
            sw("2.2"),
            "diego",
            body="Rebar cage and formwork up for the east footing.",
        ),
        _ev(ts(40, 9, 0), "task.status", sw("2.2"), "diego", to="IN_PROGRESS"),
        _ev(
            ts(43, 15, 0),
            "task.comment",
            sw("2.2"),
            "diego",
            body="Tied and shimmed. Calling for inspection.",
        ),
        _ev(ts(43, 15, 30), "task.status", sw("2.2"), "diego", to="REVIEW"),
        _ev(
            ts(44, 10, 0),
            "task.comment",
            sw("2.2"),
            "omar",
            body="Inspection: bar spacing on the north face is out of tolerance per "
            "the spec. Failing it — needs a re-tie. @bayside-diego",
        ),
        _ev(ts(44, 10, 30), "task.status", sw("2.2"), "omar", to="IN_PROGRESS"),
        _ev(
            ts(44, 10, 45),
            "risk.note",
            "risk:inspection-fail",
            "diego",
            body="Program-level risk, tracked here on Sitework because the "
            "register has no program-level risk model yet — it's really "
            "the schedule that both projects share. The east-footing "
            "rebar failure above is a small, absorbable version of it: one "
            "re-tie cycle, no float lost. Accepting for now; the real "
            "exposure is a failure on the framing inspection itself, which "
            "is what cascades into fit-out.",
        ),
        _ev(
            ts(46, 14, 0),
            "task.comment",
            sw("2.2"),
            "diego",
            body="Re-tied to spec and re-shot the spacing. Ready for re-inspection.",
        ),
        _ev(ts(46, 14, 30), "task.status", sw("2.2"), "diego", to="REVIEW"),
        _ev(
            ts(47, 9, 0),
            "task.comment",
            sw("2.2"),
            "omar",
            body="Re-inspection passed. Cleared to pour.",
        ),
        _ev(ts(47, 9, 30), "task.status", sw("2.2"), "omar", to="COMPLETE"),
        # Weather note on the pour window.
        _ev(
            ts(50, 7, 0),
            "task.comment",
            sw("2.3"),
            "diego",
            body="Rain moving in for the pour window — coordinating to pour ahead of "
            "the front so we don't lose the day.",
        ),
        # Reassignment: the west pour was booked to the MEP lead by mistake; it
        # belongs to the concrete foreman.
        _ev(
            ts(56, 8, 0),
            "task.comment",
            sw("2.4"),
            "diego",
            body="The pours belong with the concrete crew — @bayside-tom moving the "
            "west pour to you.",
        ),
        _ev(ts(56, 8, 5), "task.assign", sw("2.4"), "diego", assignee="tom"),
        _ev(
            ts(56, 8, 15),
            "risk.note",
            "risk:labor",
            "diego",
            body="Tom is now carrying both the east and west pours after "
            "the reassignment above — stretched, but not yet short. If a "
            "third pour lands in the same window this becomes the trigger "
            "for bringing on a second crew rather than a hypothetical one.",
        ),
        # Crane risk booked and resolved ahead of the structural phase.
        _ev(
            ts(70, 9, 0),
            "risk.status",
            "risk:crane-availability",
            "tom",
            to="MITIGATING",
        ),
        _ev(
            ts(77, 20, 45),
            "risk.note",
            "risk:crane-availability",
            "tom",
            body="Leasing yard confirmed and locked the tower crane "
            "booking through the end of the structural phase — no "
            "scheduling gap opened. The annual-inspection stand-down "
            "already carried on the site calendar is the only planned down "
            "time, and framing has the float to absorb it. Resolving; the "
            "mobile-crane fallback in the contingency wasn't needed.",
        ),
        _ev(
            ts(78, 9, 0), "risk.status", "risk:crane-availability", "tom", to="RESOLVED"
        ),
        # In-flight framing phase: steel erection kicks off with an authored status
        # move — the execution front on import day.
        _ev(
            ts(72, 8, 0),
            "task.comment",
            sw("3.1"),
            "diego",
            body="Crane is rigged and the first column line is bolted — steel "
            "erection is underway.",
        ),
        _ev(ts(72, 8, 30), "task.status", sw("3.1"), "diego", to="IN_PROGRESS"),
        _ev(
            ts(72, 8, 45),
            "risk.note",
            "risk:material-escalation",
            "omar",
            body="This steel delivery came in at the price locked in the "
            "early procurement buy, so the escalation hasn't hit us yet on "
            "this pour. Accepting the risk as scoped — the buy-ahead on "
            "the remaining structural steel is what's carrying it, not a "
            "price hedge.",
        ),
        _ev(
            ts(74, 9, 0),
            "task.comment",
            sw("3.1"),
            "diego",
            body="Steel is going up. @bayside-sam is still weighing a mezzanine "
            "design change — holding the final connections until it's resolved.",
        ),
        _ev(
            ts(76, 10, 45),
            "risk.note",
            "risk:design-change",
            "diego",
            body="The owner's mezzanine design change is now confirmed "
            "rather than under consideration — deck framing at grid C is "
            "added scope. Raising to mitigating; holding final steel "
            "connections until the change locked (rather than guessing) "
            "is what kept this from becoming rework.",
        ),
        _ev(
            ts(76, 11, 0), "risk.status", "risk:design-change", "diego", to="MITIGATING"
        ),
        # The change order lands on floor decking: re-estimated 6 -> 8 days, and the
        # program is re-baselined so the contract plan is preserved for the claim.
        _ev(
            ts(77, 9, 0),
            "task.comment",
            sw("3.2"),
            "diego",
            body="Mezzanine change adds deck framing at grid C — re-estimating floor "
            "decking and re-baselining so the contract dates stay on record.",
        ),
        _ev(
            ts(77, 9, 30), "task.estimate", sw("3.2"), "diego", estimate=three_point(8)
        ),
        _ev(
            ts(77, 9, 35),
            "baseline.capture",
            "project:bayside-sitework",
            "diego",
            body="Rebaseline — mezzanine change order",
            is_active=True,
        ),
        # A subsequent weather delay drifts the roof/inspection tail two more days
        # (#3495: baked into the current plan's `cur_shift`, which is also what the
        # rebaseline now captures, since it is a live `baseline.capture` beat rather
        # than a hand-frozen row — so the residual variance reads against the
        # Contract baseline, not the rebaseline it superseded moments earlier).
        _ev(
            ts(84, 7, 0),
            "task.comment",
            sw("3.3"),
            "tom",
            body="High winds shut the crane two afternoons this week — roof steel "
            "and the framing inspection are running two days behind the mezzanine "
            "re-plan.",
        ),
        # Cross-project field note: MEP mobilizes ahead of the inspection cert.
        _ev(
            ts(88, 14, 0),
            "task.comment",
            bd("1.1"),
            "nadia",
            body="Framing inspection is on the municipal calendar; electrical "
            "rough-in mobilizes three days ahead of the certificate so the fit-out "
            "project doesn't lose the overlap.",
        ),
        _ev(
            ts(88, 14, 15),
            "risk.note",
            "risk:structure-cascade",
            "sam",
            body="Program-level risk — the register has no program-level "
            "risk model yet, so it sits on Sitework, but it's really the "
            "cross-project edge above: electrical rough-in (Building 1.1) "
            "mobilizing three days ahead of the framing certificate. That "
            "-3 day lead already assumes the overlap in the contingency; "
            "widening it is the lever if the inspection date moves.",
        ),
        _ev(
            ts(88, 14, 30),
            "risk.note",
            "risk:electrical-inspection",
            "nadia",
            body="Rough-in mobilizes three days ahead of the framing "
            "certificate per the cross-project schedule above, which "
            "leaves no slack for a failed first inspection. Raising to "
            "mitigating; pre-walking the rough-in with the inspector "
            "before the formal call is the mitigation.",
        ),
        # Recent beats — the field log reaches import day.
        _ev(
            ts(87, 7, 30),
            "task.comment",
            sw("3.1"),
            "tom",
            body="Final steel delivery hit the laydown yard this morning — crane "
            "picks resume at first light.",
        ),
        _ev(
            ts(89, 10, 45),
            "risk.note",
            "risk:weather",
            "sam",
            body="NWS is showing a hazardous-weather outlook over the site "
            "for the coming pour window on 2.3/2.4 — sustained gusts near "
            "the 25 mph trigger. Raising to mitigating; holding the pour "
            "a day if the outlook firms up rather than working through "
            "it, per the site calendar's weather allowance.",
        ),
        _ev(ts(89, 11, 0), "risk.status", "risk:weather", "sam", to="MITIGATING"),
        # The two site-calendar windows, explained where a viewer will meet them.
        _ev(
            ts(85, 10, 0),
            "task.comment",
            sw("3.2"),
            "tom",
            body="Leasing yard confirmed the tower crane goes back for its annual "
            "inspection mid-decking — that stand-down is on the site calendar now. "
            "Decking and the roof tail move with it, but framing has the float to "
            "carry it, so the occupancy date does not change.",
        ),
        _ev(
            ts(86, 9, 0),
            "task.comment",
            bd("2.5"),
            "sam",
            body="Loaded the contract winter weather allowance onto the site "
            "calendar. It lands squarely on final inspection and handover, which is "
            "the thinnest float we have left, so the certificate of occupancy moves "
            "with it. Better to carry it in the plan than to argue it afterwards.",
        ),
        _ev(
            ts(86, 9, 15),
            "risk.note",
            "risk:commissioning-delay",
            "diego",
            body="Final inspection and handover is now the thinnest float "
            "on the project per the weather-allowance load above — "
            "commissioning has no room left to absorb its own slip on top "
            "of that. Watching the MEP rough-in finish dates most closely; "
            "that's what sets the earliest commissioning can start.",
        ),
        _ev(
            ts(86, 9, 30),
            "risk.note",
            "risk:subcontractor-default",
            "sam",
            body="No new signal this period — the bond is in place and the "
            "sub's payment applications are current. Leaving this open at "
            "probability 2 / impact 5 rather than closing it, since the "
            "bond transfers the financial exposure but not the 4-6 week "
            "schedule cost a replacement would carry.",
        ),
        _ev(
            ts(86, 9, 45),
            "risk.note",
            "risk:supply-chain",
            "nadia",
            body="Rooftop-unit vendor confirmed a ship date inside the "
            "16-week quote — no trigger fired yet. Holding the "
            "alternate-manufacturer submittal ready in case that slips; "
            "the units still set after the building is dried in either "
            "way.",
        ),
    ]

    _calendars = [
        {
            "slug": "site",
            "name": "Site Standard (5-day)",
            "working_days": 31,
            "hours_per_day": 8.0,
            # Bayside's premise is a weather-exposed site, so the site calendar
            # has to carry real shutdowns (#3097). Both windows below are sized
            # against the float they have to overcome, because the whole pack is
            # anchor-relative and can be imported on any weekday: a window short
            # enough to be absorbed on some import days would make this a
            # calendar exception that only sometimes means anything.
            "exceptions": [
                {
                    # PROBE-CRANE. The tower crane goes back to the leasing yard
                    # for its annual inspection mid-decking. Floor decking (3.2)
                    # carries ~60 days of float against the program finish, so
                    # this does NOT move the certificate of occupancy — it moves
                    # the framing tail, which is the part a viewer is looking at.
                    "exc_start": d(96),
                    "exc_end": d(105),
                    "description": "Tower crane unavailable — annual inspection at the leasing yard",
                },
                {
                    # Both windows are in the future relative to import day, so
                    # each has to be something a scheduler can legitimately book
                    # ahead: a named storm could not be. This is the contract's
                    # winter weather allowance — the anticipated adverse-weather
                    # days the owner and GC agree to carry in the schedule rather
                    # than argue about after the fact, which is how real
                    # construction calendars handle a weather-exposed winter.
                    #
                    # Placed over final inspection & handover (2.5), which carries
                    # 2 days of total float — the least of anything upstream of
                    # the certificate of occupancy. Ten calendar days always hold
                    # at least six working days, so the CO moves on whatever
                    # weekday the demo happens to be imported.
                    "exc_start": d(223),
                    "exc_end": d(232),
                    "description": "Winter weather allowance — contract adverse-weather stand-down",
                },
            ],
        },
        # concrete crew works a 4-day week (Mon-Thu = 1+2+4+8 = 15), weather-dependent
        {
            "slug": "concrete-crew",
            "name": "Concrete Crew (4-day)",
            "working_days": 15,
            "hours_per_day": 10.0,
        },
    ]
    _resources = [
        {
            "slug": "sam",
            "name": "Sam Okafor",
            "job_role": "Program Manager",
            "max_units": 1.0,
            "account": "sam",
            "calendar": "site",
        },
        {
            "slug": "diego",
            "name": "Diego Santos",
            "job_role": "Site Superintendent",
            "max_units": 1.0,
            "account": "diego",
            "calendar": "site",
        },
        {
            "slug": "tom",
            "name": "Tom Becker",
            "job_role": "Concrete Foreman",
            "max_units": 1.0,
            "account": "tom",
            "calendar": "concrete-crew",
        },
        {
            "slug": "nadia",
            "name": "Nadia Hassan",
            "job_role": "MEP Lead",
            "max_units": 1.0,
            "account": "nadia",
            "calendar": "site",
        },
        {
            "slug": "omar",
            "name": "Omar Aziz",
            "job_role": "Inspector",
            "max_units": 0.5,
            "account": "omar",
            "calendar": "site",
        },
        {
            "slug": "raj",
            "name": "Raj Mehta",
            "job_role": "Project Scheduler",
            "max_units": 1.0,
            "account": "raj",
            "calendar": "site",
        },
        {
            "slug": "ada",
            "name": "Ada Boyega",
            "job_role": "Owner's Rep (advisor)",
            "max_units": 0.1,
            "account": "ada",
            "calendar": "site",
        },
    ]

    sitework_project = {
        "slug": "bayside-sitework",
        "name": "Sitework & Structure",
        "code": "SITE",
        "description": "The below-grade and structural scope — site prep, foundation, and framing "
        "up to a topped-out structure.",
        "methodology": "WATERFALL",
        "start_date": d(0),
        "calendar": "site",
        "default_view": "SCHEDULE",
        # Forecast-trend + Monte Carlo run history (#3494, ADR-0211): the
        # window opens already past the mezzanine change order (the CPM
        # finish has crossed the fixed contract date) and drifts BACK toward
        # it through the rebaseline, ending where the live schedule and Monte
        # Carlo run land on import day (#5394): the CPM finish back inside the
        # contract date, the P80 still on it, the P95 past it. cpm/p50/p80/p95
        # keep the same start->end ordering throughout so the MC band stays
        # ordered at every point in the window.
        "forecast_history": {
            "days": 60,
            "commitment_finish": "A+40",
            "cpm_start": "A+55",
            "cpm_end": "A+35",
            "p50_start": "A+58",
            "p50_end": "A+37",
            "p80_start": "A+62",
            "p80_end": "A+40",
            "p95_start": "A+68",
            "p95_end": "A+44",
            "mc_iterations": 2500,
            "completion_ratio": 0.6,
        },
        "labels": SITEWORK_LABELS,
        "tasks": sw_tasks,
        "dependencies": sw_deps,
        # Only the contract baseline is declared here — a static row list with
        # no actor and no reason (#3495). The rebaseline is authored as a
        # `baseline.capture` beat in the events timeline below instead, dated
        # and attributed to the crew member already narrating the mezzanine
        # change order, paired with the task.comment that gives the reason. It
        # supersedes this one (`is_active: True` on the beat deactivates this
        # baseline) the moment it replays.
        "baselines": [
            {
                "name": "Contract baseline",
                # Superseded by the rebaseline: kept for the change-order claim but
                # no longer the active overlay (only one active baseline per project).
                "is_active": False,
                "captured_at": d(2),
                "tasks": sw_contract,
            },
        ],
        "risks": [
            {
                "slug": "weather",
                "title": "Weather delays outdoor phases",
                "status": "OPEN",
                "probability": 4,
                "impact": 3,
                "category": "EXTERNAL",
                "response": "MITIGATE",
                "mitigation_due_date": d(135),
                "owner": "sam",
                "trigger": "NWS issues a hazardous-weather outlook covering a scheduled pour "
                "or steel-pick window, or sustained winds forecast above 25 mph.",
                "contingency": "Stand the site down and reschedule into the next clear window. "
                "The contract's winter weather allowance is already carried on the site calendar; "
                "it is the constraint that pushes the certificate of occupancy, and days beyond "
                "it are the ones that become a time-extension request.",
                "tasks": ["2.3", "2.4"],
            },
            {
                "slug": "soil-conditions",
                "title": "Unsuitable bearing material at excavation",
                "description": "The east footing sits over a mapped alluvial channel; if bearing "
                "comes back below the design assumption the footing has to be taken deeper.",
                # The one REALIZED risk in the pack (#3097). Every other risk here
                # either never fired or was closed out by its mitigation, and a
                # register in which nothing ever goes wrong teaches a PM nothing
                # about what a register is for. Here the mitigation *failed* — the
                # survey found the soft layer but could not prevent it — the
                # contingency fired, and 2.1 carries the overrun as variance
                # against the contract baseline (5 planned, 8 actual).
                # Starting state; risk.status walks it OPEN -> MITIGATING -> CLOSED.
                "status": "OPEN",
                "probability": 2,
                "impact": 4,
                "category": "TECHNICAL",
                "response": "MITIGATE",
                "owner": "tom",
                "mitigation_due_date": d(34),
                "trigger": "Geotech logs allowable bearing below the 2,500 psf design assumption "
                "at any footing location.",
                "contingency": "Over-excavate the soft zone and replace with engineered fill, "
                "taking the east footing down to competent strata. Budgeted at 3 crew-days "
                "against the foundation contingency allowance; no change order to the owner.",
                "notes": "REALIZED. The mitigation was a spot geotech survey ahead of rebar. It "
                "found the soft layer but did not prevent it: bearing came back at 1,800 psf "
                "against a 2,500 psf design assumption, so the footing could not be built as "
                "drawn. Contingency fired on day 34 — the east footing was over-excavated and "
                "backfilled with engineered fill, and excavation ran 5 days to 8. Closed once "
                "the plate-load re-test passed at depth.",
                "tasks": ["2.1"],
            },
            {
                "slug": "permit-delay",
                "title": "Building permit approval slips",
                "description": "The municipal permit office is running 3 weeks behind; gates site prep sign-off.",
                "status": "OPEN",
                "probability": 3,
                "impact": 5,
                "category": "EXTERNAL",
                "response": "MITIGATE",
                "owner": "sam",
                "mitigation_due_date": d(26),
                "trigger": 'Permit still shows "in review" on the municipal portal 10 working '
                "days before site-prep sign-off is due.",
                "contingency": "Request a partial foundation-only permit so excavation can start "
                "against the approved civil package while the building permit finishes review.",
                "tasks": ["1.4"],
            },
            {
                "slug": "labor",
                "title": "Concrete crew availability",
                "status": "OPEN",
                "probability": 3,
                "impact": 3,
                "category": "ORGANIZATIONAL",
                "response": "MITIGATE",
                "owner": "tom",
                "tasks": ["2.3"],
            },
            {
                "slug": "design-change",
                "title": "Owner-requested design change order",
                "status": "OPEN",
                "probability": 3,
                "impact": 4,
                "category": "PROJECT_MANAGEMENT",
                "response": "MITIGATE",
                "mitigation_due_date": d(92),
                "owner": "diego",
                "tasks": ["3.1"],
            },
            {
                "slug": "crane-availability",
                "title": "Tower crane scheduling conflict",
                # Starting state; risk.status walks it OPEN -> MITIGATING -> RESOLVED.
                "status": "OPEN",
                "probability": 2,
                "impact": 3,
                "category": "ORGANIZATIONAL",
                "response": "MITIGATE",
                "owner": "tom",
                "trigger": "The leasing yard cannot confirm the tower crane for a booked pick week.",
                "contingency": "Fall back to the 90-ton mobile crane for the light picks and "
                "resequence roof steel behind decking. Costs a week of double-handling, which the "
                "framing float absorbs.",
                "notes": "Crane window booked and confirmed for the structural phase. The annual "
                "inspection stand-down is on the site calendar; framing carries enough float to "
                "absorb it without moving the certificate of occupancy.",
                "tasks": ["3.3"],
            },
            {
                "slug": "material-escalation",
                "title": "Steel & concrete price escalation",
                "status": "ACCEPTED",
                "probability": 4,
                "impact": 3,
                "category": "EXTERNAL",
                "response": "ACCEPT",
                "owner": "omar",
                "tasks": ["3.2"],
            },
        ],
    }

    building_project = {
        "slug": "bayside-building",
        "name": "Building & Fit-out",
        "code": "BLDG",
        "description": "The interior scope — MEP rough-in, finishes, and commissioning through to a "
        "certificate of occupancy. Every task is gated on the structure passing framing inspection.",
        "methodology": "WATERFALL",
        "start_date": d(0),
        "calendar": "site",
        "default_view": "SCHEDULE",
        "labels": BUILDING_LABELS,
        "tasks": bd_tasks,
        "dependencies": bd_deps,
        "baselines": [
            {
                "name": "Contract baseline",
                "is_active": True,
                "captured_at": d(2),
                # Captured at award; the current plan carries the +9 slip that
                # propagated across the boundary from the structure change order +
                # weather, so the fit-out variance reads the cross-project cascade.
                "tasks": bd_contract,
            }
        ],
        "risks": [
            {
                "slug": "supply-chain",
                "title": "MEP equipment supply delay",
                "status": "MITIGATING",
                "probability": 3,
                "impact": 5,
                "category": "EXTERNAL",
                "response": "MITIGATE",
                "owner": "nadia",
                "mitigation_due_date": d(120),
                "trigger": "Quoted lead time on the rooftop units exceeds 16 weeks, or the vendor "
                "misses a confirmed ship date.",
                "contingency": "Release the alternate manufacturer already approved in the "
                "submittal, and set the units after the building is dried in rather than before.",
                "tasks": ["1.4"],
            },
            {
                "slug": "electrical-inspection",
                "title": "Electrical rough-in inspection rework",
                "status": "MITIGATING",
                "probability": 3,
                "impact": 3,
                "category": "TECHNICAL",
                "response": "MITIGATE",
                "mitigation_due_date": d(102),
                "owner": "nadia",
                "tasks": ["1.5"],
            },
            {
                "slug": "subcontractor-default",
                "title": "MEP subcontractor financial risk",
                "description": "Primary MEP sub is over-extended; default would strand the rough-in.",
                "status": "OPEN",
                "probability": 2,
                "impact": 5,
                "category": "EXTERNAL",
                "response": "TRANSFER",
                "owner": "sam",
                "trigger": "The sub misses two consecutive payment-application cycles, or its "
                "surety declines to extend the bond at renewal.",
                # The only TRANSFER response in any bundled pack, and the reason
                # the response taxonomy has four values rather than three (#3097).
                # TRANSFER does not mean the risk went away — it means somebody
                # else now carries the cost of it, on stated terms.
                "contingency": "The bond is called and the surety completes the rough-in with a "
                "replacement sub of its choosing.",
                "notes": "TRANSFERRED, not mitigated. The MEP subcontract was written to require a "
                "100% payment-and-performance bond from an A-rated surety before mobilization, so "
                "the financial exposure of a default sits with the surety rather than the owner. "
                "What is NOT transferred is the schedule: replacing a defaulted sub mid-rough-in "
                "still costs an estimated 4-6 weeks, which is why this stays OPEN at probability 2 "
                "and impact 5 rather than being closed out on the strength of the bond.",
                "tasks": ["1.4"],
            },
            {
                "slug": "commissioning-delay",
                "title": "Building-systems commissioning slips occupancy",
                "status": "OPEN",
                "probability": 3,
                "impact": 4,
                "category": "TECHNICAL",
                "response": "MITIGATE",
                "owner": "diego",
                "tasks": ["2.4"],
            },
        ],
    }

    return {
        "schema_version": "2.0",
        "program": {
            "slug": "bayside-civic-center",
            "name": "Bayside Civic Center Construction",
            "description": "Waterfall-only sample — a two-project program (structure + fit-out) joined by "
            "cross-project dependencies, with all four dependency types, three-point estimates, a "
            "contract baseline plus a change-order rebaseline, and a resource calendar.",
            "methodology": "WATERFALL",
            "color": "#B5651D",
            "lead": "sam",
            "mc_history_enabled": True,
            "mc_history_attribution_audience": "scheduler_plus",
        },
        "accounts": _accounts(
            [
                (ns, p)
                for p in [
                    ("sam", "Sam Okafor", "OWNER"),
                    ("diego", "Diego Santos", "ADMIN"),
                    ("raj", "Raj Mehta", "SCHEDULER"),
                    ("tom", "Tom Becker", "MEMBER"),
                    ("nadia", "Nadia Hassan", "MEMBER"),
                    ("omar", "Omar Aziz", "MEMBER"),
                    ("ada", "Ada Boyega", "VIEWER"),
                ]
            ]
        ),
        "calendars": _calendars,
        "resources": _resources,
        # Program-level cross-project risk: a structure slip cascades into fit-out.
        "risks": [
            {
                "slug": "structure-cascade",
                "title": "Structure slip cascades into fit-out",
                "description": "Any framing-inspection slip pushes the entire interior fit-out project right, "
                "since every MEP and finish task is gated on the structure across the project boundary.",
                "status": "MITIGATING",
                "probability": 4,
                "impact": 4,
                "category": "ORGANIZATIONAL",
                "response": "MITIGATE",
                "mitigation_due_date": d(98),
                "owner": "sam",
                "trigger": "Framing inspection (sitework 3.4) forecasts later than its rebaseline "
                "finish, or fails and needs a re-inspection cycle.",
                "contingency": "Mobilize electrical rough-in against a partial structural release "
                "for the completed bays — the -3 day lead on that cross-project edge already "
                "assumes the overlap; widening it is the lever if the gate slips further.",
                "tasks": ["bayside-sitework:3.4", "bayside-building:1.1"],
            },
            {
                "slug": "inspection-fail",
                "title": "Framing inspection rework",
                "status": "OPEN",
                "probability": 2,
                "impact": 4,
                "category": "TECHNICAL",
                "response": "ACCEPT",
                "owner": "diego",
                "tasks": ["bayside-sitework:3.4"],
            },
        ],
        "projects": [sitework_project, building_project],
        "events": events,
    }


# ---------------------------------------------------------------------------
# #619 Helios CRM Replacement — hybrid-small
# ---------------------------------------------------------------------------


def _helios_story(
    i: int,
    name: str,
    override: dict[str, object],
    labels: dict[str, list[str]],
    links: dict[str, list[dict[str, str]]],
) -> dict:
    """Build-phase story ``2.<i>``: the formula placement, then its override."""
    sidx = i % 3
    state = ["COMPLETED", "ACTIVE", "PLANNED"][sidx]
    status = {
        "COMPLETED": "COMPLETE",
        "ACTIVE": "IN_PROGRESS",
        "PLANNED": "BACKLOG",
    }[state]
    points = override.get("story_points", [3, 5, 8][i % 3])
    story = {
        "wbs_path": f"2.{i}",
        "name": name,
        "type": "story",
        "status": status,
        "percent_complete": {
            "COMPLETE": 100.0,
            "IN_PROGRESS": 40.0,
            "BACKLOG": 0.0,
        }[status],
        "story_points": points,
        # A working-day duration so the story has real width on the schedule
        # once the sprint-window floor (ADR-0168) positions it — without one a
        # story defaults to a 1-day sliver. Scaled ~points/2 and kept inside the
        # ~10-working-day sprint so the parallel stories all fit their window.
        "duration": {2: 2, 3: 2, 5: 3, 8: 5}[points],
        # Two engineers share the build; the timeline then load-balances a
        # couple of stories between them as sprints fill up.
        "assignee": ["mei", "nadia"][i % 2],
        "sprint": f"he-sprint-{sidx + 1}",
        "delivery_mode": "scrum",
        "governance_class": "flow",
    }
    story.update(override)
    if story.get("sprint") is None:
        del story["sprint"]
    if f"2.{i}" in labels:
        story["labels"] = labels[f"2.{i}"]
    if f"2.{i}" in links:
        story["links"] = links[f"2.{i}"]
    return story


def _add_helios_cutover(tasks: list, deps: list, opens_on: str) -> None:
    """Append the cutover tasks ``6.1``-``6.3`` and their FS chain."""
    cutover = [
        # (name, duration, optimistic, pessimistic)
        ("Production data migration", 4, 3, 12),
        ("User acceptance testing", 5, 4, 15),
        ("Go-live readiness review", 2, 1, 6),
    ]
    for i, (name, ml, opt, pess) in enumerate(cutover, start=1):
        wbs = f"6.{i}"
        row: dict[str, object] = {
            "wbs_path": wbs,
            "name": name,
            "status": "NOT_STARTED",
            "duration": ml,
            "estimate": {"optimistic": opt, "most_likely": ml, "pessimistic": pess},
            "governance_class": "gated",
            "delivery_mode": "waterfall",
            "assignee": "ivan",
        }
        if i == 1:
            # Opens after Build Sprint 3 closes (D(101)).
            row["planned_start"] = opens_on
        tasks.append(row)
        if i > 1:
            deps.append(
                {
                    "predecessor": f"6.{i - 1}",
                    "successor": wbs,
                    "dep_type": "FS",
                    "lag": 0,
                }
            )


def _build_helios_v20() -> dict:
    ns = "helios"
    tasks, deps = [], []

    # Categorical label palette (ADR-0400) + attachments by wbs.
    helios_labels = [
        {"slug": "migration", "name": "Data migration", "color": "cyan", "position": 0},
        {
            "slug": "integration",
            "name": "Integration",
            "color": "purple",
            "position": 1,
        },
        {"slug": "compliance", "name": "Compliance", "color": "amber", "position": 2},
        {"slug": "core", "name": "Core CRM", "color": "blue", "position": 3},
    ]
    helios_task_labels = {
        "1.5": ["migration"],  # Data model design — the migration contract
        "2.3": ["core"],  # Lead pipeline
        "2.4": ["integration"],  # Email sync
        "2.13": ["compliance"],  # Audit log
        "2.14": ["integration", "compliance"],  # SSO integration
        "2.17": ["migration"],  # Data migration run
        "2.18": ["migration"],  # Cutover rehearsal
    }
    # Informational relations (ADR-0455): non-scheduling "see also" cross-references
    # between build stories. Kept few and meaningful. wbs -> [{target, link_type, note}].
    helios_task_links = {
        # SSO-provisioned identities land on the role-permission model.
        "2.14": [
            {
                "target": "2.6",
                "link_type": "relates_to",
                "note": "SSO-provisioned identities map onto the role-permission model — "
                "design them together.",
            }
        ],
        # The audit log captures the auth events SSO emits.
        "2.13": [
            {
                "target": "2.14",
                "link_type": "relates_to",
                "note": "The audit log records the SSO authentication events — align the "
                "event schema.",
            }
        ],
    }

    # Anchor placed inside the active build sprint (#1253): the planning phase and
    # Build Sprint 1 sit in the past, Build Sprint 2 (days 74-87) brackets "today"
    # at day 81, and Build Sprint 3 is ahead.
    anchor = 81

    def D(offset: int) -> str:
        return d(offset, anchor)

    def T(offset: int, hour: int = 10, minute: int = 0) -> str:
        return ts(offset, hour, minute, anchor)

    # Planning phase (waterfall) — already COMPLETE.
    planning = [
        ("Discovery interviews", 6),
        ("Current-state analysis", 5),
        ("Target architecture", 7),
        ("Vendor selection", 5),
        ("Data model design", 6),
        ("Tooling & environments", 4),
    ]
    tasks.append(
        {
            "wbs_path": "1",
            "name": "Planning",
            "governance_class": "gated",
            "delivery_mode": "waterfall",
        }
    )
    # Realized slip (#1784): vendor selection ran long, pushing 1.4-1.6 three
    # days right of the plan captured at kickoff. Baseline rows keep the
    # ORIGINAL dates; the current plan carries the slip, so the program rollup's
    # variance KPIs have real drift to show over the completed phase.
    baseline_rows = []
    cursor = 0
    prev = None
    for i, (name, ml) in enumerate(planning, start=1):
        wbs = f"1.{i}"
        slip = 3 if i >= 4 else 0
        tasks.append(
            {
                "wbs_path": wbs,
                "name": name,
                "status": "COMPLETE",
                "percent_complete": 100.0,
                "duration": ml,
                "planned_start": D(cursor + slip),
                "estimate": three_point(ml),
                "governance_class": "gated",
                "delivery_mode": "waterfall",
                "assignee": "ivan",
            }
        )
        if wbs in helios_task_labels:
            tasks[-1]["labels"] = helios_task_labels[wbs]
        baseline_rows.append(
            {"task": wbs, "start": D(cursor), "finish": D(cursor + ml), "duration": ml}
        )
        if prev:
            deps.append(
                {"predecessor": prev, "successor": wbs, "dep_type": "FS", "lag": 0}
            )
        prev = wbs
        cursor += ml

    # Planning-gate milestone: closes the waterfall phase (FS off 1.6) so the
    # program rollup's milestone health has a completed marker to report.
    tasks.append(
        {
            "wbs_path": "3",
            "name": "Planning gate approved",
            "status": "COMPLETE",
            "percent_complete": 100.0,
            "is_milestone": True,
            "planned_start": D(37),
            "governance_class": "gated",
            "delivery_mode": "milestone",
        }
    )
    deps.append({"predecessor": "1.6", "successor": "3", "dep_type": "FS", "lag": 0})

    # Build phase (agile) — 4 sprints, 2 closed / 1 active / 1 planned.
    tasks.append(
        {
            "wbs_path": "2",
            "name": "Build",
            "governance_class": "flow",
            "delivery_mode": "scrum",
        }
    )
    stories = [
        "Account import",
        "Contact dedupe",
        "Lead pipeline",
        "Email sync",
        "Dashboards",
        "Role permissions",
        "Activity timeline",
        "Mobile app",
        "Reporting export",
        "Workflow rules",
        "Custom fields",
        "Bulk edit",
        "Audit log",
        "SSO integration",
        "Notification center",
        "Search & filters",
        "Data migration run",
        "Cutover rehearsal",
        # The mitigation task for risk:migration-risk (#3097). A mitigation with
        # no task behind it is a sentence in a register; this one is scheduled,
        # pointed, and had to displace "Custom fields" out of Sprint 3 to fit —
        # which is the part a PM actually needs to see, because mitigation
        # always costs somebody else's scope.
        "Migration dry-run harness",
        # Build Sprint 0 (#5394): the foundation work the build started with. A
        # second closed sprint gives the velocity forecast two observations, so
        # Monte Carlo has throughput variance to sample instead of one flat date.
        "Sandbox org provisioning",
        "Config-as-code pipeline",
        "Test data fixtures",
    ]
    sprints = [
        {
            # The team's first build sprint (#5394): ramp-up work at a lower pace
            # than Sprint 1, which is what gives the velocity history its spread.
            "slug": "he-sprint-0",
            "name": "Build Sprint 0",
            "goal": "Stand the build up: a sandbox org, a pipeline that deploys CRM "
            "configuration from version control, and test data the stories can use.",
            "state": "COMPLETED",
            "start_date": D(46),
            "finish_date": D(59),
            # 13 completed (== the member COMPLETE sum), all of it committed.
            "committed_points": 13,
            "completed_points": 13,
            "capacity_points": 24,
        },
        {
            "slug": "he-sprint-1",
            "name": "Build Sprint 1",
            # Helios sprints ran without goals (#3097), which left the PARTIAL
            # close on Sprint 1 unexplained: a goal_outcome is only meaningful
            # against a goal somebody actually wrote down.
            "goal": "An account manager can work a lead end to end — capture, stage "
            "transitions, and an activity trail they can hand to a colleague.",
            "state": "COMPLETED",
            "start_date": D(60),
            "finish_date": D(73),
            # 21 completed (== the member COMPLETE sum) plus Email sync (2.4,
            # 3 pts) committed but carried into Sprint 2 -> PARTIAL close.
            "committed_points": 24,
            "completed_points": 21,
            "capacity_points": 32,
        },
        {
            "slug": "he-sprint-2",
            "name": "Build Sprint 2",
            "goal": "A pilot team can run a full week in Helios without falling back "
            "to the legacy CRM — email in the timeline, permissions that hold.",
            "state": "ACTIVE",
            "start_date": D(74),
            "finish_date": D(87),
            # Activation-time members (2.1/2.4/2.7/2.10 = 18 pts); the audit-log
            # story (2.13) was injected mid-sprint and accepted, so it sits
            # outside the commitment.
            "committed_points": 18,
            "capacity_points": 32,
        },
        {
            "slug": "he-sprint-3",
            "name": "Build Sprint 3",
            "goal": "Prove the cutover before we are committed to it: a full migration "
            "dry run against production-shaped data, reconciled record for record.",
            "state": "PLANNED",
            "start_date": D(88),
            "finish_date": D(101),
            "capacity_points": 32,
            # The sprint -> milestone bridge the program rollup reads: Sprint 3
            # drives toward the go-live milestone.
            "target_milestone": "4",
        },
    ]
    # Final-state overrides by wbs (#1784), on top of the formula placement, so
    # sprint aggregates reconcile with member stories: Sprint 1 varies its points
    # (COMPLETE sum 21); Sprint 2 reads as a mid-flight board (a completed
    # carryover, one story in review, ragged in-progress percentages, an
    # untouched injection); Sprint 3 varies its points and fits capacity (32).
    # 2.16 is declared at its post-replay state: the injection was REJECTED out
    # of the sprint, so it ends BACKLOG with no sprint at all.
    overrides: dict[str, dict[str, object]] = {
        # Build Sprint 1 (COMPLETED, sum 21).
        "2.3": {"story_points": 5},
        "2.6": {"story_points": 3},
        "2.9": {"story_points": 5},
        "2.12": {"story_points": 2},
        "2.15": {"story_points": 3},
        "2.18": {"story_points": 3},
        # Build Sprint 2 (ACTIVE).
        "2.1": {"percent_complete": 60.0, "remaining_points": 2},
        "2.4": {
            "story_points": 3,
            "status": "COMPLETE",
            "percent_complete": 100.0,
        },
        "2.7": {"status": "REVIEW", "percent_complete": 85.0, "remaining_points": 1},
        "2.10": {"percent_complete": 30.0, "remaining_points": 4},
        "2.13": {"story_points": 3, "status": "NOT_STARTED", "percent_complete": 0.0},
        "2.16": {"status": "BACKLOG", "percent_complete": 0.0, "sprint": None},
        # Build Sprint 3 (PLANNED, sum 32 == capacity).
        "2.2": {"story_points": 5},
        "2.5": {"story_points": 8},
        "2.8": {"story_points": 8},
        "2.14": {"story_points": 5},
        "2.17": {"story_points": 3},
        # Displaced from Sprint 3 to make room for the migration dry-run harness:
        # same 3 points out as in, so the sprint still fits its 32-point capacity.
        "2.11": {"status": "BACKLOG", "percent_complete": 0.0, "sprint": None},
        # The mitigation task itself. The formula would place story 19 in the
        # ACTIVE sprint; it belongs in Sprint 3, ahead of the go-live gate.
        "2.19": {
            "story_points": 3,
            "status": "BACKLOG",
            "percent_complete": 0.0,
            "sprint": "he-sprint-3",
        },
        # Build Sprint 0 (COMPLETED, sum 13).
        "2.20": {
            "story_points": 5,
            "status": "COMPLETE",
            "percent_complete": 100.0,
            "sprint": "he-sprint-0",
        },
        "2.21": {
            "story_points": 5,
            "status": "COMPLETE",
            "percent_complete": 100.0,
            "sprint": "he-sprint-0",
        },
        "2.22": {
            "story_points": 3,
            "status": "COMPLETE",
            "percent_complete": 100.0,
            "sprint": "he-sprint-0",
        },
    }
    for i, name in enumerate(stories, start=1):
        tasks.append(
            _helios_story(
                i,
                name,
                overrides.get(f"2.{i}", {}),
                helios_task_labels,
                helios_task_links,
            )
        )
    # cross-phase dependency: the data-migration story depends on the planning data-model task
    deps.append({"predecessor": "1.5", "successor": "2.17", "dep_type": "FS", "lag": 0})

    # Go-live milestone: gated by the last build story (cutover rehearsal) and
    # targeted by Build Sprint 3 — the forecast_history commitment date below.
    tasks.append(
        {
            "wbs_path": "4",
            "name": "CRM go-live",
            "is_milestone": True,
            "planned_start": D(116),
            "governance_class": "gated",
            "delivery_mode": "milestone",
        }
    )
    deps.append({"predecessor": "2.18", "successor": "4", "dep_type": "FS", "lag": 0})

    # Cutover phase (#5394): the waterfall work between the last build sprint and
    # go-live. Monte Carlo forecasts committed work only (ADR-0057), so Sprint 3's
    # BACKLOG stories never reach the finish; this phase is what does. Its
    # right-skewed estimates are the honest shape of a production cutover (slips
    # late, rarely lands early), and they put the forecast a few days past the
    # A+35 commitment, which is the drift the forecast_history below records.
    tasks.append(
        {
            "wbs_path": "6",
            "name": "Cutover",
            "governance_class": "gated",
            "delivery_mode": "waterfall",
        }
    )
    _add_helios_cutover(tasks, deps, D(102))
    # The production run executes the migration the build rehearsed.
    deps.append({"predecessor": "2.17", "successor": "6.1", "dep_type": "FS", "lag": 0})
    deps.append({"predecessor": "2.19", "successor": "6.1", "dep_type": "FS", "lag": 0})
    deps.append({"predecessor": "6.3", "successor": "4", "dep_type": "FS", "lag": 0})

    # --- event timeline ----------------------------------------------------
    # Hybrid history: the finished waterfall plan hands off to the agile build, a
    # build story takes a non-linear review path, the two engineers load-balance,
    # a mid-sprint injection is *rejected* (deferred to a later release), and the
    # build-phase risks resolve as defects are found and fixed. ``anchor`` = 81.
    def task(wbs: str) -> str:
        return f"task:helios:{wbs}"

    def sprint(slug: str) -> str:
        return f"sprint:helios:{slug}"

    events: list[dict] = [
        # Risks identified at kickoff, before any sprint opens.
        _ev(
            T(2, 10, 0),
            "risk.note",
            "risk:vendor-lockin",
            "ivan",
            body="Identified at kickoff, not new: the platform's "
            "custom-object model (1.4) and the workflow-automation layer "
            "(2.14) are both proprietary to this vendor. Mitigating by "
            "keeping the data-export path documented and current as we "
            "build, so a future migration off the platform isn't blocked "
            "on figuring that out from scratch.",
        ),
        _ev(
            T(2, 10, 15),
            "risk.note",
            "risk:team-ramp",
            "ivan",
            body="Two of four build engineers are new to this platform's "
            "scripting model. Accepting the ramp cost rather than "
            "resequencing the plan around it — pairing the two new "
            "engineers with Mei on the first sprint's stories is the "
            "informal mitigation, not a tracked task.",
        ),
        # The plan-to-build bridge: the data model from planning is the contract
        # the migration story will build against.
        _ev(
            T(75, 9, 0),
            "task.comment",
            task("2.17"),
            "ivan",
            body="The data model from planning (1.5) is the contract for the migration "
            "run — freezing it before Sprint 3 picks this up.",
        ),
        # The mitigation arc (#3097): a risk that moves because somebody put a
        # task behind it, and paid for that task with other scope.
        _ev(
            T(76, 11, 0),
            "risk.note",
            "risk:migration-risk",
            "mei",
            body="Profiled the legacy export over the weekend. Roughly 4% of contacts "
            "point at accounts that no longer exist, and there is no rule in the "
            "mapping doc for them. We are not finding that out during the cutover "
            "window — I want a full dry run against a production snapshot first.",
        ),
        _ev(
            T(76, 15, 0),
            "task.comment",
            task("2.19"),
            "jordan",
            body="Taking the dry-run harness into Sprint 3 with a 99.9% reconciliation "
            "bar on accounts and contacts. Sprint 3 was already at capacity, so Custom "
            "fields goes back to the backlog — this is worth more than that is.",
        ),
        _ev(
            T(76, 15, 30),
            "risk.status",
            "risk:migration-risk",
            "mei",
            to="MITIGATING",
        ),
        # Build Sprint 0 — the ramp-up sprint: foundation work, closed MET.
        _ev(T(46, 9, 0), "sprint.activate", sprint("he-sprint-0"), "jordan"),
        _ev(T(47, 10, 0), "task.status", task("2.20"), "nadia", to="IN_PROGRESS"),
        _ev(T(48, 10, 0), "task.status", task("2.21"), "mei", to="IN_PROGRESS"),
        _ev(T(51, 16, 0), "task.status", task("2.20"), "nadia", to="COMPLETE"),
        _ev(T(52, 10, 0), "task.status", task("2.22"), "nadia", to="IN_PROGRESS"),
        _ev(
            T(55, 14, 0),
            "task.comment",
            task("2.21"),
            "mei",
            body="Config pipeline deploys to the sandbox on every merge now. Slower "
            "going than planned — the vendor's metadata API needs a retry wrapper.",
        ),
        _ev(T(56, 16, 0), "task.status", task("2.21"), "mei", to="COMPLETE"),
        _ev(T(57, 15, 0), "task.status", task("2.22"), "nadia", to="COMPLETE"),
        _ev(
            T(59, 17, 0),
            "sprint.close",
            sprint("he-sprint-0"),
            "jordan",
            goal_outcome="MET",
        ),
        # Build Sprint 1 — activate, a hero story with a real review bounce, close.
        _ev(T(60, 9, 0), "sprint.activate", sprint("he-sprint-1"), "jordan"),
        _ev(
            T(61, 9, 0),
            "task.comment",
            task("2.3"),
            "nadia",
            body="Starting the lead pipeline — stages, transitions, and the rollup.",
        ),
        _ev(T(62, 10, 0), "task.status", task("2.3"), "nadia", to="IN_PROGRESS"),
        _ev(
            T(66, 15, 0),
            "task.comment",
            task("2.3"),
            "nadia",
            body="Pipeline and stage automation done. PR up.",
        ),
        _ev(T(66, 15, 30), "task.status", task("2.3"), "nadia", to="REVIEW"),
        _ev(
            T(67, 11, 0),
            "task.comment",
            task("2.3"),
            "mei",
            body="Review: stage transitions don't fire the activity hook, so the "
            "timeline misses them. Sending it back. @helios-nadia",
        ),
        _ev(T(67, 11, 30), "task.status", task("2.3"), "mei", to="IN_PROGRESS"),
        _ev(
            T(70, 14, 0),
            "task.comment",
            task("2.3"),
            "nadia",
            body="Wired stage transitions into the activity stream. Re-review please.",
        ),
        _ev(T(70, 14, 30), "task.status", task("2.3"), "nadia", to="REVIEW"),
        _ev(
            T(71, 16, 0),
            "task.comment",
            task("2.3"),
            "mei",
            body="Looks good now. Merged.",
        ),
        _ev(T(71, 16, 30), "task.status", task("2.3"), "mei", to="COMPLETE"),
        # Integration defects: found and fixed during the sprint (the realized risk).
        _ev(
            T(64, 10, 0),
            "risk.status",
            "risk:integration-defects",
            "mei",
            to="MITIGATING",
        ),
        _ev(
            T(72, 15, 45),
            "risk.note",
            "risk:integration-defects",
            "mei",
            body="All three field-mapping defects from the integration "
            "suite are fixed and re-verified against the sandbox org — "
            "the rework cost the ~4 days already logged, nothing further. "
            "Closing this out.",
        ),
        _ev(
            T(72, 16, 0),
            "risk.status",
            "risk:integration-defects",
            "mei",
            to="RESOLVED",
        ),
        # Sprint 1 closes PARTIAL: Email sync (2.4, 3 pts, finishing in Sprint 2)
        # misses the boundary — the shortfall behind 21-of-24.
        _ev(
            T(72, 11, 0),
            "task.comment",
            task("2.4"),
            "mei",
            body="Email sync won't clear review before the boundary — the IMAP "
            "provider quirks keep multiplying. Carrying it into Sprint 2.",
        ),
        _ev(
            T(73, 17, 0),
            "sprint.close",
            sprint("he-sprint-1"),
            "jordan",
            goal_outcome="PARTIAL",
        ),
        # Retro after the PARTIAL close: the carryover lesson plus a cadence fix.
        _ev(
            T(73, 17, 30),
            "retro.action",
            sprint("he-sprint-1"),
            "jordan",
            assignee="mei",
            points=2,
            body="Pad estimates for third-party integrations — Email sync carried "
            "over on IMAP provider quirks.",
        ),
        _ev(
            T(73, 17, 45),
            "retro.action",
            sprint("he-sprint-1"),
            "ivan",
            assignee="ivan",
            points=1,
            notes="Sprint 1 closed PARTIAL. Email sync carried over on IMAP "
            "provider quirks nobody had budgeted estimate slack for, and "
            "the review queue backed up in the last two days because "
            "nothing was reviewed earlier in the sprint. Padding "
            "third-party integration estimates and starting the review "
            "pass by mid-sprint are both going into Sprint 2's plan.",
            body="Start the review pass by mid-sprint so stories don't stack up on "
            "the final two days.",
        ),
        # Build Sprint 2 (active) — the carryover lands, a load-balancing
        # reassignment, a *rejected* mid-sprint injection the team defers to
        # protect the goal, and an *accepted* one it can absorb.
        _ev(
            T(74, 9, 0),
            "task.comment",
            task("2.4"),
            "mei",
            body="Picking Email sync back up first thing this sprint.",
        ),
        _ev(T(74, 9, 30), "task.status", task("2.4"), "mei", to="IN_PROGRESS"),
        _ev(
            T(78, 9, 0),
            "task.comment",
            task("2.7"),
            "ivan",
            body="Nadia's carrying three active stories — @helios-mei moving "
            "Activity timeline to you to keep the sprint flowing.",
        ),
        _ev(T(78, 9, 5), "task.assign", task("2.7"), "ivan", assignee="mei"),
        _ev(
            T(76, 9, 0),
            "task.comment",
            task("2.16"),
            "jordan",
            body="Sales is asking for Search & filters now — pulling it into the sprint.",
        ),
        _ev(
            T(76, 9, 5), "sprint.scope_inject", task("2.16"), "jordan", goal_impact=True
        ),
        _ev(T(77, 10, 0), "task.status", task("2.16"), "mei", to="IN_PROGRESS"),
        _ev(
            T(79, 15, 0),
            "task.comment",
            task("2.16"),
            "ivan",
            body="This pushes us well past capacity and risks the sprint goal. "
            "Deferring it to the next release.",
        ),
        _ev(T(79, 15, 5), "sprint.scope_resolve", task("2.16"), "ivan", to="REJECTED"),
        _ev(T(79, 15, 10), "task.status", task("2.16"), "mei", to="BACKLOG"),
        _ev(
            T(79, 15, 30),
            "risk.status",
            "risk:scope-injection",
            "jordan",
            to="MITIGATING",
        ),
        _ev(
            T(79, 15, 35),
            "risk.note",
            "risk:scope-injection",
            "jordan",
            body="Search & filters landing mid-sprint is exactly this risk "
            "— Sales asked for it and it went in before anyone checked "
            "capacity. Rejecting the injection and sending it to the "
            "backlog held the sprint goal; raising to mitigating to make "
            "the pattern visible rather than let it repeat quietly.",
        ),
        # Recent beats — the demo reaches import day: the carryover completes,
        # and a second injection (the audit log) is accepted because the freed
        # capacity can absorb it.
        _ev(
            T(80, 9, 0),
            "task.comment",
            task("2.13"),
            "jordan",
            body="Compliance flagged the audit log for the pilot go/no-go — "
            "@helios-ivan pulling it into this sprint.",
        ),
        _ev(
            T(80, 9, 5),
            "sprint.scope_inject",
            task("2.13"),
            "jordan",
            goal_impact=False,
        ),
        _ev(
            T(80, 11, 0),
            "task.comment",
            task("2.13"),
            "ivan",
            body="We can absorb it — Email sync is closing out early. Accepting "
            "the injection.",
        ),
        _ev(T(80, 11, 5), "sprint.scope_resolve", task("2.13"), "ivan", to="ACCEPTED"),
        _ev(
            T(80, 15, 0),
            "task.comment",
            task("2.4"),
            "mei",
            body="OAuth refresh and folder mapping are solid — merged. The "
            "carryover is done.",
        ),
        _ev(T(80, 15, 30), "task.status", task("2.4"), "mei", to="COMPLETE"),
    ]

    return {
        "schema_version": "2.0",
        "program": {
            "slug": "helios-crm-replacement",
            "name": "Helios CRM Replacement",
            "description": "Hybrid-small sample — a completed waterfall planning phase feeding an "
            "agile build phase, with a cross-phase dependency.",
            "methodology": "HYBRID",
            "color": "#2E8B8B",
            "lead": "jordan",
        },
        "accounts": _accounts(
            [
                (ns, p)
                for p in [
                    ("jordan", "Jordan Blake", "OWNER"),
                    ("ivan", "Ivan Petrov", "ADMIN"),
                    ("raj", "Raj Mehta", "SCHEDULER"),
                    ("mei", "Mei Tanaka", "MEMBER"),
                    ("nadia", "Nadia Hassan", "MEMBER"),
                    ("ada", "Ada Boyega", "VIEWER"),
                ]
            ]
        ),
        "calendars": [
            {"slug": "helios-core", "name": "Helios core hours", "working_days": 31},
            {
                "slug": "helios-advisor",
                "name": "Helios advisor (Tue/Thu)",
                "working_days": 10,
                "hours_per_day": 6.0,
            },
        ],
        # Capacity profiles (#621): full-time engineers, a part-time architect who
        # advises through build, and a 10% executive advisor on a 2-day calendar.
        "resources": [
            {
                "slug": "ivan",
                "name": "Ivan Petrov",
                "job_role": "Solutions Architect",
                "max_units": 0.5,
                "account": "ivan",
                "calendar": "helios-core",
            },
            {
                "slug": "jordan",
                "name": "Jordan Blake",
                "job_role": "Product Owner",
                "max_units": 1.0,
                "account": "jordan",
                "calendar": "helios-core",
            },
            {
                "slug": "raj",
                "name": "Raj Mehta",
                "job_role": "Delivery Scheduler",
                "max_units": 1.0,
                "account": "raj",
                "calendar": "helios-core",
            },
            {
                "slug": "mei",
                "name": "Mei Tanaka",
                "job_role": "Engineer",
                "max_units": 1.0,
                "account": "mei",
                "calendar": "helios-core",
            },
            {
                "slug": "nadia",
                "name": "Nadia Hassan",
                "job_role": "Engineer",
                "max_units": 1.0,
                "account": "nadia",
                "calendar": "helios-core",
            },
            {
                "slug": "ada",
                "name": "Ada Boyega",
                "job_role": "Executive Advisor",
                "max_units": 0.1,
                "account": "ada",
                "calendar": "helios-advisor",
            },
        ],
        "projects": [
            {
                "slug": "helios",
                "name": "Helios CRM",
                "code": "HELIOS",
                "methodology": "HYBRID",
                "start_date": D(0),
                "calendar": "helios-core",
                "default_view": "OVERVIEW",
                # Forecast-trend history (#376): ~2 months of snapshots. The
                # go-live commitment (milestone 4, A+35) holds while the CPM
                # finish drifts a few days past it and the MC band widens right,
                # so total-float pressure turns negative near import day.
                "forecast_history": {
                    "days": 60,
                    "commitment_finish": D(116),
                    "cpm_start": D(111),
                    "cpm_end": D(119),
                    "p50_start": D(113),
                    "p50_end": D(121),
                    "p80_start": D(116),
                    "p80_end": D(126),
                    "p95_start": D(121),
                    "p95_end": D(133),
                    "mc_iterations": 2000,
                    # ~half the plan is done on import day: 6 planning tasks, the
                    # planning gate, Build Sprint 1's six stories, and the
                    # carried Email sync.
                    "completion_ratio": 0.5,
                },
                "labels": helios_labels,
                "tasks": tasks,
                "dependencies": deps,
                "sprints": sprints,
                "baselines": [
                    {
                        "name": "Kickoff baseline",
                        "is_active": True,
                        # Captured as planning began, before vendor selection
                        # slipped 1.4-1.6 three days right of it.
                        "captured_at": D(1),
                        "tasks": baseline_rows,
                    }
                ],
                "risks": [
                    {
                        "slug": "vendor-lockin",
                        "title": "Vendor lock-in (identified in planning)",
                        "status": "MITIGATING",
                        "probability": 3,
                        "impact": 4,
                        "category": "EXTERNAL",
                        "response": "MITIGATE",
                        "mitigation_due_date": D(96),
                        "owner": "ivan",
                        "tasks": ["1.4", "2.14"],
                    },
                    {
                        "slug": "migration-risk",
                        "title": "Legacy data migration fidelity",
                        "description": "17 years of legacy CRM data with no referential integrity "
                        "at the account-contact boundary. A lossy cutover is not recoverable once "
                        "the legacy system is decommissioned.",
                        # Starting state; risk.status walks it OPEN -> MITIGATING once
                        # the dry-run harness (2.19) is committed to Sprint 3.
                        "status": "OPEN",
                        "probability": 3,
                        "impact": 4,
                        "category": "TECHNICAL",
                        "response": "MITIGATE",
                        "owner": "mei",
                        "mitigation_due_date": D(101),
                        "trigger": "The dry run reconciles below 99.9% on accounts or contacts, or "
                        "any orphaned-record class has no mapping rule.",
                        "contingency": "Cut over on accounts and contacts only, and run the legacy "
                        "system read-only for one quarter while activity history backfills. Costs "
                        "the go-live date its clean break, but not the date itself.",
                        "notes": "Mitigated by a full dry run against a production snapshot (2.19), "
                        "scheduled into Sprint 3 ahead of the go-live gate. Custom fields moved to "
                        "the backlog to make room for it.",
                        "tasks": ["2.17", "2.19"],
                    },
                    {
                        "slug": "integration-defects",
                        "title": "CRM integration mapping defects (realized)",
                        "description": "Realized in the build phase: the integration suite found mapping defects.",
                        # Starting state; risk.status walks it OPEN → MITIGATING →
                        # RESOLVED as the defects are found and fixed mid-sprint.
                        "status": "OPEN",
                        "probability": 4,
                        "impact": 4,
                        "category": "TECHNICAL",
                        "response": "MITIGATE",
                        "owner": "mei",
                        "notes": "Realized: 3 field-mapping defects found in sprint 2; fixed, cost ~4 days of rework.",
                        "tasks": ["2.8"],
                    },
                    {
                        "slug": "scope-injection",
                        "title": "Late requirements injected into the build sprints",
                        "status": "OPEN",
                        "probability": 3,
                        "impact": 3,
                        "category": "PROJECT_MANAGEMENT",
                        "response": "MITIGATE",
                        "mitigation_due_date": D(78),
                        "owner": "jordan",
                        "tasks": ["2.16"],
                    },
                    {
                        "slug": "team-ramp",
                        "title": "Build-team ramp-up on the new stack",
                        "status": "ACCEPTED",
                        "probability": 2,
                        "impact": 3,
                        "category": "ORGANIZATIONAL",
                        "response": "ACCEPT",
                        "owner": "ivan",
                        "tasks": ["2.1"],
                    },
                ],
            }
        ],
        "events": events,
    }


def _collab_layer():
    """Load ``seed_collab_v21.py`` by path — ``scripts/seeds`` is not a package."""
    import importlib.util

    path = Path(__file__).resolve().parent / "seed_collab_v21.py"
    spec = importlib.util.spec_from_file_location("_seed_collab_v21", path)
    assert spec is not None and spec.loader is not None, f"cannot load {path}"
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _forecast_spread(seed: dict, file_key: str) -> dict:
    """Apply the Monte Carlo spread table (#5394); see ``forecast_spread.py``."""
    import importlib.util

    path = Path(__file__).resolve().parent / "forecast_spread.py"
    spec = importlib.util.spec_from_file_location("_seed_forecast_spread", path)
    assert spec is not None and spec.loader is not None, f"cannot load {path}"
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.apply_forecast_spread(seed, file_key)


def build_aurora() -> dict:
    """The Aurora fixture: the program above plus its v2.1 collaboration layer (#3603)."""
    return _collab_layer().apply_aurora(_build_aurora_v20())


def build_bayside() -> dict:
    """The Bayside fixture: the program above plus its v2.1 collaboration layer (#3603)."""
    return _forecast_spread(
        _collab_layer().apply_bayside(_build_bayside_v20()), "bayside-civic-center"
    )


def build_helios() -> dict:
    """The Helios fixture: the program above plus its v2.1 collaboration layer (#3603)."""
    return _collab_layer().apply_helios(_build_helios_v20())


def main() -> int:
    repo_root = Path(__file__).resolve().parents[2]
    api_src = repo_root / "packages" / "api" / "src"
    sys.path.insert(0, str(api_src))
    from trueppm_api.apps.projects.seed.validation import (
        SeedValidationError,
        validate_seed,
    )  # noqa: E402

    out_dir = api_src / "trueppm_api" / "apps" / "projects" / "fixtures" / "seeds"
    out_dir.mkdir(parents=True, exist_ok=True)

    builders = {
        "aurora-mobile-app.json": build_aurora,
        "bayside-civic-center.json": build_bayside,
        "helios-crm-replacement.json": build_helios,
    }
    for filename, builder in builders.items():
        seed = builder()
        try:
            # Bundled fixtures may carry the sample-only sections (#3603).
            validate_seed(seed, allow_sample_sections=True)
        except SeedValidationError as exc:
            print(f"{filename} FAILED validation:\n{exc}", file=sys.stderr)
            return 1
        (out_dir / filename).write_text(
            json.dumps(seed, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
        )
        tasks = sum(len(p.get("tasks", [])) for p in seed["projects"])
        print(f"Wrote {filename} — {tasks} tasks, validation OK.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
