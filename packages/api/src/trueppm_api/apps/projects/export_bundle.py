"""Async project export bundle builder (ADR-0219, #1266).

Produces a single ``.tar.gz`` for one project containing:

- ``manifest.json``   — archive version + project identity + generated_at + the SHA-256
  of every other member (``members``) + ``manifest_sha256`` (ADR-0634 §5, #2399).
  Written **last**, because it records digests of the members that precede it.
- ``seed.json``       — the canonical JSON seed (ADR-0109, round-trips through the importer)
- ``msproject.xml``   — MS Project XML (MSPDI); opens natively in MS Project. The
  binary ``.mpp`` format is **not** produced — the in-tree MPXJ integration reads
  ``.mpp`` but cannot write it, so we ship the round-trippable XML interchange
  format instead (ADR-0219; honest degradation, no fabrication).
- ``attachments/<id>/<name>`` + ``attachments/index.json`` — task attachment binaries
- ``time_entries.json`` — logged effort against the project's tasks
- ``history/*.json``    — django-simple-history audit rows for the project's schedule
- ``counts.json``       — per-member row counts

The ``run_project_export`` Celery task calls :func:`build_and_store_project_archive`;
this module holds no Celery or HTTP concerns so it stays unit-testable in isolation.

Memory: each table streams row-by-row (``.iterator()``) into a per-table spooled temp
file, so peak memory is one row plus the gzip window, never a whole table (the history
tables in particular are unbounded). Attachment blobs stream straight from storage into
the tar. Mirrors ``workspace/export.py`` (ADR-0174).
"""

from __future__ import annotations

import hashlib
import io
import json
import logging
import tarfile
import tempfile
from collections.abc import Callable
from typing import IO, Any

from celery.exceptions import SoftTimeLimitExceeded
from django.core.files import File
from django.core.files.storage import default_storage
from django.core.serializers.json import DjangoJSONEncoder
from django.db.models import QuerySet
from django.utils import timezone

from trueppm_api.apps.projects.export_crypto import (
    ENCRYPTED_SUFFIX,
    MODE_NONE,
    ExportEncryption,
    encrypt_stream,
)
from trueppm_api.apps.projects.export_integrity import (
    MANIFEST_NAME,
    seal_manifest,
    sha256_stream,
)

logger = logging.getLogger(__name__)

ARCHIVE_VERSION = 1
EXPORT_DIR = "project-exports"
PROGRAM_EXPORT_DIR = "program-exports"
# Spooled buffers keep small tables in RAM and spill larger ones to disk.
_SPOOL_MAX_BYTES = 8 * 1024 * 1024


_HASH_CHUNK = 1024 * 1024


class _HashingReader:
    """File-like wrapper that feeds every byte ``tarfile`` reads into a SHA-256.

    ``tarfile.addfile`` pulls the member through ``read()`` in fixed chunks, so
    hashing there costs one pass over bytes already being copied — no member is
    ever buffered whole (#2399).
    """

    def __init__(self, fileobj: IO[bytes]) -> None:
        self._fileobj = fileobj
        self.digest = hashlib.sha256()

    def read(self, size: int = -1) -> bytes:
        chunk = self._fileobj.read(size)
        self.digest.update(chunk)
        return chunk


class ArchiveWriter:
    """A ``tarfile`` writer that records a SHA-256 for every member it adds.

    The digest is recorded only after ``addfile`` returns, so a member whose
    source fails mid-copy never leaves a digest behind. ``manifest.json`` is the
    one member that bypasses this (:meth:`write_manifest`): it cannot contain its
    own digest, and is covered by ``manifest_sha256`` instead.
    """

    def __init__(self, tar: tarfile.TarFile) -> None:
        self._tar = tar
        self.digests: dict[str, str] = {}

    def addfile(self, info: tarfile.TarInfo, fileobj: IO[bytes]) -> None:
        reader = _HashingReader(fileobj)
        self._tar.addfile(info, reader)
        self.digests[info.name] = reader.digest.hexdigest()

    def write_manifest(self, manifest: dict[str, Any]) -> None:
        """Add ``manifest.json`` carrying ``members`` and ``manifest_sha256``."""
        full = seal_manifest(manifest, self.digests)
        data = json.dumps(full, indent=2).encode("utf-8")
        info = tarfile.TarInfo(name=MANIFEST_NAME)
        info.size = len(data)
        info.mtime = int(timezone.now().timestamp())
        self._tar.addfile(info, io.BytesIO(data))


