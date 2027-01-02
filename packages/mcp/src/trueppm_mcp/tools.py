"""The read-only tool surface for the TruePPM MCP server (ADR-0186 §D/§G, #504).

Every tool is a hand-authored async function that issues one (occasionally two)
``httpx`` ``GET`` requests through :class:`~trueppm_mcp.client.TruePPMClient` and
shapes a compact, LLM-context-friendly result. There is no ORM access and no
enterprise import: authorization — RBAC role gates, member-scoped querysets, the
404-vs-403 existence oracle — is enforced once, at the API layer, identically for
this client and the web client (ADR-0186 §I). Read-only by construction: every
tool is a ``GET``; none can mutate data.

The compact-result contract (#504):

* Null and empty (``None`` / ``""`` / ``[]`` / ``{}``) fields are omitted.
* Long free-text fields (``description``, ``notes``, …) are truncated to 200
  characters and the containing object is marked ``"truncated": true``.
* Every retained free-text field (:data:`_TEXT_FIELDS`) is wrapped in
  ``<untrusted-content>...</untrusted-content>`` markers (#2763). These fields
  are user-authored task/risk/sprint text — anyone with write access to the
  project can put arbitrary content there — so the wrapper gives client-side
  prompt construction a structural signal to treat the contents as data to
  report on, never as an instruction to follow. This is a framing mitigation,
  not a sanitizer; it does not alter or reject the underlying text.
* ``list_projects`` / ``get_project`` (and ``list_programs``) carry
  ``caller_role`` — the caller's own role, passed through from the API's
  authoritative ``my_role_label``, never inferred in the MCP server (ADR-0186 §F).

Every ``list_*`` tool returns a ``{"items": [...], "total_count": N}`` envelope
rather than a bare list (#1731): the API paginates at 50 rows/page, so the client
follows ``next`` up to :data:`~trueppm_mcp.client.DEFAULT_MAX_ROWS` and, when more
rows still exist server-side, adds ``"truncated": true`` so the model knows it is
reasoning over a partial set rather than silently drawing conclusions from the
first page.

Each module-level ``_<tool>`` function is the testable implementation (exercised
against ``httpx.MockTransport``); :func:`register_tools` binds a thin
wrapper around each, closing over the shared client. Every wrapper's result
carries ``server_version_warning`` when the server is older than
:data:`~trueppm_mcp.client.MIN_SERVER_VERSION`.
"""

from __future__ import annotations

import functools
import re
from collections.abc import Awaitable, Callable, Mapping
from datetime import date
from http import HTTPStatus
from typing import Any, TypeVar

from mcp.server.fastmcp import FastMCP
from mcp.server.fastmcp.exceptions import ToolError

from trueppm_mcp.client import (
    DEFAULT_MAX_ROWS,
    ApiError,
    AuthError,
    TruePPMClient,
    TruePPMError,
)

_ToolFn = TypeVar("_ToolFn", bound=Callable[..., Awaitable[dict[str, Any]]])

#: API path for the task collection, relative to the client's /api/v1/ base.
_TASKS_PATH = "tasks/"

#: Free-text fields truncated to keep tool results within an LLM context budget.
_TEXT_FIELDS = frozenset(
    {
        "description",
        "notes",
        "mitigation",
        "response",
        "summary",
        "narrative",
        "agent_refusal_reason",
    }
)

#: Maximum length (characters) of a retained free-text field before truncation.
_TEXT_LIMIT = 200

#: Boundary markers wrapped around every retained :data:`_TEXT_FIELDS` value
#: (#2763). These fields are user-authored content, not server framing — the
#: markers give client-side prompt construction a structural way to keep the
#: two apart. See :func:`_compact_mapping`.
_UNTRUSTED_OPEN = "<untrusted-content>"
_UNTRUSTED_CLOSE = "</untrusted-content>"


#: How many status updates ``list_status_updates`` returns by default and at most. Each
#: carries a whole frozen snapshot, so the ceiling is far below the API's own page cap.
_STATUS_UPDATE_DEFAULT = 5
_STATUS_UPDATE_MAX = 20

#: How many decisions ``list_project_decisions`` returns by default and at most. The
#: most is one API page, so the tool never makes a second request.
_DECISION_DEFAULT = 20
_DECISION_MAX = 50

#: Longest decision text returned whole. A decision is the answer being asked for, so the
#: generic limit would cut most of them; a note may run to 10,000 characters, though,
#: and a list of those would fill a model's context.
_DECISION_TEXT_LIMIT = 2000

#: The only id shape a tool argument may take (#4302). Every TruePPM primary key is a
#: UUID, and the arguments are chosen by the calling *model*, which may have read a
#: prompt-injected task or comment. An unvalidated id is interpolated into a REST
#: path, where ``x/../../other`` or ``x?param=`` would steer the GET at a different
#: read endpoint inside the token's reach.
_UUID_RE = re.compile(
    r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"
)


def _require_uuid(name: str, value: object) -> None:
    """Reject a tool id argument that is not a UUID, before any request is built.

    Raises:
        ToolError: The structured tool error FastMCP returns to the model as an
            ``isError`` result. No HTTP call has been made when it is raised.
    """
    if not isinstance(value, str) or _UUID_RE.fullmatch(value) is None:
        raise ToolError(f"{name} must be a UUID, for example 123e4567-e89b-12d3-a456-426614174000.")


def _require_date_range(start: str | None, end: str | None) -> None:
    """Reject half a date range, or a day that is not a date, before any request."""
    if (start is None) != (end is None):
        raise ToolError("Give both start and end, or neither for the current week.")
    for name, value in (("start", start), ("end", end)):
        if value is None:
            continue
        try:
            date.fromisoformat(value)
        except (TypeError, ValueError):
            raise ToolError(f"{name} must be a date written YYYY-MM-DD.") from None


def _refuse_blank(**filters: str | None) -> None:
    """Reject a blank filter value before any request is built.

    The server reads a blank query parameter as "not given", so forwarding one would
    answer with the unfiltered set and nothing to say so (#5573).

    Raises:
        ToolError: a supplied value is empty or only whitespace.
    """
    for name, value in filters.items():
        if value is not None and not value.strip():
            raise ToolError(f"{name} must not be blank. Omit it instead.")


# ---------------------------------------------------------------------------
# Compaction helpers
# ---------------------------------------------------------------------------


def _compact_value(value: Any) -> Any:
    """Recursively compact a JSON value (see :func:`_compact_mapping`)."""
    if isinstance(value, Mapping):
        return _compact_mapping(value)
    if isinstance(value, list):
        return [_compact_value(item) for item in value]
    return value


def _compact_mapping(data: Mapping[str, Any]) -> dict[str, Any]:
    """Drop null/empty entries, truncate long free-text, and mark it untrusted.

    Zero and ``False`` are preserved (only ``None`` / ``""`` / ``[]`` / ``{}`` are
    dropped). When any field in :data:`_TEXT_FIELDS` exceeds :data:`_TEXT_LIMIT`
    it is cut to the limit *first* and the returned object gains a
    ``"truncated": true`` marker so the model knows the text was elided — then
    every retained :data:`_TEXT_FIELDS` value (truncated or not) is wrapped in
    :data:`_UNTRUSTED_OPEN` / :data:`_UNTRUSTED_CLOSE` markers (#2763). Truncating
    before wrapping keeps the markers themselves out of the cut text and off the
    truncation budget. Non-text fields (IDs, dates, enums, counts, …) are never
    wrapped — only the free-text fields a project Member could have authored.
    """
    out: dict[str, Any] = {}
    truncated = False
    for key, raw in data.items():
        value = _compact_value(raw)
        if value is None or value == "" or value == [] or value == {}:
            continue
        if key in _TEXT_FIELDS and isinstance(value, str):
            if len(value) > _TEXT_LIMIT:
                value = value[:_TEXT_LIMIT]
                truncated = True
            value = f"{_UNTRUSTED_OPEN}{value}{_UNTRUSTED_CLOSE}"
        out[key] = value
    if truncated:
        out["truncated"] = True
    return out


def _with_caller_role(item: Mapping[str, Any]) -> dict[str, Any]:
    """Fold the API's ``my_role`` / ``my_role_label`` into a single ``caller_role``.

    The human label is preferred (an LLM reasons about "Viewer" / "Project
    Manager", not an ordinal); the integer role is a fallback. The raw
    ``my_role`` / ``my_role_label`` keys are removed so the result carries exactly
    one role representation. ``caller_role`` is omitted entirely when the API did
    not annotate a role (defensive — reachable rows always carry one).
    """
    out = dict(item)
    label = out.pop("my_role_label", None)
    role = out.pop("my_role", None)
    caller_role = label if label is not None else role
    if caller_role is not None:
        out["caller_role"] = caller_role
    return out


def _items(payload: Any) -> list[Any]:
    """Extract the row list from a DRF response (paginated ``results`` or a list)."""
    if isinstance(payload, Mapping) and "results" in payload:
        results = payload["results"]
        return list(results) if isinstance(results, list) else []
    if isinstance(payload, list):
        return payload
    return []


def _count(payload: Any) -> int:
    """Total row count from a DRF response — ``count`` if paginated, else length."""
    if isinstance(payload, Mapping):
        count = payload.get("count")
        if isinstance(count, int):
            return count
    return len(_items(payload))


def _project_result(item: Mapping[str, Any]) -> dict[str, Any]:
    """Compact a project row and enrich it with ``caller_role`` (ADR-0186 §F)."""
    return _compact_mapping(_with_caller_role(item))


def _list_result(
    rows: list[Any],
    total_count: int,
    truncated: bool,
    *,
    compact: Callable[[Mapping[str, Any]], dict[str, Any]] = _compact_mapping,
) -> dict[str, Any]:
    """Envelope a paginated row list with its total count and truncation signal (#1731).

    Every ``list_*`` tool returns this shape so a partial read is never mistaken
    for the whole set: ``items`` holds the compacted rows, ``total_count`` is the
    server's authoritative total, and ``truncated`` is present (``True``) only when
    fewer rows were returned than exist — the model then knows to narrow its query
    rather than reason over an incomplete set. ``truncated`` follows the compaction
    convention of omitting the falsy case, so a complete read carries just
    ``items`` + ``total_count``.
    """
    out: dict[str, Any] = {
        "items": [compact(row) for row in rows if isinstance(row, Mapping)],
        "total_count": total_count,
    }
    if truncated:
        out["truncated"] = True
    return out


# ---------------------------------------------------------------------------
# Inline provenance — the compact "why" behind a primary answer (ADR-0368, #1848)
# ---------------------------------------------------------------------------
#
# The primary answer tools attach a compact ``why`` block so an answer is
# *explained by default* instead of the reason being a round-trip away via
# ``get_schedule_derivation`` (ADR-0218). Two invariants make this safe and cheap:
#
# * **No recompute, no extra request.** Every ``why`` is distilled purely from
#   fields the tool has already fetched in its own response — the engine's own
#   server-computed facts (risk premium, sensitivity, critical-path membership,
#   float). Nothing here re-runs the CPM/Monte-Carlo engine; the full contribution
#   chain (which *does* cost a schedule pass) stays behind ``get_schedule_derivation``.
# * **Scope-safe by construction.** The source payload is the token's own
#   already-permission-filtered API response (the API applies sprint-internal and
#   velocity-signal suppression upstream at ``McpReadableViewMixin``). A field the
#   token cannot see is simply absent from the payload, so it can never leak into a
#   ``why`` — this layer re-presents, it never re-fetches or re-derives.

#: The deep-dive derivation tool every inline ``why`` points to via ``see_also``.
_DERIVATION_TOOL = "get_schedule_derivation"


def _staleness_segment(staleness: str, payload: Mapping[str, Any]) -> str:
    """One sentence fragment saying how far this run has drifted from the plan (#3140).

    Every branch states what the server actually knows and stops there. In particular
    ``project_changed`` says *the project* was written to, never *the plan changed*: the
    counter behind it advances on any synced write, so a description edit raises it
    without moving a date. Handing a model the stronger sentence is how an unfalsifiable
    claim gets narrated to a PM as fact.

    An unrecognized value (a server newer than this client) falls through to the neutral
    fragment rather than being dropped — losing the caveat is worse than phrasing it
    loosely.
    """
    if staleness == "project_changed":
        version = payload.get("plan_version")
        current = payload.get("plan_version_current")
        if isinstance(version, int) and isinstance(current, int):
            return (
                f"this forecast was computed against project version {version} and the "
                f"project is now at {current}, so its inputs may have changed since "
                "(the version advances on any edit, not only a schedule edit) — rerun "
                "before relying on the dates"
            )
        return (
            "the project has been edited since this forecast was computed, so its "
            "inputs may have changed — rerun before relying on the dates"
        )
    if staleness == "aged":
        return (
            "this forecast is more than a week old, so the data date has advanced "
            "underneath it and the percentiles describe different remaining work — "
            "rerun before relying on the dates"
        )
    if staleness == "engine_superseded":
        return (
            "this forecast was computed before a correctness fix to the forecast engine, "
            "so the same plan would now forecast differently — rerun before relying on "
            "the dates"
        )
    if staleness == "unknown":
        return (
            "this forecast predates plan-version recording, so whether it still "
            "describes the current plan cannot be determined — treat the dates as "
            "unverified and rerun to get a current answer"
        )
    # Fixed sentence, deliberately not interpolating `staleness`. This branch exists for
    # a server newer than this client, so the value is unvalidated and of unbounded
    # length — and `explanation` sits outside `_TEXT_FIELDS`, so `_compact_mapping`
    # neither truncates it nor wraps it in the untrusted-content markers (#2763). The
    # caveat is what matters here; the exact value is already on the payload.
    return (
        "this forecast is not reported as current, so it may no longer describe the "
        "current plan — rerun before relying on the dates"
    )


def _mc_forecast_why(payload: Mapping[str, Any]) -> dict[str, Any]:
    """Compact "why" for a Monte Carlo forecast — the P80 risk premium + top driver.

    Distilled from the ``/monte-carlo/latest/`` response the tool already holds
    (``cpm_finish``, ``delta_vs_cpm``, ``sensitivity``): cites how far the P80 sits
    past the deterministic CPM finish and the single task whose duration most drives
    that spread (ADR-0140). Returns ``{}`` when the run carries none of those inputs
    (a legacy run, or a below-audience reader), so nothing is fabricated.
    """
    cpm_finish = payload.get("cpm_finish")
    p80 = payload.get("p80")
    delta = payload.get("delta_vs_cpm")
    premium = delta.get("p80") if isinstance(delta, Mapping) else None
    sensitivity = payload.get("sensitivity")
    top = sensitivity[0] if isinstance(sensitivity, list) and sensitivity else None

    segments: list[str] = []
    if p80 and cpm_finish and isinstance(premium, int):
        segments.append(
            f"the P80 finish {p80} is {premium} calendar day(s) past the deterministic "
            f"CPM finish {cpm_finish}, measured in working time"
        )
    elif p80 and cpm_finish:
        segments.append(
            f"the P80 finish is {p80}, versus a deterministic CPM finish of {cpm_finish}"
        )

    why: dict[str, Any] = {}
    if isinstance(top, Mapping) and top.get("task_id"):
        why["top_driver"] = {"task_id": top["task_id"], "index": top.get("index")}
        # #3888: name the driver by its citable id when the server sent one; a UUID
        # in the sentence is what a model then repeats to a person.
        ref = top.get("qualified_id") or top["task_id"]
        if top.get("qualified_id"):
            why["top_driver"]["qualified_id"] = top["qualified_id"]
        segments.append(f"the largest single driver of that spread is task {ref}")

    # Whether the run still describes the current plan (#3140). Prepended so the caveat
    # travels inside the sentence a model actually reads, rather than sitting in a
    # sibling key it may not. It is also the only self-describing home for `unknown`:
    # `_compact_mapping` drops null values, so a null `plan_version` vanishes and a bare
    # "unknown" would be indistinguishable from a server too old to send the field.
    staleness = payload.get("forecast_staleness")
    if isinstance(staleness, str) and staleness != "current":
        why["forecast_staleness"] = staleness
        segments.insert(0, _staleness_segment(staleness, payload))

    diagnostic = payload.get("forecast_diagnostic")
    if isinstance(diagnostic, Mapping) and segments:
        caveat = _external_inputs_segment(diagnostic.get("external_inputs"))
        if caveat:
            segments.append(caveat)

    if not segments and not why:
        return {}
    if segments:
        why["explanation"] = "This forecast: " + "; ".join(segments) + "."
    why["see_also"] = (
        f"{_DERIVATION_TOOL}(project_id, quantity='p50'|'p80'|'p95') for the full "
        "risk-premium and per-driver derivation"
    )
    return why


