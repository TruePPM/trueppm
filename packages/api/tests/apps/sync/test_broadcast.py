"""Tests for evict_project_connection (#813) — the push-based WS eviction helper.

The consumer-side connection_evict handler is covered in test_consumers.py; this
file covers the broadcast helper that pushes the evict to the board group,
including its best-effort failure handling.
"""

from __future__ import annotations

import json
import pathlib
from datetime import date
from typing import Any
from unittest.mock import patch

import pytest
from celery.exceptions import SoftTimeLimitExceeded

from trueppm_api.apps.sync.broadcast import (
    abroadcast_board_event,
    broadcast_board_event,
    evict_project_connection,
    evict_project_group,
)

from .ws_event_scan import (
    ScanError,
    Waiver,
    WaiverLedger,
    broadcast_event_types_in_source,
    evaluate,
    handler_registrations_in_source,
)
from .ws_handler_waivers import LEDGER

# The frontend registration table this file's conformance gate reads (#3775).
_WEB_WS_HOOK = pathlib.Path(__file__).resolve().parents[4] / "web/src/hooks/useProjectWebSocket.ts"

_GET_LAYER = "channels.layers.get_channel_layer"


class _FakeChannelLayer:
    """Records group_send calls instead of touching a real channel backend."""

    def __init__(self) -> None:
        self.sent: list[tuple[str, dict[str, Any]]] = []

    async def group_send(self, group: str, message: dict[str, Any]) -> None:
        self.sent.append((group, message))


def test_evict_sends_to_board_group() -> None:
    layer = _FakeChannelLayer()
    with patch(_GET_LAYER, return_value=layer):
        evict_project_connection("p1", "u9")
    assert layer.sent == [
        ("project_p1", {"type": "connection.evict", "user_id": "u9"}),
    ]


def test_evict_is_noop_when_no_channel_layer_configured() -> None:
    # No layer (e.g. layers disabled in a worker) → log + return, never raise.
    with patch(_GET_LAYER, return_value=None):
        evict_project_connection("p1", "u9")


def test_group_evict_sends_all_to_board_group() -> None:
    """``evict_project_group`` (#4577): one ``all=True`` evict to the project's group."""
    layer = _FakeChannelLayer()
    with patch(_GET_LAYER, return_value=layer):
        evict_project_group("p1")
    assert layer.sent == [("project_p1", {"type": "connection.evict", "all": True})]


def test_group_evict_is_noop_when_no_channel_layer_configured() -> None:
    with patch(_GET_LAYER, return_value=None):
        evict_project_group("p1")


def test_group_evict_swallows_group_send_failure() -> None:
    class _BoomLayer:
        async def group_send(self, group: str, message: dict[str, Any]) -> None:
            raise RuntimeError("channel layer down")

    with patch(_GET_LAYER, return_value=_BoomLayer()):
        evict_project_group("p1")


def test_evict_swallows_group_send_failure() -> None:
    """Best-effort like broadcast_board_event: a layer error is logged, not raised."""

    class _BoomLayer:
        async def group_send(self, group: str, message: dict[str, Any]) -> None:
            raise RuntimeError("channel layer down")

    with patch(_GET_LAYER, return_value=_BoomLayer()):
        evict_project_connection("p1", "u9")


# ---------------------------------------------------------------------------
# abroadcast_board_event (#958) — async-native broadcast for event-loop callers
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_abroadcast_awaits_group_send_with_board_envelope() -> None:
    """The async helper awaits group_send directly with the flat board.event shape."""
    layer = _FakeChannelLayer()
    with patch(_GET_LAYER, return_value=layer):
        await abroadcast_board_event("p1", "presence_join", {"user_id": "u9"})
    assert layer.sent == [
        (
            "project_p1",
            {
                "type": "board.event",
                "protocol_version": 1,
                "event_type": "presence_join",
                "payload": {"user_id": "u9"},
                # presence_join is ephemeral → not persisted → no replay sequence.
                "seq": None,
                # Channel-layer-internal number-space marker (ADR-1285, #4386).
                "seq_scope": "project",
            },
        )
    ]


@pytest.mark.asyncio
async def test_abroadcast_is_noop_when_no_channel_layer_configured() -> None:
    with patch(_GET_LAYER, return_value=None):
        await abroadcast_board_event("p1", "presence_join", {"user_id": "u9"})


@pytest.mark.asyncio
async def test_abroadcast_swallows_group_send_failure() -> None:
    """Best-effort like the sync helper: a layer error is logged, not raised."""

    class _BoomLayer:
        async def group_send(self, group: str, message: dict[str, Any]) -> None:
            raise RuntimeError("channel layer down")

    with patch(_GET_LAYER, return_value=_BoomLayer()):
        await abroadcast_board_event("p1", "presence_join", {"user_id": "u9"})


# ---------------------------------------------------------------------------
# BoardEvent replay-buffer persistence (ADR-0236, #321)
# ---------------------------------------------------------------------------


@pytest.fixture
def replay_project(db: object) -> Any:
    """A real Project so BoardEvent's FK insert succeeds."""
    from trueppm_api.apps.projects.models import Calendar, Project

    calendar = Calendar.objects.create(name="Standard")
    return Project.objects.create(
        name="Replay Proj", start_date=date(2026, 1, 1), calendar=calendar
    )


@pytest.mark.django_db
def test_broadcast_persists_boardevent_with_seq_in_payload(replay_project: Any) -> None:
    """A replayable broadcast writes a BoardEvent row and rides its seq on the wire."""
    from trueppm_api.apps.sync.models import BoardEvent

    layer = _FakeChannelLayer()
    with patch(_GET_LAYER, return_value=layer):
        broadcast_board_event(str(replay_project.pk), "task_created", {"id": "t1"})

    row = BoardEvent.objects.get(project_id=replay_project.pk, event_type="task_created")
    assert row.payload == {"id": "t1"}
    # The live envelope carries the persisted row's per-project sequence.
    _group, message = layer.sent[0]
    assert message["seq"] == row.seq == 1
    assert message["event_type"] == "task_created"


@pytest.mark.django_db
def test_broadcast_sequence_is_dense_per_project(replay_project: Any) -> None:
    """Each project's events are numbered 1, 2, 3 with no holes, however much
    traffic another project interleaves (ADR-1285, #4386). Under the old global-id
    design the second project's events consumed values, so this project's
    sequence was never contiguous and gap detection was impossible."""
    from trueppm_api.apps.projects.models import Project
    from trueppm_api.apps.sync.models import BoardEvent, BoardEventSequence

    other = Project.objects.create(
        name="Noisy neighbor", start_date=date(2026, 1, 1), calendar=replay_project.calendar
    )
    pid, oid = str(replay_project.pk), str(other.pk)
    layer = _FakeChannelLayer()
    with patch(_GET_LAYER, return_value=layer):
        broadcast_board_event(pid, "task_created", {"id": "t1"})
        broadcast_board_event(oid, "task_created", {"id": "x1"})
        broadcast_board_event(oid, "task_updated", {"id": "x1"})
        broadcast_board_event(pid, "task_updated", {"id": "t1"})
        # An ephemeral event in the middle draws no value.
        broadcast_board_event(pid, "task_run_progress", {"task_run_id": "r1", "pct": 5})
        broadcast_board_event(pid, "task_deleted", {"id": "t1"})

    by_group: dict[str, list[Any]] = {}
    for group, msg in layer.sent:
        by_group.setdefault(group, []).append(msg["seq"])
    assert by_group[f"project_{pid}"] == [1, 2, None, 3]
    assert by_group[f"project_{oid}"] == [1, 2]
    assert list(
        BoardEvent.objects.filter(project_id=replay_project.pk)
        .order_by("seq")
        .values_list("seq", flat=True)
    ) == [1, 2, 3]
    # The counter is the head the consumer reports as latest_seq.
    assert BoardEventSequence.objects.get(project_id=replay_project.pk).value == 3


