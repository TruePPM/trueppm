"""Tests for BoardSavedView list/create/patch/delete endpoints (issue #191)."""

from __future__ import annotations

from datetime import date
from unittest.mock import patch

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import BoardSavedView, Calendar, Project

User = get_user_model()

VALID_CONFIG = {
    "sort": "priority",
    "show_wip": True,
    "show_col_tints": True,
    "evm_mode": "off",
    "show_cost": False,
    "risk_linked_only": False,
}


@pytest.fixture
def calendar(db):
    return Calendar.objects.create(name="Standard")


@pytest.fixture
def project(calendar):
    return Project.objects.create(name="Views Proj", start_date=date(2026, 1, 1), calendar=calendar)


@pytest.fixture
def pm(project):
    user = User.objects.create_user(username="pm", password="x")
    ProjectMembership.objects.create(project=project, user=user, role=Role.ADMIN)
    return user


@pytest.fixture
def member(project):
    user = User.objects.create_user(username="member", password="x")
    ProjectMembership.objects.create(project=project, user=user, role=Role.MEMBER)
    return user


@pytest.fixture
def outsider(db):
    return User.objects.create_user(username="outsider", password="x")


@pytest.fixture
def pm_client(pm):
    c = APIClient()
    c.force_authenticate(pm)
    return c


@pytest.fixture
def member_client(member):
    c = APIClient()
    c.force_authenticate(member)
    return c


def _url(project_id, view_id=None):
    base = f"/api/v1/projects/{project_id}/board-views/"
    return base if view_id is None else f"{base}{view_id}/"


# ---------------------------------------------------------------------------
# GET list
# ---------------------------------------------------------------------------


def test_get_empty_list(pm_client, project):
    resp = pm_client.get(_url(project.pk))
    assert resp.status_code == 200
    assert resp.json() == []


def test_get_list_returns_saved_views(pm_client, pm, project):
    BoardSavedView.objects.create(
        project=project,
        name="My view",
        config=VALID_CONFIG,
        created_by=pm,
    )
    resp = pm_client.get(_url(project.pk))
    assert resp.status_code == 200
    data = resp.json()
    assert len(data) == 1
    assert data[0]["name"] == "My view"
    assert data[0]["config"]["sort"] == "priority"
    assert data[0]["created_by"] == pm.pk


def test_get_list_requires_auth(client, project):
    resp = client.get(f"/api/v1/projects/{project.pk}/board-views/")
    assert resp.status_code in (401, 403)


def test_get_list_blocked_for_outsider(outsider, project):
    """A non-member must not read another project's saved views.

    ``BoardSavedViewListView.get`` calls ``check_object_permissions`` on the
    project, so ``IsProjectMemberWrite.has_object_permission`` runs and 403s a
    caller with no membership row. Pinning exactly 403 (not ``in (200, 403)``)
    is what makes this test able to catch a regression that removes the
    object-level membership check — the escalation this suite exists to block.
    """
    c = APIClient()
    c.force_authenticate(outsider)
    resp = c.get(_url(project.pk))
    assert resp.status_code == 403


# ---------------------------------------------------------------------------
# POST create
# ---------------------------------------------------------------------------


def test_post_creates_view(pm_client, pm, project):
    resp = pm_client.post(
        _url(project.pk),
        {"name": "Sprint alpha", "config": VALID_CONFIG},
        format="json",
    )
    assert resp.status_code == 201
    data = resp.json()
    assert data["name"] == "Sprint alpha"
    assert data["config"]["evm_mode"] == "off"
    assert BoardSavedView.objects.filter(project=project, name="Sprint alpha").exists()


def test_post_sets_created_by(pm_client, pm, project):
    resp = pm_client.post(
        _url(project.pk),
        {"name": "My view", "config": VALID_CONFIG},
        format="json",
    )
    assert resp.status_code == 201
    view = BoardSavedView.objects.get(pk=resp.json()["id"])
    assert view.created_by == pm
    # #4290: an integer PK on the wire, not the stringified PK of the 0.4 betas.
    assert resp.json()["created_by"] == pm.pk
    assert isinstance(resp.json()["created_by"], int)


