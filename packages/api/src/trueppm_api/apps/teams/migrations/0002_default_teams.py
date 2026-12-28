"""Data migration: create one default Team per existing project and mirror
ProjectMembership rows onto it (ADR-0078 §C).

One-way and idempotent (conflicting rows are skipped) so a re-run is a no-op. Forward
only: the reverse is RunPython.noop because dropping migration-created teams
would also strand any facets assigned afterward.
"""

from __future__ import annotations

from django.db import migrations

# Imported under its own name: the squash resolves
# ``_original("teams", "0002_default_teams", "create_default_teams")``.
from trueppm_api.apps.teams.backfill import create_default_teams


class Migration(migrations.Migration):
    dependencies = [
        ("teams", "0001_initial"),
        ("access", "0001_initial"),
    ]

    operations = [
        migrations.RunPython(create_default_teams, migrations.RunPython.noop, elidable=True),
    ]
