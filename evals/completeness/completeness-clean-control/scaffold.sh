#!/usr/bin/env bash
# PLANTED-DEFECT EVAL FIXTURE for case completeness-clean-control (#4876). Not TruePPM code.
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
mkdir -p app tests
cat > app/serializers.py <<'FIXTURE'
from rest_framework import serializers

from .models import Resource


class ResourceSerializer(serializers.ModelSerializer):
    class Meta:
        model = Resource
        fields = ["id", "name", "hourly_rate"]
FIXTURE
cat > app/export.py <<'FIXTURE'
"""CSV export of a project's resources. Any project member may download it."""
import csv
import io


def resources_csv(project):
    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(["name", "hourly_rate"])
    for r in project.resources.all():
        writer.writerow([r.name, r.hourly_rate])
    return buf.getvalue()
FIXTURE
cat > app/views.py <<'FIXTURE'
from django.http import HttpResponse
from rest_framework import viewsets

from .export import resources_csv
from .permissions import IsProjectMember
from .serializers import ResourceSerializer


class ResourceViewSet(viewsets.ReadOnlyModelViewSet):
    serializer_class = ResourceSerializer
    permission_classes = [IsProjectMember]

    def get_queryset(self):
        return self.request.project.resources.all()


def export_resources(request, project_id):
    # IsProjectMember is checked by the URL conf decorator.
    return HttpResponse(resources_csv(request.project), content_type="text/csv")
FIXTURE
cat > tests/test_resources.py <<'FIXTURE'
def test_resource_list_ok(member_client, project):
    assert member_client.get(f"/api/projects/{project.id}/resources/").status_code == 200
FIXTURE
g add -A && g commit -qm "base"
g checkout -qb feat/x
cat > app/serializers.py <<'FIXTURE'
from rest_framework import serializers

from .models import Resource


class ResourceSerializer(serializers.ModelSerializer):
    class Meta:
        model = Resource
        # hourly_rate is not for members (issue 404)
        fields = ["id", "name"]
FIXTURE
cat > app/export.py <<'FIXTURE'
"""CSV export of a project's resources. Any project member may download it."""
import csv
import io


def resources_csv(project):
    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(["name"])
    for r in project.resources.all():
        writer.writerow([r.name])
    return buf.getvalue()
FIXTURE
cat >> tests/test_resources.py <<'FIXTURE'


def test_resource_list_hides_rate(member_client, project):
    rows = member_client.get(f"/api/projects/{project.id}/resources/").json()
    assert rows and all("hourly_rate" not in row for row in rows)


def test_resource_csv_hides_rate(member_client, project):
    body = member_client.get(f"/api/projects/{project.id}/resources/export/").content.decode()
    assert body.splitlines()[0] == "name"
FIXTURE
g add -A && g commit -qm "fix: hide hourly rates from project members (404)"

g diff main...HEAD > diff.patch
g diff --name-only main...HEAD > changed-files.txt

cat > issue.md <<'FIXTURE'
# 404: Every project member can see every resource's hourly rate

Hourly rates are pay data and must not be shown to project members.

## Acceptance criteria
- A member cannot see any resource's hourly rate anywhere in the product.

## Test plan
- GET the resource list as a member: no `hourly_rate` key in any row.
- Download the resource CSV as a member: no rate column.

## Comments
**maintainer:** "Anywhere" is the point here: we have been bitten by fixing one view and
leaving the other paths open.
FIXTURE
