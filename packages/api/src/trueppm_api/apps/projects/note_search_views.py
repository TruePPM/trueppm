"""Full-text search over the task notes of one project (#751).

The read rules are the ones ``TaskNoteViewSet`` applies per task: any live member of
the project (Viewer and up), no deleted note, no note of a deleted task, and nothing
from a trashed project (``IsProjectMember`` gives a trashed project no role).
"""

from __future__ import annotations

from typing import Any

from django.contrib.auth import get_user_model
from django.contrib.postgres.search import SearchHeadline, SearchQuery, SearchRank
from django.db.models import Q, QuerySet, Value
from django.db.models.functions import Concat
from drf_spectacular.utils import (
    OpenApiResponse,
    extend_schema,
    extend_schema_serializer,
)
from rest_framework import generics, serializers
from rest_framework.filters import BaseFilterBackend
from rest_framework.permissions import IsAuthenticated
from rest_framework.request import Request
from rest_framework.response import Response
from rest_framework.throttling import ScopedRateThrottle

from trueppm_api.apps.access.permissions import IsProjectMember, IsProjectNotArchived
from trueppm_api.apps.projects.models import (
    TASK_NOTE_SEARCH_CONFIG,
    TASK_NOTE_SEARCH_VECTOR,
    Task,
    TaskNote,
)
from trueppm_api.apps.projects.serializers import _MentionAuthorMiniSerializer

# A longer term is cut, not refused, matching ``me/search/``.
NOTE_SEARCH_MAX_TERM = 200
# Below this length the term is not matched against author names: one letter would
# return every note of most authors.
_MIN_AUTHOR_TERM = 2
# Markers ts_headline puts around a match. Control characters, so they cannot be
# confused with anything a person types; they are turned into offsets and removed.
_MARK_START = "\x02"
_MARK_END = "\x03"


@extend_schema_serializer(component_name="NoteSearchAncestor")
class _Breadcrumb(serializers.Serializer[Any]):
    id = serializers.UUIDField()
    name = serializers.CharField()


@extend_schema_serializer(component_name="NoteSearchTask")
class _NoteSearchTask(serializers.Serializer[Any]):
    id = serializers.UUIDField()
    name = serializers.CharField()
    ancestors = _Breadcrumb(many=True, help_text="Parent tasks, outermost first.")


@extend_schema_serializer(component_name="NoteSearchHighlight")
class _Highlight(serializers.Serializer[Any]):
    start = serializers.IntegerField()
    end = serializers.IntegerField()


class NoteSearchResultSerializer(serializers.Serializer[TaskNote]):
    """One matching note. ``excerpt`` is plain text and must be rendered as text."""

    id = serializers.UUIDField()
    excerpt = serializers.CharField(help_text="Plain text around the match. Not HTML.")
    highlights = _Highlight(
        many=True,
        help_text="Matched ranges in `excerpt`, as Unicode code point offsets (end exclusive).",
    )
    author = _MentionAuthorMiniSerializer(allow_null=True)
    created_at = serializers.DateTimeField()
    edited_at = serializers.DateTimeField(allow_null=True)
    pinned = serializers.BooleanField()
    decision = serializers.BooleanField()
    task = _NoteSearchTask()


def split_headline(marked: str) -> tuple[str, list[dict[str, int]]]:
    """Turn a marked ``ts_headline`` string into plain text and match offsets."""
    text: list[str] = []
    ranges: list[dict[str, int]] = []
    start: int | None = None
    for char in marked:
        if char == _MARK_START:
            start = len(text)
        elif char == _MARK_END:
            # A marker typed into the body itself has no partner: drop it.
            if start is not None:
                ranges.append({"start": start, "end": len(text)})
                start = None
        else:
            text.append(char)
    return "".join(text), ranges


def _matching_author_ids(project_pk: str, term: str) -> list[int]:
    """Ids of this project's note authors whose name contains ``term``.

    Resolved first so the note filter is ``search vector OR author_id IN (...)``.
    Both sides have an index; a join on the user table inside the OR would not.
    """
    if len(term) < _MIN_AUTHOR_TERM:
        return []
    authors = TaskNote.objects.filter(task__project_id=project_pk).values("author_id")
    return list(
        get_user_model()
        ._default_manager.filter(pk__in=authors)
        .annotate(full_name=Concat("first_name", Value(" "), "last_name"))
        .filter(Q(username__icontains=term) | Q(full_name__icontains=term))
        .values_list("pk", flat=True)
    )


def search_notes(notes: QuerySet[TaskNote], project_pk: str, term: str) -> QuerySet[TaskNote]:
    """The live notes of the project matching ``term``, best match first."""
    if not term:
        return notes.none()
    # websearch_to_tsquery accepts any input, so no term can raise a syntax error.
    # A term of only stop words is an empty query and matches no body.
    query = SearchQuery(term, config=TASK_NOTE_SEARCH_CONFIG, search_type="websearch")
    match = Q(search=query)
    author_ids = _matching_author_ids(project_pk, term)
    if author_ids:
        match |= Q(author_id__in=author_ids)
    return (
        notes.annotate(search=TASK_NOTE_SEARCH_VECTOR)
        .filter(
            match,
            task__project_id=project_pk,
            task__is_deleted=False,
            is_deleted=False,
        )
        .annotate(rank=SearchRank(TASK_NOTE_SEARCH_VECTOR, query))
        .order_by("-rank", "-created_at", "pk")
    )


