"""Project expenses: non-labor costs such as rentals, cloud bills and licenses (ADR-1462).

``/api/v1/projects/{project_pk}/expenses/`` lists and creates; ``.../{pk}/`` reads,
updates and deletes one. Who can do what (ADR-1462 §3, the same line as the budget in
ADR-1324):

- Any project member can list expenses and see that they exist: category, kind,
  dates, task. Only project Admin and Owner see ``amount`` and ``note``, because an
  amount is cost data like the budget.
- Only project Admin and Owner can create, change or delete one, from a signed-in
  session. An API or agent token cannot write expenses in 0.5 (ADR-1462 AI-review).

Deleting is a soft delete: the row stays but stops counting in cost. Nothing is
broadcast; the cost summary recomputes on every read.
"""

from __future__ import annotations

from typing import Any

from django.db.models import QuerySet
from django.shortcuts import get_object_or_404
from rest_framework import serializers, viewsets
from rest_framework.permissions import BasePermission, IsAuthenticated

from trueppm_api.apps.access.models import Role
from trueppm_api.apps.access.permissions import (
    IsNotTokenAuthenticated,
    IsProjectAdmin,
    IsProjectMember,
    IsProjectNotArchived,
    _membership_role,
)
from trueppm_api.apps.idempotency.mixins import IdempotencyMixin
from trueppm_api.apps.projects.expenses import MAX_OCCURRENCES, recurring_dates
from trueppm_api.apps.projects.models import Expense, ExpenseKind, Project, Task

#: Fields only project Admin and above may read (ADR-1462 §3).
_RESTRICTED_FIELDS = ("amount", "note")


class ExpenseSerializer(serializers.ModelSerializer[Expense]):
    """One expense. ``amount`` and ``note`` are left out below project Admin.

    A one-time expense needs ``date``. A recurring one needs ``start``, ``end`` and
    ``cadence``, and its occurrences are computed when cost is read. Amounts are in
    the workspace currency; there is no currency field.
    """

    amount = serializers.DecimalField(max_digits=14, decimal_places=2, min_value=0, required=False)

    class Meta:
        model = Expense
        fields = [  # noqa: RUF012
            "id",
            "project",
            "task",
            "category",
            "kind",
            "amount",
            "date",
            "start",
            "end",
            "cadence",
            "note",
            "created_at",
            "updated_at",
        ]
        read_only_fields = ["id", "project", "created_at", "updated_at"]  # noqa: RUF012

    def to_representation(self, instance: Expense) -> dict[str, Any]:
        data = super().to_representation(instance)
        if not self.context.get("can_see_amounts", False):
            for name in _RESTRICTED_FIELDS:
                data.pop(name, None)
        return data

    def validate_task(self, task: Task | None) -> Task | None:
        project = self.context["project"]
        if task is not None and (task.project_id != project.pk or task.is_deleted):
            raise serializers.ValidationError("The task must be a live task on this project.")
        return task

    def validate(self, attrs: dict[str, Any]) -> dict[str, Any]:
        """Check the date fields match the kind, for a create or a partial update."""
        merged: dict[str, Any] = {
            name: attrs.get(name, getattr(self.instance, name, None))
            for name in ("kind", "amount", "date", "start", "end", "cadence")
        }
        if merged["amount"] is None:
            raise serializers.ValidationError({"amount": "This field is required."})
        if merged["kind"] == ExpenseKind.ONE_TIME:
            if merged["date"] is None:
                raise serializers.ValidationError({"date": "A one-time expense needs a date."})
            attrs.update({"start": None, "end": None, "cadence": ""})
            return attrs
        missing = [n for n in ("start", "end", "cadence") if not merged[n]]
        if missing:
            raise serializers.ValidationError(
                {n: "A recurring expense needs start, end and cadence." for n in missing}
            )
        if merged["end"] < merged["start"]:
            raise serializers.ValidationError({"end": "The end must be on or after the start."})
        count = len(list(recurring_dates(merged["start"], merged["end"], merged["cadence"])))
        if count >= MAX_OCCURRENCES:
            raise serializers.ValidationError(
                {"end": f"A recurring expense can have at most {MAX_OCCURRENCES - 1} occurrences."}
            )
        attrs["date"] = None
        return attrs


class ExpenseViewSet(IdempotencyMixin, viewsets.ModelViewSet[Expense]):
    """List, create, read, update and soft-delete a project's expenses (ADR-1462).

    Reads: any project member, with amounts for Admin and above only. Writes: project
    Admin and above, signed-in session only, and refused on an archived project.
    """

    serializer_class = ExpenseSerializer
    project_url_kwarg = "project_pk"
    http_method_names = ["get", "post", "patch", "delete", "head", "options"]  # noqa: RUF012
    # Explicit, so nobody below Admin can sort by ``amount`` and learn its order.
    ordering_fields = ["created_at", "date", "start"]  # noqa: RUF012

    #: Expense writes are human-only in 0.5 (ADR-1462 AI-review): a token is refused.
    token_refused_actions: frozenset[str] = frozenset({"create", "partial_update", "destroy"})

    def get_permissions(self) -> list[BasePermission]:
        if self.action not in self.token_refused_actions:
            return [IsAuthenticated(), IsProjectMember()]
        return [
            IsAuthenticated(),
            IsNotTokenAuthenticated(),
            IsProjectAdmin(),
            IsProjectNotArchived(),
        ]

    def _project(self) -> Project:
        if not hasattr(self, "_project_cache"):
            self._project_cache = get_object_or_404(
                Project, pk=self.kwargs["project_pk"], is_deleted=False
            )
        return self._project_cache

    def get_queryset(self) -> QuerySet[Expense]:
        return Expense.objects.filter(
            project_id=self.kwargs["project_pk"], is_deleted=False
        ).order_by("created_at", "id")

    def get_serializer_context(self) -> dict[str, Any]:
        context = dict(super().get_serializer_context())
        if "project_pk" in self.kwargs and getattr(self, "request", None) is not None:
            role = _membership_role(self.request, self.kwargs["project_pk"])
            context["can_see_amounts"] = role is not None and role >= Role.ADMIN
            context["project"] = self._project()
        return context

    def perform_create(self, serializer: serializers.BaseSerializer[Expense]) -> None:
        serializer.save(project=self._project(), created_by=self.request.user)

    def perform_destroy(self, instance: Expense) -> None:
        instance.is_deleted = True
        instance.save(update_fields=["is_deleted", "updated_at"])