def _add_json(tar: ArchiveWriter, name: str, payload: Any) -> None:
    """Add a small in-memory ``payload`` as a JSON member (counts/index)."""
    data = json.dumps(payload, cls=DjangoJSONEncoder, indent=2).encode("utf-8")
    info = tarfile.TarInfo(name=name)
    info.size = len(data)
    info.mtime = int(timezone.now().timestamp())
    tar.addfile(info, io.BytesIO(data))


def _add_bytes(tar: ArchiveWriter, name: str, payload: bytes) -> None:
    """Add a raw byte payload (e.g. the MS Project XML) as a tar member."""
    info = tarfile.TarInfo(name=name)
    info.size = len(payload)
    info.mtime = int(timezone.now().timestamp())
    tar.addfile(info, io.BytesIO(payload))


def _task_history_reason_gate(
    requester: Any, project_ids: list[Any]
) -> Callable[[dict[str, Any]], dict[str, Any]]:
    """Build a row transform that blanks ``blocked_reason`` a requester may not read.

    ``HistoricalTask`` stores every past ``blocked_reason``, so dumping it raw
    bypasses the ADR-0124 gate that ``TaskSerializer`` and the history diff feed
    enforce (#4082). Same rule as ``can_read_blocker_reason``, applied per row:
    kept only when the row's assignee is the requester or the requester is
    @-mentioned on the task. Judged on the row's own assignee, not the live one, so
    a later reassignment cannot hand the new assignee the prior owner's private
    text. A ``None`` requester (job's ``requested_by`` went NULL) reads nothing.
    The mention set is fetched once — one query for the whole table, not per row.
    """
    from trueppm_api.apps.notifications.models import Mention

    user_pk = getattr(requester, "pk", None) if requester is not None else None
    mentioned: set[Any] = set()
    if user_pk is not None:
        mentioned = set(
            Mention.objects.filter(
                mentioned_user_id=user_pk, task_comment__task__project_id__in=project_ids
            ).values_list("task_comment__task_id", flat=True)
        )

    def gate(row: dict[str, Any]) -> dict[str, Any]:
        if not row.get("blocked_reason"):
            return row
        if user_pk is not None and (
            str(row.get("assignee_id")) == str(user_pk) or row.get("id") in mentioned
        ):
            return row
        return {**row, "blocked_reason": ""}

    return gate


def _project_history_budget_gate(
    requester: Any, project_id: Any
) -> Callable[[dict[str, Any]], dict[str, Any]]:
    """Build a row transform that drops ``budget`` below project ADMIN (ADR-1324, L8).

    ``HistoricalProject`` tracks ``budget`` for audit, and ``.values()`` dumps every
    column. Both bundles are Admin+-gated per project, but the project bundle checks
    that at enqueue time only, so a requester demoted while the job waited must not
    read the budget out of the history rows. Evaluated once per project, at build
    time. A ``None`` requester reads nothing.
    """
    from trueppm_api.apps.access.models import ProjectMembership, Role

    allowed = (
        requester is not None
        and ProjectMembership.live()
        .filter(
            user=requester, project_id=project_id, project__is_deleted=False, role__gte=Role.ADMIN
        )
        .exists()
    )

    def gate(row: dict[str, Any]) -> dict[str, Any]:
        if allowed or "budget" not in row:
            return row
        return {k: v for k, v in row.items() if k != "budget"}

    return gate


