"""Tests for independent leaf-surface visibility toggles (ADR-0193, issue 956).

Four nullable booleans (show_reporting, show_time_tracking, show_baselines,
show_monte_carlo) let an Admin independently hide each leaf surface. The
effective value is project.show_<surface> if set, else the methodology default.
Hide-only (ADR-0041): the endpoint and route stay reachable regardless.
"""

from __future__ import annotations

from datetime import date

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import (
    Calendar,
    Methodology,
    Project,
    Sprint,
    SprintState,
)
from trueppm_api.apps.projects.surface_visibility import SURFACE_CONSUMERS, SURFACE_KEYS

User = get_user_model()


# ---------------------------------------------------------------------------
# Fixtures
# ---------------------------------------------------------------------------


@pytest.fixture
def calendar(db: object) -> Calendar:
    return Calendar.objects.create(name="Std")


@pytest.fixture
def waterfall_project(calendar: Calendar) -> Project:
    p = Project.objects.create(name="WaterfallProj", start_date=date(2026, 4, 1), calendar=calendar)
    p.methodology = Methodology.WATERFALL
    p.save()
    return p


@pytest.fixture
def agile_project(calendar: Calendar) -> Project:
    p = Project.objects.create(name="AgileProj", start_date=date(2026, 4, 1), calendar=calendar)
    p.methodology = Methodology.AGILE
    p.save()
    return p


def _client_for(project: Project, role: int, username: str) -> APIClient:
    user = User.objects.create_user(username=username, password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=role)
    client = APIClient()
    client.force_authenticate(user=user)
    return client


# ---------------------------------------------------------------------------
# Unit-level tests for the resolution logic
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_surface_visibility_defaults_by_methodology_waterfall(
    waterfall_project: Project,
) -> None:
    """Waterfall default: all four surfaces on."""
    from trueppm_api.apps.projects.surface_visibility import resolve_effective_visibility

    result = resolve_effective_visibility(waterfall_project)
    assert result == {
        "reporting": True,
        "time_tracking": True,
        "baselines": True,
        "monte_carlo": True,
    }


@pytest.mark.django_db
def test_surface_visibility_defaults_by_methodology_agile(
    agile_project: Project,
) -> None:
    """Agile default: reporting and time_tracking on; baselines and monte_carlo off."""
    from trueppm_api.apps.projects.surface_visibility import resolve_effective_visibility

    result = resolve_effective_visibility(agile_project)
    assert result == {
        "reporting": True,
        "time_tracking": True,
        "baselines": False,
        "monte_carlo": False,
    }


@pytest.mark.django_db
def test_explicit_override_beats_methodology_default(
    agile_project: Project,
) -> None:
    """An explicit show_baselines=True overrides the AGILE default of False."""
    from trueppm_api.apps.projects.surface_visibility import resolve_effective_visibility

    agile_project.show_baselines = True
    agile_project.save()

    result = resolve_effective_visibility(agile_project)
    assert result["baselines"] is True
    # The other AGILE-off surface is still off (no override for monte_carlo).
    assert result["monte_carlo"] is False


@pytest.mark.django_db
def test_null_falls_back_to_methodology_default(
    waterfall_project: Project,
) -> None:
    """show_reporting=None means inherit: waterfall default is True."""
    from trueppm_api.apps.projects.surface_visibility import resolve_effective_visibility

    # Explicit NULL — same as the default, but ensures the path is exercised.
    waterfall_project.show_reporting = None
    waterfall_project.save()

    result = resolve_effective_visibility(waterfall_project)
    assert result["reporting"] is True


# ---------------------------------------------------------------------------
# Serializer / API-level tests
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_effective_surface_visibility_in_serializer(
    waterfall_project: Project,
) -> None:
    """GET /api/v1/projects/{id}/ → effective_surface_visibility + inherited_surface_visibility."""
    client = _client_for(waterfall_project, Role.MEMBER, "sv_reader")
    resp = client.get(f"/api/v1/projects/{waterfall_project.pk}/")
    assert resp.status_code == 200
    eff = resp.data["effective_surface_visibility"]
    inh = resp.data["inherited_surface_visibility"]
    # Both dicts must be present and carry all four keys.
    for key in ("reporting", "time_tracking", "baselines", "monte_carlo"):
        assert key in eff, f"effective missing key: {key}"
        assert key in inh, f"inherited missing key: {key}"
    # Waterfall: all on.
    assert eff == {"reporting": True, "time_tracking": True, "baselines": True, "monte_carlo": True}
    assert inh == {"reporting": True, "time_tracking": True, "baselines": True, "monte_carlo": True}


@pytest.mark.django_db
def test_surface_consumers_tells_an_inert_preference_from_a_wired_one(
    waterfall_project: Project,
) -> None:
    """A client can tell that time_tracking and default_view change nothing (#3400).

    The flag must not follow the project's own value: the point is that a stored
    ``show_time_tracking=False`` is still reported as having no consumer.
    """
    waterfall_project.show_time_tracking = False
    waterfall_project.save()
    client = _client_for(waterfall_project, Role.MEMBER, "sv_consumers")
    resp = client.get(f"/api/v1/projects/{waterfall_project.pk}/")
    assert resp.status_code == 200
    assert resp.data["effective_surface_visibility"]["time_tracking"] is False
    assert resp.data["surface_consumers"] == {
        "reporting": True,
        "time_tracking": False,
        "baselines": True,
        "monte_carlo": True,
        "default_view": False,
    }