def test_post_rejects_duplicate_name(pm_client, pm, project):
    BoardSavedView.objects.create(project=project, name="Dup", config=VALID_CONFIG, created_by=pm)
    resp = pm_client.post(
        _url(project.pk),
        {"name": "Dup", "config": VALID_CONFIG},
        format="json",
    )
    assert resp.status_code == 400


def test_post_rejects_invalid_sort(pm_client, project):
    bad = {**VALID_CONFIG, "sort": "nonsense"}
    resp = pm_client.post(
        _url(project.pk),
        {"name": "Bad", "config": bad},
        format="json",
    )
    assert resp.status_code == 400


def test_post_rejects_invalid_evm_mode(pm_client, project):
    bad = {**VALID_CONFIG, "evm_mode": "quarterly"}
    resp = pm_client.post(
        _url(project.pk),
        {"name": "Bad", "config": bad},
        format="json",
    )
    assert resp.status_code == 400


def test_post_rejects_name_too_long(pm_client, project):
    resp = pm_client.post(
        _url(project.pk),
        {"name": "x" * 65, "config": VALID_CONFIG},
        format="json",
    )
    assert resp.status_code == 400


@pytest.mark.django_db(transaction=True)
@patch("trueppm_api.apps.sync.broadcast.broadcast_board_event")
def test_post_broadcasts_board_view_created(mock_broadcast, pm_client, project):
    resp = pm_client.post(
        _url(project.pk),
        {"name": "Broadcast test", "config": VALID_CONFIG},
        format="json",
    )
    assert resp.status_code == 201
    mock_broadcast.assert_called_once()
    args = mock_broadcast.call_args[0]
    assert args[1] == "board_view_created"


# ---------------------------------------------------------------------------
# PATCH update
# ---------------------------------------------------------------------------


@pytest.fixture
def saved_view(project, pm):
    return BoardSavedView.objects.create(
        project=project, name="Original", config=VALID_CONFIG, created_by=pm
    )


def test_patch_name_by_creator(pm_client, project, saved_view):
    resp = pm_client.patch(
        _url(project.pk, saved_view.pk),
        {"name": "Renamed"},
        format="json",
    )
    assert resp.status_code == 200
    saved_view.refresh_from_db()
    assert saved_view.name == "Renamed"


def test_patch_config_by_creator(pm_client, project, saved_view):
    new_config = {**VALID_CONFIG, "evm_mode": "spi"}
    resp = pm_client.patch(
        _url(project.pk, saved_view.pk),
        {"config": new_config},
        format="json",
    )
    assert resp.status_code == 200
    saved_view.refresh_from_db()
    assert saved_view.config["evm_mode"] == "spi"


def test_patch_blocked_for_non_creator_member(member_client, project, saved_view):
    """Team Member who did not create the view cannot patch it."""
    resp = member_client.patch(
        _url(project.pk, saved_view.pk),
        {"name": "Hijack"},
        format="json",
    )
    assert resp.status_code == 403


def test_patch_allowed_for_scheduler(member, project, saved_view):
    """A Scheduler-role member may patch any view even if not the creator."""
    ProjectMembership.objects.filter(project=project, user=member).update(role=Role.SCHEDULER)
    c = APIClient()
    c.force_authenticate(member)
    resp = c.patch(
        _url(project.pk, saved_view.pk),
        {"name": "Scheduler rename"},
        format="json",
    )
    assert resp.status_code == 200


# ---------------------------------------------------------------------------
# DELETE
# ---------------------------------------------------------------------------


def test_delete_by_creator(pm_client, project, saved_view):
    resp = pm_client.delete(_url(project.pk, saved_view.pk))
    assert resp.status_code == 204
    assert not BoardSavedView.objects.filter(pk=saved_view.pk).exists()


def test_delete_blocked_for_non_creator(member_client, project, saved_view):
    resp = member_client.delete(_url(project.pk, saved_view.pk))
    assert resp.status_code == 403
    assert BoardSavedView.objects.filter(pk=saved_view.pk).exists()


def test_delete_allowed_for_scheduler(member, project, saved_view):
    ProjectMembership.objects.filter(project=project, user=member).update(role=Role.SCHEDULER)
    c = APIClient()
    c.force_authenticate(member)
    resp = c.delete(_url(project.pk, saved_view.pk))
    assert resp.status_code == 204


