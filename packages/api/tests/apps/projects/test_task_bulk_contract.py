"""The 207 batch contract for POST /projects/{pk}/tasks/bulk/ (#2723, ADR-0772/0773).

Covers the four things the endpoint did not do before: apply rows independently,
accept a client-minted primary key under its four guards, run the ADR-0259 graph
guard over the edges it now writes, and recalculate + broadcast for whatever
actually committed.
"""

from __future__ import annotations

import uuid
from datetime import date
from unittest.mock import patch

import pytest
from django.contrib.auth import get_user_model
from django.db import DatabaseError
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.access.permissions import role_can_author_plan
from trueppm_api.apps.projects.models import (
    Calendar,
    DeliveryMode,
    Dependency,
    Program,
    Project,
    Task,
    TaskSource,
)
from trueppm_api.apps.projects.task_bulk import TASK_BULK_MAX_OPERATIONS

URL = "/api/v1/projects/{pk}/tasks/bulk/"


def url(project: Project) -> str:
    return URL.format(pk=project.pk)


# ---------------------------------------------------------------------------
# Fixtures
# ---------------------------------------------------------------------------


@pytest.fixture
def calendar(db: object) -> Calendar:
    return Calendar.objects.create(name="Standard")


@pytest.fixture
def project(calendar: Calendar) -> Project:
    return Project.objects.create(name="Batch", start_date=date(2026, 1, 1), calendar=calendar)


@pytest.fixture
def other_project(calendar: Calendar) -> Project:
    return Project.objects.create(name="Other", start_date=date(2026, 1, 1), calendar=calendar)


def _member(project: Project, username: str, role: int) -> APIClient:
    User = get_user_model()
    user = User.objects.create_user(username=username, password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=role)
    c = APIClient()
    c.force_authenticate(user=user)
    return c


@pytest.fixture
def owner_client(project: Project) -> APIClient:
    return _member(project, "owner_b", Role.OWNER)


def _no_side_effects() -> object:
    """Silence the CPM enqueue and the board broadcast unless a test asserts on them."""
    return patch("trueppm_api.apps.projects.views._enqueue_recalculate")


# ---------------------------------------------------------------------------
# Per-row application
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_38_row_batch_with_3_bad_rows_applies_35(owner_client: APIClient, project: Project) -> None:
    """One unparseable row out of 38 must not discard the other 37 (#2723 §1).

    The bad rows are spread through the batch rather than bunched at the end, because
    the failure this replaces was order-dependent: the old loop stopped at the first
    rejection, so where a bad row sat decided how many good rows survived.
    """
    operations = []
    bad_indices = {7, 19, 30}
    for i in range(38):
        if i in bad_indices:
            # Invalid: a create with no name.
            operations.append({"op": "create", "data": {"duration": 2}})
        else:
            operations.append({"op": "create", "data": {"name": f"Row {i}", "duration": 2}})

    with _no_side_effects():
        r = owner_client.post(url(project), {"operations": operations}, format="json")

    assert r.status_code == 207, r.data
    assert len(r.data["applied"]) == 35
    assert len(r.data["rejected"]) == 3
    assert {e["index"] for e in r.data["rejected"]} == bad_indices
    assert all(e["code"] == "invalid" for e in r.data["rejected"])
    assert all(e["message"] for e in r.data["rejected"])
    assert Task.objects.filter(project=project, is_deleted=False).count() == 35


@pytest.mark.django_db
def test_recalculation_and_broadcast_fire_for_a_partial_batch(
    owner_client: APIClient,
    project: Project,
    django_capture_on_commit_callbacks: object,
) -> None:
    """35 applied rows out of 38 still mutated 35 rows (#2746).

    The old control flow returned from inside the atomic block, which skipped both
    ``transaction.on_commit`` registrations — so a partially-rejected batch committed
    its writes and left every collaborator on a stale schedule with no notification.
    """
    operations = [
        {"op": "create", "data": {"name": "Good", "duration": 1}},
        {"op": "create", "data": {"duration": 1}},  # invalid: no name
    ]
    with (
        patch("trueppm_api.apps.projects.views._enqueue_recalculate") as mock_recalc,
        patch("trueppm_api.apps.sync.broadcast.broadcast_board_event") as mock_bcast,
        # Both are deferred with transaction.on_commit, so the callbacks have to be
        # captured and executed to observe them at all.
        django_capture_on_commit_callbacks(execute=True),  # type: ignore[operator]
    ):
        r = owner_client.post(url(project), {"operations": operations}, format="json")

    assert r.status_code == 207, r.data
    assert len(r.data["applied"]) == 1
    assert len(r.data["rejected"]) == 1
    assert mock_recalc.called
    events = [c.args[1] for c in mock_bcast.call_args_list]
    assert "tasks_bulk_mutated" in events
    payload = next(
        c.args[2] for c in mock_bcast.call_args_list if c.args[1] == "tasks_bulk_mutated"
    )
    # Only the row that actually committed is broadcast — never a rejected id.
    assert payload["task_ids"] == [r.data["applied"][0]["id"]]


@pytest.mark.django_db
def test_bulk_response_task_carries_converted_aggregate_annotations(
    owner_client: APIClient, project: Project
) -> None:
    """TaskBulkView re-fetches through ``annotate_tasks_queryset`` too (#998) — the
    issue that split #2814 out of #2807 calls this the second of two call sites
    that "both need coverage" once the aggregate annotations become correlated
    Subquery()s. A pred/risk/link fixture on the target row, updated through
    bulk, must carry the same annotation values the single-task detail endpoint
    already asserts (test_board_signals.py / test_external_link_summary.py) —
    this only proves the BULK path sees them too.
    """
    from trueppm_api.apps.integrations.models import TaskLink
    from trueppm_api.apps.projects.models import Risk, RiskStatus, RiskTask

    target = Task.objects.create(project=project, name="Target", duration=2, wbs_path="1")
    pred = Task.objects.create(project=project, name="Pred", duration=1, wbs_path="2")
    Dependency.objects.create(predecessor=pred, successor=target)
    risk = Risk.objects.create(
        project=project, title="Risk", probability=3, impact=4, status=RiskStatus.OPEN
    )
    RiskTask.objects.create(risk=risk, task=target)
    TaskLink.objects.create(
        task=target, url="https://example.com/pr/1", provider="github", status="open"
    )

    with _no_side_effects():
        r = owner_client.post(
            url(project),
            {
                "operations": [
                    {"op": "update", "id": str(target.pk), "data": {"name": "Target renamed"}}
                ]
            },
            format="json",
        )

    assert r.status_code == 207, r.data
    assert len(r.data["applied"]) == 1
    row = r.data["applied"][0]["task"]
    assert row["predecessor_count"] == 1
    assert row["is_blocked"] is True
    assert row["linked_risks_count"] == 1
    assert row["linked_risks_max_severity"] == 12
    assert row["external_link_summary"] == {"count": 1, "worst_status": "open"}


@pytest.mark.django_db
def test_dependency_edges_broadcast_one_aggregated_event_not_one_per_edge(
    owner_client: APIClient,
    project: Project,
    django_capture_on_commit_callbacks: object,
) -> None:
    """N applied edges in one batch broadcast ONE `dependencies_bulk_created`
    event carrying every id — never one `dependency_created` per edge (#3770).

    Before this fix, `_register_bulk_commit_hooks` queued one post-commit
    `dependency_created` broadcast per edge — up to
    `TASK_BULK_MAX_DEPENDENCIES` (500) serial Redis round-trips and `BoardEvent`
    inserts in the request thread, mirroring the sync-upload fanout #809 fixed.
    """
    a, b, c = str(uuid.uuid4()), str(uuid.uuid4()), str(uuid.uuid4())
    operations = [
        {"op": "create", "id": a, "data": {"name": "A", "duration": 1}},
        {"op": "create", "id": b, "data": {"name": "B", "duration": 1}},
        {"op": "create", "id": c, "data": {"name": "C", "duration": 1}},
    ]
    with (
        patch("trueppm_api.apps.projects.views._enqueue_recalculate"),
        patch("trueppm_api.apps.sync.broadcast.broadcast_board_event") as mock_bcast,
        django_capture_on_commit_callbacks(execute=True),  # type: ignore[operator]
    ):
        r = owner_client.post(
            url(project),
            {
                "operations": operations,
                "dependencies": {
                    "created": [
                        {"predecessor": a, "successor": b},
                        {"predecessor": b, "successor": c},
                    ]
                },
            },
            format="json",
        )

    assert r.status_code == 207, r.data
    assert len(r.data["dependencies"]["applied"]) == 2

    events = [call.args[1] for call in mock_bcast.call_args_list]
    assert "dependency_created" not in events
    # One-minor dual-emit (#4481): the conforming name and its 0.4 plural alias, once each.
    assert events.count("dependency_bulk_created") == 1
    assert events.count("dependencies_bulk_created") == 1

    applied_ids = {e["id"] for e in r.data["dependencies"]["applied"]}
    for name in ("dependency_bulk_created", "dependencies_bulk_created"):
        payload = next(call.args[2] for call in mock_bcast.call_args_list if call.args[1] == name)
        assert set(payload["dependency_ids"]) == applied_ids, name


