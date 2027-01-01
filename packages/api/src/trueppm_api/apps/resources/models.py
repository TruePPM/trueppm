"""Resource domain models."""

from __future__ import annotations

import uuid
from decimal import Decimal
from typing import TYPE_CHECKING, Any, ClassVar, TypeVar

from django.conf import settings
from django.core.validators import MaxValueValidator, MinValueValidator
from django.db import models

from trueppm_api.apps.projects.models import ApiToken, Calendar, Project, Task, VersionedModel
from trueppm_api.apps.resources.profile_rules import task_kind_key

if TYPE_CHECKING:
    from django.db.models import QuerySet

    from trueppm_api.apps.resources.capacity import EffectiveCapacity

#: THE single definition of "this row hangs off a resource that still counts" (#3572).
#:
#: Deactivating a resource (``DELETE /api/v1/resources/{id}/``) is catalog-only: the
#: ``TaskResource`` rows are deliberately retained so an off-boarding does not erase
#: assignment history (see ``ResourceViewSet.perform_destroy``). That retention is the
#: whole reason this predicate has to exist — the rows survive, so every roster,
#: capacity, and skill read has to exclude the deactivated person *itself*.
#:
#: One expression, imported by one manager method, rather than a
#: ``resource__is_deleted=False`` clause copied into each of a dozen reads. The
#: precedent is ``TaskManager.untouched_seeded``: two call sites that looked like they
#: detected the same fact re-derived it independently, one read the wrong column, and a
#: whole class of load went silently missing (#3572 is that failure again, in reverse —
#: nobody derived it at all).
ACTIVE_RESOURCE = models.Q(resource__is_deleted=False)

_ResourceScoped = TypeVar("_ResourceScoped", bound=models.Model)


class ResourceScopedManager(models.Manager[_ResourceScoped]):
    """Default (unfiltered) manager for a table whose rows hang off a ``Resource``.

    Stays unfiltered so it remains ``_default_manager`` — the audit reads, the
    workspace export, and the "does this task have any assignment at all" structural
    guards all need the retained rows. It exists only so :meth:`active` has one home;
    no manager is registered for migrations, so swapping ``models.Manager`` for this
    class is not a schema change.
    """

    def active(self) -> QuerySet[_ResourceScoped]:
        """Rows whose resource has not been deactivated.

        The read-side half of :data:`ACTIVE_RESOURCE`. Use this for anything that
        answers a *capacity*, *roster*, or *catalog* question — who is on the team,
        how loaded are they, who is over-allocated. Do **not** use it for the audit
        reads: a deactivated person's assignment history is retained on purpose.
        """
        return self.get_queryset().filter(ACTIVE_RESOURCE)


class ResourceSkillManager(ResourceScopedManager["ResourceSkill"]):
    """Skill-tag manager. See :class:`ResourceScopedManager`."""


class TaskResourceManager(ResourceScopedManager["TaskResource"]):
    """Assignment manager. See :class:`ResourceScopedManager`."""


class ProjectResourceManager(ResourceScopedManager["ProjectResource"]):
    """Roster manager: :meth:`active` also excludes rows removed from the roster."""

    def active(self) -> QuerySet[ProjectResource]:
        """Live roster rows whose resource is also live.

        Both halves matter and neither implies the other: ``is_deleted`` is the row's
        own removal (hand removal, or the deactivation cascade in
        ``ResourceViewSet.perform_destroy``), while ``ACTIVE_RESOURCE`` catches a
        resource deactivated before the cascade existed or by a path that bypassed it.
        """
        return self.get_queryset().filter(ACTIVE_RESOURCE).filter(is_deleted=False)


class ResourceKind(models.TextChoices):
    """What a resource is. ``resource_kind``, never ``actor_kind``: the audit log already
    publishes ``actor_kind`` with other values (ADR-1751)."""

    PERSON = "person", "Person"
    AI_AGENT = "ai_agent", "AI agent"
    MACHINE = "machine", "Machine"
    CREW = "crew", "Crew"


class UsageCeilingUnit(models.TextChoices):
    """Neutral units a usage ceiling may be counted in.

    Never a currency or anything convertible to one: a ceiling in money is a cost basis,
    which belongs to the Enterprise cost model (ADR-1751).
    """

    TOKENS = "tokens", "Tokens"
    ITERATIONS = "iterations", "Iterations"
    CALLS = "calls", "Calls"


#: Largest usage ceiling: below 2**53, so a JavaScript client reads it exactly.
MAX_USAGE_CEILING = 10**15


