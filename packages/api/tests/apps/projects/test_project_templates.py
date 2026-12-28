"""Project templates — publish, apply, undo (ADR-0789, #2729).

The assertions that matter most are the ones about what a template *refuses* to
carry, and about undo not eating typed work:

* ``test_extract_strips_moment_and_person`` — every field in that list is a live
  defect if carried, not a tidiness preference;
* ``test_undo_keeps_rows_a_person_has_touched`` — an undo that discards typed work
  to reverse a machine's write is unrecoverable, and the whole point of recording
  ``created_task_ids`` is that undo can be exact instead of a heuristic;
* ``test_apply_is_idempotent_under_redelivery`` — the claim is what stops a broker
  redelivery from seeding the same skeleton twice.
"""

from __future__ import annotations

from datetime import date
from typing import Any
from unittest.mock import patch

import pytest
from django.contrib.auth import get_user_model
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProgramMembership, ProjectMembership, Role
from trueppm_api.apps.access.permissions import role_can_undo_batch_operation
from trueppm_api.apps.projects.models import (
    Calendar,
    Dependency,
    Program,
    Project,
    ProjectTemplate,
    Task,
    TemplateApplication,
    TemplateApplicationStatus,
    TemplateSource,
)
from trueppm_api.apps.projects.project_templates import (
    STRUCTURE_VERSION,
    TemplateStructureError,
    extract_structure,
    materialize_structure,
    validate_structure,
)
from trueppm_api.apps.projects.template_services import undo_template_application
from trueppm_api.apps.workspace.models import (
    AuditEvent,
    MemberStatus,
    Workspace,
    WorkspaceMembership,
    WorkspaceRole,
)

from ...test_openapi_response_conformance import (
    assert_declared_properties_match_body,
    assert_response_matches_schema,
    load_committed_schema,
)

User = get_user_model()

#: Templated OpenAPI path — the key `docs/api/openapi.json` is indexed by.
TEMPLATE_UNDO_PATH = "/api/v1/template-applications/{id}/undo/"


# ---------------------------------------------------------------------------
# Fixtures
# ---------------------------------------------------------------------------


@pytest.fixture
def calendar(db: object) -> Calendar:
    return Calendar.objects.create(name="Std")


@pytest.fixture
def owner(db: object) -> Any:
    return User.objects.create_user(username="pm", password="pw")


@pytest.fixture
def source_project(calendar: Calendar) -> Project:
    return Project.objects.create(name="Source", start_date=date(2026, 4, 1), calendar=calendar)


@pytest.fixture
def target_project(calendar: Calendar) -> Project:
    return Project.objects.create(name="Target", start_date=date(2026, 9, 1), calendar=calendar)


@pytest.fixture
def admin_client(owner: Any, source_project: Project, target_project: Project) -> APIClient:
    for project in (source_project, target_project):
        ProjectMembership.objects.create(project=project, user=owner, role=Role.ADMIN)
    client = APIClient()
    client.force_authenticate(user=owner)
    return client


def _shape(project: Project) -> list[Task]:
    """A two-phase skeleton with one dependency — enough shape to be worth templating."""
    a = Task.objects.create(project=project, name="Design", duration=5, wbs_path="1")
    b = Task.objects.create(project=project, name="Build", duration=10, wbs_path="2")
    Dependency.objects.create(predecessor=a, successor=b, dep_type="FS", lag=2)
    return [a, b]


# ---------------------------------------------------------------------------
# Extract — what a template carries, and what it must refuse to carry
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_extract_carries_shape(source_project: Project) -> None:
    _shape(source_project)
    structure = extract_structure(source_project)

    assert structure["version"] == STRUCTURE_VERSION
    assert [t["name"] for t in structure["tasks"]] == ["Design", "Build"]
    assert [t["duration"] for t in structure["tasks"]] == [5, 10]
    assert len(structure["dependencies"]) == 1
    assert structure["dependencies"][0]["lag"] == 2
    assert "dependencies" in structure["carries"]
    assert "durations" in structure["carries"]


@pytest.mark.django_db
def test_extract_strips_moment_and_person(source_project: Project, owner: Any) -> None:
    """Owners, dates and progress must never reach a template (ADR-0789 §1).

    Each of these is a live defect if carried, not noise: a user id from the
    publisher's workspace is unresolvable (or worse, resolvable to the wrong
    person) in the adopter's, and a template applied in November must not schedule
    to the publisher's March.
    """
    task = Task.objects.create(
        project=source_project,
        name="Design",
        duration=5,
        assignee=owner,
        planned_start=date(2026, 4, 1),
        actual_start=date(2026, 4, 2),
        percent_complete=40.0,
    )
    assert task.assignee_id is not None  # the source really does carry a person

    node = extract_structure(source_project)["tasks"][0]

    for stripped in (
        "assignee",
        "planned_start",
        "actual_start",
        "actual_finish",
        "early_start",
        "early_finish",
        "baseline_start",
        "baseline_finish",
        "percent_complete",
        "status",
    ):
        assert stripped not in node, f"{stripped} must never reach a template"


@pytest.mark.django_db
def test_extract_drops_edges_that_leave_the_project(
    source_project: Project, target_project: Project
) -> None:
    """A cross-project edge has no meaning in a template — the other project is not coming."""
    inside = Task.objects.create(project=source_project, name="Inside", duration=1)
    outside = Task.objects.create(project=target_project, name="Outside", duration=1)
    Dependency.objects.create(predecessor=inside, successor=outside, dep_type="FS")

    structure = extract_structure(source_project)
    assert structure["dependencies"] == []


# ---------------------------------------------------------------------------
# Validate — the apply-time gate on a JSONB column
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_validate_refuses_an_unknown_structure_version() -> None:
    with pytest.raises(TemplateStructureError, match="Unsupported structure version"):
        validate_structure({"version": 999, "tasks": []})


@pytest.mark.django_db
def test_validate_refuses_a_dangling_dependency() -> None:
    """A dangling edge would apply 'successfully' while silently dropping structure."""
    with pytest.raises(TemplateStructureError, match="not in this template"):
        validate_structure(
            {
                "version": STRUCTURE_VERSION,
                "tasks": [{"ref": "a", "name": "A"}],
                "dependencies": [{"predecessor": "a", "successor": "ghost"}],
            }
        )


def _one_task(**fields: Any) -> dict:
    return {
        "version": STRUCTURE_VERSION,
        "tasks": [{"ref": "a", "name": "A", **fields}],
    }


@pytest.mark.parametrize(
    "fields",
    [
        {"delivery_mode": "bogus"},
        {"governance_class": "bogus"},
        {"type": "bogus"},
        # Milestone signals disagree, in both directions.
        {"delivery_mode": "milestone", "is_milestone": False},
        {"delivery_mode": "milestone"},
        {"is_milestone": True, "delivery_mode": "waterfall", "duration": 0},
        {"is_milestone": True},
        # A milestone with an estimate.
        {"is_milestone": True, "delivery_mode": "milestone", "duration": 5},
        # Durations the column or the engine could not hold.
        {"duration": -1},
        {"duration": "5"},
        {"duration": 2.5},
        {"duration": True},
        {"duration": 10**9},
        {"is_milestone": "yes", "delivery_mode": "milestone"},
    ],
)
def test_validate_refuses_a_malformed_task_node(fields: dict) -> None:
    """The writer assigns these raw and bulk_create skips full_clean (#3315)."""
    with pytest.raises(TemplateStructureError):
        validate_structure(_one_task(**fields))


@pytest.mark.parametrize(
    "fields",
    [
        {},
        {"delivery_mode": "scrum", "governance_class": "gated", "type": "epic", "duration": 3},
        {"is_milestone": True, "delivery_mode": "milestone", "duration": 0},
        {"is_milestone": True, "delivery_mode": "milestone"},
        # Zero-duration work is legitimate: an unscheduled idea or a rolled-up phase.
        {"duration": 0},
        {"duration": None, "delivery_mode": None, "is_milestone": None},
    ],
)
def test_validate_accepts_well_formed_task_nodes(fields: dict) -> None:
    validate_structure(_one_task(**fields))


@pytest.mark.parametrize(
    "fields",
    [
        {"is_milestone": True, "delivery_mode": "waterfall"},
        {"is_milestone": True, "delivery_mode": "milestone", "duration": 5},
        {"delivery_mode": "bogus"},
    ],
)
def test_task_node_refusal_names_the_task_not_just_its_ref(fields: dict) -> None:
    """Publish surfaces this from a legacy row, where the ref is an opaque UUID."""
    doc = {
        "version": STRUCTURE_VERSION,
        "tasks": [
            {"ref": "7d1c-uuid", "name": "Go live", "wbs_path": "1.2", **fields},
        ],
    }
    with pytest.raises(TemplateStructureError) as exc:
        validate_structure(doc)
    assert "'Go live'" in str(exc.value)
    assert "WBS '1.2'" in str(exc.value)
    assert "7d1c-uuid" in str(exc.value)


def test_task_node_refusal_label_is_bounded_and_escaped() -> None:
    doc = {
        "version": STRUCTURE_VERSION,
        "tasks": [
            {
                "ref": "r",
                "name": "N" * 5000,
                "wbs_path": "1\n2",
                "delivery_mode": "bogus",
            }
        ],
    }
    with pytest.raises(TemplateStructureError) as exc:
        validate_structure(doc)
    message = str(exc.value)
    assert "\n" not in message
    assert len(message) < 300
    assert "\u2026" in message


@pytest.mark.django_db
def test_malformed_structure_is_refused_before_any_row_is_written(
    target_project: Project, owner: Any
) -> None:
    """A bad node late in the document must not leave earlier rows behind."""
    template = ProjectTemplate.objects.create(
        name="Corrupt",
        owner=owner,
        structure={
            "version": STRUCTURE_VERSION,
            "tasks": [
                {"ref": "a", "name": "A", "wbs_path": "1"},
                {"ref": "b", "name": "B", "wbs_path": "2", "delivery_mode": "bogus"},
            ],
        },
    )
    before = Task.objects.filter(project=target_project).count()
    with pytest.raises(TemplateStructureError, match="unrecognized delivery_mode"):
        materialize_structure(template, target_project)
    assert Task.objects.filter(project=target_project).count() == before


def _nested_structure(dep_type: str = "FS", predecessor: str = "p", successor: str = "c") -> dict:
    return {
        "version": STRUCTURE_VERSION,
        "tasks": [
            {"ref": "p", "name": "Phase", "wbs_path": "1"},
            {"ref": "c", "name": "Child", "wbs_path": "1.1"},
        ],
        "dependencies": [
            {"predecessor": predecessor, "successor": successor, "dep_type": dep_type}
        ],
    }


@pytest.mark.django_db
@pytest.mark.parametrize("pred,succ", [("p", "c"), ("c", "p")])
def test_validate_refuses_a_summary_linked_to_its_own_subtask(pred: str, succ: str) -> None:
    """#4856: bulk-created, such a link would be copied into every adopter."""
    with pytest.raises(TemplateStructureError, match="cannot be scheduled"):
        validate_structure(_nested_structure(predecessor=pred, successor=succ))


@pytest.mark.django_db
def test_validate_refuses_a_cyclic_template() -> None:
    structure = {
        "version": STRUCTURE_VERSION,
        "tasks": [
            {"ref": "a", "name": "A", "wbs_path": "1"},
            {"ref": "b", "name": "B", "wbs_path": "2"},
        ],
        "dependencies": [
            {"predecessor": "a", "successor": "b"},
            {"predecessor": "b", "successor": "a"},
        ],
    }
    with pytest.raises(TemplateStructureError, match="cannot be scheduled"):
        validate_structure(structure)


@pytest.mark.django_db
def test_validate_leaves_a_summary_start_link_to_the_materialize_skip() -> None:
    """SS out of a summary is skipped with a warning at apply, not a refusal."""
    validate_structure(_nested_structure(dep_type="SS"))


