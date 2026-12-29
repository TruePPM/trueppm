"""ViewSets for the Program entity (ADR-0070).

Programs are top-level (not project-scoped), so they live in their own viewset
rather than under the ProjectViewSet nesting. Membership is nested separately
in the access app, mirroring how :class:`ProjectMembershipViewSet` lives next
to :class:`ProjectViewSet`.

This module is intentionally thin — the heavy lifting (atomic creation, cascade
delete, role checks) is in :mod:`trueppm_api.apps.access.services` and
:mod:`trueppm_api.apps.access.permissions`.
"""

from __future__ import annotations

import datetime
import json
import uuid
from collections.abc import Iterable
from dataclasses import asdict, dataclass
from functools import partial
from typing import Any, ClassVar, cast

from django.core.exceptions import ValidationError as DjangoValidationError
from django.db import transaction
from django.db.models import Count, Exists, IntegerField, OuterRef, Q, QuerySet, Subquery
from django.db.models.functions import Coalesce
from django.http import FileResponse, Http404, HttpResponse, HttpResponseBase
from django.shortcuts import get_object_or_404
from django.urls import reverse
from django.utils import timezone
from drf_spectacular.types import OpenApiTypes
from drf_spectacular.utils import (
    OpenApiParameter,
    OpenApiResponse,
    extend_schema,
    inline_serializer,
)
from rest_framework import filters, pagination, serializers, status, viewsets
from rest_framework.decorators import action
from rest_framework.permissions import BasePermission, IsAuthenticated
from rest_framework.request import Request
from rest_framework.response import Response
from rest_framework.throttling import UserRateThrottle

from trueppm_api.apps.access.models import ProgramMembership, Role
from trueppm_api.apps.access.permissions import (
    IsNotTokenAuthenticated,
    IsNotTokenForCommitment,
    IsNotTokenForHealthReport,
    IsProgramAdmin,
    IsProgramMember,
    IsProgramMemberOrWorkspaceVisible,
    IsProgramNotClosed,
    IsProgramOwner,
    IsProgramScheduler,
    IsTrashedProgramOwner,
    McpProgramExportConsent,
    McpReadableViewMixin,
    McpScope,
    refuse_token_commitment_move,
    refuse_token_committed_delete,
    refuse_token_committed_move,
    workspace_visibility_eligible,
)
from trueppm_api.apps.access.services import (
    PROGRAM_LEAD_NOT_MEMBER_DETAIL,
    PROGRAM_OWNER_NOT_MEMBER_DETAIL,
    create_program,
    delete_program_cascade,
    hard_delete_program,
    transfer_program_sponsorship,
)
from trueppm_api.apps.idempotency.mixins import IdempotencyMixin

# DirectoryPagination is defined in views.py (which does not import this module, so
# the module-level import is cycle-safe) and shared so /programs/ matches /projects/
# on the raised page ceiling (ADR-0401).
from trueppm_api.apps.profiles.services import annotate_is_pinned
from trueppm_api.apps.projects.agent_scope import ALL_AREAS, agent_lacks_read, apply_agent_strips
from trueppm_api.apps.projects.bulk_settings import (
    BULK_FIELDS_RESPONSE_SCHEMA,
    BulkFieldsRequestSerializer,
    ProgramBulkFieldsSerializer,
    ProjectBulkFieldsSerializer,
    apply_bulk_fields,
    build_bulk_response,
)
from trueppm_api.apps.projects.export_crypto import AGE_MAGIC, is_encrypted
from trueppm_api.apps.projects.lifecycle import not_draft_q, visible_projects
from trueppm_api.apps.projects.methodology_provenance import (
    MethodologyProvenanceSerializer,
    may_see_methodology_actor,
    object_provenance,
)
from trueppm_api.apps.projects.models import (
    ApiToken,
    Baseline,
    Dependency,
    ExportJobStatus,
    Methodology,
    Program,
    ProgramExportJob,
    ProgramImportJob,
    Project,
    Sprint,
    Task,
    TaskStatus,
    TaskType,
    Visibility,
    format_qualified_task_ref,
    format_short_id_display,
    is_agent_token,
)
from trueppm_api.apps.projects.program_rollup import drift_counts_by_project
from trueppm_api.apps.projects.seed.openapi import SEED_DOCUMENT_REF
from trueppm_api.apps.projects.serializers import (
    ExportStartSerializer,
    LoadSampleBodySerializer,
    ProgramExportJobSerializer,
    ProgramHealthSummarySerializer,
    ProgramImportJobSerializer,
    ProgramProjectRowSerializer,
    ProgramResourceContentionSerializer,
    ProgramRiskPolicySerializer,
    ProgramRollupConfigSerializer,
    ProgramRollupSerializer,
    ProgramScheduleSerializer,
    ProgramSerializer,
    ProgramSplitBodySerializer,
    ProgramSplitDraftsSerializer,
    ProjectIntegrationsSummarySerializer,
    SeedImportRequestSerializer,
    SponsorshipTransferBodySerializer,
)
from trueppm_api.apps.projects.views import (
    _ALLOCATION_ASSIGNMENT_LIMIT,
    _SCHEDULE_NOT_COMPUTED,
    PIN_ENDPOINT_DESCRIPTION,
    PIN_LIMIT_RESPONSE,
    PROGRAM_PIN_RESPONSE,
    DirectoryPagination,
    _cap_assignments_at_resource_boundary,
    _resolve_allocation_window,
    _ScheduleNotComputedError,
    pin_limit_detail,
)
from trueppm_api.apps.scheduling.services import project_today, project_zones
from trueppm_api.apps.workspace.permissions import IsWorkspaceAdmin
from trueppm_api.core.detail_lookup import DetailLookupIgnoresSearchMixin
from trueppm_api.core.export_downloads import stream_export_job_or_error
from trueppm_api.core.openapi import (
    state_refusal_400,
    suppress_list_pagination,
    validation_envelope_400,
)
from trueppm_api.core.pagination import TotalOrderPageMixin
from trueppm_api.core.query_alias import SEARCH
from trueppm_api.core.request_body import object_body, require_text

# Upper bound on sub-programs created by a single split call (#967). Generous
# enough for "one sub-program per project" on a large program, but caps the
# unbounded-empty-program creation vector.
_MAX_SPLITS = 50


class _SeedImporterThrottle(UserRateThrottle):
    """Shared base for the two actions that run the seed importer (#2402).

    ``import_seed`` and ``load_sample`` both call ``import_seed()``, by a wide
    margin the most expensive write in the API. Each call hard-deletes the
    caller's prior program carrying the same code (memberships → projects →
    cascade over tasks, dependencies, sprints, risks, baselines) and rebuilds the
    document synchronously inside one transaction: per-row saves with
    ``simple_history`` rows attached, the v2 replay timeline, and the
    forecast-history backfill. The bundled default sample alone costs ~3,700
    sequential DB round-trips, and holds a ``select_for_update()`` throughout.

    Left on the general ``user`` default of 1000/min a single authenticated
    member could drive a thousand full teardown-and-rebuild cycles a minute —
    the resource-exhaustion shape the ``monte_carlo`` scopes already guard
    against, at a higher per-call cost. The two actions get *separate* buckets so
    loading a demo never spends a user's real import allowance.

    Subclasses ``UserRateThrottle`` (as ``ShareLinkMintThrottle`` does) rather
    than ``ScopedRateThrottle`` deliberately: these are attached per-action
    through the ``@action(throttle_classes=[…])`` kwarg, so the view carries no
    ``throttle_scope`` attribute. ``ScopedRateThrottle.allow_request`` re-reads
    the scope off the view and silently returns True when it finds none, which
    would clobber a class-level ``scope`` and leave the endpoint unthrottled
    while *looking* bounded. ``UserRateThrottle`` resolves the scope from the
    class at construction and already keys the bucket per user.

    ADR-0604's global kill switch neutralizes these scopes along with every other
    one — it nulls each rate in ``DEFAULT_THROTTLE_RATES``, and a ``None`` rate
    makes ``SimpleRateThrottle.allow_request`` return True immediately.
    """


class LoadSampleThrottle(_SeedImporterThrottle):
    """Caps bundled-sample demo loads per account (#2402)."""

    scope = "sample_load"


class SeedImportThrottle(_SeedImporterThrottle):
    """Caps caller-supplied seed imports per account (#2402).

    Strictly cheaper to abuse than :class:`LoadSampleThrottle`: the payload is
    caller-supplied, so the per-call cost is chosen by the attacker rather than
    fixed by a bundled fixture.
    """

    scope = "seed_import"


class ProgramScheduleThrottle(UserRateThrottle):
    """Caps on-read program schedule computes per account (#2839).

    ``GET /programs/{id}/schedule/`` runs the deterministic CPM over every member
    project's merged graph (up to ``MAX_PROGRAM_TASKS``) on each read that finds a
    change, so on the 1000/min account default a scripted loop against a program being
    edited is a compute amplifier.

    Measured cost: a 5,000-task merged read (MAX_PROGRAM_TASKS, one or five member
    projects) takes ~460-480 ms end to end on a developer laptop against local
    Postgres. The default is 60/min, the same tier as the schedule derivation's
    ``cpm_on_read`` scope, whose single-project pass is cheaper: one account at the
    ceiling is 1 read/s x ~0.47 s, about half a core, against ~7.8 cores at the
    1000/min default.

    That is below the live page's theoretical ceiling, on purpose. The page's
    member-project sockets share ONE 300 ms debounce, so an open tab sends at most
    one refetch per window (200/min, whatever the member count). A task edit
    refetches when its async CPM pass ends: ``cpm_complete``, ``task_dates_updated``
    and ``task_run_completed`` arrive together, so usually one refetch per edit, two
    when they straddle a window. A program with an accepted cross-project link usually
    costs two: the per-project run hands off to the program pass and reports
    ``task_run_completed`` without waiting for it. 60/min trips at roughly 30-60 schedule
    edits a minute across the whole program, per viewing account. Readers of an
    unchanged program share one pass (``program_schedule_cache``), so this bounds an
    account whose every read finds a change, not the usual cost. The
    bucket is per account, so several open tabs (or programs viewed at once) share
    it. When it trips, the page keeps rendering its last schedule with a "live
    updates paused" notice and refetches once after ``Retry-After`` (at most 60 s),
    or sooner on the next live event — a stale chart for up to a minute, the right
    trade against a merged CPM pass per edit event.

    ``UserRateThrottle`` for the same reason as the importer throttles above: it is
    attached through ``@action(throttle_classes=[…])``, where ``ScopedRateThrottle``
    would find no ``throttle_scope`` on the view and silently allow everything.
    """

    scope = "program_schedule"


class SampleDownloadThrottle(UserRateThrottle):
    """Caps bundled-fixture downloads per account (#2490).

    Deliberately *not* a sibling of :class:`_SeedImporterThrottle`: a download
    streams a file off disk and touches no table, so it belongs in a far more
    generous tier than the teardown-and-rebuild those two guard.

    Subclasses ``UserRateThrottle`` rather than ``ScopedRateThrottle`` for the
    same reason the importer throttles do: attached per-action through
    ``@action(throttle_classes=[…])``, the view carries no ``throttle_scope``
    attribute, and ``ScopedRateThrottle.allow_request`` silently returns True
    when it cannot find one — leaving the endpoint unthrottled while *looking*
    bounded.
    """

    scope = "sample_download"


def _if_none_match_matches(header: str | None, etag: str) -> bool:
    """Return True when an ``If-None-Match`` header covers ``etag`` (#2490).

    Minimal RFC 9110 §13.1.2 handling for the one endpoint that needs it: ``*``
    matches anything, otherwise the comma-separated candidate list is compared
    against our strong tag, tolerating the ``W/`` weak prefix a proxy may add.
    """
    if not header:
        return False
    candidates = [part.strip() for part in header.split(",")]
    if "*" in candidates:
        return True
    return any(candidate.removeprefix("W/") == etag for candidate in candidates)


class SampleCatalogEntrySerializer(serializers.Serializer[Any]):
    """One bundled demo fixture, as advertised by the catalog (#375, #2490).

    Response-only — the catalog is a read of files inside the installed package,
    so nothing here is ever deserialized from a request.

    The nullable fields are the honest ones. ``available`` is False when the
    registry names a file this installation does not have; the counts and
    ``schema_version`` are null when the file is present but could not be parsed.
    Neither case hides the fixture from the listing, because the bytes are what
    an auditor came for and a failed summary is our problem, not theirs.
    """

    key = serializers.CharField(help_text="Registry key, e.g. `atlas-platform-launch`.")
    title = serializers.CharField()
    description = serializers.CharField()
    filename = serializers.CharField(help_text="Name the download is served under.")
    available = serializers.BooleanField(
        help_text="False when the registered fixture is missing from this installation."
    )
    size_bytes = serializers.IntegerField(allow_null=True)
    sha256 = serializers.CharField(
        allow_null=True,
        help_text=(
            "SHA-256 of the exact bytes the download serves, and the value of its "
            "`ETag`. Proves transport integrity — not provenance."
        ),
    )
    schema_version = serializers.CharField(allow_null=True)
    project_count = serializers.IntegerField(allow_null=True)
    task_count = serializers.IntegerField(allow_null=True)
    resource_count = serializers.IntegerField(allow_null=True)
    download_url = serializers.CharField(
        help_text="Server-built download path. Clients link this rather than assembling it."
    )


@dataclass(frozen=True)
class _SeedPayloadProblem:
    """A request-level reason a seed body could not be read at all (#2418).

    Distinguished from a *document* problem, which is what validation reports.
    ``is_document_level`` marks the case the dry run answers with ``200
    {valid: false}`` rather than a 400: unparseable JSON is a fact about the
    file the operator handed us, and telling them so is the entire job of a dry
    run. An oversize upload is a fact about the *request* and stays a 400 on
    both paths — we never read it, so we have nothing to diagnose.
    """

    detail: str
    is_document_level: bool


#: Request-level control fields that ride alongside a seed document but are not
#: part of it (ADR-0726 §1). Declared by ``SeedImportRequestSerializer``.
_SEED_CONTROL_FIELDS = frozenset({"replace", "expected_program_id"})


def _seed_sets_human_only_fields(payload: Any) -> bool:
    """Whether a seed document files a health report or a commitment for any project.

    An active baseline is a commitment too, whether a project declares it or a
    ``baseline.capture`` event replays it: its finish is the first date health is
    measured against (ADR-1464).

    Runs before validation, so it reads the untrusted document defensively and answers
    False for a shape the validator is about to reject.
    """

    def entries(holder: Any, key: str) -> list[dict[str, Any]]:
        found = holder.get(key) if isinstance(holder, dict) else None
        return [e for e in found if isinstance(e, dict)] if isinstance(found, list) else []

    return any(
        p.get("commitment_date") is not None
        or p.get("health", "AUTO") != "AUTO"
        or any(b.get("is_active") for b in entries(p, "baselines"))
        for p in entries(payload, "projects")
    ) or any(
        e.get("action") == "baseline.capture" and e.get("is_active")
        for e in entries(payload, "events")
    )


def _seed_concurrency_refusal(user: Any) -> Response | None:
    """Refuse a seed import when the caller already has too many outstanding (#2615).

    ``SeedImportThrottle`` bounds how *often* a job may be created; nothing
    bounded how many were outstanding. The per-program in-flight de-dupe in
    ``enqueue_program_import`` cannot help on this path — ``import_seed`` creates
    a fresh ``Program`` immediately before enqueuing, so a brand-new program can
    never already have a job and the filter never matches. That left 6/min of
    full subtree builds able to accumulate in the queue indefinitely.

    Counted per **user**, not per program, because the user is the only stable
    thing across the requests: the program differs on every one of them.

    Best-effort rather than a locked invariant. This is a resource bound, not a
    security boundary, and a caller who wins a race to N+1 concurrent imports has
    gained nothing that the throttle does not already re-bound one tick later —
    so the cost of serializing every import request against a shared lock is not
    worth paying. ``import_seed`` calls this twice (once before parsing, once
    inside the transaction) which narrows the window without pretending to close
    it.
    """
    from django.conf import settings

    from trueppm_api.apps.projects.models import ImportJobStatus, ProgramImportJob

    cap = int(getattr(settings, "SEED_IMPORT_MAX_CONCURRENT_JOBS", 3))
    if cap <= 0:  # 0 disables the bound; the throttle is then the only limit
        return None
    outstanding = ProgramImportJob.objects.filter(
        requested_by=user,
        status__in=[ImportJobStatus.PENDING, ImportJobStatus.RUNNING],
    ).count()
    if outstanding < cap:
        return None
    return Response(
        {
            "detail": (
                f"You already have {outstanding} seed imports queued or running "
                f"(limit {cap}). Wait for one to finish, then re-send."
            ),
            "code": "seed_import_concurrency_limit",
        },
        status=status.HTTP_429_TOO_MANY_REQUESTS,
    )


def _seed_slug_taken_response(slug: str) -> Response:
    """``409 seed_slug_taken``: the document's program slug is another program's key.

    Names only the key the caller sent — never the program holding it, which the
    caller may not be able to see (ADR-1237 §6).
    """
    return Response(
        {
            "detail": (
                f'The program key "{slug}" is already in use. Change program.slug in '
                "the document and import it again."
            ),
            "code": "seed_slug_taken",
        },
        status=status.HTTP_409_CONFLICT,
    )


def _discard_seed_payload(path: str) -> None:
    """Drop a stored seed payload whose import never produced a job row.

    The retention purge reclaims payloads by walking ``ProgramImportJob`` rows,
    so an object written for a request that then refused is invisible to it
    permanently. Best-effort: a storage error here must not turn a clean 409 into
    a 500, and a leaked object is recoverable by an operator while a wrong status
    code is not.
    """
    import logging

    from django.core.files.storage import default_storage

    try:
        default_storage.delete(path)
    except Exception:  # pragma: no cover - storage drift; the 409 still stands
        logging.getLogger(__name__).warning("could not discard orphaned seed payload %s", path)


def _read_seed_json_body(
    request: Request, max_bytes: int, too_large: _SeedPayloadProblem
) -> tuple[Any, _SeedPayloadProblem | None]:
    """Read a seed document from a raw JSON request body.

    This path used to be capped only by DATA_UPLOAD_MAX_MEMORY_SIZE (100 MB), so
    posting the same document as a body instead of a file bypassed
    SEED_MAX_UPLOAD_MB entirely. Gate on the raw bytes: ``request.body`` is the
    undecoded payload, so this measures what actually arrived rather than a
    declared Content-Length that may be absent under chunked transfer-encoding.

    A declared Content-Length over the cap is refused first, before a byte is read.
    Past that, the body reaches here already read under the ``bulk`` tier of
    ``core.request_body_limits`` (10 MiB, above the 2 MiB global
    ``DATA_UPLOAD_MAX_MEMORY_SIZE``), which is what lets a raw-JSON seed use the
    same SEED_MAX_UPLOAD_MB as a multipart one (#2421, #4383). A body that still
    trips the global ceiling (sent without Content-Length) is reported as too
    large rather than handed to ``request.data``, which would hit the same ceiling
    as an opaque 400.
    """
    from django.core.exceptions import RequestDataTooBig

    try:
        declared = int(request.META.get("CONTENT_LENGTH") or 0)
    except (TypeError, ValueError):
        declared = 0
    if declared > max_bytes:
        return None, too_large
    try:
        raw = request.body
    except RequestDataTooBig:
        return None, too_large
    except Exception:
        # Stream already consumed (a multipart request with no ``file`` part
        # reaches here). Fall back to the parsed form data, which is bounded by
        # DATA_UPLOAD_MAX_MEMORY_SIZE and carries no document.
        raw = None

    if raw is None:
        data = request.data
    else:
        if len(raw) > max_bytes:
            return None, too_large
        try:
            data = json.loads(raw.decode("utf-8")) if raw else request.data
        except (json.JSONDecodeError, UnicodeDecodeError) as exc:
            return None, _SeedPayloadProblem(
                detail=f"Request body is not valid JSON: {exc}",
                is_document_level=True,
            )

    if hasattr(data, "items"):
        # On the multipart path the control fields sit beside ``file`` and never
        # touch the document. On the JSON-body path there is only one object, so
        # they arrive *inside* it — and the seed schema is
        # ``additionalProperties: false``, which would reject the whole document
        # with "'replace' was unexpected". Strip them here so both request shapes
        # present the same document to the validator.
        return {k: v for k, v in data.items() if k not in _SEED_CONTROL_FIELDS}, None
    return data, None


def _decrypt_upload(upload: Any, passphrase: Any) -> tuple[Any, _SeedPayloadProblem | None]:
    """Decrypt a passphrase-encrypted export bundle (#2400) into a temp file."""
    import tempfile

    from trueppm_api.apps.projects.export_crypto import ExportCryptoError, decrypt_stream

    if not isinstance(passphrase, str) or not passphrase:
        return None, _SeedPayloadProblem(
            detail="This bundle is encrypted. Enter its passphrase to import it.",
            is_document_level=False,
        )
    plain = tempfile.SpooledTemporaryFile(max_size=8 * 1024 * 1024)  # noqa: SIM115
    try:
        decrypt_stream(upload, plain, passphrase)
    except ExportCryptoError as exc:
        plain.close()
        return None, _SeedPayloadProblem(detail=str(exc), is_document_level=False)
    plain.seek(0)
    return plain, None


def _read_seed_multipart(
    request: Request, max_bytes: int, too_large: _SeedPayloadProblem
) -> tuple[Any, _SeedPayloadProblem | None]:
    """Read a seed document from the multipart ``file`` part."""
    upload = request.FILES.get("file")
    if upload is None:
        return request.data, None

    # Bound the in-memory parse: an authenticated user must not be able
    # to exhaust memory with a giant upload (mirrors the MSP importer).
    if upload.size is not None and upload.size > max_bytes:
        return None, too_large
    # An encrypted bundle (#2400) is decrypted with the passphrase sent beside it, into
    # a temp file that is discarded with the request; the passphrase is not stored.
    # Ciphertext is bounded by the upload cap, so the plaintext is too.
    head = upload.read(len(AGE_MAGIC))
    upload.seek(0)
    if is_encrypted(head):
        fields = request.data
        passphrase = fields.get("passphrase") if isinstance(fields, dict) else None
        upload, problem = _decrypt_upload(upload, passphrase)
        if problem is not None:
            return None, problem
    # An export bundle (.tar.gz, gzip magic) is verified against its integrity
    # manifest before anything is read from it (#2399): a mismatch is a 400 at file
    # level, so nothing is persisted. A bundle without digests still imports.
    if upload.read(2) == b"\x1f\x8b":
        upload.seek(0)
        from trueppm_api.apps.projects.export_integrity import (
            ArchiveIntegrityError,
            verify_archive,
        )

        try:
            result = verify_archive(upload, seed_max_bytes=max_bytes)
        except ArchiveIntegrityError as exc:
            return None, _SeedPayloadProblem(
                detail=f"Export bundle failed its integrity check: {exc}",
                is_document_level=False,
            )
        if result.seed_bytes is None:
            return None, _SeedPayloadProblem(
                detail="Export bundle contains no seed.json.", is_document_level=False
            )
        raw = result.seed_bytes
    else:
        upload.seek(0)
        raw = upload.read()
    try:
        return json.loads(raw.decode("utf-8")), None
    except (json.JSONDecodeError, UnicodeDecodeError) as exc:
        return None, _SeedPayloadProblem(
            detail=f"Uploaded file is not valid JSON: {exc}",
            is_document_level=True,
        )