class Resource(VersionedModel):
    """A person, AI agent, machine or crew that can be assigned to tasks."""

    name = models.CharField(max_length=255)
    email = models.EmailField(blank=True)
    job_role = models.CharField(max_length=120, blank=True)
    # The organization's own reference for this person (payroll/employee ID, badge
    # number, directory username). Free text and deliberately not unique: it is an
    # OSS-side seam that an enterprise HRIS connector matches against, not an
    # identity this install enforces. Treated like ``email`` for exposure (HR data).
    employee_id = models.CharField(max_length=64, blank=True, default="")
    calendar = models.ForeignKey(
        Calendar,
        on_delete=models.PROTECT,
        related_name="resources",
        null=True,
        blank=True,
    )
    # Maximum availability as a fraction of full-time (1.0 = 100%, 0.5 = 50%). On a
    # non-human resource it is the number of tasks held at once, published as
    # ``concurrency``: one column, so every capacity read already honors it (ADR-1751).
    max_units = models.DecimalField(max_digits=4, decimal_places=2, default=1.0)
    # Optional link to the User this resource represents. Drives the
    # "My tasks" filter on the Board (issue #198) without relying on email
    # matching. Nullable so non-human resources (teams, equipment) and
    # legacy rows (created before this FK existed) remain valid.
    user = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        related_name="resources",
        null=True,
        blank=True,
    )
    # Hourly cost in the workspace currency (ADR-1324, #754). ONE current value with no
    # history: actual cost is hours x the rate as it is *now*, so changing it re-costs
    # every past entry for this resource — intended, and previewed by
    # ``POST /resources/{id}/rate/`` (the only write path; read-only on the serializer).
    # NULL = unrated (blocks ``cost_computable``); 0 = a real zero-cost rate. A
    # salary proxy: readable only at workspace ADMIN (see ResourceSerializer).
    # Date-effective rate cards are enterprise#45.
    cost_rate = models.DecimalField(
        max_digits=12,
        decimal_places=2,
        null=True,
        blank=True,
        validators=[MinValueValidator(Decimal("0"))],
    )
    # Non-human profile (ADR-1751). ``db_default`` as well as ``default`` (migration rule
    # 8): an old pod inserting a Resource during a rolling update would hit NOT NULL.
    # Existing rows are people; a null ``user`` is not evidence of anything else.
    resource_kind = models.CharField(
        max_length=16,
        choices=ResourceKind.choices,
        default=ResourceKind.PERSON,
        db_default=ResourceKind.PERSON,
    )
    # Units finished per working day at 100%, for the whole resource and not per slot, so
    # concurrency never multiplies it.
    throughput = models.DecimalField(
        max_digits=10,
        decimal_places=2,
        null=True,
        blank=True,
        validators=[MinValueValidator(Decimal("0.01"))],
    )
    # Human hours a day available to review this resource's output. Stated by the team,
    # never measured from anybody's activity.
    review_hours_per_day = models.DecimalField(
        max_digits=4,
        decimal_places=2,
        null=True,
        blank=True,
        validators=[MinValueValidator(Decimal("0")), MaxValueValidator(Decimal("24"))],
    )
    # Review time one unit needs; 0 states that it needs none. Without it the review hours
    # cannot be compared with the throughput.
    review_minutes_per_unit = models.DecimalField(
        max_digits=8,
        decimal_places=2,
        null=True,
        blank=True,
        validators=[MinValueValidator(Decimal("0"))],
    )
    # The person who reviews. Who reviews what is identity data: see ResourceSerializer.
    reviewer = models.ForeignKey(
        "self", on_delete=models.SET_NULL, related_name="reviews", null=True, blank=True
    )
    # The agent on the Agents page this resource stands for. A label, as ``user`` is for a
    # person, but it grants nothing: no permission or assignment rule reads it.
    agent = models.ForeignKey(
        ApiToken, on_delete=models.SET_NULL, related_name="+", null=True, blank=True
    )
    # A stated ceiling in neutral units. Nothing counts usage against it.
    usage_ceiling = models.PositiveBigIntegerField(
        null=True,
        blank=True,
        validators=[MinValueValidator(1), MaxValueValidator(MAX_USAGE_CEILING)],
    )
    # Null, not "", so the pair is absent together and the constraint below can say so.
    usage_ceiling_unit = models.CharField(  # noqa: DJ001
        max_length=16, choices=UsageCeilingUnit.choices, null=True
    )

    class Meta:
        db_table = "resources_resource"
        ordering = ["name"]
        # The API refuses these with a coded message first. They are repeated here because
        # imports write resources without the serializer, and because the account link and
        # the rate have write paths of their own that a concurrent kind change could race.
        constraints = [
            models.CheckConstraint(
                condition=models.Q(resource_kind="person")
                | models.Q(user__isnull=True, cost_rate__isnull=True),
                name="resource_non_human_no_user_or_rate",
            ),
            models.CheckConstraint(
                condition=~models.Q(resource_kind="person")
                | models.Q(
                    throughput__isnull=True,
                    review_hours_per_day__isnull=True,
                    review_minutes_per_unit__isnull=True,
                    reviewer__isnull=True,
                    agent__isnull=True,
                    usage_ceiling__isnull=True,
                    usage_ceiling_unit__isnull=True,
                ),
                name="resource_person_has_no_profile",
            ),
        ]

    def __str__(self) -> str:
        return self.name

    @property
    def concurrency(self) -> int | None:
        """Tasks a non-human resource holds at once: ``max_units`` read as a count."""
        if self.resource_kind == ResourceKind.PERSON:
            return None
        return int(self.max_units)