# ---------------------------------------------------------------------------
# Materialize — shape lands, moment does not
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_materialize_writes_shape_without_dates(
    source_project: Project, target_project: Project, owner: Any
) -> None:
    _shape(source_project)
    template = ProjectTemplate.objects.create(
        name="Skeleton", structure=extract_structure(source_project), owner=owner
    )

    result = materialize_structure(template, target_project)

    assert len(result.task_ids) == 2
    assert result.milestones_created == 0
    assert result.dependencies_created == 1
    rows = Task.objects.filter(project=target_project).order_by("wbs_path")
    assert [r.name for r in rows] == ["Design", "Build"]
    assert [r.duration for r in rows] == [5, 10]
    # The adopter's schedule comes from their calendar via the CPM pass the caller
    # enqueues — never from the publisher's dates.
    assert all(r.planned_start is None for r in rows)
    assert all(r.assignee_id is None for r in rows)
    # The edge is relabelled onto the new rows, not left pointing at the source.
    edge = Dependency.objects.get(predecessor__project=target_project)
    assert edge.lag == 2
    assert edge.predecessor.name == "Design"
    assert edge.successor.name == "Build"


@pytest.mark.django_db
def test_materialized_rows_are_visible_to_the_sync_delta(
    source_project: Project, target_project: Project, owner: Any
) -> None:
    """bulk_create bypasses save(), so sync_seq must be stamped explicitly.

    A row left at ``sync_seq = 0`` sits below every checkpoint and is invisible to
    every offline client forever — and it fails completely silently, which is why
    it earns a test of its own.
    """
    _shape(source_project)
    template = ProjectTemplate.objects.create(
        name="Skeleton", structure=extract_structure(source_project), owner=owner
    )
    materialize_structure(template, target_project)

    for row in Task.objects.filter(project=target_project):
        assert row.sync_seq > 0
        assert row.server_version == 1


# ---------------------------------------------------------------------------
# Endpoints
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_publish_then_apply_returns_202_and_an_application(
    admin_client: APIClient, source_project: Project, target_project: Project
) -> None:
    _shape(source_project)

    resp = admin_client.post(
        "/api/v1/project-templates/publish/",
        {"project": str(source_project.pk), "name": "Delivery skeleton"},
        format="json",
    )
    assert resp.status_code == 201, resp.data
    assert resp.data["task_count"] == 2
    template_id = resp.data["id"]

    resp = admin_client.post(
        f"/api/v1/project-templates/{template_id}/apply/",
        {"project": str(target_project.pk)},
        format="json",
    )
    # 202 with the application id, never a Celery task id: dispatch is best-effort
    # behind an outbox, so there may be no task id yet — or ever, for the delivery
    # the drain re-dispatches.
    assert resp.status_code == 202, resp.data
    assert resp.data["queued"] is True
    assert TemplateApplication.objects.filter(pk=resp.data["application"]).exists()


@pytest.mark.django_db
@pytest.mark.parametrize("url", ["publish/", "publish-preview/"])
def test_publish_refuses_a_summary_linked_to_its_own_subtask(
    admin_client: APIClient, source_project: Project, url: str
) -> None:
    """#4856: the link would be copied into every adopter, so it stops at publish."""
    from trueppm_api.apps.projects.models import Dependency

    phase = Task.objects.create(project=source_project, name="Phase", duration=0, wbs_path="1")
    child = Task.objects.create(project=source_project, name="Child", duration=3, wbs_path="1.1")
    Dependency.objects.create(predecessor=phase, successor=child, dep_type="FS")
    before = ProjectTemplate.objects.count()

    if url == "publish/":
        resp = admin_client.post(
            "/api/v1/project-templates/publish/",
            {"project": str(source_project.pk), "name": "Bad"},
            format="json",
        )
    else:
        resp = admin_client.get(
            "/api/v1/project-templates/publish-preview/", {"project": str(source_project.pk)}
        )

    assert resp.status_code == 400, resp.data
    assert "cannot be scheduled" in str(resp.data["project"])
    assert ProjectTemplate.objects.count() == before


@pytest.mark.django_db
@pytest.mark.parametrize(
    "field", ["project", "name", "description"], ids=["project", "name", "description"]
)
def test_publish_refuses_a_non_string_field_with_a_400_not_a_500(
    admin_client: APIClient, source_project: Project, field: str
) -> None:
    """Type confusion on publish's raw body reads must fail closed (#2785).

    `publish` reads `project`, `name`, and `description` straight off `request.data`
    with no serializer, so a JSON list reached `.strip()` (AttributeError), slicing
    into the model field, or `UUIDField.to_python` — which raises Django's
    ValidationError, not the ValueError/TypeError the `Project.objects.get` guard
    catches, and not something DRF converts. All three were 500s.
    """
    body: dict[str, Any] = {"project": str(source_project.pk), "name": "Delivery skeleton"}
    body[field] = [None, None]

    resp = admin_client.post("/api/v1/project-templates/publish/", body, format="json")

    assert resp.status_code == 400, resp.data
    # Scoped to what *this request* would have written, not to an empty table:
    # #2909 seeds bundled starters, so a bare `.exists()` here stopped meaning
    # "the refusal wrote nothing" and started meaning "the table is empty".
    assert not ProjectTemplate.objects.filter(source_project=source_project).exists()


@pytest.mark.django_db
def test_publish_with_a_malformed_project_uuid_is_a_field_keyed_400(
    admin_client: APIClient, source_project: Project
) -> None:
    """A non-UUID ``project`` string answers like an unknown project (#5093).

    ``UUIDField.to_python`` raises Django's ValidationError, which DRF does not
    convert: it reached the wire as a bare ``["Invalid input."]`` array, a shape the
    declared 400 does not admit.
    """
    body = {"project": "not-a-uuid", "name": "Delivery skeleton"}

    resp = admin_client.post("/api/v1/project-templates/publish/", body, format="json")

    assert resp.status_code == 400, resp.data
    assert isinstance(resp.data, dict)
    assert set(resp.data) == {"project"}
    assert not ProjectTemplate.objects.filter(source_project=source_project).exists()


@pytest.mark.django_db
def test_apply_is_admin_only(
    calendar: Calendar, source_project: Project, target_project: Project
) -> None:
    """ADR-0773's matrix already decided this: applying a template is Admin+."""
    _shape(source_project)
    template = ProjectTemplate.objects.create(
        name="Skeleton", structure=extract_structure(source_project)
    )
    member = User.objects.create_user(username="member", password="pw")
    ProjectMembership.objects.create(project=target_project, user=member, role=Role.MEMBER)
    client = APIClient()
    client.force_authenticate(user=member)

    resp = client.post(
        f"/api/v1/project-templates/{template.pk}/apply/",
        {"project": str(target_project.pk)},
        format="json",
    )
    assert resp.status_code == 403
    assert TemplateApplication.objects.count() == 0


@pytest.mark.django_db
def test_gallery_does_not_expose_the_structure_document(
    admin_client: APIClient, source_project: Project
) -> None:
    """A gallery reader is a wider audience than the source project's members."""
    _shape(source_project)
    ProjectTemplate.objects.create(name="Skeleton", structure=extract_structure(source_project))

    resp = admin_client.get("/api/v1/project-templates/")
    assert resp.status_code == 200
    row = resp.data["results"][0]
    assert "structure" not in row
    assert row["task_count"] == 2


@pytest.mark.django_db
def test_gallery_exposes_methodology_without_the_structure_document(
    admin_client: APIClient, source_project: Project
) -> None:
    """ADR-0791: the Start sheet derives its methodology line from this field.

    The gallery must carry the enum value the source project had at publish
    time — not the whole ``structure`` document ``carries`` already refuses to
    expose, and not the *current* value on the (possibly since-edited) source
    project.
    """
    source_project.methodology = "WATERFALL"
    source_project.save(update_fields=["methodology"])
    _shape(source_project)
    ProjectTemplate.objects.create(name="Skeleton", structure=extract_structure(source_project))

    resp = admin_client.get("/api/v1/project-templates/")
    assert resp.status_code == 200
    row = resp.data["results"][0]
    assert row["methodology"] == "WATERFALL"
    assert "structure" not in row

    # The source project changing later must not retroactively change what an
    # already-published template reports — the structure was frozen at publish.
    source_project.methodology = "AGILE"
    source_project.save(update_fields=["methodology"])
    resp = admin_client.get("/api/v1/project-templates/")
    assert resp.data["results"][0]["methodology"] == "WATERFALL"


@pytest.mark.django_db
def test_gallery_methodology_falls_back_to_hybrid_for_a_structure_missing_the_key(
    admin_client: APIClient, source_project: Project
) -> None:
    """A structure written before ADR-0791 (or edited outside ``publish``) has no
    ``methodology`` key — the gallery must degrade to the same lossless default
    ``methodology.DEFAULT_METHODOLOGY`` uses everywhere else, not error.
    """
    _shape(source_project)
    structure = extract_structure(source_project)
    del structure["methodology"]
    ProjectTemplate.objects.create(name="Skeleton", structure=structure)

    resp = admin_client.get("/api/v1/project-templates/")
    assert resp.status_code == 200
    assert resp.data["results"][0]["methodology"] == "HYBRID"


@pytest.mark.django_db
def test_personal_provenance_reads_yours_only_to_its_owner(
    admin_client: APIClient, owner: Any, source_project: Project, calendar: Calendar
) -> None:
    """The chip is stored, except *Yours*, which is genuinely relative to the reader."""
    _shape(source_project)
    ProjectTemplate.objects.create(
        name="Mine",
        structure=extract_structure(source_project),
        source_kind=TemplateSource.PERSONAL,
        owner=owner,
    )

    resp = admin_client.get("/api/v1/project-templates/")
    assert resp.data["results"][0]["provenance"] == "Yours"

    other = User.objects.create_user(username="other", password="pw")
    other_client = APIClient()
    other_client.force_authenticate(user=other)
    resp = other_client.get("/api/v1/project-templates/")
    assert resp.data["results"][0]["provenance"] != "Yours"


# ---------------------------------------------------------------------------
# Undo — exact, and never at the cost of typed work
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_undo_removes_exactly_what_the_application_wrote(
    source_project: Project, target_project: Project
) -> None:
    _shape(source_project)
    template = ProjectTemplate.objects.create(
        name="Skeleton", structure=extract_structure(source_project)
    )
    # A row that predates the application must survive the undo.
    pre_existing = Task.objects.create(project=target_project, name="Ours", duration=3)

    created = materialize_structure(template, target_project).task_ids
    application = TemplateApplication.objects.create(
        template=template,
        project=target_project,
        status=TemplateApplicationStatus.SUCCESS,
        created_task_ids=created,
    )

    summary = undo_template_application(application)

    assert summary["deleted"] == 2
    pre_existing.refresh_from_db()
    assert pre_existing.is_deleted is False
    assert Task.objects.filter(project=target_project, is_deleted=False).count() == 1


@pytest.mark.django_db
def test_undo_keeps_rows_a_person_has_touched(
    source_project: Project, target_project: Project
) -> None:
    """Undo must not discard typed work to reverse a machine's write.

    The asymmetry is the same one ADR-0786 §4 is organized around: leaving a row
    behind is disappointing, deleting a sentence somebody wrote is not recoverable.
    Whoever undoes a template five minutes after a teammate started filling it in
    must not take the teammate's work with them.
    """
    _shape(source_project)
    template = ProjectTemplate.objects.create(
        name="Skeleton", structure=extract_structure(source_project)
    )
    created = materialize_structure(template, target_project).task_ids
    application = TemplateApplication.objects.create(
        template=template,
        project=target_project,
        status=TemplateApplicationStatus.SUCCESS,
        created_task_ids=created,
    )

    touched = Task.objects.get(pk=created[0])
    touched.name = "Design — our actual scope"
    touched.save()

    summary = undo_template_application(application)

    assert summary["deleted"] == 1
    assert summary["kept"] == 1
    touched.refresh_from_db()
    assert touched.is_deleted is False
    assert touched.name == "Design — our actual scope"