@pytest.mark.django_db
def test_rolled_back_persist_leaves_no_hole(replay_project: Any) -> None:
    """A failed INSERT rolls its allocation back with it, so the next event reuses
    the value and the committed sequence stays dense."""
    from django.db import DatabaseError

    from trueppm_api.apps.sync.models import BoardEvent

    layer = _FakeChannelLayer()
    pid = str(replay_project.pk)
    with patch(_GET_LAYER, return_value=layer):
        broadcast_board_event(pid, "task_created", {"id": "t1"})
        with patch(
            "trueppm_api.apps.sync.models.BoardEvent.objects.create",
            side_effect=DatabaseError("boom"),
        ):
            broadcast_board_event(pid, "task_updated", {"id": "t1"})
        broadcast_board_event(pid, "task_deleted", {"id": "t1"})

    assert [msg["seq"] for _g, msg in layer.sent] == [1, None, 2]
    assert list(
        BoardEvent.objects.filter(project_id=replay_project.pk).values_list("seq", flat=True)
    ) == [1, 2]


@pytest.mark.django_db
def test_persist_for_a_missing_project_draws_no_sequence() -> None:
    """A project id with no Project row gets no counter row and no seq — the live
    frame still goes out — instead of a deferred FK violation at COMMIT."""
    import uuid

    from trueppm_api.apps.sync.models import BoardEvent, BoardEventSequence

    ghost = str(uuid.uuid4())
    layer = _FakeChannelLayer()
    with patch(_GET_LAYER, return_value=layer):
        broadcast_board_event(ghost, "task_created", {"id": "t1"})

    assert layer.sent[0][1]["seq"] is None
    assert not BoardEventSequence.objects.filter(project_id=ghost).exists()
    assert not BoardEvent.objects.filter(project_id=ghost).exists()


@pytest.mark.django_db(transaction=True)
def test_concurrent_allocation_on_one_project_is_dense_and_unique(replay_project: Any) -> None:
    """Parallel broadcasts on one project — including the very first, which races to
    create the counter row — commit a dense, duplicate-free sequence. Each worker
    thread opens its own connection, so this exercises the real row lock."""
    from concurrent.futures import ThreadPoolExecutor

    from django.db import connection as main_connection
    from django.db import connections

    from trueppm_api.apps.sync.broadcast import _persist_board_event
    from trueppm_api.apps.sync.models import BoardEvent

    pid = str(replay_project.pk)
    main_connection.close()

    def _worker(i: int) -> int | None:
        try:
            return _persist_board_event(pid, "task_updated", {"id": f"t{i}"})
        finally:
            connections.close_all()

    with ThreadPoolExecutor(max_workers=8) as pool:
        seqs = list(pool.map(_worker, range(24)))

    assert sorted(s for s in seqs if s is not None) == list(range(1, 25))
    stored = sorted(
        BoardEvent.objects.filter(project_id=replay_project.pk).values_list("seq", flat=True)
    )
    assert stored == list(range(1, 25))


@pytest.mark.django_db(transaction=True)
def test_a_second_event_waits_for_the_first_to_commit(replay_project: Any) -> None:
    """Commit order equals allocation order (ADR-1285 §1). Event A has drawn its seq
    and is still inside its transaction, held just before its INSERT. Event B on the
    same project must block on the counter row until A commits, then draw the next
    value. If the allocation ran outside A's transaction, B would draw 2 at once and
    could commit first: the reversed commit order the per-project seq exists to
    exclude. The dense-and-unique test above cannot see that difference."""
    import threading
    from concurrent.futures import ThreadPoolExecutor
    from concurrent.futures import wait as wait_futures

    from django.db import connection as main_connection
    from django.db import connections

    from trueppm_api.apps.sync.broadcast import _persist_board_event
    from trueppm_api.apps.sync.models import BoardEvent, BoardEventSequence

    pid = str(replay_project.pk)
    # Pre-create the counter so both events take the UPDATE row-lock path.
    BoardEventSequence.objects.create(project=replay_project)
    main_connection.close()

    real_create = BoardEvent.objects.create
    a_ident: dict[str, int] = {}
    a_holding = threading.Event()
    release_a = threading.Event()

    def _create(**kwargs: Any) -> Any:
        if threading.get_ident() == a_ident.get("id"):
            a_holding.set()
            assert release_a.wait(10)
        return real_create(**kwargs)

    def _event_a() -> int | None:
        a_ident["id"] = threading.get_ident()
        try:
            return _persist_board_event(pid, "task_dates_updated", {"tasks": []})
        finally:
            connections.close_all()

    def _event_b() -> int | None:
        try:
            return _persist_board_event(pid, "task_updated", {"id": "t1"})
        finally:
            connections.close_all()

    with (
        patch.object(BoardEvent.objects, "create", side_effect=_create),
        ThreadPoolExecutor(max_workers=2) as pool,
    ):
        future_a = pool.submit(_event_a)
        assert a_holding.wait(10), "event A never reached its INSERT"
        future_b = pool.submit(_event_b)
        done, _ = wait_futures([future_b], timeout=1.0)
        b_finished_while_a_was_open = future_b in done
        release_a.set()
        seq_a, seq_b = future_a.result(10), future_b.result(10)

    assert not b_finished_while_a_was_open, "B allocated without waiting for A to commit"
    assert (seq_a, seq_b) == (1, 2)