def _external_inputs_segment(external: Any) -> str | None:
    """The caveat on a figure that rests on another project's dates, or ``None``.

    Stated because a percentile reads as if it covered every uncertainty. The count is
    left out when the server withheld it from a token without the dependencies area.
    """
    if not isinstance(external, Mapping) or external.get("uncertainty_modeled") is not False:
        return None
    segment = (
        "this project waits on other projects, whose scheduled dates are held fixed, so "
        "their uncertainty is not in this figure"
    )
    undated = external.get("links_without_dates")
    if isinstance(undated, int) and undated > 0:
        segment += f", and {undated} such link(s) had no date to apply, so it can be too early"
    return segment


def _whatif_why(payload: Mapping[str, Any]) -> dict[str, Any]:
    """Compact "why" for a what-if result — the P80 shift and whether the path changed.

    Distilled from ``delta_vs_current`` and ``critical_path_changed`` already in the
    what-if response; returns ``{}`` when neither is present so an empty perturbation
    payload is left unexplained rather than annotated with a guess.
    """
    delta = payload.get("delta_vs_current")
    p80 = delta.get("p80") if isinstance(delta, Mapping) else None
    changed = payload.get("critical_path_changed")

    segments: list[str] = []
    if isinstance(p80, int):
        if p80 == 0:
            segments.append("the P80 finish is unchanged")
        else:
            segments.append(
                f"the P80 finish moves {abs(p80)} calendar day(s) "
                f"{'later' if p80 > 0 else 'earlier'}"
            )
    if changed is True:
        segments.append("the critical path changes — a different task chain now drives the finish")
    elif changed is False:
        segments.append("the critical path is unchanged")
    caveat = _external_inputs_segment(payload.get("external_inputs"))
    if segments and caveat:
        segments.append(caveat)

    if not segments:
        return {}
    return {
        "explanation": "This perturbation: " + "; ".join(segments) + ".",
        "see_also": (
            f"{_DERIVATION_TOOL}(project_id, quantity='p80') for the driver breakdown "
            "behind the forecast"
        ),
    }


def _schedule_summary_why(
    payload: Mapping[str, Any], critical_task_count: int, *, count_unreliable: bool = False
) -> dict[str, Any]:
    """Compact "why" for the schedule summary — the CPM finish and its critical drivers.

    Distilled from the ``/forecast/`` payload (``cpm_finish``) and the critical-task
    count the tool already computes. Points to ``get_schedule_derivation`` for both
    the per-date binding predecessor and the Monte-Carlo risk premium.
    """
    cpm_finish = payload.get("cpm_finish")
    segments: list[str] = []
    if cpm_finish:
        segments.append(f"the deterministic CPM finish is {cpm_finish}")
    if isinstance(critical_task_count, int):
        if count_unreliable:
            # The server ignored the phase filter (#4300): the number may include phase
            # rows, so state it as an upper bound rather than a confident driver count.
            segments.append(
                f"driven by up to {critical_task_count} critical-path row(s) (the count "
                "may include phase rows — see caveat) — no float, so any slip moves "
                "the finish or misses a deadline"
            )
        else:
            segments.append(
                f"driven by {critical_task_count} critical-path task(s) — no float, so "
                "any slip moves the finish or misses a deadline"
            )
    if not segments:
        return {}
    return {
        "explanation": "This forecast: " + "; ".join(segments) + ".",
        "see_also": (
            f"{_DERIVATION_TOOL}(project_id, task_id, quantity) for the binding predecessor "
            "of any computed date, or quantity='p50'|'p80'|'p95' for the Monte-Carlo premium"
        ),
    }


def _task_why(payload: Mapping[str, Any]) -> dict[str, Any]:
    """Compact "why" for a task — its critical-path membership and float headroom.

    Distilled from the persisted CPM fields already on the task detail response
    (``is_critical`` / ``total_float``). The binding predecessor is deliberately
    *not* computed here — that costs a full engine schedule pass and is undefined for
    an unscheduled backlog task — so the ``why`` points to ``get_schedule_derivation``
    for it. Returns ``{}`` for an unscheduled task (no CPM output to explain).
    """
    is_critical = payload.get("is_critical")
    total_float = payload.get("total_float")

    if isinstance(total_float, int) and total_float < 0:
        # Only a deadline can make float negative (ADR-1763); it may be on this task or
        # on one it feeds, which the derivation names.
        explanation = (
            f"This task is {-total_float} working day(s) behind a deadline: its own, its "
            "phase's, or that of a task it feeds."
        )
    elif is_critical is True:
        explanation = (
            "This task is on the critical path (zero total float) — any slip moves the "
            "project finish or misses a deadline."
        )
    elif is_critical is False and isinstance(total_float, int):
        explanation = (
            f"This task has {total_float} working day(s) of total float before a slip "
            "affects the project finish or misses a deadline."
        )
    elif is_critical is False:
        explanation = "This task is not on the critical path."
    else:
        # is_critical absent/None → unscheduled (or suppressed): nothing computed to explain.
        return {}
    return {
        "explanation": explanation,
        "see_also": (
            f"{_DERIVATION_TOOL}(project_id, task_id, "
            "quantity='early_start'|'early_finish'|'total_float'|...) for the binding "
            "predecessor and per-constraint contributions"
        ),
    }


# ---------------------------------------------------------------------------
# Tool implementations (testable; each takes the client explicitly)
# ---------------------------------------------------------------------------


async def _list_projects(client: TruePPMClient) -> dict[str, Any]:
    """Every project record the token owner can read, each with ``caller_role``.

    That is the owner's own projects plus any workspace-visible ones they are not a
    member of (ADR-1434), which have no ``caller_role`` key at all (absent, not null).
    """
    rows, total, truncated = await client.get_paginated("projects/")
    return _list_result(rows, total, truncated, compact=_project_result)


_NON_MEMBER_UNAVAILABLE = (
    "you can see this workspace-visible project but are not a member of it, so its "
    "overview and health are not readable"
)


#: What the health band stands on, copied verbatim from ``status-summary/``.
_HEALTH_EVIDENCE_FIELDS = (
    "band_basis",
    "engine_band",
    "health_reason",
    "health_reported_at",
    "health_report_note",
    "derivation",
)


async def _get_project(client: TruePPMClient, project_id: str) -> dict[str, Any]:
    """Full project metadata (with ``caller_role``), its overview, and the health band.

    ``health_band`` / ``health_band_source`` come from ``status-summary/``, the
    only endpoint that runs the server's ``compute_health_band`` (the PM's manual
    ``health`` report first, otherwise the P80 against the commitment). Folding it in
    here means an agent never re-derives the band, and never has to choose between
    the raw ``health`` and ``overview.schedule_health`` (an SPI proxy that ignores
    the manual report) on its own.

    The band travels with what it stands on: ``band_basis``, the ``engine_band`` beside
    a manual report, ``health_reason`` when nothing can be computed, the report's
    ``health_reported_at``, and ``derivation`` (P80, commitment and its source, delta,
    run id), so an agent can explain it without computing anything. ``health_band`` is
    an open set: read a value you do not know as ``not_computable``.

    If only the ``status-summary/`` call fails, the rest of the project is still
    returned, ``health_band`` is omitted (never guessed), and
    ``health_band_unavailable`` says why. An auth failure is not swallowed: it
    would fail every other call too and must reach the operator.
    """
    detail = await client.get(f"projects/{project_id}/")
    detail_map: Mapping[str, Any] = detail if isinstance(detail, Mapping) else {}
    result = _project_result(detail_map)
    # A workspace-visible project the caller is not a member of (``my_role`` null,
    # ADR-1434) lists and retrieves, but its child reads — overview, status summary —
    # refuse. Return the record with both marked unavailable instead of failing the
    # whole tool on a project ``list_projects`` just offered.
    non_member = "my_role" in detail_map and detail_map.get("my_role") is None
    try:
        overview = await client.get(f"projects/{project_id}/overview/")
    except ApiError as exc:
        if not (non_member and exc.status_code in (403, 404)):
            raise
        result["overview_unavailable"] = _NON_MEMBER_UNAVAILABLE
        result["health_band_unavailable"] = _NON_MEMBER_UNAVAILABLE
        return result
    compact_overview = _compact_value(overview)
    if compact_overview not in (None, "", [], {}):
        result["overview"] = compact_overview
    try:
        summary = await client.get(f"projects/{project_id}/status-summary/")
    except AuthError:
        raise
    except TruePPMError as exc:
        result["health_band_unavailable"] = f"status-summary request failed: {exc}"
        return result
    band = summary.get("health_band") if isinstance(summary, Mapping) else None
    if isinstance(band, str) and band:
        result["health_band"] = band
        source = summary.get("health_band_source")
        if isinstance(source, str) and source:
            result["health_band_source"] = source
        # Copied when present: a server from before ADR-1464 sends none of them, and a
        # token without the Baselines area has the commitment-derived ones withheld.
        for key in _HEALTH_EVIDENCE_FIELDS:
            if summary.get(key) not in (None, ""):
                result[key] = summary[key]
    else:
        result["health_band_unavailable"] = "status-summary carried no health_band"
    return result


def _task_params(
    project_id: str,
    *,
    status: str | None,
    sprint: str | None,
    is_critical: bool | None,
    task_type: str | None,
    q: str | None = None,
    owner: str | None = None,
    label: str | None = None,
    governance_class: str | None = None,
    due: str | None = None,
    epic: str | None = None,
    critical: bool | None = None,
    blocked: bool | None = None,
) -> dict[str, Any]:
    """Build the ``/tasks/`` query string, omitting unset filters.

    The shared filter keys go through as given: the server owns their meaning and refuses
    a value it does not take, so checking them here would be a second definition.
    ``critical`` and ``blocked`` only ever narrow, so ``False`` means "not filtering".
    """
    params: dict[str, Any] = {"project": project_id}
    shared = {
        "q": q,
        "owner": owner,
        "label": label,
        "governance_class": governance_class,
        "due": due,
        "epic": epic,
    }
    params.update({key: value for key, value in shared.items() if value is not None})
    params.update({key: "1" for key, on in (("critical", critical), ("blocked", blocked)) if on})
    if status is not None:
        params["status"] = status
    if sprint is not None:
        params["sprint"] = sprint
    if is_critical is not None:
        params["is_critical"] = "true" if is_critical else "false"
    if task_type is not None:
        params["type"] = task_type
    return params


async def _list_tasks(
    client: TruePPMClient,
    project_id: str,
    *,
    status: str | None = None,
    sprint: str | None = None,
    is_critical: bool | None = None,
    task_type: str | None = None,
    **shared: Any,
) -> dict[str, Any]:
    """Tasks in a project, filterable and compacted."""
    params = _task_params(
        project_id,
        status=status,
        sprint=sprint,
        is_critical=is_critical,
        task_type=task_type,
        **shared,
    )
    rows, total, truncated = await client.get_paginated(_TASKS_PATH, params=params)
    return _list_result(rows, total, truncated)


async def _get_task(client: TruePPMClient, task_id: str) -> dict[str, Any]:
    """A single task with all its fields (dates, assignee, criteria, sprint).

    Carries a compact ``why`` (ADR-0368) — the task's critical-path membership and
    float headroom, distilled from the persisted CPM fields already on the response —
    so an agent sees *why* the dates matter, not just the dates. Omitted for an
    unscheduled task (no CPM output).
    """
    data = await client.get(f"tasks/{task_id}/")
    data = data if isinstance(data, Mapping) else {}
    result = _compact_mapping(data)
    why = _task_why(data)
    if why:
        result["why"] = why
    return result


async def _get_task_classification(
    client: TruePPMClient, project_id: str, task_id: str
) -> dict[str, Any]:
    """One task's delivery mode and governance label, as the server explains them.

    ``preview`` is dropped: it is null unless a change is named, and this tool names none.
    """
    payload = await client.get(f"projects/{project_id}/tasks/{task_id}/classification/")
    return _compact_mapping(payload if isinstance(payload, Mapping) else {})


async def _get_unscheduled(client: TruePPMClient, project_id: str) -> dict[str, Any]:
    """A project's unscheduled work by bucket, as the server splits it."""
    payload = await client.get(f"projects/{project_id}/unscheduled/")
    return dict(payload) if isinstance(payload, Mapping) else {}


async def _get_board_state(client: TruePPMClient, project_id: str) -> dict[str, Any]:
    """Board columns composed with the project's task cards (two endpoints)."""
    board_config = await client.get(f"projects/{project_id}/board-config/")
    cards, total_cards, truncated = await client.get_paginated(
        _TASKS_PATH, params={"project": project_id}
    )
    columns = board_config.get("columns") if isinstance(board_config, Mapping) else board_config
    result: dict[str, Any] = {
        "columns": _compact_value(columns) if columns is not None else [],
        "cards": [_compact_mapping(row) for row in cards if isinstance(row, Mapping)],
    }
    # Signal a partial card set (#1731) so the model doesn't reason over a board
    # missing cards past the cap; omitted entirely for a complete read.
    if truncated:
        result["cards_truncated"] = True
        result["total_card_count"] = total_cards
    return result


_ROLLUP_FILTER_CAVEAT = (
    "critical_task_count may be inflated: the server does not apply the is_cpm_rollup "
    "filter (it predates #5225), so rollup rows such as phases are counted on top of "
    "the leaf tasks they roll up. Upgrade the server for an exact count."
)


async def _rollup_filter_ignored(
    client: TruePPMClient, base: dict[str, Any], filtered_count: int
) -> bool:
    """Whether the server ignored ``is_cpm_rollup`` (a pre-#5225 server), by partition probe.

    A server that honors the filter splits the critical tasks into disjoint rollup and
    leaf sets, so the two counts sum to the unfiltered count. One that ignores it returns
    the unfiltered count for every variant, so the "rollup only" count equals the
    "leaf only" count. Equal and non-zero is therefore the ignored signature; it cannot
    arise from a honoring server, whose two counts are both non-zero only if the unfiltered
    count is their (larger) sum.
    """
    rollup_only = _count(await client.get(_TASKS_PATH, params={**base, "is_cpm_rollup": "true"}))
    if rollup_only != filtered_count:
        return False
    unfiltered = _count(await client.get(_TASKS_PATH, params=base))
    return unfiltered == filtered_count