@pytest.mark.django_db
def test_undo_endpoint_refuses_an_application_that_never_succeeded(
    admin_client: APIClient, target_project: Project
) -> None:
    """A caller asked to reverse something; a silent no-op would not tell them it didn't happen."""
    application = TemplateApplication.objects.create(
        project=target_project, status=TemplateApplicationStatus.PENDING
    )
    resp = admin_client.post(
        f"/api/v1/template-applications/{application.pk}/undo/", {}, format="json"
    )
    assert resp.status_code == 400


# ---------------------------------------------------------------------------
# The Celery task — the claim is what makes redelivery safe
# ---------------------------------------------------------------------------


@pytest.mark.django_db(transaction=True)
def test_apply_is_idempotent_under_redelivery(
    source_project: Project, target_project: Project
) -> None:
    """A second delivery must find nothing to claim and seed nothing.

    Without the claim, a drain re-dispatch after a worker-death window (or an
    ``acks_late`` replay of an already-completed message) would write the whole
    skeleton a second time into a project that already has it.
    """
    from trueppm_api.apps.projects.template_tasks import apply_template

    _shape(source_project)
    template = ProjectTemplate.objects.create(
        name="Skeleton", structure=extract_structure(source_project)
    )
    application = TemplateApplication.objects.create(template=template, project=target_project)

    first = apply_template.apply(args=[str(application.pk)]).get()
    second = apply_template.apply(args=[str(application.pk)]).get()

    assert first["tasks_created"] == 2
    assert second.get("skipped") is True
    assert Task.objects.filter(project=target_project, is_deleted=False).count() == 2


@pytest.mark.django_db(transaction=True)
def test_apply_records_milestone_and_dependency_counts_for_the_seed_banner(
    source_project: Project, target_project: Project
) -> None:
    """result_summary carries the breakdown the seed banner reads (#2731, ADR-0799 §2).

    Read straight off what materialize_structure already built, never re-derived by a
    second query — a milestone task plus the one FS edge from ``_shape`` gives an
    unambiguous, non-zero expectation for both new keys.
    """
    from trueppm_api.apps.projects.template_tasks import apply_template

    _shape(source_project)
    milestone = Task.objects.create(
        project=source_project,
        name="Ship",
        is_milestone=True,
        duration=0,
        delivery_mode="milestone",
    )
    Dependency.objects.create(
        predecessor=Task.objects.get(project=source_project, name="Build"),
        successor=milestone,
        dep_type="FS",
    )
    template = ProjectTemplate.objects.create(
        name="Skeleton", structure=extract_structure(source_project)
    )
    application = TemplateApplication.objects.create(template=template, project=target_project)

    apply_template.apply(args=[str(application.pk)]).get()

    application.refresh_from_db()
    assert application.result_summary == {
        "tasks_created": 3,
        "milestones_created": 1,
        "dependencies_created": 2,
    }


@pytest.mark.django_db(transaction=True)
def test_apply_records_a_failure_rather_than_hanging_at_running(
    target_project: Project,
) -> None:
    """A structure we cannot read is terminal, not retryable — the user needs the message now."""
    from trueppm_api.apps.projects.template_tasks import apply_template

    template = ProjectTemplate.objects.create(
        name="Broken", structure={"version": 999, "tasks": []}
    )
    application = TemplateApplication.objects.create(template=template, project=target_project)

    result = apply_template.apply(args=[str(application.pk)]).get()

    assert result["failed"] is True
    application.refresh_from_db()
    assert application.status == TemplateApplicationStatus.FAILED
    assert "Unsupported structure version" in application.error_detail


@pytest.mark.django_db(transaction=True)
def test_a_failure_after_rows_are_written_keeps_no_partial_rows(
    source_project: Project, target_project: Project
) -> None:
    """A mid-apply failure rolls the whole seed back; nothing is kept (ADR-0789 §7, §8).

    The two sibling failure tests raise before ``materialize_structure`` writes
    anything, so neither can tell "rolled back" from "never written". This one
    fails *after* ``bulk_create_tasks`` has inserted the skeleton, at the dependency
    insert, and asserts the rows are gone: claim and seed share one
    ``transaction.atomic()``, so the exception discards both. ``created_task_ids`` is
    only assigned on success, so it stays empty — there is nothing to undo.
    """
    from trueppm_api.apps.projects import models as project_models
    from trueppm_api.apps.projects.template_tasks import apply_template

    _shape(source_project)
    template = ProjectTemplate.objects.create(
        name="Skeleton", structure=extract_structure(source_project)
    )
    application = TemplateApplication.objects.create(template=template, project=target_project)
    before = Task.objects.filter(project=target_project).count()
    real_bulk_create_tasks = project_models.bulk_create_tasks

    with (
        patch.object(
            project_models, "bulk_create_tasks", side_effect=real_bulk_create_tasks
        ) as spy_tasks,
        patch.object(
            Dependency.objects, "bulk_create", side_effect=RuntimeError("edge insert failed")
        ),
    ):
        # retries=3 puts the task on its final attempt so the terminal branch runs
        # instead of scheduling another retry.
        result = apply_template.apply(args=[str(application.pk)], retries=3).get()

    assert spy_tasks.called, "the failure must land after rows were written"
    assert result == {"failed": True, "tasks_created": 0}
    assert Task.objects.filter(project=target_project).count() == before
    assert not Dependency.objects.filter(successor__project=target_project).exists()
    application.refresh_from_db()
    assert application.status == TemplateApplicationStatus.FAILED
    assert "edge insert failed" in application.error_detail
    assert application.created_task_ids == []


@pytest.mark.django_db
def test_templates_cannot_be_minted_or_renamed_outside_publish(
    admin_client: APIClient, source_project: Project
) -> None:
    """Publish is the only door — and it is the door that runs the extraction.

    A ``ModelViewSet`` here would inherit create/update/destroy under the class's
    ``IsAuthenticated``, which is the wrong gate for all three: any authenticated
    user could mint an empty template, or rename and delete somebody else's. This
    test is the tripwire for that regression, because the hole is invisible in a
    diff — it comes from the base class, not from a line anyone wrote.
    """
    _shape(source_project)
    template = ProjectTemplate.objects.create(
        name="Skeleton", structure=extract_structure(source_project)
    )

    assert admin_client.post(
        "/api/v1/project-templates/", {"name": "Minted"}, format="json"
    ).status_code in (403, 405)
    assert admin_client.patch(
        f"/api/v1/project-templates/{template.pk}/", {"name": "Renamed"}, format="json"
    ).status_code in (403, 405)
    assert admin_client.delete(f"/api/v1/project-templates/{template.pk}/").status_code in (
        403,
        405,
    )

    template.refresh_from_db()
    assert template.name == "Skeleton"


# ---------------------------------------------------------------------------
# #2909 — the way in was empty, and the screen its empty state named did not exist
# ---------------------------------------------------------------------------


@pytest.mark.django_db
class TestBundledStarters:
    """Every fresh install now has something in the Template way-in.

    Before this, the only row-creation site was the publish action and no publish
    UI existed, so the gallery was empty on every install and its empty state
    pointed at a screen nobody had built.
    """

    def test_one_starter_ships_per_methodology(self) -> None:
        # Whichever way in a new team picks, the gallery has something for it.
        bundled = ProjectTemplate.objects.filter(source_kind=TemplateSource.COMMUNITY)
        assert bundled.count() == 3
        assert {t.structure["methodology"] for t in bundled} == {"AGILE", "WATERFALL", "HYBRID"}

    def test_every_starter_is_a_document_apply_would_accept(self) -> None:
        """A starter that fails validation is worse than no starter: it is a
        way in that visibly exists and cannot be walked."""
        for template in ProjectTemplate.objects.filter(source_kind=TemplateSource.COMMUNITY):
            validate_structure(template.structure)

    def test_starters_claim_no_publisher(self) -> None:
        """Nobody in this workspace published them, and a name on the provenance
        line that means nothing to the reader is worse than no name."""
        for template in ProjectTemplate.objects.filter(source_kind=TemplateSource.COMMUNITY):
            assert template.owner_id is None
            assert template.published_by_id is None
            assert template.source_project_id is None

    def test_the_gallery_sorts_bundled_last(self, admin_client: APIClient) -> None:
        """On a workspace with its own published shapes, those are read first."""
        ProjectTemplate.objects.create(
            name="Aardvark local shape",
            source_kind=TemplateSource.WORKSPACE,
            structure={"version": STRUCTURE_VERSION, "tasks": [], "methodology": "AGILE"},
        )
        rows = admin_client.get("/api/v1/project-templates/").data["results"]
        kinds = [r["source_kind"] for r in rows]
        # Not merely "workspace is present" — every community row after every
        # non-community one, which alphabetical ordering alone would not give.
        assert kinds == sorted(kinds, key=lambda k: k == "community")
        assert kinds[0] == "workspace"


@pytest.mark.django_db
class TestPublishPreview:
    """The dry run behind the Settings page's six counts and the confirm step."""

    def test_counts_come_from_the_same_extraction_publish_runs(
        self, admin_client: APIClient, source_project: Project
    ) -> None:
        _shape(source_project)
        resp = admin_client.get(
            "/api/v1/project-templates/publish-preview/", {"project": str(source_project.pk)}
        )
        assert resp.status_code == 200
        assert resp.data["task_count"] == 2
        assert resp.data["dependency_count"] == 1
        assert "durations" in resp.data["carries"]

    def test_phases_and_gates_are_counted_off_the_document(
        self, admin_client: APIClient, source_project: Project
    ) -> None:
        """A phase is a node with structural descendants; a gate is a gated milestone."""
        Task.objects.create(project=source_project, name="Initiate", duration=5, wbs_path="1")
        Task.objects.create(project=source_project, name="Charter", duration=5, wbs_path="1.1")
        Task.objects.create(
            project=source_project,
            name="Gate 1",
            duration=0,
            wbs_path="1.2",
            is_milestone=True,
            delivery_mode="milestone",
            governance_class="gated",
        )
        resp = admin_client.get(
            "/api/v1/project-templates/publish-preview/", {"project": str(source_project.pk)}
        )
        assert resp.data["phase_count"] == 1
        assert resp.data["gate_count"] == 1
        assert resp.data["milestone_count"] == 1

    def test_it_reports_a_taken_name_before_the_form_is_filled_in(
        self, admin_client: APIClient, source_project: Project, owner: Any
    ) -> None:
        _shape(source_project)
        ProjectTemplate.objects.create(
            name="Delivery skeleton",
            # A next version is offered only to someone who may publish it (#5306).
            published_by=owner,
            version=2,
            structure={"version": STRUCTURE_VERSION, "tasks": []},
        )
        resp = admin_client.get(
            "/api/v1/project-templates/publish-preview/",
            {"project": str(source_project.pk), "name": "Delivery skeleton"},
        )
        assert resp.data["name_taken"] is True
        assert resp.data["next_version"] == 3

    def test_it_writes_nothing(self, admin_client: APIClient, source_project: Project) -> None:
        _shape(source_project)
        before = ProjectTemplate.objects.count()
        admin_client.get(
            "/api/v1/project-templates/publish-preview/", {"project": str(source_project.pk)}
        )
        assert ProjectTemplate.objects.count() == before

    def test_it_is_admin_only(self, source_project: Project, owner: Any) -> None:
        member = User.objects.create_user(username="member", password="pw")
        ProjectMembership.objects.create(project=source_project, user=member, role=Role.MEMBER)
        client = APIClient()
        client.force_authenticate(user=member)
        resp = client.get(
            "/api/v1/project-templates/publish-preview/", {"project": str(source_project.pk)}
        )
        assert resp.status_code == 403

    def test_a_junk_project_id_is_a_400_not_a_500(self, admin_client: APIClient) -> None:
        """`UUIDField.to_python` raises Django's ValidationError, which DRF does
        not convert — the #2785 class, on a new query parameter."""
        resp = admin_client.get(
            "/api/v1/project-templates/publish-preview/", {"project": "not-a-uuid"}
        )
        assert resp.status_code == 400


