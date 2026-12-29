"""Views for the program backlog (ADR-0069 Erratum, #737 / #739).

``BacklogItem`` is a program-scoped CRUD resource nested under a program, plus a
``pull`` action that converts a PROPOSED item into a project-backlog Task. The
project-backlog *read* (Task with ``status=BACKLOG``, ``sprint=NULL``) is served
by the existing ``TaskViewSet`` filters (``?status=BACKLOG&sprint=none``) — no
separate endpoint is added here.

Permission matrix (ADR-0069 Erratum §4):
  list / retrieve         — IsProgramMember (Viewer+)
  create / update / destroy — IsProgramEditor (Team Member+)
  pull / pull_batch       — IsProgramEditor **and** write role on the target project
"""

from __future__ import annotations

from typing import Any

from django.contrib.postgres.search import TrigramSimilarity
from django.core.exceptions import ValidationError as DjangoValidationError
from django.db import transaction
from django.db.models import QuerySet
from django.shortcuts import get_object_or_404
from drf_spectacular.types import OpenApiTypes
from drf_spectacular.utils import (
    OpenApiParameter,
    OpenApiResponse,
    extend_schema,
    extend_schema_view,
    inline_serializer,
)
from rest_framework import mixins, serializers, status, viewsets
from rest_framework.decorators import action
from rest_framework.permissions import BasePermission, IsAuthenticated
from rest_framework.request import Request
from rest_framework.response import Response
from rest_framework.serializers import BaseSerializer

from trueppm_api.apps.access.permissions import (
    IsProgramEditor,
    IsProgramMember,
    IsProgramNotClosed,
    McpReadableViewMixin,
    McpScope,
    _membership_role,
    assert_project_not_archived,
    role_can_author_plan,
)
from trueppm_api.apps.idempotency.mixins import IdempotencyMixin
from trueppm_api.apps.projects import amend
from trueppm_api.apps.projects.backlog_services import (
    BacklogItemNotPullable,
    CrossProgramPullError,
    announce_backlog_status,
    pull_batch_to_project_backlog,
    pull_to_project_backlog,
)
from trueppm_api.apps.projects.models import (
    BacklogItem,
    BacklogItemStatus,
    BacklogItemType,
    Program,
    Project,
    Task,
)
from trueppm_api.apps.projects.serializers import (
    BacklogItemBatchPullSerializer,
    BacklogItemSerializer,
    TaskSerializer,
)
from trueppm_api.core.pagination import CatalogPagination, TotalOrderPageMixin
from trueppm_api.core.query_alias import SEARCH
from trueppm_api.core.query_params import require_known_value
from trueppm_api.core.request_body import object_body


