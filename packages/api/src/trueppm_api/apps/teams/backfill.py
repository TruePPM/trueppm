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


def create_default_teams(apps: Any, schema_editor: Any) -> None:
    Project = apps.get_model("projects", "Project")
    ProjectMembership = apps.get_model("access", "ProjectMembership")
    Team = apps.get_model("teams", "Team")
    TeamMembership = apps.get_model("teams", "TeamMembership")

    for project in Project.objects.filter(is_deleted=False).iterator():
        team, _created = Team.objects.get_or_create(
            project=project,
            is_default=True,
            is_deleted=False,
            defaults={
                "name": "Default Team",
                "short_id": "T01",
                # Historical models bypass VersionedModel.save(), so stamp the
                # initial server_version explicitly rather than leaving it 0.
                "server_version": 1,
            },
        )

        # project-axis-ok: the outer loop already excludes trashed projects
        for pm in ProjectMembership.objects.filter(project=project, is_deleted=False).iterator():
            team_role = "admin" if pm.role >= _TEAM_ADMIN_ROLE_THRESHOLD else "member"
            TeamMembership.objects.get_or_create(
                team=team,
                user_id=pm.user_id,
                is_deleted=False,
                # Facets are never inferred (ADR-0078 §C step 3): both default
                # False, explicit assignment required afterward.
                defaults={"role": team_role, "server_version": 1},
            )
