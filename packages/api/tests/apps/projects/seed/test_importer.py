"""DB tests for the seed importer (ADR-0109, issue #615).

Exercises a small two-project seed end to end: program/projects/tasks created,
cross-project dependency wired, sprint milestone bound, baseline snapshotted,
risk linked, resource assigned, three-point estimate imported ACCEPTED, and
re-import idempotency on the program slug.
"""

from __future__ import annotations

import copy
from datetime import date
from typing import Any

import pytest
from django.contrib.auth import get_user_model

from trueppm_api.apps.access.models import ProgramMembership, Role
from trueppm_api.apps.projects.models import (
    Baseline,
    BaselineTask,
    Calendar,
    CalendarException,
    Dependency,
    EstimateStatus,
    Program,
    Project,
    Risk,
    RiskTask,
    Sprint,
    Task,
)
from trueppm_api.apps.projects.seed import SeedValidationError, import_seed
from trueppm_api.apps.resources.models import Resource, ResourceSkill, Skill, TaskResource

pytestmark = pytest.mark.django_db

User = get_user_model()


@pytest.fixture
def owner() -> Any:
    return User.objects.create_user(username="importer-owner", email="o@example.com")


def _seed() -> dict[str, Any]:
    return {
        "schema_version": "1.0",
        "program": {
            "slug": "atlas",
            "name": "Atlas Platform Launch",
            "description": "Flagship hybrid demo",
            "methodology": "HYBRID",
            "color": "#123456",
            "lead": "alex",
        },
        "accounts": [
            {
                "slug": "alex",
                "username": "seed-alex",
                "email": "alex@example.com",
                "display_name": "Alex Rivera",
                "role": "OWNER",
            },
            {"slug": "sam", "username": "seed-sam", "display_name": "Sam Lee", "role": "ADMIN"},
        ],
        "calendars": [
            {
                "slug": "default",
                "name": "Seed Standard 5-day",
                "working_days": 31,
                "hours_per_day": 8.0,
            },
        ],
        "resources": [
            {
                "slug": "alex",
                "name": "Alex Rivera",
                "email": "alex@example.com",
                "max_units": 1.0,
                "calendar": "default",
                "account": "alex",
            },
        ],
        "risks": [
            {
                "slug": "vendor",
                "title": "Vendor lock-in",
                "status": "OPEN",
                "probability": 4,
                "impact": 5,
                "category": "EXTERNAL",
                "response": "MITIGATE",
                "owner": "alex",
                "tasks": ["platform-core:1", "migration-tooling:1"],
            },
        ],
        "projects": [
            {
                "slug": "platform-core",
                "name": "Platform Core",
                "methodology": "AGILE",
                "start_date": "2026-01-05",
                "calendar": "default",
                "tasks": [
                    {
                        "wbs_path": "1",
                        "name": "Build auth",
                        "type": "story",
                        "status": "IN_PROGRESS",
                        "story_points": 8,
                        "assignee": "alex",
                        "sprint": "pc-1",
                        "delivery_mode": "scrum",
                        "assignments": [{"resource": "alex", "units": 0.5}],
                    },
                    {
                        "wbs_path": "2",
                        "name": "GA",
                        "is_milestone": True,
                        "delivery_mode": "milestone",
                        "estimate": {"optimistic": 1, "most_likely": 2, "pessimistic": 3},
                    },
                ],
                "sprints": [
                    {
                        "slug": "pc-1",
                        "name": "Sprint 1",
                        "state": "ACTIVE",
                        "start_date": "2026-01-05",
                        "finish_date": "2026-01-19",
                        "committed_points": 24,
                        "target_milestone": "2",
                    },
                ],
                "baselines": [
                    {
                        "name": "Kickoff",
                        "is_active": True,
                        "tasks": [
                            {
                                "task": "1",
                                "start": "2026-01-05",
                                "finish": "2026-01-12",
                                "duration": 5,
                            }
                        ],
                    },
                ],
            },
            {
                "slug": "migration-tooling",
                "name": "Migration Tooling",
                "methodology": "WATERFALL",
                "start_date": "2026-02-02",
                "tasks": [
                    {
                        "wbs_path": "1",
                        "name": "ETL",
                        "duration": 5,
                        "planned_start": "2026-02-02",
                        "estimate": {"optimistic": 3, "most_likely": 5, "pessimistic": 12},
                    },
                ],
                "dependencies": [
                    {
                        "predecessor": "platform-core:1",
                        "successor": "1",
                        "dep_type": "FS",
                        "lag": 2,
                    },
                ],
                "risks": [
                    {
                        "slug": "etl",
                        "title": "ETL slow",
                        "status": "MITIGATING",
                        "probability": 3,
                        "impact": 4,
                        "tasks": ["1"],
                    },
                ],
            },
        ],
    }


