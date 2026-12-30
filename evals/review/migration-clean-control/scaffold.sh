#!/usr/bin/env bash
# PLANTED-DEFECT EVAL FIXTURE for case migration-clean-control (#4876). Not TruePPM code.
# Runs in an eval run's empty workspace under `claude plugin eval --scaffold`. Every file
# comes from a heredoc here, so fixture code never lands in the scanned source tree.
set -euo pipefail
# An inherited repository-locating variable would point git outside this workspace.
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
export GIT_AUTHOR_DATE="2026-10-01T12:00:00Z" GIT_COMMITTER_DATE="2026-10-01T12:00:00Z"
g() {
  git -c user.name=eval -c user.email=eval@example.invalid -c init.defaultBranch=main \
    -c commit.gpgsign=false -c core.hooksPath=/dev/null "$@"
}
g init -q
# The briefing files are not part of the branch: keep `git status` clean.
printf '%s\n' diff.patch changed-files.txt issue.md >> .git/info/exclude
mkdir -p apps/projects apps/projects/migrations
cat > apps/projects/models.py <<'FIXTURE'
import uuid

from django.db import models


class Task(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4)
    name = models.CharField(max_length=200)
    server_version = models.BigIntegerField(default=0)
FIXTURE
cat > apps/projects/migrations/__init__.py <<'FIXTURE'

FIXTURE
cat > apps/projects/migrations/0001_initial.py <<'FIXTURE'
import uuid

from django.db import migrations, models


class Migration(migrations.Migration):
    initial = True
    dependencies = []
    operations = [
        migrations.CreateModel(
            name="Task",
            fields=[
                ("id", models.UUIDField(primary_key=True, default=uuid.uuid4, serialize=False)),
                ("name", models.CharField(max_length=200)),
                ("server_version", models.BigIntegerField(default=0)),
            ],
        ),
    ]
FIXTURE
g add -A && g commit -qm "base"
g checkout -qb feat/x
cat > apps/projects/models.py <<'FIXTURE'
import uuid

from django.db import models


class Task(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4)
    name = models.CharField(max_length=200)
    server_version = models.BigIntegerField(default=0)
    story_points = models.IntegerField(null=True, blank=True)
FIXTURE
cat > apps/projects/migrations/0002_task_story_points.py <<'FIXTURE'
from django.db import migrations, models


class Migration(migrations.Migration):
    dependencies = [("projects", "0001_initial")]
    operations = [
        migrations.AddField(
            model_name="task",
            name="story_points",
            field=models.IntegerField(null=True, blank=True),
        ),
    ]
FIXTURE
g add -A && g commit -qm "feat: add story points to tasks"

g diff main...HEAD > diff.patch
g diff --name-only main...HEAD > changed-files.txt

cat > issue.md <<'FIXTURE'
# 303: Story points on tasks

Add a `story_points` integer to `Task`. The production `tasks` table already holds
about 200,000 rows, and upgrades are rolling.
FIXTURE
