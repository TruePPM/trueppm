"""Serializers for the time-tracking REST surface (ADR-0185 §4)."""

from __future__ import annotations

from datetime import date, timedelta
from typing import Any

from django.conf import settings
from django.utils import timezone
from rest_framework import serializers

from trueppm_api.apps.timetracking.models import (
    NON_PROJECT_CATEGORIES,
    ActiveTimer,
    TimeEntry,
    TimeEntryCategory,
)


def _backdate_window_days() -> int:
    """Manual-entry backdate window (settings ``TIMETRACKING_BACKDATE_DAYS``, default 60)."""
    return int(getattr(settings, "TIMETRACKING_BACKDATE_DAYS", 60))


def _timer_max_minutes() -> int:
    return int(getattr(settings, "TIMETRACKING_TIMER_MAX_MINUTES", 600))


class TimeEntrySerializer(serializers.ModelSerializer[TimeEntry]):
    """Read/write serializer for a single :class:`TimeEntry` (create + author-only PATCH).

    ``task``, ``user``, ``source``, ``server_version`` and ``created_at`` are read-only:
    the task comes from the nested route (not the body), the owner is server-set
    (IDOR-safe), and provenance is server-decided. Only ``minutes``/``entry_date``/
    ``note`` are writable. ``validate_entry_date`` enforces the no-future / backdate-
    window rule (ADR-0185 §Consequences) — it applies only to manual writes, since timer
    entries set ``entry_date`` in the service and never pass through this serializer.
    """

    class Meta:
        model = TimeEntry
        fields = [
            "id",
            "task",
            "user",
            "minutes",
            "entry_date",
            "note",
            "source",
            "category",
            "server_version",
            "created_at",
        ]
        read_only_fields = [
            "id",
            "task",
            "user",
            "source",
            "server_version",
            "created_at",
        ]

    def validate(self, attrs: dict[str, Any]) -> dict[str, Any]:
        """Reject logging time against a *phase* (ADR-0293) — code ``time_log_on_phase``.

        A phase is a rollup: its effort is the sum of its children's logged time, so a
        direct entry against the phase itself would double-count. The target task is
        the nested-route task on create (passed in context by the view) or the entry's
        own task on PATCH. Enforced here so an MCP/agent caller is blocked identically
        to the UI (ADR-0112). Non-phase leaves — including a leaf-with-subtasks — accept
        time as before.

        A task-less entry (``non_project`` in context on create, or an existing entry
        with no task on PATCH) must carry a non-project category — code
        ``non_project_category_required`` (ADR-1495 §4 amendment). Without it the
        create would default to ``task`` and the PATCH could set it, and the DB check
        that project work names its task would turn either into a 500.
        """
        from trueppm_api.apps.projects.models import task_is_phase

        task = self.context.get("task") or getattr(self.instance, "task", None)
        taskless = self.context.get("non_project") or (
            self.instance is not None and getattr(self.instance, "task_id", None) is None
        )
        if taskless:
            category = attrs.get("category", getattr(self.instance, "category", None))
            if category not in NON_PROJECT_CATEGORIES:
                raise serializers.ValidationError(
                    {
                        "category": serializers.ErrorDetail(
                            "Time with no task must be non-project time: pto, admin or training.",
                            code="non_project_category_required",
                        )
                    }
                )
            return attrs
        if task is not None and task_is_phase(task):
            raise serializers.ValidationError(
                serializers.ErrorDetail(
                    "Time cannot be logged against a phase — it rolls up the logged "
                    "time of its child tasks. Log against a leaf task instead.",
                    code="time_log_on_phase",
                )
            )
        return attrs

    def validate_entry_date(self, value: date) -> date:
        today = timezone.localdate()
        # Allow one day past the server's local date. "Today" is the *contributor's* calendar
        # day, and their timezone can be up to ~a day ahead of the server's (e.g. any zone vs a
        # UTC-configured server, the default). Without this grace an ahead-of-server user
        # logging "today" would hit a spurious 400 (#1926). Genuine future-dated logging is
        # still blocked (client offers no future day) and >1 day ahead exceeds any real skew.
        if value > today + timedelta(days=1):  # engine-boundary-ok: entry-date skew bound
            raise serializers.ValidationError("Entry date cannot be in the future.")
        window = _backdate_window_days()
        if value < today - timedelta(days=window):
            raise serializers.ValidationError(
                f"Entry date cannot be more than {window} days in the past."
            )
        return value


