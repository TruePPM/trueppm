"""The program slip policy at every door that creates or accepts a cross-project link (#676).

``block`` refuses a new link onto a predecessor at or past the threshold and nothing else;
``warn`` allows it and the program overview counts it; ``none`` does neither. Existing links
are never touched, and a refusal never names the predecessor, its project or its dates.
"""

from __future__ import annotations

import ast
import json
import uuid
from datetime import date, timedelta
from pathlib import Path
from typing import Any

import pytest
from django.apps import apps as django_apps
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProgramMembership, ProjectMembership, Role
from trueppm_api.apps.projects.backfill import mark_previously_accepted_dependencies
from trueppm_api.apps.projects.cross_project_slip import predecessor_slip_days
from trueppm_api.apps.projects.models import (
    Baseline,
    BaselineTask,
    Calendar,
    Dependency,
    Program,
    Project,
    SlipPropagation,
    Task,
    cascade_project_children_soft_delete,
)

START = date(2030, 3, 4)
PLANNED = date(2030, 3, 15)
URL = "/api/v1/dependencies/"
CODE = "cross_project_slip_blocked"


@pytest.fixture(autouse=True)
def _no_dispatch(monkeypatch: pytest.MonkeyPatch) -> None:
    """Recalculation is not under test; an eager run would rewrite the forecast finishes."""
    monkeypatch.setattr(
        "trueppm_api.apps.projects.views._enqueue_recalculate", lambda *a, **k: None
    )


def _user(name: str) -> Any:
    return get_user_model().objects.create_user(username=f"{name}676", password="pw")


def _client(user: Any) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=user)
    return c


@pytest.fixture
def world(db: object) -> dict[str, Any]:
    """A program blocking at 3 days, A's task 5 days late against its baseline, and B's task."""
    cal = Calendar.objects.create(name="Std676")
    program = Program.objects.create(
        name="GA",
        risk_slip_propagation=SlipPropagation.BLOCK,
        risk_escalation_days=3,
    )
    a = Project.objects.create(name="Upstream-A", start_date=START, calendar=cal, program=program)
    b = Project.objects.create(name="B", start_date=START, calendar=cal, program=program)
    both = _user("both")
    for p in (a, b):
        ProjectMembership.objects.create(project=p, user=both, role=Role.ADMIN)
    ProgramMembership.objects.create(program=program, user=both, role=Role.VIEWER)
    pred = Task.objects.create(project=a, name="Secret predecessor", duration=5)
    succ = Task.objects.create(project=b, name="B1", duration=2)
    baseline = Baseline.objects.create(project=a, name="Plan", is_active=True, has_cpm_dates=True)
    BaselineTask.objects.create(
        baseline=baseline,
        task_id=pred.pk,
        task_name=pred.name,
        finish=PLANNED,
        finish_at_day_start=False,
        duration=5,
    )
    w = {
        "program": program,
        "a": a,
        "b": b,
        "both": both,
        "pred": pred,
        "succ": succ,
        "baseline": baseline,
    }
    _slip(w, 5)
    return w


def _slip(world: dict[str, Any], days: int) -> None:
    Task.objects.filter(pk=world["pred"].pk).update(early_finish=PLANNED + timedelta(days=days))


def _policy(world: dict[str, Any], policy: str) -> None:
    Program.objects.filter(pk=world["program"].pk).update(risk_slip_propagation=policy)


def _create(world: dict[str, Any], user: Any = None) -> Any:
    return _client(user or world["both"]).post(
        URL,
        {"predecessor": str(world["pred"].pk), "successor": str(world["succ"].pk)},
        format="json",
    )


def _bulk(world: dict[str, Any]) -> Any:
    return _client(world["both"]).post(
        f"/api/v1/projects/{world['a'].pk}/tasks/bulk/",
        {
            "operations": [{"op": "create", "data": {"name": "New", "duration": 1}}],
            "dependencies": {
                "created": [
                    {"predecessor": str(world["pred"].pk), "successor": str(world["succ"].pk)}
                ]
            },
        },
        format="json",
    )


def _pending(world: dict[str, Any]) -> Dependency:
    return Dependency.objects.create(
        predecessor=world["pred"], successor=world["succ"], pending_acceptance=True
    )


# --- the threshold, on each door -------------------------------------------------------


