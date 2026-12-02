"""``collect_recalculates`` orders a whole transaction's enqueues; a claim between the
insert conflict and the adopt lookup never loses the edit's outbox row."""

from __future__ import annotations

from datetime import date
from typing import Any
from unittest.mock import patch

import pytest
from django.db import IntegrityError

from trueppm_api.apps.projects.models import Project
from trueppm_api.apps.scheduling import services
from trueppm_api.apps.scheduling.models import (
    ScheduleRequest,
    ScheduleRequestReason,
    ScheduleRequestStatus,
)

LOW = "00000000-0000-4000-8000-000000000001"
HIGH = "ffffffff-0000-4000-8000-000000000002"


@pytest.fixture
def two_projects(db: object) -> tuple[Project, Project]:
    low = Project.objects.create(id=LOW, name="Low", start_date=date(2030, 3, 4))
    high = Project.objects.create(id=HIGH, name="High", start_date=date(2030, 3, 4))
    return low, high


def _pending_ids(project_id: str) -> list[Any]:
    return list(
        ScheduleRequest.objects.filter(
            project_id=project_id, status=ScheduleRequestStatus.PENDING
        ).values_list("id", flat=True)
    )


@pytest.mark.django_db
class TestCollectRecalculates:
    def test_flushes_once_in_sorted_order(self, two_projects: tuple[Project, Project]) -> None:
        seen: list[str] = []
        real = services.ensure_pending_schedule_request

        def spy(project_id: str, reason: Any = ScheduleRequestReason.TASK_CHANGE) -> Any:
            seen.append(project_id)
            return real(project_id, reason)

        with (
            patch.object(services, "ensure_pending_schedule_request", side_effect=spy),
            services.collect_recalculates(),
        ):
            services.enqueue_recalculate(HIGH, reason=ScheduleRequestReason.MANUAL)
            services.enqueue_recalculate(LOW)
            services.enqueue_recalculate(HIGH)
            assert seen == []
        assert seen == [LOW, HIGH]
        # First reason recorded wins, as on an adopted row.
        assert ScheduleRequest.objects.get(project_id=HIGH).reason == ScheduleRequestReason.MANUAL

    def test_nested_block_defers_to_the_outermost(
        self, two_projects: tuple[Project, Project]
    ) -> None:
        with services.collect_recalculates():
            with services.collect_recalculates():
                services.enqueue_recalculate(HIGH)
            assert _pending_ids(HIGH) == []
            services.enqueue_recalculate(LOW)
        assert len(_pending_ids(HIGH)) == 1
        assert len(_pending_ids(LOW)) == 1

    def test_a_raising_block_enqueues_nothing(self, two_projects: tuple[Project, Project]) -> None:
        with pytest.raises(RuntimeError), services.collect_recalculates():
            services.enqueue_recalculate(HIGH)
            raise RuntimeError("write refused")
        assert ScheduleRequest.objects.count() == 0
        # The collector is gone with the block; a later enqueue writes at once.
        services.enqueue_recalculate(LOW)
        assert len(_pending_ids(LOW)) == 1


@pytest.mark.django_db
class TestEnsurePendingUnderClaim:
    def test_claim_between_conflict_and_lookup_inserts_a_fresh_row(
        self, two_projects: tuple[Project, Project]
    ) -> None:
        """The edit still ends with a PENDING row of its own after a worker's claim."""
        stranded = ScheduleRequest.objects.create(project_id=LOW)
        real_select_for_update = ScheduleRequest.objects.select_for_update
        armed = [True]

        def claim_then_lookup() -> Any:
            # The adopt lookup is the first locked read after the insert conflict. A
            # worker claims the stranded row (PENDING -> DISPATCHED) right before it;
            # the claim's own locked read re-enters here and passes through.
            if armed[0]:
                armed[0] = False
                assert services.claim_schedule_request(LOW) == [stranded.id]
            return real_select_for_update()

        with patch.object(
            ScheduleRequest.objects, "select_for_update", side_effect=claim_then_lookup
        ):
            row, adopted = services.ensure_pending_schedule_request(LOW)

        assert adopted is False
        assert row.id != stranded.id
        assert _pending_ids(LOW) == [row.id]
        assert (
            ScheduleRequest.objects.get(id=stranded.id).status == ScheduleRequestStatus.DISPATCHED
        )

    def test_gives_up_loudly_after_the_bound(self, two_projects: tuple[Project, Project]) -> None:
        """Every insert conflicts and no PENDING row is ever found: fail, do not lose it."""
        with (
            patch.object(ScheduleRequest.objects, "create", side_effect=IntegrityError("dup")),
            pytest.raises(services.PendingScheduleRequestLost),
        ):
            services.ensure_pending_schedule_request(LOW)
        assert ScheduleRequest.objects.count() == 0