def _add_table(
    tar: ArchiveWriter,
    name: str,
    qs: QuerySet[Any],
    row_transform: Callable[[dict[str, Any]], dict[str, Any]] | None = None,
) -> int:
    """Stream a queryset into the tar as a JSON array; return the row count.

    Rows are pulled with ``.iterator()`` and written one at a time into a spooled
    temp file, so an arbitrarily large table (e.g. task history) never lands in
    memory all at once. The tar member size is taken from the finished buffer.
    ``row_transform`` redacts a row before it is serialized.
    """
    count = 0
    with tempfile.SpooledTemporaryFile(max_size=_SPOOL_MAX_BYTES, mode="w+b") as buf:
        buf.write(b"[")
        first = True
        for row in qs.values().iterator(chunk_size=2000):
            if not first:
                buf.write(b",")
            if row_transform is not None:
                row = row_transform(row)
            buf.write(json.dumps(row, cls=DjangoJSONEncoder).encode("utf-8"))
            first = False
            count += 1
        buf.write(b"]")
        size = buf.tell()
        buf.seek(0)
        info = tarfile.TarInfo(name=name)
        info.size = size
        info.mtime = int(timezone.now().timestamp())
        tar.addfile(info, buf)
    return count


def _time_entry_row(row: dict[str, Any]) -> dict[str, Any]:
    """Drop who wrote and edited a time entry, and blank a non-project note.

    Whether a person tidied an entry, and the name of the token they used, are for them
    and their reviewer (ADR-1810 §4), not for the project Admin who reads the bundle.

    The bundle goes to a project Admin, who is not the logger's reporting-line
    manager. A non-project note ("dentist", "bereavement leave") is personal, and the
    review routes already withhold it (ADR-1495 §4 amendment, #5243); the export must
    not hand the same text to a wider audience. Like them, it judges by what the entry
    ever was: ``was_personal`` is the queryset's ``had_personal_step`` annotation, and a
    queryset without it fails here. The row itself, with its hours, still ships: only the
    free text is withheld.
    """
    for name in ("edited_at", "written_by", "written_by_token_name"):
        row.pop(name, None)
    if row.pop("was_personal") or row.get("category") != "task":
        row["note"] = ""
    return row


def _add_history(
    tar: ArchiveWriter,
    project_id: str,
    task_ids: list[Any],
    counts: dict[str, int],
    *,
    prefix: str = "",
    count_prefix: str = "",
    requester: Any = None,
) -> None:
    """Stream django-simple-history rows scoped to one project.

    Task/Project/Risk/Sprint historical rows carry the project id directly.
    Dependency has no project FK (it links two tasks), so its history is scoped by
    the predecessor task belonging to this project.

    ``prefix`` namespaces the tar member paths (e.g. ``projects/<id>/``) so the
    program bundle can stack every member project's history without collision;
    ``count_prefix`` keeps the per-project counts distinct in ``counts.json``.
    ``requester`` is the export job's ``requested_by``; task rows' private blocker
    reasons are withheld from anyone who may not read them (ADR-0124, #4082).
    """
    from trueppm_api.apps.projects.models import Dependency, Project, Risk, Sprint, Task

    counts[f"{count_prefix}history.tasks"] = _add_table(
        tar,
        f"{prefix}history/tasks.json",
        Task.history.filter(project_id=project_id),
        _task_history_reason_gate(requester, [project_id]),
    )
    counts[f"{count_prefix}history.project"] = _add_table(
        tar,
        f"{prefix}history/project.json",
        Project.history.filter(id=project_id),
        _project_history_budget_gate(requester, project_id),
    )
    counts[f"{count_prefix}history.dependencies"] = _add_table(
        tar,
        f"{prefix}history/dependencies.json",
        Dependency.history.filter(predecessor_id__in=task_ids),
    )
    counts[f"{count_prefix}history.risks"] = _add_table(
        tar, f"{prefix}history/risks.json", Risk.history.filter(project_id=project_id)
    )
    counts[f"{count_prefix}history.sprints"] = _add_table(
        tar, f"{prefix}history/sprints.json", Sprint.history.filter(project_id=project_id)
    )