@pytest.mark.django_db
def test_seed_board_event_sequences_starts_counters_above_old_global_ids(
    replay_project: Any,
) -> None:
    """The #4386 migration's seeding: pre-upgrade rows keep ``seq = NULL``, and each
    project's counter starts at that project's highest old global id plus
    ``BOARD_EVENT_SEQ_UPGRADE_OFFSET``, so every new per-project seq sits far above
    any global id, including ones an old pod mints during the rolling update."""
    from django.db import connection

    from trueppm_api.apps.projects.models import Project
    from trueppm_api.apps.sync.backfill import seed_board_event_sequences
    from trueppm_api.apps.sync.broadcast import _persist_board_event
    from trueppm_api.apps.sync.models import BoardEvent, BoardEventSequence
    from trueppm_api.apps.sync.sequence import BOARD_EVENT_SEQ_UPGRADE_OFFSET

    other = Project.objects.create(
        name="Other", start_date=date(2026, 1, 1), calendar=replay_project.calendar
    )
    quiet = Project.objects.create(
        name="Quiet", start_date=date(2026, 1, 1), calendar=replay_project.calendar
    )
    # Pre-#4386 rows, interleaved across two projects in global id order.
    BoardEvent.objects.create(project=replay_project, event_type="a1", payload={})
    b1 = BoardEvent.objects.create(project=other, event_type="b1", payload={})
    a2 = BoardEvent.objects.create(project=replay_project, event_type="a2", payload={})
    b2 = BoardEvent.objects.create(project=other, event_type="b2", payload={})

    seed_board_event_sequences(BoardEvent, BoardEventSequence, Project, connection)

    # Old rows are not renumbered.
    assert set(BoardEvent.objects.values_list("seq", flat=True)) == {None}
    offset = BOARD_EVENT_SEQ_UPGRADE_OFFSET
    assert offset == 2**32
    assert BoardEventSequence.objects.get(project=replay_project).value == a2.pk + offset
    assert BoardEventSequence.objects.get(project=other).value == b2.pk + offset
    # A project whose rows were all purged is seeded at the identity sequence, which
    # bounds every id ever assigned, so a cursor from a purged row is still below it.
    assert BoardEventSequence.objects.get(project=quiet).value >= b2.pk + offset
    # Live events continue above the seed, densely, and stay exact in a JS number.
    a3 = _persist_board_event(str(replay_project.pk), "a3", {})
    assert a3 == a2.pk + offset + 1
    assert a3 is not None and a3 < 2**53
    assert _persist_board_event(str(other.pk), "b3", {}) == b2.pk + offset + 1
    # An id an old pod mints after the upgrade (no seq) stays far below the seed.
    late = BoardEvent.objects.create(project=other, event_type="old-pod", payload={})
    assert late.seq is None and late.pk < b2.pk + offset
    assert b1.pk < b2.pk


@pytest.mark.django_db
def test_broadcast_does_not_persist_ephemeral_events(replay_project: Any) -> None:
    """Ephemeral events (task_run progress) broadcast live but are never buffered."""
    from trueppm_api.apps.sync.models import BoardEvent

    layer = _FakeChannelLayer()
    with patch(_GET_LAYER, return_value=layer):
        broadcast_board_event(
            str(replay_project.pk), "task_run_progress", {"task_run_id": "r1", "pct": 40}
        )

    assert BoardEvent.objects.filter(project_id=replay_project.pk).count() == 0
    # Still broadcast live, just with no replay sequence.
    _group, message = layer.sent[0]
    assert message["event_type"] == "task_run_progress"
    assert message["seq"] is None


@pytest.mark.django_db
def test_project_hard_deleted_is_not_persisted(replay_project: Any) -> None:
    """project_hard_deleted fires after the project row is gone — persisting it would
    dangle the FK (the DEFERRABLE check surfaces at COMMIT, past the try/except), so
    it must be denylisted. Regression for the CI FK-violation on project hard-delete."""
    from trueppm_api.apps.sync.models import BoardEvent

    layer = _FakeChannelLayer()
    with patch(_GET_LAYER, return_value=layer):
        broadcast_board_event(
            str(replay_project.pk), "project_hard_deleted", {"id": str(replay_project.pk)}
        )

    assert BoardEvent.objects.filter(project_id=replay_project.pk).count() == 0
    _group, message = layer.sent[0]
    assert message["event_type"] == "project_hard_deleted"
    assert message["seq"] is None  # not buffered → no replay sequence


@pytest.mark.django_db
@pytest.mark.parametrize(
    "event_type",
    [
        "program_split",
        "program_deleted",
        "program_closed",
        "program_reopened",
        "program_sponsorship_transferred",
    ],
)
def test_program_scoped_events_are_not_persisted(event_type: str) -> None:
    """Program lifecycle events fan out on a *program*'s WS group, passing the Program
    pk as project_id. A Program pk is never a projects.Project pk, so persisting a
    BoardEvent for one always violates the Project FK at COMMIT → unhandled 500 (#2126).
    They must be denylisted like project_hard_deleted: broadcast live, never buffered,
    and — critically — never attempt the FK insert. Using a random uuid (no Project row)
    proves no insert is issued (an insert would raise, not merely miss)."""
    import uuid

    from trueppm_api.apps.sync.models import BoardEvent

    program_id = str(uuid.uuid4())  # deliberately NOT a Project pk
    layer = _FakeChannelLayer()
    with patch(_GET_LAYER, return_value=layer):
        # Must not raise IntegrityError despite program_id having no Project row.
        broadcast_board_event(program_id, event_type, {"id": program_id})

    assert BoardEvent.objects.filter(project_id=program_id).count() == 0
    _group, message = layer.sent[0]
    assert message["event_type"] == event_type
    assert message["seq"] is None  # not buffered → no replay sequence


@pytest.mark.django_db
def test_broadcast_swallows_persist_failure_and_still_sends(replay_project: Any) -> None:
    """A BoardEvent insert failure is logged, not raised; the live event still goes out."""
    layer = _FakeChannelLayer()
    with (
        patch(_GET_LAYER, return_value=layer),
        patch(
            "trueppm_api.apps.sync.models.BoardEvent.objects.create",
            side_effect=__import__("django.db", fromlist=["DatabaseError"]).DatabaseError("boom"),
        ),
    ):
        broadcast_board_event(str(replay_project.pk), "task_created", {"id": "t1"})

    _group, message = layer.sent[0]
    assert message["event_type"] == "task_created"
    assert message["seq"] is None  # persistence failed → no sequence, best-effort


# ---------------------------------------------------------------------------
# Broadcast metric (#1900) — trueppm.ws.broadcast.count is bumped once per fan-out.
# ---------------------------------------------------------------------------


def _broadcast_count(reader: Any) -> float:
    """Read the summed trueppm.ws.broadcast.count value from an in-memory reader."""
    data = reader.get_metrics_data()
    for resource_metric in data.resource_metrics:
        for scope_metric in resource_metric.scope_metrics:
            for metric in scope_metric.metrics:
                if metric.name == "trueppm.ws.broadcast.count":
                    return sum(point.value for point in metric.data.data_points)
    return 0.0


@pytest.mark.django_db
def test_broadcast_increments_ws_broadcast_counter(replay_project: Any) -> None:
    """A successful fan-out bumps trueppm.ws.broadcast.count exactly once (#1900)."""
    from opentelemetry.sdk.metrics import MeterProvider
    from opentelemetry.sdk.metrics.export import InMemoryMetricReader

    from trueppm_api.apps.observability import otel
    from trueppm_api.apps.observability.otel import metrics
    from trueppm_api.apps.observability.otel.provider import OTelBootstrapContext

    reader = InMemoryMetricReader()
    provider = MeterProvider(metric_readers=[reader])
    ctx = OTelBootstrapContext(
        schema_version=1,
        enabled=True,
        edition="community",
        resource=None,
        tracer_provider=None,
        meter_provider=provider,
    )

    metrics.reset_for_testing()
    try:
        otel.install_metrics(ctx, meter_provider=provider)
        layer = _FakeChannelLayer()
        with patch(_GET_LAYER, return_value=layer):
            broadcast_board_event(str(replay_project.pk), "task_created", {"id": "t1"})
        assert _broadcast_count(reader) == 1
    finally:
        metrics.reset_for_testing()