@pytest.mark.django_db
class TestRepublishVersioning:
    """Republishing writes a new version and leaves the old one readable by id.

    The projects already created from v1 are the only audit trail a PMO has for
    why they look the way they do; a version edited under them makes that a lie.
    """

    def _publish(self, client: APIClient, project: Project, **extra: Any) -> Any:
        return client.post(
            "/api/v1/project-templates/publish/",
            {"project": str(project.pk), "name": "Delivery skeleton", **extra},
            format="json",
        )

    def test_a_taken_name_is_a_409_offering_the_next_version(
        self, admin_client: APIClient, source_project: Project
    ) -> None:
        _shape(source_project)
        assert self._publish(admin_client, source_project).status_code == 201
        resp = self._publish(admin_client, source_project)
        assert resp.status_code == 409
        assert resp.data["code"] == "name_taken"
        # The form's recovery is "publish as v2 instead", so the number is in the body.
        assert resp.data["next_version"] == 2

    def test_republishing_writes_a_new_row_and_keeps_the_old_one(
        self, admin_client: APIClient, source_project: Project
    ) -> None:
        _shape(source_project)
        first = self._publish(admin_client, source_project).data
        second = self._publish(admin_client, source_project, new_version=True).data

        assert second["version"] == 2
        assert str(second["supersedes"]) == str(first["id"])
        assert second["id"] != first["id"]
        # v1 is still there and still readable: that is the point.
        assert ProjectTemplate.objects.filter(pk=first["id"], is_published=True).exists()

    def test_the_superseded_version_says_so(
        self, admin_client: APIClient, source_project: Project
    ) -> None:
        _shape(source_project)
        first = self._publish(admin_client, source_project).data
        self._publish(admin_client, source_project, new_version=True)

        rows = {
            str(r["id"]): r
            for r in admin_client.get("/api/v1/project-templates/?all_versions=true").data[
                "results"
            ]
        }
        assert rows[str(first["id"])]["is_superseded"] is True

    def test_publish_records_the_project_it_was_frozen_from(
        self, admin_client: APIClient, source_project: Project
    ) -> None:
        _shape(source_project)
        data = self._publish(admin_client, source_project).data
        assert str(data["source_project"]) == str(source_project.pk)
        assert data["source_project_name"] == "Source"

    def test_deleting_the_source_project_does_not_take_the_template(
        self, admin_client: APIClient, source_project: Project
    ) -> None:
        """SET_NULL, not CASCADE: the structure is frozen, so a lost source is a
        dropped provenance line and never a broken template."""
        _shape(source_project)
        data = self._publish(admin_client, source_project).data
        # Memberships PROTECT the project, so clear them first — the thing under
        # test is the template FK's on_delete, not the membership FK's.
        ProjectMembership.objects.filter(project=source_project).delete()
        source_project.delete()

        template = ProjectTemplate.objects.get(pk=data["id"])
        assert template.source_project_id is None
        assert template.structure["tasks"]

    def test_a_non_string_new_version_flag_is_not_a_500(
        self, admin_client: APIClient, source_project: Project
    ) -> None:
        """The #2795 container-type class on the one new raw-body read."""
        _shape(source_project)
        self._publish(admin_client, source_project)
        resp = self._publish(admin_client, source_project, new_version=[1, 2])
        assert resp.status_code == 409


@pytest.mark.django_db
class TestProgramScopedUniqueness:
    """A name collision is only a collision inside a pool the publisher can see (#3309).

    ``ProjectTemplateViewSet.get_queryset`` narrows a program's gallery to that
    program's templates plus the workspace-wide ones. Publishing used to look a
    name up across the whole workspace, so two programs sharing a template name —
    the ordinary shape for a PMO running several programs — collided in two
    user-visible ways: a ``superseded`` chip on a card whose cause the owner
    cannot see, and a 409 disclosing the name and version of a template the
    caller has no access to.
    """

    def _publish(self, client: APIClient, project: Project, **extra: Any) -> Any:
        return client.post(
            "/api/v1/project-templates/publish/",
            {"project": str(project.pk), "name": "Delivery skeleton", **extra},
            format="json",
        )

    @pytest.fixture
    def two_programs(self, calendar: Calendar, owner: Any) -> tuple[Project, Project, APIClient]:
        """One workspace, two programs, one Admin on a project in each — AND a member
        of both programs (#4005), since these tests exercise cross-program name-
        collision scoping and need the caller to actually see both programs'
        galleries, not the RBAC visibility boundary itself (covered separately in
        ``TestProgramScopedVisibility``).
        """
        a = Project.objects.create(
            name="A1",
            start_date=date(2026, 4, 1),
            calendar=calendar,
            program=Program.objects.create(name="Program A"),
        )
        b = Project.objects.create(
            name="B1",
            start_date=date(2026, 4, 1),
            calendar=calendar,
            program=Program.objects.create(name="Program B"),
        )
        for project in (a, b):
            assert project.program is not None
            ProjectMembership.objects.create(project=project, user=owner, role=Role.ADMIN)
            ProgramMembership.objects.create(program=project.program, user=owner, role=Role.ADMIN)
            _shape(project)
        client = APIClient()
        client.force_authenticate(user=owner)
        return a, b, client

    def test_a_sibling_programs_template_is_not_a_name_collision(
        self, two_programs: tuple[Project, Project, APIClient]
    ) -> None:
        """No 409, so nothing about A's template leaks into B's rejection."""
        a, b, client = two_programs
        assert self._publish(client, a).status_code == 201

        resp = self._publish(client, b)

        assert resp.status_code == 201, resp.data
        assert resp.data["version"] == 1
        assert resp.data["supersedes"] is None

    def test_republishing_in_one_program_never_supersedes_a_siblings_template(
        self, two_programs: tuple[Project, Project, APIClient]
    ) -> None:
        """The chip A's PM sees must never be caused by a row A cannot see."""
        a, b, client = two_programs
        first_a = self._publish(client, a).data
        self._publish(client, b)

        second_b = self._publish(client, b, new_version=True).data

        assert second_b["version"] == 2
        assert str(second_b["supersedes"]) != str(first_a["id"])
        assert ProjectTemplate.objects.get(pk=first_a["id"]).superseded_by.exists() is False
        # And the gallery A actually renders agrees.
        rows = {
            str(r["id"]): r
            for r in client.get("/api/v1/project-templates/", {"program": str(a.program_id)}).data[
                "results"
            ]
        }
        assert rows[str(first_a["id"])]["is_superseded"] is False

    def test_a_program_still_supersedes_its_own_earlier_version(
        self, two_programs: tuple[Project, Project, APIClient]
    ) -> None:
        """The scoping must not cost a program its own version chain."""
        a, _b, client = two_programs
        first = self._publish(client, a).data

        conflict = self._publish(client, a)
        assert conflict.status_code == 409
        assert conflict.data["next_version"] == 2

        second = self._publish(client, a, new_version=True).data
        assert second["version"] == 2
        assert str(second["supersedes"]) == str(first["id"])

    def test_a_program_extends_its_own_chain_over_a_higher_workspace_wide_version(
        self, two_programs: tuple[Project, Project, APIClient]
    ) -> None:
        """Own-pool rows outrank shared ones, so the chain cannot fork on version alone."""
        a, _b, client = two_programs
        own = self._publish(client, a).data
        # A workspace-wide row of the same name, at a HIGHER version than A's own.
        shared = ProjectTemplate.objects.create(
            name="Delivery skeleton", program=None, version=7, structure={}, is_published=True
        )

        second = self._publish(client, a, new_version=True).data

        assert str(second["supersedes"]) == str(own["id"])
        assert ProjectTemplate.objects.get(pk=shared.pk).superseded_by.exists() is False