def _add_attachments(
    tar: ArchiveWriter,
    project_id: str,
    counts: dict[str, int],
    *,
    prefix: str = "",
    count_key: str = "attachments",
) -> None:
    """Copy the project's task attachment binaries into the archive.

    ``prefix`` namespaces the archive paths so the program bundle can nest each
    member project's attachments under ``projects/<id>/`` without collision.
    """
    from trueppm_api.apps.projects.models import TaskAttachment

    metadata: list[dict[str, Any]] = []
    copied = 0
    # Files on a deleted task are left out (#5570): the task is in neither
    # seed.json nor the MS Project file, so they would belong to nothing.
    qs = TaskAttachment.objects.filter(
        task__project_id=project_id, task__is_deleted=False, is_deleted=False
    )
    for att in qs.iterator():
        # External-link attachments have no binary — record the link, no tar member.
        if not att.file:
            metadata.append(
                {
                    "id": str(att.id),
                    "task_id": str(att.task_id),
                    "external_url": att.external_url,
                    "external_title": att.external_title,
                }
            )
            continue
        stored_name = att.file.name or ""
        base_name = stored_name.rsplit("/", 1)[-1] or f"{att.id}.bin"
        archive_path = f"{prefix}attachments/{att.id}/{base_name}"
        entry: dict[str, Any] = {
            "id": str(att.id),
            "task_id": str(att.task_id),
            "filename": att.file_name or base_name,
            "file_mime": att.file_mime,
            "archive_path": archive_path,
        }
        metadata.append(entry)
        try:
            with att.file.open("rb") as fh:
                info = tarfile.TarInfo(name=archive_path)
                info.size = att.file.size
                info.mtime = int(timezone.now().timestamp())
                tar.addfile(info, fh)
            copied += 1
        except (OSError, ValueError):
            # A missing blob (storage drift) must not abort the whole export;
            # the metadata row still records that the attachment existed.
            logger.warning("project export: attachment %s file unavailable, metadata only", att.id)
            entry["missing"] = True
    _add_json(tar, f"{prefix}attachments/index.json", metadata)
    counts[count_key] = copied


def _store_archive(tmp: IO[bytes], name: str, job: Any) -> tuple[str, int, str]:
    """Hash the finished archive in one streamed pass, then hand it to storage.

    The whole-artifact digest is of the bytes a client will download, so it is taken
    from the finished ``.tar.gz`` on disk (a gzip header carries an mtime, so the
    digest differs between two builds of identical input — only the per-member
    digests are stable). Streaming 1 MiB at a time keeps memory flat.

    An encrypted job (#2400) is still hashed as **plaintext** — the digest is a
    statement about the content, checked with ``sha256sum`` after decrypting — and
    only the age ciphertext reaches storage, under a ``.age`` name. The plaintext
    exists only in this worker's temp file, which is deleted on close.
    """
    tmp.flush()
    size = tmp.tell()
    tmp.seek(0)
    sha256 = sha256_stream(tmp)
    tmp.seek(0)
    if job.encryption_mode == MODE_NONE:
        storage_path = default_storage.save(name, File(tmp))
        return storage_path, size, sha256
    encryption = ExportEncryption(job.encryption_mode, dict(job.encryption_params))
    with tempfile.NamedTemporaryFile(suffix=ENCRYPTED_SUFFIX) as sealed:
        encrypt_stream(tmp, sealed, encryption)
        sealed.flush()
        sealed_size = sealed.tell()
        sealed.seek(0)
        storage_path = default_storage.save(name + ENCRYPTED_SUFFIX, File(sealed))
    return storage_path, sealed_size, sha256


def _envelope(manifest: dict[str, Any], job: Any) -> dict[str, Any]:
    """Record the encryption mode in the manifest (#2400); plaintext bundles are unchanged."""
    if job.encryption_mode != MODE_NONE:
        manifest["encryption"] = job.encryption_mode
    return manifest


