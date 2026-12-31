"""Agent-action recording service (ADR-0112 RC1, #1805).

``record_agent_action`` is the single writer of the hash chain. It allocates the next
per-instance ``sequence``, links to the predecessor's ``record_hash``, writes the
append-only ``AgentAction`` row, and advances the chain head — all under one
``select_for_update`` on the singleton ``AgentActionChainHead`` so two concurrent
callers cannot interleave the chain (ADR-0112's mechanism (a): the lock also protects
the hash linkage, which a bare DB sequence would not). The ``agent_action_recorded``
signal is dispatched in ``on_commit`` so it fires only once the row and its link are
durable.

The write is **fail-closed**: it runs inside the request's atomic block, so if the
append fails the whole request rolls back rather than serving an un-audited read — an
audit substrate must never return a read it could not record.
"""

from __future__ import annotations

import hashlib
import ipaddress
import json
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import TYPE_CHECKING, Any

from django.db import connection, transaction
from django.db.models import Count
from django.utils import timezone
from psycopg import sql

from trueppm_api.apps.agents.canonical import canonical_fields, compute_record_hash
from trueppm_api.apps.agents.models import (
    SAMPLE_SUMMARY_PREFIX,
    SAMPLE_TOKEN_PREFIX,
    AgentAction,
    AgentActionChainHead,
    AgentActionCheckpoint,
    AgentActionRefusalDetail,
    AgentActionVerdict,
    AgentActorKind,
)
from trueppm_api.apps.agents.signals import agent_action_prune_requested, agent_action_recorded
from trueppm_api.core.extension_signals import dispatch_extension_signal
from trueppm_api.core.request_secrets import redact_secret_fields

if TYPE_CHECKING:
    from collections.abc import Iterable
    from datetime import datetime

    from rest_framework.request import Request

    from trueppm_api.apps.projects.models import ProjectApiToken


def _safe_ip(value: str | None) -> str | None:
    """Return ``value`` only if it parses as a valid IP address, else ``None``.

    Guards the fail-closed save: a forgeable ``X-Forwarded-For`` (which may carry a
    hostname or garbage) must never raise on ``GenericIPAddressField`` and turn a valid
    read into a 500.
    """

    if not value:
        return None
    try:
        ipaddress.ip_address(value)
    except ValueError:
        return None
    return value


def engine_version() -> str:
    """The trueppm-scheduler version at decision time — the answer-stamp engine anchor.

    Resolved from the installed package metadata (never drifts from the wheel). Falls
    back to ``"unknown"`` so a metadata hiccup can never break the audited request.
    """

    try:
        from trueppm_scheduler import __version__

        return str(__version__)
    except Exception:
        return "unknown"


def hash_request_payload(request: Request) -> str:
    """sha256 over the canonicalized request payload — the per-request reproducibility hash.

    Hashes the method, path, sorted query parameters, and the request body when present
    (a read usually has none). Never includes headers, so no token material is hashed.

    Total by construction, and that has to be enforced rather than assumed. A malformed
    body is hashed as its raw bytes. Reading ``request.body`` *after* something has
    consumed the stream — which every DRF view that touches ``request.data`` on a
    POST/PATCH has done by the time an audit runs — raises ``RawPostDataException``, and
    ``getattr(..., default)`` does not swallow it (the default only covers
    ``AttributeError``). Such a body is recorded as unavailable rather than raised: this
    function runs on the audit path, where raising converts a clean refusal into a 500
    (#3017).
    """

    parts: dict[str, Any] = {
        "method": request.method,
        "path": request.path,
        "query": sorted(request.GET.items()),
    }
    try:
        body = getattr(request, "body", b"") or b""
    except Exception:
        parts["body_sha256"] = "unavailable"
        body = b""
    if body:
        # The chain is immutable: a passphrase in the body must never be hashed into
        # it (#2400), so secret fields are removed first.
        body = redact_secret_fields(body, request.META.get("CONTENT_TYPE", ""))
        parts["body_sha256"] = hashlib.sha256(body).hexdigest()
    canonical = json.dumps(parts, sort_keys=True, separators=(",", ":"), default=str)
    return hashlib.sha256(canonical.encode()).hexdigest()