@pytest.mark.django_db
def test_failed_broadcast_does_not_increment_counter(replay_project: Any) -> None:
    """A group_send failure is not counted — the metric rides the successful send only."""
    from opentelemetry.sdk.metrics import MeterProvider
    from opentelemetry.sdk.metrics.export import InMemoryMetricReader

    from trueppm_api.apps.observability import otel
    from trueppm_api.apps.observability.otel import metrics
    from trueppm_api.apps.observability.otel.provider import OTelBootstrapContext

    reader = InMemoryMetricReader()
    provider = MeterProvider(metric_readers=[reader])
    ctx = OTelBootstrapContext(
        schema_version=1,
        enabled=True,
        edition="community",
        resource=None,
        tracer_provider=None,
        meter_provider=provider,
    )

    class _BoomLayer:
        async def group_send(self, group: str, message: dict[str, Any]) -> None:
            raise RuntimeError("channel layer down")

    metrics.reset_for_testing()
    try:
        otel.install_metrics(ctx, meter_provider=provider)
        with patch(_GET_LAYER, return_value=_BoomLayer()):
            broadcast_board_event(str(replay_project.pk), "task_created", {"id": "t1"})
        assert _broadcast_count(reader) == 0
    finally:
        metrics.reset_for_testing()


# ---------------------------------------------------------------------------
# WS event-type freeze (#1019) — the WebSocket analogue of test_event_type_cap.
#
# WS event types are scattered as string literals in broadcast_board_event() /
# abroadcast_board_event() call sites rather than centralized in an enum (unlike
# the webhook WebhookEventType cap). That makes the WS contract easy to drift: a
# new mutation can broadcast a brand-new event_type with no review gate. The
# 0.4 read-only MCP server and external integrators bind to this set, so it must
# freeze before launch. This test re-derives the live set by AST-scanning the
# source for the second positional (or event_type=) literal of those two helpers
# and asserts it equals the frozen list below. Adding or removing a broadcast
# event without updating FROZEN_WS_EVENT_TYPES fails loudly — the WS analogue of
# the webhook OSS_WEBHOOK_EVENT_CAP guard.
#
# Two call sites pass event_type as a *variable* (the inbound-sync relay and the
# generic services.py dispatcher), not a literal; they forward an already-frozen
# type and so are intentionally excluded — there is nothing to freeze there.
#
# The scanner also follows ONE level of wrapper indirection (#1381): a local
# function/method that forwards one of its *parameters* into the event_type slot
# of a helper (e.g. taskruns/tracker.py:_broadcast, projects/retro_board_services
# .py:_broadcast) is itself a broadcast site whose real event types live at its
# *call* sites as literals. Without this, a wrapper-emitted event (task_run_*,
# retro_item_*) silently escapes the freeze guard.
#
# The scanner itself moved to ws_event_scan.py in #3775 so the freeze guard and
# the event-to-frontend-handler conformance gate share ONE implementation of
# "what does the API broadcast". Two scanners answering that question separately
# is how the halves of a contract drift apart. FROZEN_WS_EVENT_TYPES stays here:
# scripts/check-ws-event-reachability.sh parses it out of this file by name.
# ---------------------------------------------------------------------------

FROZEN_WS_EVENT_TYPES = frozenset(
    {
        "api_token_minted",
        "api_token_revoked",
        "assignment_created",
        "assignment_deleted",
        "assignment_updated",
        "backlog_reranked",
        "baseline_activated",
        "changeset_updated",
        "baseline_created",
        "baseline_deleted",
        "baseline_updated",
        "board_config_updated",
        "board_view_created",
        "board_view_deleted",
        "board_view_updated",
        "comment_created",
        "cpm_complete",
        "cpm_error",
        "decision_policy_changed",
        # Deprecated 0.4 alias of decision_policy_changed; remove in 0.6 (#5098).
        # TODO(#5096): delete this entry when the alias is removed.
        "decisions_policy_changed",
        "demo_presenter_set",
        "demo_reordered",
        "demo_toggled",
        "dependency_accepted",
        # Deprecated 0.4 alias of dependency_bulk_created; remove in 0.6 (#4481).
        # TODO(#5096): delete this entry when the alias is removed.
        "dependencies_bulk_created",
        "dependency_bulk_created",
        "dependency_created",
        "dependency_deleted",
        "dependency_rejected",
        "dependency_updated",
        "flagged_for_backlog",
        "guardrail_policy_updated",
        "label_created",
        "label_deleted",
        "label_updated",
        "member_added",
        "member_removed",
        "member_role_changed",
        "mention_group_changed",
        "milestone_forecast_updated",
        "milestone_rollup_updated",
        "phases_reordered",
        "poker_session_updated",
        "presence_join",
        "presence_leave",
        "retro_item_created",
        "retro_item_deleted",
        "retro_item_moved",
        "retro_item_updated",
        "program_closed",
        "program_deleted",
        "program_reopened",
        "program_split",
        "program_sponsorship_transferred",
        "project_archived",
        "project_calendar_changed",
        "project_created",
        "project_custom_fields_updated",
        "capability_changed",
        "project_deleted",
        "project_hard_deleted",
        "project_restored",
        "project_transferred",
        "project_unarchived",
        "project_updated",
        "queue_reordered",
        "review_note_set",
        "risk_created",
        "risk_deleted",
        "risk_updated",
        "risks_imported",
        "roster_changed",
        "signal_ceiling_proposal_changed",
        "signal_ceiling_vote_cast",
        "signal_privacy_changed",
        "slip_conflict_acknowledged",
        "slip_conflicts_updated",
        "sprint_activated",
        "sprint_cancelled",
        "sprint_close_failed",
        "sprint_closed",
        "sprint_created",
        "sprint_deleted",
        "sprint_reranked",
        "sprint_retro_updated",
        "sprint_scope_changed",
        "sprint_updated",
        "suggestion_created",
        "suggestion_declined",
        "suggestion_revoked",
        "task_attachment_created",
        "task_attachment_deleted",
        "task_comment_ack_changed",
        "task_comment_created",
        "task_comment_deleted",
        "task_comment_reaction_added",
        "task_comment_reaction_removed",
        "task_comment_updated",
        "task_created",
        "task_dates_updated",
        "task_deleted",
        "task_duration_changed",
        "task_link_created",
        "task_link_deleted",
        "task_link_updated",
        "task_note_created",
        "task_note_decision_toggled",
        "task_note_deleted",
        "task_note_pinned",
        "task_note_updated",
        "task_relation_created",
        "task_relation_deleted",
        "task_relation_updated",
        "task_restored",
        "task_run_cancelled",
        "task_run_completed",
        "task_run_failed",
        "task_run_progress",
        "task_run_started",
        "task_updated",
        "tasks_bulk_mutated",
        "tasks_reordered",
        "tasks_restructured",
        "team_member_changed",
        "velocity_suggestion_accepted",
        "velocity_suggestion_dismissed",
    }
)


def _broadcast_event_types_in_source() -> set[str]:
    """Literal event types reaching the broadcast helpers, via the shared scanner.

    Delegates to ws_event_scan.broadcast_event_types_in_source (#3775) — the same
    sweep scripts/check-ws-handler-conformance.sh runs, so the freeze guard and
    the handler-conformance gate can never disagree about what the API emits. It
    discovers event types two ways: a string literal in the ``event_type`` slot of
    a ``broadcast_board_event`` / ``abroadcast_board_event`` call, and one level of
    wrapper indirection (#1381) — a local function that forwards one of its
    *parameters* into that slot, whose real types are the literals at the
    wrapper's own call sites (``taskruns/tracker.py:_broadcast``,
    ``retro_board_services.py:_broadcast``).
    """
    import trueppm_api

    return broadcast_event_types_in_source(pathlib.Path(trueppm_api.__file__).resolve().parent)


