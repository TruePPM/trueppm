"""Image cleaning on the two upload endpoints and the stored-file command."""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from io import StringIO
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.core.files.base import ContentFile
from django.core.files.storage import default_storage
from django.core.files.uploadedfile import SimpleUploadedFile
from django.core.management import CommandError, call_command
from django.db import transaction
from rest_framework.test import APIClient

from tests import image_samples as samples
from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.management.commands import strip_image_metadata
from trueppm_api.apps.projects.models import Calendar, Project, Task, TaskAttachment
from trueppm_api.apps.projects.throttles import TaskAttachmentUploadThrottle
from trueppm_api.apps.workspace.models import Workspace

pytestmark = pytest.mark.django_db

LOGO_URL = "/api/v1/workspace/logo/"

UPLOADS = {
    "image/jpeg": samples.jpeg_with_metadata(),
    "image/png": samples.png_with_metadata(),
    "image/webp": samples.webp_with_metadata(),
}


@pytest.fixture(autouse=True)
def _isolated(settings: Any, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    settings.MEDIA_ROOT = str(tmp_path)
    monkeypatch.setattr(TaskAttachmentUploadThrottle, "allow_request", lambda *_args: True)


@pytest.fixture
def admin() -> Any:
    return get_user_model().objects.create_user("img_admin", password="pw", is_superuser=True)


@pytest.fixture
def client(admin: Any) -> APIClient:
    api = APIClient()
    api.force_authenticate(admin)
    return api


@pytest.fixture
def task(admin: Any) -> Task:
    from datetime import date

    project = Project.objects.create(
        name="Images", start_date=date(2026, 1, 5), calendar=Calendar.objects.create(name="C")
    )
    ProjectMembership.objects.create(project=project, user=admin, role=Role.OWNER)
    return Task.objects.create(project=project, name="T", duration=1)


def _attachments_url(task: Task) -> str:
    return f"/api/v1/projects/{task.project_id}/tasks/{task.pk}/attachments/"


def _stored(name: str) -> bytes:
    with default_storage.open(name) as handle:
        data: bytes = handle.read()
    return data


def _has_metadata(data: bytes) -> bool:
    return any(marker in data for marker in samples.PRIVATE)


@pytest.mark.parametrize("mime", UPLOADS)
def test_attachment_is_stored_clean_and_reports_its_stored_size(
    client: APIClient, task: Task, mime: str
) -> None:
    upload = SimpleUploadedFile("holiday.jpg", UPLOADS[mime], content_type=mime)

    response = client.post(_attachments_url(task), {"file": upload}, format="multipart")

    assert response.status_code == 201, response.data
    attachment = TaskAttachment.objects.get(pk=response.data["id"])
    stored = _stored(attachment.file.name)
    assert not _has_metadata(stored)
    assert b"\x01\x12\x00\x03\x00\x00\x00\x01\x00\x06" in stored  # the orientation entry
    assert attachment.file_size == response.data["file_size"] == len(stored)
    assert attachment.file_mime == mime
    assert attachment.file_name == "holiday.jpg"


def test_attachment_larger_than_the_memory_threshold(
    client: APIClient, task: Task, settings: Any
) -> None:
    settings.FILE_UPLOAD_MAX_MEMORY_SIZE = 64
    upload = SimpleUploadedFile("big.jpg", UPLOADS["image/jpeg"], content_type="image/jpeg")
    response = client.post(_attachments_url(task), {"file": upload}, format="multipart")
    assert response.status_code == 201, response.data
    assert not _has_metadata(_stored(TaskAttachment.objects.get().file.name))


def test_incomplete_attachment_image_is_refused(client: APIClient, task: Task) -> None:
    upload = SimpleUploadedFile("cut.jpg", UPLOADS["image/jpeg"][:300], content_type="image/jpeg")
    response = client.post(_attachments_url(task), {"file": upload}, format="multipart")
    assert response.status_code == 400
    assert response.data["code"] == "attachment_image_unreadable"
    assert not TaskAttachment.objects.exists()


@pytest.mark.parametrize("mime", ["image/png", "image/webp"])
def test_logo_is_stored_and_served_clean(client: APIClient, mime: str) -> None:
    upload = SimpleUploadedFile("logo.png", UPLOADS[mime], content_type=mime)
    assert client.post(LOGO_URL, {"file": upload}, format="multipart").status_code == 200
    served = b"".join(APIClient().get(LOGO_URL).streaming_content)
    assert served == _stored(Workspace.load().logo.name)
    assert not _has_metadata(served)


def test_incomplete_logo_is_refused(client: APIClient) -> None:
    upload = SimpleUploadedFile("logo.png", samples.PNG[:60], content_type="image/png")
    response = client.post(LOGO_URL, {"file": upload}, format="multipart")
    assert response.status_code == 400
    assert "file" in response.data
    assert not Workspace.load().logo


# ---------------------------------------------------------------------------
# strip_image_metadata
# ---------------------------------------------------------------------------


def _row(task: Task, data: bytes, **fields: Any) -> TaskAttachment:
    """An attachment whose file is stored directly, without the upload endpoint."""
    attachment = TaskAttachment(
        task=task, file_name="old.jpg", file_mime="image/jpeg", file_size=len(data), **fields
    )
    attachment.file.save("old.jpg", ContentFile(data), save=True)
    return attachment


def _run(*args: str) -> tuple[str, str]:
    out, err = StringIO(), StringIO()
    call_command("strip_image_metadata", *args, stdout=out, stderr=err)
    return out.getvalue(), err.getvalue()


def test_command_reports_without_changing_anything(task: Task) -> None:
    attachment = _row(task, UPLOADS["image/jpeg"])
    out, _ = _run()
    assert "Would clean: 1." in out
    assert "--commit" in out
    name = attachment.file.name
    attachment.refresh_from_db()
    assert attachment.file.name == name
    assert _stored(name) == UPLOADS["image/jpeg"]


def test_command_rewrites_shared_deleted_and_logo_files_once(task: Task) -> None:
    first = _row(task, UPLOADS["image/jpeg"], is_deleted=True)
    old_name = first.file.name
    shared = TaskAttachment.objects.create(
        task=task, file=old_name, file_name="copy.jpg", file_mime="image/jpeg", file_size=1
    )
    workspace = Workspace.load()
    workspace.logo.save("logo.png", ContentFile(UPLOADS["image/png"]))
    version = workspace.updated_at

    out, err = _run("--commit")

    assert "Cleaned: 2." in out
    assert err == ""
    first.refresh_from_db()
    shared.refresh_from_db()
    workspace.refresh_from_db()
    assert first.file.name == shared.file.name != old_name
    assert not default_storage.exists(old_name)
    stored = _stored(first.file.name)
    assert not _has_metadata(stored)
    assert first.file_size == shared.file_size == len(stored)
    assert (first.file_name, shared.file_name) == ("old.jpg", "copy.jpg")
    assert not _has_metadata(_stored(workspace.logo.name))
    assert workspace.updated_at > version

    again, _ = _run("--commit")
    assert "Cleaned: 0. Nothing to remove: 2." in again


def test_command_skips_unreadable_and_missing_files(task: Task) -> None:
    damaged = _row(task, UPLOADS["image/jpeg"][:300])
    gone = _row(task, UPLOADS["image/jpeg"])
    default_storage.delete(gone.file.name)

    out, err = _run("--commit")

    assert "Skipped: 1 unreadable, 1 missing." in out
    assert damaged.file.name in err
    assert gone.file.name in err
    assert _stored(damaged.file.name) == UPLOADS["image/jpeg"][:300]


def test_command_keeps_the_original_when_no_row_points_at_it_any_more(
    task: Task, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A row purged while its file is being cleaned leaves no new, unreferenced copy."""
    attachment = _row(task, UPLOADS["image/jpeg"])
    name = attachment.file.name
    original_save = type(default_storage._wrapped).save

    def save_then_purge(self: Any, *args: Any, **kwargs: Any) -> str:
        new_name: str = original_save(self, *args, **kwargs)
        TaskAttachment.objects.all().delete()
        return new_name

    monkeypatch.setattr(type(default_storage._wrapped), "save", save_then_purge)
    _run("--commit")
    assert default_storage.exists(name)
    assert len(default_storage.listdir(str(Path(name).parent))[1]) == 1


def test_command_reports_a_failed_delete_and_carries_on(
    task: Task, monkeypatch: pytest.MonkeyPatch
) -> None:
    first = _row(task, UPLOADS["image/jpeg"])
    second = _row(task, UPLOADS["image/jpeg"])
    names = sorted([first.file.name, second.file.name])
    backend = type(default_storage._wrapped)
    original_delete = backend.delete

    def delete(self: Any, name: str) -> None:
        if name == names[0]:
            raise RuntimeError("storage unavailable")
        original_delete(self, name)

    monkeypatch.setattr(backend, "delete", delete)
    out, err = StringIO(), StringIO()
    with pytest.raises(CommandError, match="1 file"):
        call_command("strip_image_metadata", "--commit", stdout=out, stderr=err)

    assert "Cleaned: 2." in out.getvalue()
    assert names[0] in err.getvalue()
    assert names[1] not in err.getvalue()
    assert default_storage.exists(names[0])
    assert not default_storage.exists(names[1])
    for row in TaskAttachment.objects.all():
        assert row.file.name not in names
        assert not _has_metadata(_stored(row.file.name))


def test_command_repoints_a_row_added_under_the_old_key_during_the_run(
    task: Task, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A recurrence sweep can copy the template's key after the rows are repointed."""
    attachment = _row(task, UPLOADS["image/jpeg"])
    old_name = attachment.file.name

    @contextmanager
    def atomic_then_copy() -> Iterator[None]:
        with transaction.atomic():
            yield
        TaskAttachment.objects.create(
            task=task, file=old_name, file_name="copy.jpg", file_mime="image/jpeg", file_size=1
        )

    monkeypatch.setattr(
        strip_image_metadata, "transaction", SimpleNamespace(atomic=atomic_then_copy)
    )
    _run("--commit")

    rows = list(TaskAttachment.objects.all())
    assert len(rows) == 2
    assert {row.file.name for row in rows} != {old_name}
    assert len({row.file.name for row in rows}) == 1
    assert default_storage.exists(rows[0].file.name)
    assert not default_storage.exists(old_name)


def test_command_on_storage_that_overwrites_in_place(
    task: Task, monkeypatch: pytest.MonkeyPatch
) -> None:
    attachment = _row(task, UPLOADS["image/jpeg"])
    workspace = Workspace.load()
    workspace.logo.save("logo.png", ContentFile(UPLOADS["image/png"]))
    names = (attachment.file.name, workspace.logo.name)
    version = workspace.updated_at

    def overwrite(self: Any, name: str, content: Any, max_length: int | None = None) -> str:
        data = content.read()
        Path(self.path(name)).write_bytes(data)
        return name

    monkeypatch.setattr(type(default_storage._wrapped), "save", overwrite)
    _run("--commit")

    attachment.refresh_from_db()
    workspace.refresh_from_db()
    assert (attachment.file.name, workspace.logo.name) == names
    assert attachment.file_size == len(_stored(names[0]))
    assert not _has_metadata(_stored(names[0]))
    assert not _has_metadata(_stored(names[1]))
    assert workspace.updated_at > version