class ResourceTaskKind(VersionedModel):
    """A kind of task a non-human resource does at its own pace (ADR-1751).

    Either figure may be null, which means the resource's own figure applies. Written only
    with its resource, whose row lock and version cover it, and hard-deleted when the list
    it is sent in leaves it out.
    """

    resource = models.ForeignKey(Resource, on_delete=models.CASCADE, related_name="task_kinds")
    name = models.CharField(max_length=80)
    # The de-dup key, as on Skill. Folding can lengthen a name (one letter to three), so
    # the column is wider than the name.
    normalized_name = models.CharField(max_length=240, editable=False)
    throughput = models.DecimalField(
        max_digits=10,
        decimal_places=2,
        null=True,
        blank=True,
        validators=[MinValueValidator(Decimal("0.01"))],
    )
    review_minutes_per_unit = models.DecimalField(
        max_digits=8,
        decimal_places=2,
        null=True,
        blank=True,
        validators=[MinValueValidator(Decimal("0"))],
    )

    class Meta:
        db_table = "resources_resource_task_kind"
        ordering = ["normalized_name"]
        constraints = [
            models.UniqueConstraint(
                fields=["resource", "normalized_name"], name="uniq_resource_task_kind_name"
            ),
            models.CheckConstraint(
                condition=models.Q(throughput__isnull=False)
                | models.Q(review_minutes_per_unit__isnull=False),
                name="resource_task_kind_has_a_figure",
            ),
        ]

    def __str__(self) -> str:
        return f"{self.resource} — {self.name}"

    def save(self, *args: Any, **kwargs: Any) -> None:
        """Derive the de-dup key here, so that an import cannot store a row without it."""
        self.name = " ".join(self.name.split())
        self.normalized_name = task_kind_key(self.name)
        super().save(*args, **kwargs)


class Skill(VersionedModel):
    """A capability tag in the global org-level catalog.

    normalized_name is the de-dup key (casefolded + stripped). All reads
    should use name; writes normalise to normalized_name to prevent "React" /
    "react" / "REACT" from producing separate rows.
    """

    name = models.CharField(max_length=120)
    normalized_name = models.CharField(max_length=120, unique=True)
    category = models.CharField(max_length=60, blank=True)

    class Meta:
        db_table = "resources_skill"
        ordering = ["name"]

    def __str__(self) -> str:
        return self.name


class Proficiency(models.IntegerChoices):
    BEGINNER = 1, "Beginner"
    INTERMEDIATE = 2, "Intermediate"
    EXPERT = 3, "Expert"


class ResourceSkill(VersionedModel):
    """A skill tag on a resource with a proficiency level."""

    resource = models.ForeignKey(Resource, on_delete=models.CASCADE, related_name="skills")
    skill = models.ForeignKey(Skill, on_delete=models.PROTECT, related_name="resources")
    proficiency = models.IntegerField(choices=Proficiency.choices, default=Proficiency.INTERMEDIATE)

    objects: ClassVar[ResourceSkillManager] = ResourceSkillManager()

    class Meta:
        db_table = "resources_resource_skill"
        constraints = [
            models.UniqueConstraint(
                fields=["resource", "skill"], name="uniq_resource_skill_resource_skill"
            ),
        ]
        indexes = [models.Index(fields=["skill", "proficiency"], name="res_skill_prof_idx")]
        ordering = ["skill__name"]

    def __str__(self) -> str:
        return f"{self.resource} — {self.skill} ({self.get_proficiency_display()})"


class RampState(models.TextChoices):
    """Advisory ramp label on a roster entry (ADR-0190)."""

    RAMPING = "ramping", "Ramping up"
    FULL = "full", "Full"
    WINDING_DOWN = "winding_down", "Winding down"