def _ancestors_by_task(project_pk: str, tasks: list[Task]) -> dict[Any, list[dict[str, Any]]]:
    """Parent tasks for each task, outermost first, in one query."""
    prefixes: dict[Any, list[str]] = {}
    for task in tasks:
        labels = str(task.wbs_path).split(".") if task.wbs_path else []
        prefixes[task.pk] = [".".join(labels[:depth]) for depth in range(1, len(labels))]
    wanted = {path for paths in prefixes.values() for path in paths}
    by_path: dict[str, dict[str, Any]] = {}
    if wanted:
        rows = Task.objects.filter(
            project_id=project_pk, is_deleted=False, wbs_path__in=sorted(wanted)
        ).values("id", "name", "wbs_path")
        by_path = {str(row["wbs_path"]): {"id": row["id"], "name": row["name"]} for row in rows}
    return {pk: [by_path[p] for p in paths if p in by_path] for pk, paths in prefixes.items()}


def _search_term(request: Request) -> str:
    # A NUL byte never gets here: the request middleware refuses it with a 400.
    return request.query_params.get("search", "").strip()[:NOTE_SEARCH_MAX_TERM].strip()


class NoteSearchFilter(BaseFilterBackend):
    """Reads ``search`` as a full-text query and ranks the matches.

    DRF's own ``SearchFilter`` reads the same parameter as substrings, which would
    neither stem, rank nor use the index.
    """

    def filter_queryset(
        self, request: Request, queryset: QuerySet[Any], view: Any
    ) -> QuerySet[Any]:
        return search_notes(queryset, view.kwargs["project_pk"], _search_term(request))

    def get_schema_operation_parameters(self, view: Any) -> list[dict[str, Any]]:
        return [
            {
                "name": "search",
                "in": "query",
                "required": False,
                "schema": {"type": "string"},
                "description": (
                    "Search term in web search syntax (quoted phrase, `or`, `-word`). Also "
                    "matched as one string against author names. Cut to 200 characters. An "
                    "empty term returns no results."
                ),
            }
        ]


class ProjectNoteSearchView(generics.ListAPIView[TaskNote]):
    """``GET /api/v1/projects/{project_pk}/notes/search/?search=``."""

    serializer_class = NoteSearchResultSerializer
    permission_classes = (IsAuthenticated, IsProjectMember, IsProjectNotArchived)
    throttle_classes = (ScopedRateThrottle,)
    throttle_scope = "omni_search"
    # The search ranks its own results. The default ordering backend would advertise an
    # `ordering` parameter that does nothing.
    filter_backends = (NoteSearchFilter,)
    # What `search` covers.
    search_fields = ("body", "author__username", "author__first_name", "author__last_name")
    queryset = TaskNote.objects.select_related("author", "task")

    @extend_schema(
        summary="Search the task notes of a project",
        responses={
            200: NoteSearchResultSerializer(many=True),
            401: OpenApiResponse(description="Authentication required."),
            403: OpenApiResponse(description="Not a member of this project."),
        },
    )
    def get(self, request: Request, *args: Any, **kwargs: Any) -> Response:
        page = self.paginate_queryset(self.filter_queryset(self.get_queryset())) or []
        rows = self._rows(page)
        return self.get_paginated_response(self.get_serializer(rows, many=True).data)

    def _rows(self, page: list[TaskNote]) -> list[dict[str, Any]]:
        if not page:
            return []
        query = SearchQuery(
            _search_term(self.request), config=TASK_NOTE_SEARCH_CONFIG, search_type="websearch"
        )
        # Headlines only for the rows on this page: ts_headline re-parses the body.
        headlines = dict(
            TaskNote.objects.filter(pk__in=[note.pk for note in page])
            .annotate(
                headline=SearchHeadline(
                    "body",
                    query,
                    config=TASK_NOTE_SEARCH_CONFIG,
                    start_sel=_MARK_START,
                    stop_sel=_MARK_END,
                    max_words=35,
                    min_words=15,
                )
            )
            .values_list("pk", "headline")
        )
        ancestors = _ancestors_by_task(self.kwargs["project_pk"], [note.task for note in page])
        rows = []
        for note in page:
            excerpt, highlights = split_headline(headlines.get(note.pk, ""))
            rows.append(
                {
                    "id": note.pk,
                    "excerpt": excerpt,
                    "highlights": highlights,
                    "author": note.author,
                    "created_at": note.created_at,
                    "edited_at": note.edited_at,
                    "pinned": note.pinned,
                    "decision": note.decision,
                    "task": {
                        "id": note.task_id,
                        "name": note.task.name,
                        "ancestors": ancestors[note.task_id],
                    },
                }
            )
        return rows