@pytest.mark.django_db(transaction=True)
@patch("trueppm_api.apps.sync.broadcast.broadcast_board_event")
def test_delete_broadcasts_board_view_deleted(mock_broadcast, pm_client, project, saved_view):
    resp = pm_client.delete(_url(project.pk, saved_view.pk))
    assert resp.status_code == 204
    mock_broadcast.assert_called_once()
    args = mock_broadcast.call_args[0]
    assert args[1] == "board_view_deleted"


# ---------------------------------------------------------------------------
# RBAC: creating a shared view requires Member+ (#820)
# ---------------------------------------------------------------------------


@pytest.fixture
def viewer(project):
    user = User.objects.create_user(username="viewer", password="x")
    ProjectMembership.objects.create(project=project, user=user, role=Role.VIEWER)
    return user


@pytest.fixture
def viewer_client(viewer):
    c = APIClient()
    c.force_authenticate(viewer)
    return c


def test_viewer_can_list_saved_views(viewer_client, pm, project):
    """A Viewer may read shared views — read stays open (#820)."""
    BoardSavedView.objects.create(
        project=project, name="Shared", config=VALID_CONFIG, created_by=pm
    )
    resp = viewer_client.get(_url(project.pk))
    assert resp.status_code == 200
    assert len(resp.json()) == 1


def test_viewer_cannot_create_saved_view(viewer_client, project):
    """A Viewer may NOT create a project-shared view — writes require Member+ (#820)."""
    resp = viewer_client.post(
        _url(project.pk),
        {"name": "Viewer view", "config": VALID_CONFIG},
        format="json",
    )
    assert resp.status_code == 403
    assert not BoardSavedView.objects.filter(name="Viewer view").exists()


def test_member_can_create_saved_view(member_client, project):
    """A Member may create a shared view."""
    resp = member_client.post(
        _url(project.pk),
        {"name": "Member view", "config": VALID_CONFIG},
        format="json",
    )
    assert resp.status_code == 201
    assert BoardSavedView.objects.filter(project=project, name="Member view").exists()


# ---------------------------------------------------------------------------
# Filter facets round-trip (#1918) — config.filter_assignees/priority/due
# ---------------------------------------------------------------------------


def test_post_round_trips_filter_facets(pm_client, project):
    """Saving a view with active facets returns them unchanged on the same response."""
    config = {
        **VALID_CONFIG,
        "filter_assignees": ["res-1", "res-2", "__unassigned__"],
        "filter_priority": ["high", "medium"],
        "filter_due": ["overdue"],
    }
    resp = pm_client.post(
        _url(project.pk),
        {"name": "Filtered view", "config": config},
        format="json",
    )
    assert resp.status_code == 201
    data = resp.json()["config"]
    assert data["filter_assignees"] == ["res-1", "res-2", "__unassigned__"]
    assert data["filter_priority"] == ["high", "medium"]
    assert data["filter_due"] == ["overdue"]


def test_post_defaults_missing_filter_facets_to_empty(pm_client, project):
    """A config that omits the filter_* keys entirely round-trips to empty lists."""
    resp = pm_client.post(
        _url(project.pk),
        {"name": "No filters", "config": VALID_CONFIG},
        format="json",
    )
    assert resp.status_code == 201
    data = resp.json()["config"]
    assert data["filter_assignees"] == []
    assert data["filter_priority"] == []
    assert data["filter_due"] == []
    assert data["filter_labels"] == []


def test_post_rejects_invalid_priority_facet(pm_client, project):
    bad = {**VALID_CONFIG, "filter_priority": ["extremely-urgent"]}
    resp = pm_client.post(
        _url(project.pk),
        {"name": "Bad", "config": bad},
        format="json",
    )
    assert resp.status_code == 400


def test_post_rejects_invalid_due_facet(pm_client, project):
    bad = {**VALID_CONFIG, "filter_due": ["next_month"]}
    resp = pm_client.post(
        _url(project.pk),
        {"name": "Bad", "config": bad},
        format="json",
    )
    assert resp.status_code == 400