@pytest.mark.parametrize(("days", "refused"), [(2, False), (3, True), (4, True), (-4, False)])
def test_create_refuses_at_and_above_the_threshold(
    world: dict[str, Any], days: int, refused: bool
) -> None:
    _slip(world, days)
    r = _create(world)
    if refused:
        assert r.status_code == 422, r.data
        assert r.json()["code"] == CODE
        assert r.json()["threshold_days"] == 3
        assert not Dependency.objects.exists()
    else:
        assert r.status_code == 201, r.data


@pytest.mark.parametrize(("days", "refused"), [(2, False), (3, True)])
def test_bulk_rejects_the_row_and_not_the_batch(
    world: dict[str, Any], days: int, refused: bool
) -> None:
    _slip(world, days)
    r = _bulk(world)
    assert r.status_code in (200, 207), r.data
    deps = r.json()["dependencies"]
    if refused:
        assert [row["code"] for row in deps["rejected"]] == [CODE]
        assert not Dependency.objects.exists()
    else:
        assert deps["rejected"] == []
        assert Dependency.objects.count() == 1


@pytest.mark.parametrize(("days", "refused"), [(2, False), (3, True)])
def test_accept_refuses_and_leaves_the_proposal_pending(
    world: dict[str, Any], days: int, refused: bool
) -> None:
    edge = _pending(world)
    _slip(world, days)
    r = _client(world["both"]).post(f"{URL}{edge.pk}/accept/")
    edge.refresh_from_db()
    assert r.status_code == (422 if refused else 200), r.data
    assert edge.pending_acceptance is refused
    assert edge.is_deleted is False


def test_reject_is_never_blocked(world: dict[str, Any]) -> None:
    edge = _pending(world)
    assert _client(world["both"]).post(f"{URL}{edge.pk}/reject/").status_code == 200


def test_repointing_an_existing_link_onto_a_slipping_task_is_a_new_link(
    world: dict[str, Any],
) -> None:
    on_plan = Task.objects.create(project=world["a"], name="on plan", duration=1)
    edge = Dependency.objects.create(predecessor=on_plan, successor=world["succ"])
    r = _client(world["both"]).patch(
        f"{URL}{edge.pk}/", {"predecessor": str(world["pred"].pk)}, format="json"
    )
    assert r.status_code == 422, r.data
    edge.refresh_from_db()
    assert edge.predecessor_id == on_plan.pk


# --- what the policy leaves alone ------------------------------------------------------


@pytest.mark.parametrize("policy", [SlipPropagation.WARN, SlipPropagation.NONE])
def test_warn_and_none_allow_every_door(world: dict[str, Any], policy: str) -> None:
    _policy(world, policy)
    assert _create(world).status_code == 201
    Dependency.objects.all().delete()
    assert _bulk(world).json()["dependencies"]["rejected"] == []
    Dependency.objects.all().delete()
    edge = _pending(world)
    assert _client(world["both"]).post(f"{URL}{edge.pk}/accept/").status_code == 200


def test_switching_the_policy_applies_to_the_next_write(world: dict[str, Any]) -> None:
    assert _create(world).status_code == 422
    _policy(world, SlipPropagation.WARN)
    assert _create(world).status_code == 201


def test_existing_links_survive_and_stay_editable(world: dict[str, Any]) -> None:
    edge = Dependency.objects.create(predecessor=world["pred"], successor=world["succ"])
    r = _client(world["both"]).patch(f"{URL}{edge.pk}/", {"lag": 4}, format="json")
    assert r.status_code == 200, r.data
    edge.refresh_from_db()
    assert (edge.is_deleted, edge.pending_acceptance, edge.lag) == (False, False, 4)


def _upstream_scheduler(world: dict[str, Any]) -> Any:
    """Schedules project A only, so an edit of theirs needs project B's consent again."""
    user = _user("upstream")
    ProjectMembership.objects.create(project=world["a"], user=user, role=Role.SCHEDULER)
    ProgramMembership.objects.create(program=world["program"], user=user, role=Role.VIEWER)
    return user


@pytest.mark.parametrize("terms", [{"lag": 4}, {"dep_type": "FF"}])
def test_an_accepted_link_sent_back_by_an_edit_can_be_accepted_again(
    world: dict[str, Any], terms: dict[str, Any]
) -> None:
    edge = Dependency.objects.create(predecessor=world["pred"], successor=world["succ"])
    upstream = _client(_upstream_scheduler(world))
    assert upstream.patch(f"{URL}{edge.pk}/", terms, format="json").status_code == 200
    edge.refresh_from_db()
    assert edge.pending_acceptance is True
    # A second edit while it waits does not lose the fact that it was accepted.
    assert upstream.patch(f"{URL}{edge.pk}/", {"lag": 9}, format="json").status_code == 200
    # Nor does the purge of old history rows.
    Dependency.history.filter(id=edge.pk).delete()

    r = _client(world["both"]).post(f"{URL}{edge.pk}/accept/")
    assert r.status_code == 200, r.data
    edge.refresh_from_db()
    assert (edge.pending_acceptance, edge.previously_accepted) == (False, False)