def build_and_store_project_archive(job_id: str) -> tuple[str, int, str]:
    """Build the project ``.tar.gz`` and store it; return (storage path, bytes, sha256).

    The returned SHA-256 is of the finished ``.tar.gz`` itself (the whole-artifact
    digest a client checks with ``sha256sum``); per-member digests live in the
    archive's ``manifest.json`` (:mod:`export_integrity`).

    The archive is assembled on local disk (the tar streams to a temp file and each
    table streams into the tar) then handed to ``default_storage`` so S3/SeaweedFS and
    FileSystemStorage are both supported. Mirrors
    ``workspace.export.build_and_store_archive`` (ADR-0174).
    """
    from trueppm_api.apps.msproject.exporter import export_project_xml
    from trueppm_api.apps.projects.models import ProjectExportJob, Task
    from trueppm_api.apps.projects.seed.exporter import dump_seed, export_project
    from trueppm_api.apps.timetracking.changes import had_personal_step
    from trueppm_api.apps.timetracking.models import TimeEntry

    job = ProjectExportJob.objects.select_related("project").get(pk=job_id)
    project = job.project
    project_id = str(project.id)
    task_ids = list(Task.objects.filter(project_id=project_id).values_list("id", flat=True))

    counts: dict[str, int] = {}
    with tempfile.NamedTemporaryFile(suffix=".tar.gz") as tmp:
        with tarfile.open(fileobj=tmp, mode="w:gz") as raw_tar:
            tar = ArchiveWriter(raw_tar)
            manifest_base: dict[str, Any] = {
                "archive_version": ARCHIVE_VERSION,
                "generated_at": timezone.now(),
                "project_id": project_id,
                "project_code": project.code or "",
                "project_name": project.name,
                # Documented degradation: the MS Project artifact is XML (MSPDI),
                # not binary .mpp — the reader-only MPXJ integration cannot write
                # .mpp (ADR-0219).
                "msproject_format": "msdpi-xml",
            }
            # Canonical JSON seed (round-trips through the importer, ADR-0109).
            # requesting_user=job.requested_by (#3627): the async bundle is reachable
            # through the same self-grantable IsProjectAdmin gate as the sync GET
            # export, so Resource/account email is withheld unless the requester
            # holds workspace Admin+ — see exporter._Exporter._resolve_email_visibility.
            _add_bytes(
                tar,
                "seed.json",
                dump_seed(export_project(project, requesting_user=job.requested_by)).encode(
                    "utf-8"
                ),
            )
            # MS Project XML (MSPDI). Degrade gracefully if generation fails so the
            # rest of the bundle still ships.
            try:
                _add_bytes(tar, "msproject.xml", export_project_xml(project_id))
                counts["msproject_xml"] = 1
            except Exception:
                logger.warning(
                    "project export: MS Project XML generation failed for %s",
                    project_id,
                    exc_info=True,
                )
                counts["msproject_xml"] = 0
            # Raw rows, all members: the one reader of other people's TimeEntry rows
            # (ADR-0185 §4 amendment). A deleted entry was withdrawn by its author.
            counts["time_entries"] = _add_table(
                tar,
                "time_entries.json",
                TimeEntry.objects.filter(task__project_id=project_id, is_deleted=False).annotate(
                    was_personal=had_personal_step()
                ),
                row_transform=_time_entry_row,
            )
            _add_history(tar, project_id, task_ids, counts, requester=job.requested_by)
            _add_attachments(tar, project_id, counts)
            _add_json(tar, "counts.json", counts)
            tar.write_manifest(_envelope(manifest_base, job))
        storage_path, size, sha256 = _store_archive(tmp, f"{EXPORT_DIR}/{job_id}.tar.gz", job)
    logger.info("project export %s stored at %s (%d bytes)", job_id, storage_path, size)
    return storage_path, size, sha256