def test_post_rejects_non_string_assignee_facet(pm_client, project):
    """filter_assignees has no enum (opaque resource ids) but must still be a string list."""
    bad = {**VALID_CONFIG, "filter_assignees": [123]}
    resp = pm_client.post(
        _url(project.pk),
        {"name": "Bad", "config": bad},
        format="json",
    )
    assert resp.status_code == 400


def test_post_dedupes_filter_facet_values(pm_client, project):
    config = {**VALID_CONFIG, "filter_priority": ["high", "high", "low"]}
    resp = pm_client.post(
        _url(project.pk),
        {"name": "Dup facets", "config": config},
        format="json",
    )
    assert resp.status_code == 201
    assert resp.json()["config"]["filter_priority"] == ["high", "low"]


def test_post_stamps_current_schema_version(pm_client, project):
    """A fresh write is born at the current schema_version (4 since ADR-1795)."""
    resp = pm_client.post(
        _url(project.pk),
        {"name": "Versioned", "config": VALID_CONFIG},
        format="json",
    )
    assert resp.status_code == 201
    assert resp.json()["schema_version"] == 4
    view = BoardSavedView.objects.get(pk=resp.json()["id"])
    assert view.schema_version == 4


def test_get_upgrades_a_stale_v1_row_on_read(pm_client, pm, project):
    """A pre-#1918 row (6-key config, schema_version=1) reads back with facet defaults.

    Exercises the forward-migration registry directly: a row written before the
    filter-facet keys existed must not 500 or silently omit the keys on read —
    ``_board_view_v1_to_v2`` backfills them to the empty-list default.
    """
    view = BoardSavedView.objects.create(
        project=project,
        name="Legacy",
        config=dict(VALID_CONFIG),  # 6-key shape only, no filter_* keys
        schema_version=1,
        created_by=pm,
    )
    resp = pm_client.get(_url(project.pk))
    assert resp.status_code == 200
    data = next(v for v in resp.json() if v["id"] == str(view.pk))
    assert data["schema_version"] == 4
    assert data["config"]["filter_assignees"] == []
    assert data["config"]["filter_priority"] == []
    assert data["config"]["filter_due"] == []
    assert data["config"]["filter_labels"] == []
    # The stored row itself is untouched by a read (upgrade happens in the
    # response only) — this is a read-time projection, not a write-on-read.
    view.refresh_from_db()
    assert view.schema_version == 1


def test_patch_with_config_stamps_current_schema_version(pm_client, project, saved_view):
    """A PATCH that rewrites config is stamped to the current schema_version."""
    new_config = {**VALID_CONFIG, "filter_priority": ["high"]}
    resp = pm_client.patch(
        _url(project.pk, saved_view.pk),
        {"config": new_config},
        format="json",
    )
    assert resp.status_code == 200
    saved_view.refresh_from_db()
    assert saved_view.schema_version == 4
    assert saved_view.config["filter_priority"] == ["high"]


def test_patch_name_only_does_not_bump_schema_version(pm_client, project):
    """A name-only PATCH must not falsely claim a v1 config is v2-shaped.

    Regression guard: stamping schema_version on every PATCH (regardless of
    whether config was rewritten) would make the read-side migration chain skip
    backfilling filter_* onto a row whose stored config never actually gained
    those keys (#1918).
    """
    stale = BoardSavedView.objects.create(
        project=project,
        name="Original",
        config=dict(VALID_CONFIG),
        schema_version=1,
    )
    resp = pm_client.patch(
        _url(project.pk, stale.pk),
        {"name": "Renamed"},
        format="json",
    )
    assert resp.status_code == 200
    stale.refresh_from_db()
    assert stale.name == "Renamed"
    assert stale.schema_version == 1
    assert "filter_assignees" not in stale.config

    # The read path still self-heals: the response upgrades on the fly.
    resp = pm_client.get(_url(project.pk))
    data = next(v for v in resp.json() if v["id"] == str(stale.pk))
    assert data["config"]["filter_assignees"] == []


# ---------------------------------------------------------------------------
# Label facet persistence (#2385) — config.filter_labels
#
# Before this fix every layer failed open: the client typed `filters` as
# FacetFilters (which includes labels) but the wire type and mappers omitted
# them, and validate_config returned a three-key whitelist that silently dropped
# filter_labels. A user set a label filter, saved the view, reopened it, and the
# filter was gone with no message. These tests pin the round-trip shut.
# ---------------------------------------------------------------------------


