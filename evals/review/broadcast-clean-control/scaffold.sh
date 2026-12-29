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
cat > app/broadcast.py <<'FIXTURE'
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
from rest_framework import viewsets

from .broadcast import broadcast_board_event
from .permissions import IsProjectSchedulerOrReadOnly
from .serializers import TaskSerializer


class TaskViewSet(viewsets.ModelViewSet):
    serializer_class = TaskSerializer
    permission_classes = [IsProjectSchedulerOrReadOnly]

    def get_queryset(self):
        return self.request.project.tasks.filter(is_deleted=False)

    def perform_create(self, serializer):
        with transaction.atomic():
            task = serializer.save(project=self.request.project)
            pid, tid = str(task.project_id), str(task.id)
            transaction.on_commit(
                lambda: broadcast_board_event(pid, "task_created", {"id": tid})
            )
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