def _read_seed_payload(request: Request) -> tuple[Any, _SeedPayloadProblem | None]:
    """Read a seed document from a multipart ``file`` or a raw JSON body.

    Shared by the real import and the dry run so the two cannot drift on the
    upload ceiling or the accepted request shapes — a dry run whose parse rules
    differ from the import's would answer a question nobody asked.
    """
    from django.conf import settings

    max_bytes = settings.SEED_MAX_UPLOAD_MB * 1024 * 1024
    too_large = _SeedPayloadProblem(
        detail=f"Seed file too large. Maximum: {settings.SEED_MAX_UPLOAD_MB} MB.",
        is_document_level=False,
    )

    # Branch on the declared content type, NOT on ``request.FILES``. Reading
    # ``FILES`` on a DRF Request calls ``_load_data_and_files()``, which runs the
    # parser — so probing it first would perform the very JSON parse this
    # function exists to bound, and any size check after it could only change the
    # response, never the memory cost.
    if not (request.content_type or "").startswith("multipart/"):
        return _read_seed_json_body(request, max_bytes, too_large)
    return _read_seed_multipart(request, max_bytes, too_large)


class SeedValidateThrottle(UserRateThrottle):
    """Caps seed dry runs per account (#2418).

    Deliberately *not* a :class:`_SeedImporterThrottle` subclass: the dry run
    never reaches the importer, so it carries none of the teardown-and-rebuild
    cost that bucket exists to bound. It still needs a bound of its own —
    JSON-Schema validation is CPU proportional to a caller-sized document — but
    a looser one, and in a separate bucket so iterating on a file until it
    validates cannot exhaust the allowance for importing the file that finally
    passes.
    """

    scope = "seed_validate"


def _seed_replace_conflict(*, allow_null: bool = False, required: bool = True) -> Any:
    """A fresh schema for "the program a confirmed re-import would tear down".

    A factory rather than a module constant because the same shape is nested
    inside two different response envelopes (the ``409`` refusal and the dry
    run's ``replaces`` key), and a DRF serializer instance binds to one parent —
    sharing a single instance across both would be a latent binding bug.

    The counts are the substance of it: a program *name* is not enough
    information to consent to destroying 812 tasks (ADR-0726 §1).

    ``allow_null`` differs per envelope and must not be hoisted into the shared
    shape: a ``409`` refusal always names the conflict that caused it, while the
    dry run reports ``null`` whenever nothing collides — which is its ordinary
    answer, not an edge case (#2649).
    """
    return inline_serializer(
        "SeedReplaceConflict",
        {
            "program_id": serializers.UUIDField(),
            "name": serializers.CharField(),
            "code": serializers.CharField(),
            "project_count": serializers.IntegerField(),
            "task_count": serializers.IntegerField(),
        },
        allow_null=allow_null,
        required=required,
    )


SEED_REPLACE_CONFLICT_RESPONSE = inline_serializer(
    "SeedReplaceConflictResponse",
    {
        "detail": serializers.CharField(),
        "code": serializers.CharField(),
        # Absent on ``seed_slug_taken`` (ADR-1237): that refusal names no program,
        # because the one holding the key may be invisible to the caller.
        "conflict": _seed_replace_conflict(required=False),
    },
)

# The ``429`` envelope. Both refusals on this endpoint answer 429 and both carry
# ``detail``, but only the concurrency bound carries ``code`` — DRF's own
# throttle response has no code — so it is optional here rather than required
# (#2615).
SEED_IMPORT_REFUSED_RESPONSE = inline_serializer(
    "SeedImportRefusedResponse",
    {
        "detail": serializers.CharField(),
        "code": serializers.CharField(required=False),
    },
)

# The ``202`` envelope (ADR-0726 §6). ``program_id`` exists the moment this
# returns — the shell is created inside the request — so a client can navigate
# straight to it while the subtree is still building.
SEED_IMPORT_QUEUED_RESPONSE = inline_serializer(
    "SeedImportQueuedResponse",
    {
        "queued": serializers.BooleanField(),
        "program_id": serializers.UUIDField(),
        "import_request_id": serializers.UUIDField(
            help_text=(
                "Handle of the queued import. Poll "
                "GET /programs/{program_id}/import/jobs/{import_request_id}/ until "
                "its status is terminal."
            )
        ),
        "replaced_program_id": serializers.UUIDField(allow_null=True),
    },
)


# Response envelope for the seed dry run (#2418).
#
# ``valid`` is the answer; ``errors`` is the complete JSON-path-anchored
# diagnostic list (empty when valid). The remaining fields echo what the
# *document claims to be*, so an operator can confirm they grabbed the right
# file before pointing a wipe-then-recreate import (ADR-0109) at a live program
# slug — they are read defensively and may be ``null`` on a document too
# malformed to state them.
#
# Declared via ``inline_serializer`` rather than a Serializer subclass because
# the envelope's ``errors`` key would shadow ``Serializer.errors``, the base
# property DRF uses to report validation failures. This serializer only ever
# describes a response shape — it is never instantiated to validate input — but
# a field named after a base-class property is a trap for whoever tries later.
SEED_VALIDATE_RESPONSE = inline_serializer(
    "SeedValidateResponse",
    {
        "valid": serializers.BooleanField(),
        "errors": serializers.ListField(child=serializers.CharField()),
        "schema_version": serializers.CharField(allow_null=True),
        "program_slug": serializers.CharField(allow_null=True),
        "program_name": serializers.CharField(allow_null=True),
        "project_count": serializers.IntegerField(),
        "task_count": serializers.IntegerField(),
        "resource_count": serializers.IntegerField(),
        # ADR-0726 §7: what importing this document would tear down, or null.
        # Computed at the view layer, never inside ``inspect_seed`` — that
        # function is pure and lives in a module that never imports the ORM, and
        # the dry run's "persists nothing" guarantee is structural because of it.
        #
        # Nullable, and that is the common case (#2649): ``preview_replacement``
        # answers ``None`` for a free slug, a slug owned by someone else, and any
        # document too malformed to state one — so a client must treat the key as
        # present-but-null, never as proof of a collision.
        "replaces": _seed_replace_conflict(allow_null=True),
    },
)


class LoadSampleResponseSerializer(serializers.Serializer[Any]):
    """Response envelope for the load-sample action (#1054).

    ``landing_project_id`` is the project whose first open sprint was assigned to
    the caller — the board a contributor should land on so their assigned work is
    immediately visible; ``null`` when the sample has no open sprint (e.g. the
    waterfall-only sample), in which case the client falls back to the program
    overview. ``sample_key`` echoes the loaded sample so the client renders the
    matching "Start exploring" guidance without having to guess the default.
    """

    program = ProgramSerializer()
    landing_project_id = serializers.UUIDField(allow_null=True)
    sample_key = serializers.CharField()


class ShiftSampleDatesResponseSerializer(serializers.Serializer[Any]):
    """Response envelope for the shift-sample-dates action (#3481, ADR-1175).

    ``shifted`` is False — with a ``200``, not an error — when the sample is
    already current. Re-anchoring is idempotent by construction (the anchor
    advances with the rows), so a second press is a legitimate no-op rather than a
    fault, and the client renders "already current" instead of a failure.

    ``days`` is the derivation the UI shows the user: a bulk date move that cannot
    say *how far* everything moved is exactly the number a delivery manager cannot
    defend. ``rows_shifted`` counts rows rewritten, not date columns (see
    ``ShiftReport``), and ``projects`` is how many projects were re-queued for CPM.
    """

    shifted = serializers.BooleanField()
    days = serializers.IntegerField()
    anchor_date = serializers.DateField()
    rows_shifted = serializers.IntegerField()
    projects = serializers.IntegerField()


def _broadcast_projects_updated(project_ids: list[str]) -> None:
    """Fan ``project_updated`` out to each project's own channel group.

    One deferred callback for a whole bulk apply. The sends themselves stay
    per-project because each is a distinct channel group — there is no group to
    collapse them into — but the callback registration, and any future batching of
    the replay-buffer write, has a single place to live.
    """
    from trueppm_api.apps.sync.broadcast import broadcast_board_event

    for project_id in project_ids:
        broadcast_board_event(project_id, "project_updated", {"id": project_id})


# ProgramViewSet configures SearchFilter + OrderingFilter for its own `list` route, and
# drf-spectacular consequently publishes `search` and `ordering` on EVERY list-shaped
# operation on the viewset — including custom @actions, which build their own querysets
# and never call `self.filter_queryset()`. The parameters were accepted, documented, and
# dropped on the floor: worse than a 400, because nothing signals that they did nothing
# (#3420). An action either honors them (see `projects`) or undeclares them with this.
_UNDECLARE_FILTER_PARAMS = [
    OpenApiParameter("search", exclude=True),
    OpenApiParameter("ordering", exclude=True),
]


def _group_contention_assignments(
    rows: Iterable[Any], window_start: datetime.date, window_end: datetime.date
) -> list[dict[str, Any]]:
    """Group assignment rows into per-resource span dicts, each span tagged with its project."""
    from trueppm_api.apps.resources.capacity import (
        capacity_fields,
        capacity_periods,
        member_baselines,
        own_capacity,
    )

    baselines = member_baselines()
    resources_map: dict[str, dict[str, Any]] = {}
    for assignment in rows:
        resource = assignment.resource
        rid = str(resource.id)
        if rid not in resources_map:
            # ``email`` is deliberately absent (#3599). This dict bypasses
            # ``ResourceSerializer.to_representation``, which is where the #891
            # harvest control lives, so echoing it here re-opened that control
            # to anyone who can reach a project they created themselves.
            profile = own_capacity(resource, baselines)
            resources_map[rid] = {
                "id": rid,
                "name": resource.name,
                # No single project's override applies across several projects (#3574),
                # and the source says so rather than leaving it to the docs.
                **capacity_fields(profile.lowest(window_start, window_end)),
                "capacity_periods": capacity_periods(profile),
                "tasks": [],
            }
        task = assignment.task
        resources_map[rid]["tasks"].append(
            {
                "assignment_id": str(assignment.id),
                "id": str(task.id),
                "qualified_id": format_qualified_task_ref(task),
                "name": task.name,
                "project_id": str(task.project_id),
                "project_name": task.project.name,
                "early_start": task.early_start.isoformat() if task.early_start else None,
                "early_finish": task.early_finish.isoformat() if task.early_finish else None,
                # ADR-0752: the task's SPAN start, read-only CPM output.
                # Null until the next recalculation after upgrade; the
                # client falls back to early_start (same fallback the
                # Coalesce above applies server-side for windowing).
                "scheduled_start": task.scheduled_start.isoformat()
                if task.scheduled_start
                else None,
                "units": str(assignment.units),
                "status": task.status,
            }
        )

    # Restore in Python the ordering the query no longer does in SQL
    # (ADR-1118): resources by name, then each resource's spans by source
    # project name and span start. `sorted` is stable and the DB already
    # ordered within a resource by (project_id, early_start), so ties resolve
    # deterministically. `early_start` is nullable — unscheduled spans sort
    # last, matching Postgres' ASC NULLS LAST.
    for row in resources_map.values():
        row["tasks"].sort(
            key=lambda t: (
                t["project_name"],
                t["early_start"] is None,
                t["early_start"] or "",
            )
        )
    return sorted(resources_map.values(), key=lambda r: r["name"])


#: Rollup KPIs computed against the active baseline: both variances and the SPI-proxy
#: schedule band.
_BASELINE_ROLLUP_KPIS: tuple[str, ...] = (
    "baseline_variance",
    "schedule_variance",
    "schedule_health",
)

#: Withheld from a rollup row without Baselines read. ``commitment_date`` is the active
#: baseline's finish, falling back to the program target date; the row does not say
#: which, so every commitment field goes: over-withholding a program target is the safe
#: side of a read the agent cannot tell apart.
_BASELINE_ROLLUP_ROW_FIELDS: tuple[str, ...] = (
    "schedule_health",
    "spi",
    "spi_basis",
    "commitment_date",
    "p80_delta_vs_commitment_days",
    "p80_delta_vs_commitment_reason",
    # The engine band frozen on the latest update was measured against the commitment.
    "latest_update.computed_health",
)


def _program_gone_response() -> Response:
    """404 for a program deleted between ``get_object()`` and the action's row lock.

    Same body as ``get_object()``'s own miss, so losing the race is
    indistinguishable from arriving after the delete.
    """
    return Response(
        {"detail": "No Program matches the given query."}, status=status.HTTP_404_NOT_FOUND
    )


def _lock_live_program(program_id: uuid.UUID) -> Program | None:
    """Lock a program row that is still live; ``None`` if it was deleted (#5260).

    Needs an open transaction (``ATOMIC_REQUESTS`` supplies it). The lock is
    ``FOR NO KEY UPDATE`` on purpose: a member add holds a membership row lock and
    then inserts a row referencing the program (``FOR KEY SHARE``), while
    sponsorship transfer takes this lock and then that membership row. A plain
    ``FOR UPDATE`` would conflict with the key share and let the two deadlock. It
    still conflicts with both the soft and the hard delete.
    """
    return (
        Program.objects.select_for_update(no_key=True)
        .filter(pk=program_id, is_deleted=False)
        .first()
    )


#: The program band's fields. Each project's band is its P80 against, first, its active
#: baseline's finish, so all of them are Baselines data to an agent.
_PROGRAM_HEALTH_BASELINE_FIELDS: tuple[str, ...] = (
    "health_band",
    "band_basis",
    "health_reason",
    "health_as_of",
    "derivation",
)