@pytest.mark.django_db
def test_no_dependency_broadcast_when_every_edge_is_rejected(
    owner_client: APIClient,
    project: Project,
    django_capture_on_commit_callbacks: object,
) -> None:
    """A batch whose edges all reject must not emit an empty `dependency_bulk_created` or alias."""
    a = str(uuid.uuid4())
    with (
        patch("trueppm_api.apps.projects.views._enqueue_recalculate"),
        patch("trueppm_api.apps.sync.broadcast.broadcast_board_event") as mock_bcast,
        django_capture_on_commit_callbacks(execute=True),  # type: ignore[operator]
    ):
        r = owner_client.post(
            url(project),
            {
                "operations": [{"op": "create", "id": a, "data": {"name": "A", "duration": 1}}],
                "dependencies": {"created": [{"predecessor": a, "successor": a}]},  # self-reference
            },
            format="json",
        )

    assert r.status_code == 207, r.data
    assert r.data["dependencies"]["applied"] == []
    events = [call.args[1] for call in mock_bcast.call_args_list]
    assert "dependencies_bulk_created" not in events
    assert "dependency_bulk_created" not in events


# ---------------------------------------------------------------------------
# Client-minted ids and the four guards
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_client_minted_id_becomes_the_primary_key(
    owner_client: APIClient, project: Project
) -> None:
    minted = str(uuid.uuid4())
    with _no_side_effects():
        r = owner_client.post(
            url(project),
            {
                "operations": [
                    {"op": "create", "id": minted, "data": {"name": "Survey", "duration": 3}}
                ]
            },
            format="json",
        )
    assert r.status_code == 207, r.data
    assert r.data["applied"][0]["id"] == minted
    assert Task.objects.filter(pk=minted, project=project).exists()


@pytest.mark.django_db
def test_create_defaults_to_hand_provenance(owner_client: APIClient, project: Project) -> None:
    """No `origin` declared (the `⌘⌥P` phase-adopt create's shape) keeps `source_kind`
    at the model's own default — today's behavior, unchanged (#3038)."""
    with _no_side_effects():
        r = owner_client.post(
            url(project),
            {"operations": [{"op": "create", "data": {"name": "Typed row", "duration": 1}}]},
            format="json",
        )
    assert r.status_code == 207, r.data
    task = Task.objects.get(pk=r.data["applied"][0]["id"])
    assert task.source_kind == TaskSource.HAND
    assert task.seeded_at is None


@pytest.mark.django_db
def test_paste_origin_stamps_source_kind_paste(owner_client: APIClient, project: Project) -> None:
    """A batch declaring `origin: paste` (paste-many's shape) records rows as
    `TaskSource.PASTE`, not the `HAND` default — the #3038 fix.

    `seeded_at` semantics are deliberately unchanged: this still saves through
    `TaskSerializer`/`Task.save()`, so `edited_at` is stamped and `seeded_at` stays
    null, keeping the row outside `untouched_seeded()` exactly as before the fix.
    """
    with _no_side_effects():
        r = owner_client.post(
            url(project),
            {
                "operations": [
                    {"op": "create", "data": {"name": "Pasted A", "duration": 1}},
                    {"op": "create", "data": {"name": "Pasted B", "duration": 1}},
                ],
                "origin": "paste",
            },
            format="json",
        )
    assert r.status_code == 207, r.data
    assert len(r.data["applied"]) == 2
    created_ids = [e["id"] for e in r.data["applied"]]
    tasks = Task.objects.filter(pk__in=created_ids)
    assert tasks.count() == 2
    for task in tasks:
        assert task.source_kind == TaskSource.PASTE
        # Not HAND — a pasted row must not report as hand-authored (the finding's
        # consequence 1: the provenance question returning a wrong answer).
        assert task.source_kind != TaskSource.HAND
        # seeded_at stays null: paste-many is deliberately NOT part of the
        # untouched-seed sweep (ADR-0786 §2, task_batch_services.py's docstring).
        assert task.seeded_at is None
        assert task.edited_at is not None
    assert not Task.objects.untouched_seeded(project).filter(pk__in=created_ids).exists()


@pytest.mark.django_db
def test_recreate_as_edit_does_not_overwrite_existing_provenance(
    owner_client: APIClient, project: Project
) -> None:
    """A create whose id already exists applies under the edit bar (ADR-0772 guard 4)
    and must not reassign the row's original provenance — it is not a new row."""
    minted = str(uuid.uuid4())
    with _no_side_effects():
        first = owner_client.post(
            url(project),
            {"operations": [{"op": "create", "id": minted, "data": {"name": "A", "duration": 1}}]},
            format="json",
        )
        assert first.data["applied"][0]["outcome"] == "created"
        second = owner_client.post(
            url(project),
            {
                "operations": [
                    {"op": "create", "id": minted, "data": {"name": "A", "duration": 2}}
                ],
                "origin": "paste",
            },
            format="json",
        )
    assert second.status_code == 207, second.data
    assert second.data["applied"][0]["outcome"] == "updated"
    task = Task.objects.get(pk=minted)
    # The row was created without `origin`, so it is HAND. The second request's
    # `origin: paste` must not retroactively relabel a row it only edited.
    assert task.source_kind == TaskSource.HAND


@pytest.mark.django_db
def test_unknown_origin_is_rejected(owner_client: APIClient, project: Project) -> None:
    """`origin` is validated against a closed set — a client cannot mint a new
    provenance value the server doesn't know about."""
    r = owner_client.post(
        url(project),
        {
            "operations": [{"op": "create", "data": {"name": "A", "duration": 1}}],
            "origin": "csv_import",
        },
        format="json",
    )
    assert r.status_code == 400, r.data
    assert not Task.objects.filter(project=project).exists()


@pytest.mark.django_db
def test_repeat_create_with_the_same_id_is_an_edit_not_a_second_row(
    owner_client: APIClient, project: Project
) -> None:
    """Layer 2 of the replay contract: a create whose id exists is an in-place edit."""
    minted = str(uuid.uuid4())
    body = {
        "operations": [{"op": "create", "id": minted, "data": {"name": "Survey", "duration": 3}}]
    }
    with _no_side_effects():
        first = owner_client.post(url(project), body, format="json")
        second = owner_client.post(url(project), body, format="json")

    assert first.data["applied"][0]["outcome"] == "created"
    assert second.data["applied"][0]["outcome"] == "updated"
    assert Task.objects.filter(project=project, is_deleted=False).count() == 1


@pytest.mark.django_db
def test_identical_batch_replayed_under_one_idempotency_key_writes_nothing_twice(
    owner_client: APIClient, project: Project
) -> None:
    """Layer 1 — the replay guarantee the contract actually makes (ADR-0772 §5).

    Unlike layer 2 this performs zero writes on replay, so it holds for every role
    including the Member-on-an-unassigned-row case layer 2 cannot cover.
    """
    key = "batch-key-1"
    body = {"operations": [{"op": "create", "data": {"name": "Survey", "duration": 3}}]}
    with _no_side_effects():
        first = owner_client.post(url(project), body, format="json", HTTP_IDEMPOTENCY_KEY=key)
        second = owner_client.post(url(project), body, format="json", HTTP_IDEMPOTENCY_KEY=key)

    assert first.status_code == 207
    assert second.status_code == 207
    assert second["Idempotent-Replay"] == "true"
    # The stored response is replayed verbatim, so the same row comes back — but the
    # body has round-tripped through JSON, so compare the identity that matters
    # rather than the rendered payload.
    assert second.data["applied"][0]["id"] == first.data["applied"][0]["id"]
    assert second.data["rejected"] == []
    assert Task.objects.filter(project=project, is_deleted=False).count() == 1