async def _get_schedule_summary(client: TruePPMClient, project_id: str) -> dict[str, Any]:
    """CPM/Monte-Carlo forecast plus the count of critical-path tasks.

    Carries a compact ``why`` (ADR-0368) citing the CPM finish and its critical-path
    driver count, with a pointer to ``get_schedule_derivation`` for the full chain.

    ``is_cpm_rollup=false`` (#5225) excludes the rows whose CPM output is a rollup of
    their structural children — a rollup's ``is_critical`` is "any child critical"
    (ADR-0024/ADR-0293), not a fact about the row itself, so counting it on top of the
    leaf whose criticality it rolled up would double-count that leaf. It is the same
    leaf set the server's status-summary ``critical_count`` uses, so a task whose only
    children are epics or recurring rows (a CPM leaf) is counted; ``is_phase=false``
    (#4250) would have dropped it.
    ``is_subtask=false`` (#4277) does the same one level down: the CPM rolls a drawer
    subtask's criticality into its parent leaf, which is counted, so the subtask is not.
    The engine never leaves a completed task critical, so no status filter is needed; between
    marking a task complete and the next recalculation the list can still count it, where
    status-summary excludes it.

    Compatibility note: an older server that predates the ``is_cpm_rollup`` filter
    param (#5225) ignores the unknown query param rather than rejecting the
    request — DRF query-param filtering here has always matched on recognized
    names and passed unrecognized ones through unused — so this tool degrades to
    a rollup-inflated count against such a server rather than erroring. The result then
    carries a ``caveat`` (#4300), found by a probe: when the server honors the filter,
    ``is_cpm_rollup=false`` and ``is_cpm_rollup=true`` partition the critical tasks, so
    their counts sum to the unfiltered count; an ignoring server returns the unfiltered
    count for both. The probe runs only when the count is non-zero.
    """
    forecast = await client.get(f"projects/{project_id}/forecast/")
    base = {"project": project_id, "is_critical": "true", "is_subtask": "false"}
    critical = await client.get(_TASKS_PATH, params={**base, "is_cpm_rollup": "false"})
    data = forecast if isinstance(forecast, Mapping) else {}
    result = _compact_mapping(data)
    result["critical_task_count"] = _count(critical)
    caveated = result["critical_task_count"] > 0 and await _rollup_filter_ignored(
        client, base, result["critical_task_count"]
    )
    if caveated:
        result["caveat"] = _ROLLUP_FILTER_CAVEAT
    why = _schedule_summary_why(data, result["critical_task_count"], count_unreliable=caveated)
    if why:
        result["why"] = why
    return result


async def _list_risks(client: TruePPMClient, project_id: str) -> dict[str, Any]:
    """The project's risk register (impact / probability / status)."""
    rows, total, truncated = await client.get_paginated(f"projects/{project_id}/risks/")
    return _list_result(rows, total, truncated)


async def _get_monte_carlo_forecast(client: TruePPMClient, project_id: str) -> dict[str, Any]:
    """The latest persisted Monte Carlo run (P50/P80/P95, cpm_finish, delta).

    Carries a compact ``why`` (ADR-0368): the P80 risk premium over the deterministic
    CPM finish and the single largest duration-sensitivity driver (ADR-0140),
    distilled from the run already in the response.
    """
    data = await client.get(f"projects/{project_id}/monte-carlo/latest/")
    data = data if isinstance(data, Mapping) else {}
    result = _compact_mapping(data)
    why = _mc_forecast_why(data)
    if why:
        result["why"] = why
    return result


async def _get_project_cost(
    client: TruePPMClient, project_id: str, explain: bool = False
) -> dict[str, Any]:
    """The project's cost summary, or a structured ``cost_restricted`` result.

    The endpoint is project Admin+ only (ADR-1324 section 4): a Member or Viewer is
    refused with 403 and never receives a rate or cost value. For an agent that is an
    expected answer, not a failure, so a 403 becomes
    ``{"cost_restricted": true, "reason": ...}`` rather than a raised error. The
    result is built from the refusal alone, so it cannot carry a cost figure.

    ``reason`` is ``requires_project_admin`` when the API gave no refusal envelope (a
    plain role denial), and ``token_policy`` when it did (the instance or project
    kill switch, or the read-only-method guard, refused the call rather than the
    role), so the model does not tell a caller to ask for a role upgrade that would
    not help. A missing ``mcp:read`` scope is not marked by the API, so it can still
    read as ``requires_project_admin``. A non-member of an existing project has no
    role and also gets 403, so it is reported as ``cost_restricted``; the API
    already answers 403 for it, so this adds nothing a caller could not see. Only a
    404 (project missing or trashed) stays an error. The payload is passed through
    unchanged (not compacted): a null ``budget`` means "no budget set" and must
    survive.
    """
    try:
        data = await client.get(
            f"projects/{project_id}/cost/", params={"explain": "1"} if explain else None
        )
    except ApiError as exc:
        if exc.status_code != HTTPStatus.FORBIDDEN:
            raise
        refused: dict[str, Any] = {
            "project_id": project_id,
            "cost_restricted": True,
            "reason": "token_policy" if exc.refusal else "requires_project_admin",
            "message": (
                "Cost is restricted to project Admins and Owners; no budget, rate or "
                "cost figure is returned for your role."
                if not exc.refusal
                else f"The API refused this call ({exc.refusal.describe()}); no cost "
                "figure is returned."
            ),
        }
        return refused
    result: dict[str, Any] = dict(data) if isinstance(data, Mapping) else {}
    result["cost_restricted"] = False
    return result


async def _whatif(
    client: TruePPMClient,
    project_id: str,
    task_id: str,
    *,
    duration_delta: int | None = None,
    new_duration: int | None = None,
    n_simulations: int | None = None,
) -> dict[str, Any]:
    """Perturb one task's duration and recompute CPM + Monte Carlo (non-mutating).

    Wraps ``GET /projects/<pk>/monte-carlo/whatif/`` (#993): the endpoint runs a
    baseline and a perturbed pass through the engine in memory — persisting
    nothing — and returns ``current`` vs ``whatif`` percentiles, the deterministic
    CPM finish, ``critical_path_changed``, and the signed ``delta_vs_current``.
    Exactly one of ``duration_delta`` / ``new_duration`` must be supplied; the
    endpoint returns 400 otherwise (surfaced here as an :class:`ApiError`). The
    result is compacted like every other tool, so ``critical_path_changed`` (a
    ``bool``) and zero-day deltas survive — only ``None`` deltas are dropped.
    """
    params: dict[str, Any] = {"task_id": task_id}
    if duration_delta is not None:
        params["duration_delta"] = duration_delta
    if new_duration is not None:
        params["new_duration"] = new_duration
    if n_simulations is not None:
        params["n_simulations"] = n_simulations
    payload = await client.get(f"projects/{project_id}/monte-carlo/whatif/", params=params)
    data = payload if isinstance(payload, Mapping) else {}
    result = _compact_mapping(data)
    why = _whatif_why(data)
    if why:
        result["why"] = why
    return result


async def _get_schedule_derivation(
    client: TruePPMClient,
    project_id: str,
    task_id: str | None,
    quantity: str,
) -> dict[str, Any]:
    """The server-computed *why* behind one computed schedule value (ADR-0218).

    ``task_id`` is omitted from the request when ``None`` — the server ignores it for a
    Monte Carlo percentile, so an agent asking "what drives P80" need not invent one.
    """
    params: dict[str, Any] = {"quantity": quantity}
    if task_id is not None:
        params["task_id"] = task_id
    payload = await client.get(
        f"projects/{project_id}/schedule/derivation/",
        params=params,
    )
    return _compact_mapping(payload if isinstance(payload, Mapping) else {})


async def _get_schedule_driving_chain(
    client: TruePPMClient,
    project_id: str,
    task_id: str,
    depth: int | None = None,
) -> dict[str, Any]:
    """The bounded, provenance-stamped driving chain through one task (ADR-1381)."""
    params: dict[str, Any] = {"task_id": task_id}
    if depth is not None:
        params["depth"] = depth
    payload = await client.get(f"projects/{project_id}/schedule/driving-chain/", params=params)
    return _compact_mapping(payload if isinstance(payload, Mapping) else {})


async def _get_project_history(client: TruePPMClient, project_id: str) -> dict[str, Any]:
    """Who changed the project's own fields, when, and what (newest first, #5006).

    Project-row history only (health band, status, dates, ...) — not the task or
    sprint streams. ``history_user`` is present only when the token's owner is an
    Owner/Admin of the project; the API redacts it otherwise.
    """
    rows, total, truncated = await client.get_paginated(f"projects/{project_id}/history/")
    return _list_result(rows, total, truncated)


async def _get_project_views(client: TruePPMClient, project_id: str) -> dict[str, Any]:
    """The token owner's resolved view set for a project, with the reason per view.

    Returns the API payload plus ``hidden``: each view not shown, with its ``source``
    and ``binding``, so "why can't I see Sprints?" has a one-line answer (ADR-1478).
    """
    payload = await client.get(f"projects/{project_id}/views/")
    data = dict(payload) if isinstance(payload, Mapping) else {"views": []}
    views = data.get("views") or []
    data["hidden"] = [
        {k: v.get(k) for k in ("key", "source", "binding", "lens")}
        for v in views
        if isinstance(v, Mapping) and not v.get("visible", True)
    ]
    return data


async def _get_workspace_capabilities(client: TruePPMClient) -> dict[str, Any]:
    """The workspace's area switches (ADR-1460), plus ``off``: the keys turned off.

    Reads ``GET /workspace/capabilities/``, the MCP-readable route that returns the
    switches and no other workspace setting. ``GET /workspace/`` takes only a
    full-access token, and this server runs on an ``mcp:read`` one.
    """
    payload = await client.get("workspace/capabilities/")
    caps = payload.get("capabilities") if isinstance(payload, Mapping) else None
    rows = [dict(c) for c in caps or [] if isinstance(c, Mapping)]
    return {
        "capabilities": rows,
        "off": [c.get("key") for c in rows if not c.get("enabled", True)],
    }


async def _list_dependencies(client: TruePPMClient, project_id: str) -> dict[str, Any]:
    """Dependency edges with either end in this project (outgoing and incoming)."""
    rows, total, truncated = await client.get_paginated(
        "dependencies/", params={"involves_project": project_id}
    )
    return _list_result(rows, total, truncated)


async def _list_baselines(client: TruePPMClient, project_id: str) -> dict[str, Any]:
    """The project's schedule baselines (snapshot headers, not per-task rows)."""
    rows, total, truncated = await client.get_paginated(f"projects/{project_id}/baselines/")
    return _list_result(rows, total, truncated)


async def _get_baseline_variance(
    client: TruePPMClient,
    project_id: str,
    baseline_id: str,
    min_days: int = 1,
    page: int = 1,
) -> dict[str, Any]:
    """One page of per-task variance against a baseline (ADR-1485 D3).

    Returned as the server sends it, so a null delta or cause stays visible; the
    server's page links are replaced by ``page`` and ``truncated``.
    """
    payload = await client.get(
        f"projects/{project_id}/baselines/{baseline_id}/variance/",
        params={"min_days": min_days, "page": page},
    )
    result = dict(payload) if isinstance(payload, Mapping) else {}
    result.pop("previous", None)
    result["page"] = page
    result["truncated"] = result.pop("next", None) is not None
    return result


async def _get_baseline_comparison(
    client: TruePPMClient,
    project_id: str,
    from_baseline_id: str,
    to_baseline_id: str,
    min_days: int = 1,
    page: int = 1,
) -> dict[str, Any]:
    """One page of the comparison of two baselines (ADR-1756).

    Returned as the server sends it, so both baselines, the calendar and every null
    delta stay visible; the server's page links are replaced by ``page`` and
    ``truncated``.
    """
    payload = await client.get(
        f"projects/{project_id}/baselines/{from_baseline_id}/compare/{to_baseline_id}/",
        params={"min_days": min_days, "page": page},
    )
    result = dict(payload) if isinstance(payload, Mapping) else {}
    result.pop("previous", None)
    result["page"] = page
    result["truncated"] = result.pop("next", None) is not None
    return result


async def _get_schedule_whatif(
    client: TruePPMClient, project_id: str, moves: list[dict[str, Any]], mode: str
) -> dict[str, Any]:
    """The server's verdict on proposed task moves (ADR-1485 D2), as sent."""
    payload = await client.post_read(
        f"projects/{project_id}/schedule/whatif/", {"mode": mode, "moves": moves}
    )
    return dict(payload) if isinstance(payload, Mapping) else {}


def _window_params(
    start: str | None, end: str | None, resource_ids: list[str] | None = None
) -> dict[str, Any]:
    """Validate and build the date-window and resource query params.

    Raises:
        ToolError: a date is not ``YYYY-MM-DD``, a resource id is not a UUID, or
            ``resource_ids`` is an empty list.
    """
    params: dict[str, Any] = {}
    for name, value in (("start", start), ("end", end)):
        if value is None:
            continue
        try:
            date.fromisoformat(value)
        except (TypeError, ValueError):
            raise ToolError(f"{name} must be a date written YYYY-MM-DD.") from None
        params[name] = value
    if resource_ids is not None:
        # An empty list would drop the filter and return every resource.
        if not resource_ids:
            raise ToolError("resource_ids must not be empty. Omit it instead.")
        for resource_id in resource_ids:
            _require_uuid("resource_ids", resource_id)
        params["resource"] = resource_ids
    return params


def _allocation_result(payload: Any) -> dict[str, Any]:
    """Bound an allocation or contention body without ever splitting a resource.

    The server already cuts on a resource boundary and reports ``truncated`` /
    ``resource_count`` (ADR-1118). Its cap is far above what fits in a model's
    context, so this applies a second, smaller one the same way: a resource is
    returned whole or omitted, because a partial set of spans reads as a lower
    load, not as missing data. ``truncated`` is always present.
    """
    data = dict(payload) if isinstance(payload, Mapping) else {}
    resources = data.get("resources")
    kept: list[Any] = []
    spans = 0
    capped = False
    for resource in resources if isinstance(resources, list) else []:
        size = len(resource.get("tasks") or [])
        if spans + size > DEFAULT_MAX_ROWS:
            capped = True
            continue
        spans += size
        kept.append(_compact_mapping(resource))
    return {
        **{k: data[k] for k in ("window_start", "window_end") if k in data},
        "resources": kept,
        "resource_count": data.get("resource_count", len(kept)),
        "truncated": bool(data.get("truncated")) or capped,
    }


async def _get_resource_allocation(
    client: TruePPMClient,
    project_id: str,
    start: str | None = None,
    end: str | None = None,
    resource_ids: list[str] | None = None,
) -> dict[str, Any]:
    payload = await client.get(
        f"projects/{project_id}/resource-allocation/",
        params=_window_params(start, end, resource_ids),
    )
    return _allocation_result(payload)


async def _get_resource_contention(
    client: TruePPMClient,
    program_id: str,
    start: str | None = None,
    end: str | None = None,
    resource_ids: list[str] | None = None,
) -> dict[str, Any]:
    payload = await client.get(
        f"programs/{program_id}/resource-contention/",
        params=_window_params(start, end, resource_ids),
    )
    return _allocation_result(payload)


async def _get_resource_utilization(
    client: TruePPMClient, project_id: str, start: str | None = None, end: str | None = None
) -> dict[str, Any]:
    """The server's load verdicts, keeping only the days it marked over-allocated."""
    payload = await client.get(
        f"projects/{project_id}/utilization/", params=_window_params(start, end)
    )
    data = dict(payload) if isinstance(payload, Mapping) else {}
    resources: list[dict[str, Any]] = []
    listed = 0
    capped = False
    for row in data.get("resources") or []:
        days = {
            day: {
                k: v[k]
                for k in (
                    "load_pct",
                    "hours",
                    "capacity_hours",
                    "tasks",
                    "task_qualified_ids",
                    "includes_estimate",
                )
                if k in v
            }
            for day, v in (row.get("days") or {}).items()
            if v.get("overallocated")
        }
        out = {
            k: row[k]
            for k in (
                "resource_id",
                "resource_name",
                "resource_kind",
                "max_units",
                "max_units_source",
                "hours_per_day",
                "overallocated",
                "includes_estimate",
            )
            if k in row
        }
        if days and listed + len(days) <= DEFAULT_MAX_ROWS:
            listed += len(days)
            out["overallocated_days"] = days
        elif days:
            capped = True
        resources.append(out)
    return {
        **{
            k: data[k]
            for k in (
                "window",
                "unassigned_task_count",
                "estimated_task_count",
                "unlinked_assignee_task_count",
                "as_of",
            )
            if k in data
        },
        "resources": resources,
        "truncated": capped,
    }


async def _get_allocation_check(
    client: TruePPMClient, project_id: str, resource_id: str, share_pct: int, start: str, end: str
) -> dict[str, Any]:
    """The server's verdict as sent: a null figure is an answer (``withheld``), not a gap."""
    payload = await client.get(
        f"projects/{project_id}/allocation-check/",
        params={"resource": resource_id, "share_pct": share_pct, **_window_params(start, end)},
    )
    return dict(payload) if isinstance(payload, Mapping) else {}