def test_import_creates_full_program(owner: Any) -> None:
    program = import_seed(_seed(), owner=owner, create_users=True)

    assert program.code == "atlas"
    assert program.color == "#123456"
    assert program.lead is not None and program.lead.username == "seed-alex"
    assert Project.objects.filter(program=program).count() == 2

    # A seed project without a code gets one derived from its name (ADR-1237).
    pc = Project.objects.get(program=program, code="PC", name="Platform Core")
    assert Task.objects.filter(project=pc).count() == 2

    # cross-project dependency resolved
    dep = Dependency.objects.get(dep_type="FS")
    assert dep.predecessor.name == "Build auth"
    assert dep.successor.name == "ETL"
    assert dep.lag == 2

    # milestone duration coerced to 0; estimate NOT written on milestone
    ga = Task.objects.get(name="GA")
    assert ga.is_milestone and ga.duration == 0
    assert ga.optimistic_duration is None

    # three-point estimate imported ACCEPTED on a real task
    etl = Task.objects.get(name="ETL")
    assert (etl.optimistic_duration, etl.most_likely_duration, etl.pessimistic_duration) == (
        3,
        5,
        12,
    )
    assert etl.estimate_status == EstimateStatus.ACCEPTED

    # sprint milestone binding
    sprint = Sprint.objects.get(name="Sprint 1")
    assert sprint.target_milestone == ga

    # baseline snapshot
    baseline = Baseline.objects.get(name="Kickoff")
    assert baseline.is_active and baseline.has_cpm_dates
    assert BaselineTask.objects.filter(baseline=baseline).count() == 1

    # resource assignment + roster
    assert TaskResource.objects.filter(task__name="Build auth").count() == 1
    assert Resource.objects.filter(name="Alex Rivera").exists()

    # risks: program-scoped on lead project + project-scoped
    assert Risk.objects.filter(title="Vendor lock-in").exists()
    assert RiskTask.objects.filter(risk__title="Vendor lock-in").count() == 2
    assert RiskTask.objects.filter(risk__title="ETL slow").count() == 1

    # membership: sam got ADMIN at program level
    from trueppm_api.apps.access.models import ProgramMembership

    assert ProgramMembership.objects.filter(
        program=program, user__username="seed-sam", role=Role.ADMIN
    ).exists()


def test_reimport_is_idempotent(owner: Any) -> None:
    """A *confirmed* re-import rebuilds in place (ADR-0726): one live program."""
    import_seed(_seed(), owner=owner, create_users=True)
    import_seed(_seed(), owner=owner, create_users=True, replace=True)

    # exactly one live program with the slug; the old subtree is tombstoned
    assert Program.objects.filter(code="atlas", is_deleted=False).count() == 1
    program = Program.objects.get(code="atlas", is_deleted=False)
    assert Project.objects.filter(program=program, is_deleted=False).count() == 2
    # tasks belong only to the surviving program
    assert Task.objects.filter(project__program=program, is_deleted=False).count() == 3


def test_create_users_false_does_not_mint_logins(owner: Any) -> None:
    seed = _seed()
    program = import_seed(seed, owner=owner, create_users=False)
    # referenced accounts that don't exist are not created
    assert not User.objects.filter(username="seed-alex").exists()
    # lead/assignee gracefully unresolved
    assert program.lead is None
    assert Task.objects.get(name="Build auth").assignee is None


def test_invalid_seed_writes_nothing(owner: Any) -> None:
    seed = _seed()
    seed["projects"][0]["tasks"][0]["assignee"] = "ghost"
    with pytest.raises(SeedValidationError):
        import_seed(seed, owner=owner, create_users=True)
    assert not Program.objects.filter(code="atlas").exists()