def test_post_round_trips_filter_labels(pm_client, project):
    """The regression guard for the data-loss bug: a saved label filter survives."""
    config = {**VALID_CONFIG, "filter_labels": ["lbl-a", "lbl-b"]}
    resp = pm_client.post(
        _url(project.pk),
        {"name": "Labeled view", "config": config},
        format="json",
    )
    assert resp.status_code == 201
    assert resp.json()["config"]["filter_labels"] == ["lbl-a", "lbl-b"]


def test_filter_labels_survives_post_then_get(pm_client, project):
    """Round-trip through the DB, not just the create response.

    The create response could echo a value the write path never persisted, so
    the acceptance criterion is explicitly a POST followed by an independent GET.
    """
    config = {**VALID_CONFIG, "filter_labels": ["lbl-a"]}
    created = pm_client.post(
        _url(project.pk),
        {"name": "Labeled view", "config": config},
        format="json",
    )
    assert created.status_code == 201
    view_id = created.json()["id"]

    resp = pm_client.get(_url(project.pk))
    assert resp.status_code == 200
    data = next(v for v in resp.json() if v["id"] == view_id)
    assert data["config"]["filter_labels"] == ["lbl-a"]

    # And it is genuinely on the row, not reconstructed by the read migration.
    assert BoardSavedView.objects.get(pk=view_id).config["filter_labels"] == ["lbl-a"]


def test_post_keeps_label_ids_that_no_longer_exist(pm_client, project):
    """A deleted label's id must survive in the stored config.

    Deliberately *not* validated against the Label table: the client needs the
    dangling id to render the deleted-label tombstone and offer repair. Dropping
    it server-side would silently rewrite the user's saved view — the same
    fail-open behavior this issue fixes.
    """
    config = {**VALID_CONFIG, "filter_labels": ["00000000-0000-0000-0000-000000000000"]}
    resp = pm_client.post(
        _url(project.pk),
        {"name": "Ghost label", "config": config},
        format="json",
    )
    assert resp.status_code == 201
    assert resp.json()["config"]["filter_labels"] == ["00000000-0000-0000-0000-000000000000"]


def test_post_rejects_non_string_label_facet(pm_client, project):
    """Label ids are opaque (no enum) but must still be a list of strings."""
    bad = {**VALID_CONFIG, "filter_labels": [42]}
    resp = pm_client.post(
        _url(project.pk),
        {"name": "Bad labels", "config": bad},
        format="json",
    )
    assert resp.status_code == 400


def test_post_dedupes_filter_labels(pm_client, project):
    config = {**VALID_CONFIG, "filter_labels": ["lbl-a", "lbl-a", "lbl-b"]}
    resp = pm_client.post(
        _url(project.pk),
        {"name": "Dup labels", "config": config},
        format="json",
    )
    assert resp.status_code == 201
    assert resp.json()["config"]["filter_labels"] == ["lbl-a", "lbl-b"]


def test_patch_can_clear_filter_labels(pm_client, project):
    """Removing every label from a saved view persists as an empty list.

    Guards the inverse of the original bug — a cleared filter must not read back
    as the previous selection because the key was omitted rather than emptied.
    """
    created = pm_client.post(
        _url(project.pk),
        {"name": "Clearable", "config": {**VALID_CONFIG, "filter_labels": ["lbl-a"]}},
        format="json",
    )
    view_id = created.json()["id"]

    resp = pm_client.patch(
        _url(project.pk, view_id),
        {"config": {**VALID_CONFIG, "filter_labels": []}},
        format="json",
    )
    assert resp.status_code == 200
    assert resp.json()["config"]["filter_labels"] == []
    assert BoardSavedView.objects.get(pk=view_id).config["filter_labels"] == []


# ---------------------------------------------------------------------------
# RBAC: PATCH/DELETE carry a Member+ floor, not just creator-or-Scheduler (#4595)
# ---------------------------------------------------------------------------


@pytest.fixture
def member_saved_view(project, member):
    return BoardSavedView.objects.create(
        project=project, name="Mine", config=VALID_CONFIG, created_by=member
    )


