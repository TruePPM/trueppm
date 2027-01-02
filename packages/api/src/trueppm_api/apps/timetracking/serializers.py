"""Serializers for the time-tracking REST surface (ADR-0185 §4)."""

from __future__ import annotations

from collections.abc import Iterable
from datetime import date, timedelta
from typing import Any
from uuid import UUID

from django.conf import settings
from django.utils import timezone
from drf_spectacular.utils import extend_schema_field, extend_schema_serializer
from rest_framework import serializers

from trueppm_api.apps.timetracking.changes import is_after_first_submit
from trueppm_api.apps.timetracking.models import (
    NON_PROJECT_CATEGORIES,
    ActiveTimer,
    TimeEntry,
    TimeEntryCategory,
    TimeEntryChange,
    TimeEntryChangeKind,
    TimeEntryWriter,
)


def _backdate_window_days() -> int:
    """Manual-entry backdate window (settings ``TIMETRACKING_BACKDATE_DAYS``, default 60)."""
    return int(getattr(settings, "TIMETRACKING_BACKDATE_DAYS", 60))


def _timer_max_minutes() -> int:
    return int(getattr(settings, "TIMETRACKING_TIMER_MAX_MINUTES", 600))


def first_steps(entries: Iterable[TimeEntry]) -> dict[UUID, TimeEntryChange]:
    """The earliest history step of each edited entry, by entry id, in one query.

    Its old side is what the entry was first saved with. Entries never edited cost nothing.
    """
    edited = [entry.pk for entry in entries if entry.edited_at is not None]
    if not edited:
        return {}
    steps = (
        TimeEntryChange.objects.filter(entry_id__in=edited)
        .order_by("entry_id", "entry_version")
        .distinct("entry_id")
    )
    return {step.entry_id: step for step in steps}


class TimeEntryOriginalSerializer(serializers.Serializer[Any]):
    """What an edited entry was first saved with (ADR-1810 §3). Describes the schema only."""

    minutes = serializers.IntegerField()
    entry_date = serializers.DateField()
    note = serializers.CharField(allow_blank=True)
    note_withheld = serializers.BooleanField(
        help_text=(
            "True when the original note was left out because the reader is an agent token "
            "and the entry is, or was, not project work."
        )
    )