def test_editing_a_proposal_nobody_accepted_does_not_exempt_it(world: dict[str, Any]) -> None:
    edge = _pending(world)
    for user in (_upstream_scheduler(world), world["both"]):
        r = _client(user).patch(f"{URL}{edge.pk}/", {"lag": edge.lag + 1}, format="json")
        assert r.status_code == 200, r.data
        edge.refresh_from_db()
    assert (edge.pending_acceptance, edge.previously_accepted) == (True, False)
    assert _client(world["both"]).post(f"{URL}{edge.pk}/accept/").status_code == 422


def test_repointing_a_sent_back_link_makes_it_new_again(world: dict[str, Any]) -> None:
    """The exemption belongs to one pair of tasks, not to the row."""
    edge = Dependency.objects.create(predecessor=world["pred"], successor=world["succ"])
    upstream = _client(_upstream_scheduler(world))
    assert upstream.patch(f"{URL}{edge.pk}/", {"lag": 4}, format="json").status_code == 200
    other = Task.objects.create(project=world["a"], name="other", duration=1)
    r = upstream.patch(f"{URL}{edge.pk}/", {"predecessor": str(other.pk)}, format="json")
    assert r.status_code == 200, r.data
    BaselineTask.objects.create(
        baseline=world["baseline"], task_id=other.pk, task_name="", finish=PLANNED, duration=1
    )
    Task.objects.filter(pk=other.pk).update(early_finish=PLANNED + timedelta(days=9))

    assert _client(world["both"]).post(f"{URL}{edge.pk}/accept/").status_code == 422
    edge.refresh_from_db()
    assert (edge.pending_acceptance, edge.previously_accepted) == (True, False)


def test_upgrade_marks_links_already_sent_back_and_not_plain_proposals(
    world: dict[str, Any],
) -> None:
    sent_back = Dependency.objects.create(predecessor=world["pred"], successor=world["succ"])
    sent_back.pending_acceptance = True
    sent_back.save()
    other = Task.objects.create(project=world["b"], name="B2", duration=1)
    proposal = Dependency.objects.create(
        predecessor=world["pred"], successor=other, pending_acceptance=True
    )
    # Accepted once, but between a different pair of tasks.
    elsewhere = Task.objects.create(project=world["b"], name="B3", duration=1)
    moved = Dependency.objects.create(predecessor=world["pred"], successor=elsewhere)
    moved.successor = Task.objects.create(project=world["b"], name="B4", duration=1)
    moved.pending_acceptance = True
    moved.save()

    mark_previously_accepted_dependencies(django_apps, None)

    for edge, expected in ((sent_back, True), (proposal, False), (moved, False)):
        edge.refresh_from_db()
        assert edge.previously_accepted is expected


@pytest.mark.parametrize("what", ["task", "project"])
@pytest.mark.parametrize("pending", [False, True])
def test_a_restore_brings_a_link_back_as_it_was(
    world: dict[str, Any], what: str, pending: bool
) -> None:
    """A restored link is an existing link: allowed under block, its consent unchanged."""
    ProjectMembership.objects.filter(project=world["a"], user=world["both"]).update(role=Role.OWNER)
    edge = Dependency.objects.create(
        predecessor=world["pred"], successor=world["succ"], pending_acceptance=pending
    )
    client = _client(world["both"])
    url = f"/api/v1/tasks/{world['pred'].pk}/"
    if what == "project":
        url = f"/api/v1/projects/{world['a'].pk}/"
    assert client.delete(url).status_code in (200, 202, 204)
    if what == "project":
        cascade_project_children_soft_delete(world["a"].pk)
    edge.refresh_from_db()
    assert edge.is_deleted is True

    r = client.post(f"{url}restore/")
    assert r.status_code == 200, r.data
    edge.refresh_from_db()
    assert (edge.is_deleted, edge.pending_acceptance) == (False, pending)
    if pending:
        # Still a proposal, so accepting it is still a new link.
        assert predecessor_slip_days([world["pred"].pk]) == {world["pred"].pk: 5}
        assert client.post(f"{URL}{edge.pk}/accept/").status_code == 422