@pytest.mark.django_db
class TestProgramScopedVisibility:
    """A program-scoped template is offered only inside that program (#4005).

    Before this fix, ``ProjectTemplateViewSet.get_queryset`` returned every
    published template — program-scoped or not — to any authenticated caller,
    and ``apply`` inherited that same unscoped queryset through ``get_object()``.
    Any authenticated account could list a program's templates, read one, and
    apply it to a throwaway project they made themselves (``POST /projects/``
    mints the creator Owner), copying the source project's whole frozen
    structure into a project they control. This is the RBAC boundary the
    exploit crossed — distinct from :class:`TestProgramScopedUniqueness` above,
    which covers name-collision behavior for a caller who legitimately belongs
    to both pools.
    """

    @pytest.fixture
    def program_a(self) -> Program:
        return Program.objects.create(name="Program A")

    @pytest.fixture
    def program_a_template(self, calendar: Calendar, program_a: Program) -> ProjectTemplate:
        project = Project.objects.create(
            name="A1", start_date=date(2026, 4, 1), calendar=calendar, program=program_a
        )
        _shape(project)
        return ProjectTemplate.objects.create(
            name="Program A skeleton", program=program_a, structure=extract_structure(project)
        )

    @pytest.fixture
    def workspace_template(self, calendar: Calendar) -> ProjectTemplate:
        project = Project.objects.create(name="WS1", start_date=date(2026, 4, 1), calendar=calendar)
        _shape(project)
        return ProjectTemplate.objects.create(
            name="Workspace skeleton", program=None, structure=extract_structure(project)
        )

    def _as(self, user: Any) -> APIClient:
        client = APIClient()
        client.force_authenticate(user=user)
        return client

    # -- non-member of P: list, retrieve, apply all refuse ------------------

    def test_non_member_does_not_see_the_program_template_in_list(
        self, program_a_template: ProjectTemplate, target_project: Project
    ) -> None:
        outsider = User.objects.create_user(username="outsider-list", password="pw")
        ProjectMembership.objects.create(project=target_project, user=outsider, role=Role.OWNER)

        resp = self._as(outsider).get("/api/v1/project-templates/")

        assert resp.status_code == 200
        assert str(program_a_template.pk) not in {r["id"] for r in resp.data["results"]}

    def test_member_of_a_deleted_program_no_longer_sees_its_template(
        self, program_a: Program, program_a_template: ProjectTemplate
    ) -> None:
        """Memberships survive a program soft-delete, so the template scope must not."""
        member = User.objects.create_user(username="former-member", password="pw")
        ProgramMembership.objects.create(program=program_a, user=member, role=Role.MEMBER)
        listed = self._as(member).get("/api/v1/project-templates/")
        assert str(program_a_template.pk) in {r["id"] for r in listed.data["results"]}  # control

        program_a.soft_delete()

        resp = self._as(member).get("/api/v1/project-templates/")
        assert resp.status_code == 200
        assert str(program_a_template.pk) not in {r["id"] for r in resp.data["results"]}

    def test_non_member_gets_404_on_retrieve(self, program_a_template: ProjectTemplate) -> None:
        outsider = User.objects.create_user(username="outsider-retrieve", password="pw")

        resp = self._as(outsider).get(f"/api/v1/project-templates/{program_a_template.pk}/")

        assert resp.status_code == 404

    def test_non_member_gets_404_on_apply_even_as_owner_of_the_target_project(
        self, program_a_template: ProjectTemplate, target_project: Project
    ) -> None:
        """The exploit itself (#4005): a throwaway project the caller owns by
        creation is not a door into a template from a program they never
        joined. Must 404 through ``get_object()`` — a 403 would still confirm
        the template exists and disclose its gallery metadata.
        """
        outsider = User.objects.create_user(username="outsider-apply", password="pw")
        ProjectMembership.objects.create(project=target_project, user=outsider, role=Role.OWNER)

        resp = self._as(outsider).post(
            f"/api/v1/project-templates/{program_a_template.pk}/apply/",
            {"project": str(target_project.pk)},
            format="json",
        )

        assert resp.status_code == 404
        assert TemplateApplication.objects.count() == 0

    # -- member of P: sees P's templates plus the workspace-wide ones -------

    def test_member_sees_the_programs_template_and_the_workspace_wide_one(
        self,
        program_a: Program,
        program_a_template: ProjectTemplate,
        workspace_template: ProjectTemplate,
    ) -> None:
        member = User.objects.create_user(username="member-list", password="pw")
        ProgramMembership.objects.create(program=program_a, user=member, role=Role.MEMBER)

        resp = self._as(member).get("/api/v1/project-templates/")

        ids = {r["id"] for r in resp.data["results"]}
        assert str(program_a_template.pk) in ids
        assert str(workspace_template.pk) in ids

    def test_member_sees_both_pools_with_the_program_query_param_too(
        self,
        program_a: Program,
        program_a_template: ProjectTemplate,
        workspace_template: ProjectTemplate,
    ) -> None:
        member = User.objects.create_user(username="member-scoped", password="pw")
        ProgramMembership.objects.create(program=program_a, user=member, role=Role.MEMBER)

        resp = self._as(member).get("/api/v1/project-templates/", {"program": str(program_a.pk)})

        ids = {r["id"] for r in resp.data["results"]}
        assert str(program_a_template.pk) in ids
        assert str(workspace_template.pk) in ids

    def test_member_can_apply_their_own_programs_template(
        self, program_a: Program, program_a_template: ProjectTemplate, target_project: Project
    ) -> None:
        member = User.objects.create_user(username="member-apply", password="pw")
        ProgramMembership.objects.create(program=program_a, user=member, role=Role.MEMBER)
        ProjectMembership.objects.create(project=target_project, user=member, role=Role.OWNER)

        resp = self._as(member).post(
            f"/api/v1/project-templates/{program_a_template.pk}/apply/",
            {"project": str(target_project.pk)},
            format="json",
        )

        assert resp.status_code == 202, resp.data

    # -- workspace-wide templates: visible regardless of program membership --

    def test_workspace_wide_template_stays_visible_to_a_program_non_member(
        self, workspace_template: ProjectTemplate
    ) -> None:
        outsider = User.objects.create_user(username="outsider-ws-list", password="pw")

        resp = self._as(outsider).get("/api/v1/project-templates/")

        assert str(workspace_template.pk) in {r["id"] for r in resp.data["results"]}

    def test_workspace_wide_template_retrieve_stays_open_to_a_program_non_member(
        self, workspace_template: ProjectTemplate
    ) -> None:
        outsider = User.objects.create_user(username="outsider-ws-retrieve", password="pw")

        resp = self._as(outsider).get(f"/api/v1/project-templates/{workspace_template.pk}/")

        assert resp.status_code == 200

    # -- superuser bypass -----------------------------------------------------

    def test_superuser_sees_a_program_scoped_template_with_no_membership(
        self, program_a_template: ProjectTemplate
    ) -> None:
        root = User.objects.create_superuser(username="root", password="pw")

        resp = self._as(root).get("/api/v1/project-templates/")

        assert str(program_a_template.pk) in {r["id"] for r in resp.data["results"]}

    def test_superuser_with_a_member_workspace_row_does_not_bypass(
        self, program_a_template: ProjectTemplate
    ) -> None:
        """#3583: the stored workspace row is the authority, not ``is_superuser``."""
        root = User.objects.create_superuser(username="root-member", password="pw")
        WorkspaceMembership.objects.create(
            workspace=Workspace.load(), user=root, role=WorkspaceRole.MEMBER
        )

        resp = self._as(root).get("/api/v1/project-templates/")

        assert str(program_a_template.pk) not in {r["id"] for r in resp.data["results"]}

    def test_deactivated_superuser_does_not_bypass(
        self, program_a_template: ProjectTemplate
    ) -> None:
        root = User.objects.create_superuser(username="root-deact", password="pw")
        WorkspaceMembership.objects.create(
            workspace=Workspace.load(),
            user=root,
            role=WorkspaceRole.OWNER,
            status=MemberStatus.DEACTIVATED,
        )

        resp = self._as(root).get("/api/v1/project-templates/")

        # Assert the request succeeded first: a refusal also lacks the template, which
        # would make the not-in check pass without proving the bypass is closed.
        assert resp.status_code == 200
        assert str(program_a_template.pk) not in {r["id"] for r in resp.data.get("results", [])}

    def test_workspace_admin_sees_a_program_scoped_template(
        self, program_a_template: ProjectTemplate
    ) -> None:
        admin = User.objects.create_user(username="ws-admin-tpl", password="pw")
        WorkspaceMembership.objects.create(
            workspace=Workspace.load(), user=admin, role=WorkspaceRole.ADMIN
        )

        resp = self._as(admin).get("/api/v1/project-templates/")

        assert str(program_a_template.pk) in {r["id"] for r in resp.data["results"]}


class TestUsageCount:
    """ "12 projects" is the PMO's only evidence that a shape is the house standard."""

    def _template(self) -> ProjectTemplate:
        return ProjectTemplate.objects.create(
            name="Counted", structure={"version": STRUCTURE_VERSION, "tasks": []}
        )

    def test_it_counts_successful_adoptions(
        self, admin_client: APIClient, target_project: Project
    ) -> None:
        template = self._template()
        TemplateApplication.objects.create(
            template=template,
            project=target_project,
            template_name=template.name,
            status=TemplateApplicationStatus.SUCCESS,
        )
        rows = {
            str(r["id"]): r for r in admin_client.get("/api/v1/project-templates/").data["results"]
        }
        assert rows[str(template.pk)]["usage_count"] == 1

    def test_an_undone_adoption_does_not_count(
        self, admin_client: APIClient, target_project: Project
    ) -> None:
        """A template whose seeding was reversed was not adopted, and counting it
        would overstate the standard it is supposed to be evidence of."""
        template = self._template()
        TemplateApplication.objects.create(
            template=template,
            project=target_project,
            template_name=template.name,
            status=TemplateApplicationStatus.SUCCESS,
            undone_at=timezone.now(),
        )
        rows = {
            str(r["id"]): r for r in admin_client.get("/api/v1/project-templates/").data["results"]
        }
        assert rows[str(template.pk)]["usage_count"] == 0


@pytest.mark.django_db
class TestSupersedeAuthority:
    """A new version of a template needs authority over that template (#5302).

    Admin on the source project is not it: anyone can create a project and own it.
    """

    NAME = "Standard Rollout"

    def _client_with_project(
        self,
        calendar: Calendar,
        username: str,
        *,
        program: Program | None = None,
    ) -> tuple[Any, Project, APIClient]:
        user = User.objects.create_user(username=username, password="pw")
        project = Project.objects.create(
            name=f"{username} project",
            start_date=date(2026, 4, 1),
            calendar=calendar,
            program=program,
        )
        ProjectMembership.objects.create(project=project, user=user, role=Role.OWNER)
        if program is not None:
            ProgramMembership.objects.create(program=program, user=user, role=Role.OWNER)
        _shape(project)
        client = APIClient()
        client.force_authenticate(user=user)
        return user, project, client

    def _publish(self, client: APIClient, project: Project, **extra: Any) -> Any:
        return client.post(
            "/api/v1/project-templates/publish/",
            {"project": str(project.pk), "name": self.NAME, **extra},
            format="json",
        )

    def _make_workspace_admin(self, user: Any) -> None:
        # Workspace is a singleton; reuse any seeded row.
        workspace = Workspace.objects.first() or Workspace.objects.create()
        WorkspaceMembership.objects.create(workspace=workspace, user=user, role=WorkspaceRole.ADMIN)

    def _assert_untouched(self, template_id: Any) -> None:
        assert not ProjectTemplate.objects.filter(supersedes_id=template_id).exists()
        assert ProjectTemplate.objects.filter(name=self.NAME).count() == 1

    def test_another_publisher_cannot_supersede(self, calendar: Calendar) -> None:
        _, a_project, a = self._client_with_project(calendar, "alice")
        _, b_project, b = self._client_with_project(calendar, "bob")
        first = self._publish(a, a_project).data

        conflict = self._publish(b, b_project)
        refused = self._publish(b, b_project, new_version=True)

        assert conflict.status_code == 409
        assert conflict.data["code"] == "name_taken"
        assert "next_version" not in conflict.data
        assert refused.status_code == 403, refused.data
        assert "different name" in str(refused.data["detail"])
        self._assert_untouched(first["id"])
        assert AuditEvent.objects.filter(event_type="template_published").count() == 1

    def test_the_publisher_supersedes_their_own(self, calendar: Calendar) -> None:
        _, project, client = self._client_with_project(calendar, "alice")
        first = self._publish(client, project).data

        assert self._publish(client, project).data["next_version"] == 2
        second = self._publish(client, project, new_version=True)

        assert second.status_code == 201, second.data
        assert second.data["version"] == 2
        assert str(second.data["supersedes"]) == str(first["id"])

    def test_owner_stands_in_when_published_by_is_empty(self, calendar: Calendar) -> None:
        user, project, client = self._client_with_project(calendar, "alice")
        row = ProjectTemplate.objects.create(name=self.NAME, owner=user, structure={})

        resp = self._publish(client, project, new_version=True)

        assert resp.status_code == 201, resp.data
        assert str(resp.data["supersedes"]) == str(row.pk)

    def test_published_by_outranks_owner(self, calendar: Calendar) -> None:
        publisher = User.objects.create_user(username="publisher", password="pw")
        user, project, client = self._client_with_project(calendar, "alice")
        row = ProjectTemplate.objects.create(
            name=self.NAME, owner=user, published_by=publisher, structure={}
        )

        assert self._publish(client, project, new_version=True).status_code == 403
        self._assert_untouched(row.pk)

    @pytest.mark.parametrize(("is_admin", "expected"), [(False, 403), (True, 201)])
    def test_only_a_workspace_admin_supersedes_a_starter(
        self, calendar: Calendar, is_admin: bool, expected: int
    ) -> None:
        user, project, client = self._client_with_project(calendar, "carol")
        if is_admin:
            self._make_workspace_admin(user)
        starter = ProjectTemplate.objects.create(
            name=self.NAME, source_kind="community", structure={}
        )

        resp = self._publish(client, project, new_version=True)

        assert resp.status_code == expected, resp.data
        assert ProjectTemplate.objects.filter(supersedes=starter).exists() is is_admin

    def _preview(self, client: APIClient, project: Project) -> Any:
        return client.get(
            "/api/v1/project-templates/publish-preview/",
            {"project": str(project.pk), "name": self.NAME},
        )

    def test_preview_ignores_a_sibling_programs_template(self, calendar: Calendar) -> None:
        _, a_project, a = self._client_with_project(
            calendar, "alice", program=Program.objects.create(name="A")
        )
        _, b_project, b = self._client_with_project(
            calendar, "bob", program=Program.objects.create(name="B")
        )
        assert self._publish(a, a_project).status_code == 201

        preview = self._preview(b, b_project)

        assert preview.status_code == 200
        assert preview.data["name_taken"] is False
        assert preview.data["existing_template"] is None
        assert preview.data["next_version"] == 1

    def test_preview_offers_no_version_the_caller_may_not_publish(self, calendar: Calendar) -> None:
        _, a_project, a = self._client_with_project(calendar, "alice")
        _, b_project, b = self._client_with_project(calendar, "bob")
        first = self._publish(a, a_project).data

        preview = self._preview(b, b_project).data

        assert preview["name_taken"] is True
        assert preview["existing_template"] == str(first["id"])
        assert preview["next_version"] is None
        assert self._preview(a, a_project).data["next_version"] == 2

    def test_a_program_template_is_not_identified_to_a_non_member(self, calendar: Calendar) -> None:
        program = Program.objects.create(name="A")
        _, a_project, a = self._client_with_project(calendar, "alice", program=program)
        first = self._publish(a, a_project).data
        # Project Admin on a project in the program, but no program membership.
        bob = User.objects.create_user(username="bob", password="pw")
        ProjectMembership.objects.create(project=a_project, user=bob, role=Role.ADMIN)
        b = APIClient()
        b.force_authenticate(user=bob)

        conflict = self._publish(b, a_project)
        preview = self._preview(b, a_project).data

        assert conflict.status_code == 409
        assert conflict.data["code"] == "name_taken"
        assert not {"template", "version", "next_version"} & set(conflict.data)
        assert preview["name_taken"] is True
        assert preview["existing_template"] is None
        assert preview["next_version"] is None
        assert self._publish(b, a_project, new_version=True).status_code == 403
        self._assert_untouched(first["id"])

    @pytest.mark.parametrize("caller", ["stranger", "publisher", "workspace_admin"])
    def test_a_program_publish_never_supersedes_a_workspace_wide_row(
        self, calendar: Calendar, caller: str
    ) -> None:
        program = Program.objects.create(name="B program")
        b_user, b_project, b = self._client_with_project(calendar, "bob", program=program)
        if caller == "publisher":
            row = ProjectTemplate.objects.create(
                name=self.NAME, owner=b_user, published_by=b_user, structure={}
            )
        else:
            _, a_project, a = self._client_with_project(calendar, "alice")
            row = ProjectTemplate.objects.get(pk=self._publish(a, a_project).data["id"])
        if caller == "workspace_admin":
            self._make_workspace_admin(b_user)

        conflict = self._publish(b, b_project)
        refused = self._publish(b, b_project, new_version=True)

        assert conflict.status_code == 409
        assert "next_version" not in conflict.data
        assert refused.status_code == 403, refused.data
        self._assert_untouched(row.pk)

    def test_a_program_colleague_cannot_supersede(self, calendar: Calendar) -> None:
        program = Program.objects.create(name="Shared program")
        _, a_project, a = self._client_with_project(calendar, "alice", program=program)
        _, b_project, b = self._client_with_project(calendar, "bob", program=program)
        first = self._publish(a, a_project).data

        assert self._publish(b, b_project, new_version=True).status_code == 403
        self._assert_untouched(first["id"])

    def test_community_provenance_needs_a_workspace_admin(self, calendar: Calendar) -> None:
        user, project, client = self._client_with_project(calendar, "alice")

        refused = self._publish(client, project, source_kind="community")
        assert refused.status_code == 403, refused.data
        assert not ProjectTemplate.objects.filter(name=self.NAME).exists()

        self._make_workspace_admin(user)
        allowed = self._publish(client, project, source_kind="community")
        assert allowed.status_code == 201, allowed.data
        assert allowed.data["source_kind"] == "community"

    @pytest.mark.parametrize("source_kind", ["workspace", "personal"])
    def test_ordinary_provenance_stays_open(self, calendar: Calendar, source_kind: str) -> None:
        _, project, client = self._client_with_project(calendar, "alice")
        resp = self._publish(client, project, source_kind=source_kind)
        assert resp.status_code == 201, resp.data

    def test_unknown_provenance_is_still_a_400(self, calendar: Calendar) -> None:
        _, project, client = self._client_with_project(calendar, "alice")
        assert self._publish(client, project, source_kind="official").status_code == 400