def _attribution(
    actor_token: ProjectApiToken | None, summary: str, *, sample: bool
) -> tuple[str, str]:
    """Return the hashed ``(actor_token_prefix, summary)`` pair for a new chain row.

    A sample row replaces both with the demo markers, because the marker has to live
    in hashed fields (see :func:`record_agent_action`).
    """
    if sample:
        return SAMPLE_TOKEN_PREFIX, f"{SAMPLE_SUMMARY_PREFIX}{summary or ''}"
    return (actor_token.token_prefix if actor_token is not None else ""), summary


def _record_refusal_detail(
    entry: AgentAction,
    verdict: str,
    refusal_constraint: str,
    projected_impact: dict[str, Any] | None,
) -> None:
    """Create the non-hashed refusal side-car for a refusal that names a constraint."""
    if verdict == AgentActionVerdict.REFUSED and refusal_constraint:
        AgentActionRefusalDetail.objects.create(
            action=entry,
            constraint=refusal_constraint,
            projected_impact=projected_impact or {},
        )


#: The ``AgentAction`` foreign keys whose referenced row is locked before the chain head.
_CHAIN_REFERENCED_FKS = ("project", "actor_token", "principal")


def settle_deferred_constraints() -> None:
    """Run this transaction's pending deferred constraint checks now.

    **Lock order (ADR-0902, #4193 addendum): every row lock first, chain head last.**
    Every foreign key Django creates is ``DEFERRABLE INITIALLY DEFERRED``, so a row a
    view inserted (a dependency, a comment, a time entry) has its parent checked, and
    locked ``FOR KEY SHARE``, only at ``COMMIT``. A token write appends its chain row
    after the view and holds the chain head until that ``COMMIT``, so without this the
    parent's key-share lock would be requested while holding the head. A concurrent
    transaction that locked the same parent ``FOR UPDATE`` and then appended would wait
    on the head while the write waited on the parent: a deadlock. Task locks no longer
    take that mode by default (``TaskQuerySet.select_for_update``), but a delete, a
    ``no_key=False`` lock and the lockers of other parents do. And a long transaction
    holding the row would park the write at ``COMMIT`` with the head in hand, stalling
    every other append behind it.

    Settling here, before the head is taken, makes the write wait for those rows while
    it holds nothing another appender needs. ``SET CONSTRAINTS ALL IMMEDIATE`` runs
    every queued check; ``ALL DEFERRED`` then restores deferral (the same pair as
    Django's ``check_constraints``). It is safe inside a savepoint: if the savepoint
    rolls back, PostgreSQL re-queues the checks it ran.

    **Call it only where nothing but the append follows in the transaction** (the
    token-write choke point, the MCP mixin's inline append on an unsafe request, the tail
    of ``revoke_api_tokens``). It is deliberately not
    part of :func:`record_agent_action`: a caller that appends in the middle of its
    transaction may still be passing through a state its deferred constraints exist to
    allow (the WBS renumbering in ``task_bulk``), and settling there would fail a write
    that is consistent by ``COMMIT``. At the end of the transaction a violation raised
    here is the one ``COMMIT`` would have raised.
    """
    if connection.vendor != "postgresql":
        return
    with connection.cursor() as cursor:
        cursor.execute("SET CONSTRAINTS ALL IMMEDIATE")
        cursor.execute("SET CONSTRAINTS ALL DEFERRED")