def test_ws_event_type_set_is_frozen() -> None:
    """The set of WS event types broadcast from source must match the frozen list.

    If this fails, a broadcast_board_event() / abroadcast_board_event() call added
    or removed a literal event_type. Update FROZEN_WS_EVENT_TYPES *and* the WS↔
    webhook taxonomy table in docs/api (packages/website/src/content/docs/api/
    websockets.md) in the same change — the WS contract is frozen for MCP/external
    consumers (#1019)."""
    live = _broadcast_event_types_in_source()
    missing = FROZEN_WS_EVENT_TYPES - live
    added = live - FROZEN_WS_EVENT_TYPES
    assert not missing, f"Frozen WS event types no longer broadcast in source: {sorted(missing)}"
    assert not added, f"New WS event types broadcast without freezing them: {sorted(added)}"


# ---------------------------------------------------------------------------
# WS event-naming grammar (#4481). The architecture page says every event is
# ``<resource>_<past-tense-verb>`` with a singular resource, and that the strings
# which predate the rule are grandfathered. Nothing enforced that, so
# ``dependencies_bulk_created`` shipped in 0.4 violating it. The grandfather list
# below is the ONLY exemption and is ratcheted: it may shrink, never grow.
# TODO(#5096): the ``dependencies_bulk_created`` and ``decisions_policy_changed`` entries go in 0.6.
# ---------------------------------------------------------------------------

# Past-tense verbs a conforming event may end in. Extending this is a naming decision;
# a present-tense or noun ending (``join``, ``progress``) must not be added to it.
_WS_PAST_TENSE_VERBS = frozenset(
    {
        *("accepted", "acknowledged", "activated", "added", "archived", "cancelled", "cast"),
        *("changed", "closed", "completed", "created", "declined", "deleted", "dismissed"),
        *("failed", "imported", "minted", "moved", "mutated", "pinned", "rejected", "removed"),
        *("reopened", "reordered", "reranked", "restored", "restructured", "revoked", "set"),
        *("split", "started", "toggled", "transferred", "unarchived", "updated"),
    }
)

# Resource words that are singular despite ending in "s"; without this a legitimate
# ``task_status_changed`` / ``board_progress_updated`` would be read as plural.
_SINGULAR_S_WORDS = frozenset({"status", "progress", "address", "canvas", "alias", "bus", "bonus"})

# Frozen strings that break the grammar and are kept for wire stability until the 1.0
# wire-freeze. Never add to this: a new event conforms. Delete an entry when its
# event is renamed or removed (the staleness test below forces that).
_GRANDFATHERED_WS_EVENT_TYPES = frozenset(
    {
        "cpm_complete",
        "cpm_error",
        # Deprecated 0.4 alias of decision_policy_changed; remove in 0.6 (#5098).
        "decisions_policy_changed",
        # Deprecated 0.4 alias of dependency_bulk_created; remove in 0.6 (#4481).
        "dependencies_bulk_created",
        "flagged_for_backlog",
        "phases_reordered",
        "presence_join",
        "presence_leave",
        "project_custom_fields_updated",
        "risks_imported",
        "slip_conflicts_updated",
        "task_dates_updated",
        "task_run_progress",
        "tasks_bulk_mutated",
        "tasks_reordered",
        "tasks_restructured",
    }
)
_GRANDFATHER_CEILING = 16


def _ws_event_grammar_violation(event_type: str) -> str | None:
    """Why ``event_type`` breaks ``<singular resource>_<past-tense verb>``, else ``None``."""
    resource, _, verb = event_type.rpartition("_")
    if not resource or verb not in _WS_PAST_TENSE_VERBS:
        return f"{event_type!r}: last word {verb!r} is not an allow-listed past-tense verb"
    plural = [
        seg
        for seg in resource.split("_")
        if seg.endswith("s") and not seg.endswith("ss") and seg not in _SINGULAR_S_WORDS
    ]
    if plural:
        return f"{event_type!r}: resource word(s) {plural} look plural; use the singular"
    return None


def test_ws_event_names_follow_the_grammar_outside_the_grandfather_list() -> None:
    live = _broadcast_event_types_in_source()
    violations = sorted(
        reason
        for name in live - _GRANDFATHERED_WS_EVENT_TYPES
        if (reason := _ws_event_grammar_violation(name))
    )
    assert not violations, (
        "New WS event names must be <singular resource>_<past-tense verb> "
        "(architecture/websocket-events.md); do not extend the grandfather list: "
        + "; ".join(violations)
    )


def test_ws_grandfather_list_only_shrinks() -> None:
    # ``==``: the ceiling and the list must move together, so a removal lowers the
    # ceiling in the same change and the freed slot cannot be silently reused.
    assert len(_GRANDFATHERED_WS_EVENT_TYPES) == _GRANDFATHER_CEILING, (
        "The grammar grandfather list and its ceiling disagree. A new event conforms "
        "to the grammar; it does not join the exemption. A removal lowers the ceiling."
    )
    assert _GRANDFATHERED_WS_EVENT_TYPES <= FROZEN_WS_EVENT_TYPES
    still_conforming = sorted(
        n for n in _GRANDFATHERED_WS_EVENT_TYPES if _ws_event_grammar_violation(n) is None
    )
    assert not still_conforming, (
        f"Remove from _GRANDFATHERED_WS_EVENT_TYPES (now conforming/renamed): {still_conforming}"
    )


def test_ws_grammar_rejects_a_synthetic_non_conforming_name() -> None:
    """The check discriminates: bad names fail it, conforming names pass it."""
    for bad in (
        "dependencies_bulk_created",
        "decisions_policy_changed",
        "task_updating",
        "tasks_created",
        "presence_join",
    ):
        assert _ws_event_grammar_violation(bad), bad
    for good in ("dependency_bulk_created", "task_created", "sprint_retro_updated"):
        assert _ws_event_grammar_violation(good) is None, good
    # Singular words that merely end in "s" are not plurals (verbs must still be allow-listed).
    assert _ws_event_grammar_violation("task_status_changed") is None
    assert _ws_event_grammar_violation("board_progress_updated") is None
    assert _ws_event_grammar_violation("dependencies_status_changed")  # real plural still fails
    assert "brand_new_things_created" not in FROZEN_WS_EVENT_TYPES  # not exempt by accident


def test_wrapper_emitted_events_are_discovered_and_frozen() -> None:
    """Events emitted only through a one-level broadcast wrapper are still frozen (#1381).

    ``task_run_*`` (taskruns/tracker.py:_broadcast) and ``retro_item_*``
    (retro_board_services.py:_broadcast) reach broadcast_board_event with a
    *variable* event_type, so the scanner must follow the wrapper to its call
    sites to find their literals. This guards both halves: the scanner discovers
    them, and they are in the frozen set."""
    wrapper_emitted = {
        "task_run_started",
        "task_run_progress",
        "task_run_completed",
        "task_run_failed",
        "task_run_cancelled",
        "retro_item_created",
        "retro_item_updated",
        "retro_item_moved",
        "retro_item_deleted",
    }
    live = _broadcast_event_types_in_source()
    undiscovered = wrapper_emitted - live
    assert not undiscovered, (
        "Wrapper-emitted WS events not discovered by the scanner — wrapper "
        f"indirection regressed: {sorted(undiscovered)}"
    )
    assert wrapper_emitted <= FROZEN_WS_EVENT_TYPES