@pytest.mark.django_db
def test_malformed_id_rejects_only_its_own_row(owner_client: APIClient, project: Project) -> None:
    """Guard 1. Before #2723 an unparseable id reaching the ORM was a 500 (#1730)."""
    with _no_side_effects():
        r = owner_client.post(
            url(project),
            {
                "operations": [
                    {"op": "create", "id": "not-a-uuid", "data": {"name": "Bad", "duration": 1}},
                    {"op": "create", "data": {"name": "Good", "duration": 1}},
                ]
            },
            format="json",
        )
    assert r.status_code == 207, r.data
    assert r.data["rejected"] == [
        {"index": 0, "id": None, "code": "malformed_id", "message": "'id' is not a valid UUID."}
    ]
    assert [e["index"] for e in r.data["applied"]] == [1]


@pytest.mark.django_db
def test_foreign_id_is_rejected_without_asserting_that_it_exists(
    owner_client: APIClient, project: Project, other_project: Project
) -> None:
    """Guard 2 — the #887 IDOR, reported through the #359 non-asserting code.

    The caller must not be able to tell "this id lives in a project you cannot see"
    from "you may not use this id": per-row rejection would otherwise leak N bits of
    membership information per request, where the sync path's whole-request abort
    leaks one.
    """
    foreign = Task.objects.create(project=other_project, name="Theirs", duration=1, wbs_path="1")
    with _no_side_effects():
        r = owner_client.post(
            url(project),
            {"operations": [{"op": "create", "id": str(foreign.pk), "data": {"name": "Hijack"}}]},
            format="json",
        )
    assert r.status_code == 207, r.data
    assert r.data["rejected"][0]["code"] == "id_unavailable"
    assert "not available" in r.data["rejected"][0]["message"]
    foreign.refresh_from_db()
    assert foreign.name == "Theirs"


@pytest.mark.django_db
def test_create_against_a_tombstone_is_skipped_not_applied(
    owner_client: APIClient, project: Project
) -> None:
    """Guard 3. A documented no-op: no write, no server_version bump, no broadcast."""
    dead = Task.objects.create(project=project, name="Dead", duration=1, wbs_path="1")
    dead.soft_delete()
    before = Task.objects.get(pk=dead.pk).server_version

    with _no_side_effects():
        r = owner_client.post(
            url(project),
            {"operations": [{"op": "create", "id": str(dead.pk), "data": {"name": "Zombie"}}]},
            format="json",
        )
    assert r.status_code == 207, r.data
    assert r.data["applied"] == []
    assert r.data["skipped"][0]["code"] == "tombstoned"
    assert r.data["skipped"][0]["id"] == str(dead.pk)
    dead.refresh_from_db()
    assert dead.is_deleted is True
    assert dead.name == "Dead"
    assert dead.server_version == before


@pytest.mark.django_db
def test_create_into_an_existing_id_is_checked_against_the_edit_bar(project: Project) -> None:
    """Guard 4 — the privilege-escalation trap.

    A create-with-an-existing-id is an *edit*, so it must clear ``can_user_edit_task``
    rather than the looser create bar. Getting this backwards would let a Member mint
    the id of somebody else's task and rewrite it as a "create".
    """
    member_client = _member(project, "member_guard4", Role.MEMBER)
    theirs = Task.objects.create(project=project, name="Theirs", duration=1, wbs_path="1")

    with _no_side_effects():
        r = member_client.post(
            url(project),
            {"operations": [{"op": "create", "id": str(theirs.pk), "data": {"name": "Mine now"}}]},
            format="json",
        )
    assert r.status_code == 207, r.data
    assert r.data["rejected"][0]["code"] == "forbidden"
    theirs.refresh_from_db()
    assert theirs.name == "Theirs"


@pytest.mark.django_db
def test_batch_size_cap_is_enforced(owner_client: APIClient, project: Project) -> None:
    """ADR-0772 requires a cap; the endpoint previously had none at all."""
    operations = [
        {"op": "create", "data": {"name": f"R{i}", "duration": 1}}
        for i in range(TASK_BULK_MAX_OPERATIONS + 1)
    ]
    r = owner_client.post(url(project), {"operations": operations}, format="json")
    assert r.status_code == 400
    assert Task.objects.filter(project=project).count() == 0


# ---------------------------------------------------------------------------
# Dependencies and the ADR-0259 graph guard
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_edges_may_forward_reference_a_task_created_later_in_the_batch(
    owner_client: APIClient, project: Project
) -> None:
    """The property client-minted ids buy: no reference syntax at all (ADR-0772 §3)."""
    a, b = str(uuid.uuid4()), str(uuid.uuid4())
    with _no_side_effects():
        r = owner_client.post(
            url(project),
            {
                "operations": [
                    {"op": "create", "id": a, "data": {"name": "Survey", "duration": 3}},
                    {"op": "create", "id": b, "data": {"name": "Design", "duration": 5}},
                ],
                "dependencies": {
                    "created": [{"predecessor": a, "successor": b, "dep_type": "FS", "lag": 0}]
                },
            },
            format="json",
        )
    assert r.status_code == 207, r.data
    assert r.data["dependencies"]["rejected"] == []
    assert len(r.data["dependencies"]["applied"]) == 1
    assert Dependency.objects.filter(predecessor_id=a, successor_id=b).exists()


@pytest.mark.django_db
def test_a_batch_that_would_close_a_cycle_is_rejected_by_the_graph_guard(
    owner_client: APIClient, project: Project
) -> None:
    """#2723 §3 — the guard the endpoint never called.

    Only the edges on the reported cycle path are refused. The task rows applied in
    phase 1 are not rolled back, which is what keeps "one bad row out of 38 must not
    discard the other 37" true without weakening the guard.
    """
    a, b = str(uuid.uuid4()), str(uuid.uuid4())
    with _no_side_effects():
        r = owner_client.post(
            url(project),
            {
                "operations": [
                    {"op": "create", "id": a, "data": {"name": "A", "duration": 1}},
                    {"op": "create", "id": b, "data": {"name": "B", "duration": 1}},
                ],
                "dependencies": {
                    "created": [
                        {"predecessor": a, "successor": b},
                        {"predecessor": b, "successor": a},
                    ]
                },
            },
            format="json",
        )
    assert r.status_code == 207, r.data
    # Both task rows still applied.
    assert len(r.data["applied"]) == 2
    assert Task.objects.filter(project=project, is_deleted=False).count() == 2
    rejected = r.data["dependencies"]["rejected"]
    assert rejected, r.data["dependencies"]
    assert any(e["code"] == "cyclic_dependency" for e in rejected)
    # Nothing that closes the cycle was written.
    assert not (
        Dependency.objects.filter(predecessor_id=a, successor_id=b).exists()
        and Dependency.objects.filter(predecessor_id=b, successor_id=a).exists()
    )


@pytest.mark.django_db
def test_a_self_referential_edge_is_rejected(owner_client: APIClient, project: Project) -> None:
    a = str(uuid.uuid4())
    with _no_side_effects():
        r = owner_client.post(
            url(project),
            {
                "operations": [{"op": "create", "id": a, "data": {"name": "A", "duration": 1}}],
                "dependencies": {"created": [{"predecessor": a, "successor": a}]},
            },
            format="json",
        )
    assert r.status_code == 207, r.data
    assert [e["code"] for e in r.data["dependencies"]["rejected"]] == ["self_reference"]
    # Dependency ids are server-assigned, so a rejection never has one to echo back —
    # but the key itself is required by TaskBulkProblemEntry (#2757).
    assert r.data["dependencies"]["rejected"][0]["id"] is None
    assert not Dependency.objects.filter(predecessor_id=a).exists()