def build_and_store_program_archive(job_id: str) -> tuple[str, int, str]:
    """Build the program ``.tar.gz`` and store it; return (storage path, bytes, sha256).

    The program-grain counterpart to :func:`build_and_store_project_archive`
    (#1958). The archive holds one canonical program seed (``seed.json``,
    round-trips through the importer) plus, **per member project**, that project's
    MS Project XML, attachments, time entries, and audit/change history nested
    under ``projects/<project_id>/``. A member project is included only where the
    requester could build that project's own bundle (project Admin+, #5303): program
    authority does not reach project content, and neither does a lower project role.

    Reuses the same streaming helpers so peak memory stays one row plus the gzip
    window even for a program with many large projects.
    """
    from trueppm_api.apps.access.models import Role
    from trueppm_api.apps.access.permissions import live_member_project_ids
    from trueppm_api.apps.msproject.exporter import export_project_xml
    from trueppm_api.apps.projects.models import ProgramExportJob, Project, Task
    from trueppm_api.apps.projects.seed.exporter import dump_seed, export_program
    from trueppm_api.apps.timetracking.changes import had_personal_step
    from trueppm_api.apps.timetracking.models import TimeEntry

    job = ProgramExportJob.objects.select_related("program").get(pk=job_id)
    program = job.program
    program_id = str(program.id)
    projects = list(
        Project.objects.filter(program=program, is_deleted=False).order_by("code", "name", "pk")
    )
    # #4310: the requester is captured at enqueue time (job.requested_by) but their
    # live role is evaluated HERE, when the bundle is built, so a member removed
    # while the job waited in the queue is not included. A deleted requester (None)
    # yields no projects — fail closed.
    readable = live_member_project_ids(
        job.requested_by, [p.pk for p in projects], min_role=Role.ADMIN
    )
    projects = [p for p in projects if p.pk in readable]

    counts: dict[str, int] = {}
    with tempfile.NamedTemporaryFile(suffix=".tar.gz") as tmp:
        with tarfile.open(fileobj=tmp, mode="w:gz") as raw_tar:
            tar = ArchiveWriter(raw_tar)
            manifest_base: dict[str, Any] = {
                "archive_version": ARCHIVE_VERSION,
                "generated_at": timezone.now(),
                "scope": "program",
                "program_id": program_id,
                "program_code": program.code or "",
                "program_name": program.name,
                "project_ids": [str(p.id) for p in projects],
                # Documented degradation: the MS Project artifact is XML (MSPDI),
                # not binary .mpp (ADR-0219; the MPXJ integration is read-only).
                "msproject_format": "msdpi-xml",
            }
            # One canonical program seed for the whole bundle (round-trips through
            # the importer, ADR-0109). Attachments/time/history are async sidecars.
            # requesting_user=job.requested_by (#3627): see the project-bundle
            # builder above — same self-grantable Admin+ gate, same redaction.
            _add_bytes(
                tar,
                "seed.json",
                dump_seed(
                    export_program(
                        program,
                        requesting_user=job.requested_by,
                        min_project_role=Role.ADMIN,
                    )
                ).encode("utf-8"),
            )

            counts["projects"] = len(projects)
            for project in projects:
                project_id = str(project.id)
                pfx = f"projects/{project_id}/"
                cpfx = f"projects.{project_id}."
                task_ids = list(
                    Task.objects.filter(project_id=project_id).values_list("id", flat=True)
                )
                # MS Project XML per project; degrade gracefully so one bad project
                # does not sink the whole bundle.
                try:
                    _add_bytes(tar, f"{pfx}msproject.xml", export_project_xml(project_id))
                    counts[f"{cpfx}msproject_xml"] = 1
                except SoftTimeLimitExceeded:
                    raise
                except Exception:
                    logger.warning(
                        "program export: MS Project XML generation failed for %s",
                        project_id,
                        exc_info=True,
                    )
                    counts[f"{cpfx}msproject_xml"] = 0
                counts[f"{cpfx}time_entries"] = _add_table(
                    tar,
                    f"{pfx}time_entries.json",
                    TimeEntry.objects.filter(
                        task__project_id=project_id, is_deleted=False
                    ).annotate(was_personal=had_personal_step()),
                    row_transform=_time_entry_row,
                )
                _add_history(
                    tar,
                    project_id,
                    task_ids,
                    counts,
                    prefix=pfx,
                    count_prefix=cpfx,
                    requester=job.requested_by,
                )
                _add_attachments(
                    tar, project_id, counts, prefix=pfx, count_key=f"{cpfx}attachments"
                )
            _add_json(tar, "counts.json", counts)
            tar.write_manifest(_envelope(manifest_base, job))
        storage_path, size, sha256 = _store_archive(
            tmp, f"{PROGRAM_EXPORT_DIR}/{job_id}.tar.gz", job
        )
    logger.info("program export %s stored at %s (%d bytes)", job_id, storage_path, size)
    return storage_path, size, sha256