# ---------------------------------------------------------------------------
# WS event → frontend handler conformance (#3775, proposed in #2845).
#
# The freeze guard above proves the API's event set did not move. It says nothing
# about whether anything on the client CONSUMES an event, and nothing did check
# that: #2847, #3245 and the 0.4 pre-release pass each found a different slice of
# "broadcast correctly, handled nowhere" because the only mechanism was convention
# plus review.
#
# These tests run the same evaluator as the lint:ws-handler-conformance check
# (in the lint:repo-static CI job)
# (scripts/check-ws-handler-conformance.sh), over the same shared scanner. The job
# exists as well as these tests because api:test is gated on
# `changes: packages/api/**` — deleting a handler is a WEB-only diff, which these
# tests would never see.
#
# The negative controls below are the point. A conformance test that only passes
# on the current tree proves nothing about whether it can fail; a scanner that
# quietly matches nothing is the failure mode this gate exists to prevent.
# ---------------------------------------------------------------------------


def _ledger(
    unhandled: dict[str, Waiver] | None = None,
    unemitted: dict[str, Waiver] | None = None,
) -> WaiverLedger:
    """A ledger whose budgets match its contents, so a case tests one thing."""
    unhandled = unhandled or {}
    unemitted = unemitted or {}
    return WaiverLedger(
        unhandled=unhandled,
        unemitted=unemitted,
        unhandled_budget=len(unhandled),
        unemitted_budget=len(unemitted),
    )


def _fixture_tree(tmp_path: pathlib.Path, api_body: str, ts_body: str) -> tuple[Any, Any]:
    api_src = tmp_path / "api"
    api_src.mkdir()
    (api_src / "views.py").write_text(api_body, encoding="utf-8")
    ts_path = tmp_path / "hook.ts"
    ts_path.write_text(ts_body, encoding="utf-8")
    return api_src, ts_path


_EMIT_TWO = (
    'def a(self):\n    broadcast_board_event(project_id, "alpha_happened", {})\n\n\n'
    'def b(self):\n    broadcast_board_event(project_id, "beta_happened", {})\n'
)


def test_every_broadcast_event_has_a_frontend_handler_or_a_waiver() -> None:
    """The live tree: every emitted WS event is handled, or waived with an issue.

    If this fails with `emitted-no-handler`, a new broadcast landed with no
    consumer in packages/web/src/hooks/useProjectWebSocket.ts. Wire the handler,
    or — if the omission is deliberate or the event is structurally undeliverable
    — add an entry to ws_handler_waivers.py with a reason and the issue number
    that removes it, and raise that budget by one in the same diff.
    """
    violations = evaluate(
        pathlib.Path(__import__("trueppm_api").__file__).resolve().parent, _WEB_WS_HOOK, LEDGER
    )
    assert not violations, "\n".join(v.render() for v in violations)


def test_gate_fails_on_an_emitted_event_with_no_handler(tmp_path: pathlib.Path) -> None:
    """NEGATIVE CONTROL — the exact defect #2847/#3245/the 0.4 pass each re-found.

    Without this the suite could not tell a working gate from an inert one: a
    conformance test that has only ever been run against a conformant tree never
    executes its detection path.
    """
    api_src, ts_path = _fixture_tree(tmp_path, _EMIT_TWO, "on('alpha_happened', () => {});\n")
    violations = evaluate(api_src, ts_path, _ledger())
    assert [(v.kind, v.subject) for v in violations] == [("emitted-no-handler", "beta_happened")]

    # ...and the same tree passes once the gap is waived.
    waived = _ledger({"beta_happened": Waiver(reason="tracked", issue=2847)})
    assert evaluate(api_src, ts_path, waived) == []


def test_gate_fails_on_a_wrapper_emitted_event_with_no_handler(tmp_path: pathlib.Path) -> None:
    """The #1381 wrapper indirection reaches the conformance half too.

    An event emitted only through a parameter-forwarding helper (task_run_*,
    retro_item_*) is invisible to a scanner that looks only at direct literals —
    it would read as "not emitted" and silently need no handler.
    """
    api_src, ts_path = _fixture_tree(
        tmp_path,
        "def _broadcast(self, event_type, payload):\n"
        "    broadcast_board_event(self.project_id, event_type, payload)\n\n\n"
        'def run(self):\n    self._broadcast("wrapped_only", {})\n',
        "on('something_else', () => {});\n",
    )
    kinds = {(v.kind, v.subject) for v in evaluate(api_src, ts_path, _ledger())}
    assert ("emitted-no-handler", "wrapped_only") in kinds


def test_gate_fails_on_a_duplicate_handler_registration(tmp_path: pathlib.Path) -> None:
    """`on()` is additive (#3050), so a second registration double-fires.

    Before #3050 `eventHandlers[type] = handler` overwrote the first handler. A
    duplicate is now a double invocation rather than dead code, but it is still
    almost certainly a mistake, and must not be collapsed by a `set()` on the way in.
    """
    api_src, ts_path = _fixture_tree(
        tmp_path,
        _EMIT_TWO,
        "on('alpha_happened', () => {});\non(['beta_happened', 'alpha_happened'], () => {});\n",
    )
    assert [(v.kind, v.subject) for v in evaluate(api_src, ts_path, _ledger())] == [
        ("duplicate-registration", "alpha_happened")
    ]


def test_waiver_ledger_is_shrink_only(tmp_path: pathlib.Path) -> None:
    """The ratchet: a waiver whose gap has closed fails until it is deleted.

    Both staleness directions, plus the budget line that makes an *addition*
    visible in review. Without these a ledger only ever grows, which is how a
    waiver list becomes a permanent exemption list.
    """
    api_src, ts_path = _fixture_tree(
        tmp_path, _EMIT_TWO, "on(['alpha_happened', 'beta_happened'], () => {});\n"
    )
    # The handler landed; the waiver did not come off.
    stale = _ledger({"beta_happened": Waiver(reason="tracked", issue=2847)})
    assert [(v.kind, v.subject) for v in evaluate(api_src, ts_path, stale)] == [
        ("stale-waiver", "beta_happened")
    ]
    # A waiver for an event the API no longer broadcasts at all.
    ghost = _ledger({"ghost_event": Waiver(reason="tracked", issue=1)})
    assert [(v.kind, v.subject) for v in evaluate(api_src, ts_path, ghost)] == [
        ("stale-waiver", "ghost_event")
    ]
    # An entry added without the budget line a reviewer reads.
    unbudgeted = WaiverLedger(
        unhandled={"beta_happened": Waiver(reason="tracked", issue=2847)},
        unemitted={},
        unhandled_budget=0,
        unemitted_budget=0,
    )
    assert any(v.kind == "waiver-budget" for v in evaluate(api_src, ts_path, unbudgeted))
    # A waiver with no issue, or no reason, is a bug waiting to be re-found.
    no_issue = _ledger({"beta_happened": Waiver(reason="tracked", issue=0)})
    assert any(v.kind == "waiver-no-issue" for v in evaluate(api_src, ts_path, no_issue))
    no_reason = _ledger({"beta_happened": Waiver(reason="   ", issue=2847)})
    assert any(v.kind == "waiver-no-reason" for v in evaluate(api_src, ts_path, no_reason))
    # The reverse-direction ledger is held to the same shape, not just the forward one.
    reverse = WaiverLedger(
        unhandled={},
        unemitted={"never_emitted": Waiver(reason="", issue=0)},
        unhandled_budget=0,
        unemitted_budget=0,
    )
    kinds = {v.kind for v in evaluate(api_src, ts_path, reverse)}
    assert {"waiver-no-issue", "waiver-no-reason", "waiver-budget"} <= kinds


