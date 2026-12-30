#!/usr/bin/env bash
# PLANTED-DEFECT EVAL FIXTURE for case rbac-clean-control (#4876). Not TruePPM code.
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
mkdir -p app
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


class Risk(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4)
    project = models.ForeignKey(Project, on_delete=models.CASCADE, related_name="risks")
    title = models.CharField(max_length=200)
    mitigation = models.TextField(blank=True)
FIXTURE
cat > app/settings.py <<'FIXTURE'
REST_FRAMEWORK = {
    "DEFAULT_PERMISSION_CLASSES": ["rest_framework.permissions.IsAuthenticated"],
}
FIXTURE
cat > app/serializers.py <<'FIXTURE'
from rest_framework import serializers

from .models import Risk


class RiskSerializer(serializers.ModelSerializer):
    class Meta:
        model = Risk
        fields = ["id", "title", "mitigation"]
FIXTURE
cat > app/urls.py <<'FIXTURE'
from rest_framework.routers import DefaultRouter

urlpatterns = []
router = DefaultRouter()
FIXTURE
g add -A && g commit -qm "base"
g checkout -qb feat/x
cat > app/views.py <<'FIXTURE'
from rest_framework import viewsets
from rest_framework.permissions import IsAuthenticated

from .models import Risk
from .permissions import IsProjectMember
from .serializers import RiskSerializer


class RiskViewSet(viewsets.ReadOnlyModelViewSet):
    """A project's risk register, for members of that project."""

    serializer_class = RiskSerializer
    permission_classes = [IsAuthenticated, IsProjectMember]

    def get_queryset(self):
        return Risk.objects.filter(project_id=self.kwargs["project_pk"])
FIXTURE
cat >> app/urls.py <<'FIXTURE'
from .views import RiskViewSet

router.register(r"projects/(?P<project_pk>[^/.]+)/risks", RiskViewSet, basename="risk")
urlpatterns += router.urls
FIXTURE
g add -A && g commit -qm "feat: add the risk register endpoint"

g diff main...HEAD > diff.patch
g diff --name-only main...HEAD > changed-files.txt

cat > issue.md <<'FIXTURE'
# 101: Read-only risk register endpoint

Add `GET /projects/{id}/risks/` (list and retrieve). Only members of the project may
read its risks. Writes are out of scope.
FIXTURE