def lock_chain_references(
    *,
    projects: Iterable[Any] = (),
    tokens: Iterable[Any] = (),
    principals: Iterable[Any] = (),
) -> None:
    """Take ``FOR KEY SHARE`` on every row that chain rows about to be appended reference.

    **Lock order (ADR-0902, #4193 addendum): referenced rows first, chain head second.**
    The row's foreign keys are ``DEFERRABLE INITIALLY DEFERRED``, so PostgreSQL checks
    them, and takes ``FOR KEY SHARE`` on the referenced project, token and user, only at
    ``COMMIT`` — after this transaction has held the chain head for its whole remaining
    life. A concurrent transaction that locks the same project or token ``FOR UPDATE``
    (baseline capture, sprint cadence, member changes, a token revoke) and then appends
    to the chain would wait on our chain head while we wait on its row at ``COMMIT``: a
    deadlock. Taking the key-share locks here, before the chain head, puts the wait
    ahead of the head, so the second transaction waits on the row before it holds
    anything the first one needs.

    :func:`record_agent_action` calls this for the one row it appends. **A caller that
    appends several rows in one transaction must call it once, with the ids of every
    row, before its first append** (the account-wide token sweep, ``revoke_api_tokens``):
    from the second row on, the per-row call runs with the chain head already held,
    which is the order this function exists to prevent. ``principals`` takes any user
    id the transaction's own inserts reference, so a caller can pass the acting user of
    a side audit row as well.

    ``FOR KEY SHARE`` is the lock the deferred check takes anyway, so this adds no new
    conflict; it only moves the wait ahead of the chain head. It does not conflict with
    a plain ``UPDATE`` of non-key columns (``FOR NO KEY UPDATE``). Django's
    ``select_for_update`` cannot express it, hence the raw statement. Ids are locked in
    a stable order per table; ``None`` and duplicates are skipped.
    """
    wanted = {"project": projects, "actor_token": tokens, "principal": principals}
    with connection.cursor() as cursor:
        for name in _CHAIN_REFERENCED_FKS:
            ids = sorted({value for value in wanted[name] if value is not None}, key=str)
            if not ids:
                continue
            field = AgentAction._meta.get_field(name)
            related = field.related_model._meta  # type: ignore[union-attr]
            # Identifiers are composed by the driver, never by string formatting, so the
            # statement carries no interpolated text; the id is a bound parameter.
            statement = sql.SQL("SELECT 1 FROM {} WHERE {} = %s FOR KEY SHARE").format(
                sql.Identifier(related.db_table), sql.Identifier(str(related.pk.column))
            )
            for value in ids:
                # False positive: the rule flags any composed statement. This one is
                # psycopg-quoted model metadata with the id bound.
                # nosemgrep: sqlalchemy-execute-raw-query
                cursor.execute(statement, [value])


def _lock_referenced_rows(**ids: Any) -> None:
    """Lock the rows one new ``AgentAction`` references. See :func:`lock_chain_references`."""
    lock_chain_references(
        projects=[ids.get("project")],
        tokens=[ids.get("actor_token")],
        principals=[ids.get("principal")],
    )