def test_gate_fails_on_a_handler_for_an_event_nothing_emits(tmp_path: pathlib.Path) -> None:
    """Reverse direction — a registration for an event no call site broadcasts."""
    api_src, ts_path = _fixture_tree(
        tmp_path,
        _EMIT_TWO,
        "on(['alpha_happened', 'beta_happened', 'never_emitted'], () => {});\n",
    )
    assert [(v.kind, v.subject) for v in evaluate(api_src, ts_path, _ledger())] == [
        ("handler-no-emitter", "never_emitted")
    ]


def test_a_commented_out_registration_is_not_a_handler(tmp_path: pathlib.Path) -> None:
    """Prose naming an event is not coverage.

    useProjectWebSocket.ts opens with a doc block that names most of the event
    types in sentences. A scanner that did not strip comments would read those as
    registrations and pass on a genuinely unhandled event — a gate reporting OK
    because it matched the documentation instead of the code.
    """
    api_src, ts_path = _fixture_tree(
        tmp_path,
        _EMIT_TWO,
        "// beta_happened is described here\n"
        "/* on(['beta_happened'], () => {}); */\n"
        "on('alpha_happened', () => {});\n",
    )
    assert [(v.kind, v.subject) for v in evaluate(api_src, ts_path, _ledger())] == [
        ("emitted-no-handler", "beta_happened")
    ]


def test_an_on_call_inside_a_string_literal_is_not_a_handler(tmp_path: pathlib.Path) -> None:
    """Stripping comments is not enough — a string literal can say `on('x')` too.

    An error message, a log line or a doc string in the *code* reads exactly like a
    registration to a comment-only scanner. This direction is the dangerous one: it
    does not add a false finding, it MASKS a real `emitted-no-handler` one, which is
    the silent pass this gate exists to prevent.
    """
    api_src, ts_path = _fixture_tree(
        tmp_path,
        _EMIT_TWO,
        "const msg = \"register it with on('beta_happened') — see the guide\";\n"
        "const alt = `or on('beta_happened') in a template literal`;\n"
        "on('alpha_happened', () => {});\n",
    )
    assert handler_registrations_in_source(ts_path) == ["alpha_happened"]
    assert [(v.kind, v.subject) for v in evaluate(api_src, ts_path, _ledger())] == [
        ("emitted-no-handler", "beta_happened")
    ]


def test_scanner_refuses_to_pass_vacuously(tmp_path: pathlib.Path) -> None:
    """Either half inspecting nothing raises, and never reports conformance.

    An empty scan satisfies every set difference above, so "no violations" and
    "nothing was scanned" are indistinguishable at the assertion. They must not be
    indistinguishable at the exit code: `boundary:imports` passed a real
    enterprise import for the whole life of the gate on exactly this shape (#3172).
    """
    api_src, ts_path = _fixture_tree(tmp_path, "def a(self):\n    return 1\n", "const x = 1;\n")
    with pytest.raises(ScanError, match="no broadcast_board_event"):
        broadcast_event_types_in_source(api_src)
    with pytest.raises(ScanError, match="no on\\(\\.\\.\\.\\) handler registrations"):
        handler_registrations_in_source(ts_path)


def test_scanner_refuses_an_unreadable_registration_form(tmp_path: pathlib.Path) -> None:
    """An `on(...)` whose types are not literals is loud, not silently "unhandled".

    Registering from a variable would make every event in it read as having no
    handler — a flood of false findings — or, if the parser skipped the call, make
    a real gap invisible. Neither is acceptable silently.
    """
    ts_path = tmp_path / "hook.ts"
    ts_path.write_text("on('alpha_happened', () => {});\non(EVENT_TYPES, () => {});\n", "utf-8")
    with pytest.raises(ScanError, match="cannot read as a literal"):
        handler_registrations_in_source(ts_path)


def test_every_waived_event_is_in_the_frozen_set() -> None:
    """A waiver naming an event the freeze guard does not know is a typo, not a decision.

    The ledger keys are hand-written; nothing else would catch `label_creted`, and
    a mistyped key silently waives nothing while looking like it waives something.
    Unemitted waivers are exempt: they name events that reach the client by a path
    the broadcast contract does not cover (`resync_required`, ADR-0236).
    """
    unknown = sorted(set(LEDGER.unhandled) - FROZEN_WS_EVENT_TYPES)
    assert not unknown, f"waived events absent from FROZEN_WS_EVENT_TYPES: {unknown}"


@pytest.mark.django_db
def test_seed_board_event_sequences_floor_is_zero_when_identity_never_called(
    replay_project: Any,
) -> None:
    """A never-called identity sequence (``is_called = false``) must give a floor of 0,
    so a project with no events is seeded at exactly ``0 + OFFSET``."""
    from django.db import connection

    from trueppm_api.apps.projects.models import Project
    from trueppm_api.apps.sync.backfill import seed_board_event_sequences
    from trueppm_api.apps.sync.models import BoardEvent, BoardEventSequence
    from trueppm_api.apps.sync.sequence import BOARD_EVENT_SEQ_UPGRADE_OFFSET

    assert not BoardEvent.objects.exists()
    with connection.cursor() as cursor:
        cursor.execute("SELECT pg_get_serial_sequence(%s, 'id')", [BoardEvent._meta.db_table])
        seq_name = cursor.fetchone()[0]
        cursor.execute("SELECT setval(%s, 1, false)", [seq_name])

    seed_board_event_sequences(BoardEvent, BoardEventSequence, Project, connection)

    assert (
        BoardEventSequence.objects.get(project=replay_project).value
        == BOARD_EVENT_SEQ_UPGRADE_OFFSET
    )


def test_board_broadcast_deliberately_swallows_the_soft_time_limit() -> None:
    """#4421: it runs after commit, where raising would drop later on_commit work."""

    class _LimitLayer:
        async def group_send(self, group: str, message: dict[str, Any]) -> None:
            raise SoftTimeLimitExceeded()

    with (
        patch(_GET_LAYER, return_value=_LimitLayer()),
        patch("trueppm_api.apps.sync.broadcast._persist_board_event", return_value=None),
    ):
        broadcast_board_event("p1", "task_updated", {})


@pytest.mark.django_db
def test_task_dates_updated_persists_truncated_signal_but_broadcasts_full_delta(
    replay_project: Any,
) -> None:
    """Replay buffer keeps {truncated, count}; the live frame keeps every row (#4097)."""
    from trueppm_api.apps.sync.models import BoardEvent

    rows = [{"id": f"t{i}", "early_start": "2026-01-01"} for i in range(3)]
    layer = _FakeChannelLayer()
    with patch(_GET_LAYER, return_value=layer):
        broadcast_board_event(str(replay_project.pk), "task_dates_updated", {"tasks": rows})

    row = BoardEvent.objects.get(project_id=replay_project.pk, event_type="task_dates_updated")
    assert row.payload == {"truncated": True, "count": 3}
    _group, message = layer.sent[0]
    assert message["payload"] == {"tasks": rows}


