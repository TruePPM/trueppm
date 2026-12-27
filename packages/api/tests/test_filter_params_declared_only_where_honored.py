"""Every operation that publishes ``search`` / ``ordering`` must actually honor them (#3452).

``SearchFilter`` and ``OrderingFilter`` are in ``DEFAULT_FILTER_BACKENDS``, so
drf-spectacular publishes both parameters on every list-shaped operation, including
custom ``@action``s and hand-written ``list``/``create`` methods that build their own
querysets and never call ``filter_queryset()``. The parameter is then accepted,
documented and dropped on the floor — worse than a 400, because nothing signals that it
did nothing. #3420 swept ``ProgramViewSet`` only; this walks the whole generated schema.

The generated schema is the subject because the failure mode is a *published*
parameter, but the schema alone cannot say whether a handler filters. So each operation
is mapped back to the view and handler that produced it (by recording
``AutoSchema.get_operation``), and the handler's code is parsed for what it honors
(``tests/filter_params.py``) — a comment that merely names a method does not count.
"""

from __future__ import annotations

from collections.abc import Iterator
from typing import Any

import pytest
from drf_spectacular.generators import SchemaGenerator
from drf_spectacular.openapi import AutoSchema
from rest_framework.filters import OrderingFilter
from rest_framework.generics import GenericAPIView
from rest_framework.mixins import ListModelMixin
from rest_framework.request import Request
from rest_framework.views import APIView

from tests.filter_params import FILTER_PARAMS, honored_params
from trueppm_api.core.query_alias import INCLUDE, SEARCH


def _operations(monkeypatch: pytest.MonkeyPatch) -> list[tuple[str, Any, dict[str, Any]]]:
    """Generate the schema, returning ``(http_method, view, operation)`` per operation."""
    recorded: list[tuple[str, Any, dict[str, Any]]] = []
    original = AutoSchema.get_operation

    def record(self: AutoSchema, *args: Any, **kwargs: Any) -> Any:
        operation = original(self, *args, **kwargs)
        if operation:
            recorded.append((self.method, self.view, operation))
        return operation

    monkeypatch.setattr(AutoSchema, "get_operation", record)
    SchemaGenerator().get_schema(request=None, public=True)
    return recorded


def _declared(operation: dict[str, Any]) -> set[str]:
    return {
        p["name"]
        for p in operation.get("parameters", [])
        if p.get("in") == "query" and p["name"] in FILTER_PARAMS
    }


def _offenders(operations: list[tuple[str, Any, dict[str, Any]]]) -> Iterator[str]:
    for method, view, operation in operations:
        ignored = _declared(operation)
        if not ignored:
            continue
        ignored -= honored_params(method, view)
        if ignored:
            yield (
                f"{method} {operation['operationId']} ({type(view).__name__}) declares "
                f"{sorted(ignored)} but does not honor it: no filter_queryset() call "
                "(`search` also needs search_fields) and no QueryAlias read of that name"
            )