@pytest.mark.django_db
def test_a_member_may_paste_rows_but_not_author_edges(project: Project) -> None:
    """Dependency ops sit one role above this view's own floor (ADR-0772 §3).

    Checked per-op rather than per-request, so the Member's task rows still apply and
    only their edge rows reject.
    """
    member_client = _member(project, "member_edges", Role.MEMBER)
    a, b = str(uuid.uuid4()), str(uuid.uuid4())
    with _no_side_effects():
        r = member_client.post(
            url(project),
            {
                "operations": [
                    {"op": "create", "id": a, "data": {"name": "A", "duration": 1}},
                    {"op": "create", "id": b, "data": {"name": "B", "duration": 1}},
                ],
                "dependencies": {"created": [{"predecessor": a, "successor": b}]},
            },
            format="json",
        )
    assert r.status_code == 207, r.data
    assert len(r.data["applied"]) == 2
    assert [e["code"] for e in r.data["dependencies"]["rejected"]] == ["forbidden"]
    assert r.data["dependencies"]["rejected"][0]["id"] is None
    assert not Dependency.objects.filter(predecessor_id=a).exists()


@pytest.mark.django_db
def test_a_caller_supplied_dependency_id_is_rejected(
    owner_client: APIClient, project: Project
) -> None:
    """Client-minted ids are scoped to Task only — all four guards are about tasks."""
    a, b = str(uuid.uuid4()), str(uuid.uuid4())
    with _no_side_effects():
        r = owner_client.post(
            url(project),
            {
                "operations": [
                    {"op": "create", "id": a, "data": {"name": "A", "duration": 1}},
                    {"op": "create", "id": b, "data": {"name": "B", "duration": 1}},
                ],
                "dependencies": {
                    "created": [{"predecessor": a, "successor": b, "id": str(uuid.uuid4())}]
                },
            },
            format="json",
        )
    assert r.status_code == 207, r.data
    assert [e["code"] for e in r.data["dependencies"]["rejected"]] == ["invalid"]
    assert r.data["dependencies"]["rejected"][0]["id"] is None


@pytest.mark.django_db
def test_a_malformed_edge_endpoint_is_rejected(owner_client: APIClient, project: Project) -> None:
    """A non-UUID endpoint fails before any DB lookup runs."""
    a = str(uuid.uuid4())
    with _no_side_effects():
        r = owner_client.post(
            url(project),
            {
                "operations": [{"op": "create", "id": a, "data": {"name": "A", "duration": 1}}],
                "dependencies": {"created": [{"predecessor": a, "successor": "not-a-uuid"}]},
            },
            format="json",
        )
    assert r.status_code == 207, r.data
    assert [e["code"] for e in r.data["dependencies"]["rejected"]] == ["malformed_id"]
    assert r.data["dependencies"]["rejected"][0]["id"] is None


@pytest.mark.django_db
def test_an_edge_referencing_a_task_that_does_not_exist_is_rejected(
    owner_client: APIClient, project: Project
) -> None:
    """A well-formed UUID that resolves to no live task is a distinct rejection
    from a malformed one — the batch's own create ops are visible (forward
    references), so this can only be a genuinely absent or tombstoned task."""
    a = str(uuid.uuid4())
    missing = str(uuid.uuid4())
    with _no_side_effects():
        r = owner_client.post(
            url(project),
            {
                "operations": [{"op": "create", "id": a, "data": {"name": "A", "duration": 1}}],
                "dependencies": {"created": [{"predecessor": a, "successor": missing}]},
            },
            format="json",
        )
    assert r.status_code == 207, r.data
    assert [e["code"] for e in r.data["dependencies"]["rejected"]] == ["unresolved_endpoint"]
    assert r.data["dependencies"]["rejected"][0]["id"] is None


@pytest.mark.django_db
def test_a_cross_project_edge_without_successor_access_is_forbidden(
    owner_client: APIClient, project: Project, other_project: Project
) -> None:
    """The role gate in `_resolve_edges` only checks the caller's role on
    `ctx.project` — a cross-project edge still owes the ADR-0120 D2 consent
    check on the successor's own project, which this caller has no access to."""
    a = str(uuid.uuid4())
    foreign_task = Task.objects.create(project=other_project, name="Foreign", duration=1)
    with _no_side_effects():
        r = owner_client.post(
            url(project),
            {
                "operations": [{"op": "create", "id": a, "data": {"name": "A", "duration": 1}}],
                "dependencies": {
                    "created": [{"predecessor": a, "successor": str(foreign_task.pk)}]
                },
            },
            format="json",
        )
    assert r.status_code == 207, r.data
    assert [e["code"] for e in r.data["dependencies"]["rejected"]] == ["forbidden"]
    assert r.data["dependencies"]["rejected"][0]["id"] is None
    assert not Dependency.objects.filter(predecessor_id=a).exists()


@pytest.mark.django_db
def test_a_same_project_edge_entirely_inside_a_foreign_project_is_rejected(
    owner_client: APIClient, project: Project, other_project: Project
) -> None:
    """#4011 — the exploit: an Owner of a throwaway project mints a dependency
    edge between two tasks that both live in a project they are NOT a member of.

    `_resolve_edges`'s role gate only checked `ctx.caller_role` — the caller's
    role on the URL's own project — never the edge's actual project(s). Since
    both endpoints here share `other_project`, this is neither the top-of-batch
    floor check (which only ever inspects `project`) nor a cross-project edge
    (which the serializer's consent gate already authorized correctly): it fell
    through both gates and reached `DependencySerializer.validate()`, where
    `_authorize_same_project_edge` no-opped because the bulk path builds its
    context with `request` but no `view`.

    The reject code must be `unresolved_endpoint`, matching a task that does not
    exist at all — not a distinguishing `forbidden` — so the response cannot be
    used as an oracle for "this task id exists in a project I can't reach."
    """
    pred = Task.objects.create(project=other_project, name="Pred", duration=1)
    succ = Task.objects.create(project=other_project, name="Succ", duration=1)
    with _no_side_effects():
        r = owner_client.post(
            url(project),
            {
                # A benign row in the caller's own project — operations requires
                # at least one — unrelated to the foreign edge under test.
                "operations": [{"op": "create", "data": {"name": "Unrelated", "duration": 1}}],
                "dependencies": {
                    "created": [{"predecessor": str(pred.pk), "successor": str(succ.pk)}]
                },
            },
            format="json",
        )
    assert r.status_code == 207, r.data
    assert [e["code"] for e in r.data["dependencies"]["rejected"]] == ["unresolved_endpoint"]
    assert r.data["dependencies"]["rejected"][0]["id"] is None
    assert not Dependency.objects.filter(predecessor=pred, successor=succ).exists()


@pytest.mark.django_db
def test_dependency_serializer_same_project_edge_with_request_but_no_view_is_denied(
    project: Project,
) -> None:
    """#4011 — `_authorize_same_project_edge` must fail closed when `view` is
    absent from context but `request` is present, rather than no-op.

    This is exactly the context shape `POST /tasks/bulk/` builds the serializer
    with (`_row_serializer_context` sets `request` and never `view`). Exercised
    directly against the serializer, independent of the bulk endpoint's own
    per-edge role gate, so a regression in either one is still caught by the
    other.
    """
    from rest_framework.exceptions import PermissionDenied
    from rest_framework.request import Request
    from rest_framework.test import APIRequestFactory

    from trueppm_api.apps.projects.serializers import DependencySerializer

    a = Task.objects.create(project=project, name="A", duration=1)
    b = Task.objects.create(project=project, name="B", duration=1)
    User = get_user_model()
    outsider = User.objects.create_user(username="outsider_ctx", password="pw")
    # Deliberately no ProjectMembership — outsider has no role on `project`.

    django_request = APIRequestFactory().post("/")
    django_request.user = outsider
    drf_request = Request(django_request)
    drf_request.user = outsider

    ser = DependencySerializer(
        data={"predecessor": str(a.pk), "successor": str(b.pk)},
        context={"request": drf_request},
    )
    with pytest.raises(PermissionDenied):
        ser.is_valid()
    assert not Dependency.objects.filter(predecessor=a, successor=b).exists()