@extend_schema_view(
    list=extend_schema(
        parameters=[
            OpenApiParameter(
                name="item_type",
                type=OpenApiTypes.STR,
                location=OpenApiParameter.QUERY,
                required=False,
                enum=BacklogItemType.values,
                description="Filter by item type. Exact; an unknown value is a 400.",
            ),
            OpenApiParameter(
                name="status",
                type=OpenApiTypes.STR,
                location=OpenApiParameter.QUERY,
                required=False,
                enum=BacklogItemStatus.values,
                description=(
                    "Filter by status. Exact; an unknown value is a 400. Absent means the "
                    "default pool (proposed); present-but-empty means all."
                ),
            ),
            OpenApiParameter(
                name="tags",
                type=OpenApiTypes.STR,
                location=OpenApiParameter.QUERY,
                required=False,
                many=True,
                description="Repeatable (?tags=a&tags=b); items carrying ALL given tags.",
            ),
            *SEARCH.parameters("Trigram fuzzy search on the title; closest match first."),
        ],
    ),
)
class BacklogItemViewSet(
    TotalOrderPageMixin,
    McpReadableViewMixin,
    IdempotencyMixin,
    mixins.ListModelMixin,
    mixins.CreateModelMixin,
    mixins.RetrieveModelMixin,
    mixins.UpdateModelMixin,
    mixins.DestroyModelMixin,
    viewsets.GenericViewSet[BacklogItem],
):
    """CRUD + pull for program backlog items.

    URL: ``/api/v1/programs/<program_pk>/backlog-items/[<pk>/]``
         ``/api/v1/programs/<program_pk>/backlog-items/<pk>/pull/``
         ``/api/v1/programs/<program_pk>/backlog-items/pull-batch/``

    ``McpReadableViewMixin`` (ADR-0186 §E) additively exposes the list/retrieve
    reads to a personal ``mcp:read`` API token — it powers the MCP
    ``list_program_backlog`` tool. Because this viewset overrides
    ``get_permissions`` with a per-action list, the MCP token guards are appended
    from that wrapper (via ``mcp_token_guards()``) rather than the mixin's default
    ``get_permissions``, so no branch — including the write branches — can leak a
    token past ``TokenReadOnlyMethods`` / ``TokenHasScope`` / ``TokenIsOwnerScoped``.
    """

    # ADR-0678 (#2482): program-level intake pool. BacklogItem has no project FK,
    # so the central filter reaches it through the `program` branch — a child
    # project's opt-out does not withhold intake data the project does not own.
    mcp_scope = McpScope.AGGREGATE

    serializer_class = BacklogItemSerializer
    pagination_class = CatalogPagination

    def get_permissions(self) -> list[BasePermission]:
        # ADR-0186 §E: append the read-only MCP token guards around the
        # action-specific RBAC list so a mcp:read token is confined to safe
        # methods on every action (no write-branch leak); human auth passes both.
        return [*self._rbac_permissions(), *self.mcp_token_guards()]

    def _rbac_permissions(self) -> list[BasePermission]:
        if self.action in ("list", "retrieve"):
            return [IsAuthenticated(), IsProgramMember(), IsProgramNotClosed()]
        # create / update / partial_update / destroy / pull all require program
        # write (Team Member+). The pull action additionally checks project-write
        # on the resolved target inside the handler.
        return [IsAuthenticated(), IsProgramEditor(), IsProgramNotClosed()]

    def get_queryset(self) -> QuerySet[BacklogItem]:
        """Program-scoped backlog.

        The list view layers on item_type / status / tags / ``?search=`` filters and
        defaults ``status`` to PROPOSED (the active pool). Those filters are
        **list-only** — detail operations (retrieve / update / destroy) must be
        able to reach an item in *any* status (e.g. PATCH an item to ARCHIVED,
        or fetch a PULLED item), so they get the unfiltered program-scoped set.
        """
        program_pk = str(self.kwargs["program_pk"])
        qs = BacklogItem.objects.filter(program_id=program_pk, is_deleted=False).select_related(
            # pulled_task__project powers the serializer's pulled_task_project_*
            # wayfinding fields (#1994) without an extra query per pulled row.
            "pulled_task__project",
            "created_by",
            "pulled_by",
        )

        if self.action != "list":
            return qs

        item_type = self.request.query_params.get("item_type")
        if item_type:
            require_known_value("item_type", item_type, BacklogItemType.values)
            qs = qs.filter(item_type=item_type)

        # status: explicit value filters; a present-but-empty value means "all";
        # absent means the default active pool (PROPOSED).
        if "status" in self.request.query_params:
            status_filter = self.request.query_params.get("status")
            if status_filter:
                require_known_value("status", status_filter, BacklogItemStatus.values)
                qs = qs.filter(status=status_filter)
        else:
            qs = qs.filter(status=BacklogItemStatus.PROPOSED)

        # tags: repeatable ?tags=foo&tags=bar — match items carrying ALL given tags.
        tags = self.request.query_params.getlist("tags")
        for tag in tags:
            if tag:
                qs = qs.filter(tags__contains=[tag])

        # Trigram fuzzy search on title (#739). Combines with the filters above;
        # an empty/absent q is a no-op (other filters + default ordering apply).
        #
        # The FILTER uses the ``%`` operator (``__trigram_similar``) — this is the
        # form the ``gin_trgm_ops`` GIN index (backlogitem_title_trgm) accelerates,
        # so search scales as the ADR intends rather than seq-scanning a computed
        # similarity per row. The ``%`` operator honours pg_trgm's
        # ``similarity_threshold`` (default 0.3). We additionally annotate the
        # whole-string similarity and order by it desc so the closest title ranks
        # first, overriding the model's default priority_rank ordering for searches.
        q = (SEARCH.get(self.request) or "").strip()
        if q:
            qs = (
                qs.annotate(similarity=TrigramSimilarity("title", q))
                .filter(title__trigram_similar=q)
                .order_by("-similarity")
            )

        return qs

    @SEARCH.flag
    def list(self, request: Request, *args: Any, **kwargs: Any) -> Response:
        """List the program's backlog items, optionally filtered."""
        # Overridden so the ``q`` alias has a handler to flag.
        return super().list(request, *args, **kwargs)

    def _resolve_program(self) -> Program:
        program = get_object_or_404(Program, pk=self.kwargs["program_pk"], is_deleted=False)
        # DRF skips has_object_permission on create/custom actions — enforce the
        # program role gate against the resolved program before any write.
        self.check_object_permissions(self.request, program)
        return program

    def perform_create(self, serializer: BaseSerializer[BacklogItem]) -> None:
        program = self._resolve_program()
        # status is forced to PROPOSED on create regardless of payload — a new
        # item always enters the active pool; PULLED/ARCHIVED are reached later
        # via the pull action / archive PATCH.
        serializer.save(
            program=program,
            created_by=self.request.user,
            status=BacklogItemStatus.PROPOSED,
        )

    def perform_update(self, serializer: BaseSerializer[BacklogItem]) -> None:
        """Save, then announce an archive or un-archive (ADR-1687)."""
        assert serializer.instance is not None
        previous = serializer.instance.status
        announce_backlog_status(serializer.save(), previous)

    def perform_destroy(self, instance: BacklogItem) -> None:
        # Soft-delete so the sync protocol ships a tombstone rather than the row
        # vanishing silently (VersionedModel contract).
        instance.soft_delete()

    def _resolve_pull_target(
        self, request: Request, program_pk: str, project_id: Any
    ) -> Project | Response:
        """Resolve a pull's target project and apply its write gates.

        Shared by ``pull`` and ``pull_batch`` so the two cannot drift. Returns the
        project, or the refusal ``Response``; an archived project raises.
        """
        # Resolve the target project, scoped to this program. A project_id that
        # is not in the program returns 404-as-400 (cross-program pull rejected).
        try:
            project = Project.objects.get(pk=project_id, program_id=program_pk, is_deleted=False)
        except (Project.DoesNotExist, ValueError, DjangoValidationError):
            return Response(
                {"detail": "Target project not found in this program."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        # Project-level write gate: program-write alone is not enough to drop a
        # Task into a project — the caller must be able to author the target's
        # plan. A pull creates a Task, so it takes the plan-authoring rule REST and
        # sync creates apply (ADR-0773 §2): Member+ minus the resource-management
        # band. A bare ``role < MEMBER`` let that band create tasks here (#2748).
        if not role_can_author_plan(_membership_role(request, project.pk)):
            return Response(
                {"detail": "You need a role that can author the target project's plan."},
                status=status.HTTP_403_FORBIDDEN,
            )
        # Archived target projects take no writes, and a pull creates a Task (#3354).
        # `IsProgramNotClosed` in `get_permissions` gates the *program*; nothing was
        # checking the project's own lifecycle. `IsProjectNotArchived` cannot cover
        # this route: the target project comes from the request body, so there is no
        # `project_pk` kwarg for `has_permission` and `get_object()` returns the
        # `BacklogItem` — the same blind spot as `ProjectTemplateViewSet.apply`, and
        # it needs the same explicit assert. Placed after the role check so a caller
        # without project-write still gets the role refusal first.
        assert_project_not_archived(project.pk)
        return project

    # Surfaced by the #2840 conformance guard, which scans every module under
    # ``apps/`` rather than ``views.py`` alone. Every part of the inferred contract
    # was wrong: the fallback declared a full BacklogItemRequest body (the real
    # body is ``{"project_id": …}``) and a bare ``200 BacklogItem`` response (the
    # handler returns ``201`` with a two-key envelope carrying the created Task
    # *and* the transitioned item).
    @extend_schema(
        summary="Pull a backlog item into a project's backlog",
        request=inline_serializer(
            name="BacklogItemPull",
            fields={"project_id": serializers.UUIDField()},
        ),
        responses={
            201: inline_serializer(
                name="BacklogItemPullResult",
                fields={
                    "task": TaskSerializer(),
                    "backlog_item": BacklogItemSerializer(),
                },
            ),
            400: OpenApiResponse(
                description="project_id missing, or the target project is not in this program."
            ),
            403: OpenApiResponse(
                description=(
                    "Caller lacks Team Member+ on the target project, **or** the target "
                    "project is archived. The archived case is not a role problem and no "
                    "role clears it — unarchive the project and retry (#3354)."
                )
            ),
            404: OpenApiResponse(description="No such program or backlog item."),
            409: OpenApiResponse(description="The item is no longer PROPOSED."),
        },
    )
    @action(detail=True, methods=["post"], url_path="pull")
    def pull(self, request: Request, program_pk: str, pk: str) -> Response:
        """Pull a PROPOSED item into a project's backlog (ADR-0069 Erratum §5).

        Body: ``{"project_id": "<uuid>"}``. Creates a Task (status=BACKLOG,
        sprint=NULL) in the target project and transitions the item to PULLED.
        Requires program-write (gated by ``get_permissions``) **and** write role
        on the target project (checked here). Never assigns a sprint.

        Returns ``201`` with the created task and the updated backlog item.
        ``400`` if project_id is missing / not in this program; ``403`` if the
        caller lacks project-write **or the target project is archived** (the
        latter clears for no role — the project must be unarchived); ``409`` if
        the item is no longer PROPOSED.
        """
        # Confirm the program exists and the caller holds program-write.
        self._resolve_program()

        project_id = object_body(request).get("project_id")
        if not project_id:
            return Response(
                {"detail": "project_id is required."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        project = self._resolve_pull_target(request, program_pk, project_id)
        if isinstance(project, Response):
            return project

        try:
            task = pull_to_project_backlog(item_id=str(pk), project=project, actor=request.user)
            amend.record_from_request(
                request, project, "add", [task.pk]
            )  # ADR-1477 §2: an add to a committed plan
        except BacklogItem.DoesNotExist:
            return Response(
                {"detail": "Backlog item not found."},
                status=status.HTTP_404_NOT_FOUND,
            )
        except CrossProgramPullError as exc:
            # False positive: domain exception with a curated, client-safe message
            # (single-program pull boundary, ADR-0069) — no server internals.
            return Response(
                {"detail": str(exc)},  # codeql[py/stack-trace-exposure]
                status=status.HTTP_400_BAD_REQUEST,
            )
        except BacklogItemNotPullable as exc:
            # False positive: curated domain message (item no longer PROPOSED).
            return Response(
                {"detail": str(exc)},  # codeql[py/stack-trace-exposure]
                status=status.HTTP_409_CONFLICT,
            )

        # Re-fetch with the FK joins the serializer reads (pulled_task__project,
        # created_by, pulled_by) so the pull response doesn't fire lazy per-FK
        # queries — including the pulled_task_project_* wayfinding fields (#1994).
        item = BacklogItem.objects.select_related(
            "pulled_task__project", "created_by", "pulled_by"
        ).get(pk=pk)
        # Serialize the task through the shared annotated queryset with the request
        # in context (#1546): a bare ``TaskSerializer(task)`` skips every annotation
        # the blocker/AC fields read (stray per-field queries) and, with no request,
        # fails ``can_edit``/``can_delete``/``can_log_time`` closed to False — the
        # client would render the just-pulled task read-only until the next refetch.
        from trueppm_api.apps.projects.views import annotate_tasks_queryset

        annotated_task = annotate_tasks_queryset(
            Task.objects.filter(pk=task.pk), request, str(project.pk)
        ).get()
        return Response(
            {
                "task": TaskSerializer(annotated_task, context={"request": request}).data,
                "backlog_item": BacklogItemSerializer(item, context={"request": request}).data,
            },
            status=status.HTTP_201_CREATED,
        )

    @extend_schema(
        summary="Pull several backlog items into one project's backlog",
        request=BacklogItemBatchPullSerializer,
        responses={
            201: inline_serializer(
                name="BacklogItemBatchPullResult",
                fields={
                    "results": inline_serializer(
                        name="BacklogItemBatchPullRow",
                        fields={
                            "item_id": serializers.UUIDField(),
                            "task_id": serializers.UUIDField(),
                        },
                        many=True,
                    )
                },
            ),
            400: OpenApiResponse(
                description=(
                    "Empty, repeating or over-long item_ids, or the target project is "
                    "not in this program."
                )
            ),
            403: OpenApiResponse(
                description=(
                    "Caller lacks Team Member+ on the target project, or the target "
                    "project is archived."
                )
            ),
            404: OpenApiResponse(
                description="No such program, or an item is not in it. Nothing was pulled."
            ),
            409: OpenApiResponse(description="An item is no longer PROPOSED. Nothing was pulled."),
        },
    )
    @action(detail=False, methods=["post"], url_path="pull-batch")
    def pull_batch(self, request: Request, program_pk: str) -> Response:
        """Pull up to 100 PROPOSED items into one project's backlog (#1993).

        Body: ``{"project_id": "<uuid>", "item_ids": ["<uuid>", ...]}``. Takes the
        same program and target-project gates as ``pull`` and is all-or-nothing:
        if any item cannot be pulled, no Task is created. Returns the new task id
        per item, in request order.
        """
        self._resolve_program()
        body = BacklogItemBatchPullSerializer(data=request.data)
        body.is_valid(raise_exception=True)

        project = self._resolve_pull_target(request, program_pk, body.validated_data["project_id"])
        if isinstance(project, Response):
            return project

        try:
            # One transaction so a failed changeset record also undoes the pulls.
            with transaction.atomic():
                pulled = pull_batch_to_project_backlog(
                    program_id=program_pk,
                    item_ids=body.validated_data["item_ids"],
                    project=project,
                    actor=request.user,
                )
                amend.record_from_request(request, project, "add", [task.pk for _, task in pulled])
        except BacklogItem.DoesNotExist as exc:
            # Curated domain message, no server internals.
            return Response(
                {"detail": str(exc)},  # codeql[py/stack-trace-exposure]
                status=status.HTTP_404_NOT_FOUND,
            )
        except BacklogItemNotPullable as exc:
            return Response(
                {"detail": str(exc)},  # codeql[py/stack-trace-exposure]
                status=status.HTTP_409_CONFLICT,
            )

        return Response(
            {"results": [{"item_id": str(i), "task_id": str(t.pk)} for i, t in pulled]},
            status=status.HTTP_201_CREATED,
        )