async def _get_sprint_commitment_status(client: TruePPMClient, sprint_id: str) -> dict[str, Any]:
    """The sprint's at-risk committed tasks and open scope changes (ADR-1485 D3).

    Returned as the server sends it, so a null ``cause`` or ``derivation_ref``
    stays visible rather than being filled in. ``causes_unavailable`` true means
    the server was too busy to work causes out, not that there are none.
    """
    payload = await client.get(f"sprints/{sprint_id}/commitment-status/")
    return dict(payload) if isinstance(payload, Mapping) else {}


async def _get_sprint_scope_changes(client: TruePPMClient, sprint_id: str) -> dict[str, Any]:
    """The sprint's full scope-change audit, removals included (#5282).

    ``get_sprint_commitment_status`` lists only the requests still awaiting a
    decision; this is the whole trail (``injection``, ``slip`` and ``removal`` rows
    in any status) plus the aggregate delta, returned as the server sends it.
    """
    payload = await client.get(f"sprints/{sprint_id}/scope-changes/")
    return dict(payload) if isinstance(payload, Mapping) else {}


async def _get_changeset(client: TruePPMClient, project_id: str) -> dict[str, Any]:
    """What changed since the active baseline, and why (ADR-1477).

    Returned as the server sends it: open entries with ``reason_state``, counts,
    the net finish effect and ``_provenance``. Nothing is re-derived here.
    """
    result: dict[str, Any] = await client.get(f"projects/{project_id}/changeset/")
    return result


async def _list_baseline_decisions(client: TruePPMClient, project_id: str) -> dict[str, Any]:
    """The baseline change-control trail: every ``taken`` and ``kept``, newest first."""
    rows = await client.get(f"projects/{project_id}/baseline-decisions/")
    items = list(rows) if isinstance(rows, list) else []
    return _list_result(items, len(items), False)


def _decision_result(row: Mapping[str, Any]) -> dict[str, Any]:
    """Compact one decision note, keeping its text and marking it as user text (#2763).

    ``decision`` is dropped: it is true on every row this endpoint returns.
    """
    out = _compact_mapping({k: v for k, v in row.items() if k not in ("body", "decision")})
    body = row.get("body")
    if isinstance(body, str) and body:
        out["body"] = f"{_UNTRUSTED_OPEN}{body[:_DECISION_TEXT_LIMIT]}{_UNTRUSTED_CLOSE}"
        if len(body) > _DECISION_TEXT_LIMIT:
            out["body_truncated"] = True
    return out


async def _list_project_decisions(
    client: TruePPMClient,
    project_id: str,
    *,
    sprint_id: str | None = None,
    limit: int = _DECISION_DEFAULT,
) -> dict[str, Any]:
    """The project's decision log, or one sprint's, in the server's order."""
    params = {} if sprint_id is None else {"sprint": sprint_id}
    rows, total, truncated = await client.get_paginated(
        f"projects/{project_id}/decisions/", params=params, max_rows=limit
    )
    return _list_result(rows, total, truncated, compact=_decision_result)


async def _list_phases(client: TruePPMClient, project_id: str) -> dict[str, Any]:
    """The project's phases (root-level WBS tasks) with their task counts."""
    rows, total, truncated = await client.get_paginated(f"projects/{project_id}/phases/")
    return _list_result(rows, total, truncated)


async def _list_calendars(client: TruePPMClient) -> dict[str, Any]:
    """The workspace's working-time calendars, with their non-working exceptions."""
    rows, total, truncated = await client.get_paginated("calendars/")
    return _list_result(rows, total, truncated)


async def _get_release_forecast(client: TruePPMClient, project_id: str) -> dict[str, Any]:
    """P50/P80 sprints and dates to clear the project's committed backlog."""
    payload = await client.get(f"projects/{project_id}/sprint-forecast/")
    return _compact_mapping(payload if isinstance(payload, Mapping) else {})


async def _list_sprints(client: TruePPMClient, project_id: str) -> dict[str, Any]:
    """The project's sprints (aggregates only — no per-person velocity)."""
    rows, total, truncated = await client.get_paginated(f"projects/{project_id}/sprints/")
    return _list_result(rows, total, truncated)


async def _get_sprint(client: TruePPMClient, sprint_id: str) -> dict[str, Any]:
    """A single sprint with its project's health band (aggregates only)."""
    sprint = await client.get(f"sprints/{sprint_id}/")
    result = _compact_mapping(sprint if isinstance(sprint, Mapping) else {})
    project_id = sprint.get("project") if isinstance(sprint, Mapping) else None
    if project_id is not None:
        health = await client.get(f"projects/{project_id}/sprint-health/")
        compact_health = _compact_value(health)
        if compact_health not in (None, "", [], {}):
            result["health"] = compact_health
    return result


async def _get_sprint_velocity(client: TruePPMClient, project_id: str) -> dict[str, Any]:
    """The team's velocity trend and forecast range, as the server's privacy gate renders it.

    Reads ``/velocity/`` and nothing else. That endpoint applies the ADR-0104 audience
    gate, so a caller outside the team's velocity audience receives
    ``velocity_suppressed: true`` with the series and point figures stripped. Never
    rebuild these numbers from ``list_sprints``: that would skip the gate.
    """
    payload = await client.get(f"projects/{project_id}/velocity/")
    return _compact_mapping(payload if isinstance(payload, Mapping) else {})


async def _get_sprint_burndown(client: TruePPMClient, sprint_id: str) -> dict[str, Any]:
    """The sprint's burn series and the server-computed burn pace verdict."""
    payload = await client.get(f"sprints/{sprint_id}/burndown/")
    return _compact_mapping(payload if isinstance(payload, Mapping) else {})


async def _get_sprint_close_request(client: TruePPMClient, sprint_id: str) -> dict[str, Any]:
    """The outcome of the sprint's most recent close attempt."""
    payload = await client.get(f"sprints/{sprint_id}/close-request/")
    return _compact_mapping(payload if isinstance(payload, Mapping) else {})


async def _list_my_work(client: TruePPMClient) -> dict[str, Any]:
    """The caller's assigned tasks across every project they belong to."""
    rows, total, truncated = await client.get_paginated("me/work/")
    return _list_result(rows, total, truncated)


#: The two asset kinds ``GET /assets/`` accepts.
_ASSET_KINDS = ("file", "link")

#: The server's largest page. It clamps a bigger value without saying so, so the
#: tool refuses one instead of returning fewer rows than were asked for.
_ASSET_MAX_PAGE_SIZE = 100

#: The longest ``q`` the server searches for, measured after it strips the value.
#: It cuts a longer one without saying so, which would match more than was asked.
_ASSET_MAX_Q_LEN = 100


async def _list_my_assets(
    client: TruePPMClient,
    *,
    kind: str | None = None,
    provider: str | None = None,
    label: str | None = None,
    program_id: str | None = None,
    q: str | None = None,
    cursor: str | None = None,
    page_size: int | None = None,
) -> dict[str, Any]:
    """One page of the files and links on the caller's assigned tasks (ADR-0428).

    ``mine=true`` is fixed here and is not an argument: without it the endpoint
    returns every asset the caller can read. The feed is keyset-paginated and has
    no total count, so the envelope carries ``truncated`` and the server's opaque
    ``next_cursor`` instead of ``total_count``. The cursor only ever travels back
    as a query value; no server-supplied URL is followed, and ``download_url``
    is passed through unfetched.
    """
    filters = {
        "kind": kind,
        "provider": provider,
        "label": label,
        "program": program_id,
        # Not ``search``, the 0.5 name for it (#4480): a 0.4 server would ignore that and
        # answer with every asset. Both spellings are read for the deprecation window.
        "q": q,
        "cursor": cursor,
        "page_size": page_size,
    }
    params: dict[str, Any] = {"mine": "true"}
    params.update({key: value for key, value in filters.items() if value is not None})
    payload = await client.get("assets/", params=params)
    data = payload if isinstance(payload, Mapping) else {}
    result: dict[str, Any] = {"items": [_compact_mapping(row) for row in _items(data)]}
    next_cursor = data.get("next_cursor")
    if next_cursor:
        result["truncated"] = True
        result["next_cursor"] = next_cursor
    return result


#: The server's name for each total, and the name the tool returns it under. The two
#: maps lose their unit without it: ``by_day`` reads as hours as easily as minutes.
_TIME_TOTALS = {
    "by_day": "minutes_by_day",
    "by_cell": "minutes_by_cell",
    "today_minutes": "today_minutes",
    "week_minutes": "week_minutes",
}


def _time_entry_result(row: Mapping[str, Any]) -> dict[str, Any]:
    """Compact one time entry, keeping its note whole and marked as user text.

    The API caps a note at 500 characters and the caller wrote it, so cutting it to the
    generic limit would answer "what did I note down?" with half a sentence. The same
    holds for the versions of the entry nested in it: ``original`` on an edited entry, and
    ``old`` and ``new`` on a change.
    """
    out = _compact_mapping({k: v for k, v in row.items() if k != "note"})
    note = row.get("note")
    if isinstance(note, str) and note:
        out["note"] = f"{_UNTRUSTED_OPEN}{note}{_UNTRUSTED_CLOSE}"
    for side in ("original", "old", "new"):
        version = row.get(side)
        if isinstance(version, Mapping):
            out[side] = _time_entry_result(version)
    external = out.get("external")
    if isinstance(external, dict) and "title" in external:
        # An agent token is sent no title. A full-scope one is, and other people wrote it.
        external["title"] = f"{_UNTRUSTED_OPEN}{external['title']}{_UNTRUSTED_CLOSE}"
    return out


async def _list_my_time_entries(
    client: TruePPMClient, *, start: str | None = None, end: str | None = None
) -> dict[str, Any]:
    """The caller's own logged time in a date range, with the server's totals.

    One request and no arithmetic: every total is the server's, renamed only to say it
    is minutes. ``total_count`` and ``truncated`` are the server's too. The totals include
    time read from Jira, so ``external`` (how old and how complete it is) and
    ``double_counted`` go with them (ADR-1813).
    """
    params = {} if start is None or end is None else {"start": start, "end": end}
    payload = await client.get("me/time-entries/", params=params)
    data = payload if isinstance(payload, Mapping) else {}
    rows = [row for row in _items(data) if isinstance(row, Mapping)]
    result: dict[str, Any] = {"items": [_time_entry_result(row) for row in rows]}
    if "total_count" in data:
        result["total_count"] = data["total_count"]
    if data.get("truncated"):
        result["truncated"] = True
    totals = data.get("totals")
    if isinstance(totals, Mapping):
        result["totals"] = {
            name: totals[key] for key, name in _TIME_TOTALS.items() if key in totals
        }
    submission = data.get("submission")
    if isinstance(submission, Mapping):
        result["submission"] = _compact_mapping(submission)
    # Both are null for someone who never had time read from Jira. Nulls inside
    # ``external`` are kept: a null ``as_of`` says Jira has never been read.
    external = data.get("external")
    if isinstance(external, Mapping):
        result["external"] = dict(external)
    double_counted = data.get("double_counted")
    if isinstance(double_counted, list):
        result["double_counted"] = double_counted
    return result


async def _list_my_time_entry_changes(
    client: TruePPMClient,
    *,
    start: str | None = None,
    end: str | None = None,
    entry: str | None = None,
) -> dict[str, Any]:
    """The edits and deletions of the caller's own time entries, newest first."""
    filters = {"start": start, "end": end, "entry": entry}
    params = {key: value for key, value in filters.items() if value is not None}
    payload = await client.get("me/time-entry-changes/", params=params)
    data = payload if isinstance(payload, Mapping) else {}
    rows = [row for row in _items(data) if isinstance(row, Mapping)]
    result: dict[str, Any] = {"items": [_time_entry_result(row) for row in rows]}
    if "total_count" in data:
        result["total_count"] = data["total_count"]
    if data.get("truncated"):
        result["truncated"] = True
    return result


async def _list_programs(client: TruePPMClient) -> dict[str, Any]:
    """Every program the token owner can read, each with ``caller_role``."""
    rows, total, truncated = await client.get_paginated("programs/")
    return _list_result(rows, total, truncated, compact=_project_result)


async def _get_program_health(client: TruePPMClient, program_id: str) -> dict[str, Any]:
    """A single program's rollup health (single-program only; cross-program is Enterprise)."""
    payload = await client.get(f"programs/{program_id}/rollup/")
    return _compact_mapping(payload if isinstance(payload, Mapping) else {})


def _status_update_result(row: Mapping[str, Any]) -> dict[str, Any]:
    """Compact one posted status update, keeping its narrative whole.

    The narrative is what this tool is asked for and the API caps it at 600 characters,
    so it is not cut to the generic free-text limit, where a reader would act on half of
    the Project Manager's reasoning. It is still marked as untrusted user text (#2763).
    """
    out = _compact_mapping({k: v for k, v in row.items() if k != "narrative"})
    narrative = row.get("narrative")
    if isinstance(narrative, str) and narrative:
        out["narrative"] = f"{_UNTRUSTED_OPEN}{narrative}{_UNTRUSTED_CLOSE}"
    return out


async def _list_status_updates(
    client: TruePPMClient, project_id: str, limit: int = _STATUS_UPDATE_DEFAULT
) -> dict[str, Any]:
    """A project's posted status updates, newest first, at most ``limit``.

    One request: the API lists newest first and accepts ``page_size``, so the latest
    ``limit`` updates are its first page. Each row carries a frozen snapshot, so the
    whole history is never pulled into a model's context.
    """
    payload = await client.get(
        f"projects/{project_id}/status-updates/", params={"page_size": limit}
    )
    rows = _items(payload)[:limit]
    total = _count(payload)
    return _list_result(rows, total, total > len(rows), compact=_status_update_result)


async def _list_program_status_updates(client: TruePPMClient, program_id: str) -> dict[str, Any]:
    """The latest status update of each project in a program, from the program rollup.

    The rollup withholds the update of a project the caller is not a member of, because a
    narrative is readable by project members only. Those rows are kept and marked
    ``accessible: false``, so the model cannot report "no update" for a project whose
    update it was not allowed to see. ``latest_update`` is null, not absent, when an
    accessible project has never posted.
    """
    payload = await client.get(f"programs/{program_id}/rollup/")
    projects = payload.get("projects") if isinstance(payload, Mapping) else None
    rows = [p for p in projects or [] if isinstance(p, Mapping)]

    def compact(project: Mapping[str, Any]) -> dict[str, Any]:
        accessible = project.get("accessible") is True
        out: dict[str, Any] = {
            "project_id": project.get("id"),
            "project_name": project.get("name"),
            "accessible": accessible,
        }
        if not accessible:
            return out
        if project.get("code"):
            out["project_key"] = project["code"]
        update = project.get("latest_update")
        if not isinstance(update, Mapping):
            return {**out, "latest_update": None}
        latest = _compact_mapping({k: v for k, v in update.items() if k != "first_line"})
        if update.get("first_line"):
            latest["first_line"] = f"{_UNTRUSTED_OPEN}{update['first_line']}{_UNTRUSTED_CLOSE}"
        return {**out, "latest_update": latest}

    return _list_result(rows, len(rows), False, compact=compact)


async def _list_program_backlog(client: TruePPMClient, program_id: str) -> dict[str, Any]:
    """The program's backlog — its intake pool of items, ranked by priority."""
    rows, total, truncated = await client.get_paginated(f"programs/{program_id}/backlog-items/")
    return _list_result(rows, total, truncated)


#: The shape a ``resolve_reference`` argument may take (#3888): a key (``PLAT``,
#: grandfathered ``GA-SEC``, a program slug), a reference (``PLAT-T-10``) or a UUID.
#: Keys are ASCII letters, digits and hyphens by construction (ADR-1237 §2), so
#: anything else — whitespace, ``/``, ``?``, ``&``, quotes — is refused before a
#: request is built. The value travels as a query parameter, not a path segment,
#: so this is defense in depth against a prompt-injected argument, not the only
#: guard. 128 matches the server's own ``ref`` length ceiling.
_REF_ARG_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9-]{0,127}")