@pytest.mark.parametrize("policy", [SlipPropagation.BLOCK, SlipPropagation.NONE])
def test_neither_programs_policy_governs_a_link_across_programs(
    world: dict[str, Any], policy: str
) -> None:
    """Links stay inside one program, so the refusal is that rule and never the slip."""
    other = Program.objects.create(
        name="Other", risk_slip_propagation=policy, risk_escalation_days=1
    )
    Project.objects.filter(pk=world["b"].pk).update(program=other)
    _policy(world, policy)
    r = _create(world)
    assert r.status_code == 400, r.data
    assert "same program" in json.dumps(r.json()).lower()
    assert CODE not in json.dumps(r.json())
    assert not Dependency.objects.exists()


def test_a_link_inside_one_project_is_not_governed(world: dict[str, Any]) -> None:
    sibling = Task.objects.create(project=world["a"], name="A2", duration=1)
    r = _client(world["both"]).post(
        URL, {"predecessor": str(world["pred"].pk), "successor": str(sibling.pk)}, format="json"
    )
    assert r.status_code == 201, r.data


def test_no_active_baseline_and_finished_work_are_not_slipping(world: dict[str, Any]) -> None:
    pred = world["pred"]
    assert predecessor_slip_days([pred.pk]) == {pred.pk: 5}
    Task.objects.filter(pk=pred.pk).update(actual_finish=PLANNED + timedelta(days=5))
    assert predecessor_slip_days([pred.pk]) == {}
    Task.objects.filter(pk=pred.pk).update(actual_finish=None)
    Baseline.objects.filter(pk=world["baseline"].pk).update(is_active=False)
    assert predecessor_slip_days([pred.pk]) == {}
    assert _create(world).status_code == 201


def test_slip_is_the_figure_the_task_already_shows(world: dict[str, Any]) -> None:
    r = _client(world["both"]).get(
        "/api/v1/tasks/", {"project": str(world["a"].pk), "page_size": 50}
    )
    rows = r.json()["results"] if isinstance(r.json(), dict) else r.json()
    row = next(t for t in rows if t["id"] == str(world["pred"].pk))
    slip = predecessor_slip_days([world["pred"].pk])[world["pred"].pk]
    assert row["baseline_finish_variance_days"] == slip == 5


# --- disclosure ------------------------------------------------------------------------


def test_the_refusal_names_no_task_project_or_date(world: dict[str, Any]) -> None:
    """The proposer schedules B and can only read the program, never project A."""
    outsider = _user("downstream")
    ProgramMembership.objects.create(program=world["program"], user=outsider, role=Role.MEMBER)
    ProjectMembership.objects.create(project=world["b"], user=outsider, role=Role.SCHEDULER)
    r = _create(world, outsider)
    assert r.status_code == 422, r.data
    assert set(r.json()) == {"code", "detail", "threshold_days"}
    body = json.dumps(r.json())
    for secret in ("Secret predecessor", "Upstream-A", "2030", str(world["pred"].pk), "5 "):
        assert secret not in body
    # Same body for a caller who can open the predecessor: no difference to read.
    assert _create(world).json() == r.json()


def test_a_caller_without_access_gets_403_whether_or_not_it_slips(world: dict[str, Any]) -> None:
    stranger = _user("stranger")
    ProjectMembership.objects.create(project=world["b"], user=stranger, role=Role.SCHEDULER)
    slipping = _create(world, stranger)
    _slip(world, 0)
    on_plan = _create(world, stranger)
    assert slipping.status_code == on_plan.status_code == 403
    assert slipping.json() == on_plan.json()


# --- the overview signal ---------------------------------------------------------------


def _summary(world: dict[str, Any]) -> Any:
    r = _client(world["both"]).get(f"/api/v1/programs/{world['program'].pk}/rollup/")
    assert r.status_code == 200, r.data
    return r.json()["summary"]


@pytest.mark.parametrize(
    ("policy", "days", "expected"),
    [("warn", 3, 1), ("warn", 2, 0), ("block", 3, 1), ("none", 9, None)],
)
def test_overview_counts_slipping_links_unless_opted_out(
    world: dict[str, Any], policy: str, days: int, expected: int | None
) -> None:
    Dependency.objects.create(predecessor=world["pred"], successor=world["succ"])
    _policy(world, policy)
    _slip(world, days)
    summary = _summary(world)
    assert summary["cross_project_link_count"] == 1
    assert summary["slipping_cross_project_link_count"] == expected