class EntryProvenanceSerializer(serializers.ModelSerializer[TimeEntry]):
    """Who wrote an entry, and what it first said if it was edited (ADR-1810 §3).

    A subclass lists these fields in ``Meta.fields`` one by one: ``pii-exposure-check``
    reads a list it cannot evaluate as "every model field", the user ids included.

    For the entry's owner only, which is who every subclass serves. With
    ``withhold_personal_notes`` in the context (an agent token's read) the token's name is
    null, and both notes are withheld by :meth:`_notes_withheld`. Such a read also puts
    ``personal_entries`` there, the listed entries that were once not project work.
    """

    edited_at = serializers.DateTimeField(
        read_only=True,
        allow_null=True,
        help_text="When the entry was last edited. Null if it never was.",
    )
    written_by = serializers.ChoiceField(
        choices=TimeEntryWriter.choices,
        read_only=True,
        allow_null=True,
        help_text="Who created the entry. Null on entries from before this was recorded.",
    )
    written_by_token_name = serializers.SerializerMethodField(
        help_text=(
            "The name the API token had when it created the entry. Null for any other "
            "writer, and always null when an agent token is reading."
        )
    )
    original = serializers.SerializerMethodField(
        help_text="What the entry was first saved with. Null if it was never edited."
    )
    # The ignore: a field named like a ``Field`` attribute. DRF moves declared fields off the
    # class, so the serializer's own ``read_only`` flag is untouched.
    read_only = serializers.SerializerMethodField(  # type: ignore[assignment]
        help_text="True on a row that cannot be edited or deleted here."
    )

    def get_written_by_token_name(self, obj: TimeEntry) -> str | None:
        if self.context.get("withhold_personal_notes"):
            return None
        return obj.written_by_token_name or None

    @extend_schema_field(TimeEntryOriginalSerializer(allow_null=True))
    def get_original(self, obj: TimeEntry) -> dict[str, Any] | None:
        """The old side of the entry's first step, or null."""
        step = self._first_step(obj)
        if step is None:
            return None
        withheld = bool(step.old_note) and self._notes_withheld(obj)
        return {
            "minutes": step.old_minutes,
            "entry_date": step.old_date.isoformat(),
            "note": "" if withheld else step.old_note,
            "note_withheld": withheld,
        }

    def get_read_only(self, obj: TimeEntry) -> bool:
        """Every row of this table is the owner's to edit."""
        return False

    def _notes_withheld(self, obj: TimeEntry) -> bool:
        """Whether this reader gets no note of ``obj``: an agent, and personal time.

        PTO notes carry health detail (ADR-1495 §4), and an agent may repeat what it reads.
        An entry that is, **or ever was**, not project work counts: moving it to project
        work leaves the note it was written with. Tested as "not project work" so that a
        category added later is withheld until someone decides otherwise.
        """
        if not self.context.get("withhold_personal_notes"):
            return False
        return obj.category != TimeEntryCategory.TASK or obj.pk in self.context["personal_entries"]

    def _first_step(self, obj: TimeEntry) -> TimeEntryChange | None:
        """``obj``'s first step, read for the whole list at once when there is one."""
        if obj.edited_at is None:
            return None
        if not isinstance(self.parent, serializers.ListSerializer):
            # Never kept: one serializer renders an entry before and after an edit.
            return first_steps([obj]).get(obj.pk)
        if not hasattr(self, "_list_steps"):
            self._list_steps = first_steps(self.parent.instance or [])
        return self._list_steps.get(obj.pk)


_SOURCE_HELP = "Where the time came from. An open list: expect values not named here."


class TimeEntrySerializer(EntryProvenanceSerializer):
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
            "edited_at",
            "written_by",
            "written_by_token_name",
            "original",
            "read_only",
        ]
        read_only_fields = [
            "id",
            "task",
            "user",
            "source",
            "server_version",
            "created_at",
        ]
        extra_kwargs = {"source": {"help_text": _SOURCE_HELP}}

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


@extend_schema_serializer(component_name="TimeEntry")
class TimeEntryCreateSerializer(TimeEntrySerializer):
    """The body of a create that may carry its own ``id`` (ADR-1810 §5).

    Checks the **shape** only. Whether the date is still inside the logging window is asked
    after the id is looked up (:meth:`check_date_window`), so a repeat that arrives late
    gets its entry instead of a refusal.
    """

    id = serializers.UUIDField(
        required=False,
        help_text=(
            "Optional id for the new entry, made by the client. Sending the same id and "
            "body again returns the saved entry with 200 instead of logging it twice."
        ),
    )

    class Meta(TimeEntrySerializer.Meta):
        pass

    def validate_entry_date(self, value: date) -> date:
        return value

    def check_date_window(self) -> None:
        """Refuse a date outside the logging window, as a field error."""
        value = self.validated_data.get("entry_date")
        if value is None:
            return
        try:
            super().validate_entry_date(value)
        except serializers.ValidationError as exc:
            raise serializers.ValidationError({"entry_date": exc.detail}) from exc


class ExternalTimeRowSerializer(serializers.Serializer[Any]):
    """Where a read-only row of the week comes from. Describes the schema only."""

    key = serializers.CharField(help_text="The issue the time was logged on, such as `MT-118`.")
    title = serializers.CharField(
        allow_blank=True,
        help_text=(
            "The issue's title, which other people wrote. Empty when withheld, and in a "
            "submitted week once the issue is no longer in the copy read from the source."
        ),
    )
    title_withheld = serializers.BooleanField(
        help_text="True when the title was left out because the reader is an agent token."
    )
    url = serializers.CharField(allow_blank=True, help_text="Link to the issue. May be empty.")