class ProjectResource(VersionedModel):
    """A resource's explicit membership in a project's roster.

    Distinct from TaskResource (task assignment) and ProjectMembership (user
    access role). A resource can be on the roster without yet being assigned
    to any task. Per-project overrides for role title and capacity are stored
    here; if null they fall back to Resource.job_role / Resource.max_units.
    """

    project = models.ForeignKey(Project, on_delete=models.CASCADE, related_name="resource_pool")
    resource = models.ForeignKey(
        Resource, on_delete=models.CASCADE, related_name="project_memberships"
    )
    role_title = models.CharField(max_length=120, blank=True)
    units_override = models.DecimalField(max_digits=4, decimal_places=2, null=True, blank=True)
    notes = models.TextField(blank=True, default="")
    # The discriminator that makes reactivation reversible (#3572): it marks a roster
    # row as soft-deleted BY the org-wide deactivation cascade in
    # ResourceViewSet.perform_destroy, so ResourceViewSet.restore puts back exactly
    # the rows that cascade took away and nothing else.
    #
    # Be precise about why that is not redundant with is_deleted. Roster removal
    # through the API (ProjectResourceViewSet.destroy) is a HARD delete — it calls
    # instance.delete() and VersionedModel has no delete() override — so a
    # hand-removed membership leaves no row at all, and today the cascade is the only
    # product path that produces a soft-deleted ProjectResource. The flag is what
    # keeps that true rather than assumed: without it, restore would have to revive
    # every is_deleted row for the resource, which silently adopts whatever the
    # importer, a management command, a data repair, or a future soft-delete path
    # left behind. Restore states what it reverses instead of inferring it.
    deactivated_with_resource = models.BooleanField(default=False)
    # Engagement window + availability profile (ADR-0190 Phase 1, #3840). Per-project,
    # not on WorkspaceMembership: a contractor on two projects has two windows.
    # "External/contractor" is expressed ONLY as "has an engaged_to" — there is
    # deliberately no employment-type flag (ADR-0190 §2, dignity constraint). The
    # window is an advisory overlay for warnings/utilization, never a CPM constraint.
    engaged_from = models.DateField(null=True, blank=True)
    engaged_to = models.DateField(null=True, blank=True)
    # ``db_default`` as well as ``default`` (migration rule 8): AddField otherwise drops
    # the column default, so an old pod inserting a ProjectResource during a rolling
    # update would hit NOT NULL.
    availability_percent = models.PositiveSmallIntegerField(
        default=100,
        db_default=100,
        validators=[MinValueValidator(0), MaxValueValidator(100)],
    )
    # Advisory label only; a single value, not a time-varying ramp curve.
    ramp_state = models.CharField(
        max_length=16,
        choices=RampState.choices,
        default=RampState.FULL,
        db_default=RampState.FULL,
    )
    # The booking (ADR-1500, #4806): a share of full time held every week of an inclusive
    # window. NULL share means "no booking". Deliberately separate from the engagement
    # window above, whose ``engaged_to`` also means "external" (ADR-0190). Written only
    # by ``POST /allocations/``, which checks the person's ceiling under a lock.
    share_pct = models.PositiveSmallIntegerField(null=True, blank=True)
    share_start = models.DateField(null=True, blank=True)
    share_end = models.DateField(null=True, blank=True)
    # The accepted overage, if the booking was saved over the ceiling. All empty
    # otherwise; a later save with no week over clears them. No load figure is kept:
    # it could include projects a reader of this row may not see (ADR-1500 §7).
    overage_reason = models.TextField(blank=True, default="", db_default="")
    overage_week = models.DateField(null=True, blank=True)
    overage_accepted_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        related_name="+",
        null=True,
        blank=True,
    )
    overage_accepted_at = models.DateTimeField(null=True, blank=True)

    objects: ClassVar[ProjectResourceManager] = ProjectResourceManager()

    class Meta:
        db_table = "resources_project_resource"
        constraints = [
            models.UniqueConstraint(
                fields=["project", "resource"], name="uniq_project_resource_project_resource"
            ),
        ]
        indexes = [
            models.Index(fields=["project", "is_deleted"], name="proj_res_proj_del_idx"),
            models.Index(
                fields=["project", "engaged_to"],
                condition=models.Q(is_deleted=False),
                name="projres_engaged_to_idx",
            ),
        ]

    def __str__(self) -> str:
        return f"{self.resource} on {self.project}"

    @property
    def effective_max_units(self) -> Decimal:
        """The project's override if set, otherwise the resource default.

        Never capped by the member's availability baseline: the row cannot know who is
        reading, and only some readers may see that cap. :meth:`capacity_today` asks.
        """
        return self.capacity_today(with_baseline=False).units

    def capacity_today(self, *, with_baseline: bool) -> EffectiveCapacity:
        """Today's capacity here, capped by availability when ``with_baseline``.

        A roster row has no date window, so a dated availability baseline (#5113) is
        read as of today. Delegates to
        :func:`trueppm_api.apps.resources.capacity.resolve_capacity`, the single
        definition of this fallback (#1582) — the same one every per-project capacity
        read applies, so no two surfaces can resolve it differently (#3574).
        """
        from django.utils import timezone

        from trueppm_api.apps.resources.capacity import (
            CapacityProfile,
            resolve_capacity,
            stored_baseline,
        )

        return CapacityProfile(
            resolve_capacity(self.units_override, self.resource.max_units),
            stored_baseline(self.resource) if with_baseline else None,
        ).on(timezone.localdate())