@pytest.mark.django_db
class TestPublishIsAudited:
    """Publishing is a workspace-visible disclosure act, and must be legible after.

    It takes one project's shape — task names included — and makes it readable by
    everyone in the workspace, a wider audience than the source project's own
    members. Republishing additionally changes what the house shape resolves to
    for every future adopter. Found by the `ai-review` gate: both were Admin-gated
    and neither left a trace.
    """

    def _publish(self, client: APIClient, project: Project, **extra: Any) -> Any:
        return client.post(
            "/api/v1/project-templates/publish/",
            {"project": str(project.pk), "name": "Audited shape", **extra},
            format="json",
        )

    def test_a_publish_writes_an_audit_event(
        self, admin_client: APIClient, source_project: Project
    ) -> None:
        _shape(source_project)
        self._publish(admin_client, source_project)

        event = AuditEvent.objects.get(event_type="template_published")
        assert event.target_label == "Audited shape v1"
        assert event.metadata["version"] == 1
        assert event.metadata["source_project"] == str(source_project.pk)
        assert event.metadata["supersedes"] is None

    def test_a_republish_records_what_it_superseded(
        self, admin_client: APIClient, source_project: Project
    ) -> None:
        _shape(source_project)
        first = self._publish(admin_client, source_project).data
        self._publish(admin_client, source_project, new_version=True)

        event = AuditEvent.objects.get(event_type="template_published", target_label__endswith="v2")
        assert event.metadata["supersedes"] == str(first["id"])

    def test_a_refused_publish_leaves_no_audit_entry(
        self, admin_client: APIClient, source_project: Project
    ) -> None:
        """The log must never claim a publish that did not happen — a 409 writes
        no template, so it writes no event either."""
        _shape(source_project)
        self._publish(admin_client, source_project)
        assert self._publish(admin_client, source_project).status_code == 409
        assert AuditEvent.objects.filter(event_type="template_published").count() == 1


# ---------------------------------------------------------------------------
# Seeded WBS paths must not land on rows that are already there (#3061)
# ---------------------------------------------------------------------------


def _doc(*paths: str) -> dict[str, Any]:
    """A structure document whose nodes sit at exactly ``paths``."""
    return {
        "version": STRUCTURE_VERSION,
        "methodology": "HYBRID",
        "carries": ["structure"],
        "tasks": [
            {
                "ref": f"t{i}",
                "name": f"Node {path}",
                "duration": 3,
                "wbs_path": path,
                "parent": None,
                "is_milestone": False,
                "delivery_mode": "waterfall",
            }
            for i, path in enumerate(paths)
        ],
    }


def _live_paths(project: Project) -> list[str]:
    return sorted(
        str(p)
        for p in Task.objects.filter(project=project, is_deleted=False).values_list(
            "wbs_path", flat=True
        )
        if p is not None
    )


@pytest.mark.django_db
def test_first_adoption_keeps_the_documents_paths_verbatim(target_project: Project) -> None:
    """An empty project shifts by nothing — the offset must not perturb the common case."""
    template = ProjectTemplate.objects.create(name="Skeleton", structure=_doc("1", "1.1", "2"))

    materialize_structure(template, target_project)

    assert _live_paths(target_project) == ["1", "1.1", "2"]


@pytest.mark.django_db
def test_second_adoption_appends_past_the_rows_already_there(target_project: Project) -> None:
    """Template paths are relative to a fresh project, so a second adoption must shift.

    Writing them verbatim put two live tasks on one ``wbs_path``, which corrupts the
    next ``rewrite_level`` pass rather than raising anywhere (#3061, #3048).
    """
    first = ProjectTemplate.objects.create(name="Skeleton", structure=_doc("1", "1.1", "2"))
    second = ProjectTemplate.objects.create(name="Overlay", structure=_doc("1", "2"))

    materialize_structure(first, target_project)
    materialize_structure(second, target_project)

    assert _live_paths(target_project) == ["1", "1.1", "2", "3", "4"]


@pytest.mark.django_db
def test_adoption_shifts_a_whole_subtree_not_just_its_root(target_project: Project) -> None:
    """Only the leading segment moves, so the document's tree shape survives intact."""
    Task.objects.create(project=target_project, name="Ours", duration=2, wbs_path="1")
    template = ProjectTemplate.objects.create(name="Overlay", structure=_doc("1", "1.1", "1.1.2"))

    materialize_structure(template, target_project)

    assert _live_paths(target_project) == ["1", "2", "2.1", "2.1.2"]


@pytest.mark.django_db
def test_adoption_offsets_past_hand_typed_rows_not_just_seeded_ones(
    target_project: Project,
) -> None:
    """The offset reads the project's live rows, whatever wrote them."""
    Task.objects.create(project=target_project, name="Ours", duration=2, wbs_path="4")
    template = ProjectTemplate.objects.create(name="Overlay", structure=_doc("1", "2"))

    materialize_structure(template, target_project)

    assert _live_paths(target_project) == ["4", "5", "6"]


@pytest.mark.django_db
def test_a_soft_deleted_row_does_not_push_the_offset_up(target_project: Project) -> None:
    """Tombstones are excluded from the uniqueness constraint, so they must not shift it."""
    tombstone = Task.objects.create(project=target_project, name="Gone", duration=2, wbs_path="7")
    tombstone.soft_delete()
    template = ProjectTemplate.objects.create(name="Overlay", structure=_doc("1", "2"))

    materialize_structure(template, target_project)

    assert _live_paths(target_project) == ["1", "2"]


# ---------------------------------------------------------------------------
# Archived-project floor (#3354)
#
# Found by sweeping the family after #3354: `TemplateApplicationViewSet` had the
# same gap as the two `batch_operation_views` ledgers — which were written to
# mirror this viewset and inherited its omission. `apply` is the forward half and
# the larger write of the two: it seeds a whole skeleton, and it resolves its
# target project from the request *body*, which is why `IsProjectNotArchived`
# cannot see it and the check has to be explicit.
# ---------------------------------------------------------------------------


def _archive(project: Project) -> None:
    project.is_archived = True
    project.save(update_fields=["is_archived"])


@pytest.mark.django_db
def test_apply_is_refused_when_the_target_project_is_archived(
    admin_client: APIClient, source_project: Project, target_project: Project
) -> None:
    _shape(source_project)
    template = ProjectTemplate.objects.create(
        name="Skeleton", structure=extract_structure(source_project)
    )
    _archive(target_project)

    resp = admin_client.post(
        f"/api/v1/project-templates/{template.pk}/apply/",
        {"project": str(target_project.pk)},
        format="json",
    )

    assert resp.status_code == 403, resp.data
    # The helper claims it reuses `IsProjectNotArchived.message` verbatim so the
    # contract is identical whichever layer refuses, and docs/api/reference.md now
    # publishes that. This route is one of only two where the body comes from the
    # helper rather than the permission class, so nothing else pins it.
    from trueppm_api.apps.access.permissions import IsProjectNotArchived

    assert resp.data["detail"] == IsProjectNotArchived.message
    # Inert, not merely refused: `enqueue_template_apply` writes the application row
    # before it dispatches, so a 403 raised too late would still have queued a seed.
    assert TemplateApplication.objects.filter(project=target_project).count() == 0


@pytest.mark.django_db
def test_apply_still_works_when_the_target_project_is_not_archived(
    admin_client: APIClient, source_project: Project, target_project: Project
) -> None:
    """Negative control — identical setup minus the archive step."""
    _shape(source_project)
    template = ProjectTemplate.objects.create(
        name="Skeleton", structure=extract_structure(source_project)
    )

    resp = admin_client.post(
        f"/api/v1/project-templates/{template.pk}/apply/",
        {"project": str(target_project.pk)},
        format="json",
    )

    assert resp.status_code == 202, resp.data
    assert TemplateApplication.objects.filter(project=target_project).count() == 1


@pytest.mark.django_db
def test_publish_is_still_allowed_from_an_archived_source_project(
    admin_client: APIClient, source_project: Project
) -> None:
    """Deliberate asymmetry, stated so a later reader does not "fix" it.

    Archived makes a plan read-only. Extracting a template out of one reads it and
    writes a workspace-level `ProjectTemplate` row — nothing lands in the archived
    project — so publish keeps working while apply does not.
    """
    _shape(source_project)
    _archive(source_project)

    resp = admin_client.post(
        "/api/v1/project-templates/publish/",
        {"project": str(source_project.pk), "name": "From an archived plan"},
        format="json",
    )

    assert resp.status_code == 201, resp.data


def _seeded_application(
    source_project: Project, target_project: Project
) -> tuple[ProjectTemplate, TemplateApplication]:
    """A SUCCESS application over rows an undo would really delete.

    Seeding through `materialize_structure` (`bulk_create`) is what makes the
    assertions below non-vacuous: it leaves `edited_at` NULL, so the rows are
    *untouched* and a leaked undo would soft-delete them. Building them with
    `Task.objects.create()` instead stamps `edited_at` via `Task.save()`, undo keeps
    them as typed work, and a refusal test then passes on the broken build too.
    """
    _shape(source_project)
    template = ProjectTemplate.objects.create(
        name="Skeleton", structure=extract_structure(source_project)
    )
    created = materialize_structure(template, target_project).task_ids
    application = TemplateApplication.objects.create(
        template=template,
        project=target_project,
        status=TemplateApplicationStatus.SUCCESS,
        created_task_ids=created,
    )
    return template, application