class ExternalTimeSummarySerializer(serializers.Serializer[Any]):
    """The state of time read from another system. Describes the schema only."""

    # The ignore: a field named like a ``Field`` attribute, as ``read_only`` above.
    source = serializers.CharField(  # type: ignore[assignment]
        help_text="`jira`. An open list."
    )
    enabled = serializers.BooleanField(
        help_text=(
            "Whether reading is on. When it is off, only submitted and approved weeks still "
            "have rows from the source."
        )
    )
    status = serializers.CharField(
        allow_null=True,
        help_text=(
            "How the last read ended: `ok`, `partial`, `rate_limited`, `auth_failed`, "
            "`unavailable` or `tracking_off`. An open list. Null while reading is off and "
            "before the first read."
        ),
    )
    as_of = serializers.DateTimeField(
        allow_null=True, help_text="When the copy was last brought up to date. Null if never."
    )
    skipped_issues = serializers.IntegerField(
        help_text="Issues whose time the last read could not get."
    )
    range_minutes = serializers.IntegerField(
        help_text="Minutes from the source in the range. The totals already include them."
    )
    changed_since_submit = serializers.BooleanField(
        help_text=(
            "True when the source now differs from a submitted or approved week in the range. "
            "The week keeps the hours that were submitted."
        )
    )


class DoubleCountedSerializer(serializers.Serializer[Any]):
    """One task and day with time both here and in the source. Describes the schema only."""

    task = serializers.UUIDField()
    entry_date = serializers.DateField()
    entries = serializers.ListField(
        child=serializers.UUIDField(), help_text="The time entries here, which can be deleted."
    )
    entry_minutes = serializers.IntegerField()
    external_minutes = serializers.IntegerField()