def test_seed_fixture_is_isolated() -> None:
    a = _seed()
    b = copy.deepcopy(a)
    a["projects"].pop()
    assert len(b["projects"]) == 2


# --------------------------------------------------------------------------- #
# Security: cross-tenant replace + resource binding (#994 / #1004)
# --------------------------------------------------------------------------- #


def test_import_does_not_delete_another_owners_program_with_same_code(owner: Any) -> None:
    """#994: a seed whose slug collides with *another* user's program code must
    not hard-delete that victim program — the replace is scoped to programs the
    importing owner holds an OWNER membership on."""
    victim = User.objects.create_user(username="victim", email="victim@example.com")
    victim_program = import_seed(_seed(), owner=victim, create_users=True)
    victim_id = victim_program.pk
    victim_task_count = Task.objects.filter(project__program_id=victim_id).count()
    assert victim_task_count > 0

    # Attacker imports the same slug ("atlas") via the generic path.
    attacker_program = import_seed(_seed(), owner=owner, create_users=False)

    # Victim program and every child task survive untouched.
    assert Program.objects.filter(pk=victim_id, is_deleted=False).exists()
    assert Task.objects.filter(project__program_id=victim_id).count() == victim_task_count
    # Attacker got a *separate* program, not the victim's.
    assert attacker_program.pk != victim_id
    # Program keys are unique (ADR-1237): the attacker's copy is suffixed rather
    # than sharing, or taking, the victim's key.
    assert victim_program.code == "atlas"
    assert Program.objects.get(pk=attacker_program.pk).code == "atlas-2"


def test_sample_reload_refuses_to_delete_program_holding_real_work(owner: Any) -> None:
    """#994: the demo/sample path must never purge a program containing real
    (non-sample) projects, even one the caller owns with a colliding code."""
    real = import_seed(_seed(), owner=owner, create_users=True)
    assert not Project.objects.filter(program=real, is_sample=True).exists()

    sample = import_seed(_seed(), owner=owner, create_users=True, is_sample=True)

    # The real program is untouched; the sample is created alongside it.
    assert Program.objects.filter(pk=real.pk, is_deleted=False).exists()
    assert sample.pk != real.pk
    assert Project.objects.filter(program=sample, is_sample=True).exists()


def test_sample_import_tolerates_duplicate_calendar_names(owner: Any) -> None:
    """#2268: Calendar.name is non-unique, so the SAMPLE-path importer must not 500 when
    the shared catalog already holds two calendars of the seed's calendar name.

    Pinned to ``is_sample=True`` since #4369: the generic path no longer resolves
    ``calendars[]`` by name at all (see
    ``test_generic_import_never_binds_an_existing_calendar_by_name`` below), so it can
    no longer hit this code path.
    """
    Calendar.objects.create(name="Seed Standard 5-day")
    Calendar.objects.create(name="Seed Standard 5-day")

    # Must not raise MultipleObjectsReturned; must not mint a third calendar.
    import_seed(_seed(), owner=owner, create_users=True, is_sample=True)

    assert Calendar.objects.filter(name="Seed Standard 5-day").count() == 2


def test_import_tolerates_duplicate_calendar_exceptions(owner: Any) -> None:
    """#2268: (calendar, exc_start, exc_end) has no uniqueness constraint, so the importer
    must not 500 when a duplicate PTO range already exists on the resolved calendar."""
    cal = Calendar.objects.create(name="Seed Standard 5-day")
    start, end = date(2026, 12, 24), date(2026, 12, 26)
    CalendarException.objects.create(calendar=cal, exc_start=start, exc_end=end)
    CalendarException.objects.create(calendar=cal, exc_start=start, exc_end=end)

    seed = copy.deepcopy(_seed())
    seed["calendars"][0]["exceptions"] = [
        {"exc_start": "2026-12-24", "exc_end": "2026-12-26", "description": "Winter shutdown"}
    ]

    # Must not raise; the existing range is reused, no third row created.
    import_seed(seed, owner=owner, create_users=True)

    assert CalendarException.objects.filter(calendar=cal, exc_start=start, exc_end=end).count() == 2


