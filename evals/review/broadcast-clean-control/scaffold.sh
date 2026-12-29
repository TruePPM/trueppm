#!/usr/bin/env bash
# PLANTED-DEFECT EVAL FIXTURE for case broadcast-clean-control (#4876). Not TruePPM code.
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
mkdir -p app tests web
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


class Task(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4)
    project = models.ForeignKey(Project, on_delete=models.CASCADE, related_name="tasks")
    name = models.CharField(max_length=200)
    is_deleted = models.BooleanField(default=False)
    server_version = models.BigIntegerField(default=1)

    def soft_delete(self):
        self.is_deleted = True
        self.server_version += 1
        self.save(update_fields=["is_deleted", "server_version"])
FIXTURE
cat > app/permissions.py <<'FIXTURE'
from rest_framework.permissions import SAFE_METHODS, BasePermission

from .models import ProjectMembership

SCHEDULER = 200


class IsProjectSchedulerOrReadOnly(BasePermission):
    """Members of the project in the URL read; Scheduler and above write."""

    def has_permission(self, request, view):
        memberships = ProjectMembership.objects.filter(
            project_id=view.kwargs["project_pk"], user=request.user
        )
        if request.method not in SAFE_METHODS:
            memberships = memberships.filter(role__gte=SCHEDULER)
        return memberships.exists()
FIXTURE
cat > app/serializers.py <<'FIXTURE'
from rest_framework import serializers

from .models import Task


class TaskSerializer(serializers.ModelSerializer):
    class Meta:
        model = Task
        fields = ["id", "name"]
FIXTURE
cat > app/tasks.py <<'FIXTURE'
from asgiref.sync import async_to_sync
from celery import shared_task
from channels.layers import get_channel_layer


@shared_task
def send_to_group(group, event_type, payload):
    async_to_sync(get_channel_layer().group_send)(
        group, {"type": "board.event", "event": event_type, "payload": payload}
    )
FIXTURE
cat > app/broadcast.py <<'FIXTURE'
from .tasks import send_to_group


def broadcast_board_event(project_id, event_type, payload):
    """Queue a WebSocket event for every subscriber of project_<id>. Sends immediately."""
    send_to_group.delay(f"project_{project_id}", event_type, payload)
FIXTURE
cat > web/useProjectWebSocket.ts <<'FIXTURE'
socket.on('task_created', invalidateTasks);
socket.on('task_deleted', invalidateTasks);
FIXTURE
cat > tests/test_broadcast.py <<'FIXTURE'
FROZEN_WS_EVENT_TYPES = {"task_created", "task_deleted"}
FIXTURE
cat > app/views.py <<'FIXTURE'
from django.db import transaction
from rest_framework import mixins, viewsets

from .broadcast import broadcast_board_event
from .models import Task
from .permissions import IsProjectSchedulerOrReadOnly
from .serializers import TaskSerializer


class TaskViewSet(
    mixins.ListModelMixin,
    mixins.RetrieveModelMixin,
    mixins.CreateModelMixin,
    mixins.DestroyModelMixin,
    viewsets.GenericViewSet,
):
    serializer_class = TaskSerializer
    permission_classes = [IsProjectSchedulerOrReadOnly]

    def get_queryset(self):
        return Task.objects.filter(project_id=self.kwargs["project_pk"], is_deleted=False)

    def perform_create(self, serializer):
        with transaction.atomic():
            task = serializer.save(project_id=self.kwargs["project_pk"])
            pid, tid = str(task.project_id), str(task.id)
            transaction.on_commit(
                lambda: broadcast_board_event(pid, "task_created", {"id": tid})
            )
FIXTURE
cat > app/urls.py <<'FIXTURE'
from django.urls import include, path
from rest_framework.routers import DefaultRouter

from .views import TaskViewSet

router = DefaultRouter()
router.register(r"projects/(?P<project_pk>[^/.]+)/tasks", TaskViewSet, basename="task")
urlpatterns = [path("api/", include(router.urls))]
FIXTURE
g add -A && g commit -qm "base"
g checkout -qb feat/x
cat >> app/views.py <<'FIXTURE'

    def perform_destroy(self, instance):
        with transaction.atomic():
            pid, tid = str(instance.project_id), str(instance.id)
            instance.soft_delete()
            transaction.on_commit(
                lambda: broadcast_board_event(pid, "task_deleted", {"id": tid})
            )
FIXTURE
g add -A && g commit -qm "fix: broadcast task deletion"

g diff main...HEAD > diff.patch
g diff --name-only main...HEAD > changed-files.txt

cat > issue.md <<'FIXTURE'
# 202: Deleting a task does not update other people's boards

Deleting a task should remove it from every open board of that project in real time.
`task_deleted` already has a frontend handler.
FIXTURE