@pytest.mark.django_db
def test_a_cross_program_edge_is_rejected_as_invalid(
    project: Project, other_project: Project, calendar: Calendar
) -> None:
    """A caller with Scheduler+ on both endpoints still hits the ADR-0070
    Enterprise boundary when the projects share no Program — a portfolio-level
    concern, not a permission one, so it surfaces as `invalid` rather than
    `forbidden`."""
    User = get_user_model()
    user = User.objects.create_user(username="cross_program_author", password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=Role.OWNER)
    other_program = Program.objects.create(name="Other Program")
    other_project.program = other_program
    other_project.save(update_fields=["program"])
    ProjectMembership.objects.create(project=other_project, user=user, role=Role.SCHEDULER)
    client = APIClient()
    client.force_authenticate(user=user)

    a = str(uuid.uuid4())
    foreign_task = Task.objects.create(project=other_project, name="Foreign", duration=1)
    with _no_side_effects():
        r = client.post(
            url(project),
            {
                "operations": [{"op": "create", "id": a, "data": {"name": "A", "duration": 1}}],
                "dependencies": {
                    "created": [{"predecessor": a, "successor": str(foreign_task.pk)}]
                },
            },
            format="json",
        )
    assert r.status_code == 207, r.data
    assert [e["code"] for e in r.data["dependencies"]["rejected"]] == ["invalid"]
    assert r.data["dependencies"]["rejected"][0]["id"] is None