def test_overview_leaves_out_pending_links_and_projects_the_caller_is_not_on(
    world: dict[str, Any],
) -> None:
    edge = _pending(world)
    assert _summary(world)["slipping_cross_project_link_count"] == 0
    Dependency.objects.filter(pk=edge.pk).update(pending_acceptance=False)
    assert _summary(world)["slipping_cross_project_link_count"] == 1
    ProjectMembership.objects.filter(project=world["a"]).delete()
    assert _summary(world)["slipping_cross_project_link_count"] == 0


def test_overview_cost_does_not_grow_with_links(
    world: dict[str, Any], django_assert_max_num_queries: Any
) -> None:
    from trueppm_api.apps.projects.cross_project_slip import slipping_link_count

    for i in range(6):
        t = Task.objects.create(
            project=world["a"], name=f"p{i}", duration=1, early_finish=PLANNED + timedelta(days=9)
        )
        BaselineTask.objects.create(
            baseline=world["baseline"], task_id=t.pk, task_name="", finish=PLANNED, duration=1
        )
        Dependency.objects.create(predecessor=t, successor=world["succ"])
    world["program"].refresh_from_db()
    with django_assert_max_num_queries(6):
        assert slipping_link_count(world["program"], [world["a"].pk, world["b"].pk]) == 6


def test_overview_cost_does_not_grow_with_predecessor_projects(
    world: dict[str, Any], django_assert_max_num_queries: Any
) -> None:
    """The phase readings are one read for every predecessor project, not one each."""
    from trueppm_api.apps.projects.cross_project_slip import slipping_link_count

    ids = [world["a"].pk, world["b"].pk]
    for i in range(5):
        project = Project.objects.create(
            name=f"Up{i}",
            start_date=START,
            calendar=world["a"].calendar,
            program=world["program"],
        )
        ids.append(project.pk)
        baseline = Baseline.objects.create(
            project=project, name="Plan", is_active=True, has_cpm_dates=True
        )
        late = Task.objects.create(
            project=project, name="late", duration=1, early_finish=PLANNED + timedelta(days=9)
        )
        BaselineTask.objects.create(
            baseline=baseline, task_id=late.pk, task_name="", finish=PLANNED, duration=1
        )
        Dependency.objects.create(predecessor=late, successor=world["succ"])
    world["program"].refresh_from_db()
    with django_assert_max_num_queries(6):
        assert slipping_link_count(world["program"], ids) == 5


# --- no other door ---------------------------------------------------------------------

#: Every module that builds a ``projects.Dependency`` row without ``DependencySerializer``.
#: Each links tasks of one project, or of a program it has just created (whose policy is the
#: default ``warn``), or never saves the row. A new entry must call
#: ``refuse_slipping_predecessor`` or belong to one of those three. A restore from the trash
#: (``models.revive_dependency_tombstones``) builds no row, so it is not listed: it brings an
#: existing link back, which the policy allows.
_DIRECT_WRITERS = {
    "msproject/importer.py",  # one project
    "projects/project_templates.py",  # one new project
    "projects/seed/importer.py",  # a program this import creates
    "projects/management/commands/seed_capacity.py",  # a program this command creates
    "projects/unscheduled.py",  # unsaved dry-run rows
}


def test_no_unlisted_module_builds_dependency_rows() -> None:
    import trueppm_api

    apps = Path(trueppm_api.__file__).parent / "apps"
    found = set()
    for path in apps.rglob("*.py"):
        if "migrations" in path.parts:
            continue
        tree = ast.parse(path.read_text())
        names = {
            alias.asname or alias.name
            for node in ast.walk(tree)
            if isinstance(node, ast.ImportFrom)
            and (node.module or "").endswith("models")
            and not (node.module or "").startswith("trueppm_scheduler")
            for alias in node.names
            if alias.name == "Dependency"
        }
        if any(
            isinstance(node, ast.Call)
            and (
                (isinstance(node.func, ast.Name) and node.func.id in names)
                or (
                    isinstance(node.func, ast.Attribute)
                    and node.func.attr in {"create", "get_or_create", "update_or_create"}
                    and any(isinstance(n, ast.Name) and n.id in names for n in ast.walk(node.func))
                )
            )
            for node in ast.walk(tree)
        ):
            found.add(str(path.relative_to(apps)))
    assert found == _DIRECT_WRITERS


def test_unknown_task_has_no_slip(db: object) -> None:
    assert predecessor_slip_days([uuid.uuid4()]) == {}
    assert predecessor_slip_days([]) == {}
