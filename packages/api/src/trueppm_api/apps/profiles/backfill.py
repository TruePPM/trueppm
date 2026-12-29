"""Frozen copies of logic the profiles data migrations run (CLAUDE.md migration rule 3).

A migration must never import live services: a later edit to the service would silently
change what an already-written migration does on a fresh install. These functions are
snapshots, deliberately not kept in sync with ``services.py``.
"""

from __future__ import annotations

from typing import Any

from django.db.models import Exists, OuterRef

#: Batch size for the ``hidden_views`` → ``ProjectViewState`` backfill.
BATCH_SIZE = 500


def raise_shell_change_notice(apps: Any, schema_editor: Any) -> None:
    """Mark every existing account as having the "what moved" notice to read.

    The accounts that exist when this runs are the ones that used the previous shell, so
    the run itself is the cutoff between a returning user and a new one. Profile rows are
    created lazily, so an account without one gets its row here: otherwise it would later
    be created with the column default and the person would read as new. A row of defaults
    means the same as no row to every other reader.

    The insert goes first and skips conflicts, then one update covers the rest, so a
    profile created while this runs is still marked. A fresh install has no accounts yet
    and nothing happens.
    """

    User = apps.get_model("auth", "User")
    UserProfile = apps.get_model("profiles", "UserProfile")

    without_row = User.objects.exclude(
        Exists(UserProfile.objects.filter(user_id=OuterRef("pk")))
    ).values_list("pk", flat=True)
    batch: list[Any] = []
    for user_id in without_row.iterator(chunk_size=BATCH_SIZE):
        batch.append(UserProfile(user_id=user_id, shell_change_notice_pending=True))
        if len(batch) >= BATCH_SIZE:
            UserProfile.objects.bulk_create(batch, ignore_conflicts=True)
            batch = []
    if batch:
        UserProfile.objects.bulk_create(batch, ignore_conflicts=True)
    UserProfile.objects.filter(shell_change_notice_pending=False).update(
        shell_change_notice_pending=True
    )


def backfill_project_view_states(apps: Any, schema_editor: Any) -> None:
    """Copy each non-empty ``UserProfile.hidden_views`` into per-project ``user`` entries.

    ADR-1478 §6 step 1: for every profile with hides and every live project the user is
    a member of, create a ``ProjectViewState`` whose entries are ``source: "user"`` with
    ``seeded_at`` null. Nothing reappears (every hide carries over) and nothing is
    re-seeded: ``seeded_lens`` records the user's ``role_context`` at migration time,
    which marks the row "already resolved" under that lens, so the first read after the
    upgrade neither applies a lens seed on top nor offers that lens's suggestions.

    An empty list does not mean "never customized" for a project the user had already
    opened: they know its tabs, and seeding it would hide views they were using (ADR-1478
    §6 step 1, clarified 2026-11-24). So every ``ProjectVisit`` on a live membership that
    pass 1 left without a row (an empty list, no profile, or a list holding no current
    view key) gets a row too, with no entries and
    ``seeded_lens`` set to the lens at migration time: resolved, never seeded. The
    migration itself is the "before the upgrade" cutoff. ``visited_at`` cannot be,
    because it is the *last* visit and every open after the upgrade overwrites it.
    A project joined or first opened after the upgrade has no row and still seeds.

    Idempotent on the ``(user, project)`` unique constraint: an existing row is left
    alone and ``ignore_conflicts`` skips a concurrent duplicate, so a re-run or a
    partially applied run converges.
    """

    UserProfile = apps.get_model("profiles", "UserProfile")
    ProjectMembership = apps.get_model("access", "ProjectMembership")
    ProjectViewState = apps.get_model("profiles", "ProjectViewState")
    hideable = {
        "schedule", "grid", "calendar", "product-backlog", "sprints", "board",
        "today", "risk", "reports", "activity", "assets", "resources",
    }  # fmt: skip

    profiles = UserProfile.objects.exclude(hidden_views=[]).only(
        "user_id", "hidden_views", "role_context"
    )
    batch: list[Any] = []
    for profile in profiles.iterator(chunk_size=BATCH_SIZE):
        keys = sorted({k for k in (profile.hidden_views or []) if k in hideable})
        if not keys:
            continue
        project_ids = ProjectMembership.objects.filter(
            user_id=profile.user_id, is_deleted=False, project__is_deleted=False
        ).values_list("project_id", flat=True)
        existing = set(
            ProjectViewState.objects.filter(user_id=profile.user_id).values_list(
                "project_id", flat=True
            )
        )
        for project_id in project_ids:
            if project_id in existing:
                continue
            batch.append(
                ProjectViewState(
                    user_id=profile.user_id,
                    project_id=project_id,
                    seeded_lens=profile.role_context or "unified",
                    hides=[
                        {"view": k, "hidden": True, "source": "user", "lens": None, "at": None}
                        for k in keys
                    ],
                )
            )
            if len(batch) >= BATCH_SIZE:
                ProjectViewState.objects.bulk_create(batch, ignore_conflicts=True)
                batch = []
    if batch:
        ProjectViewState.objects.bulk_create(batch, ignore_conflicts=True)

    ProjectVisit = apps.get_model("profiles", "ProjectVisit")
    visits = (
        ProjectVisit.objects.filter(
            Exists(
                ProjectMembership.objects.filter(
                    user_id=OuterRef("user_id"),
                    project_id=OuterRef("project_id"),
                    is_deleted=False,
                    project__is_deleted=False,
                )
            ),
        )
        .exclude(
            Exists(
                ProjectViewState.objects.filter(
                    user_id=OuterRef("user_id"), project_id=OuterRef("project_id")
                )
            )
        )
        .values_list("user_id", "project_id", "user__profile__role_context")
    )
    batch = []
    for user_id, project_id, lens in visits.iterator(chunk_size=BATCH_SIZE):
        batch.append(
            ProjectViewState(
                user_id=user_id, project_id=project_id, seeded_lens=lens or "unified", hides=[]
            )
        )
        if len(batch) >= BATCH_SIZE:
            ProjectViewState.objects.bulk_create(batch, ignore_conflicts=True)
            batch = []
    if batch:
        ProjectViewState.objects.bulk_create(batch, ignore_conflicts=True)