def test_filter_params_are_declared_only_where_they_are_honored(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    operations = _operations(monkeypatch)

    declaring = [op for _, _, op in operations if _declared(op)]
    # Non-zero denominators: a mapping bug here would otherwise sweep nothing and pass,
    # which is the vacuous-guard failure this whole issue is an instance of. The
    # honoring side is the more important of the two — an over-broad undeclare must not
    # be able to satisfy this test by hiding every working parameter.
    assert len(declaring) >= 40, f"only {len(declaring)} operations declare search/ordering"
    assert len(operations) >= 300, f"only {len(operations)} operations generated"

    offenders = sorted(_offenders(operations))
    assert not offenders, (
        "\n".join(offenders)
        + "\n\nEither honor the parameters (`qs = self.filter_queryset(qs)`, AFTER any "
        "hardcoded .order_by) or undeclare them with "
        "`@extend_schema(parameters=UNDECLARE_FILTER_PARAMS)` "
        "(trueppm_api.core.openapi). `parameters=[]` removes nothing."
    )


def test_known_honoring_and_dishonoring_operations_are_classified(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Pin both directions so the classifier itself cannot rot into 'everything passes'."""
    by_id = {op["operationId"]: (m, v, op) for m, v, op in _operations(monkeypatch)}

    # Honors (ListModelMixin / explicit filter_queryset) -> still published.
    for operation_id in ("v1_projects_list", "v1_tasks_list", "v1_programs_projects_list"):
        method, view, operation = by_id[operation_id]
        assert {"search", "ordering"} <= _declared(operation), operation_id
        assert honored_params(method, view) == {"search", "ordering"}, operation_id

    # Reads `search` itself through the alias and never filters -> `search` only.
    for operation_id in ("v1_tasks_search_list", "v1_users_search_list", "v1_assets_retrieve"):
        method, view, operation = by_id[operation_id]
        assert _declared(operation) == {"search"}, operation_id
        assert honored_params(method, view) == {"search"}, operation_id

    # Both at once: the alias read in get_queryset, ordering through super().list().
    method, view, operation = by_id["v1_programs_backlog_items_list"]
    assert _declared(operation) == {"search", "ordering"}
    assert honored_params(method, view) == {"search", "ordering"}

    # Never filters -> must be undeclared (these were the declared-but-ignored set).
    for operation_id in (
        "v1_projects_export_jobs_list",
        "v1_projects_trash_list",
        "v1_me_credentials_create",
        "v1_me_notification_preferences_apply_preset_create",
    ):
        method, view, operation = by_id[operation_id]
        assert not honored_params(method, view), operation_id
        assert not _declared(operation), operation_id


def _read_term(request: Request) -> str | None:
    return SEARCH.get(request)


class _Ignores(APIView):
    @SEARCH.flag
    def get(self, request: Request) -> None:
        # SEARCH.get(request) and self.filter_queryset(qs) in a comment count for nothing.
        SEARCH.parameters("x")
        SEARCH.used_legacy(request)
        INCLUDE.get(request)
        request.query_params.get("search")


class _ReadsAlias(APIView):
    def get(self, request: Request) -> None:
        _read_term(request)


class _ReadsAliasInMethod(APIView):
    def get(self, request: Request) -> None:
        self._term(request)

    def _term(self, request: Request) -> None:
        SEARCH.get(request)


class _FiltersOnlyForTheObject(GenericAPIView):  # type: ignore[type-arg]
    search_fields = ("name",)

    def get(self, request: Request) -> None:
        self.get_object()


class _DelegatesList(ListModelMixin, GenericAPIView):  # type: ignore[type-arg]
    filter_backends = (OrderingFilter,)

    def list(self, request: Request, *args: Any, **kwargs: Any) -> Any:
        return super().list(request, *args, **kwargs)


@pytest.mark.parametrize(
    ("view", "honored"),
    [
        (_Ignores, set()),
        (_ReadsAlias, {"search"}),
        (_ReadsAliasInMethod, {"search"}),
        (_FiltersOnlyForTheObject, set()),
        (_DelegatesList, {"ordering"}),
    ],
)
def test_the_classifier_honors_only_what_the_code_reads(
    view: type[APIView], honored: set[str]
) -> None:
    assert honored_params("GET", view()) == honored


@pytest.mark.parametrize(
    ("view", "ignored"),
    [(_Ignores, "['ordering', 'search']"), (_ReadsAlias, "['ordering']")],
)
def test_a_declared_parameter_the_code_ignores_is_reported(
    view: type[APIView], ignored: str
) -> None:
    operation = {
        "operationId": "probe",
        "parameters": [{"in": "query", "name": name} for name in sorted(FILTER_PARAMS)],
    }
    (offender,) = _offenders([("GET", view(), operation)])
    assert f"declares {ignored} but" in offender