def test_demoted_creator_cannot_patch(project, member, member_saved_view):
    """A creator demoted to Viewer is read-only again — Viewer = read-only (#4595)."""
    ProjectMembership.objects.filter(project=project, user=member).update(role=Role.VIEWER)
    c = APIClient()
    c.force_authenticate(member)
    resp = c.patch(_url(project.pk, member_saved_view.pk), {"name": "Nope"}, format="json")
    assert resp.status_code == 403
    member_saved_view.refresh_from_db()
    assert member_saved_view.name == "Mine"


def test_demoted_creator_cannot_delete(project, member, member_saved_view):
    ProjectMembership.objects.filter(project=project, user=member).update(role=Role.VIEWER)
    c = APIClient()
    c.force_authenticate(member)
    resp = c.delete(_url(project.pk, member_saved_view.pk))
    assert resp.status_code == 403
    assert BoardSavedView.objects.filter(pk=member_saved_view.pk).exists()


def test_member_creator_can_patch_and_delete(member_client, project, member_saved_view):
    resp = member_client.patch(
        _url(project.pk, member_saved_view.pk), {"name": "New"}, format="json"
    )
    assert resp.status_code == 200
    resp = member_client.delete(_url(project.pk, member_saved_view.pk))
    assert resp.status_code == 204


# --- facet list bounds (#2395) ----------------------------------------------

_FACET_TOKEN = {
    "filter_assignees": "r1",
    "filter_labels": "l1",
    "filter_priority": "high",
    "filter_due": "overdue",
}


@pytest.mark.parametrize("key", sorted(_FACET_TOKEN))
def test_facet_list_at_the_entry_cap_is_accepted(pm_client, project, key):
    config = {**VALID_CONFIG, key: [_FACET_TOKEN[key]] * 200}
    resp = pm_client.post(_url(project.pk), {"name": f"cap {key}", "config": config}, format="json")
    assert resp.status_code == 201, resp.json()


@pytest.mark.parametrize("key", sorted(_FACET_TOKEN))
def test_facet_list_over_the_entry_cap_is_400_not_truncated(pm_client, project, key):
    config = {**VALID_CONFIG, key: [_FACET_TOKEN[key]] * 201}
    resp = pm_client.post(
        _url(project.pk), {"name": f"over {key}", "config": config}, format="json"
    )
    assert resp.status_code == 400
    assert not BoardSavedView.objects.filter(project=project, name=f"over {key}").exists()


@pytest.mark.parametrize("key", ["filter_assignees", "filter_labels"])
def test_facet_entry_length_cap(pm_client, project, key):
    ok = pm_client.post(
        _url(project.pk),
        {"name": f"len ok {key}", "config": {**VALID_CONFIG, key: ["x" * 128]}},
        format="json",
    )
    assert ok.status_code == 201, ok.json()
    over = pm_client.post(
        _url(project.pk),
        {"name": f"len over {key}", "config": {**VALID_CONFIG, key: ["x" * 129]}},
        format="json",
    )
    assert over.status_code == 400


def test_patch_rename_onto_sibling_name_is_400(pm_client, pm, project, saved_view):
    """Renaming onto a taken name answers 400 on `name` and leaves the row alone (#5316)."""
    BoardSavedView.objects.create(project=project, name="Taken", config=VALID_CONFIG, created_by=pm)
    resp = pm_client.patch(_url(project.pk, saved_view.pk), {"name": "Taken"}, format="json")
    assert resp.status_code == 400
    assert "name" in resp.json()
    saved_view.refresh_from_db()
    assert saved_view.name == "Original"


def test_patch_rename_to_own_name_succeeds(pm_client, project, saved_view):
    resp = pm_client.patch(_url(project.pk, saved_view.pk), {"name": "Original"}, format="json")
    assert resp.status_code == 200


# ---------------------------------------------------------------------------
# Saved views on every filtered project view (#2445, ADR-1795)
# ---------------------------------------------------------------------------

