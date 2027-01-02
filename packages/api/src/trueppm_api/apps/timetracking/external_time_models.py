"""Tables for time a person logged in another system (ADR-1813 §1).

Kept apart from :class:`TimeEntry` on purpose. Project cost, exports and offline sync read
time entries, and none of them may see these hours: one person's private switch must not
move a project's numbers. Only the modules listed in
``test_only_listed_modules_read_these_tables`` may read these tables.
"""

from __future__ import annotations

import uuid
from typing import ClassVar

from django.conf import settings
from django.db import models


class ExternalTimeEntry(models.Model):
    """The live copy of one worklog: what the other system said when it was last read.

    Private to ``user``. ``minutes`` is kept as the source states it, and one worklog can be
    longer than a day, so the daily limit of a time entry does not apply. ``title`` was
    written by other people: it is never given to a reviewer or an agent.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    user = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.CASCADE, related_name="external_time_entries"
    )
    source = models.CharField(max_length=32)
    external_id = models.CharField(max_length=64)
    issue_key = models.CharField(max_length=100)
    title = models.CharField(max_length=255, blank=True, default="")
    # Longer than the connection's address (512) plus the path and the key.
    url = models.CharField(max_length=700, blank=True, default="")
    started_at = models.DateTimeField()
    # The day it shows on in the source, in the time zone of the person's profile there.
    entry_date = models.DateField()
    minutes = models.PositiveIntegerField()
    task = models.ForeignKey(
        "projects.Task", on_delete=models.SET_NULL, null=True, blank=True, related_name="+"
    )
    fetched_at = models.DateTimeField()
    # The project of the last match, kept when the match is lost. A plain id so that a purge
    # cannot blank it. It only decides what an agent may read.
    matched_project_id = models.UUIDField(null=True, blank=True, editable=False)

    class Meta:
        db_table = "timetracking_external_time_entry"
        constraints: ClassVar[list[models.BaseConstraint]] = [
            models.UniqueConstraint(
                fields=["user", "source", "external_id"], name="uniq_external_time_entry"
            ),
        ]
        indexes: ClassVar[list[models.Index]] = [
            models.Index(fields=["user", "entry_date"], name="exttime_user_date_idx")
        ]

    def __str__(self) -> str:
        return f"ExternalTimeEntry({self.user_id}, {self.source}, {self.minutes}m)"


class ExternalTimeState(models.Model):
    """Whether a person has a source's time read, and how fresh the copy is.

    The row outlives the option, so that "turned off" can be told from "never turned on".
    ``enabled_at`` is null while it is off. It moves to now when the copy starts again from
    nothing (turned back on, or another account): a week submitted before it was submitted
    against a copy that no longer exists, and is not compared with the new one.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    user = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.CASCADE, related_name="external_time_states"
    )
    source = models.CharField(max_length=32)
    enabled_at = models.DateTimeField(null=True, blank=True)
    account_ref = models.CharField(max_length=255, blank=True, default="")
    time_zone = models.CharField(max_length=64, blank=True, default="")
    as_of = models.DateTimeField(null=True, blank=True)
    # How the last read ended, an open list. Blank before the first read.
    status = models.CharField(max_length=32, blank=True, default="")
    skipped_issues = models.PositiveIntegerField(default=0)
    # Issue key to the ids of the projects it was last matched to. Outlives the live copy and
    # the switch: once a purge has taken the link, nothing else can say that time on the issue
    # belongs to a project closed to agents. Never shown to anyone.
    matched_projects = models.JSONField(default=dict, blank=True, editable=False)

    class Meta:
        db_table = "timetracking_external_time_state"
        constraints: ClassVar[list[models.BaseConstraint]] = [
            models.UniqueConstraint(fields=["user", "source"], name="uniq_external_time_state"),
        ]

    def __str__(self) -> str:
        return f"ExternalTimeState({self.user_id}, {self.source})"


class SubmittedExternalTime(models.Model):
    """The hours from another system that a submitted week contains, one row per issue and day.

    Written when the week is submitted and not changed by anything the source does later, so
    that what a reviewer approves stays what was approved. Holds no title: a reviewer may
    not have access to the issue. ``project`` is kept beside ``task`` so that the hours stay
    on the project when the task is deleted.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    submission = models.ForeignKey(
        "timetracking.TimesheetSubmission",
        on_delete=models.CASCADE,
        related_name="external_time",
    )
    source = models.CharField(max_length=32)
    issue_key = models.CharField(max_length=100)
    entry_date = models.DateField()
    minutes = models.PositiveIntegerField()
    task = models.ForeignKey(
        "projects.Task", on_delete=models.SET_NULL, null=True, blank=True, related_name="+"
    )
    project = models.ForeignKey(
        "projects.Project", on_delete=models.SET_NULL, null=True, blank=True, related_name="+"
    )
    # As on the live copy: ``project`` is blanked by a purge, and this is not.
    matched_project_id = models.UUIDField(null=True, blank=True, editable=False)

    class Meta:
        db_table = "timetracking_submitted_external_time"
        constraints: ClassVar[list[models.BaseConstraint]] = [
            models.UniqueConstraint(
                fields=["submission", "source", "issue_key", "entry_date"],
                name="uniq_submitted_external_time",
            ),
        ]

    def __str__(self) -> str:
        return f"SubmittedExternalTime({self.submission_id}, {self.entry_date}, {self.minutes}m)"