@pytest.mark.django_db
def test_a_database_error_during_dependency_write_is_rejected_not_500(
    owner_client: APIClient, project: Project, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A DB-level failure mid-write (e.g. a race lost to a concurrent writer)
    must surface as a structured rejection, not a 500 — and the entry still
    carries a null id per TaskBulkProblemEntry (#2757)."""
    from trueppm_api.apps.projects import serializers as project_serializers

    def _raise_database_error(self: object, **_kwargs: object) -> None:
        raise DatabaseError("could not serialize access due to concurrent update")

    monkeypatch.setattr(project_serializers.DependencySerializer, "save", _raise_database_error)

    a, b = str(uuid.uuid4()), str(uuid.uuid4())
    with _no_side_effects():
        r = owner_client.post(
            url(project),
            {
                "operations": [
                    {"op": "create", "id": a, "data": {"name": "A", "duration": 1}},
                    {"op": "create", "id": b, "data": {"name": "B", "duration": 1}},
                ],
                "dependencies": {"created": [{"predecessor": a, "successor": b}]},
            },
            format="json",
        )
    assert r.status_code == 207, r.data
    assert [e["code"] for e in r.data["dependencies"]["rejected"]] == ["conflict"]
    assert r.data["dependencies"]["rejected"][0]["id"] is None
    assert not Dependency.objects.filter(predecessor_id=a).exists()


@pytest.mark.django_db
def test_no_dependency_bucket_means_the_guard_does_not_run(
    owner_client: APIClient, project: Project
) -> None:
    """A paste-many that creates no edges must not pay for the union-graph build.

    The graph is built from every persisted edge in the project, so its cost scales
    with project size rather than batch size.
    """
    with (
        _no_side_effects(),
        patch("trueppm_api.apps.scheduling.graph_guard.validate_task_graph") as mock_guard,
    ):
        r = owner_client.post(
            url(project),
            {"operations": [{"op": "create", "data": {"name": "A", "duration": 1}}]},
            format="json",
        )
    assert r.status_code == 207, r.data
    assert not mock_guard.called


# ---------------------------------------------------------------------------
# Milestone gate — a classification crossing a gate is a no-op, never a failure
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_classification_across_a_milestone_is_skipped_with_the_invariant_intact(
    owner_client: APIClient, project: Project
) -> None:
    """#2723 §4.

    ``delivery_mode`` and ``is_milestone`` are two encodings of one fact, so
    re-classifying a milestone row would silently dissolve the gate. The row is
    skipped rather than rejected, so one milestone inside a classified range cannot
    fail the rows around it.
    """
    gate = Task.objects.create(
        project=project,
        name="Gate",
        duration=0,
        wbs_path="1",
        is_milestone=True,
        delivery_mode=DeliveryMode.MILESTONE,
    )
    normal = Task.objects.create(project=project, name="Work", duration=3, wbs_path="2")

    with _no_side_effects():
        r = owner_client.post(
            url(project),
            {
                "operations": [
                    {"op": "update", "id": str(gate.pk), "data": {"delivery_mode": "scrum"}},
                    {"op": "update", "id": str(normal.pk), "data": {"delivery_mode": "scrum"}},
                ]
            },
            format="json",
        )
    assert r.status_code == 207, r.data
    assert r.data["rejected"] == []
    assert [e["index"] for e in r.data["skipped"]] == [0]
    assert r.data["skipped"][0]["code"] == "milestone_gate"
    assert [e["index"] for e in r.data["applied"]] == [1]

    gate.refresh_from_db()
    normal.refresh_from_db()
    # The coupled invariant survives untouched.
    assert gate.is_milestone is True
    assert gate.delivery_mode == DeliveryMode.MILESTONE
    assert gate.duration == 0
    assert normal.delivery_mode == DeliveryMode.SCRUM


@pytest.mark.django_db
def test_an_explicit_is_milestone_false_still_un_milestones(
    owner_client: APIClient, project: Project
) -> None:
    """The gate catches classification, not a deliberate act by an author.

    Sending ``is_milestone`` explicitly is unambiguous, so it proceeds — otherwise
    the skip would make a milestone permanently un-editable through this endpoint.
    """
    gate = Task.objects.create(
        project=project,
        name="Gate",
        duration=0,
        wbs_path="1",
        is_milestone=True,
        delivery_mode=DeliveryMode.MILESTONE,
    )
    with _no_side_effects():
        r = owner_client.post(
            url(project),
            {
                "operations": [
                    {
                        "op": "update",
                        "id": str(gate.pk),
                        "data": {"delivery_mode": "scrum", "is_milestone": False},
                    }
                ]
            },
            format="json",
        )
    assert r.status_code == 207, r.data
    assert r.data["skipped"] == []
    assert len(r.data["applied"]) == 1
    gate.refresh_from_db()
    assert gate.is_milestone is False
    assert gate.delivery_mode == DeliveryMode.SCRUM


# ---------------------------------------------------------------------------
# ADR-0773 — who may author
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_a_viewer_is_denied(project: Project) -> None:
    """No test covered Viewer denial on any bulk or restructure endpoint (#2719 G2)."""
    viewer_client = _member(project, "viewer_b", Role.VIEWER)
    r = viewer_client.post(
        url(project),
        {"operations": [{"op": "create", "data": {"name": "X", "duration": 1}}]},
        format="json",
    )
    assert r.status_code == 403
    assert Task.objects.filter(project=project).count() == 0


@pytest.mark.django_db
def test_a_scheduler_cannot_enter_author_mode(project: Project) -> None:
    """ADR-0773 §2.

    Scheduler is ordinally above Member, but ``can_user_edit_task`` refuses it task
    content — so on main a Scheduler could create a task and then not edit or delete
    the task they had just created. In a keyboard-fast row grid that is a trap, not a
    one-off 403, so the whole mode is denied rather than each keystroke.
    """
    scheduler_client = _member(project, "sched_b", Role.SCHEDULER)
    r = scheduler_client.post(
        url(project),
        {"operations": [{"op": "create", "data": {"name": "X", "duration": 1}}]},
        format="json",
    )
    assert r.status_code == 403
    assert Task.objects.filter(project=project).count() == 0


def test_role_can_author_plan_excludes_the_whole_resource_management_band() -> None:
    """Band-range, not ``== Role.SCHEDULER`` (ADR-0072).

    An Enterprise custom role registered at 201-299 must inherit the exclusion rather
    than silently gain authoring rights the OSS tier beside it does not have.
    """
    assert role_can_author_plan(None) is False
    assert role_can_author_plan(Role.VIEWER) is False
    assert role_can_author_plan(Role.MEMBER) is True
    assert role_can_author_plan(Role.ADMIN) is True
    assert role_can_author_plan(Role.OWNER) is True
    for ordinal in range(Role.SCHEDULER, Role.ADMIN):
        assert role_can_author_plan(ordinal) is False, ordinal
    # Enterprise band just below Scheduler still authors.
    assert role_can_author_plan(Role.MEMBER + 50) is True


@pytest.mark.django_db
def test_single_row_create_refuses_the_scheduler_band_at_the_source(project: Project) -> None:
    """The decision #3034 records: ``TaskViewSet.create`` gains ``IsProjectPlanAuthor``.

    ADR-0773 described the single-row split as a live consequence and did not close
    it: ``create`` gated on ``IsProjectMemberWrite`` (which admits Scheduler at
    200 >= 100) while ``update``/``destroy`` gated on ``IsProjectMemberWriteOrOwn``
    (which refuses the band). So the row committed and every subsequent keystroke
    403'd — survivable in a modal, a trap in a row grid.

    The batch endpoint already refused this (see the test above). Pinning the
    single-row path here is what stops the two drifting apart again, and what makes
    the client gate defense-in-depth rather than the only defense.
    """
    scheduler_client = _member(project, "sched_create", Role.SCHEDULER)
    r = scheduler_client.post(
        "/api/v1/tasks/",
        {"project": str(project.pk), "name": "X", "duration": 1},
        format="json",
    )
    assert r.status_code == 403, r.data
    # The point of refusing at create: nothing is left half-authored behind it.
    assert Task.objects.filter(project=project).count() == 0


@pytest.mark.django_db
@pytest.mark.parametrize("role", [Role.MEMBER, Role.ADMIN, Role.OWNER])
def test_single_row_create_still_admits_every_authoring_role(project: Project, role: int) -> None:
    """The band exclusion is not a raised floor — Member+ outside 200-299 is unaffected."""
    client = _member(project, f"create_ok_{role}", role)
    r = client.post(
        "/api/v1/tasks/",
        {"project": str(project.pk), "name": "X", "duration": 1},
        format="json",
    )
    assert r.status_code == 201, r.data


@pytest.mark.django_db
@pytest.mark.parametrize(
    "role",
    [Role.VIEWER, Role.MEMBER, Role.SCHEDULER, Role.ADMIN, Role.OWNER],
)
def test_project_serializer_can_author_agrees_with_the_predicate(
    project: Project, role: int
) -> None:
    """The Designer's toggle reads a server fact, so it cannot drift (ADR-0773 §(d))."""
    client = _member(project, f"role_{role}", role)
    r = client.get(f"/api/v1/projects/{project.pk}/")
    assert r.status_code == 200, r.data
    assert r.data["can_author"] is role_can_author_plan(role)


# ---------------------------------------------------------------------------
# The published contract matches what the endpoint actually returns
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_the_207_body_matches_the_schema_it_publishes(
    owner_client: APIClient, project: Project
) -> None:
    """`api:schema-drift` only checks the schema against itself (#2515/#2649).

    It proves the committed document matches the current code's *declarations*, not
    that a response body satisfies them — so a wrong `responses={...}` passes CI and
    breaks a generated SDK instead. This asserts the actual body, with all three
    buckets — and both `dependencies` buckets — non-trivially populated, against the
    committed schema.

    The pre-#2757 gap: this test populated `dependencies.applied` but never
    `dependencies.rejected`, so a dep-edge rejection missing the schema's required
    `id` key (#2757) passed this exact conformance check untouched.
    """
    from tests.test_openapi_response_conformance import (
        assert_response_matches_schema,
        load_committed_schema,
    )

    dead = Task.objects.create(project=project, name="Dead", duration=1, wbs_path="9")
    dead.soft_delete()
    a, b = str(uuid.uuid4()), str(uuid.uuid4())

    with _no_side_effects():
        r = owner_client.post(
            url(project),
            {
                "operations": [
                    {"op": "create", "id": a, "data": {"name": "A", "duration": 1}},
                    {"op": "create", "id": b, "data": {"name": "B", "duration": 1}},
                    {"op": "create", "data": {"duration": 1}},  # rejected: no name
                    {"op": "create", "id": str(dead.pk), "data": {"name": "Z"}},  # skipped
                ],
                "dependencies": {
                    "created": [
                        {"predecessor": a, "successor": b},
                        {"predecessor": a, "successor": a},  # rejected: self-reference
                    ]
                },
            },
            format="json",
        )

    assert r.data["applied"]
    assert r.data["rejected"]
    assert r.data["skipped"]
    assert r.data["dependencies"]["applied"]
    assert r.data["dependencies"]["rejected"]
    assert_response_matches_schema(
        load_committed_schema(),
        r,
        "/api/v1/projects/{id}/tasks/bulk/",
        method="post",
        status_code="207",
    )


# ---------------------------------------------------------------------------
# Hierarchy placement on create (#2724 — paste-many needs a real tree, not a
# batch of root-level rows). Mirrors TaskViewSet.perform_create's parent_id
# handling, which _apply_create did not call before this.
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_create_under_an_existing_parent_gets_a_child_wbs_path(
    owner_client: APIClient, project: Project
) -> None:
    phase = Task.objects.create(project=project, name="Phase 1", duration=1, wbs_path="1")

    with _no_side_effects():
        r = owner_client.post(
            url(project),
            {
                "operations": [
                    {
                        "op": "create",
                        "data": {"name": "Child", "duration": 2, "parent_id": str(phase.pk)},
                    }
                ]
            },
            format="json",
        )

    assert r.status_code == 207, r.data
    assert len(r.data["applied"]) == 1
    child = Task.objects.get(pk=r.data["applied"][0]["id"])
    assert child.wbs_path == "1.1"


@pytest.mark.django_db
def test_batch_creates_a_whole_subtree_via_intra_batch_parent_references(
    owner_client: APIClient, project: Project
) -> None:
    """The paste-many case: a fresh phase and its children in one request.

    The children name the phase's CLIENT-MINTED id (ADR-0772) — a forward reference
    that only resolves because phase 1 (apply_task_operations) materializes rows in
    ``operations`` order, so a later row's parent already exists in this same
    transaction by the time it is processed.
    """
    phase_id = str(uuid.uuid4())
    operations = [
        {"op": "create", "id": phase_id, "data": {"name": "Design", "duration": 1}},
        {"op": "create", "data": {"name": "Wireframes", "duration": 3, "parent_id": phase_id}},
        {"op": "create", "data": {"name": "Review", "duration": 1, "parent_id": phase_id}},
    ]

    with _no_side_effects():
        r = owner_client.post(url(project), {"operations": operations}, format="json")

    assert r.status_code == 207, r.data
    assert len(r.data["applied"]) == 3
    phase = Task.objects.get(pk=phase_id)
    assert phase.wbs_path == "1"
    children = list(Task.objects.filter(project=project).exclude(pk=phase_id).order_by("wbs_path"))
    assert [c.wbs_path for c in children] == ["1.1", "1.2"]
    assert [c.name for c in children] == ["Wireframes", "Review"]


@pytest.mark.django_db
def test_root_level_creates_in_one_batch_get_sequential_wbs_paths(
    owner_client: APIClient, project: Project
) -> None:
    operations = [{"op": "create", "data": {"name": f"Row {i}", "duration": 1}} for i in range(3)]

    with _no_side_effects():
        r = owner_client.post(url(project), {"operations": operations}, format="json")

    assert r.status_code == 207, r.data
    created = Task.objects.filter(project=project).order_by("wbs_path")
    assert [t.wbs_path for t in created] == ["1", "2", "3"]


@pytest.mark.django_db
def test_create_under_a_milestone_parent_is_rejected_without_discarding_siblings(
    owner_client: APIClient, project: Project
) -> None:
    """The depth/milestone placement guards apply per row — one bad parent must not
    fail the rest of the batch (#2723 §1 extended to placement, not just validation).
    """
    milestone = Task.objects.create(
        project=project, name="Ship", duration=0, wbs_path="1", is_milestone=True
    )
    operations = [
        {
            "op": "create",
            "data": {"name": "Bad child", "duration": 1, "parent_id": str(milestone.pk)},
        },
        {"op": "create", "data": {"name": "Fine at root", "duration": 1}},
    ]

    with _no_side_effects():
        r = owner_client.post(url(project), {"operations": operations}, format="json")

    assert r.status_code == 207, r.data
    assert [e["index"] for e in r.data["rejected"]] == [0]
    assert r.data["rejected"][0]["code"] == "invalid"
    assert [e["index"] for e in r.data["applied"]] == [1]
    assert Task.objects.filter(project=project, name="Bad child").exists() is False


@pytest.mark.django_db
def test_create_with_a_parent_id_from_another_project_is_rejected(
    owner_client: APIClient, project: Project, other_project: Project
) -> None:
    foreign_parent = Task.objects.create(
        project=other_project, name="Theirs", duration=1, wbs_path="1"
    )

    with _no_side_effects():
        r = owner_client.post(
            url(project),
            {
                "operations": [
                    {
                        "op": "create",
                        "data": {
                            "name": "Orphan",
                            "duration": 1,
                            "parent_id": str(foreign_parent.pk),
                        },
                    }
                ]
            },
            format="json",
        )

    assert r.status_code == 207, r.data
    assert len(r.data["rejected"]) == 1
    assert r.data["rejected"][0]["code"] == "invalid"


@pytest.mark.django_db
def test_update_op_ignores_a_parent_id_in_its_data(
    owner_client: APIClient, project: Project
) -> None:
    """PATCH-shaped update never re-parents through this path (matches perform_update,
    which does not touch wbs_path) — parent_id is popped unconditionally in
    _apply_create, not only on the create branch.
    """
    phase = Task.objects.create(project=project, name="Phase", duration=1, wbs_path="1")
    task = Task.objects.create(project=project, name="Loose", duration=1, wbs_path="2")

    with _no_side_effects():
        r = owner_client.post(
            url(project),
            {
                "operations": [
                    {
                        "op": "update",
                        "id": str(task.pk),
                        "data": {"parent_id": str(phase.pk), "duration": 5},
                    }
                ]
            },
            format="json",
        )

    assert r.status_code == 207, r.data
    assert len(r.data["applied"]) == 1
    task.refresh_from_db()
    assert task.wbs_path == "2"
    assert task.duration == 5


@pytest.mark.django_db
def test_a_malformed_parent_id_rejects_only_its_own_row(
    owner_client: APIClient, project: Project
) -> None:
    """A non-UUID `parent_id` must not 500 the whole batch (#2724).

    `parent_id` reaches `_resolve_create_parent` straight from the raw `data` dict,
    unlike `id`, which is parsed with `row_identity.parse_row_uuid` first. Passing an
    unparseable value to `Task.objects.get(pk=...)` raises Django's core
    `ValidationError` — not caught by `apply_task_operations`'s per-row handler — which
    would roll back the whole request's `transaction.atomic()` and discard every row
    already applied, exactly the "one bad row" failure #2723 exists to prevent.
    """
    operations = [
        {"op": "create", "data": {"name": "Fine", "duration": 1}},
        {"op": "create", "data": {"name": "Bad parent", "duration": 1, "parent_id": "not-a-uuid"}},
        {"op": "create", "data": {"name": "Also fine", "duration": 1}},
    ]

    with _no_side_effects():
        r = owner_client.post(url(project), {"operations": operations}, format="json")

    assert r.status_code == 207, r.data
    assert [e["index"] for e in r.data["applied"]] == [0, 2]
    assert [e["index"] for e in r.data["rejected"]] == [1]
    assert r.data["rejected"][0]["code"] == "malformed_id"
    assert Task.objects.filter(project=project).count() == 2


@pytest.mark.django_db
def test_placement_query_count_grows_linearly_not_quadratically(
    owner_client: APIClient, project: Project
) -> None:
    """Placement is resolved and guard-checked once per DISTINCT parent per batch, not
    once per row (#2724 perf). Without that cache, a paste of N children under one
    parent re-queries the parent's sibling count N times against a linearly GROWING
    result set — an O(n^2) cost. Pinning an absolute query count would be fragile
    against unrelated future serializer-validation changes, so this instead compares
    two batch sizes: quadrupling the child count (5 -> 20) must not come anywhere near
    quadrupling (let alone 16x-ing) the query count.
    """
    from django.db import connection
    from django.test.utils import CaptureQueriesContext

    def paste_children(n: int) -> int:
        phase = Task.objects.create(
            project=project, name=f"Phase {n}", duration=1, wbs_path=str(n + 100)
        )
        operations = [
            {
                "op": "create",
                "data": {"name": f"Child {i}", "duration": 1, "parent_id": str(phase.pk)},
            }
            for i in range(n)
        ]
        with _no_side_effects(), CaptureQueriesContext(connection) as queries:
            r = owner_client.post(url(project), {"operations": operations}, format="json")
        assert r.status_code == 207, r.data
        assert len(r.data["applied"]) == n
        children = Task.objects.filter(project=project, wbs_path__startswith=f"{phase.wbs_path}.")
        # `.wbs_path` ordering here is lexicographic, not numeric ("120.10" < "120.2"),
        # so this checks the SET of assigned paths rather than a sorted list.
        assert {c.wbs_path for c in children} == {f"{phase.wbs_path}.{i + 1}" for i in range(n)}
        return len(queries.captured_queries)

    small = paste_children(5)
    large = paste_children(20)

    assert large < small * 5


@pytest.mark.django_db
def test_subtask_spawn_bumps_the_parents_server_version_and_reports_it_mutated(
    owner_client: APIClient, project: Project, django_capture_on_commit_callbacks: object
) -> None:
    """A subtask create's parent mutation must reach `mutated_task_ids` (#2724), or the
    `tasks_bulk_mutated` broadcast silently omits a row this batch actually changed —
    `BulkOutcome.mutated_task_ids`'s own contract ("every task id this batch changed").
    """
    phase = Task.objects.create(project=project, name="Phase", duration=1, wbs_path="1")
    before_version = phase.server_version

    with (
        patch("trueppm_api.apps.projects.views._enqueue_recalculate"),
        patch("trueppm_api.apps.sync.broadcast.broadcast_board_event") as mock_bcast,
        django_capture_on_commit_callbacks(execute=True),  # type: ignore[operator]
    ):
        r = owner_client.post(
            url(project),
            {
                "operations": [
                    {
                        "op": "create",
                        "data": {
                            "name": "Subtask",
                            "duration": 1,
                            "parent_id": str(phase.pk),
                            "is_subtask": True,
                        },
                    }
                ]
            },
            format="json",
        )

    assert r.status_code == 207, r.data
    assert len(r.data["applied"]) == 1
    phase.refresh_from_db()
    assert phase.server_version > before_version

    payload = next(
        c.args[2] for c in mock_bcast.call_args_list if c.args[1] == "tasks_bulk_mutated"
    )
    assert str(phase.pk) in payload["task_ids"]


def test_bulk_subtask_spawn_does_not_reread_the_parents_version(
    owner_client: APIClient, project: Project, django_capture_on_commit_callbacks: object
) -> None:
    """The bulk path broadcasts ids only (`tasks_bulk_mutated`), so the parent's bumped
    `server_version` is never read back: re-reading it would be one SELECT per subtask,
    up to `TASK_BULK_MAX_OPERATIONS`. Only the single-create path refreshes it."""
    phase = Task.objects.create(project=project, name="Phase", duration=1, wbs_path="1")
    real_refresh = Task.refresh_from_db
    parent_refreshes: list[object] = []

    def _spy(self: Task, *args: object, **kwargs: object) -> None:
        if self.pk == phase.pk:
            parent_refreshes.append(kwargs.get("fields"))
        real_refresh(self, *args, **kwargs)  # type: ignore[arg-type]

    ops = [
        {
            "op": "create",
            "data": {
                "name": f"Subtask {i}",
                "duration": 1,
                "parent_id": str(phase.pk),
                "is_subtask": True,
            },
        }
        for i in range(3)
    ]
    with (
        patch("trueppm_api.apps.projects.views._enqueue_recalculate"),
        patch("trueppm_api.apps.sync.broadcast.broadcast_board_event"),
        patch.object(Task, "refresh_from_db", _spy),
        django_capture_on_commit_callbacks(execute=True),  # type: ignore[operator]
    ):
        r = owner_client.post(url(project), {"operations": ops}, format="json")

    assert r.status_code == 207, r.data
    assert len(r.data["applied"]) == 3
    assert ["server_version", "sync_seq"] not in parent_refreshes


def _program_with_hidden_cycle_path(
    calendar: Calendar,
) -> tuple[APIClient, Project, Task, Task, Task]:
    """A1 -> C1 -> B1 persisted by another Scheduler; the caller is Admin on A and B only.

    Returns the caller's client, project A, and tasks A1, B1, C1. C1 sits in a third
    project of the program the caller has no role on, so the edge C1 -> B1 is invisible
    to the bulk guard (its predecessor is outside project A) and to the caller.
    """
    program = Program.objects.create(name="Launch")
    p_a, p_b, p_c = (
        Project.objects.create(
            name=n, start_date=date(2026, 3, 2), calendar=calendar, program=program
        )
        for n in ("Alpha", "Bravo", "Charlie")
    )
    User = get_user_model()
    caller = User.objects.create_user(username="cycle-caller", password="pw")
    ProjectMembership.objects.create(project=p_a, user=caller, role=Role.ADMIN)
    ProjectMembership.objects.create(project=p_b, user=caller, role=Role.ADMIN)
    a1 = Task.objects.create(project=p_a, name="Alpha task", duration=2)
    b1 = Task.objects.create(project=p_b, name="Bravo task", duration=2)
    c1 = Task.objects.create(project=p_c, name="Charlie secret title", duration=2)
    other = User.objects.create_user(username="cycle-scheduler", password="pw")
    for p in (p_a, p_b, p_c):
        ProjectMembership.objects.create(project=p, user=other, role=Role.SCHEDULER)
    other_client = APIClient()
    other_client.force_authenticate(user=other)
    for pred, succ in ((a1, c1), (c1, b1)):
        r = other_client.post(
            "/api/v1/dependencies/",
            {"predecessor": str(pred.pk), "successor": str(succ.pk), "dep_type": "FS"},
            format="json",
        )
        assert r.status_code == 201, r.data
    client = APIClient()
    client.force_authenticate(user=caller)
    return client, p_a, a1, b1, c1


@pytest.mark.django_db
def test_a_cross_project_cycle_through_an_unreadable_edge_is_rejected_not_500(
    calendar: Calendar,
) -> None:
    """#4626 — B1 -> A1 closes A1 -> C1 -> B1, an edge the bulk guard never loads.

    The batch's other op still applies, the edge is rejected as ``cyclic_dependency``
    in the same shape as the in-project rejection, and nothing about C1 leaks.
    """
    client, p_a, a1, b1, c1 = _program_with_hidden_cycle_path(calendar)
    with _no_side_effects():
        r = client.post(
            url(p_a),
            {
                "operations": [{"op": "update", "id": str(a1.pk), "data": {"name": "Renamed"}}],
                "dependencies": {"created": [{"predecessor": str(b1.pk), "successor": str(a1.pk)}]},
            },
            format="json",
        )
    assert r.status_code == 207, r.data
    assert len(r.data["applied"]) == 1
    a1.refresh_from_db()
    assert a1.name == "Renamed"
    rejected = r.data["dependencies"]["rejected"]
    assert [e["code"] for e in rejected] == ["cyclic_dependency"]
    assert rejected[0]["id"] is None
    assert rejected[0]["message"] == "This dependency would create a cycle."
    # Unreadable node is a blank placeholder: path keeps its length, id withheld.
    assert "" in rejected[0]["offending"]
    assert str(c1.pk) not in rejected[0]["offending"]
    assert "Charlie" not in str(r.data)
    assert not Dependency.objects.filter(predecessor=b1, successor=a1).exists()


@pytest.mark.django_db
def test_a_cross_project_cycle_between_readable_projects_names_every_node(
    calendar: Calendar,
) -> None:
    """#4626 test plan 2 — two projects, caller Admin on both: nothing is over-redacted.

    A1 -> B1 is persisted; B1 -> A1 closes the cycle. The bulk guard misses it (B1's
    edge is not read as the successor side is checked per project), so it is the
    ``CycleDetectedError`` clause that rejects it, and both real ids must survive.
    """
    program = Program.objects.create(name="Pair")
    p_a, p_b = (
        Project.objects.create(
            name=n, start_date=date(2026, 3, 2), calendar=calendar, program=program
        )
        for n in ("Alpha", "Bravo")
    )
    caller = get_user_model().objects.create_user(username="pair-caller", password="pw")
    ProjectMembership.objects.create(project=p_a, user=caller, role=Role.ADMIN)
    ProjectMembership.objects.create(project=p_b, user=caller, role=Role.ADMIN)
    a1 = Task.objects.create(project=p_a, name="Alpha task", duration=2)
    b1 = Task.objects.create(project=p_b, name="Bravo task", duration=2)
    Dependency.objects.create(predecessor=a1, successor=b1)
    client = APIClient()
    client.force_authenticate(user=caller)
    with _no_side_effects():
        r = client.post(
            url(p_a),
            {
                "operations": [{"op": "update", "id": str(a1.pk), "data": {"name": "Renamed"}}],
                "dependencies": {"created": [{"predecessor": str(b1.pk), "successor": str(a1.pk)}]},
            },
            format="json",
        )
    assert r.status_code == 207, r.data
    rejected = r.data["dependencies"]["rejected"]
    assert [e["code"] for e in rejected] == ["cyclic_dependency"]
    offending = rejected[0]["offending"]
    assert "" not in offending
    assert {str(a1.pk), str(b1.pk)} <= set(offending)
    assert not Dependency.objects.filter(predecessor=b1, successor=a1).exists()


@pytest.mark.django_db
def test_planned_finish_rows_compose_the_calendar_once_per_request(
    owner_client: APIClient, project: Project
) -> None:
    """Each ``planned_finish`` row derives its duration on the composed calendar
    (#4170). Composing costs several queries, so it is memoized for the request: a
    batch of many such rows composes once, and its per-row query cost is no higher
    than an identical batch that never needs the calendar."""
    from django.db import connection
    from django.test.utils import CaptureQueriesContext

    from trueppm_api.apps.projects.models import CalendarException
    from trueppm_api.apps.scheduling import calendars

    calendar = project.calendar
    assert calendar is not None
    CalendarException.objects.create(
        calendar=calendar, exc_start=date(2026, 4, 9), exc_end=date(2026, 4, 9)
    )

    def fresh_tasks(n: int) -> list[Task]:
        return [
            Task.objects.create(
                project=project, name=f"T{i}", duration=2, early_start=date(2026, 4, 6)
            )
            for i in range(n)
        ]

    def batch(rows: list[Task], data: dict[str, object]) -> int:
        ops = [{"op": "update", "id": str(t.pk), "data": data} for t in rows]
        with _no_side_effects(), CaptureQueriesContext(connection) as ctx:
            r = owner_client.post(url(project), {"operations": ops}, format="json")
        assert r.status_code == 207, r.data
        assert len(r.data["applied"]) == len(rows)
        return len(ctx.captured_queries)

    real_compose = calendars.compose_project_calendar
    with patch.object(calendars, "compose_project_calendar", wraps=real_compose) as spy:
        pf_one = batch(fresh_tasks(1), {"planned_finish": "2026-04-10"})
        pf_rows = fresh_tasks(8)
        pf_many = batch(pf_rows, {"planned_finish": "2026-04-10"})
    # One composition per request, whatever the row count.
    assert spy.call_count == 2
    # Holiday Thu 04-09 excluded: Mon 06 .. Fri 10 is 4 working days.
    assert set(
        Task.objects.filter(pk__in=[t.pk for t in pf_rows]).values_list("duration", flat=True)
    ) == {4}

    # The same shapes writing `duration` directly need no calendar at all. The
    # marginal cost of seven more rows must be the same either way: the calendar
    # adds nothing per row.
    plain_one = batch(fresh_tasks(1), {"duration": 4})
    plain_many = batch(fresh_tasks(8), {"duration": 4})
    assert pf_many - pf_one <= plain_many - plain_one, (pf_one, pf_many, plain_one, plain_many)


@pytest.mark.django_db
def test_member_pastes_classified_backlog_rows(project: Project) -> None:
    """The backlog paste payload (#2917): a Member may batch-create typed BACKLOG rows."""
    member = _member(project, "member_paste", Role.MEMBER)
    types = ["bug", "spike", "tech_debt"]
    operations = [
        {"op": "create", "data": {"name": f"Pasted {t}", "type": t, "status": "BACKLOG"}}
        for t in types
    ]

    with _no_side_effects():
        r = member.post(url(project), {"operations": operations}, format="json")

    assert r.status_code == 207, r.data
    assert r.data["rejected"] == []
    assert sorted(Task.objects.filter(project=project).values_list("type", "status")) == sorted(
        (t, "BACKLOG") for t in types
    )