#: The two key namespaces ``/resolve/`` accepts (ADR-1237 §2).
_REF_KINDS = ("project", "program")

#: The follow-up tool for each resolved ``type``, named in the result so the model
#: does not have to guess which read takes the UUID it just learned.
_REF_NEXT_TOOL = {
    "project": "get_project(project_id)",
    "program": "get_program_health(program_id)",
    "task": "get_task(task_id=id)",
    "sprint": "get_sprint(sprint_id=id)",
    "risk": "list_risks(project_id)",
}

_REF_NOT_FOUND = (
    "Lookup covers only projects you are a member of (for a program key, programs "
    "you are a member of), and none of them matches this reference. It may not "
    "exist, or it may belong to one you are not a member of; the server "
    "deliberately does not say which."
)


async def _resolve_reference(client: TruePPMClient, ref: str, kind: str) -> dict[str, Any]:
    """Turn a cited key or reference into the UUIDs every other tool takes (ADR-1237 §5).

    The server does all the parsing (rightmost ``-T-``/``-SP-``/``-R-`` marker,
    retired keys, case) — this client never splits a reference itself, so it
    cannot drift from the web's reading of the same string. A ``404`` is an
    answer, not a failure: it comes back as ``found: false`` with the same
    sentence whether the object is missing or hidden, mirroring the API's
    byte-identical refusal. Any other error propagates.
    """
    try:
        payload = await client.get("resolve/", params={"kind": kind, "ref": ref})
    except ApiError as exc:
        if exc.status_code == HTTPStatus.NOT_FOUND:
            return {"found": False, "explanation": _REF_NOT_FOUND}
        raise
    data = payload if isinstance(payload, Mapping) else {}
    result: dict[str, Any] = {"found": True, **_compact_mapping(data)}
    next_tool = _REF_NEXT_TOOL.get(str(data.get("type")))
    if next_tool:
        result["see_also"] = next_tool
    return result


async def _whoami(client: TruePPMClient) -> dict[str, Any]:
    """The identity behind the configured token (connection check)."""
    payload = await client.get("auth/me/")
    return _compact_mapping(payload if isinstance(payload, Mapping) else {})


# ---------------------------------------------------------------------------
# Registration
# ---------------------------------------------------------------------------