def test_generic_import_never_binds_an_existing_calendar_by_name(owner: Any) -> None:
    """#4369: the generic (non-sample) import path must never resolve ``calendars[]``
    against the shared/global catalog by name. Calendar.name carries no uniqueness
    constraint, so any authenticated caller who knows (or guesses) a real calendar's
    name — e.g. a workspace default — could otherwise bind it and have
    ``_resolve_calendar_exceptions`` inject non-working exceptions into it, shifting
    every date on every project scheduled against it on the next CPM pass. Mirrors
    the #1004 fix already shipped for resources: always create a fresh row on the
    generic path."""
    victim = Calendar.objects.create(name="Seed Standard 5-day", working_days=31)

    import_seed(_seed(), owner=owner, create_users=False)

    # A fresh calendar was created for the import; the pre-existing (potential
    # victim) row of the same name was neither reused nor touched.
    assert Calendar.objects.filter(name="Seed Standard 5-day").count() == 2
    assert not CalendarException.objects.filter(calendar=victim).exists()


def test_generic_import_does_not_corrupt_a_victim_calendar_or_its_computed_dates(
    owner: Any,
) -> None:
    """#4369 failure scenario: user B, with no membership in victim's program, imports
    a generic seed naming the victim's calendar with a year-long non-working
    exception. The victim's calendar exception set and the victim's CPM-computed
    dates must be unchanged — before the fix, the exception landed on the victim's
    real calendar and the next recalc shifted every bound project's dates."""
    from trueppm_api.apps.scheduling.tasks import _run_program_schedule

    victim_owner = User.objects.create_user(username="victim-owner", email="victim@example.com")
    victim_calendar = Calendar.objects.create(name="Shared Standard", working_days=31)
    victim_seed = copy.deepcopy(_seed())
    victim_seed["program"]["slug"] = "victim-prog"
    victim_seed["calendars"][0]["name"] = "Shared Standard"
    victim_program = import_seed(victim_seed, owner=victim_owner, create_users=False)
    victim_project = Project.objects.filter(program=victim_program).first()
    assert victim_project is not None
    victim_project.calendar = victim_calendar
    victim_project.save(update_fields=["calendar"])

    _run_program_schedule(str(victim_program.id))
    before = {
        t.pk: (t.early_start, t.early_finish)
        for t in Task.objects.filter(project=victim_project, is_deleted=False)
    }
    assert before, "victim program produced no scheduled tasks to protect"

    # Attacker (owner — a distinct account with no membership in victim_program)
    # imports a generic seed naming the victim's calendar with a crafted exception.
    attacker_seed = copy.deepcopy(_seed())
    attacker_seed["calendars"][0]["name"] = "Shared Standard"
    attacker_seed["calendars"][0]["exceptions"] = [
        {"exc_start": "2026-01-01", "exc_end": "2026-12-31", "description": "Attacker shutdown"}
    ]
    import_seed(attacker_seed, owner=owner, create_users=False)

    # The victim's calendar carries no attacker-authored exception.
    assert not CalendarException.objects.filter(
        calendar=victim_calendar, description="Attacker shutdown"
    ).exists()

    # Re-running the victim's own CPM pass reproduces identical dates.
    _run_program_schedule(str(victim_program.id))
    after = {
        t.pk: (t.early_start, t.early_finish)
        for t in Task.objects.filter(project=victim_project, is_deleted=False)
    }
    assert after == before


def test_sample_reload_same_owner_is_idempotent(owner: Any) -> None:
    """#994: re-importing the same sample as the same owner replaces (rebuilds)
    the prior sample program rather than accumulating duplicates."""
    p1 = import_seed(_seed(), owner=owner, create_users=True, is_sample=True)
    p2 = import_seed(_seed(), owner=owner, create_users=True, is_sample=True, replace=True)

    assert Program.objects.filter(code="atlas", is_deleted=False).count() == 1
    assert not Program.objects.filter(pk=p1.pk, is_deleted=False).exists()
    assert Program.objects.filter(pk=p2.pk, is_deleted=False).exists()