def record_agent_action(
    *,
    actor_kind: str = AgentActorKind.MCP_TOKEN,
    actor_token: ProjectApiToken | None,
    principal: Any | None,
    action: str,
    method: str,
    capability_used: str,
    verdict: str,
    payload_hash: str,
    refusal_reason: str = "",
    refusal_constraint: str = "",
    projected_impact: dict[str, Any] | None = None,
    object_type: str = "",
    object_id: str = "",
    project_id: Any | None = None,
    summary: str = "",
    source_ip: str | None = None,
    engine_version_str: str | None = None,
    occurred_at: datetime | None = None,
    sample: bool = False,
) -> AgentAction:
    """Append one hash-chained ``AgentAction`` row and advance the chain head.

    ``sample=True`` is for the bundled-sample loader only (#3603). The row still
    goes through the real chain — the agent-oversight panel reads nothing else —
    but is marked as demo data in **hashed** fields: ``actor_token_prefix`` is
    :data:`SAMPLE_TOKEN_PREFIX` and ``summary`` leads with
    :data:`SAMPLE_SUMMARY_PREFIX`. The marker must live in the hash because the
    row outlives its project (a sample reload SET_NULLs ``project``), and a marker
    anyone could strip would let fabricated history pass as evidence; stripping
    this one breaks ``audit_verify``. Sample rows also skip the
    ``agent_action_recorded`` extension signal, so nothing downstream notarizes
    them.

    Serializes on the singleton chain head so the ``sequence`` is gap-free and each row
    links to the true predecessor. Must be called inside a DB transaction (the request's
    ATOMIC_REQUESTS block, or an explicit ``transaction.atomic``); the ``on_commit``
    signal fires on the outermost commit.

    When ``verdict`` is a refusal and ``refusal_constraint`` is given, a non-hashed
    :class:`AgentActionRefusalDetail` side-car is created **in the same atomic block**
    (ADR-0421, #1850) so the constraint that fired and the projected impact commit
    together with the chain row — the two can never diverge. ``projected_impact`` is
    ``{}`` for the current MCP-scope/identity producers (no schedule impact); the 0.6
    gated-write producers populate it. The side-car is telemetry only; it is not part of
    the hashed record, so it never affects ``audit_verify``.
    """

    if verdict != AgentActionVerdict.REFUSED:
        # refusal_reason/constraint are meaningful only for a refusal; never persist a
        # dangling one (a non-refusal must not carry a refusal side-car either).
        refusal_reason = ""
        refusal_constraint = ""

    occurred = occurred_at or timezone.now()
    token_prefix, summary = _attribution(actor_token, summary, sample=sample)
    resolved_engine = engine_version_str or engine_version()
    # Sanitize the client IP: a spoofed/malformed X-Forwarded-For must not raise on the
    # GenericIPAddressField save and 500 an otherwise-valid (fail-closed) read.
    safe_ip = _safe_ip(source_ip)

    principal_id = getattr(principal, "pk", None)

    with transaction.atomic():
        # Referenced rows before the chain head — see ``lock_chain_references`` for the
        # deadlock this order prevents. A caller appending several rows has already
        # locked all of them; re-taking a lock this transaction holds never waits.
        _lock_referenced_rows(
            project=project_id,
            actor_token=getattr(actor_token, "pk", None),
            principal=principal_id,
        )
        # Lock the chain head for the duration of the append so the predecessor link and
        # the sequence allocation are atomic against any concurrent recorder. The lock is
        # held until the *outermost* transaction commits: for a token write that is the
        # request's own transaction (``write_audit``), so token-write commits serialize
        # instance-wide on this row.
        head = AgentActionChainHead.objects.select_for_update().get(pk=1)
        sequence = head.last_sequence + 1
        prev_hash = head.last_record_hash

        entry = AgentAction(
            schema_version=AgentAction._meta.get_field("schema_version").default,
            actor_kind=actor_kind,
            actor_token=actor_token,
            actor_token_prefix=token_prefix,
            principal=principal if principal_id else None,
            action=action,
            method=(method or "")[:8],
            object_type=object_type or "",
            object_id=str(object_id or "")[:64],
            project_id=project_id,
            capability_used=capability_used or "",
            verdict=verdict,
            refusal_reason=refusal_reason,
            payload_hash=payload_hash,
            engine_version=resolved_engine,
            sequence=sequence,
            prev_hash=prev_hash,
            summary=summary or "",
            source_ip=safe_ip,
            occurred_at=occurred,
        )
        entry.record_hash = compute_record_hash(prev_hash, canonical_fields(entry))
        entry.save(force_insert=True)

        head.last_sequence = sequence
        head.last_record_hash = entry.record_hash
        head.save(update_fields=["last_sequence", "last_record_hash", "updated_at"])

        # Non-hashed telemetry side-car (ADR-0421): same atomic block as the chain
        # append so the detail and its row commit or roll back together. Only for a
        # refusal that names a constraint — an allowed read never carries one.
        _record_refusal_detail(entry, verdict, refusal_constraint, projected_impact)

    if not sample:
        transaction.on_commit(
            lambda: dispatch_extension_signal(
                agent_action_recorded,
                sender=AgentAction,
                action=entry,
                action_id=str(entry.pk),
            )
        )
    return entry


@dataclass(frozen=True)
class PruneResult:
    """Outcome of a :func:`prune_agent_actions` call (dry-run or committed).

    ``eligible`` is the number of rows the window selects; ``deleted`` is how many were
    actually removed (0 on a dry-run). ``cutoff_sequence`` / ``cutoff_hash`` are the
    prune floor — the highest sequence removed and its ``record_hash`` (the anchor a
    ``checkpoint`` re-seeds ``audit_verify`` from). All ``None`` when nothing was eligible.
    """

    eligible: int
    deleted: int
    committed: bool
    cutoff_sequence: int | None
    cutoff_hash: str | None
    first_retained_sequence: int | None
    checkpoint_id: str | None