_SHARED_FILTERS = {
    "home_view": "grid",
    "filter_q": "pour footings",
    "filter_status": ["NOT_STARTED", "REVIEW"],
    "filter_governance": ["hybrid", "flow"],
    "filter_sprint": "none",
    "filter_epic": "0b0e7c2e-7f5c-4f0e-9d0a-3a2b1c4d5e6f",
    "filter_critical": True,
    "filter_blocked": True,
    "filter_leaf": True,
    "filter_readiness": ["ready"],
    "filter_unestimated": True,
}


def _create(client, project, name="Cross-view", **config):
    return client.post(
        _url(project.pk), {"name": name, "config": {**VALID_CONFIG, **config}}, format="json"
    )


def test_post_round_trips_the_shared_filters_and_home_view(member_client, project):
    resp = _create(member_client, project, filter_assignees=["me"], **_SHARED_FILTERS)
    assert resp.status_code == 201, resp.json()
    listed = member_client.get(_url(project.pk)).json()[0]["config"]
    assert {k: listed[k] for k in _SHARED_FILTERS} == _SHARED_FILTERS
    # "me" stays a word: it means whoever opens the view, not the person who saved it.
    assert listed["filter_assignees"] == ["me"]


def test_a_view_saved_before_v4_reads_as_an_unfiltered_board_view(pm_client, pm, project):
    BoardSavedView.objects.create(
        project=project,
        name="Old",
        config={**VALID_CONFIG, "filter_labels": ["l1"]},
        schema_version=3,
        created_by=pm,
    )
    data = pm_client.get(_url(project.pk)).json()[0]
    assert data["schema_version"] == 4
    assert data["config"]["home_view"] == "board"
    assert data["config"]["filter_labels"] == ["l1"]
    assert data["config"]["filter_q"] == ""
    assert data["config"]["filter_status"] == []
    assert data["config"]["filter_governance"] == []
    assert data["config"]["filter_sprint"] is None
    assert data["config"]["filter_critical"] is False


@pytest.mark.parametrize(
    "bad",
    [
        {"home_view": "calendar"},
        {"home_view": ["grid"]},
        {"filter_q": "x" * 201},
        {"filter_q": 7},
        {"filter_status": ["DONE"]},
        {"filter_status": "REVIEW"},
        {"filter_governance": ["scrum"]},
        {"filter_governance": "hybrid"},
        {"filter_status": ["REVIEW"] * 201},
        {"filter_sprint": "s" * 129},
        {"filter_epic": {"id": 1}},
        {"filter_critical": "yes"},
        {"filter_unestimated": 1},
        {"filter_readiness": ["finished"]},
    ],
)
def test_post_rejects_a_malformed_shared_filter(member_client, project, bad):
    resp = _create(member_client, project, **bad)
    assert resp.status_code == 400
    assert next(iter(bad)) in str(resp.json()["config"])


def test_patch_by_an_older_client_keeps_the_filters_it_does_not_know(member_client, project):
    """A 0.4 client repairs a deleted label by sending only the version 3 keys."""
    view_id = _create(member_client, project, filter_labels=["gone"], **_SHARED_FILTERS).json()[
        "id"
    ]
    resp = member_client.patch(
        _url(project.pk, view_id),
        {"config": {**VALID_CONFIG, "filter_labels": []}},
        format="json",
    )
    assert resp.status_code == 200
    config = resp.json()["config"]
    assert config["filter_labels"] == []
    assert {k: config[k] for k in _SHARED_FILTERS} == _SHARED_FILTERS


def test_patch_can_still_clear_a_shared_filter(member_client, project):
    view_id = _create(member_client, project, **_SHARED_FILTERS).json()["id"]
    resp = member_client.patch(
        _url(project.pk, view_id),
        {"config": {**VALID_CONFIG, "filter_q": "", "filter_epic": None}},
        format="json",
    )
    assert resp.json()["config"]["filter_q"] == ""
    assert resp.json()["config"]["filter_epic"] is None


def test_query_bound_matches_the_task_list(member_client, project):
    """A saved search the task list would refuse could never be applied."""
    from trueppm_api.apps.projects.serializers import _SAVED_VIEW_QUERY_MAX_LENGTH
    from trueppm_api.apps.projects.task_filters import MAX_TEXT_LENGTH

    assert _SAVED_VIEW_QUERY_MAX_LENGTH == MAX_TEXT_LENGTH