@pytest.mark.django_db
def test_undo_endpoint_is_refused_when_the_project_is_archived(
    admin_client: APIClient, source_project: Project, target_project: Project
) -> None:
    """The gate is about project state, not role — admin_client is Admin on this project."""
    _, application = _seeded_application(source_project, target_project)
    _archive(target_project)

    resp = admin_client.post(
        f"/api/v1/template-applications/{application.pk}/undo/", {}, format="json"
    )

    assert resp.status_code == 403, resp.data
    assert Task.objects.filter(project=target_project, is_deleted=False).count() == 2
    application.refresh_from_db()
    assert application.status == TemplateApplicationStatus.SUCCESS
    assert application.undone_at is None


@pytest.mark.django_db
def test_undo_endpoint_still_works_when_the_project_is_not_archived(
    admin_client: APIClient, source_project: Project, target_project: Project
) -> None:
    """Negative control — identical setup minus the archive step.

    This is the assertion that proves the refusal above is the archived floor and
    not the undo declining to touch these rows for some other reason.
    """
    _, application = _seeded_application(source_project, target_project)

    resp = admin_client.post(
        f"/api/v1/template-applications/{application.pk}/undo/", {}, format="json"
    )

    assert resp.status_code == 200, resp.data
    assert Task.objects.filter(project=target_project, is_deleted=False).count() == 0


@pytest.mark.django_db
@pytest.mark.parametrize(
    "role",
    [Role.VIEWER, Role.MEMBER, Role.SCHEDULER, Role.ADMIN, Role.OWNER, 350],
)
def test_undo_endpoint_admits_exactly_the_shared_predicate_s_roles(
    source_project: Project, target_project: Project, role: int
) -> None:
    """#3353 — the undo action now defers to ``role_can_undo_batch_operation``.

    Asserted against the predicate rather than a hard-coded truth table, because the
    point of the consolidation is that this endpoint and the paste-many / cascade /
    CSV-import undos cannot drift: a change to the predicate must move all four or
    fail here. Nothing covered this route's role floor before — the archived-project
    tests above hold role constant on purpose.

    ``350`` is the Enterprise project-lead band (ADR-0072). The predicate is a
    threshold, so a custom role registered there inherits undo authority; the inline
    ``role < Role.ADMIN`` this replaced agreed, and this pins that it still does.

    ``_require_project_admin`` on the same viewset is deliberately NOT folded into the
    predicate: it gates publishing and applying, a different rule that shares today's
    ordinal.
    """
    _, application = _seeded_application(source_project, target_project)
    user = User.objects.create_user(username=f"tmpl-undo-{role}", password="pw")
    ProjectMembership.objects.create(project=target_project, user=user, role=role)
    client = APIClient()
    client.force_authenticate(user=user)

    resp = client.post(f"/api/v1/template-applications/{application.pk}/undo/", {}, format="json")

    assert (resp.status_code != 403) is role_can_undo_batch_operation(role), resp.data


@pytest.mark.django_db
def test_polling_an_application_still_works_on_an_archived_project(
    admin_client: APIClient, source_project: Project, target_project: Project
) -> None:
    """`IsProjectNotArchived` passes every SAFE_METHOD, and the Start sheet needs it to.

    The viewset's comment makes this claim specifically; without the assertion the
    added permission class could start blocking GET and only the polling UI would
    notice.
    """
    _, application = _seeded_application(source_project, target_project)
    _archive(target_project)

    resp = admin_client.get(f"/api/v1/template-applications/{application.pk}/")

    assert resp.status_code == 200, resp.data
    assert resp.data["status"] == TemplateApplicationStatus.SUCCESS


@pytest.mark.django_db
def test_template_services_refuse_an_archived_project_without_a_view(
    source_project: Project, target_project: Project
) -> None:
    """The floor underneath the view — the shape a Celery task or command would take."""
    from rest_framework.exceptions import PermissionDenied

    from trueppm_api.apps.projects.template_services import enqueue_template_apply

    template, application = _seeded_application(source_project, target_project)
    _archive(target_project)

    with pytest.raises(PermissionDenied):
        enqueue_template_apply(template, target_project)
    with pytest.raises(PermissionDenied):
        undo_template_application(application)

    assert Task.objects.filter(project=target_project, is_deleted=False).count() == 2
    # The apply refusal wrote no second application row, and the undo refusal left
    # the first one intact.
    assert TemplateApplication.objects.filter(project=target_project).count() == 1


@pytest.mark.django_db(transaction=True)
def test_the_seeding_task_refuses_a_project_archived_after_enqueue(
    source_project: Project, target_project: Project
) -> None:
    """The one non-view write caller in this family, and the widest window (#3354).

    `enqueue_template_apply` refuses an already-archived target, but dispatch is
    deferred to `on_commit` and the drain re-dispatches a still-`pending`
    application every 30s — so the write can land long after the check that
    admitted it. Archiving between the two must not seed the plan.
    """
    from trueppm_api.apps.projects.template_tasks import apply_template

    _shape(source_project)
    template = ProjectTemplate.objects.create(
        name="Skeleton", structure=extract_structure(source_project)
    )
    application = TemplateApplication.objects.create(template=template, project=target_project)
    _archive(target_project)

    result = apply_template.apply(args=[str(application.pk)]).get()

    assert result["failed"] is True
    assert result["tasks_created"] == 0
    # Nothing seeded, and the row is terminal rather than left at `running` for the
    # drain to resurrect on a project that will still be archived next time.
    assert Task.objects.filter(project=target_project, is_deleted=False).count() == 0
    application.refresh_from_db()
    assert application.status == TemplateApplicationStatus.FAILED
    assert "archived" in application.error_detail


@pytest.mark.django_db(transaction=True)
def test_the_seeding_task_still_seeds_when_the_project_is_not_archived(
    source_project: Project, target_project: Project
) -> None:
    """Negative control — identical setup minus the archive step."""
    from trueppm_api.apps.projects.template_tasks import apply_template

    _shape(source_project)
    template = ProjectTemplate.objects.create(
        name="Skeleton", structure=extract_structure(source_project)
    )
    application = TemplateApplication.objects.create(template=template, project=target_project)

    apply_template.apply(args=[str(application.pk)]).get()

    application.refresh_from_db()
    assert application.status == TemplateApplicationStatus.SUCCESS
    assert Task.objects.filter(project=target_project, is_deleted=False).count() == 2


@pytest.mark.django_db
def test_apply_answers_400_not_500_for_a_malformed_project_id(
    admin_client: APIClient, source_project: Project
) -> None:
    """`UUIDField.to_python` raises Django's ValidationError, which DRF does not convert.

    This line runs before `_require_project_admin`, so the 500 was reachable by any
    authenticated user. `publish_preview` already caught it; `apply` had drifted.
    """
    _shape(source_project)
    template = ProjectTemplate.objects.create(
        name="Skeleton", structure=extract_structure(source_project)
    )

    resp = admin_client.post(
        f"/api/v1/project-templates/{template.pk}/apply/",
        {"project": "not-a-uuid"},
        format="json",
    )

    assert resp.status_code == 400, resp.data
    assert TemplateApplication.objects.count() == 0


# ---------------------------------------------------------------------------
# Undo is a mutation too — it owes collaborators the forward path's own event
# ---------------------------------------------------------------------------


def _immediate_on_commit() -> Any:
    """Run ``transaction.on_commit`` callbacks synchronously.

    Tests run inside a rolled-back transaction (``@pytest.mark.django_db``), so an
    unpatched ``on_commit`` callback never fires — this is what lets a test assert on
    the broadcast/recalc calls those callbacks make. Same helper, same reason, as
    ``test_batch_operations_undo.py``.
    """
    return patch("django.db.transaction.on_commit", side_effect=lambda fn, *a, **kw: fn())


@pytest.mark.django_db
def test_undo_broadcasts_the_forward_paths_event_and_recalculates(
    source_project: Project, target_project: Project
) -> None:
    """A collaborator watching the board must see the seeded rows leave (#3415).

    ``apply_template`` emits ``tasks_restructured`` with an empty payload and enqueues
    a recalculation; undo removes those same rows, so it emits the same event — without
    it the rows appear live and never disappear, and the dates they moved never move
    back.
    """
    _, application = _seeded_application(source_project, target_project)

    with (
        _immediate_on_commit(),
        patch("trueppm_api.apps.sync.broadcast.broadcast_board_event") as mock_broadcast,
        patch("trueppm_api.apps.scheduling.services.enqueue_recalculate") as mock_recalc,
    ):
        summary = undo_template_application(application)

    assert summary == {"deleted": 2, "kept": 0}
    mock_recalc.assert_called_once_with(str(target_project.pk))
    mock_broadcast.assert_called_once_with(str(target_project.pk), "tasks_restructured", {})


@pytest.mark.django_db
def test_undo_writes_its_recalc_request_now_and_defers_its_broadcast(
    source_project: Project, target_project: Project
) -> None:
    """The recompute request is written in the transaction; the broadcast waits for commit.

    The request row must commit with the undo, so a crash after the commit cannot lose
    it (``enqueue_recalculate`` itself defers only the Celery send). A broadcast sent
    from inside the transaction announces rows that a rollback can still bring back,
    and there is no correcting event afterwards: the client simply believes it. The
    negative control is the whole test: ``on_commit`` is replaced with a recorder that
    does **not** run its callbacks, so a broadcast observed before the manual drain
    below was sent inline rather than deferred.
    """
    _, application = _seeded_application(source_project, target_project)
    deferred: list[Any] = []

    with (
        patch(
            "django.db.transaction.on_commit",
            side_effect=lambda fn, *a, **kw: deferred.append(fn),
        ),
        patch("trueppm_api.apps.sync.broadcast.broadcast_board_event") as mock_broadcast,
        patch("trueppm_api.apps.scheduling.services.enqueue_recalculate") as mock_recalc,
    ):
        undo_template_application(application)

        mock_broadcast.assert_not_called()
        mock_recalc.assert_called_once_with(str(target_project.pk))
        assert len(deferred) == 1

        for callback in deferred:
            callback()

        mock_recalc.assert_called_once_with(str(target_project.pk))
        mock_broadcast.assert_called_once_with(str(target_project.pk), "tasks_restructured", {})


@pytest.mark.django_db
def test_undo_endpoint_broadcasts_on_the_success_path(
    admin_client: APIClient, source_project: Project, target_project: Project
) -> None:
    """The same event over the real route, which runs under ``ATOMIC_REQUESTS``.

    Worth asserting separately from the service-level test: DRF's exception handler
    calls ``set_rollback()`` for every ``APIException``, so a hook scheduled on a
    refusal path is discarded — only the success path can carry this event.
    """
    _, application = _seeded_application(source_project, target_project)

    with (
        _immediate_on_commit(),
        patch("trueppm_api.apps.sync.broadcast.broadcast_board_event") as mock_broadcast,
        patch("trueppm_api.apps.scheduling.services.enqueue_recalculate") as mock_recalc,
    ):
        resp = admin_client.post(
            f"/api/v1/template-applications/{application.pk}/undo/", {}, format="json"
        )

    assert resp.status_code == 200, resp.data
    assert resp.data["undo"] == {"deleted": 2, "kept": 0}
    mock_recalc.assert_called_once_with(str(target_project.pk))
    mock_broadcast.assert_called_once_with(str(target_project.pk), "tasks_restructured", {})