class ProgramViewSet(
    TotalOrderPageMixin,
    DetailLookupIgnoresSearchMixin[Program],
    McpReadableViewMixin,
    IdempotencyMixin,
    viewsets.ModelViewSet[Program],
):
    """CRUD for programs.

    URL: ``/api/v1/programs/``

    Permission matrix (ADR-0070 §RBAC):
      list      — IsAuthenticated; queryset filtered to programs the caller is a member
                  of, plus WORKSPACE-visible programs for an active workspace member
                  (ADR-1434)
      retrieve  — IsProgramMemberOrWorkspaceVisible (Viewer+, or a read-only
                  WORKSPACE program, ADR-1434)
      create    — IsAuthenticated; caller auto-becomes OWNER via ``create_program``
      update    — IsProgramAdmin
      destroy   — IsProgramOwner; soft-deletes the program and detaches its projects in
                  one transaction (memberships are left in place)

    Reduced shape for non-members: a caller who is not a member of a WORKSPACE-visible
    program receives a summary record from list and retrieve that omits the member-only
    fields ``created_by``, ``effective_calendar``, ``lead_detail``, ``member_count`` and
    ``project_count``. The schema lists those fields as required for the full record, so
    clients must treat them as optional.
    """

    # ADR-0678 (#2482): Program rows are filtered on the program's own denial, but
    # five detail actions read CHILD PROJECT data — schedule, rollup, projects,
    # task_search, resource_contention — which the row filter cannot reach. Each
    # scopes explicitly; see ADR-0678 threat-model finding T1.
    mcp_scope = McpScope.AGGREGATE
    # Capability scope areas per action (#4814). Resource contention is the program
    # twin of ``ProjectViewSet.resource_allocation`` (per-resource spans and units), so
    # it is a Resources read. The JSON export and the bundle download carry every
    # area's data in one response, so they need all of them. Everything else is
    # Schedule.
    # Schedule-area actions that embed another area's fields and withhold them from an
    # agent without that area (#5118); read by the classification test.
    # The declaration drives the strip (``apply_agent_strips``). Each Baselines figure is
    # the active baseline subtracted from, or divided into, the live plan: the variance
    # KPIs, the SPI-proxy schedule band and every figure reduced from it (the headline
    # program health and its reason, the on-track count, each row's band and
    # commitment fields).
    agent_strips: ClassVar[dict[str | None, dict[str, tuple[str, ...]]]] = {
        "health_summary": {"baselines": _PROGRAM_HEALTH_BASELINE_FIELDS},
        "rollup": {
            "resources": (
                "kpis.cost_variance",
                "kpis.budget_utilization",
                "definitions.cost_variance",
                "definitions.budget_utilization",
            ),
            "dependencies": (
                "summary.cross_project_link_count",
                "definitions.cross_project_link_count",
                "summary.slipping_cross_project_link_count",
                "definitions.slipping_cross_project_link_count",
            ),
            "baselines": (
                *(f"kpis.{key}" for key in _BASELINE_ROLLUP_KPIS),
                *(f"definitions.{key}" for key in _BASELINE_ROLLUP_KPIS),
                "program_health",
                "program_health_reason",
                "definitions.program_health",
                # Each project's band is its P80 against, first, its baseline's finish.
                *_PROGRAM_HEALTH_BASELINE_FIELDS,
                "definitions.health_band",
                "summary.projects_on_track",
                "definitions.projects_on_track",
                # A count of links whose predecessor is behind its baseline.
                "summary.slipping_cross_project_link_count",
                "definitions.slipping_cross_project_link_count",
                # Chosen by the SPI-proxy band, so the choice itself is baseline-derived.
                "critical_project",
                "definitions.critical_project",
                *(f"projects[].{key}" for key in _BASELINE_ROLLUP_ROW_FIELDS),
            ),
        },
        # The merged graph's leaf-level edges are Dependencies data. Tasks, the
        # program-true dates and the critical path stay.
        "schedule": {"dependencies": ("links", "cross_project_edge_count")},
        # The project count of baselines is Baselines data on a Schedule-area directory row.
        # Likewise the live edge count is Dependencies data.
        "projects": {"baselines": ("baseline_count",), "dependencies": ("dependency_count",)},
    }
    agent_action_areas: ClassVar[dict[str, str | tuple[str, ...]]] = {
        "resource_contention": "resources",
        "export": ALL_AREAS,
        "export_job_download": ALL_AREAS,
    }

    # `schedule` runs the deterministic CPM over every member project's merged graph
    # on each read (#2839), so an mcp:read token gets the compute bucket on that
    # action; the cheap CRUD reads stay on the baseline mcp_read bucket.
    mcp_compute_heavy_actions = frozenset({"schedule"})

    serializer_class = ProgramSerializer
    pagination_class = DirectoryPagination

    # ADR-1434: the actions whose queryset admits a WORKSPACE program for a
    # non-member. ``ProgramSerializer`` reads it too, to return only the summary
    # record to that caller (§6).
    workspace_visible_actions: frozenset[str] = frozenset({"list", "retrieve"})
    # Parity with ProjectViewSet: name/code substring search so the program
    # switchers and command palette stay findable past the default page (ADR-0401).
    filter_backends = [filters.SearchFilter, filters.OrderingFilter]
    search_fields = ["name", "code"]
    ordering_fields = ["name"]

    # Sponsorship transfer promotes a member to OWNER (#3847). The seed and bundle
    # exports dump every member project verbatim, un-field-gated, and a token-pulled
    # copy outlives revoking the token, so they are session/JWT-only like the workspace
    # export (#4928). Read by get_permissions and the OpenAPI schema so the two cannot
    # drift.
    token_refused_actions = frozenset(
        {
            "transfer_sponsorship",
            "export",
            "export_jobs",
            "export_job_detail",
            "export_job_download",
        }
    )

    def get_permissions(self) -> list[BasePermission]:
        # ADR-0186 §E: append the read-only MCP token guards around the
        # action-specific RBAC list so a mcp:read token is confined to safe
        # methods on every action (no write-branch leak); human auth passes both.
        refused: list[BasePermission] = (
            [IsNotTokenAuthenticated()]
            if self.action in self.token_refused_actions
            else [IsNotTokenForCommitment()]
            if self.action in ("create", "update", "partial_update")
            else []
        )
        rbac = (
            self._trash_permissions()
            if self.action in ("trash", "restore")
            else self._rbac_permissions()
        )
        return [*rbac, *refused, *self.mcp_token_guards()]

    def _trash_permissions(self) -> list[BasePermission]:
        # Program Trash (#2587), split out of _rbac_permissions to keep that
        # dispatch inside its complexity budget. ``trash`` is a membership-scoped
        # list built in the action body (``_trashed_queryset``), so it needs only an
        # identity. ``restore`` cannot use IsProgramOwner — a trashed program confers
        # no role through ``_program_membership_role`` — so it reads the surviving
        # membership row through IsTrashedProgramOwner. No IsProgramNotClosed: a
        # closed program that was deleted must still be recoverable.
        if self.action == "restore":
            return [IsAuthenticated(), IsTrashedProgramOwner()]
        return [IsAuthenticated()]

    def _rbac_permissions(self) -> list[BasePermission]:
        # Bootstrap actions: no program exists yet for these to be scoped against
        # (create mints one; import_seed/validate_import work from a standalone seed
        # document and load_sample from a bundled fixture, none an existing
        # program), so there is no membership to check — "any authenticated user
        # may create a program" (ADR-0070 §RBAC) extends to its three seed/sample-
        # driven equivalents. Named explicitly rather than left to the fallback
        # below so the fallback can fail closed for everything else (#2939): these
        # are not the same case as an existing-program write, and conflating them
        # would either 403 legitimate program creation or silently re-open the gap
        # this branch exists to close.
        if self.action in ("create", "import_seed", "validate_import", "load_sample"):
            return [IsAuthenticated()]
        # bulk_project_fields shares update/partial_update's exact gate (ADR-0161:
        # program-admin authority over the program's own projects; the program PK
        # in the URL is the IDOR boundary, and closed programs are not
        # bulk-editable) — merged into one branch to keep this dispatch's branch
        # count in budget (#2939 added the bootstrap-action branch below).
        if self.action in ("update", "partial_update", "bulk_project_fields"):
            return [IsAuthenticated(), IsProgramAdmin(), IsProgramNotClosed()]
        if self.action == "bulk_fields":
            # Workspace → programs matrix (ADR-0161): org-level workspace-admin authority.
            # Program has no workspace FK — the workspace is the singleton — so this is the
            # org-wide admin gate, not a per-program one.
            return [IsAuthenticated(), IsWorkspaceAdmin()]
        if self.action in (
            "destroy",
            "close",
            "reopen",
            "transfer_sponsorship",
            "split",
            "split_drafts",
            "remove_sample",
            "shift_sample_dates",
        ):
            # Owner-only. The first six are lifecycle actions that bypass the
            # IsProgramNotClosed gate via the class's _CLOSE_BYPASS_ACTIONS set —
            # otherwise an Owner could never reopen or delete a closed program.
            #
            # `shift_sample_dates` (#3481) shares the permission LIST but is
            # deliberately absent from that bypass set, so IsProgramNotClosed
            # genuinely binds for it: teardown must survive a closed program, while
            # re-anchoring a closed program's dates is meaningless. The branch is
            # shared rather than split because the difference lives in
            # _CLOSE_BYPASS_ACTIONS, not here — a second branch returning an
            # identical list would imply a distinction this function does not make.
            #
            # IsOrgAdmin / IsOrgScheduler are NOT usable for any of these: both are
            # effectively "any authenticated user" (self-grantable via project
            # create, #3569). shift_sample_dates bulk-rewrites every dated row in a
            # program, so its gate has to be a real object-level one.
            #
            # get_permissions() appends mcp_token_guards() around this list, which
            # is what keeps a read-scoped agent token off a durable bulk write —
            # OSS agents ship read + schedule:simulate only (ADR-0112).
            return [IsAuthenticated(), IsProgramOwner(), IsProgramNotClosed()]
        if self.action in ("rollup_config", "risk_policy"):
            # Method-level split: GET is read-open to any program member
            # (closed programs remain readable for audit/forensics); PATCH
            # requires admin and is blocked on closed programs. DRF evaluates
            # permissions before dispatch, so the discriminator is the HTTP
            # method on the request.
            if self.request.method == "PATCH":
                return [IsAuthenticated(), IsProgramAdmin(), IsProgramNotClosed()]
            return [IsAuthenticated(), IsProgramMember()]
        if self.action in ("rollup", "schedule", "methodology_provenance"):
            # Computed overview rollup / merged program schedule — read-only. Open
            # to any program member, including on closed programs (overview and the
            # cross-project schedule stay available for forensics/archival).
            # Per-project task redaction inside the schedule payload (ADR-0120 D5)
            # is enforced in the action body, not here — a program member who cannot
            # read a member project still reaches the endpoint but sees only that
            # project's ExternalTaskCards.
            return [IsAuthenticated(), IsProgramMember()]
        if self.action == "export":
            # Program seed export — Admin+ for BOTH the GET sync JSON seed and the
            # POST async .tar.gz bundle (#1957, mirroring the project-side gate).
            # The seed dumps team-private data raw across every member project
            # (story points, committed/completed/capacity velocity, per-member
            # effort) with no ADR-0104 field-gating (deferred to 0.5, #1959), so a
            # Viewer/Member reaching it is a bulk ADR-0104 bypass. Bulk export at
            # program grain is a program-admin action. Stays available on closed
            # programs (portability for archival/forensics).
            #
            # McpProgramExportConsent (#3014) governs the GET seed for AGENT callers
            # only: the seed carries every member project's rows verbatim, so without
            # it an mcp:read token reads through the parent what a child team closed
            # to agents. It runs before the token refusal (#4928), so its refusal wins
            # when a child opted out; every token is refused on this route either way.
            # No effect on any human.
            #
            # Program Admin authority does not extend to a member project's content
            # (#4310, ADR-0161 amendment): the export body includes only the member
            # projects the caller holds project Admin or above on (#5303), enforced in
            # ``export_program`` and the async bundle builder, not here.
            return [IsAuthenticated(), IsProgramAdmin(), McpProgramExportConsent()]
        if self.action in ("export_jobs", "export_job_detail"):
            # Async program export bundle list / poll (#1958, ADR-0219): Admin+,
            # matching the POST enqueue. Available on closed programs; object-level
            # cross-program IDOR (a job_id from another program) is closed in the
            # action bodies via program-scoped lookups.
            #
            # These two report job status, size and timestamps — program-level
            # bookkeeping that names no child project's contents (#3014) — so
            # withholding them behind McpProgramExportConsent would cost an agent
            # the ability to poll a job while protecting nothing.
            return [IsAuthenticated(), IsProgramAdmin()]
        if self.action == "export_job_download":
            # Same Admin+ floor and closed-program availability as the list / poll
            # above, but only the download streams child-project data (#3014), so it
            # additionally carries the agent export-consent gate.
            return [IsAuthenticated(), IsProgramAdmin(), McpProgramExportConsent()]
        if self.action in ("import_job_detail", "mention_reach"):
            # import_job_detail — poll one seed import job (ADR-0726). Admin+,
            # matching the export job poll: the summary reports the program's entity
            # counts, and the error detail can echo validation diagnostics naming
            # projects and tasks the caller must already be entitled to see. The
            # importing caller is the program's OWNER by construction, so this never
            # locks anyone out of a job they started. Object-level cross-program IDOR
            # is closed in the action body via the program-scoped lookup.
            #
            # mention_reach — who @program-stakeholders actually reaches (ADR-0697).
            # Admin+, matching the external-stakeholder registry's own floor
            # (ADR-0264 §3) — the strip this backs only ever renders beside a list
            # the caller can already read, so a lower floor buys nothing, and the
            # internal arm is a partial disclosure of membership across projects the
            # caller may hold no grant on (ADR-0070's explicit-grants boundary). No
            # IsProgramNotClosed: it is a read, and a closed program's alias stays
            # inspectable for forensics.
            #
            # Merged into one branch because the two share an identical permission
            # list; keeps this dispatch's branch count in budget.
            return [IsAuthenticated(), IsProgramAdmin()]
        if self.action == "resource_contention":
            # Resource allocation/contention data is Scheduler+ even on read
            # (web-rule 94, matching the per-project resource-allocation gate);
            # a Viewer or Member must not see who is staffed where.
            return [IsAuthenticated(), IsProgramScheduler()]
        if self.action == "retrieve":
            # The program RECORD honors visibility (ADR-1434): a WORKSPACE program is
            # retrievable, read-only, by any active workspace member. The detail
            # actions below read child-project data and stay member-only.
            return [IsAuthenticated(), IsProgramMemberOrWorkspaceVisible(), IsProgramNotClosed()]
        if self.action in ("projects", "integrations_summary", "task_search"):
            # ``task_search`` backs the cross-project dependency picker (ADR-0120
            # D5): a create-assist read, gated exactly like ``projects`` — any
            # program member. ``IsProgramNotClosed`` is a no-op for the GET (it
            # only blocks writes) but is kept for parity with this read group; a
            # closed program is still browsable. The real authorization is the
            # per-project readability narrowing inside the action body (only
            # projects the caller can read are searched), which enforces the D5
            # "creator needs read access to both tasks" rule — the edge itself is
            # created later via the per-project ``/dependencies/`` POST, not here.
            return [IsAuthenticated(), IsProgramMember(), IsProgramNotClosed()]
        # Membership-bound, not bare IsAuthenticated (#2939): every action that
        # legitimately needs no program scope is named above. A future @action
        # landing here unnamed is therefore either a detail=True route (get_object()
        # still runs the real membership check, matching prior behavior exactly) or
        # a GET (`_unresolved_scope_allows` allows safe methods on an unscoped
        # route, same as any other top-level list) — both unaffected — or an unsafe
        # detail=False write, which `_unresolved_scope_allows` (#3767) now DENIES
        # by default instead of silently inheriting bare-authenticated access.
        return [IsAuthenticated(), IsProgramMember()]

    def perform_update(self, serializer: serializers.BaseSerializer[Program]) -> None:
        # ADR-0441: reassigning a program's working calendar (a different default, or
        # cleared to inherit the workspace) re-points every member project that sets no
        # calendar of its own, so capture the before-value and fan out a CPM recompute
        # to the inheriting projects only when ``calendar`` actually changes. Other
        # program-field edits (name, methodology, sharing, …) never touch scheduling.
        # A program ``methodology`` change deliberately sends no surface notice (#3292):
        # under SUGGEST each project's own NOT-NULL value wins, so no child project's
        # effective preset moves and there is nothing to announce.
        if serializer.instance is not None:
            self._relock_for_token(serializer.instance)
        old_calendar_id = serializer.instance.calendar_id if serializer.instance else None
        instance = serializer.save()
        if instance.calendar_id != old_calendar_id:
            from trueppm_api.apps.projects.views import _recalc_projects_for_program_calendar

            _recalc_projects_for_program_calendar(instance.pk, actor=self.request.user)

    def get_queryset(self) -> QuerySet[Program]:
        """Programs visible to the current user (those they have membership on).

        Annotates ``_my_role`` (caller's role on each program), ``project_count``,
        and ``member_count`` so the serializer can render the role chip and
        counts without N+1 queries.
        """
        user = self.request.user
        if not (user and user.is_authenticated):
            return Program.objects.none()

        my_role_sq = ProgramMembership.objects.filter(
            program=OuterRef("pk"),
            user=user,
            is_deleted=False,
        ).values("role")[:1]

        # Live member headcount as a correlated Subquery, NOT an aggregate over the
        # ``memberships`` join (#3471). The visibility scope below is an ``Exists``
        # probe rather than a ``memberships__user=user`` join filter for the same
        # reason: a join filter narrows the joined rows to the caller's OWN
        # membership *before* any aggregate over that relation runs, so
        # ``Count("memberships", filter=...)`` counted exactly one row for every
        # program and the directory said "1 member" on a program with 16. An
        # ``Exists`` is a semi-join — it decides row visibility without constraining
        # the rows an aggregate would see — and keeping the count in its own
        # subquery also stops ``memberships`` fanning out against the ``projects``
        # join that ``project_count`` needs.
        member_count_sq = (
            ProgramMembership.objects.filter(program=OuterRef("pk"), is_deleted=False)
            .order_by()
            .values("program")
            .annotate(c=Count("pk"))
            .values("c")
        )

        # ADR-1434: list and retrieve also admit a WORKSPACE program for an active
        # workspace member. ``Exists | Q`` keeps both arms row predicates (no join),
        # so the OR cannot duplicate rows or disturb the aggregates below. Every
        # other action — including the detail actions that read child projects —
        # stays membership-only.
        member_scope = Exists(
            ProgramMembership.objects.filter(
                program=OuterRef("pk"),
                user=user,
                is_deleted=False,
            )
        )
        scope: Exists | Q = member_scope
        if getattr(self, "action", None) in self.workspace_visible_actions and (
            workspace_visibility_eligible(self.request)
        ):
            scope = member_scope | Q(visibility=Visibility.WORKSPACE)

        qs = (
            Program.objects.filter(is_deleted=False)
            .filter(scope)
            # select_related on ``lead`` so ProgramSerializer.lead_detail does not
            # incur one extra User query per program on list responses (#523).
            # select_related ``calendar`` + prefetch its exceptions so
            # ProgramSerializer.effective_calendar (ADR-0441, with holiday_count) does
            # not N+1 the program list. The workspace-tier calendar is the shared
            # singleton, resolved once via the serializer's ``_sharing_workspace`` cache.
            .select_related("lead", "calendar")
            .prefetch_related("calendar__exceptions")
            .annotate(
                _my_role=Subquery(my_role_sq),
                # Drafts are excluded (#2962/#3128) so this badge counts the same
                # set the drill-through lists. ``ProgramViewSet.projects`` already
                # applies ``visible_projects``, so counting drafts here would make
                # the directory say 3 and the tab it opens show 2 — a rollup count
                # that disagrees with its own detail.
                project_count=Count(
                    "projects",
                    distinct=True,
                    filter=Q(projects__is_deleted=False) & not_draft_q("projects"),
                ),
                member_count=Coalesce(Subquery(member_count_sq, output_field=IntegerField()), 0),
                _is_sample=Exists(
                    Project.objects.filter(program=OuterRef("pk"), is_sample=True, is_deleted=False)
                ),
            )
            .order_by("name")
        )
        if getattr(self, "action", None) in ("retrieve", "partial_update", "update"):
            # The key-rename cap (ADR-1237): the settings page reads this to make
            # the key field read-only at 10. Detail responses only, so the list
            # never pays a per-row count.
            from trueppm_api.apps.projects.models import ObjectKey

            retired_sq = (
                ObjectKey.objects.filter(program=OuterRef("pk"), is_current=False)
                .order_by()
                .values("program")
                .annotate(c=Count("pk"))
                .values("c")
            )
            qs = qs.annotate(
                _retired_key_count=Coalesce(Subquery(retired_sq, output_field=IntegerField()), 0)
            )
        # `is_pinned` for THIS caller (#2390, ADR-0627). Bound positionally to
        # `user`, so it can answer "did I pin it" and never "who pinned it".
        return annotate_is_pinned(qs, user, field="program")

    # -----------------------------------------------------------------------
    # CRUD
    # -----------------------------------------------------------------------

    def create(self, request: Request, *args: Any, **kwargs: Any) -> Response:
        # Pass serializer context so ``validate_lead`` can read ``request.user``:
        # on create the only member-to-be is the creator, so a lead supplied at
        # create must equal the creator (#2025).
        write = ProgramSerializer(data=request.data, context=self.get_serializer_context())
        write.is_valid(raise_exception=True)

        # Service-layer call wraps the Program + OWNER membership in a single
        # transaction — see ADR-0070 §Durable Execution.
        from trueppm_api.apps.projects.services import KeyAssignmentError

        try:
            program = create_program(
                name=write.validated_data["name"],
                description=write.validated_data.get("description", ""),
                methodology=write.validated_data.get("methodology", Methodology.HYBRID),
                created_by=request.user,
                lead=write.validated_data.get("lead"),
                # Blank or omitted derives a key from the name (ADR-1237 §1).
                code=write.validated_data.get("code", ""),
            )
        except KeyAssignmentError as exc:
            # A key taken between validation and insert (ADR-1237 §6): the same
            # field error validation would have given, never naming the holder.
            return Response({"code": [str(exc)]}, status=status.HTTP_400_BAD_REQUEST)

        # Re-fetch through the get_queryset so the response includes my_role
        # and the count annotations.
        fresh = self.get_queryset().get(pk=program.pk)
        return Response(
            ProgramSerializer(fresh, context=self.get_serializer_context()).data,
            status=status.HTTP_201_CREATED,
        )

    @extend_schema(
        summary="Dry-run: validate a JSON seed bundle without importing it",
        description=(
            "Runs the full seed validator — JSON-Schema conformance, referential "
            "integrity, node budgets, three-point estimate ordering — and returns "
            "every diagnostic it finds. **Persists nothing.**\n\n"
            'A document that fails validation is `200 {"valid": false}`, not a '
            "`400`: the request succeeded, the *document* is what failed, and the "
            "caller needs the diagnostics either way. A `400` here means the "
            "request itself was unusable (upload over the size ceiling).\n\n"
            "Same authorization as `POST /programs/import/` — a dry run parses an "
            "untrusted document and is not a lighter-privilege surface."
        ),
        responses={200: SEED_VALIDATE_RESPONSE},
    )
    @action(
        detail=False,
        methods=["post"],
        url_path="import/validate",
        throttle_classes=[SeedValidateThrottle],
    )
    def validate_import(self, request: Request) -> Response:
        """Validate a seed document and report every problem, importing nothing.

        The CSV importer has had a preview endpoint since #743; the JSON seed
        has had an equally good validator with no way to run it. That asymmetry
        matters because ``import_seed`` is wipe-then-recreate on the program
        slug (ADR-0109) — an operator pointing it at a live slug could not
        answer *"will this file be accepted?"* without committing to the
        destructive operation first (#2418).

        Persisting nothing is the contract, and it is structural rather than
        merely intended: this calls ``inspect_seed``, a pure function in a
        module that never imports the ORM, and never reaches the importer.

        Permission parity with ``import_seed`` is deliberate — both fall through
        to the ``get_permissions`` ``IsAuthenticated`` default. A dry run parses
        the same untrusted document under the same authorization; the only thing
        it withholds is the write.
        """
        from trueppm_api.apps.projects.seed import SeedReport, inspect_seed
        from trueppm_api.apps.projects.seed.replace import preview_replacement

        payload, problem = _read_seed_payload(request)
        if problem is not None and not problem.is_document_level:
            return Response({"detail": problem.detail}, status=status.HTTP_400_BAD_REQUEST)
        if problem is not None:
            report = SeedReport(
                valid=False,
                errors=[f"$: {problem.detail}"],
                schema_version=None,
                program_slug=None,
                program_name=None,
                project_count=0,
                task_count=0,
                resource_count=0,
            )
        else:
            report = inspect_seed(payload, today=project_today(None))

        # The destructive half of the answer (ADR-0726 §7). A dry run that says
        # "valid" while withholding "and it will move 3 projects to Trash" is
        # answering the less important question.
        body = asdict(report)
        body["replaces"] = preview_replacement(request.user, payload)
        return Response(body, status=status.HTTP_200_OK)

    def _seed_replace_refusal(
        self,
        user: Any,
        slug: str,
        *,
        replace: bool,
        expected_program_id: Any,
        candidates: list[Any] | None = None,
    ) -> Response | None:
        """The three ``409`` refusals, or ``None`` when the import may proceed.

        Shared between the unlocked pre-check (which decides the refusal before a
        payload is stored, so the ordinary confirm round-trip leaks nothing) and
        the locked re-check inside the transaction (which is authoritative and
        catches a collision created in between). Both must answer identically, so
        they call one function rather than two copies of the same three branches.
        """
        from trueppm_api.apps.projects.seed.replace import (
            describe_conflict,
            resolve_replace_candidates,
        )

        if candidates is None:
            candidates = resolve_replace_candidates(user, slug)
        if not candidates:
            return None

        if expected_program_id is not None:
            named = [p for p in candidates if str(p.pk) == str(expected_program_id)]
            if not named:
                return Response(
                    {
                        "detail": (
                            "expected_program_id does not name the program that would "
                            "be replaced — it may have changed since you checked."
                        ),
                        "code": "seed_replace_mismatch",
                        "conflict": describe_conflict(candidates[0]).as_dict(),
                    },
                    status=status.HTTP_409_CONFLICT,
                )
            candidates = named

        if not replace:
            return Response(
                {
                    "detail": (
                        f'A program you own already uses the code "{slug}". Re-importing '
                        "moves its projects to Trash, where each can be restored "
                        "individually as a standalone project; the program itself goes to "
                        "program Trash without its code. Confirm to continue."
                    ),
                    "code": "seed_replace_required",
                    "conflict": describe_conflict(candidates[0]).as_dict(),
                },
                status=status.HTTP_409_CONFLICT,
            )

        if len(candidates) > 1:
            # ``Program.code`` is non-unique by design, so one caller can
            # legitimately own two programs sharing this slug. A single
            # ``conflict`` object can name only one of them, so a bare
            # ``replace=true`` would destroy a program the caller was never shown,
            # never counted, and that no audit field records — exactly what
            # ``expected_program_id`` exists to prevent.
            return Response(
                {
                    "detail": (
                        f"You own {len(candidates)} live programs using the code "
                        f'"{slug}". Re-send with expected_program_id to name the one '
                        "to replace."
                    ),
                    "code": "seed_replace_ambiguous",
                    "conflicts": [describe_conflict(p).as_dict() for p in candidates],
                },
                status=status.HTTP_409_CONFLICT,
            )

        return None

    def _confirm_locked_replace(
        self,
        user: Any,
        slug: str,
        candidates: list[Any],
        *,
        replace: bool,
        expected_program_id: Any,
    ) -> tuple[list[Any], Response | None]:
        """Narrow locked replace candidates to the named program, or refuse with ``409``.

        Runs inside the import transaction after ``resolve_replace_candidates`` has
        locked the rows. ``expected_program_id`` narrows the teardown to the one
        program the caller named; without this the set the caller consented to and
        the set actually destroyed could differ — see the ambiguity refusal below.
        The caller discards the stored payload when a refusal is returned.
        """
        from trueppm_api.apps.projects.seed.replace import describe_conflict

        if expected_program_id is not None:
            named = [p for p in candidates if str(p.pk) == str(expected_program_id)]
            if not named:
                return candidates, Response(
                    {
                        "detail": (
                            "expected_program_id does not name the program that "
                            "would be replaced — it may have changed since you "
                            "checked."
                        ),
                        "code": "seed_replace_mismatch",
                        "conflict": describe_conflict(candidates[0]).as_dict(),
                    },
                    status=status.HTTP_409_CONFLICT,
                )
            candidates = named

        if not replace or len(candidates) > 1:
            # A collision that only appeared between the unlocked pre-check and
            # this locked resolve. Rare (it needs a concurrent create), so the
            # orphaned payload is cleaned up by the caller rather than
            # restructured around.
            refusal = self._seed_replace_refusal(
                user,
                slug,
                replace=replace,
                expected_program_id=expected_program_id,
                candidates=candidates,
            ) or Response(
                {"detail": "The replace could not be confirmed. Try again."},
                status=status.HTTP_409_CONFLICT,
            )
            return candidates, refusal

        return candidates, None

    @extend_schema(
        summary="Queue a JSON seed bundle as a new program",
        request=SeedImportRequestSerializer,
        responses={
            202: OpenApiResponse(
                response=SEED_IMPORT_QUEUED_RESPONSE,
                description=(
                    "Import queued (ADR-0726). The program shell exists at "
                    "`program_id` immediately; its projects and tasks are built in "
                    "the background. Poll GET /programs/{program_id}/import/jobs/"
                    "{import_request_id}/ until `status` is 'success' or 'failed'."
                ),
            ),
            400: OpenApiResponse(
                description="Unreadable request, or a document that fails validation."
            ),
            409: OpenApiResponse(
                response=SEED_REPLACE_CONFLICT_RESPONSE,
                description=(
                    "A live program you own already holds this seed's slug. Re-send "
                    "with `replace=true` to confirm; optionally pin the target with "
                    "`expected_program_id`. The replaced program's projects move to "
                    "Trash individually as standalone projects; the program shell "
                    "goes to program Trash (`GET /programs/trash/`), keyless, and "
                    "`POST /programs/{id}/restore/` brings it back with a fresh key "
                    "and its projects re-attached. `code` is `seed_replace_required`, "
                    "`seed_replace_mismatch`, or `seed_replace_ambiguous` — or "
                    "`seed_slug_taken` when the slug is the key of a program you "
                    "cannot replace (another user's, or one in Trash); keys are "
                    "never reissued, so change `program.slug` and re-import."
                ),
            ),
            429: OpenApiResponse(
                response=SEED_IMPORT_REFUSED_RESPONSE,
                description=(
                    "Either the `seed_import` rate bucket is exhausted (no `code`; retry "
                    "after the interval in `Retry-After`), or you already have "
                    "`TRUEPPM_SEED_IMPORT_MAX_CONCURRENT_JOBS` imports queued or running "
                    "(`code: seed_import_concurrency_limit`). The second is cleared by an "
                    "outstanding import finishing, not by waiting out a window."
                ),
            ),
        },
    )
    @action(
        detail=False,
        methods=["post"],
        url_path="import",
        throttle_classes=[SeedImportThrottle],
    )
    def import_seed(self, request: Request) -> Response:
        """Queue a JSON seed import, returning ``202`` with the program and job ids.

        Accepts either a ``file`` multipart upload or a raw JSON body. The caller
        becomes the program OWNER (same authorization as ``create`` — any
        authenticated user may create a program). ``create_users`` is forced off:
        importing a seed on a live instance must never mint arbitrary logins.

        **The split (ADR-0726 §4).** Validation, the replace decision, the
        replacement itself, and the program shell all happen *here*, inside the
        request; only the O(n) subtree build is queued. Two reasons, both
        deliberate: a destructive act belongs in the request the operator
        authorized rather than behind a queue, and resolving the collision here
        closes the TOCTOU window between "nothing collides" and a worker deleting
        something. What is left to the worker is purely additive, which is why a
        100k-entity document no longer 504s mid-transaction (#2574).

        **Replacement requires consent (#2581).** A live program of the caller's
        whose ``code`` matches this seed's slug is refused with ``409`` unless
        ``replace=true`` is sent. Confirmed, its projects are **soft**-deleted —
        they land in project Trash individually, as standalone projects, and
        offline clients receive tombstones. The program shell goes to program
        Trash and ``POST /programs/{id}/restore/`` re-attaches them (#2587).

        Rate-limited to the ``seed_import`` scope (:class:`SeedImportThrottle`).
        The bucket now bounds *job creation* rather than request CPU, which is
        the correct unit once the build is async — paired with the per-program
        in-flight de-dupe in ``enqueue_program_import``, that is what keeps this
        from trading a CPU exhaustion vector for a queue backlog.

        Permission parity (#1957): import stays ``IsAuthenticated`` (via the
        get_permissions default) deliberately, because program ``create`` is
        likewise ``IsAuthenticated``. The *replace* is separately scoped to
        programs the caller owns outright (#994), so the looser gate on create
        never widens what a seed can destroy.
        """
        import json as _json

        from trueppm_api.apps.access.services import create_program
        from trueppm_api.apps.projects.models import ObjectKeySource
        from trueppm_api.apps.projects.seed import SeedValidationError, validate_seed
        from trueppm_api.apps.projects.seed.replace import (
            resolve_replace_candidates,
        )
        from trueppm_api.apps.projects.services import (
            KeyAssignmentError,
            adopt_released_keys,
            assign_key,
            enqueue_program_import,
            is_key_taken,
            release_keys_for_replace,
            soft_delete_program_subtree,
            store_seed_payload,
        )

        # Before parsing: an over-cap caller is refused without spending the
        # validation pass on a document that was never going to be queued.
        over_cap = _seed_concurrency_refusal(request.user)
        if over_cap is not None:
            return over_cap

        payload, problem = _read_seed_payload(request)
        if problem is not None:
            return Response({"detail": problem.detail}, status=status.HTTP_400_BAD_REQUEST)

        # A seed can carry a health report or a commitment date for each project. Those
        # take a person here exactly as they do on the project itself, or a token could
        # import what it may not write (ADR-1464).
        if _seed_sets_human_only_fields(payload):
            guard = IsNotTokenForHealthReport()
            if not guard.has_permission(request, self):
                self.permission_denied(request, message=guard.message)

        options = SeedImportRequestSerializer(data=request.data)
        options.is_valid(raise_exception=True)
        replace = bool(options.validated_data.get("replace"))
        expected_program_id = options.validated_data.get("expected_program_id")

        try:
            validate_seed(payload, today=project_today(None))
        except SeedValidationError as exc:
            # Standardized on the `detail` envelope (#1325). For the line-level
            # import report `detail` is the *list* of validation messages (the FE
            # renders them as discrete items); the single-message errors above use
            # a plain string. seedImportErrors() normalizes both to a string list.
            return Response({"detail": exc.errors}, status=status.HTTP_400_BAD_REQUEST)

        seed_program = payload["program"]
        slug = seed_program["slug"]

        # Decide the refusals BEFORE storing anything. The 409 is the *designed*
        # default path for a re-import — POST, confirm, POST — so storing the
        # payload first would leak one full copy of every ordinary re-import into
        # object storage, referenced by no job row and therefore invisible to the
        # row-driven retention purge forever.
        #
        # This first pass is deliberately unlocked: it only decides whether to
        # answer 409. The authoritative resolve happens under
        # ``select_for_update`` inside the transaction below, and re-runs the same
        # guards, so a collision that appears in between is still caught.
        refusal = self._seed_replace_refusal(
            request.user, slug, replace=replace, expected_program_id=expected_program_id
        )
        if refusal is not None:
            return refusal
        # A token may not replace a program that holds a commitment. Asked here so the
        # ordinary refusal stores nothing, and again under the lock below, which is
        # the answer that counts.
        if replace:
            self._refuse_token_replace_before_storing(slug, expected_program_id)
        # A slug held by a program this caller cannot replace — someone else's, or
        # one of their own that is already in Trash — can never become this
        # program's key (ADR-1237: keys are unique and never reissued). Refused
        # here, before anything is stored, rather than as an IntegrityError 500
        # at the shell insert. The body names the key the caller sent, never the
        # holder (ADR-1237 §6).
        if not resolve_replace_candidates(request.user, slug) and is_key_taken("program", slug):
            return _seed_slug_taken_response(slug)

        # Past the refusals: persist the payload OUTSIDE the transaction. On an
        # S3-backed deployment this is a multi-megabyte network PUT, and the block
        # below holds SELECT FOR UPDATE on the replaced program and every one of
        # its projects until commit.
        upload = request.FILES.get("file")
        payload_path = store_seed_payload(_json.dumps(payload).encode("utf-8"))

        with transaction.atomic():
            # Re-check the concurrency cap here and nowhere later: the pre-parse
            # check ran before validation, so a concurrent request may have taken
            # the last slot meanwhile. It must precede ``resolve_replace_candidates``
            # because everything below it is destructive — returning a refusal
            # after ``soft_delete_program_subtree`` would COMMIT the teardown and
            # answer 429, losing the caller's program to a rate limit.
            over_cap = _seed_concurrency_refusal(request.user)
            if over_cap is not None:
                _discard_seed_payload(payload_path)
                return over_cap

            candidates = resolve_replace_candidates(request.user, slug, lock=True)
            replaced_program_id = None
            if candidates:
                candidates, refusal = self._confirm_locked_replace(
                    request.user,
                    slug,
                    candidates,
                    replace=replace,
                    expected_program_id=expected_program_id,
                )
                if refusal is not None:
                    _discard_seed_payload(payload_path)
                    return refusal

                if self._token_replaces_commitments(candidates[0], lock=True):
                    # Nothing references the stored payload yet, so no purge would
                    # ever find it. The refusal raises, which rolls this block back.
                    _discard_seed_payload(payload_path)
                    refuse_token_commitment_move(request, self)
                replaced_program_id = candidates[0].pk
                # The rebuild is the program to its owner (a shell restored from
                # program Trash gets a fresh key, #2587), so its keys move to the new
                # one: same slug, and links to the old program keep resolving.
                released_keys = release_keys_for_replace(candidates[0])
                # The trashed projects keep their keys for now; the worker moves
                # them to the rebuilt projects inside its build transaction, so a
                # failed build leaves no original keyless (#4150).
                replaced_project_ids = soft_delete_program_subtree(
                    candidates[0], actor=request.user, reason="seed_replace"
                )
            else:
                released_keys = []
                replaced_project_ids = []

            program = create_program(
                name=seed_program["name"],
                description=seed_program.get("description", ""),
                methodology=seed_program["methodology"],
                created_by=request.user,
                code=None,
            )
            if not adopt_released_keys(program, released_keys):
                try:
                    assign_key(program, slug, source=ObjectKeySource.USER, actor=request.user)
                except KeyAssignmentError:
                    # Taken between the unlocked check above and here.
                    transaction.set_rollback(True)
                    _discard_seed_payload(payload_path)
                    return _seed_slug_taken_response(slug)

            job = enqueue_program_import(
                program=program,
                requested_by=request.user,
                payload_path=payload_path,
                filename=getattr(upload, "name", "") or "",
                replace=replace,
                replaced_program_id=replaced_program_id,
                replaced_project_ids=replaced_project_ids,
            )

        program_id = str(program.pk)
        return Response(
            {
                "queued": True,
                "program_id": program_id,
                "import_request_id": str(job.pk),
                "replaced_program_id": (str(replaced_program_id) if replaced_program_id else None),
            },
            status=status.HTTP_202_ACCEPTED,
        )

    @extend_schema(
        summary="Poll one async program seed import job's status",
        responses={200: ProgramImportJobSerializer},
    )
    @action(
        detail=True,
        methods=["get"],
        url_path=r"import/jobs/(?P<job_id>[0-9a-f-]{36})",
    )
    def import_job_detail(
        self, request: Request, pk: str | None = None, job_id: str | None = None
    ) -> Response:
        """Poll an async seed import job (ADR-0726, #2574).

        The mirror of ``export_job_detail``, and scoped the same way: the job is
        looked up against the resolved (membership-checked) program, so a
        ``job_id`` belonging to another program 404s rather than leaking
        (object-level IDOR guard).
        """
        program = self.get_object()
        # The URL regex admits 36-char strings that are not UUIDs (36 dashes,
        # say). Passing one to a UUID pk filter raises Django's ValidationError,
        # which DRF does not map — a 500 where the caller should simply get a 404.
        try:
            parsed_job_id = uuid.UUID(str(job_id))
        except (TypeError, ValueError) as exc:
            raise Http404("Import job not found") from exc
        job = ProgramImportJob.objects.filter(program=program, pk=parsed_job_id).first()
        if job is None:
            raise Http404("Import job not found")
        return Response(ProgramImportJobSerializer(job).data, status=status.HTTP_200_OK)

    @extend_schema(
        summary="Pin or unpin this program for the requesting user",
        description=PIN_ENDPOINT_DESCRIPTION,
        request=None,
        responses={
            200: PROGRAM_PIN_RESPONSE,
            204: None,
            400: OpenApiResponse(
                response=PIN_LIMIT_RESPONSE,
                description="Pin limit reached (`code: pin_limit_reached`).",
            ),
        },
    )
    @action(detail=True, methods=["post", "delete"], url_path="pin")
    def pin(self, request: Request, pk: str | None = None) -> Response:
        """Pin (POST) or unpin (DELETE) this program for the current user (#2390).

        Any member who can read the program may pin it — a pin grants nothing
        and reveals nothing. Scoped to ``request.user``; see ADR-0627 §D5.
        """
        from trueppm_api.apps.profiles.services import PinLimitReached, set_pin

        program = self.get_object()
        if request.method == "DELETE":
            set_pin(request.user, program=program, pinned=False)
            return Response(status=status.HTTP_204_NO_CONTENT)
        # Lock the live row before the insert (#5320): a concurrent hard delete can
        # commit after get_object(), and the pin's deferred FK would then fail at
        # COMMIT, outside any savepoint, as a 500. Locked, the delete waits or we 404.
        if _lock_live_program(program.pk) is None:
            return _program_gone_response()
        try:
            set_pin(request.user, program=program, pinned=True)
        except PinLimitReached as exc:
            return Response(
                {"detail": pin_limit_detail(exc.limit), "code": "pin_limit_reached"},
                status=status.HTTP_400_BAD_REQUEST,
            )
        return Response({"is_pinned": True}, status=status.HTTP_200_OK)

    @extend_schema(
        methods=["GET"],
        summary="Export the program as a downloadable JSON seed file",
        responses={
            200: OpenApiResponse(
                # The body is a JSON attachment, not BINARY (#2213), and its shape
                # is the seed schema (#3706).
                response=SEED_DOCUMENT_REF,
                description=(
                    "A downloadable canonical JSON seed document describing this program "
                    "and the member projects where the caller is project Admin or above "
                    "(other member projects are omitted entirely; "
                    "program-level blocks are always included). Delivered as a file "
                    "attachment. Round-trips "
                    "back through the importer. `resources[].email` and `accounts[].email` "
                    "are withheld (key omitted) unless the caller holds workspace Admin+ — "
                    "the endpoint itself stays reachable at program Admin+, which is "
                    "self-grantable by creating a project/program, so the field is gated "
                    "independently of endpoint access (#3627)."
                ),
            ),
            403: OpenApiResponse(
                description=(
                    "Not a program Admin; every API token is refused (#4928) — or, for an agent "
                    "(`mcp:read`) token, where a member "
                    "project has opted out of agent reads and "
                    "`TRUEPPM_MCP_PROGRAM_EXPORT_POLICY` is `withhold` (#3014). The body "
                    "carries the ADR-0809 refusal envelope naming `capability_scope`."
                )
            ),
        },
    )
    @extend_schema(
        methods=["POST"],
        summary="Queue a richer asynchronous program export bundle",
        request=ExportStartSerializer,
        responses={
            400: OpenApiResponse(
                response=OpenApiTypes.OBJECT,
                description="Invalid encryption options (passphrase too short, bad age key).",
            ),
            409: OpenApiResponse(
                response=OpenApiTypes.OBJECT,
                description=(
                    "An export this caller requested is still being built with different "
                    "encryption settings (#2400)."
                ),
            ),
            202: OpenApiResponse(
                response=ProgramExportJobSerializer,
                description=(
                    "An async program export job (ADR-0219, #1958). The job builds a "
                    ".tar.gz containing the canonical JSON seed plus, per member project "
                    "where the requester is project Admin or above, MS Project XML, task "
                    "attachments, time entries, and the audit/change history. The role "
                    "is evaluated when the bundle is built. Poll GET .../export/jobs/{job_id}/ "
                    "until status is 'success', "
                    "then fetch download_url. Admin+ only; an in-flight job is returned "
                    "rather than queuing a duplicate build."
                ),
            ),
        },
    )
    @action(detail=True, methods=["get", "post"], url_path="export")
    def export(self, request: Request, pk: str | None = None) -> HttpResponse:
        """GET: synchronous JSON seed (#616). POST: queue the async bundle (#1958).

        Both paths are Admin+ (#1957, see get_permissions). The GET path returns the
        canonical JSON seed as a synchronous attachment; the POST path (ADR-0219)
        enqueues the richer async ``.tar.gz`` bundle and returns ``202`` with the job row.
        Both include only member projects where the requester is project Admin or above
        (#4310, #5303).
        """
        program = self.get_object()

        if request.method == "POST":
            from trueppm_api.apps.projects.services import (
                ExportInFlightConflict,
                enqueue_program_export,
            )

            # Opt-in encryption (#2400). Validation is cheap; the enqueue service
            # derives the public key only after its in-flight de-dupe, and the
            # passphrase never reaches the job row.
            start = ExportStartSerializer(data=request.data or {})
            start.is_valid(raise_exception=True)
            options = start.validated_data.get("encryption")
            encryption = options["encryption"] if options else None
            try:
                job = enqueue_program_export(
                    program=program, requested_by=request.user, encryption=encryption
                )
            except ExportInFlightConflict as exc:
                return Response({"detail": str(exc)}, status=status.HTTP_409_CONFLICT)
            return Response(
                ProgramExportJobSerializer(job, context={"request": request}).data,
                status=status.HTTP_202_ACCEPTED,
            )

        from trueppm_api.apps.projects.seed.exporter import dump_seed, export_program

        # Same per-project floor as the bundle's seed.json (#5303): otherwise the sync
        # GET hands out the project content the bundle withholds.
        body = dump_seed(
            export_program(program, requesting_user=request.user, min_project_role=Role.ADMIN)
        )
        filename = f"{program.code or program.pk}.json"
        response = HttpResponse(body, content_type="application/json")
        response["Content-Disposition"] = f'attachment; filename="{filename}"'
        return response

    @extend_schema(
        summary="List this program's async export jobs",
        responses={200: ProgramExportJobSerializer(many=True)},
        # #3420: the viewset's SearchFilter/OrderingFilter make drf-spectacular publish
        # `search` and `ordering` on every list-shaped operation, this one included —
        # and this action never runs them. Undeclare rather than honor: the backends are
        # configured with `search_fields = ["name", "code"]` and
        # `ordering_fields = ["name"]`, and ProgramExportJob has no `name` and no `code`
        # column, so wiring `filter_queryset()` in here would turn `?search=x` from a
        # silently-ignored parameter into a FieldError 500.
        #
        # `exclude=True` is the only form that removes an auto-generated parameter —
        # `parameters=[]` reads as "no overrides" and drf-spectacular emits the filter
        # backends' parameters anyway, which is the silent no-op this is fixing.
        parameters=_UNDECLARE_FILTER_PARAMS,
    )
    @action(detail=True, methods=["get"], url_path="export/jobs")
    def export_jobs(self, request: Request, pk: str | None = None) -> Response:
        """List recent async export jobs for this program (#1958, ADR-0219). Admin+.

        Page-number envelope so an integrator can tell a truncated list from a
        complete one. Scoped to the resolved (membership-checked) program, so no
        cross-program rows leak.
        """
        program = self.get_object()
        jobs = ProgramExportJob.objects.filter(program=program)
        paginator = pagination.PageNumberPagination()
        page = paginator.paginate_queryset(jobs, request, view=self)
        data = ProgramExportJobSerializer(
            page if page is not None else jobs, many=True, context={"request": request}
        ).data
        return paginator.get_paginated_response(data)

    @extend_schema(
        summary="Poll one async program export job's status",
        responses={200: ProgramExportJobSerializer},
    )
    @action(
        detail=True,
        methods=["get"],
        url_path=r"export/jobs/(?P<job_id>[0-9a-f-]{36})",
    )
    def export_job_detail(
        self, request: Request, pk: str | None = None, job_id: str | None = None
    ) -> Response:
        """Poll an async program export job (#1958, ADR-0219). Admin+.

        The job is looked up scoped to the resolved program, so a ``job_id``
        belonging to another program 404s rather than leaking (object-level IDOR
        guard).
        """
        program = self.get_object()
        job = get_object_or_404(ProgramExportJob, pk=job_id, program=program)
        return Response(ProgramExportJobSerializer(job, context={"request": request}).data)

    @extend_schema(
        summary="Download a completed async program export bundle",
        responses={
            (200, "application/gzip"): OpenApiResponse(
                response=OpenApiTypes.BINARY,
                description=(
                    "The program export .tar.gz as a file attachment. The `X-Export-SHA256` "
                    "header carries the archive's lowercase hex SHA-256 (absent for "
                    "exports built before digests existed)."
                ),
            ),
            (200, "application/octet-stream"): OpenApiResponse(
                response=OpenApiTypes.BINARY,
                description=(
                    "An encrypted bundle (#2400): age v1 ciphertext named `.tar.gz.age`, "
                    "with `X-Export-Encryption: passphrase|recipient`. `X-Export-SHA256` "
                    "is then the digest of the decrypted .tar.gz."
                ),
            ),
            409: OpenApiResponse(
                response=OpenApiTypes.OBJECT, description="Export is not ready yet."
            ),
            410: OpenApiResponse(
                response=OpenApiTypes.OBJECT, description="Download link has expired."
            ),
            403: OpenApiResponse(
                description=(
                    "Not a program Admin; every API token is refused (#4928) — or, for an agent "
                    "(`mcp:read`) token, where a member "
                    "project has opted out of agent reads and "
                    "`TRUEPPM_MCP_PROGRAM_EXPORT_POLICY` is `withhold` (#3014). The body "
                    "carries the ADR-0809 refusal envelope naming `capability_scope`."
                )
            ),
            404: OpenApiResponse(
                response=OpenApiTypes.OBJECT,
                description=(
                    "No job with this id in this program, OR the job belongs to a different "
                    "admin's export request (#4310). A bundle can be downloaded only by the "
                    "admin who requested it — another Program Admin's request for the same "
                    "job id gets the same 404 an unrelated program would, not a 403, so the "
                    "two cases are indistinguishable from outside."
                ),
            ),
        },
    )
    @action(
        detail=True,
        methods=["get"],
        url_path=r"export/jobs/(?P<job_id>[0-9a-f-]{36})/download",
    )
    def export_job_download(
        self, request: Request, pk: str | None = None, job_id: str | None = None
    ) -> Any:
        """Stream a completed program export bundle (#1958, ADR-0219). Admin+.

        Authenticated — the archive contains the whole program including its audit
        history, so it is never served from a raw, unauthenticated storage URL.
        ``409`` if not ready, ``410 Gone`` once the link has expired. The job is
        program-scoped so a ``job_id`` from another program 404s (IDOR guard). It is
        also requester-scoped (#4310): a ``job_id`` belonging to another admin's export
        request 404s the same way, not 403 — the lookup filters on ``requested_by``
        alongside ``program``, so the two refusals are indistinguishable from outside.

        **ADR-0678 agent opt-out — settled in #3014.** The mixin's ``Program`` branch
        governs this route on ``program.mcp_enabled`` alone, so a child project's
        "off" did not withhold the bundle: an ``mcp:read`` token at Admin+ could
        download an archive carrying the tasks of a team that had switched agent
        reads off. ``McpProgramExportConsent`` now decides that, per the operator's
        ``TRUEPPM_MCP_PROGRAM_EXPORT_POLICY`` — ``withhold`` (default) refuses the
        download to an agent when any member project has opted out; ``allow`` keeps
        the previous program-level-artifact behavior. Humans are unaffected either
        way. The lever is serve-or-refuse rather than filter because the archive is
        built asynchronously and streamed as opaque bytes, so at download time there
        is nothing left to narrow.
        """
        program = self.get_object()
        # #4310 (B1): the archive holds member-project content, so it is served only to
        # the admin who requested it. Metadata (detail/list) stays program-scoped.
        job = get_object_or_404(
            ProgramExportJob, pk=job_id, program=program, requested_by=request.user
        )
        return stream_export_job_or_error(
            job,
            success_status=ExportJobStatus.SUCCESS,
            filename=f"program-{program.code or program.pk}.tar.gz",
        )

    @extend_schema(
        summary="Within-program resource contention (cross-project allocation)",
        parameters=[
            OpenApiParameter(
                name="start",
                type=OpenApiTypes.DATE,
                location=OpenApiParameter.QUERY,
                required=False,
                description=(
                    "Window start (ISO 8601 `YYYY-MM-DD`). Defaults to the earliest task "
                    "SPAN start (`scheduled_start`, ADR-0752, falling back to "
                    "`early_start`) across all member projects."
                ),
            ),
            OpenApiParameter(
                name="end",
                type=OpenApiTypes.DATE,
                location=OpenApiParameter.QUERY,
                required=False,
                description=(
                    "Window end (ISO 8601 `YYYY-MM-DD`). Defaults to the latest "
                    "`early_finish` across all member projects."
                ),
            ),
            OpenApiParameter(
                name="resource",
                type=OpenApiTypes.UUID,
                location=OpenApiParameter.QUERY,
                required=False,
                many=True,
                description="Repeatable. Filter to specific resource IDs.",
            ),
            OpenApiParameter(
                name="status",
                type=OpenApiTypes.STR,
                location=OpenApiParameter.QUERY,
                required=False,
                many=True,
                description="Repeatable. Filter tasks by status value.",
            ),
        ],
        responses={
            200: ProgramResourceContentionSerializer,
            400: OpenApiResponse(
                description="Malformed `start`/`end` date, or `start` is after `end`."
            ),
            409: OpenApiResponse(description="No member project has a computed schedule yet."),
        },
    )
    @action(detail=True, methods=["get"], url_path="resource-contention")
    def resource_contention(self, request: Request, pk: str | None = None) -> Response:
        """Cross-project resource allocation for the within-program contention view (#1149).

        The program-scoped counterpart to ``ProjectViewSet.resource_allocation`` (#85):
        returns each resource with their task spans across the member projects of this
        program **the caller holds live ProjectMembership on** (#4310), each span tagged
        with its source project, so the client can show who is over-allocated across
        sibling projects in overlapping windows (the contention the GA-launch sample
        program deliberately creates). A member project the caller cannot read
        contributes no spans, the same scoping ``task_search`` applies.

        This is OSS, within-program **visibility** only — it surfaces contention data but
        does not level resources or cross a program boundary. Cross-program leveling and the
        portfolio heat map remain Enterprise. Overallocation detection is intentionally
        client-side (ADR-0031): the caller receives the merged spans and sums daily units
        against the ``capacity_periods`` entry covering each day.

        Bounded by ``_ALLOCATION_ASSIGNMENT_LIMIT`` assignment rows, cut on a resource
        boundary and disclosed as ``truncated`` / ``resource_count`` (ADR-1118) — the
        same contract as the per-project endpoint, and for the same reason: a resource
        returned with only part of its spans would report a *wrong* load, not an
        incomplete one, because ADR-0031's verdict is summed over the whole set.

        ``max_units`` here is deliberately the resource's **own** default and NOT a
        per-project ``units_override`` (#3574). This span is cross-project by
        construction, so there is no single project whose override applies; and the
        overrides are slices of one person's time rather than additive capacities, so
        summing them would not produce a total ceiling either. The per-project reads
        (``ProjectViewSet.resource_allocation``, the utilization engine, the heat map,
        the Overview card) all apply the override; this one states the whole person,
        capped by their workspace availability baseline on the days it covers (#5113).

        Windowed and rendered on the task's SPAN (``scheduled_start``..``early_finish``,
        ADR-0752), not on ``early_start``..``early_finish`` (#2677) — the same defect
        fixed for ``ProjectViewSet.resource_allocation`` and for the utilization heat map
        (#2623): since ADR-0132, ``early_start`` is the *remaining-work* window for an
        in-progress task and narrows toward ``early_finish`` as ``percent_complete``
        rises, which would otherwise misreport cross-project contention as work is
        reported. ``scheduled_start`` falls back to ``early_start`` via ``Coalesce`` for
        rows a CPM run has not yet populated it on.

        Query parameters mirror the per-project endpoint:
          start    (YYYY-MM-DD, optional) — window start; defaults to the earliest
                   task span start across all member projects. Returns 409 if no
                   member project has CPM dates yet.
          end      (YYYY-MM-DD, optional) — window end; defaults to the latest early_finish.
          resource (UUID, optional, repeatable) — filter to specific resource IDs.
          status   (string, optional, repeatable) — filter tasks by status value.
        """
        from django.db.models import DateField
        from django.db.models.functions import Coalesce

        from trueppm_api.apps.projects.mcp_settings import mcp_excluded_project_ids
        from trueppm_api.apps.resources.models import TaskResource

        program = self.get_object()

        # Member projects (non-deleted) — the contention scope. With no live
        # projects (or none scheduled) and no explicit window, the window cannot
        # be resolved and the endpoint returns 409 like the per-project one.
        # ADR-0678 T1 (#2482): the contention scope aggregates CHILD PROJECT task
        # spans, each tagged with its source project, so an opted-out project would
        # otherwise surface its schedule through its parent program.
        # Drafts are excluded (#2962/#3128): contention is a health figure about
        # PEOPLE. A speculative allocation on a plan nobody has committed to would
        # show a real person as contended in a real week, and the Resource Manager
        # acting on it would be levelling against work that may never exist.
        member_qs = visible_projects(program.projects.filter(is_deleted=False))
        _excluded = mcp_excluded_project_ids(request)
        if _excluded is not None:
            member_qs = member_qs.exclude(pk__in=_excluded)
        member_project_ids = list(member_qs.values_list("id", flat=True))
        # #4310 (round 2, B1): IsProgramScheduler is a PROGRAM gate. Project read is
        # ProjectMembership-gated regardless of program role, the same predicate
        # task_search applies — without this, a Program Admin/Scheduler with no
        # membership on a member project read its task names, dates and status here.
        from trueppm_api.apps.access.permissions import live_member_project_ids

        _readable = live_member_project_ids(request.user, member_project_ids)
        member_project_ids = [pid for pid in member_project_ids if pid in _readable]

        # --- Resolve window bounds across all member projects ---
        base_tasks = Task.objects.filter(project_id__in=member_project_ids, is_deleted=False)

        try:
            window_start, window_end = _resolve_allocation_window(request, base_tasks)
        except _ScheduleNotComputedError:
            return Response(
                {"detail": _SCHEDULE_NOT_COMPUTED},
                status=status.HTTP_409_CONFLICT,
            )
        except ValueError as exc:
            # False positive: the only ValueError raised here is the curated
            # _parse_window_date message ("'start'/'end' must be ISO 8601 …").
            return Response(
                {"detail": str(exc)},  # codeql[py/stack-trace-exposure]
                status=status.HTTP_400_BAD_REQUEST,
            )

        if window_start > window_end:
            return Response(
                {"detail": "'start' must not be after 'end'."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        # --- Optional filters ---
        resource_ids = request.query_params.getlist("resource")
        status_filters = request.query_params.getlist("status")

        # --- Single query: all assignments across member projects in the window ---
        # Tasks with null CPM dates are retained (unscheduled); the client renders
        # them outside the contention math, mirroring the per-project endpoint.
        # _span_start (ADR-0752 / #2677): the task's SPAN start, not the
        # remaining-work window early_start narrows to as percent_complete
        # rises. Mirrors the per-project resource_allocation annotation.
        # ``.active()`` (#3572): mirrors the per-project resource_allocation endpoint.
        # Contention is a statement about who is over-committed across sibling
        # projects; a deactivated person is not competing for anything.
        qs = (
            TaskResource.objects.active()
            .filter(
                task__project_id__in=member_project_ids,
                task__is_deleted=False,
            )
            .select_related("resource", "task", "task__project")
            .annotate(
                _span_start=Coalesce(
                    "task__scheduled_start", "task__early_start", output_field=DateField()
                )
            )
            # Ordered by resource_id rather than resource__name (ADR-1118 /
            # #3576) — see the per-project endpoint for the full rationale. The
            # by-name resource ordering and the by-project-name task ordering the
            # response promises are both restored in Python after grouping;
            # task__project__name in particular was a *third* table in the sort
            # key, on top of the join-away resource name.
            .order_by("resource_id", "task__project_id", "task__early_start")
        )

        if resource_ids:
            qs = qs.filter(resource__id__in=resource_ids)

        if status_filters:
            qs = qs.filter(task__status__in=status_filters)

        qs = qs.exclude(
            task__early_finish__isnull=False,
            task__early_start__isnull=False,
            task__early_finish__lt=window_start,
        ).exclude(
            task__early_finish__isnull=False,
            task__early_start__isnull=False,
            _span_start__gt=window_end,
        )

        # --- Build response grouped by resource, each span tagged with its project ---
        rows, truncated, resource_count_for = _cap_assignments_at_resource_boundary(
            qs, _ALLOCATION_ASSIGNMENT_LIMIT
        )
        resources_out = _group_contention_assignments(rows, window_start, window_end)
        return Response(
            {
                "program_id": str(program.id),
                "window_start": window_start.isoformat(),
                "window_end": window_end.isoformat(),
                "resources": resources_out,
                "resource_count": resource_count_for(len(resources_out)),
                "truncated": truncated,
            }
        )

    @extend_schema(
        summary="List bundled demo samples available to the loader",
        responses={200: SampleCatalogEntrySerializer(many=True)},
        # #3420: same undeclaration as `export_jobs`, for a harder reason — this action
        # returns a hand-built list of dicts over fixtures baked into the image, not a
        # queryset, so `filter_queryset()` cannot be applied to it at all.
        parameters=_UNDECLARE_FILTER_PARAMS,
    )
    # The catalog is a fixed-size list of the fixtures baked into the image — it is
    # returned as a bare array and is never paginated. ProgramViewSet does set a
    # pagination_class, so without this opt-out the auto-schema declares a
    # PaginatedSampleCatalogEntryList envelope no response can satisfy (#2515,
    # cf. the `projects` action below and #2213).
    @suppress_list_pagination
    @action(detail=False, methods=["get"], url_path="samples")
    def samples(self, request: Request) -> Response:
        """List the bundled samples, with the provenance to audit them (#375, #2490).

        Beyond the loader's title/description, each entry carries what someone
        deciding whether to trust the fixture actually needs: its size, a SHA-256
        of the exact bytes this instance will serve, the schema version, and the
        entity counts. The counts answer the question the demo loader otherwise
        forces on faith — *how much is this about to write into my database?*

        Counts, digest and size all come from one read of one file
        (``sample_metadata``), so a client that verifies the digest has verified
        the same bytes the counts describe.

        A fixture that is present but unparseable reports ``null`` counts and
        stays downloadable: failing to summarize a file is no reason to withhold
        it from someone who wants to read it themselves.
        """
        from trueppm_api.apps.projects.seed.samples import SAMPLES, sample_metadata

        entries = []
        for sample in SAMPLES.values():
            meta = sample_metadata(sample)
            entries.append(
                {
                    "key": sample.key,
                    "title": sample.title,
                    "description": sample.description,
                    "filename": sample.filename,
                    "available": meta.available,
                    "size_bytes": meta.size_bytes,
                    "sha256": meta.sha256,
                    "schema_version": meta.schema_version,
                    "project_count": meta.project_count,
                    "task_count": meta.task_count,
                    "resource_count": meta.resource_count,
                    "download_url": reverse("program-download-sample", kwargs={"key": sample.key}),
                }
            )
        return Response(entries)

    @extend_schema(
        summary="Download a bundled demo sample's JSON seed file",
        responses={
            200: OpenApiResponse(
                # The body IS JSON (served `application/json`), so declaring it
                # `string/binary` made every real response fail schema validation.
                response=OpenApiTypes.OBJECT,
                description=(
                    "The exact committed fixture bytes, as a JSON file attachment. "
                    "`ETag` is the same SHA-256 the catalog advertises."
                ),
            ),
            404: OpenApiResponse(description="No such sample key, or the file is missing."),
        },
    )
    @action(
        detail=False,
        methods=["get"],
        url_path=r"samples/(?P<key>[^/.]+)/download",
        url_name="download-sample",
        throttle_classes=[SampleDownloadThrottle],
    )
    def download_sample(self, request: Request, key: str | None = None) -> HttpResponseBase:
        """Stream a bundled fixture's exact bytes so it can be read before import (#2490).

        "Load demo data" writes an entire program on one click. This is how a
        self-hoster reads what it will write first — download the file, inspect
        it, dry-run it through ``POST /programs/import/validate/``, then import.

        **The security of this endpoint rests on one property: the key never
        becomes a path.** ``SAMPLES.get(key)`` is a dict lookup and a miss is a
        404; the fixture path is built inside the registry from the package
        directory and the entry's own filename. There is deliberately no
        sanitizing, no ``..`` stripping and no ``safe_join`` here — every one of
        those constructs implies a path is being assembled from input, and a
        reviewer should read their presence as a bug. A traversal-shaped key is
        not scrubbed; it is simply not a key, so it 404s before any I/O.

        Bytes are streamed rather than parsed and re-serialized: byte-for-byte
        fidelity is the point, and re-encoding would invalidate the digest the
        catalog advertised. The ``ETag`` is that same digest, so a conditional
        request costs nothing and a client can verify what it received.
        """
        from trueppm_api.apps.projects.seed.samples import SAMPLES, sample_metadata

        sample = SAMPLES.get(key or "")
        if sample is None:
            raise Http404("Unknown sample")

        meta = sample_metadata(sample)
        if not meta.available:
            # Registered but absent from disk: a broken install, not a bad
            # request. Still a 404 to the client — there is nothing to serve.
            raise Http404("Sample file is not present in this installation")

        etag = f'"{meta.sha256}"' if meta.sha256 else None
        # Handled here rather than by ConditionalGetMiddleware, which this
        # project does not install. Without it the ETag would be advertised but
        # never honored, so every revalidation would re-send the whole file.
        if etag and _if_none_match_matches(request.headers.get("If-None-Match"), etag):
            not_modified = HttpResponse(status=status.HTTP_304_NOT_MODIFIED)
            not_modified.headers["ETag"] = etag
            return not_modified

        response = FileResponse(
            sample.path.open("rb"),
            as_attachment=True,
            # From the registry entry, never interpolated from the request.
            filename=sample.filename,
            content_type="application/json",
        )
        if etag:
            response.headers["ETag"] = etag
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Cache-Control"] = "private, max-age=0, must-revalidate"
        return response

    @extend_schema(
        summary="Load a bundled sample program",
        request=LoadSampleBodySerializer,
        responses={
            201: LoadSampleResponseSerializer,
            400: OpenApiResponse(description="``sample`` does not name a known sample key."),
            409: OpenApiResponse(
                description=(
                    "Two live programs already share this sample's slug as their "
                    "``code``, so a reload cannot tell which one to replace. Body: "
                    '``{detail, code: "seed_replace_ambiguous"}``.'
                )
            ),
        },
    )
    @action(
        detail=False,
        methods=["post"],
        url_path="load-sample",
        throttle_classes=[LoadSampleThrottle],
    )
    def load_sample(self, request: Request) -> Response:
        """Load a bundled sample program — the "Load demo data" action (#375, #1054).

        Body: ``{"sample": "<key>"}`` (optional; defaults to the launch demo).
        The caller becomes OWNER (same authorization as ``create``). Demo
        persona accounts are created so the boards render fully.

        Rate-limited to the ``sample_load`` scope (:class:`LoadSampleThrottle`),
        which replaces the viewset's general ``user`` default: one call rebuilds
        an entire program, so even a modest loop is abusive (#2402).

        **Latency:** this runs the whole import synchronously — seconds, not
        milliseconds, and proportional to the fixture. Clients must not apply a
        short request timeout; the web client opts out of its 30 s default for
        this call the same way it does for MSP import.

        The caller is then assigned the first open sprint's tasks (#1054) so a
        contributor who loads the demo from My Work sees their own work right
        away. The response is a ``{program, landing_project_id, sample_key}``
        envelope: ``landing_project_id`` is the board to land that contributor on
        (``null`` when the sample has no open sprint), and ``sample_key`` lets the
        client render the matching post-load "Start exploring" guidance.
        """
        from trueppm_api.apps.projects.seed.importer import SeedReplaceAmbiguous
        from trueppm_api.apps.projects.seed.samples import (
            DEFAULT_SAMPLE,
            UnknownSampleError,
            load_sample,
            prepare_sample_for_user,
        )
        from trueppm_api.apps.projects.services import KeyAssignmentError

        key = object_body(request).get("sample", DEFAULT_SAMPLE)
        try:
            program = load_sample(key, owner=request.user, create_users=True)
        except KeyAssignmentError as exc:
            # next_free_key's suffix-attempt cap (security-review Low,
            # perf-check Low): reachable here if this sample were loaded far
            # more times than any real workspace would — a 400, not a 500.
            return Response({"detail": str(exc)}, status=status.HTTP_400_BAD_REQUEST)
        except SeedReplaceAmbiguous as exc:
            # The demo loader reloads in place, so it passes replace=True — but
            # Program.code is non-unique, and two live sample programs sharing
            # this slug cannot be told apart by a reload. A 409 the caller can
            # act on, not the 500 an unhandled refusal would produce.
            return Response(
                {"detail": str(exc), "code": "seed_replace_ambiguous"},
                status=status.HTTP_409_CONFLICT,
            )
        except UnknownSampleError as exc:
            # Standardized on the `detail` envelope (#1325). False positive: the
            # message only echoes the caller's own submitted sample key.
            return Response(
                {"detail": str(exc)},  # codeql[py/stack-trace-exposure]
                status=status.HTTP_400_BAD_REQUEST,
            )

        landing_project = prepare_sample_for_user(program, request.user)

        fresh = self.get_queryset().get(pk=program.pk)
        return Response(
            {
                "program": ProgramSerializer(fresh, context=self.get_serializer_context()).data,
                "landing_project_id": (
                    str(landing_project.id) if landing_project is not None else None
                ),
                "sample_key": key,
            },
            status=status.HTTP_201_CREATED,
        )

    @extend_schema(
        summary="Shift a sample program's dates to today",
        request=None,
        responses={
            200: ShiftSampleDatesResponseSerializer,
            400: OpenApiResponse(
                description=(
                    "The program is not sample data (``code: not_a_sample``), or it is a "
                    "sample loaded before #3481 and carries no anchor date "
                    "(``code: no_anchor_recorded``) — that one is reloaded, not shifted."
                )
            ),
        },
    )
    @action(detail=True, methods=["post"], url_path="shift-sample-dates")
    def shift_sample_dates(self, request: Request, pk: str | None = None) -> Response:
        """Re-anchor a sample's dates to today — "Shift dates to today" (#3481).

        Owner-only, and blocked on closed programs. **Takes no request body**: the
        offset is always ``today - sample_anchor_date`` rounded to whole weeks, so
        there is no caller-supplied target date to validate, no unbounded offset,
        and nothing to replay. That is a deliberate contract choice, not an
        omission — a bulk date rewrite that accepts an arbitrary delta is a very
        different endpoint to secure.

        Idempotent: the anchor advances by exactly the offset applied, so pressing
        the button twice returns ``shifted: false`` and writes nothing.

        ADR-1175 for the three-tier field rule — what moves, what is recomputed,
        and what is deliberately left alone.
        """
        from trueppm_api.apps.projects.seed.reanchor import (
            NoAnchorRecorded,
            NotASampleProgram,
            ProgramNoLongerExists,
            shift_sample_dates,
        )

        program = self.get_object()
        try:
            report = shift_sample_dates(program, actor=request.user)
        except ProgramNoLongerExists:
            return _program_gone_response()
        except NotASampleProgram as exc:
            # A plain Response, never a raised APIException: DRF's exception
            # handler calls set_rollback() for every APIException, and under
            # ATOMIC_REQUESTS that would discard the refusal path's writes and any
            # on_commit callback with them. This path writes nothing, so there is
            # nothing to lose either way — returning directly keeps it that way.
            return Response(
                {"detail": str(exc), "code": "not_a_sample"},
                status=status.HTTP_400_BAD_REQUEST,
            )
        except NoAnchorRecorded as exc:
            return Response(
                {"detail": str(exc), "code": "no_anchor_recorded"},
                status=status.HTTP_400_BAD_REQUEST,
            )

        if report.shifted:
            # Every task, sprint and baseline on every project moved, so each
            # project's board is stale for any live subscriber. Deferred to commit
            # — a broadcast sent inside the transaction would advertise dates a
            # rollback could still take back.
            broadcast_ids = [
                str(pk_)
                for pk_ in Project.objects.filter(program=program, is_deleted=False).values_list(
                    "id", flat=True
                )
            ]
            transaction.on_commit(partial(_broadcast_projects_updated, broadcast_ids))

        return Response(
            {
                "shifted": report.shifted,
                "days": report.days,
                "anchor_date": report.anchor_date.isoformat(),
                "rows_shifted": report.rows_shifted,
                "projects": report.projects,
            },
            status=status.HTTP_200_OK,
        )

    @extend_schema(
        summary="Tear down a sample program",
        request=None,
        responses={
            204: OpenApiResponse(description="Sample program purged; empty body."),
            400: state_refusal_400("The program is not sample data, so nothing was deleted."),
        },
    )
    @action(detail=True, methods=["post"], url_path="remove-sample")
    def remove_sample(self, request: Request, pk: str | None = None) -> Response:
        """Tear down a sample program — the "Remove sample data" action (#375).

        Owner-only. Refuses a program that is not sample data. Hard-deletes the
        *entire* program subtree, including any real project a person moved into it.
        An API token may remove sample projects whatever they are committed to, as it
        may reload them, but is refused with 403 when a project that is not sample data
        holds a commitment (ADR-1464): otherwise moving a project here and removing
        the sample would be a delete it may not make directly. Unlike ``destroy`` this
        is a hard delete, not a soft delete: sample data is disposable, so it is purged
        outright. Each
        deleted project gets its own ``project_hard_deleted`` broadcast (#4374) —
        that is what an open tab actually reconciles on; the program-level
        ``program_deleted`` broadcast below is kept for forward compatibility but
        reaches no client today, since no program WS channel exists yet (#836).
        """
        from trueppm_api.apps.sync.broadcast import broadcast_board_event

        program = self.get_object()
        is_sample = Project.objects.filter(
            program=program, is_sample=True, is_deleted=False
        ).exists()
        if not is_sample:
            # A delete committing after get_object() leaves no sample project to
            # find either, so "not sample data" is only true of a live row (#5260).
            if not Program.objects.filter(pk=program.pk, is_deleted=False).exists():
                return _program_gone_response()
            return Response(
                {"detail": "This program is not sample data."},
                status=status.HTTP_400_BAD_REQUEST,
            )
        program_id = str(program.pk)
        with transaction.atomic():
            # Lock the program row so a concurrent member-add / project-assign
            # can't resurrect a PROTECTed reference mid-teardown.
            # The row can be gone (or trashed) once the lock is granted: answer 404,
            # as a request arriving a moment later would (#5260).
            locked = (
                Program.objects.select_for_update().filter(pk=program.pk, is_deleted=False).first()
            )
            if locked is None:
                return _program_gone_response()
            # Trashed ones too: the teardown empties them out of Trash for good.
            refuse_token_committed_delete(
                request, self, Project.objects.filter(program=locked, is_sample=False)
            )
            # hard_delete_program resolves the PROTECT-ing children from _meta rather
            # than listing them here — the hand-written list this replaced covered
            # memberships but not mention groups, so teardown 500'd on any sample
            # program that had one (#2364). broadcast=True is what makes an open tab
            # on one of the deleted projects learn it is gone (#4374).
            hard_delete_program(program.pk, broadcast=True)
        transaction.on_commit(
            lambda: broadcast_board_event(program_id, "program_deleted", {"id": program_id})
        )
        return Response(status=status.HTTP_204_NO_CONTENT)

    def _refuse_token_moving_program_commitments(
        self, program: Program, projects: QuerySet[Project]
    ) -> None:
        """Refuse a token when re-attaching ``projects`` moves a commitment.

        Restoring a program puts its detached projects back under it. Where the program
        has a target date and a project is measured against it, that moves the project's
        commitment without editing any date (ADR-1464). Without a target date nothing
        moves, and a project with its own commitment only rejoins the band that counts
        it, so a token may go ahead. Delete and split take projects *out* of a program:
        see :meth:`_refuse_token_detaching_commitments`.
        """
        from trueppm_api.apps.projects.health_band import projects_measured_against_program_date

        if (
            isinstance(self.request.auth, ApiToken)
            and program.target_date is not None
            and projects_measured_against_program_date(projects)
        ):
            refuse_token_commitment_move(self.request, self)

    def _relock_for_token(self, program: Program) -> None:
        """Lock and re-read ``program`` before a token's write saves the whole row.

        The serializers save every column, so a copy read without the lock would put
        back the target date a person was changing and move the line for them
        (ADR-1464). The mode is the one :func:`projects_hold_commitment` takes.
        """
        if isinstance(self.request.auth, ApiToken):
            locked = Program.objects.select_for_update(no_key=True)
            try:
                program.refresh_from_db(from_queryset=locked)
            except Program.DoesNotExist as exc:
                raise Http404("No Program matches the given query.") from exc

    def _refuse_token_detaching_commitments(
        self, program: Program, projects: QuerySet[Project], *, named: set[str] | None = None
    ) -> None:
        """Refuse a token whose delete or split takes a committed project out of ``program``.

        The same refusal as moving the project itself (ADR-1464); without it a token
        would reach the refused move by splitting the program. The program row is locked
        first, in the mode and order both services use, so no project can join between
        this check and the write. ``named`` narrows ``projects`` to the ids a split
        names, and is resolved under that lock for the same reason.
        """
        if isinstance(self.request.auth, ApiToken):
            Program.objects.select_for_update().filter(pk=program.pk).first()
            if named is not None:
                # Compared as text: the ids are not validated until ``split_program``.
                leaving = [pk for pk in projects.values_list("pk", flat=True) if str(pk) in named]
                projects = projects.filter(pk__in=leaving)
            refuse_token_committed_move(self.request, self, projects)

    def _token_replaces_commitments(self, program: Program, *, lock: bool = False) -> bool:
        """Whether the caller is a token about to rebuild a program that holds a commitment.

        A seed import with ``replace`` does not edit one date. It swaps every project
        under the program for a rebuild, so a commitment from any source (an active
        baseline, a project's own date, the program's target date) is dropped, and a
        critical project comes back with nothing to be measured against (ADR-1464).
        What the incoming document says cannot answer this: the document is clean
        and the program it replaces is not. A program that holds no commitment stays
        open to a token.

        A sample reload is the same teardown and is left open on purpose. Every
        bundled sample ships active baselines, so this test would refuse every token
        reload, while removing the sample and loading it again would still get there.
        The rebuild carries the commitments the bundled file states, never the caller's.
        """
        from trueppm_api.apps.projects.health_band import program_holds_commitment

        return isinstance(self.request.auth, ApiToken) and program_holds_commitment(
            program, lock=lock
        )

    def _refuse_token_replace_before_storing(self, slug: str, expected_program_id: Any) -> None:
        """Refuse a token's replace on an unlocked read, before the payload is stored.

        Looks at every program the replace could land on: the one
        ``expected_program_id`` names, or each candidate when none is named. Only a
        first answer. A commitment filed after this read is caught by the locked
        check that precedes the teardown.
        """
        from trueppm_api.apps.projects.seed.replace import resolve_replace_candidates

        for candidate in resolve_replace_candidates(self.request.user, slug):
            if expected_program_id is None or str(candidate.pk) == str(expected_program_id):
                self._refuse_token_replacing_commitments(candidate)

    def _refuse_token_replacing_commitments(self, program: Program, *, lock: bool = False) -> None:
        """Raise the commitment refusal when :meth:`_token_replaces_commitments` holds."""
        if self._token_replaces_commitments(program, lock=lock):
            refuse_token_commitment_move(self.request, self)

    def destroy(self, request: Request, *args: Any, **kwargs: Any) -> Response:
        from trueppm_api.apps.sync.broadcast import broadcast_board_event

        instance = self.get_object()
        # Trashed ones too: a restore would bring them back standalone.
        self._refuse_token_detaching_commitments(instance, Project.objects.filter(program=instance))
        program_id = str(instance.pk)
        try:
            delete_program_cascade(instance.pk, actor=request.user)
        except Program.DoesNotExist:
            # Another delete committed between get_object() and the row lock (#5260).
            return _program_gone_response()
        # delete_program_cascade detaches projects (program=NULL) — emit a single
        # program-level event rather than fanning out per-project; clients
        # already invalidate project queries on program_deleted.
        transaction.on_commit(
            lambda: broadcast_board_event(program_id, "program_deleted", {"id": program_id})
        )
        return Response(status=status.HTTP_204_NO_CONTENT)

    # -----------------------------------------------------------------------
    # Trash + restore (#2587)
    # -----------------------------------------------------------------------

    def _trashed_queryset(self) -> QuerySet[Program]:
        """The caller's soft-deleted programs, scoped by their surviving memberships.

        Bypasses ``get_queryset()``'s ``is_deleted=False`` floor on purpose — Trash
        and Restore exist to reach the tombstones it hides. Still scoped to programs
        the caller holds a live ``ProgramMembership`` on, which the delete leaves in
        place, so another team's Trash never leaks.
        """
        user = self.request.user
        if not (user and user.is_authenticated):
            return Program.objects.none()
        program_ids = (
            ProgramMembership.live().filter(user=user).values_list("program_id", flat=True)
        )
        return Program.objects.filter(pk__in=program_ids, is_deleted=True).select_related(
            "deleted_by"
        )

    @extend_schema(
        summary="List the caller's soft-deleted programs (program Trash)",
        parameters=_UNDECLARE_FILTER_PARAMS,
        responses={
            200: inline_serializer(
                name="TrashProgramList",
                many=True,
                fields={
                    "id": serializers.UUIDField(),
                    "name": serializers.CharField(),
                    "code": serializers.CharField(),
                    "deleted_at": serializers.DateTimeField(allow_null=True),
                    "deleted_by": serializers.CharField(allow_null=True),
                    "deleted_by_name": serializers.CharField(allow_null=True),
                    "detached_project_count": serializers.IntegerField(),
                    "my_role": serializers.IntegerField(allow_null=True),
                    "can_restore": serializers.BooleanField(),
                },
            )
        },
    )
    @suppress_list_pagination
    @action(detail=False, methods=["get"], url_path="trash")
    def trash(self, request: Request) -> Response:
        """List soft-deleted programs the caller was a member of (#2587).

        Every member sees the row; ``can_restore`` is true only for the Program
        Admin (``Role.OWNER``), matching the Restore gate. Programs have no
        retention purge, so there is no ``days_remaining``: a trashed program stays
        until an operator hard-deletes it. ``detached_project_count`` is how many
        projects a restore would try to re-attach.

        Re-applies the ADR-0678 agent opt-out explicitly, as ``ProjectViewSet.trash``
        does: the trashed queryset bypasses the hooks that carry it.
        """
        qs = self._mcp_filter_queryset(self._trashed_queryset()).order_by("-deleted_at")
        programs = list(qs)
        role_by_program = dict(
            ProgramMembership.live()
            .filter(user=request.user.pk, program__in=programs)
            .values_list("program_id", "role")
        )
        rows = []
        for program in programs:
            deleter = program.deleted_by
            role = role_by_program.get(program.pk)
            rows.append(
                {
                    "id": str(program.pk),
                    "name": program.name,
                    "code": program.code,
                    "deleted_at": program.deleted_at,
                    "deleted_by": str(program.deleted_by_id) if program.deleted_by_id else None,
                    "deleted_by_name": (
                        (deleter.get_full_name() or deleter.get_username()).strip()
                        if deleter is not None
                        else None
                    ),
                    "detached_project_count": len(program.detached_project_ids or []),
                    "my_role": role,
                    "can_restore": role == Role.OWNER,
                }
            )
        return Response(rows, status=status.HTTP_200_OK)

    @extend_schema(
        summary="Restore a soft-deleted program from Trash",
        request=None,
        responses={
            200: ProgramSerializer,
            400: state_refusal_400(
                "The program came back keyless (a seed re-import handed its code to the "
                "rebuild) and no free code could be derived from its name; the error is "
                "keyed on ``code``. Nothing is restored.",
                shape="fields",
            ),
            404: OpenApiResponse(description="No soft-deleted program with that id in your Trash."),
        },
    )
    @action(detail=True, methods=["post"], url_path="restore")
    def restore(self, request: Request, pk: str | None = None) -> Response:
        """Un-tombstone a program and re-attach the projects its delete detached (#2587).

        Program Admin only (``IsTrashedProgramOwner``). The program row and every
        re-attachment commit together or not at all. Projects moved to another
        program since the delete stay where they are; projects in project Trash are
        re-attached but stay trashed (see ``services.restore_program``).

        Like project restore, a second restore of the same id is a **404**: once
        live it is no longer in the caller's Trash, so the action fails closed on a
        double-submit instead of re-applying.
        """
        from trueppm_api.apps.projects.services import KeyAssignmentError, restore_program
        from trueppm_api.apps.sync.broadcast import broadcast_board_event

        program = get_object_or_404(self._trashed_queryset(), pk=pk)
        self.check_object_permissions(request, program)
        self._refuse_token_moving_program_commitments(
            program,
            Project.objects.filter(pk__in=program.detached_project_ids or [], program__isnull=True),
        )
        with transaction.atomic():
            try:
                reattached = restore_program(program, actor=request.user)
            except KeyAssignmentError as exc:
                transaction.set_rollback(True)
                return Response({"code": [str(exc)]}, status=status.HTTP_400_BAD_REQUEST)
            except Program.DoesNotExist:
                # A concurrent restore won the row lock after the unlocked lookup
                # above: same outcome as a double-submit, so the same 404.
                transaction.set_rollback(True)
                raise Http404 from None

        # Program-scoped events cannot reach a client yet (#836), so the signal an
        # open tab can act on is per project: each re-attached live project's
        # breadcrumb and program chip change.
        for project_id in reattached:
            transaction.on_commit(
                partial(broadcast_board_event, project_id, "project_updated", {"id": project_id})
            )
        program = self.get_queryset().get(pk=program.pk)
        return Response(self.get_serializer(program).data, status=status.HTTP_200_OK)

    # -----------------------------------------------------------------------
    # Lifecycle actions (#530)
    # -----------------------------------------------------------------------

    @extend_schema(
        summary="Close the program",
        request=None,
        responses={200: ProgramSerializer},
    )
    @action(detail=True, methods=["post"], url_path="close")
    def close(self, request: Request, pk: str | None = None) -> Response:
        """Mark the program as closed (read-only shell). Owner only (#530).

        Closing a program freezes the program-level surfaces (members, settings,
        ceremonies). Child projects are NOT cascaded — they retain their own
        lifecycle, matching the UI dialog's "projects remain active" warning.
        """
        from trueppm_api.apps.sync.broadcast import broadcast_board_event

        program = _lock_live_program(self.get_object().pk)
        if program is None:
            return _program_gone_response()
        if not program.is_closed:
            program.is_closed = True
            program.closed_at = timezone.now()
            program.closed_by = request.user  # type: ignore[assignment]
            program.save(update_fields=["is_closed", "closed_at", "closed_by"])
            program_id = str(program.pk)
            transaction.on_commit(
                lambda: broadcast_board_event(program_id, "program_closed", {"id": program_id})
            )
        fresh = self.get_queryset().get(pk=program.pk)
        return Response(
            ProgramSerializer(fresh, context=self.get_serializer_context()).data,
            status=status.HTTP_200_OK,
        )

    @extend_schema(
        summary="Reopen a closed program",
        request=None,
        responses={200: ProgramSerializer},
    )
    @action(detail=True, methods=["post"], url_path="reopen")
    def reopen(self, request: Request, pk: str | None = None) -> Response:
        """Reopen a closed program. Owner only (#530)."""
        from trueppm_api.apps.sync.broadcast import broadcast_board_event

        program = _lock_live_program(self.get_object().pk)
        if program is None:
            return _program_gone_response()
        if program.is_closed:
            program.is_closed = False
            program.closed_at = None
            program.closed_by = None
            program.save(update_fields=["is_closed", "closed_at", "closed_by"])
            program_id = str(program.pk)
            transaction.on_commit(
                lambda: broadcast_board_event(program_id, "program_reopened", {"id": program_id})
            )
        fresh = self.get_queryset().get(pk=program.pk)
        return Response(
            ProgramSerializer(fresh, context=self.get_serializer_context()).data,
            status=status.HTTP_200_OK,
        )

    @extend_schema(
        summary="Transfer program sponsorship to another member",
        request=SponsorshipTransferBodySerializer,
        responses={
            200: ProgramSerializer,
            400: validation_envelope_400(
                "Missing new_owner_user_id, or new_owner_user_id/new_lead_user_id does "
                "not resolve to an existing active member of this program (an unknown "
                "id, a real id with no membership, and a deactivated member's id all "
                "return the same body — #4575)."
            ),
        },
    )
    @action(detail=True, methods=["post"], url_path="transfer-sponsorship")
    def transfer_sponsorship(self, request: Request, pk: str | None = None) -> Response:
        """Transfer program sponsorship to another existing member (#530).

        Body: ``{"new_owner_user_id": "<uuid>", "new_lead_user_id": "<uuid>?"}``.
        The new sponsor must already hold a ``ProgramMembership`` at any role —
        invite first if not. The current OWNER is atomically demoted to ADMIN.
        Optionally rotates ``program.lead`` so the program header chip moves
        with the role.
        """
        from django.contrib.auth import get_user_model

        from trueppm_api.apps.sync.broadcast import broadcast_board_event

        program = _lock_live_program(self.get_object().pk)
        if program is None:
            return _program_gone_response()
        # A non-object JSON body (list, string) has no ``.get`` — treat it as
        # empty so the ``new_owner_user_id is required`` branch returns 400
        # rather than raising AttributeError (500).
        body = request.data if isinstance(request.data, dict) else {}
        new_owner_id = body.get("new_owner_user_id")
        new_lead_id = body.get("new_lead_user_id")

        if not new_owner_id:
            return Response(
                {"detail": "new_owner_user_id is required."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        # An unresolvable id (unknown pk, or a pk that doesn't even parse)
        # returns the SAME 400 body as "that user exists but isn't a member"
        # below — not a distinct 404 — so neither status code nor message
        # lets a caller distinguish "no such user" from "real user, not a
        # member" (or "real user, deactivated") without ever seeing the
        # target's email. See services.py's module docstring on these
        # constants for the full rationale (#4575).
        User = get_user_model()
        try:
            new_owner = User.objects.get(pk=new_owner_id)
        except (User.DoesNotExist, DjangoValidationError, ValueError, TypeError):
            return Response(
                {"detail": PROGRAM_OWNER_NOT_MEMBER_DETAIL},
                status=status.HTTP_400_BAD_REQUEST,
            )

        new_lead = None
        if new_lead_id:
            try:
                new_lead = User.objects.get(pk=new_lead_id)
            except (User.DoesNotExist, DjangoValidationError, ValueError, TypeError):
                return Response(
                    {"detail": PROGRAM_LEAD_NOT_MEMBER_DETAIL},
                    status=status.HTTP_400_BAD_REQUEST,
                )

        try:
            transfer_program_sponsorship(
                program=program,
                new_owner=new_owner,
                actor=request.user,
                new_lead=new_lead,
            )
        except DjangoValidationError as exc:
            # False positive: surfaces the service's own curated validation
            # message (role/membership reason), not a trace or internal.
            detail = exc.messages[0] if exc.messages else str(exc)
            return Response(
                {"detail": detail},  # codeql[py/stack-trace-exposure]
                status=status.HTTP_400_BAD_REQUEST,
            )

        program_id = str(program.pk)
        transaction.on_commit(
            lambda: broadcast_board_event(
                program_id,
                "program_sponsorship_transferred",
                {"id": program_id, "new_owner_id": str(new_owner.pk)},
            )
        )
        fresh = self.get_queryset().get(pk=program.pk)
        return Response(
            ProgramSerializer(fresh, context=self.get_serializer_context()).data,
            status=status.HTTP_200_OK,
        )

    @extend_schema(
        summary="List draft projects a program split covers",
        responses={200: ProgramSplitDraftsSerializer},
    )
    @action(detail=True, methods=["get"], url_path="split-drafts")
    def split_drafts(self, request: Request, pk: str | None = None) -> Response:
        """Draft projects a split moves or leaves behind (#1276).

        ``GET /programs/{pk}/projects/`` hides drafts (``visible_projects``), but
        ``split_program`` covers every live project, so the split review needs
        them. A draft is named only when the caller is a member of it (a draft is
        member-only, ADR-1434). An agent token is also not told the name of a
        draft whose project has MCP access off. The rest are counted and stay on
        the closed program.

        Owner only, the same gate as ``split``.
        """
        from trueppm_api.apps.access.permissions import live_member_project_ids
        from trueppm_api.apps.projects.mcp_settings import mcp_excluded_project_ids

        program = self.get_object()
        # Everything the roster's draft exclusion drops, without restating it.
        live = Project.objects.filter(program=program, is_deleted=False)
        drafts = list(
            live.exclude(pk__in=visible_projects(live).values("pk"))
            .order_by("name", "pk")
            .values_list("pk", "name")
        )
        readable = live_member_project_ids(request.user, [pk for pk, _ in drafts])
        readable -= set(mcp_excluded_project_ids(request) or ())
        named = [{"id": pk, "name": name} for pk, name in drafts if pk in readable]
        return Response(
            ProgramSplitDraftsSerializer(
                {"projects": named, "hidden_count": len(drafts) - len(named)}
            ).data
        )

    @extend_schema(
        summary="Split a program into sub-programs",
        request=ProgramSplitBodySerializer,
        responses={
            200: OpenApiResponse(
                response=inline_serializer(
                    name="ProgramSplitResponse",
                    fields={
                        "program": ProgramSerializer(),
                        "sub_programs": ProgramSerializer(many=True),
                    },
                ),
                description=(
                    "The closed parent program plus the created sub-programs: "
                    "`{program, sub_programs}`."
                ),
            ),
            400: OpenApiResponse(
                description="Invalid payload, or a project does not belong to this program."
            ),
            409: OpenApiResponse(
                description=(
                    "`cross_project_dependencies`: the split would separate the two ends "
                    "of a cross-project dependency. Nothing is changed."
                )
            ),
        },
    )
    @action(detail=True, methods=["post"], url_path="split")
    def split(self, request: Request, pk: str | None = None) -> Response:
        """Split a program into sub-programs and close the original (ADR-0156, #967).

        Each entry in ``splits`` becomes a new program owned by the caller
        (methodology copied from the parent, inheritable settings left to inherit
        the workspace defaults); the entry's projects are moved under it. Only the
        ``Project.program`` FK moves, so tasks, dependencies, baselines, and history
        are preserved. A split that would separate the two ends of a cross-project
        dependency is refused with ``409`` (#4492). The original program is closed
        afterwards and keeps any projects that were not redistributed. The whole
        operation is atomic.

        Owner only (``IsProgramOwner``); a closed program cannot be split
        (``IsProgramNotClosed``), which also makes a retried request safe — once
        the parent is closed a replay is rejected before it can double-split.

        Body: ``{"splits": [{"name": str, "project_ids": [uuid]}, ...]}``
        """
        from trueppm_api.apps.access.services import split_program
        from trueppm_api.apps.projects.services import KeyAssignmentError
        from trueppm_api.apps.sync.broadcast import broadcast_board_event

        # Owner-only object check (also confirms the program exists).
        program = self.get_object()

        # Guard the top-level body shape first: a non-object JSON body (string/
        # scalar) has no ``.get``, so an unguarded access raises AttributeError →
        # 500. Any non-object body is treated as a missing "splits" → 400 (#2126).
        splits = request.data.get("splits") if isinstance(request.data, dict) else None
        if not isinstance(splits, list) or not splits:
            return Response(
                {"detail": "splits must be a non-empty array."},
                status=status.HTTP_400_BAD_REQUEST,
            )
        # Bound the number of sub-programs created in one call — even an Owner
        # shouldn't be able to spawn unbounded empty programs in a single request.
        if len(splits) > _MAX_SPLITS:
            return Response(
                {"detail": f"A program can be split into at most {_MAX_SPLITS} sub-programs."},
                status=status.HTTP_400_BAD_REQUEST,
            )
        for split in splits:
            if not isinstance(split, dict):
                return Response(
                    {"detail": "Each split entry must be an object."},
                    status=status.HTTP_400_BAD_REQUEST,
                )
            if not split.get("name") or not isinstance(split.get("project_ids"), list):
                return Response(
                    {"detail": "Each split must include 'name' and 'project_ids' array."},
                    status=status.HTTP_400_BAD_REQUEST,
                )
            # ``name`` is stored as-is: a list would persist as its repr and an over-long
            # string is a database error, so bound it by the column before any write.
            split["name"] = require_text(split["name"], "name", Program)

        # Only the projects named in the body leave the program; the rest stay with it.
        named = {str(pid) for split in splits for pid in split["project_ids"]}
        members = Project.objects.filter(program=program, is_deleted=False)
        self._refuse_token_detaching_commitments(program, members, named=named)

        try:
            sub_programs = split_program(program=program, splits=splits, actor=request.user)
        except Program.DoesNotExist:
            # Deleted between get_object() and the row lock (#5260).
            return _program_gone_response()
        except DjangoValidationError as exc:
            # False positive: surfaces the service's own curated validation
            # message (the offending project id is the caller's own input).
            detail = exc.messages[0] if exc.messages else str(exc)
            return Response(
                {"detail": detail},  # codeql[py/stack-trace-exposure]
                status=status.HTTP_400_BAD_REQUEST,
            )
        except KeyAssignmentError as exc:
            # A sub-program's derived key hit next_free_key's suffix-attempt cap
            # (security-review Low, perf-check Low) — a 400, not a 500.
            return Response({"detail": str(exc)}, status=status.HTTP_400_BAD_REQUEST)

        program_id = str(program.pk)
        sub_ids = [str(sub.pk) for sub in sub_programs]
        transaction.on_commit(
            lambda: broadcast_board_event(
                program_id,
                "program_split",
                {"id": program_id, "sub_program_ids": sub_ids},
            )
        )

        fresh = self.get_queryset().get(pk=program.pk)
        return Response(
            {
                "program": ProgramSerializer(fresh, context=self.get_serializer_context()).data,
                "sub_programs": ProgramSerializer(
                    sub_programs, many=True, context=self.get_serializer_context()
                ).data,
            },
            status=status.HTTP_200_OK,
        )

    # -----------------------------------------------------------------------
    # Custom actions
    # -----------------------------------------------------------------------

    @extend_schema(
        summary="List projects in this program",
        responses={200: ProgramProjectRowSerializer(many=True)},
    )
    # This action returns a bare array, but ProgramViewSet sets pagination_class,
    # so the auto-schema would otherwise declare a PaginatedProjectList envelope
    # the real body violates (#2213). Opt out so the schema matches the response.
    @suppress_list_pagination
    @action(detail=True, methods=["get"], url_path="projects")
    def projects(self, request: Request, pk: str | None = None) -> Response:
        """List projects in this program.

        URL: ``GET /api/v1/programs/{pk}/projects/``

        Permission: IsProgramMember (any program role can see the project list,
        but the project itself only opens if the user also has project membership
        — that gate is enforced by the project's own viewset on click-through).

        Because that gate is membership-*existence* only, a program **Viewer** reaches
        this action, and the row set below is every non-draft project in the program
        rather than the caller's own. Both halves are deliberate — a program member is
        meant to see what is in the program — but together they mean the response shape
        is the disclosure boundary, which is why this serializes
        ``ProgramProjectRowSerializer`` and not ``ProjectSerializer`` (#3439). Read that
        class's docstring before widening it; the fields it omits are governance
        settings that belong on the membership-gated ``GET /projects/{id}/``.
        """
        from trueppm_api.apps.projects.mcp_settings import mcp_excluded_project_ids

        program = self.get_object()
        # Per-project overdue / at-risk counts (#560), so the Projects tab reads
        # like a morning standup. "Incomplete" excludes COMPLETE and soft-deleted
        # rows; "overdue" = past the CPM early_finish; "at-risk" reuses the
        # canonical ≤5-working-days-of-float rule (cf. ProjectViewSet.status_summary).
        #
        # Computed below via program_rollup.drift_counts_by_project(), a grouped
        # query over Task keyed by project_id (same shape as
        # risk_counts_by_project), rather than an annotation on this Project
        # queryset (#4276): leaf rows only — a phase's `total_float`/
        # `early_finish` are rollups of its children (ADR-0024/ADR-0293), not
        # facts about the phase row itself — and that exclusion's RawSQL names
        # its own FROM table (`projects_task`) literally, which neither a
        # reverse-FK `Count("tasks", filter=...)` (the join Django adds for
        # `tasks` is not guaranteed to resolve to that bare name) nor a second
        # correlated `Subquery` over `Task` stacked in the same `.annotate()`
        # (Django disambiguates with `U0`/`U1` instead) can be relied on to
        # preserve. See that function's docstring for why.
        # ---------------------------------------------------------------------
        # THIS ACTION BUILDS ITS OWN QUERYSET, and therefore inherits NOTHING from
        # ProjectScopedViewSet.get_queryset — not its `pk__in=member_project_ids`
        # membership filter, and not the per-caller annotations it adds on the way
        # past. That bypass has now produced three separate defects: `is_pinned`
        # silently false on every row (#2553), `my_role`/`can_author` silently null
        # and false on every row (#3357), and the full 86-field ProjectSerializer
        # reaching callers with no ProjectMembership (#3439). Each was repaired here
        # by hand, below, because there is no shared path to inherit from.
        #
        # So: the row set is program-scoped, NOT membership-scoped — every non-draft
        # project in the program, for any program role down to Viewer. That is
        # intentional (a program member is meant to see what is in the program), and
        # it is why the response serializer, not the filter, is what keeps a
        # non-member row safe. If you add a per-caller field to ProjectSerializer,
        # it does NOT arrive here; wire it explicitly, and decide whether it belongs
        # on ProgramProjectRowSerializer at all.
        #
        # Visibility (ADR-1434 §4): a PRIVATE project's row — its existence, name,
        # code, start date, health and risk counts — still reaches every program
        # member here. PRIVATE narrows the *workspace-wide* audience of the record; the
        # program roster is the coordination audience for the program's own project
        # list, and its child data stays membership-scoped regardless. Narrowing this
        # route would be a separate, deliberate decision that supersedes ADR-1434 §4.
        # ---------------------------------------------------------------------
        qs = (
            visible_projects(Project.objects.filter(program=program, is_deleted=False))
            # `program` is select_related because the three surviving inheritance reads
            # — effective_methodology, inherited_methodology, effective_iteration_label
            # — resolve project ?? program ?? workspace and would otherwise cost a query
            # per row for the program tier. (The workspace tier is the shared singleton,
            # loaded once by the serializer's cached workspace.)
            #
            # The calendar joins and the two `*__exceptions` prefetches that used to sit
            # here are GONE with #3439: they existed solely for `effective_calendar` /
            # `calendar_source`, and ProgramProjectRowSerializer does not serialize
            # either. Keeping them cost two queries per request — each an unbounded read
            # of calendar-exception rows — to build data nothing rendered. Re-add them
            # only alongside a field that actually reads a calendar.
            .select_related("program")
            .annotate(
                # Bulk-methodology impact preview counts (#3296). Each is its own
                # correlated Subquery — a single-column, single-group query plan
                # over its own base model — rather than a filtered Count joined
                # onto this Project queryset's `tasks` / `baselines` / dependency
                # relations, which would multiply the join instead of adding to
                # it. (overdue_count/at_risk_count moved off this queryset
                # entirely, to program_rollup.drift_counts_by_project() — see the
                # comment above this annotate() block.)
                sprint_count=Coalesce(
                    Subquery(
                        Sprint.objects.filter(project=OuterRef("pk"))
                        .order_by()
                        .values("project")
                        .annotate(c=Count("id"))
                        .values("c"),
                        output_field=IntegerField(),
                    ),
                    0,
                ),
                # Mirrors `_backlog_stories()` (product_backlog_services.py) — the
                # same scope the product-backlog view lists, which WATERFALL hides.
                backlog_story_count=Coalesce(
                    Subquery(
                        Task.objects.filter(
                            project=OuterRef("pk"),
                            is_deleted=False,
                            status=TaskStatus.BACKLOG,
                            sprint__isnull=True,
                        )
                        .exclude(type=TaskType.EPIC)
                        .order_by()
                        .values("project")
                        .annotate(c=Count("id"))
                        .values("c"),
                        output_field=IntegerField(),
                    ),
                    0,
                ),
                baseline_count=Coalesce(
                    Subquery(
                        Baseline.objects.filter(project=OuterRef("pk"))
                        .order_by()
                        .values("project")
                        .annotate(c=Count("id"))
                        .values("c"),
                        output_field=IntegerField(),
                    ),
                    0,
                ),
                # `Dependency.objects` is the unfiltered default manager (sync/reap
                # need soft-deleted rows elsewhere) — `is_deleted=False` here mirrors
                # `LiveDependencyManager`, the scope the Gantt itself draws.
                dependency_count=Coalesce(
                    Subquery(
                        Dependency.objects.filter(
                            predecessor__project=OuterRef("pk"), is_deleted=False
                        )
                        .order_by()
                        .values("predecessor__project")
                        .annotate(c=Count("id"))
                        .values("c"),
                        output_field=IntegerField(),
                    ),
                    0,
                ),
            )
            .order_by("start_date", "name")
        )
        # ADR-0678 T1 (#2482): this lists CHILD PROJECT rows (with per-project task
        # counts), which the mixin's Program-row filter does not reach.
        _excluded = mcp_excluded_project_ids(request)
        if _excluded is not None:
            qs = qs.exclude(pk__in=_excluded)
        # `is_pinned` for THIS caller (#2553). The annotation normally arrives via
        # ProjectViewSet.get_queryset, which this action bypasses by building its
        # own queryset — and ProjectSerializer.get_is_pinned reads the attribute
        # defensively, so the omission degraded to a silent `false` on every row
        # rather than raising. Bound positionally to request.user (ADR-0627 §D5),
        # so it can only ever answer "did I pin this".
        qs = annotate_is_pinned(qs, request.user, field="project")
        # …and `_my_role` for the same reason, one class of bug later (#3357).
        # `ProjectSerializer` derives THREE caller-scoped fields from this annotation —
        # `my_role`, `my_role_label` and `can_author` — plus, as of #3357,
        # `can_undo_batch_operations`. Every one of them reads the attribute
        # defensively and then falls back to a request-scoped lookup, and this action
        # serializes without `context`, so the fallback finds no request and fails
        # closed. The result was not "degraded": it was a confident `null` role and a
        # uniform `can_author: false` on every row for every caller including an
        # Owner, on a route whose `@extend_schema` publishes `ProjectSerializer` as its
        # response. A Subquery, so this stays one scalar per row rather than the
        # per-row membership query the fallback path would have cost.
        if request.user is not None and request.user.is_authenticated:
            from trueppm_api.apps.access.models import ProjectMembership

            qs = qs.annotate(
                _my_role=Subquery(
                    ProjectMembership.objects.filter(
                        project=OuterRef("pk"), user=request.user, is_deleted=False
                    ).values("role")[:1]
                )
            )
        # #3420: ProgramViewSet declares SearchFilter + OrderingFilter, so
        # drf-spectacular publishes `search` and `ordering` on this operation — but the
        # action never ran them, so both were accepted, documented, and dropped. Honor
        # them: `search_fields = ["name", "code"]` and `ordering_fields = ["name"]` are
        # all real Project columns, so they need no translation to apply here.
        #
        # Applied AFTER the `.order_by("start_date", "name")` above, deliberately.
        # OrderingFilter is a no-op when the caller sends no `?ordering=` (the view sets
        # no `ordering` default), so the roster's start-date order survives untouched;
        # send one and it replaces that order, which is the whole point. Running it
        # *before* the `order_by` — the obvious placement — would let the hardcoded
        # order clobber the caller's every time, reintroducing the same silent-drop bug
        # one line later.
        #
        # Second effect, deliberate: `McpReadableViewMixin.filter_queryset` is in this
        # viewset's MRO, so this call ALSO runs the ADR-0678 opt-out over the Project
        # queryset (it dispatches on the model, landing on the `Project` branch). That
        # duplicates the explicit `mcp_excluded_project_ids` exclusion above — the two
        # are idempotent and agree. Both are kept on purpose: the explicit exclude is the
        # #2482 T1 enforcement and must not depend on this line's placement, and this
        # line must not be reordered to "avoid" a filter it is not the authority for.
        # For an agent token it also sets `request._mcp_scope_filtered`, so the T8 audit
        # annotation now records the narrowing on this route as well.
        qs = self.filter_queryset(qs)
        # Materialized here (one query — the queryset above, including every
        # annotation, is still lazy up to this point) so overdue_count/
        # at_risk_count can be attached as plain attributes from the
        # drift_counts_by_project() dict (#4276) — the same `getattr(obj,
        # "overdue_count", None)` read ProjectSerializer.get_overdue_count()
        # already does, so neither the serializer nor its field declarations
        # change. A second query (the grouped Task aggregate), not a per-row
        # query: project_rows is the full bounded page, not one row at a time.
        project_rows = list(qs)
        drift_counts = drift_counts_by_project([p.id for p in project_rows])
        for p in project_rows:
            # Dynamic attributes, same as the other `_change_reason`-style
            # non-field writes in this app — there is no model field to type
            # them against, by design (see the comment above).
            p.overdue_count, p.at_risk_count = drift_counts.get(  # type: ignore[attr-defined]
                p.id, (0, 0)
            )
        # Serialized WITH context (#3439). Be precise about why, because the obvious
        # reason is no longer the true one: of the 20 retained fields, the only two that
        # ever read `self.context["request"]` were `can_author` and
        # `can_undo_batch_operations`, and ProgramProjectRowSerializer overrides both to
        # resolve from the `_my_role` annotation alone. So **no retained field needs the
        # request today**. It is passed because a serializer rendering a response should
        # be able to see the request that asked for it — the omission was a latent defect
        # waiting on the first context-reading field anyone added — and passing it now
        # means that field works instead of silently failing closed.
        #
        # The cost of passing it is bounded and checked: it activates the parent's
        # `__init__` branch that re-scopes `copy_settings_from`, which exits without a
        # query because that field is absent from `Meta.fields`. Add a write-only field
        # to this serializer and that branch starts costing a membership query per
        # request — and the two overridden getters are what keep the per-ROW cost at
        # zero. See the query-count test before changing either.
        rows_data = ProgramProjectRowSerializer(
            project_rows, many=True, context={"request": request}
        ).data
        for row_data in rows_data:
            apply_agent_strips(row_data, request, self.agent_strips["projects"])
        return Response(rows_data)

    @extend_schema(
        summary="Get the program-scoped integrations summary",
        responses={
            200: OpenApiResponse(
                response=ProjectIntegrationsSummarySerializer,
                description=(
                    "Summary object with `webhooks` and `api_tokens` sections "
                    "scoped to the program (same shape as the project summary)."
                ),
            ),
            503: OpenApiResponse(
                description="A subservice failed; body names the `failed` section."
            ),
        },
    )
    @action(detail=True, methods=["get"], url_path="integrations-summary")
    def integrations_summary(self, request: Request, pk: str | None = None) -> Response:
        """Program-scoped integrations summary (ADR-0076).

        URL: ``GET /api/v1/programs/{pk}/integrations-summary/``

        Returns the program's outbound webhooks and inbound API tokens that
        are scoped to the program itself — does NOT bubble up resources from
        child projects (those have their own per-project summaries).

        Same shape and per-section 503 fallback semantics as the project
        endpoint so the frontend can re-use the hook contract.
        """
        import logging

        from django.db.models import Q
        from rest_framework import status as drf_status

        from trueppm_api.apps.projects.views import (
            _summarize_api_tokens,
            _summarize_webhooks,
        )

        logger = logging.getLogger(__name__)

        program = self.get_object()
        sections: dict[str, Any] = {}

        try:
            sections["webhooks"] = _summarize_webhooks(
                Q(program_id=program.id),
                # Role alone would hand an Admin's agent token the credential (#5307).
                show_full_url=not is_agent_token(request.auth)
                and IsProgramAdmin().has_object_permission(request, self, program),
            )
        except Exception:
            logger.exception("program integrations-summary webhooks subservice failed")
            return Response(
                {"failed": "webhooks"},
                status=drf_status.HTTP_503_SERVICE_UNAVAILABLE,
            )

        try:
            sections["api_tokens"] = _summarize_api_tokens(Q(program_id=program.id))
        except Exception:
            logger.exception("program integrations-summary api_tokens subservice failed")
            return Response(
                {"failed": "api_tokens"},
                status=drf_status.HTTP_503_SERVICE_UNAVAILABLE,
            )

        return Response(sections, status=drf_status.HTTP_200_OK)

    @extend_schema(
        summary="Count who @program-stakeholders reaches",
        responses={
            200: inline_serializer(
                name="ProgramMentionReach",
                fields={
                    "group_key": serializers.CharField(),
                    "viewer_member_count": serializers.IntegerField(),
                    "external_stakeholder_count": serializers.IntegerField(),
                },
            )
        },
    )
    @action(detail=True, methods=["get"], url_path="mention-reach")
    def mention_reach(self, request: Request, pk: str | None = None) -> Response:
        """Who the ``@program-stakeholders`` alias reaches, counted per arm.

        URL: ``GET /api/v1/programs/{pk}/mention-reach/``

        The alias has two arms that ADR-0264 deliberately keeps apart, and this
        endpoint keeps them apart too:

        * ``viewer_member_count`` — exact-``Role.VIEWER`` members across the
          program's live projects, deduplicated by user. Real accounts; they get a
          durable in-app notification today.
        * ``external_stakeholder_count`` — registry rows with no ``User``. They
          receive nothing today; outbound delivery is deferred to #1675.

        **The response carries no total on purpose** (ADR-0697 §1a). Summing the two
        arms would re-assert in the API the very union #1675 removed from the
        resolver — the union under which an internal mention could silently email a
        client. Clients must render the arms separately.

        Computed on read from the same querysets the resolver uses, so the number a
        PM is shown is the number a mention would fan out to. Permission: program
        Admin+.
        """
        from trueppm_api.apps.access.groups import count_program_stakeholder_reach
        from trueppm_api.apps.projects.mcp_settings import mcp_excluded_project_ids

        program = self.get_object()

        # ADR-0678 T1 (#2482): the internal arm aggregates CHILD PROJECT membership,
        # which the mixin's row filter — it only ever sees the Program row — cannot
        # reach. Intersect explicitly, exactly as rollup/schedule/projects do. The
        # ADR-0678 T8 audit flag needs no set here: get_object() already ran the
        # mixin's filter, which sets it centrally for a token caller.
        reach = count_program_stakeholder_reach(
            program.pk, exclude_project_ids=mcp_excluded_project_ids(request)
        )
        return Response(
            {
                "group_key": "program-stakeholders",
                "viewer_member_count": reach.viewer_member_count,
                "external_stakeholder_count": reach.external_stakeholder_count,
            }
        )

    @extend_schema(
        summary="Read or update the program rollup KPIs config",
        request=ProgramRollupConfigSerializer,
        responses={200: ProgramRollupConfigSerializer},
    )
    @action(detail=True, methods=["get", "patch"], url_path="rollup-config")
    def rollup_config(self, request: Request, pk: str | None = None) -> Response:
        """Read or update the program rollup KPIs config (ADR-0169, #527).

        URL: ``GET|PATCH /api/v1/programs/{pk}/rollup-config/``

        Permission split is method-level (see ``get_permissions``): any
        member can read, only admins can write. Audit is automatic via the
        ``HistoricalRecords()`` already on Program — every successful PATCH
        creates a ``HistoricalProgram`` row with the field diff.
        """
        program = self.get_object()
        if request.method == "GET":
            return Response(ProgramRollupConfigSerializer(program).data)

        self._relock_for_token(program)
        serializer = ProgramRollupConfigSerializer(program, data=request.data, partial=True)
        serializer.is_valid(raise_exception=True)
        serializer.save()
        # Re-serialize from the fresh instance so the response carries any
        # field-level normalization (de-duped KPI list) applied by the
        # serializer's validators.
        return Response(ProgramRollupConfigSerializer(program).data)

    @extend_schema(
        summary="Compute the program KPI rollup across its projects",
        responses={200: ProgramRollupSerializer},
    )
    @action(detail=True, methods=["get"], url_path="rollup")
    def rollup(self, request: Request, pk: str | None = None) -> Response:
        """Computed rollup of the enabled KPIs across the program's projects.

        URL: ``GET /api/v1/programs/{pk}/rollup/``

        Consumes the #527 config (``rollup_enabled_kpis`` +
        ``rollup_aggregation_policy``) and returns the rolled-up values per
        ADR-0088 — the program health band, the active policy (and whether it
        could be honored), the contributing project count, and a per-KPI map.
        This endpoint owns the program-level figures (ADR-1314 amendment, #4779):
        it carries ``as_of`` and a ``definitions`` map, ``program_health`` is the
        SPI schedule-health rollup (ADR-0088), and a
        configured figure with no value carries a ``reason`` instead of being
        dropped.

        Read-only and computed on demand (no persisted rollup row), so it always
        reflects the projects' current state. Permission: any program member.

        The cost KPIs (``cost_variance`` / ``budget_utilization``) carry values only
        for a caller who is program Admin+ AND project Admin+ on every contributing
        project (ADR-1324 §4); everyone else gets
        ``{"available": False, "reason": "cost_restricted"}``. A token caller is
        judged by its user's role, so an MCP agent sees what its human would.
        """
        from trueppm_api.apps.access.permissions import (
            effective_program_role,
            live_member_project_ids,
        )
        from trueppm_api.apps.projects.cross_project_slip import slipping_link_count
        from trueppm_api.apps.projects.health_band import (
            program_health_facts,
            program_health_projects,
        )
        from trueppm_api.apps.projects.mcp_settings import mcp_excluded_project_ids
        from trueppm_api.apps.projects.metric_provenance import METRIC_DEFINITIONS
        from trueppm_api.apps.projects.program_rollup import (
            compute_program_rollup,
            next_program_milestone,
            p80_completion_entry,
            program_project_rows,
            program_summary,
            worst_project,
        )

        program = self.get_object()
        role = effective_program_role(request, program.pk)
        excluded = mcp_excluded_project_ids(request)
        # Every figure below judges a project on its own clock; resolve the clocks once.
        zones = project_zones(Project.objects.filter(program=program).values("pk"))
        schedule_bands: dict[Any, str] = {}
        spi_detail: dict[Any, tuple[float | None, str | None]] = {}
        payload = compute_program_rollup(
            program,
            schedule_bands_out=schedule_bands,
            spi_out=spi_detail,
            zones=zones,
            # ADR-0678 T1 (#2482): this is a program-scoped read that aggregates
            # CHILD PROJECT data, so the mixin's row filter (which sees only the
            # Program row) does not reach it. Opted-out projects are dropped here.
            exclude_project_ids=excluded,
            # Program Admin+ here; project Admin+ on every contributing project
            # is checked inside (ADR-1324 §4 — program roles do not cascade).
            # An agent without Resources read is judged as a caller who cannot see cost
            # (#5118): ``None`` takes the existing ``cost_restricted`` path, which also
            # refuses ``weighted_by_budget`` (the weighting would leak budget ratios), so
            # a budget-weighted program's health is not a back door to the budgets.
            cost_viewer=(
                request.user
                if role is not None
                and role >= Role.ADMIN
                and not agent_lacks_read(request, "resources")
                else None
            ),
        )
        # The overview's rows and lead figure (#4799). Built here rather than in
        # compute_program_rollup so the weekly digest, which has no viewer, never
        # pays for them. Per-project detail only for projects the caller belongs to.
        contributing = list(program_health_projects([program.pk], exclude_project_ids=excluded))
        accessible = live_member_project_ids(request.user, [p.pk for p in contributing])
        payload["projects"] = program_project_rows(
            program,
            accessible_project_ids=accessible,
            exclude_project_ids=excluded,
            schedule_bands=schedule_bands,
            spi_detail=spi_detail,
            zones=zones,
            # Row order follows baseline slip; an agent without Baselines read gets a
            # stable name order so the ranking cannot be read off the rows (#5201).
            slip_ordered=not agent_lacks_read(request, "baselines"),
        )
        # The lead figure is served whether or not the KPI is enabled; reuse the KPI's
        # entry when it is (same project set) rather than reading the forecasts twice.
        kpi_entry = payload["kpis"].get("p80_completion")
        payload["forecast"] = (
            kpi_entry
            if kpi_entry is not None and kpi_entry.get("available")
            else p80_completion_entry([row["id"] for row in payload["projects"]], zones=zones)
        )
        # Counts only over the projects the caller can open: a count that included a
        # redacted project would disclose its band or risk total by subtraction.
        member_of = [row["id"] for row in payload["projects"] if row["accessible"]]
        payload["summary"] = {
            **program_summary(member_of, schedule_bands),
            "slipping_cross_project_link_count": slipping_link_count(program, member_of),
        }
        # The worst child's band (ADR-1464), over the same projects as every figure above.
        # Beside ``program_health``, not instead of it: that one is schedule performance.
        payload.update(program_health_facts(contributing, accessible_project_ids=accessible))
        payload["definitions"]["health_band"] = METRIC_DEFINITIONS["rollup.health_band"]
        # The no-KPI overview's computed facts (#4855): which project is worst placed
        # and which milestone comes next. Same floor as the summary: naming a project
        # with its band, or a milestone with its date, is a per-project figure, so only
        # projects the caller is a member of are candidates.
        worst = worst_project(member_of, schedule_bands)
        payload["critical_project"] = (
            None
            if worst is None
            else {"id": str(worst["id"]), "name": worst["name"], "health": worst["health"]}
        )
        payload["next_milestone"] = next_program_milestone(member_of, zones=zones)
        # The lead P80 and the rows are defined whether or not the KPI is enabled.
        payload["definitions"]["p80_completion"] = METRIC_DEFINITIONS["rollup.p80_completion"]
        # The range beside it (#2408): the lead figure carries P50 and P95 too.
        for key in ("p50_completion", "p95_completion"):
            payload["definitions"][key] = METRIC_DEFINITIONS[f"rollup.{key}"]
        payload["definitions"]["projects"] = METRIC_DEFINITIONS["rollup.project_row"]
        for key in (
            "projects_on_track",
            "open_risk_count",
            "cross_project_link_count",
            "slipping_cross_project_link_count",
            "critical_project",
            "next_milestone",
        ):
            payload["definitions"][key] = METRIC_DEFINITIONS[f"rollup.{key}"]
        # Capability scope (#5118): this Schedule-area rollup embeds other areas' figures.
        apply_agent_strips(payload, request, self.agent_strips["rollup"])
        return Response(payload)

    @extend_schema(
        summary="Health band of each program the caller is a member of",
        responses={200: ProgramHealthSummarySerializer(many=True)},
    )
    @action(detail=False, methods=["get"], url_path="health-summary")
    def health_summary(self, request: Request) -> Response:
        """Each program's own health band, one row per program (ADR-1464 Decision 5).

        URL: ``GET /api/v1/programs/health-summary/``

        A row carries the same fields ``/programs/{id}/rollup/`` publishes for that
        program and that caller, from the same reduction, so a list and the program page
        cannot disagree. That includes what is withheld: ``derivation.driver_project``
        names a project only when the caller is a member of it.

        Rows sit side by side. Nothing is counted, ranked or combined across programs:
        that would be a portfolio figure, which is not part of this edition.

        Scope is membership. A WORKSPACE-visible program the caller is not in appears in
        ``/programs/`` but not here, because its rollup refuses them too.

        Paged like ``/programs/``. The query count is the same for any number of programs
        and projects on the page.
        """
        from trueppm_api.apps.access.permissions import live_member_project_ids
        from trueppm_api.apps.projects.health_band import (
            health_facts_by_program,
            program_health_projects,
        )
        from trueppm_api.apps.projects.mcp_settings import mcp_excluded_project_ids

        # filter_queryset, not get_queryset alone: it is where a program that opted out of
        # agent reads is dropped for a token (ADR-0678).
        programs = self.filter_queryset(self.get_queryset())
        # Names are not unique, and an unstable order loses rows between pages.
        programs = programs.order_by(*programs.query.order_by, "pk").values("id", "name")
        page = self.paginate_queryset(programs) or []
        ids = [row["id"] for row in page]
        projects = list(
            program_health_projects(ids, exclude_project_ids=mcp_excluded_project_ids(request))
        )
        health = health_facts_by_program(
            ids,
            projects,
            accessible_project_ids=live_member_project_ids(request.user, [p.pk for p in projects]),
        )
        rows = [
            apply_agent_strips(
                {"id": str(row["id"]), "name": row["name"], **health[row["id"]]},
                request,
                self.agent_strips["health_summary"],
            )
            for row in page
        ]
        return self.get_paginated_response(rows)

    @extend_schema(
        summary="Compute the program-true cross-project schedule",
        responses={
            200: ProgramScheduleSerializer,
            503: OpenApiResponse(
                description=(
                    "No free CPM slot in this API process (CPM_ON_READ_MAX_CONCURRENT, "
                    "#4657). Body {code: schedule_busy, detail}; retry after Retry-After."
                )
            ),
        },
    )
    @action(
        detail=True,
        methods=["get"],
        url_path="schedule",
        throttle_classes=[ProgramScheduleThrottle],
    )
    def schedule(self, request: Request, pk: str | None = None) -> Response:
        """Merged, program-true critical path across the program's projects.

        URL: ``GET /api/v1/programs/{pk}/schedule/``

        Loads every member project's tasks and every accepted cross-project edge
        into one engine graph and runs the deterministic CPM once (ADR-0120 D3
        read side; render-don't-derive per ADR-0115) — the source the #1118
        program schedule view consumes. Computed on demand and shared between
        readers while no input has changed (``program_schedule_cache``), so it
        always reflects current project state.

        Permission: any program member (closed programs stay readable for
        forensics). Tasks in member projects the requester cannot read are
        redacted to the ADR-0120 D5 ExternalTaskCard shape — never their
        description, assignee, status, or points, only title and program-true
        CPM dates. The redaction is applied to every response, never cached.
        """
        from trueppm_api.apps.access.permissions import (
            _membership_role,
            role_can_subscribe_live,
        )
        from trueppm_api.apps.projects.mcp_settings import mcp_excluded_project_ids
        from trueppm_api.apps.projects.program_schedule import render_program_schedule
        from trueppm_api.apps.projects.program_schedule_cache import (
            ProgramScheduleBusy,
            program_schedule_core,
        )
        from trueppm_api.apps.scheduling.cpm_admission import cpm_busy_response

        program = self.get_object()

        def can_access(project_id: Any) -> bool:
            return _membership_role(request, project_id) is not None

        try:
            # On a miss the merged CPM pass runs on this request thread (#4657).
            core = program_schedule_core(
                program,
                can_access_project=can_access,
                # ADR-0678 T1 (#2482): opted-out projects are DROPPED from the merged
                # graph, not redacted — the ExternalTaskCard redaction still exposes
                # task titles and program-true CPM dates, which is the wrong answer for
                # a project that explicitly withheld consent.
                exclude_project_ids=mcp_excluded_project_ids(request),
            )
        except ProgramScheduleBusy:
            return cpm_busy_response()
        # ``core`` may be shared with viewers whose access differs; this is where the
        # caller's own access is applied, on every read.
        payload = render_program_schedule(
            core,
            can_access_project=can_access,
            # #4375: the program page opens one socket per member project; this
            # is the consumer's own floor, so it never dials one that refuses it.
            # ``_membership_role`` caches per request, so this adds no queries
            # beyond the ``can_access_project`` lookups above.
            can_subscribe_live=lambda project_id: role_can_subscribe_live(
                _membership_role(request, project_id)
            ),
        )
        # Capability scope (#5118): the edge list is Dependencies data.
        apply_agent_strips(payload, request, self.agent_strips["schedule"])
        return Response(payload)

    @extend_schema(
        summary="Search tasks across a program's projects (cross-project dep picker)",
        parameters=[
            *SEARCH.parameters(
                "Case-insensitive substring matched against task name or notes. An absent "
                "or blank term returns an empty list."
            ),
            OpenApiParameter(
                "exclude_project",
                OpenApiTypes.UUID,
                description=(
                    "Project to omit from results — the picker's own project, whose "
                    "tasks the client already has locally."
                ),
                required=False,
            ),
        ],
        responses={
            200: OpenApiResponse(
                response={
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {
                            "id": {"type": "string", "format": "uuid"},
                            "name": {"type": "string"},
                            "short_id": {"type": "integer", "nullable": True},
                            "short_id_display": {"type": "string"},
                            "qualified_id": {"type": "string"},
                            "project_id": {"type": "string", "format": "uuid"},
                            "project_name": {"type": "string"},
                        },
                        "required": [
                            "id",
                            "name",
                            "short_id_display",
                            "qualified_id",
                            "project_id",
                            "project_name",
                        ],
                    },
                },
                description=(
                    "Slim rows for tasks in member projects the caller can read, capped at 200."
                ),
            )
        },
    )
    @action(detail=True, methods=["get"], url_path="task-search")
    @SEARCH.flag
    def task_search(self, request: Request, pk: str | None = None) -> Response:
        """Search tasks across a program's projects, to pick a cross-project edge.

        URL: ``GET /api/v1/programs/{pk}/task-search/?search=<term>&exclude_project=<uuid>``

        Backs the ADR-0120 cross-project dependency picker: the schedule picker is
        single-project, so a user cannot today reach a sibling project's task to
        gate against it. This returns a slim, sensitive-field-free list scoped to
        the program's member projects **the caller can actively read** — the D5
        "creator needs read access to both tasks" creation rule. A member project
        the caller cannot read is simply not searched (its tasks are not offered),
        so no unauthorized task titles leak through the picker.

        Slim shape (``[{id, name, short_id, short_id_display, qualified_id,
        project_id, project_name}]``) carries no cost/budget/status/assignee
        fields, so role-based field visibility is moot — project readability is
        the only gate (same rationale as the per-project ``TaskViewSet.search``
        action). ``short_id`` is still returned for callers that need the raw
        value, but ``short_id_display``/``qualified_id`` are what a UI must
        render (#2671) — this hand-built row bypassed ``TaskSerializer``
        entirely and returned the raw hex, which is exactly the leak both the
        cross-project dependency picker (``ScheduleDependencyPicker``) and the
        cross-project relation picker (``RelatedLinkPicker``) inherited from it.
        ``qualified_id`` is where this endpoint matters most: it is the only one
        of the six/seven #2671 sites where results are genuinely cross-project,
        so the project-code prefix is what disambiguates two sibling projects'
        task 3 from each other.
        """
        from django.db.models import Case, IntegerField, Value, When

        from trueppm_api.apps.access.models import ProjectMembership

        program = self.get_object()

        # IsAuthenticated already gates this action; the guard also narrows the
        # type for the membership lookup below.
        user = request.user
        if not (user and user.is_authenticated):
            return Response([], status=status.HTTP_200_OK)

        raw_q = (SEARCH.get(request) or "").strip()
        if not raw_q:
            return Response([], status=status.HTTP_200_OK)
        # DoS guard: a pathological term can't force an unbounded trigram scan.
        q = raw_q[:100]

        exclude_project = request.query_params.get("exclude_project")

        # Member projects the caller can read, minus the picker's own project.
        # Readability is the D5 "read access to both tasks" rule; a non-readable
        # member project is dropped entirely (rather than redacted, as ``schedule``
        # does) because an unpickable task should not appear at all. A single
        # membership query resolves the whole program's readable set — the same
        # ``ProjectMembership`` predicate ``_membership_role`` applies per row, but
        # here in one pass rather than N per-project lookups.
        from trueppm_api.apps.projects.mcp_settings import mcp_excluded_project_ids

        membership_qs = ProjectMembership.objects.filter(
            project__program=program,
            project__is_deleted=False,
            user=user,
            is_deleted=False,
        )
        # ADR-0678 T1 (#2482): the picker searches tasks across CHILD PROJECTS, which
        # the mixin's Program-row filter does not reach. An opted-out project is
        # dropped entirely — the same treatment a non-readable member project gets.
        _excluded = mcp_excluded_project_ids(request)
        if _excluded is not None:
            membership_qs = membership_qs.exclude(project_id__in=_excluded)
        readable_ids = set(membership_qs.values_list("project_id", flat=True))
        # (name, code) per readable project — the code is what lets a result row
        # carry a qualified_id (#2671); before this it was name-only and every
        # row fell back to the ambiguous compact form.
        readable: dict[str, tuple[str, str]] = {}
        # Drafts are excluded (#2962/#3128): "search result" is on the exclusion
        # list, and this picker is worse than a plain search — every row it offers
        # becomes a cross-project dependency, so gating committed work on a plan
        # nobody has agreed to would let a draft move a real project's dates.
        for row in visible_projects(
            Project.objects.filter(program=program, is_deleted=False, id__in=readable_ids)
        ).values("id", "name", "code"):
            pid = str(row["id"])
            if exclude_project is not None and pid == str(exclude_project):
                continue
            readable[pid] = (row["name"], row["code"] or "")

        if not readable:
            return Response([], status=status.HTTP_200_OK)

        qs = (
            Task.objects.filter(project_id__in=list(readable.keys()), is_deleted=False)
            .filter(Q(name__icontains=q) | Q(notes__icontains=q))
            # Title matches rank above description-only matches; project then name
            # are the stable tiebreaks so grouped results stay deterministic.
            .annotate(
                _name_match=Case(
                    When(name__icontains=q, then=Value(0)),
                    default=Value(1),
                    output_field=IntegerField(),
                )
            )
            .order_by("_name_match", "project_id", "name")
        )
        # `.values()` after an `.annotate()` is typed by django-stubs as the
        # annotated Task row (carrying `_name_match`), not a plain dict, so the
        # index access below trips mypy. The projection genuinely yields dicts;
        # cast to reflect that.
        rows = cast(
            "list[dict[str, Any]]",
            list(qs.values("id", "name", "short_id", "project_id")[:200]),
        )
        results: list[dict[str, Any]] = []
        for task_row in rows:
            project_name, project_code = readable[str(task_row["project_id"])]
            # Same decode + qualify rule as TaskSerializer (#2430, ADR-1237) —
            # this row is hand-built rather than serialized through
            # TaskSerializer (the queryset above is a search projection, not a
            # Task instance list), so it must apply the rule itself rather
            # than inherit it.
            display = format_short_id_display(task_row["short_id"], "T")
            qualified = f"{project_code}-{display}" if project_code and display else display
            results.append(
                {
                    "id": str(task_row["id"]),
                    "name": task_row["name"],
                    "short_id": task_row["short_id"],
                    "short_id_display": display,
                    "qualified_id": qualified,
                    "project_id": str(task_row["project_id"]),
                    "project_name": project_name,
                }
            )
        return Response(results, status=status.HTTP_200_OK)

    @extend_schema(
        summary="Read or update the program risk & dependencies policy",
        request=ProgramRiskPolicySerializer,
        responses={200: ProgramRiskPolicySerializer},
    )
    @action(detail=True, methods=["get", "patch"], url_path="risk-policy")
    def risk_policy(self, request: Request, pk: str | None = None) -> Response:
        """Read or update the program risk & deps policy (#529).

        URL: ``GET|PATCH /api/v1/programs/{pk}/risk-policy/``

        Permission split mirrors ``rollup_config`` (see ``get_permissions``):
        any member can read, only admins can write. Audit is automatic via
        the ``HistoricalRecords()`` already on Program — every successful
        PATCH creates a ``HistoricalProgram`` row with the field diff.

        The 5×5 risk matrix surfaced on the same Settings page is
        intentionally out of scope here — those thresholds are workspace-
        wide and read-only at the program level.
        """
        program = self.get_object()
        if request.method == "GET":
            return Response(ProgramRiskPolicySerializer(program).data)

        self._relock_for_token(program)
        serializer = ProgramRiskPolicySerializer(program, data=request.data, partial=True)
        serializer.is_valid(raise_exception=True)
        serializer.save()
        return Response(ProgramRiskPolicySerializer(program).data)

    @extend_schema(
        summary="Get who last changed this program's methodology, and when",
        responses={200: MethodologyProvenanceSerializer},
    )
    @action(detail=True, methods=["get"], url_path="methodology-provenance")
    def methodology_provenance(self, request: Request, pk: str | None = None) -> Response:
        """The last change to this program's own methodology (ADR-1721, #3297).

        URL: ``GET /api/v1/programs/{pk}/methodology-provenance/``

        Any program member may read when. ``set_by`` is ``null`` below program Admin, the
        role that may write the field, and for every API token.
        """
        from trueppm_api.apps.access.permissions import effective_program_role

        program = self.get_object()
        show_actor = may_see_methodology_actor(
            request, role=effective_program_role(request, program.pk), floor=Role.ADMIN
        )
        return Response(object_provenance(program, show_actor=show_actor))

    @extend_schema(
        summary="Bulk-set inherited settings across multiple programs",
        request=BulkFieldsRequestSerializer,
        responses={
            200: OpenApiResponse(
                response=BULK_FIELDS_RESPONSE_SCHEMA,
                description="Per-program id + new server_version, and the fields applied.",
            )
        },
    )
    @action(detail=False, methods=["post"], url_path="bulk-fields")
    def bulk_fields(self, request: Request) -> Response:
        """Set inherited settings on a selection of programs in one call (ADR-0161, #1233).

        URL: ``POST /api/v1/programs/bulk-fields/`` — the Workspace → Programs matrix scope.

        Body ``{"ids": [<program uuid>...], "fields": {"methodology": "AGILE", ...}}``:
        only the named fields on the named programs change; every other program and every
        other field keeps inheriting. Workspace-admin only — the matrix is a
        workspace-settings surface. Each row is written via ``save()`` so ``server_version``
        bumps for offline sync and ``HistoricalProgram`` audits the diff. All-or-nothing.
        """
        envelope = BulkFieldsRequestSerializer(data=request.data)
        envelope.is_valid(raise_exception=True)
        with transaction.atomic():
            rows = apply_bulk_fields(
                field_serializer_cls=ProgramBulkFieldsSerializer,
                queryset=Program.objects.filter(is_deleted=False, is_closed=False),
                ids=envelope.validated_data["ids"],
                fields=envelope.validated_data["fields"],
            )
        return Response(build_bulk_response(rows, envelope.validated_data["fields"]))

    @extend_schema(
        summary="Bulk-set inherited settings across this program's projects",
        request=BulkFieldsRequestSerializer,
        responses={
            200: OpenApiResponse(
                response=BULK_FIELDS_RESPONSE_SCHEMA,
                description="Per-project id + new server_version, and the fields applied.",
            )
        },
    )
    @action(detail=True, methods=["post"], url_path="bulk-project-fields")
    def bulk_project_fields(self, request: Request, pk: str | None = None) -> Response:
        """Set inherited settings on a selection of this program's projects (ADR-0161, #1233).

        URL: ``POST /api/v1/programs/{pk}/bulk-project-fields/`` — the Program → Projects
        matrix scope.

        Program-admin only. Targets are constrained to this program's own non-archived
        projects, so the program PK in the URL is the IDOR boundary — a project id from
        another program is rejected as out-of-scope (400), never silently skipped. Only the
        two benign, non-schedule inherited fields (methodology, iteration_label) ship in
        this slice; ``calendar`` is deferred (schedule-affecting, no bulk recalc path yet).
        """
        from trueppm_api.apps.projects.config_notice import (
            capture_project_surface,
            collect_project_surface_change,
            notify_surface_changes,
        )
        from trueppm_api.apps.workspace.models import Workspace

        program = self.get_object()
        envelope = BulkFieldsRequestSerializer(data=request.data)
        envelope.is_valid(raise_exception=True)
        targets = Project.objects.filter(program_id=program.pk, is_deleted=False, is_archived=False)
        with transaction.atomic():
            # Snapshot the preset/visibility of every target BEFORE the apply.
            # This route is the *other* way a methodology preset gets switched
            # (ADR-0161's settings matrix), and a team whose board was re-shaped
            # from the program matrix has exactly the same right to be told as one
            # whose PM used the project settings page (#2972). The extra read is
            # bounded by MAX_BULK_TARGETS and hoists the workspace singleton so it
            # is not reloaded per row.
            #
            # Locked on the way in, for the same reason the board PUT locks its
            # baseline: `apply_bulk_fields` takes `select_for_update` on these rows
            # a moment later, so an unlocked read here could snapshot a preset a
            # concurrent write is about to replace — and the notice would then name
            # a "from" preset that was never the one this call changed.
            workspace = Workspace.load()
            before = {
                row.pk: capture_project_surface(row, workspace=workspace)
                for row in targets.filter(
                    pk__in=[str(i) for i in envelope.validated_data["ids"]]
                ).select_for_update()
            }
            rows = apply_bulk_fields(
                field_serializer_cls=ProjectBulkFieldsSerializer,
                queryset=targets,
                ids=envelope.validated_data["ids"],
                fields=envelope.validated_data["fields"],
            )
            changes = []
            for row in rows:
                snapshot = before.get(row.pk)
                if snapshot is None:
                    continue
                change = collect_project_surface_change(row, before=snapshot, workspace=workspace)
                if change is None:
                    continue
                changes.append(change)
            # This path has never broadcast, which was survivable while it was only
            # a settings write. It is not survivable now: the notice tells the team
            # their views moved, so an open client that never hears `project_updated`
            # keeps rendering the old surface and makes the notice look wrong
            # (#2972). Only projects whose surface actually moved are broadcast — a
            # pure `iteration_label` edit stays silent on both channels.
            #
            # ONE callback for the whole batch, on both channels. Registering a
            # callback per project would put up to MAX_BULK_TARGETS separate
            # entries on the on-commit queue for one request.
            broadcast_ids = [change.project_id for change in changes]
            if broadcast_ids:
                transaction.on_commit(partial(_broadcast_projects_updated, broadcast_ids))
            notify_surface_changes(changes, actor=request.user)
        return Response(build_bulk_response(rows, envelope.validated_data["fields"]))