@pytest.mark.django_db
def test_surface_consumers_is_read_only(waterfall_project: Project) -> None:
    """An Admin PATCH cannot change it: it describes the clients, not the project."""
    client = _client_for(waterfall_project, Role.ADMIN, "sv_consumers_admin")
    resp = client.patch(
        f"/api/v1/projects/{waterfall_project.pk}/",
        {"surface_consumers": {"time_tracking": True}},
        format="json",
    )
    assert resp.status_code == 200
    assert resp.data["surface_consumers"]["time_tracking"] is False


def test_every_surface_declares_whether_it_has_a_consumer() -> None:
    """A fifth surface cannot be added without stating whether anything reads it."""
    assert set(SURFACE_CONSUMERS) == {*SURFACE_KEYS, "default_view"}


@pytest.mark.django_db
def test_admin_can_set_surface_override(
    waterfall_project: Project,
) -> None:
    """PATCH show_reporting=False by an Admin succeeds (200) and persists."""
    client = _client_for(waterfall_project, Role.ADMIN, "sv_admin")
    resp = client.patch(
        f"/api/v1/projects/{waterfall_project.pk}/",
        {"show_reporting": False},
        format="json",
    )
    assert resp.status_code == 200
    waterfall_project.refresh_from_db()
    assert waterfall_project.show_reporting is False
    # The serializer should echo the new effective value.
    assert resp.data["effective_surface_visibility"]["reporting"] is False


@pytest.mark.django_db
@pytest.mark.parametrize("field", [f"show_{key}" for key in SURFACE_KEYS])
def test_non_admin_cannot_set_surface_override(
    waterfall_project: Project,
    field: str,
) -> None:
    """Member-role PATCH of ANY ``show_*`` override is rejected with 403.

    Parametrized over the live ``SURFACE_KEYS`` tuple rather than a hand-copied
    list, so a fifth surface added later is covered without anyone remembering to
    add a case (#3376). It matters most for ``show_time_tracking``: nothing reads
    that column, the settings row now says so in as many words, and the plausible
    next reading of "it does nothing" is "so let a Scheduler set it". The gate is
    field-agnostic today — membership in ``_SCHEDULER_WRITABLE_FIELDS`` — which is
    exactly why a per-field assertion is what would catch one field being carved
    out of it.
    """
    client = _client_for(waterfall_project, Role.MEMBER, "sv_member")
    resp = client.patch(
        f"/api/v1/projects/{waterfall_project.pk}/",
        {field: False},
        format="json",
    )
    assert resp.status_code == 403
    waterfall_project.refresh_from_db()
    # Field must remain unchanged (None = inherit).
    assert getattr(waterfall_project, field) is None


@pytest.mark.django_db
@pytest.mark.parametrize("field", [f"show_{key}" for key in SURFACE_KEYS])
def test_scheduler_cannot_set_surface_override(
    waterfall_project: Project,
    field: str,
) -> None:
    """A Scheduler passes the permission gate but is blocked by serializer field-gating.

    ``show_*`` are not in ``_SCHEDULER_WRITABLE_FIELDS`` (serializers.py), so the
    ``validate()`` field-governance gate rejects a Scheduler write with 400 (not
    403 — the Scheduler clears the viewset's write gate, unlike Member/Viewer).
    Without this case, adding a ``show_*`` field to the scheduler-writable set
    would silently regress; parametrizing over the live ``SURFACE_KEYS`` means one
    field being carved out is caught too, not just the whole family (#3376).
    Mirrors
    ``test_sharing_inheritance.py::test_project_scheduler_cannot_set_override``.
    """
    client = _client_for(waterfall_project, Role.SCHEDULER, "sv_scheduler")
    resp = client.patch(
        f"/api/v1/projects/{waterfall_project.pk}/",
        {field: False},
        format="json",
    )
    assert resp.status_code == 400
    waterfall_project.refresh_from_db()
    # Field must remain unchanged (None = inherit).
    assert getattr(waterfall_project, field) is None


def _sprint(project: Project, state: str, **extra: object) -> None:
    Sprint.objects.create(
        project=project,
        name=f"S-{state}",
        state=state,
        start_date=date(2026, 1, 5),
        finish_date=date(2026, 1, 16),
        **extra,
    )


@pytest.mark.django_db
def test_agile_monte_carlo_defaults_on_after_a_completed_sprint(agile_project: Project) -> None:
    """#3339: velocity history turns the AGILE forecast on; baselines stay off."""
    _sprint(agile_project, SprintState.PLANNED)
    _sprint(agile_project, SprintState.CANCELLED)
    _sprint(agile_project, SprintState.COMPLETED, is_deleted=True)
    admin_client = _client_for(agile_project, Role.ADMIN, "agile-admin")
    url = f"/api/v1/projects/{agile_project.pk}/"
    before = admin_client.get(url).data
    assert before["effective_surface_visibility"]["monte_carlo"] is False

    _sprint(agile_project, SprintState.COMPLETED)
    after = admin_client.get(url).data
    assert after["effective_surface_visibility"]["monte_carlo"] is True
    assert after["inherited_surface_visibility"]["monte_carlo"] is True
    assert after["effective_surface_visibility"]["baselines"] is False
    rows = admin_client.get("/api/v1/projects/").data
    rows = rows["results"] if isinstance(rows, dict) else rows
    row = next(r for r in rows if r["id"] == str(agile_project.pk))
    assert row["effective_surface_visibility"]["monte_carlo"] is True


@pytest.mark.django_db
def test_explicit_monte_carlo_off_wins_over_completed_sprint(agile_project: Project) -> None:
    from trueppm_api.apps.projects.surface_visibility import resolve_effective_visibility

    _sprint(agile_project, SprintState.COMPLETED)
    agile_project.show_monte_carlo = False
    agile_project.save(update_fields=["show_monte_carlo"])
    assert resolve_effective_visibility(agile_project)["monte_carlo"] is False
