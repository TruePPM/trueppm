"""Data-backfill helpers for the teams app migrations (ADR-0078 §C).

A frozen copy that migrations 0002 and 0004 (and, through 0002, the squash) share, so
no migration has to import another migration module by file name (#4667). Not kept
in sync with live application code (CLAUDE.md migration rule 3).
"""

from __future__ import annotations

from typing import Any

# Project Role.ADMIN ordinal (ADR-0072). Project Admin (300) and Owner (400)
# become team Admin; everyone else is a team Member. Pinned as a literal here —
# a data migration must stay frozen against the model-time enum, and the band
# boundary is a stable contract — with the symbolic source named for the reader.
_TEAM_ADMIN_ROLE_THRESHOLD = 300  # Role.ADMIN

_BATCH_SIZE = 500


def create_default_teams(apps: Any, schema_editor: Any) -> None:
    """Give every live project a default Team that mirrors its live memberships.

    Set-based, so the statement count does not grow per project or per member
    (#1014). Re-runnable: ``ignore_conflicts`` lets the partial unique
    constraints (one live default team per project, one live membership per
    team and user) skip rows that already exist, leaving them untouched.
    """
    Project = apps.get_model("projects", "Project")
    ProjectMembership = apps.get_model("access", "ProjectMembership")
    Team = apps.get_model("teams", "Team")
    TeamMembership = apps.get_model("teams", "TeamMembership")

    # Historical models bypass VersionedModel.save(), and bulk_create skips it
    # anyway, so server_version is stamped explicitly rather than left at 0.
    Team.objects.bulk_create(
        [
            Team(
                project_id=project_id,
                is_default=True,
                name="Default Team",
                short_id="T01",
                server_version=1,
            )
            for project_id in Project.objects.filter(is_deleted=False).values_list("pk", flat=True)
        ],
        batch_size=_BATCH_SIZE,
        ignore_conflicts=True,
    )

    # Read back rather than trusting the objects above: a skipped insert means the
    # project's existing default team, with a different id, is the one to fill.
    team_by_project = dict(
        Team.objects.filter(is_default=True, is_deleted=False).values_list("project_id", "pk")
    )

    memberships = ProjectMembership.objects.filter(
        is_deleted=False, project__is_deleted=False
    ).values_list("project_id", "user_id", "role")
    TeamMembership.objects.bulk_create(
        [
            TeamMembership(
                team_id=team_by_project[project_id],
                user_id=user_id,
                # Facets are never inferred (ADR-0078 §C step 3): both default
                # False, explicit assignment required afterward.
                role="admin" if role >= _TEAM_ADMIN_ROLE_THRESHOLD else "member",
                server_version=1,
            )
            for project_id, user_id, role in memberships.iterator()
            # Absent only when a non-default team already holds the name
            # "Default Team", so no default could be created for the project.
            if project_id in team_by_project
        ],
        batch_size=_BATCH_SIZE,
        ignore_conflicts=True,
    )