def test_generic_import_does_not_rebind_existing_real_resource(owner: Any) -> None:
    """#1004: a generic import must not pull a pre-existing global resource (and
    the real user FK it may carry) into the importer's project by email match."""
    real_user = User.objects.create_user(username="real-alex", email="alex@example.com")
    existing = Resource.objects.create(name="Real Alex", email="alex@example.com", user=real_user)

    import_seed(_seed(), owner=owner, create_users=False)

    # The pre-existing resource is never assigned to the imported project.
    assert not TaskResource.objects.filter(resource=existing).exists()
    # A fresh resource was created instead, carrying no real-user binding.
    fresh = Resource.objects.filter(email="alex@example.com").exclude(pk=existing.pk)
    assert fresh.exists()
    assert all(r.user is None for r in fresh)


def test_sample_import_reuses_existing_persona_resource_by_email(owner: Any) -> None:
    """#1004: the demo/sample path still reuses the shared persona catalog by
    email so a reload does not duplicate demo people."""
    existing = Resource.objects.create(name="Persona Alex", email="alex@example.com")

    import_seed(_seed(), owner=owner, create_users=True, is_sample=True)

    assert Resource.objects.filter(email="alex@example.com").count() == 1
    assert TaskResource.objects.filter(resource=existing).exists()


def test_sample_import_tolerates_duplicate_persona_resources_by_email(owner: Any) -> None:
    """#2267: the sample path must not 500 when the global catalog already holds two
    resources matching the persona lookup email.

    ``Resource.email`` carries no uniqueness constraint, and the generic-import branch
    creates fresh rows unconditionally — so a prior generic import can leave two
    ``alex@example.com`` rows behind. The old ``get_or_create(email=...)`` then raised
    ``MultipleObjectsReturned`` (an unhandled 500 the nightly fuzzer hit on a
    generic-import-then-sample-load sequence). The import must instead reuse the first
    match and create nothing new.
    """
    first = Resource.objects.create(name="Dup Alex A", email="alex@example.com")
    Resource.objects.create(name="Dup Alex B", email="alex@example.com")

    # Must not raise MultipleObjectsReturned.
    import_seed(_seed(), owner=owner, create_users=True, is_sample=True)

    # No third row minted, and the assignment binds the first existing match.
    assert Resource.objects.filter(email="alex@example.com").count() == 2
    assert TaskResource.objects.filter(resource=first).exists()


def test_generic_import_does_not_stamp_existing_victim_user_on_resource(owner: Any) -> None:
    """#1057: on the generic path (create_users=False) a seed's accounts[].username
    resolves to a pre-existing real User. That user must NOT be stamped onto the
    freshly-created resource's user FK — otherwise a crafted seed could associate a
    known victim's account with a resource inside the importer's own program."""
    # Victim username matches the seed account "alex" (username "seed-alex").
    victim = User.objects.create_user(username="seed-alex", email="victim@example.com")

    import_seed(_seed(), owner=owner, create_users=False)

    imported = Resource.objects.filter(name="Alex Rivera")
    assert imported.exists()
    assert all(r.user_id != victim.pk for r in imported)
    assert all(r.user_id is None for r in imported)


def test_generic_import_does_not_grant_existing_victim_program_membership(owner: Any) -> None:
    """#1057: the same root cause (resolving a seed username to a pre-existing real
    user on the generic path) must not pull a victim into the importer's program as
    a member, lead, or assignee — not just off the resource FK."""
    # Seed account "sam" (username "seed-sam", role ADMIN) and "alex" both collide.
    victim_member = User.objects.create_user(username="seed-sam", email="sam-victim@example.com")
    victim_lead = User.objects.create_user(username="seed-alex", email="alex-victim@example.com")

    program = import_seed(_seed(), owner=owner, create_users=False)

    # No membership was granted to either victim, and neither became the lead.
    assert not ProgramMembership.objects.filter(program=program, user=victim_member).exists()
    assert not ProgramMembership.objects.filter(program=program, user=victim_lead).exists()
    assert program.lead_id != victim_lead.pk
    assert program.lead is None
    assert Task.objects.get(name="Build auth").assignee_id != victim_lead.pk