class TaskSkillRequirement(VersionedModel):
    """A skill required to work on a task, with a minimum proficiency level.

    Optional — tasks without requirements behave as they do today.
    When present, the assignment picker uses these to annotate resources
    with skill_fit and surface skill_mismatch warnings on assignment.
    """

    task = models.ForeignKey(Task, on_delete=models.CASCADE, related_name="skill_requirements")
    skill = models.ForeignKey(Skill, on_delete=models.PROTECT, related_name="task_requirements")
    min_proficiency = models.IntegerField(choices=Proficiency.choices, default=Proficiency.BEGINNER)

    class Meta:
        db_table = "resources_task_skill_requirement"
        constraints = [
            models.UniqueConstraint(
                fields=["task", "skill"], name="uniq_task_skill_req_task_skill"
            ),
        ]
        ordering = ["skill__name"]

    def __str__(self) -> str:
        return f"{self.task} requires {self.skill} ({self.get_min_proficiency_display()}+)"

    @property
    def project_id(self) -> object:
        """Expose the task's project_id so _get_project_id_from_obj can find it.

        The same shape, and the same reason, as ``TaskResource.project_id`` below: the
        resolver walks ``project_id`` / ``project`` / ``predecessor`` and nothing else,
        and it returns ``None`` — which ``IsProjectNotArchived.has_object_permission``
        reads as "permitted" — for a model that reaches its project only through ``task``.
        Declaring the permission class without this property is a fail-open that reads as
        a gate (#3570). Deliberately a property rather than a widening of the resolver:
        #3414 removed a generic ``task_id -> task.project_id`` hop because it would have
        flipped eleven fail-closed classes from deny to role-based grant on models that
        never intended to be project-scoped.
        """
        return self.task.project_id


#: The assignee's assignment is listed first (#5366); this orders the rest.
#:
#: The order a task's assignments are read in wherever "the first assignment" means
#: something. The web client treats ``assignments[0]`` as the task's Owner (the At a
#: glance strip, the Schedule's Owner column), and ``assignee_is_overallocated`` is
#: computed for that same first assignment's person, so the nested ``assignments``
#: prefetch and that annotation must pick the same row. The table has no timestamp or
#: position column, so "first assigned" is not recoverable; resource name is stable
#: and readable, and ``id`` breaks a tie between two resources that share a name.
TASK_ASSIGNMENT_ORDER: tuple[str, ...] = ("resource__name", "id")


class TaskResource(models.Model):
    """Many-to-many through table for task–resource assignments."""

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    task = models.ForeignKey(Task, on_delete=models.CASCADE, related_name="assignments")
    resource = models.ForeignKey(
        Resource, on_delete=models.CASCADE, related_name="assignments", db_index=True
    )
    # Units assigned as a fraction of full-time (mirrors max_units on Resource)
    units = models.DecimalField(max_digits=4, decimal_places=2, default=1.0)

    objects: ClassVar[TaskResourceManager] = TaskResourceManager()

    class Meta:
        db_table = "resources_task_resource"
        constraints = [
            models.UniqueConstraint(
                fields=["task", "resource"], name="uniq_task_resource_task_resource"
            ),
        ]

    def __str__(self) -> str:
        return f"{self.resource} on {self.task} ({self.units}u)"

    @property
    def project_id(self) -> object:
        """Expose the task's project_id so _get_project_id_from_obj can find it.

        Required for CanAssignResource.has_object_permission to resolve the project
        context from a TaskResource instance without a direct FK to Project.
        """
        return self.task.project_id