class TimeEntryWeeklySerializer(serializers.ModelSerializer[TimeEntry]):
    """Enriched read serializer for the weekly cross-project grid (ADR-0185 §4).

    Carries the task and project labels the grid renders so the client needs no second
    round-trip. The viewset ``select_related("task", "task__project")``, so these nested
    reads add no per-row query (N+1-safe — asserted by ``assertNumQueries``).

    With ``withhold_personal_notes`` in the context (an agent token's read), the note on
    any entry that is not project work is blanked and ``note_withheld`` is set.
    """

    # Null on a non-project entry with no task (ADR-1495 §4 amendment).
    task_short_id = serializers.CharField(source="task.short_id", read_only=True, allow_null=True)
    # #3888: the citable ``PLAT-T-10`` form; ``task_short_id`` stays the raw hex.
    task_qualified_id = serializers.SerializerMethodField()
    task_name = serializers.CharField(source="task.name", read_only=True, allow_null=True)
    project = serializers.UUIDField(source="task.project_id", read_only=True, allow_null=True)
    project_code = serializers.CharField(
        source="task.project.code", read_only=True, allow_null=True
    )
    project_name = serializers.CharField(
        source="task.project.name", read_only=True, allow_null=True
    )
    # Not read-only, so the schema leaves it optional; no model attribute backs it, so
    # DRF skips it and only ``to_representation`` ever sets it.
    note_withheld = serializers.BooleanField(
        required=False,
        help_text=(
            "Agent tokens only: true when this PTO, admin or training entry has a note "
            "that was left out. Otherwise absent."
        ),
    )

    class Meta:
        model = TimeEntry
        fields = [
            "id",
            "task",
            "task_short_id",
            "task_qualified_id",
            "task_name",
            "project",
            "project_code",
            "project_name",
            "minutes",
            "entry_date",
            "note",
            "note_withheld",
            "source",
            "category",
            "server_version",
            "created_at",
        ]

    def to_representation(self, instance: TimeEntry) -> dict[str, Any]:
        """Withhold a personal note by **category**, whether or not the entry has a task.

        PTO notes carry health detail (ADR-1495 §4), and an agent may repeat what it
        reads. Tested as "not project work" so a category added later is withheld until
        someone decides otherwise.
        """
        data = super().to_representation(instance)
        if (
            self.context.get("withhold_personal_notes")
            and instance.category != TimeEntryCategory.TASK
            and data["note"]
        ):
            data["note"] = ""
            data["note_withheld"] = True
        return data

    def get_task_qualified_id(self, obj: TimeEntry) -> str | None:
        """The task's citable reference, or null on a non-project entry (#3888).

        Reads ``task.project.code``; the viewset ``select_related("task__project")``.
        """
        from trueppm_api.apps.projects.models import format_qualified_task_ref

        return format_qualified_task_ref(obj.task) if obj.task_id else None


class ActiveTimerSerializer(serializers.ModelSerializer[ActiveTimer]):
    """Read serializer for the running timer (``GET /me/timer/`` active branch).

    ``elapsed_seconds`` and ``stale`` are server-computed from the authoritative
    ``started_at`` clock so every device agrees regardless of when it last polled.
    ``stale`` flips once elapsed exceeds the ceiling, prompting the UI rather than
    silently logging a weekend (ADR-0185 §2).
    """

    task_short_id = serializers.CharField(source="task.short_id", read_only=True)
    # #3888: the citable ``PLAT-T-10`` form the timer chip shows.
    task_qualified_id = serializers.SerializerMethodField()
    task_name = serializers.CharField(source="task.name", read_only=True)
    project = serializers.UUIDField(source="task.project_id", read_only=True)
    elapsed_seconds = serializers.SerializerMethodField()
    stale = serializers.SerializerMethodField()

    class Meta:
        model = ActiveTimer
        fields = [
            "id",
            "task",
            "task_short_id",
            "task_qualified_id",
            "task_name",
            "project",
            "started_at",
            "elapsed_seconds",
            "note",
            "stale",
        ]

    def get_task_qualified_id(self, obj: ActiveTimer) -> str:
        """The task's citable reference (#3888). Never null: ``ActiveTimer.task`` is required.

        Reads ``task.project.code``; the views ``select_related("task__project")``.
        """
        from trueppm_api.apps.projects.models import format_qualified_task_ref

        return format_qualified_task_ref(obj.task)

    def get_elapsed_seconds(self, obj: ActiveTimer) -> int:
        return int((timezone.now() - obj.started_at).total_seconds())

    def get_stale(self, obj: ActiveTimer) -> bool:
        return self.get_elapsed_seconds(obj) > _timer_max_minutes() * 60


class TimerStartSerializer(serializers.Serializer):  # type: ignore[type-arg]
    """Validate the ``POST /me/timer/start`` body (ADR-0185 §4).

    Only ``task`` (uuid) and an optional ``note`` are accepted. Task resolution,
    membership scoping (404), and the ``can_log_time`` role gate (403) are enforced in
    the view against a membership-scoped queryset so existence is never leaked.
    """

    task = serializers.UUIDField()
    note = serializers.CharField(required=False, allow_blank=True, max_length=500, default="")