def test_created_import_binds_minted_user_to_resource(owner: Any) -> None:
    """The #1057 guard is scoped to the generic path: create_users=True (the trusted
    management/seed path) still binds the minted account user onto its resource."""
    import_seed(_seed(), owner=owner, create_users=True)

    minted = User.objects.get(username="seed-alex")
    res = Resource.objects.get(name="Alex Rivera")
    assert res.user_id == minted.pk


# ---------------------------------------------------------------------------
# #4939: the generic path bounds what it adds to the global Resource library
# ---------------------------------------------------------------------------


def _seed_with_resources(count: int) -> dict[str, Any]:
    """The base seed with ``count`` extra resources, the last one assigned to a task."""
    seed = _seed()
    seed["resources"] += [{"slug": f"extra-{i}", "name": f"Extra {i}"} for i in range(count)]
    task = seed["projects"][0]["tasks"][0]
    task["assignments"] = [
        {"resource": "alex", "units": 1.0},
        {"resource": f"extra-{count - 1}", "units": 0.5},
    ]
    return seed


def test_generic_import_caps_resources_and_skips_refused_assignments(
    owner: Any, settings: Any
) -> None:
    settings.IMPORT_MAX_RESOURCES_CREATED = 2
    before = Resource.objects.count()
    report: dict[str, Any] = {}

    import_seed(_seed_with_resources(4), owner=owner, report=report)

    assert Resource.objects.count() - before == 2
    assert report["resources_created"] == 2
    assert report["resources_created_names"] == ["Alex Rivera", "Extra 0"]
    assert report["resources_refused_names"] == ["Extra 1", "Extra 2", "Extra 3"]
    assert "Resource 'Extra 0': a new resource was created for it" in report["warnings"]
    assert "IMPORT_MAX_RESOURCES_CREATED=2" in report["warnings"][-1]
    assert not TaskResource.objects.filter(resource__name="Extra 3").exists()
    assert TaskResource.objects.filter(resource__name="Alex Rivera").exists()


def test_sample_import_is_not_capped(owner: Any, settings: Any) -> None:
    settings.IMPORT_MAX_RESOURCES_CREATED = 0
    report: dict[str, Any] = {}

    import_seed(_seed_with_resources(2), owner=owner, is_sample=True, report=report)

    assert Resource.objects.filter(name="Extra 1").exists()
    assert report["resources_refused_names"] == []


def _seed_with_skills(count: int) -> dict[str, Any]:
    seed = _seed()
    seed["schema_version"] = "2.0"
    seed["resources"][0]["skills"] = [{"name": f"Skill {i}"} for i in range(count)]
    return seed


def test_generic_import_caps_global_skills_and_warns(owner: Any, settings: Any) -> None:
    settings.IMPORT_MAX_SKILLS_CREATED = 2
    before = Skill.objects.count()
    report: dict[str, Any] = {}

    import_seed(_seed_with_skills(5), owner=owner, report=report)

    assert Skill.objects.count() - before == 2
    assert report["skills_created"] == 2
    assert report["skills_refused_names"] == ["Skill 2", "Skill 3", "Skill 4"]
    assert "IMPORT_MAX_SKILLS_CREATED=2" in report["warnings"][-1]
    assert "3 skills were not created" in report["warnings"][-1]


def test_existing_skill_is_reused_past_the_cap(owner: Any, settings: Any) -> None:
    settings.IMPORT_MAX_SKILLS_CREATED = 0
    Skill.objects.create(name="Skill 0", normalized_name="skill 0")
    report: dict[str, Any] = {}

    import_seed(_seed_with_skills(2), owner=owner, report=report)

    assert report["skills_created"] == 0
    assert report["skills_refused_names"] == ["Skill 1"]
    assert ResourceSkill.objects.filter(skill__name="Skill 0").exists()


def test_sample_import_does_not_cap_skills(owner: Any, settings: Any) -> None:
    settings.IMPORT_MAX_SKILLS_CREATED = 0
    report: dict[str, Any] = {}

    import_seed(_seed_with_skills(2), owner=owner, is_sample=True, report=report)

    assert Skill.objects.filter(name="Skill 1").exists()
    assert report["skills_refused_names"] == []