@pytest.mark.django_db
def test_already_truncated_task_dates_updated_keeps_its_count(replay_project: Any) -> None:
    from trueppm_api.apps.sync.models import BoardEvent

    with patch(_GET_LAYER, return_value=_FakeChannelLayer()):
        broadcast_board_event(
            str(replay_project.pk), "task_dates_updated", {"count": 900, "truncated": True}
        )
    row = BoardEvent.objects.get(project_id=replay_project.pk, event_type="task_dates_updated")
    assert row.payload == {"truncated": True, "count": 900}


@pytest.mark.django_db
def test_float_only_split_delta_replay_count_is_not_zero(replay_project: Any) -> None:
    """A split delta with only ``float_tasks`` must not be stored as ``count: 0``."""
    from trueppm_api.apps.sync.models import BoardEvent

    payload = {
        "tasks": [{"id": "a", "early_start": "2026-01-01"}],
        "float_tasks": [["a", None, None, 1, 0], ["b", None, None, 2, 0], ["c", None, None, 3, 0]],
    }
    only_float = {"float_tasks": payload["float_tasks"]}
    with patch(_GET_LAYER, return_value=_FakeChannelLayer()):
        broadcast_board_event(str(replay_project.pk), "task_dates_updated", only_float)
        broadcast_board_event(str(replay_project.pk), "task_dates_updated", payload)
    rows = list(
        BoardEvent.objects.filter(
            project_id=replay_project.pk, event_type="task_dates_updated"
        ).order_by("seq")
    )
    assert rows[0].payload == {"truncated": True, "count": 3}
    # Task "a" appears in both arrays: distinct ids, not a sum.
    assert rows[1].payload == {"truncated": True, "count": 3}


# --- Byte cap on the CPM delta (#4468) ----------------------------------------


def _bar_rows(n: int) -> list[dict[str, Any]]:
    """Rows of the exact shape ``_member_cpm_delta`` ships."""
    return [
        {
            "id": f"{i:08d}-0000-4000-8000-000000000000",
            "early_start": "2026-03-02",
            "early_finish": "2026-03-06",
            "late_start": "2026-03-02",
            "late_finish": "2026-03-06",
            "total_float": 0,
            "free_float": 0,
            "is_critical": False,
            "planned_start": "2026-03-02",
            "duration": 5,
            "scheduled_start": "2026-03-02",
            "milestone_at_day_end": False,
        }
        for i in range(n)
    ]


def _float_rows(n: int) -> list[list[Any]]:
    return [
        [f"{i:08d}-1111-4000-8000-000000000000", "2026-03-02", "2026-03-06", 12, 3]
        for i in range(n)
    ]


def _sent_delta(project_id: str, payload: dict[str, Any]) -> dict[str, Any]:
    layer = _FakeChannelLayer()
    with patch(_GET_LAYER, return_value=layer):
        broadcast_board_event(project_id, "task_dates_updated", payload)
    sent: dict[str, Any] = layer.sent[0][1]["payload"]
    return sent


@pytest.mark.django_db
def test_a_delta_over_the_byte_cap_goes_out_truncated(replay_project: Any, settings: Any) -> None:
    settings.TRUEPPM_WS_MAX_DELTA_BYTES = 20_000
    payload = {"count": 100, "tasks": _bar_rows(100)}
    assert _sent_delta(str(replay_project.pk), payload) == {"count": 100, "truncated": True}
    # The caller's dict is shared with the replay buffer and must not be edited.
    assert len(payload["tasks"]) == 100  # type: ignore[arg-type]


@pytest.mark.django_db
def test_the_byte_cap_is_a_limit_not_a_row_count(replay_project: Any, settings: Any) -> None:
    """Exactly at the cap ships whole; one byte under it does not."""
    payload = {"count": 100, "tasks": _bar_rows(100)}
    size = len(json.dumps(payload, separators=(",", ":")).encode())
    settings.TRUEPPM_WS_MAX_DELTA_BYTES = size
    assert _sent_delta(str(replay_project.pk), payload) == payload
    settings.TRUEPPM_WS_MAX_DELTA_BYTES = size - 1
    assert _sent_delta(str(replay_project.pk), payload)["truncated"] is True


@pytest.mark.django_db
def test_an_oversized_split_delta_keeps_its_bars_and_drops_float(replay_project: Any) -> None:
    """At the shipped cap: the bars still splice, float comes from a re-fetch."""
    payload = {"count": 4010, "tasks": _bar_rows(10), "float_tasks": _float_rows(4000)}
    assert _sent_delta(str(replay_project.pk), payload) == {
        "count": 4010,
        "tasks": _bar_rows(10),
        "float_truncated": True,
    }


@pytest.mark.django_db
def test_an_oversized_float_only_delta_goes_out_truncated(replay_project: Any) -> None:
    """With no bar to splice there is nothing to keep."""
    payload = {"count": 4500, "tasks": [], "float_tasks": _float_rows(4500)}
    assert _sent_delta(str(replay_project.pk), payload) == {"count": 4500, "truncated": True}


@pytest.mark.django_db
def test_every_full_row_delta_fits_the_shipped_cap(replay_project: Any) -> None:
    """The cap must not undo ADR-0091's splice: 500 full rows is its largest whole delta."""
    from trueppm_api.apps.scheduling.tasks import CPM_DELTA_BROADCAST_CAP

    payload = {"count": CPM_DELTA_BROADCAST_CAP, "tasks": _bar_rows(CPM_DELTA_BROADCAST_CAP)}
    assert _sent_delta(str(replay_project.pk), payload) == payload


@pytest.mark.django_db
def test_a_small_delta_is_never_serialized_to_be_measured(replay_project: Any) -> None:
    with patch("trueppm_api.apps.sync.broadcast._delta_bytes") as measure:
        _sent_delta(str(replay_project.pk), {"count": 5, "tasks": _bar_rows(5)})
    measure.assert_not_called()


@pytest.mark.django_db
def test_the_row_bound_used_to_skip_measuring_holds(replay_project: Any) -> None:
    from trueppm_api.apps.sync.broadcast import _MAX_DELTA_ROW_BYTES

    for row in (*_bar_rows(1), *_float_rows(1)):
        assert len(json.dumps(row)) < _MAX_DELTA_ROW_BYTES


# The persist step hops through database_sync_to_async, which closes stale
# connections on the worker thread even though the persist itself is patched.
@pytest.mark.django_db
@pytest.mark.asyncio
async def test_the_async_helper_applies_the_same_cap(settings: Any) -> None:
    settings.TRUEPPM_WS_MAX_DELTA_BYTES = 20_000
    layer = _FakeChannelLayer()
    with (
        patch(_GET_LAYER, return_value=layer),
        patch("trueppm_api.apps.sync.broadcast._persist_board_event", return_value=7),
    ):
        await abroadcast_board_event(
            "p1", "task_dates_updated", {"count": 100, "tasks": _bar_rows(100)}
        )
    assert layer.sent[0][1]["payload"] == {"count": 100, "truncated": True}