@pytest.mark.django_db
def test_undo_is_silent_when_every_row_was_kept(
    source_project: Project, target_project: Project
) -> None:
    """No task row changed, so there is nothing to announce.

    This mirrors the forward path's own ``if created`` guard. It is deliberately not
    the "broadcast on every branch" defect ``broadcast-check`` looks for: this branch
    commits no write to any task row a collaborator is watching.
    """
    _, application = _seeded_application(source_project, target_project)
    for task in Task.objects.filter(pk__in=application.created_task_ids):
        task.name = f"{task.name} — our actual scope"
        task.save()

    with (
        _immediate_on_commit(),
        patch("trueppm_api.apps.sync.broadcast.broadcast_board_event") as mock_broadcast,
        patch("trueppm_api.apps.scheduling.services.enqueue_recalculate") as mock_recalc,
    ):
        summary = undo_template_application(application)

    assert summary == {"deleted": 0, "kept": 2}
    mock_broadcast.assert_not_called()
    mock_recalc.assert_not_called()


@pytest.mark.django_db
def test_undo_of_an_application_that_wrote_nothing_is_silent(target_project: Project) -> None:
    """The early return is now the one success path that deliberately emits nothing.

    A distinct exit from the every-row-kept case above — it never reaches the
    ``if deleted:`` guard at all — so it needs its own assertion that the guard is not
    accidentally hoisted above it later.
    """
    application = TemplateApplication.objects.create(
        project=target_project,
        status=TemplateApplicationStatus.SUCCESS,
        created_task_ids=[],
    )

    with (
        _immediate_on_commit(),
        patch("trueppm_api.apps.sync.broadcast.broadcast_board_event") as mock_broadcast,
        patch("trueppm_api.apps.scheduling.services.enqueue_recalculate") as mock_recalc,
    ):
        summary = undo_template_application(application)

    assert summary == {"deleted": 0, "kept": 0}
    mock_broadcast.assert_not_called()
    mock_recalc.assert_not_called()


# ---------------------------------------------------------------------------
# The declared 200 vs. the body actually returned (#3416)
# ---------------------------------------------------------------------------


@pytest.fixture(scope="module")
def committed_schema() -> dict:
    """The published contract, parsed once — it is a multi-megabyte document."""
    return load_committed_schema()


@pytest.mark.django_db
def test_undo_body_matches_its_declared_schema(
    committed_schema: dict,
    admin_client: APIClient,
    source_project: Project,
    target_project: Project,
) -> None:
    """`data["undo"] = summary` after `get_serializer(...).data` — the #3416 shape.

    `deleted`/`kept` is the whole point of the call here, because undo deliberately
    keeps rows a person has since edited (ADR-0786 §4). A typed client that cannot
    read `kept` cannot tell a full reversal from a partial one — and the pre-fix
    declaration gave it no field at all, while validating cleanly, because JSON
    Schema ignores keys a document does not declare.
    """
    _, application = _seeded_application(source_project, target_project)

    response = admin_client.post(
        f"/api/v1/template-applications/{application.pk}/undo/", {}, format="json"
    )

    assert response.json()["undo"] == {"deleted": 2, "kept": 0}
    assert_declared_properties_match_body(committed_schema, response, TEMPLATE_UNDO_PATH, "post")
    assert_response_matches_schema(committed_schema, response, TEMPLATE_UNDO_PATH, "post")


def test_the_declaration_names_the_deleted_kept_split(committed_schema: dict) -> None:
    """Not an untyped object — a client branches on `kept` being non-zero."""
    declared = committed_schema["components"]["schemas"]["TemplateApplicationUndo"]["properties"][
        "undo"
    ]["properties"]

    assert set(declared) == {"deleted", "kept"}


@pytest.mark.django_db
def test_template_drain_propagates_soft_time_limit_and_row_stays_pending(
    target_project: Project,
) -> None:
    from datetime import timedelta
    from unittest.mock import patch

    from celery.exceptions import SoftTimeLimitExceeded
    from django.utils import timezone

    from trueppm_api.apps.projects.template_tasks import _do_template_apply_drain

    application = TemplateApplication.objects.create(
        project=target_project, status=TemplateApplicationStatus.PENDING
    )
    TemplateApplication.objects.filter(pk=application.pk).update(
        created_at=timezone.now() - timedelta(hours=1)
    )

    with (
        patch(
            "trueppm_api.apps.projects.template_tasks.apply_template.delay",
            side_effect=SoftTimeLimitExceeded(),
        ),
        pytest.raises(SoftTimeLimitExceeded),
    ):
        _do_template_apply_drain()

    application.refresh_from_db()
    assert application.status == TemplateApplicationStatus.PENDING


def _live_names(project: Project) -> set[str]:
    return set(
        Task.objects.filter(project=project, is_deleted=False).values_list("name", flat=True)
    )


def _applied(project: Project, rows: list[tuple[str, str]]) -> tuple[Any, dict[str, Task]]:
    """An application owning ``rows`` ((name, wbs_path)), none of them edited."""
    template = ProjectTemplate.objects.create(name="Tree", structure={"version": 1, "tasks": []})
    tasks = {
        name: Task.objects.create(project=project, name=name, duration=1, wbs_path=path)
        for name, path in rows
    }
    Task.objects.filter(project=project).update(edited_at=None)
    application = TemplateApplication.objects.create(
        template=template,
        project=project,
        status=TemplateApplicationStatus.SUCCESS,
        created_task_ids=[t.pk for t in tasks.values()],
    )
    return application, tasks


@pytest.mark.django_db
def test_undo_keeps_the_rows_above_an_edited_descendant(target_project: Project) -> None:
    """#4941: deleting the untouched summary cascaded over the edit it reported as kept."""
    application, tasks = _applied(
        target_project,
        [
            ("root", "1"),
            ("phase", "1.1"),
            ("edited", "1.1.1"),
            ("sibling", "1.1.2"),
            ("other phase", "1.2"),
            ("other root", "2"),
            ("other child", "2.1"),
        ],
    )
    edited = Task.objects.get(pk=tasks["edited"].pk)
    edited.name = "typed by a person"
    edited.save()

    summary = undo_template_application(application)

    assert _live_names(target_project) == {"root", "phase", "typed by a person"}
    assert summary == {"deleted": 4, "kept": 3}


@pytest.mark.django_db
def test_undo_keeps_a_summary_somebody_added_a_row_under(target_project: Project) -> None:
    application, _ = _applied(target_project, [("root", "1"), ("child", "1.1")])
    Task.objects.create(project=target_project, name="added by hand", duration=1, wbs_path="1.2")

    summary = undo_template_application(application)

    assert _live_names(target_project) == {"root", "added by hand"}
    assert summary == {"deleted": 1, "kept": 1}


@pytest.mark.django_db
def test_a_second_apply_of_the_same_template_adopts_the_live_application(
    owner: Any, source_project: Project, target_project: Project
) -> None:
    """#3015: a PENDING/RUNNING application of the same template to the same project is
    returned, and nothing is queued twice; once it has finished a re-apply queues again,
    and a different template is never adopted (on a project with rows it queues)."""
    from unittest.mock import patch

    from trueppm_api.apps.projects.models import ProjectTemplate, TemplateApplicationStatus
    from trueppm_api.apps.projects.template_services import enqueue_template_apply

    structure = {"version": 1, "tasks": [], "dependencies": []}
    template = ProjectTemplate.objects.create(name="A", structure=structure, owner=owner)
    other = ProjectTemplate.objects.create(name="B", structure=structure, owner=owner)
    Task.objects.create(project=target_project, name="already here", duration=1, wbs_path="1")

    with patch("trueppm_api.apps.projects.template_tasks.apply_template.delay"):
        first = enqueue_template_apply(template, target_project, applied_by=owner)
        assert enqueue_template_apply(template, target_project, applied_by=owner).pk == first.pk

        TemplateApplication.objects.filter(pk=first.pk).update(
            status=TemplateApplicationStatus.RUNNING
        )
        assert enqueue_template_apply(template, target_project, applied_by=owner).pk == first.pk

        assert enqueue_template_apply(other, target_project, applied_by=owner).pk != first.pk

        TemplateApplication.objects.filter(pk=first.pk).update(
            status=TemplateApplicationStatus.SUCCESS
        )
        again = enqueue_template_apply(template, target_project, applied_by=owner)
    assert again.pk != first.pk
    assert TemplateApplication.objects.filter(template=template).count() == 2


@pytest.mark.django_db
@pytest.mark.parametrize("status", ["pending", "running"])
def test_a_second_template_is_refused_while_one_is_in_flight_on_an_empty_project(
    admin_client: APIClient, owner: Any, target_project: Project, status: str
) -> None:
    """#5581: an API client, or a reloaded canvas, cannot stack two plans on an empty
    project. Once the first application is over, the second is accepted."""
    from unittest.mock import patch

    from trueppm_api.apps.projects.models import ProjectTemplate, TemplateApplicationStatus

    structure = {
        "version": 1,
        "tasks": [{"ref": "a", "name": "A", "wbs_path": "1", "duration": 1}],
        "dependencies": [],
    }
    first = ProjectTemplate.objects.create(name="First", structure=structure, owner=owner)
    second = ProjectTemplate.objects.create(name="Second", structure=structure, owner=owner)

    def apply(template: ProjectTemplate) -> Any:
        return admin_client.post(
            f"/api/v1/project-templates/{template.pk}/apply/",
            {"project": str(target_project.pk)},
            format="json",
        )

    with patch("trueppm_api.apps.projects.template_tasks.apply_template.delay"):
        accepted = apply(first)
        assert accepted.status_code == 202, accepted.data
        TemplateApplication.objects.filter(pk=accepted.data["application"]).update(status=status)

        refused = apply(second)
        assert (refused.status_code, refused.data["code"]) == (409, "apply_in_progress")
        assert "First" in str(refused.data["detail"])
        assert TemplateApplication.objects.filter(project=target_project).count() == 1

        TemplateApplication.objects.filter(pk=accepted.data["application"]).update(
            status=TemplateApplicationStatus.FAILED
        )
        assert apply(second).status_code == 202


# ---------------------------------------------------------------------------
# Three-point estimates travel with the shape
# ---------------------------------------------------------------------------


def _estimated(project: Project, name: str, **extra: Any) -> Task:
    return Task.objects.create(
        project=project,
        name=name,
        duration=5,
        optimistic_duration=3,
        most_likely_duration=5,
        pessimistic_duration=12,
        **extra,
    )


@pytest.mark.django_db
def test_a_three_point_range_survives_publish_and_apply(
    source_project: Project, target_project: Project
) -> None:
    """Accepted on arrival, so a suggest-and-approve project's forecast uses it."""
    _estimated(source_project, "Ranged")
    Task.objects.create(project=source_project, name="Partial", duration=4, optimistic_duration=2)
    structure = extract_structure(source_project)
    assert "three_point_estimates" in structure["carries"]

    template = ProjectTemplate.objects.create(name="S", structure=structure)
    materialize_structure(template, target_project)

    ranged = Task.objects.get(project=target_project, name="Ranged")
    assert (
        ranged.optimistic_duration,
        ranged.most_likely_duration,
        ranged.pessimistic_duration,
        ranged.estimate_status,
    ) == (3, 5, 12, "accepted")
    partial = Task.objects.get(project=target_project, name="Partial")
    assert (partial.optimistic_duration, partial.estimate_status) == (None, None)


@pytest.mark.django_db
def test_a_range_still_waiting_for_approval_is_not_published(source_project: Project) -> None:
    source_project.estimation_mode = "suggest_approve"
    source_project.save()
    _estimated(source_project, "Pending", estimate_status="pending")
    _estimated(source_project, "Agreed", estimate_status="accepted")
    structure = extract_structure(source_project)
    assert {n["name"]: "optimistic_duration" in n for n in structure["tasks"]} == {
        "Pending": False,
        "Agreed": True,
    }


@pytest.mark.parametrize("values", [(3, 5, None), (5, 3, 9), (-1, 2, 3), (1, 2, "3"), (1, True, 3)])
def test_validate_refuses_a_range_the_task_table_would_refuse(values: tuple[Any, ...]) -> None:
    fields = dict(
        zip(
            ("optimistic_duration", "most_likely_duration", "pessimistic_duration"),
            values,
            strict=True,
        )
    )
    with pytest.raises(TemplateStructureError, match="three-point"):
        validate_structure(_one_task(**fields))