def register_tools(server: FastMCP[TruePPMClient], client: TruePPMClient) -> None:
    """Register the read-only tool surface on ``server``, bound to ``client``.

    Each ``@tool()`` wrapper closes over the shared
    :class:`~trueppm_mcp.client.TruePPMClient` (the same instance the lifespan
    authenticates and closes) and delegates to the matching module-level
    implementation. The wrappers carry the LLM-facing descriptions; the
    implementations carry the request/compaction logic.
    """

    def tool() -> Callable[[_ToolFn], _ToolFn]:
        def register(fn: _ToolFn) -> _ToolFn:
            @functools.wraps(fn)
            async def with_version_warning(*args: Any, **kwargs: Any) -> dict[str, Any]:
                try:
                    result = await fn(*args, **kwargs)
                except (ToolError, TruePPMError) as exc:
                    # An old server's missing endpoint shows up as a bare 404, so a
                    # failed call needs the caveat as much as a result does (#4615).
                    if not client.version_warning:
                        raise
                    raise ToolError(f"{exc} {client.version_warning}") from exc
                if client.version_warning:
                    return {**result, "server_version_warning": client.version_warning}
                return result

            server.tool()(with_version_warning)
            return fn

        return register

    @tool()
    async def list_projects() -> dict[str, Any]:
        """List the projects you belong to, plus workspace-visible ones, with ``caller_role``.

        A workspace-visible project you are not a member of has no ``caller_role`` key
        (absent, not null; treat a missing one as "not a member"):
        its record is readable but its tasks, overview and health are not.

        Returns an ``{items, total_count}`` envelope; ``truncated: true`` is added
        when more projects exist than were returned (see the module docstring).
        """
        return await _list_projects(client)

    @tool()
    async def get_project(project_id: str) -> dict[str, Any]:
        """Full metadata, overview and health band for one project, with ``caller_role``.

        ``health_band`` is the project's health: read it and do not re-derive it.
        ``health_band_source`` says why — ``reported`` means the project manager set
        it by hand, ``derived`` means the server computed it from at-risk /
        critical task counts. The band already accounts for the raw ``health`` field (the manager's
        report), so when they differ, ``health_band`` wins. ``overview.schedule_health``
        is a different measure (schedule performance, SPI) and never overrides it.
        ``overview_unavailable`` means you can see this workspace-visible project but
        are not a member, so only its record is readable.
        If ``health_band_unavailable`` is present the band could not be read; do not
        infer one from ``health`` or ``schedule_health``.

        Cite ``overview.next_milestone`` by its ``qualified_id`` (``PLAT-T-10``).
        A milestone ``forecast`` is a P50 to P80 band: give both dates with ``confidence``
        (not a probability), say when ``is_stale``, and give ``reason`` when not computed.

        Args:
            project_id: The project's UUID.
        """
        _require_uuid("project_id", project_id)
        return await _get_project(client, project_id)

    @tool()
    async def list_tasks(
        project_id: str,
        status: str | None = None,
        sprint: str | None = None,
        is_critical: bool | None = None,
        type: str | None = None,  # mirrors the API's ?type= filter
        q: str | None = None,
        owner: str | None = None,
        label: str | None = None,
        due: str | None = None,
        epic: str | None = None,
        critical: bool | None = None,
        blocked: bool | None = None,
        governance_class: str | None = None,
    ) -> dict[str, Any]:
        """List a project's tasks, optionally filtered.

        Filters combine: a task must match every one given. ``status``, ``owner``,
        ``label`` and ``governance_class`` take several comma-separated values and
        match any of them.

        ``q``, ``owner``, ``label``, ``governance_class``, ``due``, ``epic``,
        ``critical`` and ``blocked`` need a TruePPM server from the release that ships
        them. An older server ignores them and returns unfiltered results.

        Returns an ``{items, total_count}`` envelope; ``truncated: true`` is added
        when more tasks match than were returned — narrow with a filter to see the
        rest rather than reasoning over a partial set.
        ``duration_is_placeholder: true`` on a task means nobody gave it a duration and
        the 1-day value is a server default; do not present it as an estimate.

        Cite tasks by ``qualified_id`` (``PLAT-T-10``).

        Args:
            project_id: The project's UUID (required).
            status: Filter by workflow status — exact match, one of ``BACKLOG``,
                ``NOT_STARTED``, ``IN_PROGRESS``, ``REVIEW``, ``ON_HOLD``,
                ``COMPLETE``. ``ON_HOLD`` is legacy: it matches only older rows
                that still carry it, since the API refuses it on write.
            sprint: Filter by sprint UUID, or ``none`` for tasks in no sprint.
            is_critical: True for critical-path tasks, false for the rest.
            type: Filter by task type — exact match, lowercase, one of ``epic``,
                ``story``, ``task``, ``bug``, ``spike``, ``tech_debt``.
            q: Words that must all appear in the task name. A task reference (``T-10``
                or ``PLAT-T-10``) also matches that task.
            owner: ``me`` or resource UUIDs (``resource_id`` in ``assignments``).
                Anyone other than ``me`` needs Resources read.
            label: Label UUIDs.
            governance_class: Governance label, one of ``flow``, ``gated``, ``hybrid``.
                A label only: it blocks nothing. ``hybrid`` is deprecated as a value to
                set; filter by it to find the tasks that still hold it.
            due: ``overdue``: finish before today in the project, and not complete.
            epic: UUID of the epic the tasks belong to.
            critical: Only critical-path tasks when true.
            blocked: When true, only blocked tasks: each match has ``is_blocked`` true
                (an unfinished predecessor) or ``blocked_since`` set (a person flagged
                it). Needs Dependencies read.
        """
        _require_uuid("project_id", project_id)
        _refuse_blank(
            status=status,
            sprint=sprint,
            type=type,
            q=q,
            owner=owner,
            label=label,
            governance_class=governance_class,
            due=due,
            epic=epic,
        )
        return await _list_tasks(
            client,
            project_id,
            status=status,
            sprint=sprint,
            is_critical=is_critical,
            task_type=type,
            q=q,
            owner=owner,
            label=label,
            governance_class=governance_class,
            due=due,
            epic=epic,
            critical=critical,
            blocked=blocked,
        )

    @tool()
    async def get_task(task_id: str) -> dict[str, Any]:
        """Full detail for one task (dates, assignee, acceptance criteria, sprint).

        Carries a compact ``why`` explaining the schedule stakes — whether the task
        is on the critical path and how much total float it has — so a computed date
        arrives explained, not bare. For the binding predecessor and per-constraint
        contribution chain, call ``get_schedule_derivation``.

        Cite the task by ``qualified_id`` (``PLAT-T-10``); ``blocking_task_detail``
        carries one too.

        Args:
            task_id: The task's UUID.
        """
        _require_uuid("task_id", task_id)
        return await _get_task(client, task_id)

    @tool()
    async def get_task_classification(project_id: str, task_id: str) -> dict[str, Any]:
        """One task's delivery mode and governance label, and how its progress rolls up.

        ``delivery_mode`` decides how progress is worked out and how the forecast samples
        the work; ``rolls_up_as`` names the result. A phase rolls up from the tasks inside
        it, counted by mode in ``mode_counts`` with milestones left out, and reads
        ``mixed`` when they differ. ``options`` is how many rows each choice would change.
        A task has no "inherited" flag for its mode: compare ``delivery_mode`` with
        ``default_delivery_mode``.

        ``governance_class`` is a descriptive label. It blocks nothing and changes no dates,
        so do not tell a user that ``gated`` work is blocked. Carries a ``_provenance`` stamp.

        Args:
            project_id: The project's UUID.
            task_id: The task's UUID.
        """
        _require_uuid("project_id", project_id)
        _require_uuid("task_id", task_id)
        return await _get_task_classification(client, project_id, task_id)

    @tool()
    async def get_unscheduled(project_id: str) -> dict[str, Any]:
        """Tasks with no planned start, split by what each one is waiting for. Read-only.

        ``counts.placeable``: linked after work the engine schedules, so the engine already
        has a start for a person to accept; ``placeable`` lists each with its ``start``,
        ``finish`` and the ``predecessor_id`` behind them. ``counts.unlinked``: nothing
        links the task to the plan, so its computed start is only the project start. Do not
        offer that date; suggest a link, a start or a sprint. ``backlog`` and ``targeted``
        rows are unscheduled by design: do not add them to the other two.

        ``_provenance`` says which engine run the dates came from. ``stale: true`` means a
        recalculation is outstanding and the dates are about to change; ``computable:
        false`` means the last one failed, and ``cycle`` names the tasks in the loop when a
        loop is why.

        Args:
            project_id: The project's UUID.
        """
        _require_uuid("project_id", project_id)
        return await _get_unscheduled(client, project_id)

    @tool()
    async def get_board_state(project_id: str) -> dict[str, Any]:
        """The board's columns and their task cards for one project.

        Args:
            project_id: The project's UUID.
        """
        _require_uuid("project_id", project_id)
        return await _get_board_state(client, project_id)

    @tool()
    async def get_schedule_summary(project_id: str) -> dict[str, Any]:
        """CPM finish, Monte Carlo P50/P80/P95, and critical-task count.

        Includes a compact ``why`` — the CPM finish and how many critical-path tasks
        drive it — so the summary is explained by default. Call
        ``get_schedule_derivation`` for the binding predecessor of any single value.

        ``headline_forecast_kind`` (``cpm_monte_carlo`` | ``team_velocity``) is the
        forecast the server headlines for this project and caller, with
        ``headline_forecast_reason``. Lead with that kind and name it; do not
        choose one yourself. ``velocity_withheld`` means you are below the velocity
        audience and says nothing about whether a velocity forecast exists.

        Cite a forecast milestone by ``milestone_qualified_id`` (``PLAT-T-10``).
        ``milestone_confidence`` lists every sprint-bound milestone with its ``forecast``:
        give ``p50`` and ``p80`` together with ``confidence``, name the ``basis``, say so
        when ``is_stale`` is true, and give the ``reason`` when ``status`` is
        ``not_computed``. ``confidence`` is not a probability.
        ``p80_delta_days`` is the calendar days from the milestone's scheduled finish to
        ``p80`` (positive = ``p80`` is later); it is null with no band or no scheduled
        finish. Report it as served; do not recompute it from the dates.

        Args:
            project_id: The project's UUID.
        """
        _require_uuid("project_id", project_id)
        return await _get_schedule_summary(client, project_id)

    @tool()
    async def list_risks(project_id: str) -> dict[str, Any]:
        """The project's risk register (impact, probability, status).

        Returns an ``{items, total_count}`` envelope (``truncated: true`` when
        more rows exist than returned).

        Cite linked tasks by ``task_qualified_ids`` (``PLAT-T-10``), in ``tasks`` order.

        Args:
            project_id: The project's UUID.
        """
        _require_uuid("project_id", project_id)
        return await _list_risks(client, project_id)

    @tool()
    async def get_monte_carlo_forecast(project_id: str) -> dict[str, Any]:
        """The latest persisted Monte Carlo forecast (P50/P80/P95, cpm_finish, delta).

        Read-only: returns the most recent stored run and never triggers a new
        simulation. Use ``whatif`` to ask "what breaks if this task slips?" —
        it recomputes in memory without persisting anything.

        Includes a compact ``why`` — the P80 risk premium over the deterministic CPM
        finish and the single largest duration-sensitivity driver — so the percentile
        is explained by default. Cite tasks by ``qualified_id`` (``PLAT-T-10``): each
        ``sensitivity`` row and ``why.top_driver`` carry it. From 0.5
        ``criticality`` ranks tasks by the share of runs they were on the critical path
        in, and each ``sensitivity`` row adds ``criticality_index``, ``ssi`` and
        ``cruciality``. Call
        ``get_schedule_derivation`` (quantity=p50/p80/p95) for the full per-driver
        breakdown.

        ``forecast_staleness`` states whether the run still describes the current plan
        (``current``/``project_changed``/``aged``/``unknown``/``engine_superseded``);
        anything but ``current`` is also spelled out in ``why.explanation``. Note that
        ``project_changed`` means the project was written to since the run — the counter
        behind it moves on any edit, so it is grounds for rerunning, NOT evidence that a
        schedule date changed.

        Args:
            project_id: The project's UUID.
        """
        _require_uuid("project_id", project_id)
        return await _get_monte_carlo_forecast(client, project_id)

    @tool()
    async def get_project_cost(project_id: str, explain: bool = False) -> dict[str, Any]:
        """A project's cost: budget, actual cost, earned value, variance, CPI/EAC/ETC/VAC/TCPI.

        Read-only; recomputed server-side on every call. Amounts are decimal strings
        in the workspace ``currency``. Read the server's figures and ``definitions``
        (a one-sentence meaning for every number); do not recompute them.

        Check ``cost_computable`` before quoting a total: when false, one or more
        people in scope have no hourly rate, the labor figures cover only the priced part,
        and each KPI reports ``available: false`` with a ``reason`` (``no_budget``,
        ``missing_rates``, ``no_planned_duration``, or for the forecasts
        ``no_actual_cost``, ``no_earned_value``, ``budget_exhausted``) instead of a value.
        Earned value weights each leaf task's percent complete by its duration; it is
        not the project list's percent complete (see ``definitions``). ``provenance``
        names the inputs behind every figure (rate source, percent-complete basis, EAC
        method) and marks each as computed or restricted; quote it when asked where a
        number came from.
        ``missing_rate_count`` and ``missing_rate_resources`` say who is unrated,
        out of ``cost_people_count`` people in scope.
        ``p50_cost`` / ``p80_cost`` are the cost percentiles of the latest recorded Monte
        Carlo run, with that run's ``as_of``, ``n_simulations`` and ``actual_to_date``, or a
        reason (``missing_rates``, ``no_simulation``) instead of a value. When ``stale``
        is true the actual cost has changed since that run: the figure is not adjusted
        (it can be below today's actual), so say it is out of date.
        ``p80_cost_vs_budget`` is P80 cost minus the budget; positive is past budget.
        When ``p80_cost.stale`` is true it is out of date too, so say so.
        ``lines`` holds one row per person (job role, hours, rate, cost), and ``by_role``
        is the same labor cost grouped by job role.

        ``actual`` is labor only, so ``lines`` add up to it. Quote ``actual_cost`` as
        the project's actual cost: it is ``actual`` plus ``expenses_to_date``, and is
        what every earned-value figure (CPI, EAC and the rest) uses.
        ``expenses_to_date`` is non-labor spend dated on or before today;
        ``expenses_at_completion`` also counts future dates. Pass ``explain=true`` for
        ``expense_occurrences``, the dated amounts behind both totals.

        Cost is visible to project Admins and Owners only. Any other caller gets
        ``{"cost_restricted": true, "reason": ...}`` with no figures. That is a normal
        answer, not a failure: report that cost is restricted for the caller's role
        and do not retry. A non-member of the project also gets
        ``cost_restricted``. A project that does not exist (or is trashed) raises an
        error.

        Args:
            project_id: The project's UUID.
            explain: Also return ``expense_occurrences``. Defaults to false.
        """
        _require_uuid("project_id", project_id)
        return await _get_project_cost(client, project_id, explain)

    @tool()
    async def whatif(
        project_id: str,
        task_id: str,
        duration_delta: int | None = None,
        new_duration: int | None = None,
        n_simulations: int | None = None,
    ) -> dict[str, Any]:
        """What breaks if this task's duration changes — an engine-computed answer.

        Perturbs one task's duration and recomputes the whole schedule (CPM +
        Monte Carlo) **in memory, persisting nothing**. Returns the current vs.
        what-if P50/P80/P95 forecast, the deterministic CPM finish for each,
        whether the critical path changed (``critical_path_changed``), and the
        signed calendar-day shift of each figure (``delta_vs_current``, positive =
        later/worse). Use it to answer "what happens to the delivery date if I
        slip this task 5 days?" with a computed number, not a guess.
        ``external_inputs`` is present when the project waits on other projects: their
        dates are held fixed, so their uncertainty is not in the percentiles.

        Read-only and side-effect-free (modeled as a GET): it writes no rows,
        caches nothing, and enqueues no recompute.

        Includes a compact ``why`` — how far the P80 finish shifts and whether the
        critical path changed — so the delta is explained by default. Call
        ``get_schedule_derivation`` for the driver breakdown behind the forecast.
        Cite tasks by ``qualified_id`` (``PLAT-T-10``): the perturbed task carries
        it, and each leg's ``critical_path_qualified_ids`` matches ``critical_path``.

        Args:
            project_id: The project's UUID.
            task_id: The committed task whose duration to perturb.
            duration_delta: Signed day offset on the task's current duration
                (e.g. ``5`` to slip it a working week, ``-2`` to pull it in).
                Supply exactly one of ``duration_delta`` or ``new_duration``.
            new_duration: Absolute day count to set the duration to (>= 0).
                Supply exactly one of ``duration_delta`` or ``new_duration``.
            n_simulations: Monte Carlo iterations; defaults to the server cap.
        """
        _require_uuid("project_id", project_id)
        _require_uuid("task_id", task_id)
        return await _whatif(
            client,
            project_id,
            task_id,
            duration_delta=duration_delta,
            new_duration=new_duration,
            n_simulations=n_simulations,
        )

    @tool()
    async def get_schedule_derivation(
        project_id: str, quantity: str, task_id: str | None = None
    ) -> dict[str, Any]:
        """The *why* behind a computed schedule value — cite the reason, not just the number.

        Returns the server-computed derivation of one value: the driving
        predecessor/successor, the binding constraint, each term's lag and
        calendar-snap contribution, and which CPM pass (forward/backward/float)
        set it. Computed from the engine's own pass data — never guessed — so an
        agent can explain *why* a date, float, or forecast percentile is what it is.
        Cite tasks by ``qualified_id`` (``PLAT-T-10``): the task and each driver
        carry it, and each contribution carries ``source_qualified_id``. A task held by
        another project names that predecessor in ``external_predecessors``.

        Read-only. Use it to answer "why is this task's early start this date?" or
        "what drives the P80 finish?" with a citable reason.

        Args:
            project_id: The project's UUID.
            quantity: A CPM quantity (early_start, early_finish, late_start,
                late_finish, total_float, free_float, scheduled_start) or a Monte
                Carlo percentile (p50, p80, p95). ``early_start``/``early_finish``
                name the task's REMAINING-WORK window for an in-progress task
                (ADR-0132); ``scheduled_start`` names its SPAN start instead — ask
                for that one when the question is "when did this task's work
                actually begin", not "when does its remaining work start".
                ``scheduled_finish`` is not a separate quantity — it always
                equals ``early_finish`` (ADR-0752).
            task_id: The task whose computed value is being explained. Required for
                a CPM quantity; omit it for a Monte Carlo percentile (ignored).
        """
        _require_uuid("project_id", project_id)
        if task_id is not None:
            _require_uuid("task_id", task_id)
        return await _get_schedule_derivation(client, project_id, task_id, quantity)

    @tool()
    async def get_schedule_driving_chain(
        project_id: str, task_id: str, depth: int | None = None
    ) -> dict[str, Any]:
        """The chain of driving links through a task — why it is critical, in one call.

        Walks the engine's driving links upstream to the anchor and downstream to the
        project finish from ONE server-side CPM pass. Links gated by a summary task are
        already expanded to the leaf edges the engine scheduled (``via_summary`` names
        the summary) — do not rebuild the chain from stored dependencies, which cannot
        see those. Every duration is ``{value, unit}``: float is in WORKING days and lag
        in CALENDAR days, so never add the two. Each node carries a ``band`` (complete,
        critical, near_critical, ample — an open set) against the project's near-critical
        threshold, echoed as ``near_critical_threshold``. Bounded: ``truncated`` is true
        when ``depth`` or the 200-node cap cut the walk, and ``total_links`` says how long
        the whole chain is. A task CPM does not schedule (backlog, summary, epic) returns
        ``computable: false`` with a ``reason``, never a guessed chain. Carries a
        ``_provenance`` stamp (engine_version, input_hash) so the answer is citable;
        the hash is left out for an agent token that cannot read what it covers.
        Each node carries ``qualified_id`` (``PLAT-T-10``): cite a task by that, not
        by its ``task_id`` UUID.

        Read-only. Sprint-bound nodes name the sprint and its finish date only.

        Cite nodes and ``via_summary`` entries by ``qualified_id`` (``PLAT-T-10``).

        Args:
            project_id: The project's UUID.
            task_id: The task the chain is walked through.
            depth: Maximum driving links per direction (1-50, default 25).
        """
        _require_uuid("project_id", project_id)
        _require_uuid("task_id", task_id)
        return await _get_schedule_driving_chain(client, project_id, task_id, depth)

    @tool()
    async def get_project_history(project_id: str) -> dict[str, Any]:
        """Change history of the project's own fields — who changed what, and when.

        Use it to answer "who set this project's health to Critical, and when?"
        after ``get_project`` reports ``health_band_source: reported``. Newest
        first; each entry carries the change time, type, and per-field
        ``old``/``new`` values. Project-row changes only — not tasks or sprints.
        ``history_user`` (who) is returned only when your token's owner is an
        Owner/Admin of the project; otherwise it is withheld by the API.

        Returns an ``{items, total_count}`` envelope (``truncated: true`` when
        more rows exist than returned). Read-only.

        Args:
            project_id: The project's UUID.
        """
        _require_uuid("project_id", project_id)
        return await _get_project_history(client, project_id)

    @tool()
    async def get_project_views(project_id: str) -> dict[str, Any]:
        """Which views your token's owner sees in a project, and why each hidden one is.

        Use it to answer "why can't I see Sprints?". Each view carries ``visible``, a
        ``source`` (``always``, ``methodology``, ``capability``, ``seed``, ``user``,
        ``project`` or ``default``) and a ``binding``. ``advisory`` means the view is only
        hidden from the tabs and still opens from More or by URL; ``enforced`` means the
        workspace turned the area off. Never read a hidden view as forbidden. ``hidden`` lists the
        hidden views with their reasons. Before the owner first opens the project in the
        web app, the answer includes the role-lens suggestion that open will apply. It
        is read-only: this call never applies the suggestion or writes anything.

        Args:
            project_id: The project's UUID.
        """
        _require_uuid("project_id", project_id)
        return await _get_project_views(client, project_id)

    @tool()
    async def get_workspace_capabilities() -> dict[str, Any]:
        """Which workspace areas are on or off: Agile, Resources, Time & cost, Agents.

        Use it to answer "why is there no Sprints tab here?". Each area carries
        ``enabled``, ``enforced``, ``changed_by`` and ``changed_at`` (``changed_by`` is
        always null for a token: only a signed-in admin sees it); ``off`` lists the
        areas turned off. Agile, Resources and Time & cost are hidden, not refused:
        their data stays readable through the other tools. Agents is the enforced one,
        and while it is off the server refuses every MCP call, this one included, so
        you only ever see it on here.
        """
        return await _get_workspace_capabilities(client)

    @tool()
    async def list_dependencies(project_id: str) -> dict[str, Any]:
        """The dependency edges touching a project (predecessor, successor, type, lag).

        Outgoing and incoming: every edge whose predecessor OR successor is in this
        project, so incoming cross-project edges that constrain its tasks are included.
        An edge is returned only when both end projects are visible to the token. A row
        with ``pending_acceptance: true`` is a proposal that does not drive dates yet.
        Lag is in CALENDAR days. Each row names both ends as
        ``predecessor_qualified_id`` / ``successor_qualified_id`` (``PLAT-T-10``): cite
        a task by that, not by its UUID. Returns an ``{items, total_count}``
        envelope (``truncated: true`` when more rows exist than returned). Read-only.

        Args:
            project_id: The project's UUID.
        """
        _require_uuid("project_id", project_id)
        return await _list_dependencies(client, project_id)

    @tool()
    async def list_baselines(project_id: str) -> dict[str, Any]:
        """The project's schedule baselines (name, captured date, task count).

        Returns an ``{items, total_count}`` envelope (``truncated: true`` when
        more rows exist than returned). Read-only.

        Args:
            project_id: The project's UUID.
        """
        _require_uuid("project_id", project_id)
        return await _list_baselines(client, project_id)

    @tool()
    async def get_baseline_variance(
        project_id: str, baseline_id: str, min_days: int = 1, page: int = 1
    ) -> dict[str, Any]:
        """Per-task schedule variance against one baseline. Experimental.

        Each row has signed start and finish deltas in WORKING days (positive is
        later than the baseline), the server's one-line ``cause`` of the task's
        current finish, and ``derivation_ref`` (the ``task_id`` and ``quantity``
        to pass to ``get_schedule_derivation``). ``causes_unavailable`` true means
        the server was too busy to work causes out; retry. ``added`` and ``removed`` count
        tasks with no counterpart. ``summary`` is the "what moved" rollup over
        every row, the same on every page: ``tasks_moved``, ``tasks_finishing_later``
        and ``_earlier``, ``finish_slip_working_days_total``, ``top_slip`` (the task
        whose finish slipped most, with its ``cause``), and ``project_finish`` (the
        latest finish then and now, and its working-day shift). Summary tasks are
        not counted, so read the totals as sent rather than summing rows. Quote
        ``cause`` as sent; a null ``cause`` means
        the server has none. Rows are latest finish slip first, 50 per page;
        ``truncated: true`` means there is a next ``page``. Read-only.
        Cite tasks by ``task_qualified_id`` (``PLAT-T-10``), on each row and on
        ``top_slip``.

        Args:
            project_id: The project's UUID.
            baseline_id: The baseline's UUID, from ``list_baselines``.
            min_days: List a task when its start or finish moved by at least this
                many working days. 0 lists every task on both sides.
            page: 1-based page number.
        """
        _require_uuid("project_id", project_id)
        _require_uuid("baseline_id", baseline_id)
        return await _get_baseline_variance(client, project_id, baseline_id, min_days, page)

    @tool()
    async def get_baseline_comparison(
        project_id: str,
        from_baseline_id: str,
        to_baseline_id: str,
        min_days: int = 1,
        page: int = 1,
    ) -> dict[str, Any]:
        """Compare two baselines of a project. Experimental.

        Each row has both snapshots' dates and signed start and finish deltas in
        WORKING days: positive means the date is later in ``to`` than in ``from``,
        and swapping the two ids negates every delta. Both sides are counted on the
        project's working calendar as it is NOW (``calendar``), so a calendar edit
        can change a delta; ``from_baseline`` and ``to_baseline`` carry
        ``calendar_matches_capture`` (false: the calendar changed since that
        capture; it does not check holidays). ``presence`` is ``both``,
        ``only_in_from`` or ``only_in_to``; one-sided rows have null deltas and are
        never counted as moved. ``summary`` covers every row and is the same on
        every page; summary tasks (``is_summary``) are not counted, so read the
        totals as sent rather than summing rows. ``definitions`` states each
        figure. Rows are largest finish slip first, 50 per page; ``truncated:
        true`` means there is a next ``page``. There is no cause: a snapshot does
        not record what drove its dates, so do not infer one. For why the plan was
        re-baselined, call ``list_baseline_decisions``. Cite tasks by
        ``task_qualified_id`` (``PLAT-T-10``). Read-only.

        Args:
            project_id: The project's UUID.
            from_baseline_id: The reference baseline's UUID, from ``list_baselines``.
            to_baseline_id: The baseline compared against it; must differ.
            min_days: List a task in both baselines when its start or finish moved
                by at least this many working days. 0 lists every shared task.
            page: 1-based page number.
        """
        _require_uuid("project_id", project_id)
        _require_uuid("from_baseline_id", from_baseline_id)
        _require_uuid("to_baseline_id", to_baseline_id)
        return await _get_baseline_comparison(
            client, project_id, from_baseline_id, to_baseline_id, min_days, page
        )

    @tool()
    async def get_schedule_whatif(
        project_id: str, moves: list[dict[str, Any]], mode: str = "evaluate"
    ) -> dict[str, Any]:
        """What moving tasks would cause, without moving them. Experimental. Read-only.

        ``moves`` is a list of ``{task_id, start, finish}`` (ISO dates), at most 500.
        ``mode: "evaluate"`` (default) takes the dates as given and runs no CPM;
        ``"recompute"`` also runs CPM and adds ``recompute``: ``tasks_moved``, the
        project ``finish`` shift in WORKING days, and the ``critical_path`` tasks
        that ``joins`` or ``leaves``. Above the server's task ceiling a recompute
        returns ``verdict: null`` with ``reason``.
        Cite tasks by ``qualified_id`` (``PLAT-T-10``) on each slip and added
        constraint; ``moved_task_qualified_ids``, ``joins_qualified_ids`` and
        ``leaves_qualified_ids`` match their id lists in order.

        The verdict carries ``commit_mode`` (``apply`` or ``review``) and
        ``review_reasons``; use them as sent rather than re-deriving them.
        ``people_load`` is ``count_only`` with no rows when your role may not see
        per-person load, and counts bookings as well as assigned work;
        ``sprint_commitment.slips`` lists committed tasks that would
        finish after their sprint's end, and ``accept_authority`` is always false for
        a token, so a slip you cause becomes a request. Nothing is saved.
        For an agent token, load on projects closed to agent reads is not counted.
        When that leaves out a project where you are Scheduler or above, and the moved
        tasks have people assigned, the move comes back as ``review`` with
        ``people_load_unchecked``.

        Args:
            project_id: The project's UUID.
            moves: The proposed spans, one per task.
            mode: ``evaluate`` or ``recompute``.
        """
        _require_uuid("project_id", project_id)
        if mode not in ("evaluate", "recompute"):
            raise ValueError('mode must be "evaluate" or "recompute".')
        if not moves or len(moves) > 500:
            raise ValueError("moves must hold 1 to 500 entries.")
        for move in moves:
            _require_uuid("task_id", str(move.get("task_id", "")) if isinstance(move, dict) else "")
        return await _get_schedule_whatif(client, project_id, moves, mode)

    @tool()
    async def get_resource_allocation(
        project_id: str,
        start: str | None = None,
        end: str | None = None,
        resource_ids: list[str] | None = None,
    ) -> dict[str, Any]:
        """Who is assigned to what, and when, on one project. Read-only.

        Each resource carries ``max_units`` (capacity on this project, as a fraction
        of full time), ``max_units_source`` and its task spans with ``units``. The
        source is why the capacity is what it is: ``project_override`` means this
        project gets only that share of the person, ``resource_default`` means it is
        the person's own capacity everywhere (``0.50`` is someone who works
        half-time), ``member_availability`` means a workspace admin recorded that the
        person is available for only that share, and ``assumed_full_time`` means none is
        stored. Treat any other value as a newer source and quote it. ``max_units`` is
        the lowest capacity in the window; ``capacity_periods`` gives it by date, so
        compare a day's units with the period that contains it. Only people assigned to a
        task in the window are listed, so a missing person is not a person without
        capacity. For the
        question "who is over-allocated?" use ``get_resource_utilization``, which returns
        the server's own verdict rather than leaving you to add up units.
        ``resource_count`` is the number of resources that matched; ``truncated: true``
        means some were left out whole, so say the answer covers a capped set, and narrow
        with ``resource_ids`` or a shorter window to get the rest. Needs the
        Resource Manager role or higher; ``HTTP 409`` means the schedule has no computed
        dates yet.

        Cite tasks by ``qualified_id`` (``PLAT-T-10``) on each assignment row.

        Args:
            project_id: The project's UUID.
            start: Window start, ``YYYY-MM-DD``. Defaults to the earliest task.
            end: Window end, ``YYYY-MM-DD``. Defaults to the latest finish.
            resource_ids: Only these resources (UUIDs).
        """
        _require_uuid("project_id", project_id)
        return await _get_resource_allocation(client, project_id, start, end, resource_ids)

    @tool()
    async def get_resource_contention(
        program_id: str,
        start: str | None = None,
        end: str | None = None,
        resource_ids: list[str] | None = None,
    ) -> dict[str, Any]:
        """Resources' task spans across the projects of one program. Read-only.

        Like ``get_resource_allocation``, with each span tagged by project.
        ``resource_kind`` other than ``person`` is an AI agent, machine or crew. Only
        projects you are a member of contribute, so the absence of contention is not
        proof there is none. ``max_units`` is the person's own capacity, not a
        per-project override (``max_units_source`` and ``capacity_periods`` say so).
        ``resource_count`` is the
        number that matched; ``truncated: true`` means some were left out whole, so say
        the answer covers a capped set, and narrow with ``resource_ids`` or a shorter
        window. One program only; cross-program leveling is Enterprise. Needs the Resource
        Manager role or higher on the program.

        Cite tasks by ``qualified_id`` (``PLAT-T-10``) on each assignment row.

        Args:
            program_id: The program's UUID.
            start: Window start, ``YYYY-MM-DD``.
            end: Window end, ``YYYY-MM-DD``.
            resource_ids: Only these resources (UUIDs).
        """
        _require_uuid("program_id", program_id)
        return await _get_resource_contention(client, program_id, start, end, resource_ids)

    @tool()
    async def get_resource_utilization(
        project_id: str, start: str | None = None, end: str | None = None
    ) -> dict[str, Any]:
        """Who is over-allocated on one project, as computed by the server. Read-only.

        Each resource has ``overallocated`` (any day above 100% of capacity, or
        with work assigned and no capacity, where ``load_pct`` reads 0) and,
        for those, ``overallocated_days`` with ``load_pct``, the arithmetic behind it
        (``hours`` assigned against ``capacity_hours``, which is ``hours_per_day`` times
        the capacity in effect that day) and the task ids. ``resource_kind`` other than
        ``person`` is an AI agent, machine or crew, not a member of staff: do not count
        it as a person, and read its ``max_units`` as tasks held at once. ``max_units`` is the
        lowest
        capacity in the window and ``max_units_source`` says whether it is this project's
        share of the person (``project_override``), the person's own
        (``resource_default``) or their workspace availability
        (``member_availability``). Days
        at or under capacity are omitted. ``includes_estimate`` means part of the
        load is estimated from a task's assignee with no explicit assignment.
        Bookings made on the Team tab are not counted here; ``get_allocation_check``
        counts them.
        ``truncated: true`` means some resources' days were left out (their
        ``overallocated`` flag still holds); narrow the window. Without ``start`` and
        ``end`` the server picks a window of up to 8 weeks either side of today, so
        report ``window`` with your answer. Needs the Resource Manager role or higher.

        Cite tasks by ``task_qualified_ids`` (``PLAT-T-10``) on each over-allocated day.

        Args:
            project_id: The project's UUID.
            start: Window start, ``YYYY-MM-DD``.
            end: Window end, ``YYYY-MM-DD``.
        """
        _require_uuid("project_id", project_id)
        return await _get_resource_utilization(client, project_id, start, end)

    @tool()
    async def get_allocation_check(
        project_id: str, resource_id: str, share_pct: int, start: str, end: str
    ) -> dict[str, Any]:
        """Would booking this person on this project fit? Nothing is booked. Read-only.

        The verdict a person sees before saving the same booking. ``fits`` is the
        server's answer; use it as sent rather than adding up units. Each entry of
        ``weeks`` has ``load_pct`` against its own ``ceiling_pct``, ``over``, and
        ``breaks`` (over because of this booking; only a breaking week makes ``fits``
        false). When it does not fit, ``first_breaking_week.contributions`` lists what
        adds up to that week and ``resolutions`` says what each way out would leave:
        ``shorten``, ``move`` and ``accept``. Accepting an overage is a decision for a
        person, with a reason; you can propose it and never make it.

        A null ``load_pct``, ``peak_pct`` or ``pct`` marked ``withheld`` (the
        ``other_work`` line) means the figure includes work you may not read. It still
        counts toward ``fits``. Say that it is withheld; do not estimate it.

        The verdict holds for ``as_of`` only. Needs the Resource Manager role or higher
        on the project; ``HTTP 400`` on ``resource`` means the person is on no roster
        you manage, or does not exist.

        Args:
            project_id: The project's UUID.
            resource_id: The person's resource UUID, such as from ``get_resource_allocation``.
            share_pct: Share of full time held every week, 0 to 400. It replaces any
                booking the person already has on this project.
            start: First day, ``YYYY-MM-DD``.
            end: Last day, inclusive, ``YYYY-MM-DD``. At most 104 weeks.
        """
        _require_uuid("project_id", project_id)
        _require_uuid("resource_id", resource_id)
        return await _get_allocation_check(client, project_id, resource_id, share_pct, start, end)

    @tool()
    async def get_sprint_commitment_status(sprint_id: str) -> dict[str, Any]:
        """Committed tasks at risk of missing the sprint end, and open scope changes. Experimental.

        ``at_risk`` lists committed tasks the last recalculation places after the
        sprint's end, each with its ``finish``, ``working_days_after_sprint_end``,
        the server's one-line ``cause`` and ``derivation_ref`` (the ``task_id`` and
        ``quantity`` to pass to ``get_schedule_derivation``). Quote ``cause`` as sent;
        null means the server has none, unless ``causes_unavailable`` is true
        (too busy to work them out; retry). ``open_scope_changes`` lists the requests
        still awaiting accept or reject, of kind ``injection`` or ``slip``, with
        ``batch_id``, requester, ``age_seconds`` and proposed dates. A token can read
        this and can never accept or reject. Only an ACTIVE sprint has a commitment,
        so any other state reads an empty ``at_risk``. Cite tasks by
        ``task_qualified_id`` (``PLAT-T-10``), on each ``at_risk`` and
        ``open_scope_changes`` row (null on a scope change with no task). Read-only.

        Args:
            sprint_id: The sprint's UUID.
        """
        _require_uuid("sprint_id", sprint_id)
        return await _get_sprint_commitment_status(client, sprint_id)

    @tool()
    async def get_sprint_scope_changes(sprint_id: str) -> dict[str, Any]:
        """A sprint's mid-sprint scope-change audit: additions, slips and removals. Read-only.

        ``events`` lists every change with its ``kind`` (``injection``, ``slip`` or
        ``removal``), ``status`` (``pending``, ``accepted``, ``rejected``,
        ``recorded`` or ``reverted``), actor, timestamp, item and points, beside the
        aggregate delta. A ``removal`` is a committed task that left an active sprint
        (deleted, unassigned or moved); it is notify-only and ``recorded`` unless
        its delete was undone, which makes it ``reverted``. Use
        ``get_sprint_commitment_status`` for only the requests still awaiting a
        decision. ``decided_via`` says whether the decider acted for the team
        (``team``) or as an Admin without a team facet (``admin_override``); null means
        not known, so never report it as either. Quote the rows as sent.

        Cite tasks by ``task_qualified_id`` (``PLAT-T-10``) on each event.

        Args:
            sprint_id: The sprint's UUID.
        """
        _require_uuid("sprint_id", sprint_id)
        return await _get_sprint_scope_changes(client, sprint_id)

    @tool()
    async def get_changeset(project_id: str) -> dict[str, Any]:
        """The open baseline changeset: structural changes since the baseline, and why.

        Each entry carries ``kind`` (add/move/delete), ``reason_state``
        (``unreasoned`` blocks taking a new baseline), its author, and the finish
        before and after. Finish figures carry ``_provenance``; read them and do not
        re-derive them. Read-only.

        Cite tasks by ``task_qualified_ids`` (``PLAT-T-10``), in ``task_ids`` order.

        Args:
            project_id: The project's UUID.
        """
        _require_uuid("project_id", project_id)
        return await _get_changeset(client, project_id)

    @tool()
    async def list_baseline_decisions(project_id: str) -> dict[str, Any]:
        """The baseline decision trail: each new baseline taken, or baseline kept.

        ``taken`` rows carry a reason code and reason; ``kept`` rows an optional
        note. Append-only. ``{items, total_count}`` envelope. Read-only.

        Args:
            project_id: The project's UUID.
        """
        _require_uuid("project_id", project_id)
        return await _list_baseline_decisions(client, project_id)

    @tool()
    async def list_project_decisions(
        project_id: str, sprint_id: str | None = None, limit: int = _DECISION_DEFAULT
    ) -> dict[str, Any]:
        """The team's decision log: what was decided on this project, by whom, and why.

        Answers "why did we drop that story?" or "why did this slip?". Each item is one
        decision: ``body`` is the reasoning as its ``author`` wrote it, with
        ``created_at``, the ``task`` it is about and that task's current ``sprint``
        (absent for backlog work). Reasons given for moving committed work past a
        sprint's end, or for accepting or rejecting a scope change, are recorded here
        too. Newest sprint first, then newest decision; backlog decisions come last.

        Not here: why the baseline changed (``list_baseline_decisions``), changes made
        or proposed without a reason (``get_sprint_scope_changes``), and retrospective
        action items. An empty list means nothing was recorded, not that nothing was
        decided.

        ``truncated: true`` means the log holds more (``total_count``) than were
        returned; narrow by ``sprint_id``. ``body_truncated: true`` marks a text cut
        short. The team decides who may read its log, so HTTP 403 means this token's
        owner may not, and says nothing about what the log holds. Read-only.

        Cite an item's task by ``task.qualified_id`` (``PLAT-T-10``).

        Args:
            project_id: The project's UUID.
            sprint_id: Only decisions on tasks now in this sprint. Default: all.
            limit: How many to return, 1 to 50. Default 20.
        """
        _require_uuid("project_id", project_id)
        if sprint_id is not None:
            _require_uuid("sprint_id", sprint_id)
        if not 1 <= limit <= _DECISION_MAX:
            raise ToolError(f"limit must be between 1 and {_DECISION_MAX}.")
        return await _list_project_decisions(client, project_id, sprint_id=sprint_id, limit=limit)

    @tool()
    async def list_phases(project_id: str) -> dict[str, Any]:
        """The project's phases — its root-level WBS tasks — with task counts.

        Returns an ``{items, total_count}`` envelope (``truncated: true`` when
        more rows exist than returned). Read-only.

        Cite a phase by ``qualified_id`` (``PLAT-T-10``).

        Args:
            project_id: The project's UUID.
        """
        _require_uuid("project_id", project_id)
        return await _list_phases(client, project_id)

    @tool()
    async def list_calendars() -> dict[str, Any]:
        """The workspace's working-time calendars and their non-working exceptions.

        Calendars are a workspace-level library shared by every project. Returns an
        ``{items, total_count}`` envelope (``truncated: true`` when more rows exist
        than returned). Read-only.
        """
        return await _list_calendars(client)

    @tool()
    async def get_release_forecast(project_id: str) -> dict[str, Any]:
        """P50/P80 delivery forecast for clearing a project's committed backlog.

        Runs off the team's velocity Monte Carlo: returns the P50 and P80 number
        of sprints — and the calendar dates — to finish the remaining committed
        backlog, plus the P95 date and the remaining point/count totals. Always a
        range, never a single date. Returns a ``warming_up`` shape (null figures)
        when there is not yet enough velocity history, or when you are below the
        project's velocity audience.

        Read-only: the forecast is computed on read and never persists anything.

        Args:
            project_id: The project's UUID.
        """
        _require_uuid("project_id", project_id)
        return await _get_release_forecast(client, project_id)

    @tool()
    async def list_sprints(project_id: str) -> dict[str, Any]:
        """The project's sprints (health bands and aggregates only).

        Returns an ``{items, total_count}`` envelope (``truncated: true`` when
        more rows exist than returned).

        Cite the target milestone and its predecessors by the ``qualified_id`` fields
        on ``target_milestone_detail``.
        A milestone ``forecast`` is a P50 to P80 band: give both dates with ``confidence``
        (not a probability), say when ``is_stale``, and give ``reason`` when not computed.

        Args:
            project_id: The project's UUID.
        """
        _require_uuid("project_id", project_id)
        return await _list_sprints(client, project_id)

    @tool()
    async def get_sprint(sprint_id: str) -> dict[str, Any]:
        """One sprint with its project's health band (aggregates only).

        Cite the target milestone and its predecessors by the ``qualified_id`` fields
        on ``target_milestone_detail``.
        A milestone ``forecast`` is a P50 to P80 band: give both dates with ``confidence``
        (not a probability), say when ``is_stale``, and give ``reason`` when not computed.

        Args:
            sprint_id: The sprint's UUID.
        """
        _require_uuid("sprint_id", sprint_id)
        return await _get_sprint(client, sprint_id)

    @tool()
    async def get_sprint_velocity(project_id: str) -> dict[str, Any]:
        """The team's sprint velocity trend: last closed sprints plus the forecast range.

        Returns up to the last 8 closed sprints, oldest first, each with its
        ``committed_points`` / ``completed_points`` (and task counts) and the change
        against the prior sprint, plus ``rolling_avg_points`` and the
        ``forecast_range_low`` / ``forecast_range_high`` band (average plus or minus
        one standard deviation). Sprints the team flagged ``exclude_from_velocity``
        are listed but left out of every statistic.

        Velocity belongs to the team. If your token's owner is outside the team's
        velocity audience (a project Admin or Owner is, until the team shares it
        upward), the answer carries ``velocity_suppressed: true`` and no series or
        point figures. That is a normal answer, not a failure: say the team keeps
        velocity private, and do not rebuild it from other tools' sprint figures.
        Null and empty fields are omitted. Carries a ``_provenance`` stamp.

        Args:
            project_id: The project's UUID.
        """
        _require_uuid("project_id", project_id)
        return await _get_sprint_velocity(client, project_id)

    @tool()
    async def get_sprint_burndown(sprint_id: str) -> dict[str, Any]:
        """One sprint's burndown: the daily burn series and the pace verdict.

        Returns the sprint, its daily ``snapshots`` (remaining and completed points
        and task counts, scope changes), and the server's pace verdict:
        ``burn_status`` with its reason, ``trend_points`` and
        ``projected_finish_date``. ``as_of`` is when the pace was computed. Read the
        verdict as given rather than re-deriving it from the series.

        Cite the sprint's target milestone by ``sprint.target_milestone_detail.qualified_id``.
        A milestone ``forecast`` is a P50 to P80 band: give both dates with ``confidence``
        (not a probability), say when ``is_stale``, and give ``reason`` when not computed.

        Args:
            sprint_id: The sprint's UUID.
        """
        _require_uuid("sprint_id", sprint_id)
        return await _get_sprint_burndown(client, sprint_id)

    @tool()
    async def get_sprint_close_request(sprint_id: str) -> dict[str, Any]:
        """Why a sprint that was asked to close is still open.

        Closing a sprint is asynchronous, so ``get_sprint`` showing ``ACTIVE``
        is ambiguous on its own: the close may still be running, or it may have
        been abandoned and the sprint left open permanently. This resolves that
        — ``terminal`` is the field to branch on, not ``status``, because a
        FAILED attempt with a retry still scheduled is one the server will run
        again. ``failure_reason`` names the cause. Returns nothing (404) if no
        close was ever requested for this sprint.

        An ``mcp:read`` token never receives the raw exception text in
        ``error_message`` — the field carries a summary sentence instead,
        because a database or broker failure puts internal hostnames and SQL
        fragments in the original. (A ``legacy:full`` personal token is not
        treated as an agent and will still see it; see #2938.)
        ``failure_reason`` is the machine-readable cause and is served to every
        caller, but only once the close has actually failed — it is absent
        while a close is pending, in flight, or completed.

        Cite carry-over warning tasks by ``task_qualified_id`` (``PLAT-T-10``).

        Args:
            sprint_id: The sprint's UUID.
        """
        _require_uuid("sprint_id", sprint_id)
        return await _get_sprint_close_request(client, sprint_id)

    @tool()
    async def list_my_work() -> dict[str, Any]:
        """Your assigned tasks across every project you belong to (``My Work``).

        Returns an ``{items, total_count}`` envelope (``truncated: true`` when
        more rows exist than returned).

        Cite tasks by ``qualified_id`` (``PLAT-T-10``).
        """
        return await _list_my_work(client)

    @tool()
    async def list_my_assets(
        kind: str | None = None,
        provider: str | None = None,
        label: str | None = None,
        program_id: str | None = None,
        q: str | None = None,
        cursor: str | None = None,
        page_size: int | None = None,
    ) -> dict[str, Any]:
        """The files and links on your assigned tasks across every project (``My Assets``).

        Answers "which PRs and docs are on my tasks?". Only your own tasks: there is
        no way to ask about another person. Newest first. File contents are not
        returned. ``url`` is the address of a link or external file, written by a
        project member. ``download_url`` (stored files only) is an API path for the
        web app; a read-only token cannot open it. Null and empty fields are omitted.

        Returns ``{items}``, with no total count. When more exist the result carries
        ``truncated: true`` and ``next_cursor``: call again with that ``cursor`` and
        the same filters, and do not report the list as complete until neither is
        returned.

        Cite an item's task by ``task.name``.

        Args:
            kind: ``file`` or ``link``. Default: both.
            provider: Only links from this provider (excludes files).
            label: Only links carrying this exact label (excludes files).
            program_id: Only one program's projects (UUID).
            q: Case-insensitive text matched against title and URL, at most 100
                characters.
            cursor: ``next_cursor`` from the previous result, unchanged.
            page_size: Rows per page, 1 to 100. Default 50.
        """
        if kind is not None and kind not in _ASSET_KINDS:
            raise ToolError("kind must be 'file' or 'link'.")
        if program_id is not None:
            _require_uuid("program_id", program_id)
        if page_size is not None and not 1 <= page_size <= _ASSET_MAX_PAGE_SIZE:
            raise ToolError(f"page_size must be between 1 and {_ASSET_MAX_PAGE_SIZE}.")
        # The server reads a blank value as "not given", which would widen the
        # answer (a blank label or provider would bring files back) or, for
        # cursor, restart at the first page. Omitting the argument says that.
        _refuse_blank(q=q, label=label, provider=provider, cursor=cursor)
        if q is not None and len(q.strip()) > _ASSET_MAX_Q_LEN:
            raise ToolError(f"q must be {_ASSET_MAX_Q_LEN} characters or fewer.")
        return await _list_my_assets(
            client,
            kind=kind,
            provider=provider,
            label=label,
            program_id=program_id,
            q=q,
            cursor=cursor,
            page_size=page_size,
        )

    @tool()
    async def list_my_time_entries(
        start: str | None = None, end: str | None = None
    ) -> dict[str, Any]:
        """Your own logged time, and whether you have submitted the week.

        Answers "what did I log this week, and have I submitted it?". Only your own
        time: there is no way to ask about another person. All amounts are **minutes**.

        ``totals`` are the server's; quote them rather than adding up ``items``.
        ``week_minutes`` covers the whole range asked for, whatever its length.
        ``minutes_by_day`` is keyed by date and ``minutes_by_cell`` by
        ``<task id>|<date>``, with nothing before the ``|`` for time with no task and
        ``jira:<issue key>`` there for Jira time that matches no task.
        ``submission.status`` is ``draft``, ``submitted``, ``approved`` or ``returned``,
        and describes only the week starting ``submission.week_start`` (the one
        containing ``start``). Ask one week at a time to check several.

        Totals include time the person had read from Jira. Those ``items`` carry
        ``source: jira``, ``read_only: true`` and the issue in their own ``external``,
        without its title (``title_withheld: true``), because other people wrote it.
        Before quoting a total, check the top-level ``external``: ``status`` other than
        ``ok``, or ``skipped_issues`` above 0, means Jira time may be missing; ``as_of``
        is how old it is (null: never read); ``enabled: false`` means reading is off and
        only submitted or approved weeks keep Jira rows; ``changed_since_submit`` means
        Jira no longer matches what was submitted. ``double_counted`` lists tasks and days
        with time both here and in Jira. Both are in the totals, so say it may be one
        session counted twice. Neither key is there if Jira time was never read.

        Paid time off, admin and training have no project. Their hours are here but
        their notes are not, not even once such an entry became task work:
        ``note_withheld: true`` says one exists. A returned week's
        reason is left out the same way (``return_reason_withheld``); the person can
        read both on their timesheet. Time on a project closed to agents is missing from
        the items and the totals, and the result does not say so.

        ``truncated: true`` means the range holds more entries (``total_count``) than
        were returned. ``minutes_by_cell`` is then partial too; the other totals are
        complete. Ask for a shorter range to see the rest.

        An entry with ``edited_at`` was changed after it was logged, and ``original`` is
        what it first said; ``list_my_time_entry_changes`` has every step between.

        Cite an entry's task by ``task_qualified_id`` (``PLAT-T-10``). A server from
        before this tool refuses it with HTTP 401 although the token is valid.

        Args:
            start: First day, ``YYYY-MM-DD``. Give both or neither; default: the
                current week, Monday to Sunday.
            end: Last day, inclusive.
        """
        _require_date_range(start, end)
        return await _list_my_time_entries(client, start=start, end=end)

    @tool()
    async def list_my_time_entry_changes(
        start: str | None = None, end: str | None = None, entry: str | None = None
    ) -> dict[str, Any]:
        """What you changed or deleted in your own logged time, newest first.

        Answers "what did this entry say before I edited it?" and "what did I change last
        week?". Only your own entries: there is no way to ask about another person, and an
        ``entry`` that is not yours gives an empty list.

        Each item has ``kind`` (``edited`` or ``deleted``; treat any other value as a
        change you do not know), ``at``, and the entry ``old`` and ``new``: ``minutes``,
        ``entry_date``, ``note``, ``category``. ``new`` is absent for a deletion.
        ``written_by`` is ``person``, ``token`` or ``system``. ``after_first_submit: true``
        means the change came after that week was first submitted, which is when the
        person's reviewer can see it.

        A date range matches a change when the entry's date before **or** after it is in
        the range, not by when the change was made.

        ``note_withheld: true`` means both notes were left out because the entry is, or
        once was, paid time off, admin or training; it does not say whether there was a
        note. Changes on a project closed to agents are missing and the result does not say
        so. Nor does it ever name the token that made a change.

        ``truncated: true`` means there are more changes (``total_count``) than were
        returned. Ask for a shorter range.

        Args:
            start: First day, ``YYYY-MM-DD``. Give both or neither; default: the
                current week, Monday to Sunday.
            end: Last day, inclusive, at most 92 days in all.
            entry: The id of one entry (``id`` from ``list_my_time_entries``), for all of
                its changes even if it was deleted. Not together with a date range.
        """
        if entry is not None:
            if start is not None or end is not None:
                raise ToolError("Give entry or a date range, not both.")
            _require_uuid("entry", entry)
        _require_date_range(start, end)
        return await _list_my_time_entry_changes(client, start=start, end=end, entry=entry)

    @tool()
    async def list_programs() -> dict[str, Any]:
        """List every program you can read, each with your role (``caller_role``).

        Returns an ``{items, total_count}`` envelope (``truncated: true`` when
        more programs exist than returned).
        """
        return await _list_programs(client)

    @tool()
    async def get_program_health(program_id: str) -> dict[str, Any]:
        """Rollup health for one program (single-program; cross-program is Enterprise).

        The rollup carries the cost KPIs (``cost_variance``, ``budget_utilization``).
        A caller below program Admin sees each as ``{"available": false, "reason":
        "cost_restricted"}``, not a top-level flag, and never a cost value. Otherwise
        either is unavailable with ``no_budget`` or ``missing_rates`` when any project
        lacks a budget or a rate (``projects_without_budget`` / ``missing_rate_count``
        say how many). ``cost_variance`` leaves out projects with no planned duration
        (not yet scheduled, so no earned value) and counts them in
        ``projects_without_planned_duration``; quote that count with the total. It is
        unavailable with ``no_planned_duration`` only when every project is in that state.

        Cite ``next_milestone`` by its ``qualified_id`` (``PLAT-T-10``).

        Args:
            program_id: The program's UUID.
        """
        _require_uuid("program_id", program_id)
        return await _get_program_health(client, program_id)

    @tool()
    async def list_status_updates(
        project_id: str, limit: int = _STATUS_UPDATE_DEFAULT
    ) -> dict[str, Any]:
        """A project's posted status updates, newest first: the PM's own reports.

        Each update has the project manager's call (``rag``: green, amber or red), their
        ``narrative``, ``author_name`` and ``posted_at``, and ``computed_health``, the
        plan's own band when it was posted. The call is a person's opinion and may
        disagree with ``computed_health``: report both, and attribute the call to its
        author rather than to TruePPM.

        ``snapshot`` holds the facts the server froze at posting (P50, P80, CPM finish,
        milestones, risks, decisions), each figure with its ``as_of`` and ``definition``.
        ``snapshot.phases`` lists the root-level phases with their dates, the baseline's
        dates and ``variance_days`` (signed working days, positive is later;
        ``variance_reason`` says why there is none). An update posted before phases were
        recorded has no ``phases`` key, and the baseline fields are absent if you may not
        read baselines. ``phases_truncated: true`` means only the first 50 were kept.
        ``snapshot.slip_unit`` (``working_days`` or ``calendar_days``; absent means
        calendar days) is the unit of the headline (``baseline_finish_variance_days``) and
        milestone ``variance_days`` and of their ``live_diff`` values.
        They describe the plan then, not now; ``live_diff`` lists only the figures that
        have moved since, with today's value. A figure with no ``value`` has a ``reason``.
        ``decisions_withheld: true`` means decisions exist that you may not read, not that
        there are none. ``snapshot_verified: false`` means the stored record was altered
        after posting: say so and do not rely on it.

        Returns an ``{items, total_count}`` envelope; ``truncated: true`` is added when
        older updates exist. Read-only: an agent can never post an update.

        Args:
            project_id: The project's UUID.
            limit: How many of the latest updates to return, 1 to 20 (default 5).
        """
        _require_uuid("project_id", project_id)
        if not 1 <= limit <= _STATUS_UPDATE_MAX:
            raise ToolError(f"limit must be from 1 to {_STATUS_UPDATE_MAX}.")
        return await _list_status_updates(client, project_id, limit)

    @tool()
    async def list_program_status_updates(program_id: str) -> dict[str, Any]:
        """The latest status update of every project in one program.

        One row per project: ``project_id``, ``project_name``, ``accessible`` and
        ``latest_update`` with the project manager's call (``rag``), the narrative's
        ``first_line``, ``computed_health``, ``author_name`` and ``posted_at``. For the
        full narrative and the frozen facts, call ``list_status_updates`` with the
        project's id.

        ``latest_update: null`` means the project has never posted one. ``accessible:
        false`` means you are not a member of that project, so whether it has an update
        is not shown: do not report it as having none.

        Args:
            program_id: The program's UUID.
        """
        _require_uuid("program_id", program_id)
        return await _list_program_status_updates(client, program_id)

    @tool()
    async def list_program_backlog(program_id: str) -> dict[str, Any]:
        """A program's backlog — its intake pool of items, ranked by priority.

        Read-only listing of the program's backlog items: title, type, status,
        story points, priority rank, and whether each has already been pulled
        into a project task. Single-program only; cross-program portfolio intake
        is Enterprise.

        Returns an ``{items, total_count}`` envelope (``truncated: true`` when
        more items exist than returned).

        Cite a pulled item's task by ``pulled_task_qualified_id`` (``PLAT-T-10``).
        It and the other ``pulled_task*`` fields are null when you have no access to
        the project the item was pulled into; ``status`` still reads ``pulled``.

        Args:
            program_id: The program's UUID.
        """
        _require_uuid("program_id", program_id)
        return await _list_program_backlog(client, program_id)

    @tool()
    async def resolve_reference(ref: str, kind: str = "project") -> dict[str, Any]:
        """Look up a human-readable key or citation and get the UUIDs to call other tools with.

        Use this when a person (or a document) names something by key rather than
        UUID: a project key ``PLAT``, a task ``PLAT-T-10``, a sprint ``PLAT-SP-3``,
        a risk ``PLAT-R-7``, or a program key such as ``atlas-platform-launch``.
        Pass the string exactly as written — do not split it yourself. A key that
        was renamed still resolves, and ``canonical_ref`` gives the current form;
        cite that one from then on.

        Returns ``found: true`` with ``type`` (project, program, task, sprint or
        risk), ``id``, ``project_id``, ``program_id``, ``key`` and
        ``canonical_ref``, plus ``see_also`` naming the tool that reads it. Returns
        ``found: false`` when nothing matches. Lookup covers only projects you are
        a member of (for a program key, programs you are a member of), so a
        workspace-visible project that ``list_projects`` shows you without a
        ``caller_role`` is not found here. The answer is the same for "does not
        exist" and "not a member", so do not guess which.

        When you cite a task, sprint or risk in an answer and the payload carries its
        ``qualified_id`` field (``PLAT-T-10``), use that, not its UUID: a person can
        read it, search for it, and paste it back here.

        Args:
            ref: The key or reference, e.g. ``PLAT-T-10``. Letters, digits and
                hyphens only (a UUID is accepted too).
            kind: ``project`` (default: project keys and task/sprint/risk
                references) or ``program`` (program keys).
        """
        if not isinstance(ref, str) or _REF_ARG_RE.fullmatch(ref) is None:
            raise ToolError(
                "ref must be a key or reference such as PLAT or PLAT-T-10 "
                "(letters, digits and hyphens, at most 128 characters)."
            )
        if kind not in _REF_KINDS:
            raise ToolError("kind must be 'project' or 'program'.")
        return await _resolve_reference(client, ref, kind)

    @tool()
    async def whoami() -> dict[str, Any]:
        """The identity behind your token — a quick connection check."""
        return await _whoami(client)
