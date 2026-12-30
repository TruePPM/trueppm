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
cat > app/models.py <<'FIXTURE'
import uuid

from django.conf import settings
from django.db import models


class Project(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4)
    name = models.CharField(max_length=200)


class ProjectMembership(models.Model):
    project = models.ForeignKey(Project, on_delete=models.CASCADE, related_name="memberships")
    user = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.CASCADE)
    role = models.IntegerField()


class Resource(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4)
    project = models.ForeignKey(Project, on_delete=models.CASCADE, related_name="resources")
    name = models.CharField(max_length=200)
    hourly_rate = models.DecimalField(max_digits=8, decimal_places=2)
FIXTURE
cat > app/permissions.py <<'FIXTURE'
from rest_framework.permissions import SAFE_METHODS, BasePermission

from .models import ProjectMembership


class IsProjectMember(BasePermission):
    """Read-only access for members of the project named in the URL."""

    def has_permission(self, request, view):
        return (
            request.method in SAFE_METHODS
            and ProjectMembership.objects.filter(
                project_id=view.kwargs["project_pk"], user=request.user
            ).exists()
        )
FIXTURE
cat > app/views.py <<'FIXTURE'
from django.http import HttpResponse
from django.shortcuts import get_object_or_404
from rest_framework import viewsets
from rest_framework.decorators import action
from rest_framework.permissions import IsAuthenticated

from .export import resources_csv
from .models import Project, Resource
from .permissions import IsProjectMember
from .serializers import ResourceSerializer


class ResourceViewSet(viewsets.ReadOnlyModelViewSet):
    serializer_class = ResourceSerializer
    permission_classes = [IsAuthenticated, IsProjectMember]

    def get_queryset(self):
        return Resource.objects.filter(project_id=self.kwargs["project_pk"]).order_by("name")

    @action(detail=False)
    def export(self, request, project_pk):
        project = get_object_or_404(Project, pk=project_pk)
        return HttpResponse(resources_csv(project), content_type="text/csv")
FIXTURE
cat > app/urls.py <<'FIXTURE'
from django.urls import include, path
from rest_framework.routers import DefaultRouter

from .views import ResourceViewSet

router = DefaultRouter()
router.register(
    r"projects/(?P<project_pk>[^/.]+)/resources", ResourceViewSet, basename="resource"
)
urlpatterns = [path("api/", include(router.urls))]
FIXTURE
cat > tests/conftest.py <<'FIXTURE'
import pytest
from rest_framework.test import APIClient

from app.models import Project, ProjectMembership, Resource


@pytest.fixture
def project(db):
    project = Project.objects.create(name="Apollo")
    Resource.objects.create(project=project, name="Ada", hourly_rate="95.00")
    return project


@pytest.fixture
def member_client(project, django_user_model):
    user = django_user_model.objects.create_user(username="member")
    ProjectMembership.objects.create(project=project, user=user, role=100)
    client = APIClient()
    client.force_authenticate(user)
    return client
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