class TimeEntryWeeklySerializer(EntryProvenanceSerializer):
    """Enriched read serializer for the weekly cross-project grid (ADR-0185 §4).

    Carries the task and project labels the grid renders so the client needs no second
    round-trip. The viewset ``select_related("task", "task__project")``, so these nested
    reads add no per-row query (N+1-safe — asserted by ``assertNumQueries``).

    With ``withhold_personal_notes`` in the context (an agent token's read), the note on
    any entry that is, or ever was, not project work is blanked and ``note_withheld`` is set.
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
    # Declared without the daily limit of an entry: a worklog read from Jira can exceed it.
    minutes = serializers.IntegerField(read_only=True)
    # Not read-only, so the schema leaves it optional; no model attribute backs it, so
    # DRF skips it and only ``to_representation`` ever sets it.
    note_withheld = serializers.BooleanField(
        required=False,
        help_text=(
            "Agent tokens only: true when this entry has a note that was left out because "
            "it is, or was, PTO, admin or training time. Otherwise absent."
        ),
    )

    external = serializers.SerializerMethodField(
        help_text=(
            "On a row read from another system (`source` is `jira`): the issue it was logged "
            "on. Such a row has `read_only: true`, no task when the issue matches none, and "
            "can be longer than a day. Null on a time entry."
        )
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
            "edited_at",
            "written_by",
            "written_by_token_name",
            "original",
            "read_only",
            "external",
        ]
        extra_kwargs = {"source": {"help_text": _SOURCE_HELP}}

    @extend_schema_field(ExternalTimeRowSerializer(allow_null=True))
    def get_external(self, obj: TimeEntry) -> None:
        """Always null here: ``external_time.ExternalRow`` renders the rows that have one."""
        return None

    def to_representation(self, instance: TimeEntry) -> dict[str, Any]:
        """Blank a personal note, whether or not the entry has a task, and say so."""
        data = super().to_representation(instance)
        if data["note"] and self._notes_withheld(instance):
            data["note"] = ""
            data["note_withheld"] = True
        return data

    def get_task_qualified_id(self, obj: TimeEntry) -> str | None:
        """The task's citable reference, or null on a non-project entry (#3888).

        Reads ``task.project.code``; the viewset ``select_related("task__project")``.
        """
        from trueppm_api.apps.projects.models import format_qualified_task_ref

        return format_qualified_task_ref(obj.task) if obj.task_id else None


class TimeEntryChangeSideSerializer(serializers.Serializer[Any]):
    """What an entry said on one side of a change. Describes the schema only."""

    minutes = serializers.IntegerField()
    entry_date = serializers.DateField()
    note = serializers.CharField(
        allow_blank=True, allow_null=True, help_text="Null only when `note_withheld` is true."
    )
    category = serializers.ChoiceField(choices=TimeEntryCategory.choices)


class TimeEntryChangeSerializer(serializers.Serializer[Any]):
    """One change to a time entry of the caller's own: an edit or a deletion.

    The view puts three things in the context, each read once for the whole list:
    ``first_submissions`` (week to first submission), ``for_agent``, and for an agent token
    ``personal_entries``, the entries whose notes it is not given.
    """

    id = serializers.UUIDField()
    entry = serializers.UUIDField(source="entry_id")
    kind = serializers.ChoiceField(choices=TimeEntryChangeKind.choices)
    at = serializers.DateTimeField(source="created_at")
    task = serializers.UUIDField(source="task_id", allow_null=True)
    project = serializers.UUIDField(source="project_id", allow_null=True)
    old = serializers.SerializerMethodField(help_text="The entry before the change.")
    new = serializers.SerializerMethodField(
        help_text="The entry after the change. Null if it was deleted."
    )
    written_by = serializers.ChoiceField(
        choices=TimeEntryWriter.choices, help_text="Who made the change."
    )
    token_name = serializers.SerializerMethodField(
        help_text=(
            "The name the API token had when it made the change. Null for any other writer, "
            "and always null when an agent token is reading."
        )
    )
    after_first_submit = serializers.SerializerMethodField(
        help_text=(
            "True when the change was made after a week it touches was first submitted. "
            "Your reviewer can see only these."
        )
    )
    note_withheld = serializers.SerializerMethodField(
        help_text=(
            "True when both notes were left out because the reader is an agent token and the "
            "entry is, or was, not project work. It does not say whether there was a note."
        )
    )

    @extend_schema_field(TimeEntryChangeSideSerializer)
    def get_old(self, obj: TimeEntryChange) -> dict[str, Any]:
        return {
            "minutes": obj.old_minutes,
            "entry_date": obj.old_date.isoformat(),
            "note": None if self.get_note_withheld(obj) else obj.old_note,
            "category": obj.old_category,
        }

    @extend_schema_field(TimeEntryChangeSideSerializer(allow_null=True))
    def get_new(self, obj: TimeEntryChange) -> dict[str, Any] | None:
        if obj.kind == TimeEntryChangeKind.DELETED or obj.new_date is None:
            return None
        return {
            "minutes": obj.new_minutes,
            "entry_date": obj.new_date.isoformat(),
            "note": None if self.get_note_withheld(obj) else obj.new_note,
            "category": obj.new_category,
        }

    def get_token_name(self, obj: TimeEntryChange) -> str | None:
        return None if self.context["for_agent"] else obj.token_name or None

    def get_after_first_submit(self, obj: TimeEntryChange) -> bool:
        return is_after_first_submit(obj, self.context["first_submissions"])

    def get_note_withheld(self, obj: TimeEntryChange) -> bool:
        return bool(self.context["for_agent"]) and obj.entry_id in self.context["personal_entries"]


class RecentTaskSerializer(serializers.Serializer[Any]):
    """A task the caller logged to lately and still can. Describes the schema only."""

    task = serializers.UUIDField()
    name = serializers.CharField()
    ref = serializers.CharField(help_text="The task's citable reference, such as `PLAT-T-10`.")
    project = serializers.UUIDField()
    project_name = serializers.CharField()
    last_minutes = serializers.IntegerField()
    last_entry_date = serializers.DateField()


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