def _resolve_cutoff(
    head: AgentActionChainHead,
    *,
    before: datetime | None,
    keep_days: int | None,
    keep_last: int | None,
) -> int:
    """Resolve a window into a **prefix** cutoff sequence (delete rows ``<=`` the result).

    Count-based (``keep_last``) keeps the newest K by sequence. Age-based
    (``before`` / ``keep_days``) deletes the longest contiguous prefix whose rows are
    **all** older than the cutoff — it stops at the first (lowest-sequence) row that is not
    old enough, so a row younger than the cutoff is never deleted and the surviving chain
    can never gain a mid-chain gap even if ``occurred_at`` is slightly out of sequence order.
    """

    if keep_last is not None:
        # Newest K rows by sequence survive; everything at or below the floor is pruned.
        return head.last_sequence - keep_last

    cutoff_at = timezone.now() - timedelta(days=keep_days) if keep_days is not None else before
    first_not_old = (
        AgentAction.objects.filter(occurred_at__gte=cutoff_at).order_by("sequence").first()
    )
    if first_not_old is None:
        # Every row is older than the cutoff — the prefix is the whole chain.
        return head.last_sequence
    return first_not_old.sequence - 1


def prune_agent_actions(
    *,
    before: datetime | None = None,
    keep_days: int | None = None,
    keep_last: int | None = None,
    through_sequence: int | None = None,
    commit: bool = False,
    actor: Any | None = None,
) -> PruneResult:
    """Chain-aware prune of the oldest ``AgentAction`` rows (ADR-0361, OSS admin-triggered).

    Deletes a contiguous **prefix** (lowest sequences) selected by exactly one window and,
    when it actually removes rows, writes an immutable :class:`AgentActionCheckpoint` so
    ``audit_verify`` re-anchors from the last-deleted row's ``record_hash`` instead of
    genesis. Runs under the chain-head ``select_for_update`` so it serializes against
    ``record_agent_action`` and concurrent prunes. With ``commit=False`` (the default) it is
    a dry-run: it reports the eligible count and resulting anchor without deleting or
    checkpointing. A receiver of ``agent_action_prune_requested`` may raise to veto the whole
    prune (the Enterprise legal-hold seam) — fail-closed inside the atomic block.

    ``through_sequence`` pins the cutoff to an explicit sequence instead of resolving a
    window. The command uses it to commit exactly the prefix it previewed, so rows appended
    between the dry-run and the ``--commit`` cannot enlarge a relative (``keep_last`` /
    ``keep_days``) cutoff and delete more than the operator confirmed.
    """

    given = [v for v in (before, keep_days, keep_last, through_sequence) if v is not None]
    if len(given) != 1:
        raise ValueError("Provide exactly one of before, keep_days, keep_last, through_sequence.")
    if keep_last is not None and keep_last < 0:
        raise ValueError("keep_last must be non-negative.")
    if keep_days is not None and keep_days < 0:
        raise ValueError("keep_days must be non-negative.")

    with transaction.atomic():
        # Row locks before the chain head, as for an append: the checkpoint written
        # below references the acting user, and its deferred foreign key would otherwise
        # take that key-share lock at COMMIT, with the head held.
        lock_chain_references(principals=[getattr(actor, "pk", None)])
        # Same lock the writer takes: serializes prune vs. append and prune vs. prune, and
        # keeps the rows at/below the cutoff stable (appends only add rows above the head).
        head = AgentActionChainHead.objects.select_for_update().get(pk=1)
        cutoff_sequence = (
            through_sequence
            if through_sequence is not None
            else _resolve_cutoff(head, before=before, keep_days=keep_days, keep_last=keep_last)
        )

        qs = AgentAction.objects.filter(sequence__lte=cutoff_sequence)
        eligible = qs.count()
        if eligible == 0:
            return PruneResult(0, 0, False, None, None, None, None)

        # The last-deleted row's record_hash is the anchor the surviving tail links to.
        cutoff_row = AgentAction.objects.get(sequence=cutoff_sequence)
        cutoff_hash = cutoff_row.record_hash
        first_retained = cutoff_sequence + 1

        if not commit:
            return PruneResult(
                eligible, 0, False, cutoff_sequence, cutoff_hash, first_retained, None
            )

        # Legal-hold veto point — a receiver raising here rolls back the whole prune.
        #
        # FAIL-CLOSED: `.send()` is correct here and must NOT become
        # dispatch_extension_signal / send_robust. Every other OSS→Enterprise
        # signal is robust so a third-party bug cannot break an OSS write path
        # (#2606); this one is the inverse — the raise IS the mechanism. Making
        # it robust would swallow a hold that failed to register and let the
        # prune delete records under legal hold, inverting the safety property.
        # scripts/check-extension-signals.sh recognizes the FAIL-CLOSED marker
        # above and allows this site; do not remove it.
        agent_action_prune_requested.send(
            sender=AgentAction,
            cutoff_sequence=cutoff_sequence,
            cutoff_at=timezone.now(),
            actor=actor,
        )

        deleted, _ = qs.delete()
        checkpoint = AgentActionCheckpoint.objects.create(
            pruned_through_sequence=cutoff_sequence,
            pruned_through_hash=cutoff_hash,
            first_retained_sequence=first_retained,
            pruned_count=deleted,
            pruned_by=actor if getattr(actor, "pk", None) else None,
            created_at=timezone.now(),
        )
        return PruneResult(
            eligible,
            deleted,
            True,
            cutoff_sequence,
            cutoff_hash,
            first_retained,
            str(checkpoint.id),
        )


@dataclass(frozen=True)
class ChainVerifyResult:
    """Outcome of :func:`verify_chain` — what ``audit_verify`` and the Agents page report.

    ``ok`` is False at the first break; ``break_sequence`` names the row and ``message``
    says which of the three checks failed. ``record_count`` counts the rows verified
    before the break (all of them when ``ok``). ``anchor`` is ``"genesis"`` or the prune
    checkpoint the walk re-seeded from (ADR-0361).
    """

    ok: bool
    record_count: int
    anchor: str
    break_sequence: int | None = None
    message: str = ""


def verify_chain() -> ChainVerifyResult:
    """Walk the whole chain in sequence order and recompute every link (ADR-0112).

    The single implementation behind ``manage.py audit_verify`` and the Agents page's
    "Action log verified" line (#4814), so the two can never disagree about a break.
    Streams with ``.iterator()`` so memory stays flat on a long chain.
    """

    checkpoint = AgentActionCheckpoint.objects.order_by("-pruned_through_sequence").first()
    if checkpoint is None:
        from trueppm_api.apps.agents.models import GENESIS_PREV_HASH

        expected_prev = GENESIS_PREV_HASH
        expected_sequence = 1
        anchor = "genesis"
    else:
        expected_prev = checkpoint.pruned_through_hash
        expected_sequence = checkpoint.first_retained_sequence
        anchor = f"checkpoint @seq {checkpoint.pruned_through_sequence}"

    count = 0
    for action in AgentAction.objects.order_by("sequence").iterator():
        problem = ""
        if action.sequence != expected_sequence:
            problem = f"expected sequence {expected_sequence} (gap or reorder)."
        elif action.prev_hash != expected_prev:
            problem = "prev_hash does not match the predecessor's record_hash."
        elif compute_record_hash(action.prev_hash, canonical_fields(action)) != action.record_hash:
            problem = "record_hash does not recompute — the row was altered."
        if problem:
            return ChainVerifyResult(
                ok=False,
                record_count=count,
                anchor=anchor,
                break_sequence=action.sequence,
                message=f"Chain break at sequence {action.sequence} ({action.id}): {problem}",
            )
        expected_prev = action.record_hash
        expected_sequence += 1
        count += 1
    return ChainVerifyResult(ok=True, record_count=count, anchor=anchor)


def count_refusals_since(since: datetime) -> int:
    """Token requests refused for ``capability_scope`` since ``since`` (ADR-1460)."""
    from trueppm_api.apps.agents.models import RefusalConstraint

    return AgentAction.objects.filter(
        verdict=AgentActionVerdict.REFUSED,
        refusal_detail__constraint=RefusalConstraint.CAPABILITY_SCOPE,
        occurred_at__gte=since,
    ).count()


def recent_refusals_by_constraint(window: timedelta) -> dict[str, int]:
    """Refused agent actions in the last ``window``, one entry per constraint code."""
    from trueppm_api.apps.agents.models import RefusalConstraint

    out = {value: 0 for value in RefusalConstraint.values}
    rows = (
        AgentAction.objects.filter(
            verdict=AgentActionVerdict.REFUSED,
            refusal_detail__isnull=False,
            occurred_at__gte=timezone.now() - window,
        )
        .values("refusal_detail__constraint")
        .annotate(total=Count("pk"))
    )
    for row in rows:
        out[row["refusal_detail__constraint"]] = row["total"]
    return out
