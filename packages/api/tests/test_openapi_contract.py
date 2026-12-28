"""Contract guards for the committed OpenAPI schema (issue #1329).

`docs/api/openapi.json` ships at 0.3 as the integrator contract. The CI
``api:schema-drift`` job proves the committed schema matches what the code
generates, but that alone does not stop someone from *removing* an
``@extend_schema`` annotation and regenerating — both the code and the committed
file would change together and drift would still pass. These tests read the
committed artifact and assert the schema-accuracy fixes from #1329 are present,
so a silent regression fails loudly instead.

They intentionally read the file rather than regenerate it: the committed JSON is
the published contract, and asserting structure (paths / methods / parameter
names) keeps the test robust across drf-spectacular versions.
"""

from __future__ import annotations

import functools
import json
from pathlib import Path

import jsonschema
import pytest


def _load_schema() -> dict:
    """Locate and parse the committed `docs/api/openapi.json` from the repo root."""
    here = Path(__file__).resolve()
    for parent in here.parents:
        candidate = parent / "docs" / "api" / "openapi.json"
        if candidate.exists():
            return json.loads(candidate.read_text())
    raise AssertionError("Could not locate docs/api/openapi.json above the test file.")


#: The recursive component the 400's field-keyed values reference (#3324).
_ERROR_DETAIL = "ValidationErrorDetail"

#: Opening of the description `TruePPMAutoSchema` injects on every 400 it adds. The
#: only marker distinguishing an injected 400 from one an operation declared by hand.
_INJECTED_400 = "The request was rejected. Either a field failed validation"


@pytest.fixture(scope="module")
def schema() -> dict:
    return _load_schema()


def test_schema_declares_servers(schema: dict) -> None:
    """A non-empty `servers` array — without it codegen emits base-URL-less clients."""
    servers = schema.get("servers")
    assert servers, "openapi.json must declare a top-level `servers` array (#1329)."
    assert any(s.get("url") for s in servers)


def test_task_sync_declares_201_and_request_body(schema: dict) -> None:
    """task-sync returns 201 on create and accepts the inbound payload (#1329)."""
    op = schema["paths"]["/api/v1/projects/{id}/task-sync/"]["post"]
    assert "201" in op["responses"], "task-sync must document the 201 (create) response."
    assert "200" in op["responses"], "task-sync must keep the 200 (idempotent update) response."
    assert "requestBody" in op, "task-sync must declare its requestBody (InboundTaskSyncPayload)."


def test_sync_pull_declares_since_param(schema: dict) -> None:
    """The offline-sync delta `?since=` param must be discoverable (#1329)."""
    op = schema["paths"]["/api/v1/projects/{id}/sync/"]["get"]
    query_params = {p["name"] for p in op.get("parameters", []) if p.get("in") == "query"}
    assert "since" in query_params, "sync pull must declare the `since` query parameter."


def test_resource_contention_declares_filter_params(schema: dict) -> None:
    """resource-contention must declare its window + filter params (#1329)."""
    op = schema["paths"]["/api/v1/programs/{id}/resource-contention/"]["get"]
    query_params = {p["name"] for p in op.get("parameters", []) if p.get("in") == "query"}
    assert {"start", "end", "resource", "status"} <= query_params


def _param_format(op: dict, name: str) -> str | None:
    for p in op.get("parameters", []):
        if p.get("name") == name and p.get("in") == "query":
            return p.get("schema", {}).get("format")
    raise AssertionError(f"query param {name!r} not declared")


def test_since_until_use_date_format_consistently(schema: dict) -> None:
    """The new 0.3 computed analytics windows expose since/until as `date` (#1378).

    burn and forecast-snapshots are the project-grained computed reads that take a
    since/until window. Before the contract freezes they must agree on one type;
    we standardize on `date` (day-grained), so external codegen and MCP see one
    contract, not two. A regression to `date-time` on either path fails here."""
    burn = schema["paths"]["/api/v1/projects/{id}/burn/"]["get"]
    forecast = schema["paths"]["/api/v1/projects/{id}/forecast-snapshots/"]["get"]
    for op, label in ((burn, "burn"), (forecast, "forecast-snapshots")):
        for name in ("since", "until"):
            fmt = _param_format(op, name)
            assert fmt == "date", f"{label} {name} must be `date`, got {fmt!r} (#1378)."


def test_msproject_export_declares_xml_content(schema: dict) -> None:
    """The MS Project export 200 must declare its `application/xml` media type (#1381).

    Without it the response `content` is empty and codegen/MCP has no media type to
    bind the binary download to."""
    op = schema["paths"]["/api/v1/projects/{project_pk}/export/msproject.xml"]["get"]
    content = op["responses"]["200"].get("content", {})
    assert "application/xml" in content, (
        "msproject export must declare an application/xml 200 response body (#1381)."
    )


# ---------------------------------------------------------------------------
# SDK-quality guards (#1333)
#
# Operation summaries, meaningful tags, a global security scheme and 429
# documentation are the facets a generated SDK keys off. They are filled
# mechanically by the schema post-processing hook + custom AutoSchema
# (trueppm_api.core.openapi), so these tests are ratchets: if the hook is
# unwired or a facet regresses, coverage drops below threshold and CI fails.
# ---------------------------------------------------------------------------

_HTTP_METHODS = ("get", "post", "put", "patch", "delete")


def _operations(schema: dict) -> list[tuple[str, str, dict]]:
    return [
        (path, method, op)
        for path, methods in schema["paths"].items()
        for method, op in methods.items()
        if method in _HTTP_METHODS
    ]


def test_summary_coverage_above_threshold(schema: dict) -> None:
    """At least 95% of operations must carry a human `summary` (#1333).

    Without a summary, SDK generators fall back to the raw operationId
    (`v1_calendars_exceptions_create`) as the method doc, which is unusable. The
    post-processing hook derives a summary for every operation, so coverage should
    be ~100%; the 95% floor leaves headroom without letting a whole app regress to
    bare operationIds.
    """
    ops = _operations(schema)
    assert ops, "schema must expose operations"
    with_summary = [op for _p, _m, op in ops if op.get("summary")]
    coverage = len(with_summary) / len(ops)
    assert coverage >= 0.95, (
        f"operation summary coverage {coverage:.1%} is below the 95% floor "
        f"({len(ops) - len(with_summary)} of {len(ops)} operations lack a summary). "
        "The post-processing hook (trueppm_api.core.openapi.postprocess_openapi) "
        "should derive one for every operation (#1333)."
    )


def test_no_operation_keeps_the_default_v1_tag(schema: dict) -> None:
    """No operation may keep the meaningless default `v1` tag (#1333).

    drf-spectacular tags every /api/v1/ path `v1` by default, collapsing a
    generated client into one API class. The hook must reassign each to a resource
    tag.
    """
    v1_tagged = [
        f"{method.upper()} {path}"
        for path, method, op in _operations(schema)
        if "v1" in op.get("tags", [])
    ]
    assert not v1_tagged, "these operations still carry the default `v1` tag: " + ", ".join(
        v1_tagged[:10]
    )


def test_top_level_tags_block_defines_every_used_tag(schema: dict) -> None:
    """Every tag used by an operation must be described in the top-level block (#1333)."""
    defined = {t["name"] for t in schema.get("tags", [])}
    assert defined, "schema must declare a top-level `tags` block (#1333)."
    used = {t for _p, _m, op in _operations(schema) for t in op.get("tags", [])}
    missing = used - defined
    assert not missing, f"tags used but not defined in the top-level block: {sorted(missing)}"


def test_global_security_scheme_declared(schema: dict) -> None:
    """A document-level `security` default advertises the baseline auth scheme (#1333)."""
    security = schema.get("security")
    assert security, "openapi.json must declare a top-level `security` requirement (#1333)."
    schemes = {name for requirement in security for name in requirement}
    assert {"jwtAuth", "cookieAuth"} <= schemes


def test_public_endpoints_declare_empty_security(schema: dict) -> None:
    """Unauthenticated endpoints must carry explicit `security: []` (#1333).

    Without it a generated client attaches a (non-existent) credential to a public
    call, or a consumer cannot tell the endpoint is open.
    """
    for path in ("/api/v1/health/", "/api/v1/edition/", "/api/v1/auth/token/"):
        for _method, op in ((m, o) for m, o in schema["paths"][path].items() if m in _HTTP_METHODS):
            assert op.get("security") == [], (
                f"{path} must declare `security: []` (public endpoint, #1333)."
            )


def test_throttled_endpoints_document_429(schema: dict) -> None:
    """Rate-limited endpoints must document the 429 response (#1333).

    The custom AutoSchema injects a 429 wherever a view declares
    `throttle_classes`; task-sync and acceptance-results are the canonical
    integrator-facing throttled write paths.
    """
    for path in (
        "/api/v1/projects/{id}/task-sync/",
        "/api/v1/projects/{id}/acceptance-results/",
        "/api/v1/ws/ticket/",
    ):
        op = schema["paths"][path]["post"]
        assert "429" in op["responses"], (
            f"{path} is throttled and must document a 429 response (#1333)."
        )


def test_every_body_bearing_write_declares_a_400(schema: dict) -> None:
    """A request body that can be rejected must say so in the schema (#3286).

    The predicate is the one the injection uses: an unsafe method **with a
    `requestBody`**. That is exactly the condition under which DRF can raise
    ValidationError, and it is read off the generated operation rather than
    guessed from the view — so a serializer added tomorrow is covered without
    touching this.

    Asserted as a whole-schema sweep rather than a sample of paths, because the
    failure this guards is a *new* endpoint arriving undeclared, which a
    named-path list can never see.
    """
    WRITE = ("post", "put", "patch", "delete")
    missing = [
        f"{method.upper()} {path}"
        for path, ops in schema["paths"].items()
        for method, op in ops.items()
        if method in WRITE and "requestBody" in op and "400" not in op.get("responses", {})
    ]
    assert not missing, (
        "every write operation that accepts a request body must declare a 400 "
        f"(#3286); missing on {len(missing)}: {missing[:5]}"
    )


def test_the_400_is_not_advertised_where_there_is_no_body_to_reject(schema: dict) -> None:
    """The other direction, and the reason the predicate is not "every write".

    Advertising a refusal an endpoint cannot produce is the same defect as
    omitting one it can, pointing the other way — a generated client grows a
    branch that is unreachable. A bodyless write may still declare a 400 by hand
    (a state conflict is a real 400), so this asserts the *injection* did not
    invent one, by checking no bodyless operation carries the injected
    description.
    """
    invented = [
        f"{method.upper()} {path}"
        for path, ops in schema["paths"].items()
        for method, op in ops.items()
        if method in ("post", "put", "patch", "delete")
        and "requestBody" not in op
        and _INJECTED_400 in (op.get("responses", {}).get("400", {}).get("description") or "")
    ]
    assert not invented, (
        f"the 400 injection reached {len(invented)} operation(s) with no request "
        f"body to reject (#3286): {invented[:5]}"
    )


def test_the_declared_400_admits_the_shapes_the_api_actually_returns(schema: dict) -> None:
    """`errors.md` documents two shapes and DRF adds a third; all three must fit.

    A schema declaring only `detail` would type the uncommon case and mis-type
    field validation, which is the majority of real 400s.

    Every value in the body — the two envelope keys included — is the recursive
    `ValidationErrorDetail`. This assertion used to pin `detail` and `code` to
    `string`, which is what #3347 fixed: `additionalProperties` governs only keys
    *not* named in `properties`, so #3324's widening stopped at the envelope's own
    two names, and `code` is a name the API uses twice — the refusal code, and the
    serializer field `Program.code` / `Project.code`. The shapes themselves are
    asserted against real bodies in
    `test_declared_400_validates_the_bodies_drf_actually_returns`.
    """
    op = schema["paths"]["/api/v1/projects/"]["post"]
    body = op["responses"]["400"]["content"]["application/json"]["schema"]
    ref = {"$ref": f"#/components/schemas/{_ERROR_DETAIL}"}
    # Shapes 1 and 2 — a string is `ValidationErrorDetail`'s first `oneOf` branch, so
    # the envelope form still validates; `allOf` is how OpenAPI 3.0.3 carries the
    # description and example, which a bare `$ref` discards (#3347).
    assert body["properties"]["detail"]["allOf"] == [ref]
    assert body["properties"]["code"]["allOf"] == [ref]
    assert body["properties"]["code"]["example"] == "invalid_body"
    # DRF's field-keyed errors, flat or nested (#3324).
    assert body["additionalProperties"] == ref


# ---------------------------------------------------------------------------
# #3319 — the residue of #3286: bodies declared as absent, and refusals on state
# ---------------------------------------------------------------------------

#: Every bodyless write operation that declares a 400, and what makes it refuse.
#:
#: This list is the fix, not a description of it. #3286's rule is mechanical —
#: `requestBody` present ⇔ DRF can raise ValidationError — and there is no
#: equivalent signal for "this action refuses on the state of the thing it acts
#: on": a `HTTP_400_BAD_REQUEST` grep is a heuristic over control flow that both
#: misses refusals raised two calls down and fires on dead branches. So each entry
#: here was read out of the handler by hand and is pinned in both directions:
#: dropping a declaration fails, and adding one without reviewing this list fails
#: too. The second direction is the one that matters — advertising a refusal an
#: endpoint cannot produce grows an unreachable branch in every generated client,
#: which is the same defect as omitting one, pointing the other way.
_STATE_REFUSAL_OPERATIONS: frozenset[tuple[str, str]] = frozenset(
    {
        ("delete", "/api/v1/me/connections/{source}/"),
        ("delete", "/api/v1/me/credentials/{provider}/"),
        ("delete", "/api/v1/me/timesheets/{week_start}/submit/"),
        ("delete", "/api/v1/programs/{program_pk}/members/{id}/"),
        # #5093: remove-sample refuses a program that holds no sample project.
        ("post", "/api/v1/programs/{id}/remove-sample/"),
        ("delete", "/api/v1/projects/{id}/"),
        # ADR-1478: reset refuses with last_plan_layout when the restored seed plus the
        # caller's own hides would leave Plan with no layout (state, not body).
        ("post", "/api/v1/projects/{id}/views/reset/"),
        ("delete", "/api/v1/projects/{project_pk}/members/{id}/"),
        ("delete", "/api/v1/projects/{project_pk}/phases/{id}/"),
        # #5046: detaching a rule returns its template to the CPM feed, which can make
        # a backlog-only parent a summary with an FF/SF link into it (state, not body).
        ("delete", "/api/v1/recurrence-rules/{id}/"),
        ("delete", "/api/v1/tasks/{id}/"),
        # The four task-collaboration deletes (attachments, comments, reactions,
        # notes) LEFT this set in #3365. Their only refusal was an ownership guard
        # that raised ValidationError, so the 400 declared here was a 400 in fact
        # but a 403 in meaning; they now raise PermissionDenied and are pinned in
        # _OWNERSHIP_REFUSAL_OPERATIONS below. The two membership deletes stay:
        # their peer-role guard moved to 403 too, but the last-Owner guard is a
        # genuine state refusal and still answers 400.
        ("delete", "/api/v1/sprints/{id}/"),
        ("delete", "/api/v1/workspace/"),
        ("delete", "/api/v1/workspace/members/{user_id}/"),
        ("post", "/api/v1/cascade-classification-operations/{id}/undo/"),
        ("post", "/api/v1/dependencies/{id}/accept/"),
        ("post", "/api/v1/dependencies/{id}/reject/"),
        # #5211: accept refuses with phase_estimate_rollup_locked when the task has
        # become a phase (state, not body).
        ("post", "/api/v1/velocity-suggestions/{id}/accept/"),
        ("post", "/api/v1/me/connections/{source}/sync/"),
        ("post", "/api/v1/me/timesheets/{week_start}/submit/"),
        ("post", "/api/v1/paste-many-operations/{id}/undo/"),
        ("post", "/api/v1/bulk-edit-operations/{id}/undo/"),
        ("post", "/api/v1/programs/{id}/shift-sample-dates/"),
        # #4858: a project restore that would revive a summary-to-own-descendant
        # link is refused whole with `{code, detail, offending}`; a key-assignment
        # failure also answers a bare `{code: [..]}` 400 inside the same handler.
        ("post", "/api/v1/programs/{id}/restore/"),
        ("post", "/api/v1/projects/{id}/restore/"),
        ("post", "/api/v1/projects/{id}/tasks/{task_id}/indent/"),
        ("post", "/api/v1/projects/{id}/tasks/{task_id}/outdent/"),
        ("post", "/api/v1/sprints/{id}/activate/"),
        ("post", "/api/v1/sprints/{id}/cancel/"),
        ("post", "/api/v1/slip-conflicts/{id}/acknowledge/"),
        ("post", "/api/v1/tasks/{id}/approve-estimates/"),
        ("post", "/api/v1/template-applications/{id}/undo/"),
        ("post", "/api/v1/workspace/email-settings/send-test/"),
        # The six that predate #3319 and were already hand-declared. #3286's
        # `setdefault` leaves them alone; they are listed so this set is the whole
        # truth about bodyless writes carrying a 400, not just the new ones.
        #
        # Four entries LEFT this set in #3364 — the three api-token creates and the
        # git-webhook receiver. Nothing about their 400s changed; they stopped being
        # *bodyless*. All four were in the class #3364 fixed (a handler reading
        # `request.data` under an operation publishing no `requestBody`), so once
        # each declared its real request serializer the membership predicate above —
        # bodyless AND declares a 400 — stopped matching them. Their hand-written
        # `state_refusal_400` declarations are still in the views and still win over
        # #3286's `setdefault`; they are simply no longer *this* set's business.
        ("post", "/api/v1/programs/{id}/pin/"),
        ("delete", "/api/v1/programs/{id}/pin/"),
        ("post", "/api/v1/projects/{id}/pin/"),
        ("delete", "/api/v1/projects/{id}/pin/"),
        ("post", "/api/v1/projects/{project_pk}/import/csv/{id}/undo/"),
        ("post", "/api/v1/resources/{id}/restore/"),
    }
)


#: Every operation whose ownership guard answers 403, and the code it carries.
#:
#: Pinned for the same reason as the set above: a generated client needs a typed
#: branch for the refusal, and the code is only a contract if the schema names
#: it. ``None`` means the guard raises a bare-string ``PermissionDenied`` and the
#: body is ``{"detail"}`` alone — the two membership deletes, where the peer-role
#: guard shares its 403 with the base-role check and no code was ever promised.
_OWNERSHIP_REFUSAL_OPERATIONS: dict[tuple[str, str], str | None] = {
    ("delete", "/api/v1/programs/{program_pk}/members/{id}/"): None,
    ("delete", "/api/v1/projects/{project_pk}/members/{id}/"): None,
    (
        "delete",
        "/api/v1/projects/{project_pk}/tasks/{task_pk}/attachments/{id}/",
    ): "attachment_delete_forbidden",
    (
        "delete",
        "/api/v1/projects/{project_pk}/tasks/{task_pk}/comments/{comment_pk}/reactions/{id}/",
    ): "reaction_delete_forbidden",
    (
        "delete",
        "/api/v1/projects/{project_pk}/tasks/{task_pk}/comments/{id}/",
    ): "comment_delete_forbidden",
    (
        "patch",
        "/api/v1/projects/{project_pk}/tasks/{task_pk}/comments/{id}/",
    ): "comment_edit_not_author",
    (
        "delete",
        "/api/v1/projects/{project_pk}/tasks/{task_pk}/notes/{id}/",
    ): "note_delete_forbidden",
    ("patch", "/api/v1/projects/{project_pk}/tasks/{task_pk}/notes/{id}/"): "note_edit_not_author",
}


def test_ownership_guards_declare_their_403_and_no_stray_400(schema: dict) -> None:
    """The six guards #3365 moved off ``ValidationError`` are declared as 403s.

    Two things are asserted per operation. The 403 exists and, where the handler
    writes a code into the body, the schema enumerates exactly that code — a code
    the schema does not name is not a contract, and a code it names but the
    handler never writes is the #2550 defect in a new coat. And for the four
    task-collaboration deletes, no 400 is declared at all any more: their only
    refusal was the ownership guard, so a lingering 400 would advertise a branch
    the endpoint can no longer take.
    """
    collaboration_deletes = {
        (method, path)
        for (method, path) in _OWNERSHIP_REFUSAL_OPERATIONS
        if method == "delete" and "/tasks/" in path
    }
    for (method, path), code in sorted(_OWNERSHIP_REFUSAL_OPERATIONS.items(), key=str):
        responses = schema["paths"][path][method]["responses"]
        assert "403" in responses, f"{method.upper()} {path} lost its declared 403 (#3365)"
        body = responses["403"]["content"]["application/json"]["schema"]
        assert body["properties"]["detail"] == {"type": "string"}
        if code is None:
            assert "code" not in body["properties"], (
                f"{method.upper()} {path} declares a code its handler never writes (#2550)"
            )
        else:
            assert body["properties"]["code"]["enum"] == [code], (
                f"{method.upper()} {path} must enumerate exactly {code!r} (#3365)"
            )
            # Optional, not required: the role/membership permission classes answer
            # the same 403 first with a bare ``{"detail"}`` (#5093).
            assert "code" not in body["required"]
        if (method, path) in collaboration_deletes:
            assert responses.get("400", _IDEMPOTENCY_400) == _IDEMPOTENCY_400, (
                f"{method.upper()} {path} still declares a 400 it can no longer return (#3365)"
            )


#: The 400 every idempotent write can return from ``IdempotencyMixin`` (an oversized
#: ``Idempotency-Key``) before its handler runs. It is declared mechanically from the
#: view, so it is not a handler-reviewed state refusal and is excluded from that set.
_IDEMPOTENCY_400 = {"$ref": "#/components/responses/IdempotencyKeyTooLong"}
_IDEMPOTENCY_ERROR_REF = {"$ref": "#/components/schemas/IdempotencyKeyError"}
_NUL_BYTE_ERROR_REF = {"$ref": "#/components/schemas/NulByteError"}
_INPUT_REFUSAL_ERROR_REF = {"$ref": "#/components/schemas/InputRefusalError"}


def _declared_400_body(body: dict) -> dict:
    """Strip the pre-handler layers' ``anyOf`` branches to get the handler's own 400."""
    layers = (_IDEMPOTENCY_ERROR_REF, _NUL_BYTE_ERROR_REF, _INPUT_REFUSAL_ERROR_REF)
    branches = body.get("anyOf")
    if branches and any(layer in branches for layer in layers):
        rest = [b for b in branches if b not in layers]
        if len(rest) == 1:
            return rest[0]
    return body


def test_bodyless_writes_declaring_a_400_are_exactly_the_reviewed_set(schema: dict) -> None:
    """Pin the hand-declared set in both directions (#3319).

    A missing entry means a state refusal a generated client has no typed branch
    for. An *extra* one means somebody blanket-declared a 400 on a write that
    cannot produce one, which is the failure mode #3286 deliberately avoided and
    the reason this could not be mechanized. Either way the list above is the
    thing to change, and changing it is the moment the handler gets re-read.
    """
    declared = {
        (method, path)
        for path, ops in schema["paths"].items()
        for method, op in ops.items()
        if method in ("post", "put", "patch", "delete")
        and "requestBody" not in op
        and "400" in op.get("responses", {})
        and op["responses"]["400"] != _IDEMPOTENCY_400
    }
    missing = sorted(_STATE_REFUSAL_OPERATIONS - declared)
    unreviewed = sorted(declared - _STATE_REFUSAL_OPERATIONS)
    assert not missing, f"bodyless writes that lost their declared 400 (#3319): {missing}"
    assert not unreviewed, (
        "a bodyless write declares a 400 that nobody reviewed against the handler "
        f"(#3319) — read the handler, then add it to _STATE_REFUSAL_OPERATIONS: {unreviewed}"
    )


def test_every_state_refusal_400_uses_one_of_the_three_real_wire_shapes(schema: dict) -> None:
    """The declared body must be a shape the API actually puts on the wire (#3319).

    Three exist and they are not interchangeable. A flat ``{"detail"}`` object, a
    field-keyed object, and — the one that is easy to declare wrongly — a
    top-level **array**, which is what DRF emits for
    ``ValidationError("a bare string")``: it wraps a string detail in a list, so
    there is no enclosing object and no key to read the message under.

    Two operations are exempt because they answer with their own documented
    envelope rather than a refusal shape; both are asserted by name below rather
    than waved through by a wildcard.
    """
    bespoke = {
        # Answers {"sent": false, "error": "..."} on both its 400 and its 502 so a
        # client renders one banner for either.
        ("post", "/api/v1/workspace/email-settings/send-test/"),
    }
    offenders = []
    for method, path in sorted(_STATE_REFUSAL_OPERATIONS - bespoke):
        response = schema["paths"][path][method]["responses"]["400"]
        content = response.get("content")
        if content is None:
            # A description-only declaration types nothing for a client, but it is
            # how the pre-#3319 pin/undo/restore sites were written; not a
            # regression to introduce, so it is tolerated only where it already is.
            continue
        body = _declared_400_body(content["application/json"]["schema"])
        # The pre-#3319 pin sites point at a named component; resolve it so the
        # shape check reads the same thing a client generator would.
        if "$ref" in body:
            body = schema["components"]["schemas"][body["$ref"].rsplit("/", 1)[-1]]
        is_messages = body.get("type") == "array" and body.get("items") == {"type": "string"}
        is_detail = body.get("type") == "object" and "detail" in body.get("properties", {})
        is_fields = body.get("type") == "object" and "additionalProperties" in body
        if not (is_messages or is_detail or is_fields):
            offenders.append(f"{method.upper()} {path}: {body}")
    assert not offenders, f"400 declared in a shape the API never returns (#3319): {offenders}"


def test_velocity_accept_400_admits_the_phase_refusal_and_the_idempotency_error(
    schema: dict,
) -> None:
    """#5211: a declared 400 body, so the idempotency refusal is anyOf'd in beside it."""
    op = schema["paths"]["/api/v1/velocity-suggestions/{id}/accept/"]["post"]
    body = op["responses"]["400"]["content"]["application/json"]["schema"]
    assert _IDEMPOTENCY_ERROR_REF in body["anyOf"]
    refusal = _declared_400_body(body)
    if "$ref" in refusal:
        refusal = schema["components"]["schemas"][refusal["$ref"].rsplit("/", 1)[-1]]
    assert {"detail", "code"} <= set(refusal["properties"])


def test_the_bare_array_refusal_shape_is_declared_where_drf_emits_it(schema: dict) -> None:
    """``ValidationError("string")`` puts a JSON **array** on the wire (#3319).

    Three view-level guards raise on a bare string, and DRF's exception handler
    passes a list detail through verbatim. A client typed against an object throws
    while parsing, before it can read the message — so this is the shape most worth
    pinning, and the one a copy-pasted ``{"detail"}`` declaration would get wrong.
    """
    array_sites = [
        ("post", "/api/v1/dependencies/{id}/accept/"),
        ("post", "/api/v1/dependencies/{id}/reject/"),
        ("post", "/api/v1/slip-conflicts/{id}/acknowledge/"),
    ]
    for method, path in array_sites:
        body = schema["paths"][path][method]["responses"]["400"]["content"]["application/json"][
            "schema"
        ]
        # The pre-handler refusals are admitted beside it (#5093, #5294), not instead.
        assert body == {
            "anyOf": [
                {"type": "array", "items": {"type": "string"}},
                _IDEMPOTENCY_ERROR_REF,
                _NUL_BYTE_ERROR_REF,
                _INPUT_REFUSAL_ERROR_REF,
            ]
        }, (
            f"{method.upper()} {path} returns a bare array of messages; declaring an "
            "object there would make a generated client throw on parse (#3319)."
        )


@pytest.mark.parametrize(
    ("path", "required_field"),
    [
        ("/api/v1/project-templates/publish/", "project"),
        ("/api/v1/project-templates/{id}/apply/", "project"),
    ],
)
def test_template_write_endpoints_declare_the_body_they_require(
    schema: dict, path: str, required_field: str
) -> None:
    """Both were ``request=None`` while requiring a body (#3319, Part A).

    Worse than a missing error branch: the contract said the endpoint accepts
    nothing, so a generated client could not send the required field *at all*, and
    ``apply`` answered ``{"project": "This field is required."}`` naming a field
    the schema had never mentioned. Declaring the body also brings both operations
    under #3286's automatic 400 injection, which is asserted here too — the 400
    arriving is what proves the declaration is wired to the mechanism rather than
    hand-written beside it.
    """
    op = schema["paths"][path]["post"]
    assert "requestBody" in op, f"POST {path} requires a body and must declare one (#3319)."
    ref = op["requestBody"]["content"]["application/json"]["schema"]["$ref"]
    component = schema["components"]["schemas"][ref.rsplit("/", 1)[-1]]
    assert required_field in component["properties"], (
        f"POST {path} reads {required_field!r} off the body; the declared schema must name it."
    )
    assert required_field in component.get("required", []), (
        f"POST {path} refuses without {required_field!r}, so the schema must mark it required."
    )
    assert "400" in op["responses"], (
        f"POST {path} must inherit #3286's 400 once it declares a body (#3319)."
    )


def test_validation_error_detail_component_is_recursive(schema: dict) -> None:
    """The component must recurse, or it only describes the depth someone listed (#3324).

    The enumerate-the-known-shapes version is what #3286 shipped and what the first
    nightly after it broke: a `ListField` inside a `many=True` serializer nests one
    level past every shape anyone had seen. Recursion is what makes the declaration
    hold at a depth nobody has hit yet.
    """
    component = schema["components"]["schemas"][_ERROR_DETAIL]
    ref = {"$ref": f"#/components/schemas/{_ERROR_DETAIL}"}
    branches = component["oneOf"]
    assert {"type": "string"} in branches, "leaves are message strings"
    assert {"type": "array", "items": ref} in branches, "arrays nest into the same component"
    assert {"type": "object", "additionalProperties": ref} in branches, (
        "objects keyed by item index or subfield name nest into the same component"
    )


def test_no_operation_declares_a_flat_field_error_map(schema: dict) -> None:
    """No response may re-declare the flat `array<string>` this fix removed (#3324).

    The recurrence guard, and the reason it is a sweep rather than a spot check.
    #3286 introduced the flat form in one place and it reached 191 operations; a
    hand-written `@extend_schema` can reintroduce it in one more without touching
    `openapi.py`, and nothing else in the pipeline looks at the shape — `api:fuzz`
    would find it, but only on the night Hypothesis happens to generate a bad list
    item for that operation, and it is `allow_failure` besides.

    Stated denominator at the time of writing: 0 of 413 paths declare it, and the
    three response schemas `TruePPMAutoSchema` injects (400, 429, 403-token-refused)
    were each checked against the code that produces them — only the 400 was narrow.
    """
    flat = {"type": "array", "items": {"type": "string"}}
    offenders = [
        f"{method.upper()} {path} [{code}]"
        for path, ops in schema["paths"].items()
        for method, op in ops.items()
        if isinstance(op, dict)
        for code, response in (op.get("responses") or {}).items()
        if (response.get("content") or {})
        .get("application/json", {})
        .get("schema", {})
        .get("additionalProperties")
        == flat
    ]
    assert not offenders, (
        "a field-keyed error map must reference ValidationErrorDetail, not the flat "
        f"array<string> DRF outgrows the moment a list field is involved (#3324): {offenders[:5]}"
    )


def test_no_400_declares_an_envelope_key_narrower_than_its_field_map(schema: dict) -> None:
    """No named key in a 400 may reject what an unnamed key accepts (#3347).

    The class guard, and the reason it sweeps rather than spot-checks the one
    operation the nightly drew. `additionalProperties` governs only keys that
    `properties` does not name, so every name the envelope adds is a hole punched
    through the field-keyed map underneath it — silently, because a key named in
    `properties` looks *more* specified, not less. #3286 punched two (`detail`,
    `code`), #3324 widened the map and could not reach them, and `api:fuzz` found
    `code` eleven weeks later on the one night Hypothesis generated a `Program.code`
    over 40 characters.

    Asserted behaviorally: a field-keyed value is fed under *every* declared name,
    on every operation. A structural check ("each property must be an `allOf`
    `$ref`") would pass a third narrow-but-differently-shaped declaration; this
    cannot. The envelope's own string form is validated alongside it so that
    "widen it" is not satisfied by deleting the keys the vocabulary depends on.

    Denominator at the time of writing: 191 operations carry the injected 400, two
    envelope keys each, both previously narrow. 21 operations expose a writable
    serializer field named `code` (every `Program`/`Project` request body) and 0
    expose one named `detail` — so `code` was the live instance and `detail` the
    latent one, and both are covered here.
    """
    field_errors = ["Ensure this field has no more than 40 characters."]
    offenders: list[str] = []
    for path, ops in schema["paths"].items():
        for method, op in ops.items():
            if not isinstance(op, dict):
                continue
            response = (op.get("responses") or {}).get("400") or {}
            declared = (response.get("content") or {}).get("application/json", {}).get("schema", {})
            if _INJECTED_400 not in (response.get("description") or ""):
                continue
            validator = jsonschema.Draft202012Validator(
                {**declared, "components": schema["components"]}
            )
            bodies = [{name: field_errors} for name in declared.get("properties", {})]
            bodies.append({"detail": "Request body must be a JSON object.", "code": "invalid_body"})
            for body in bodies:
                if errors := sorted(validator.iter_errors(body), key=str):
                    offenders.append(f"{method.upper()} {path} {body}: {errors[0].message}")
    assert not offenders, (
        "a key named in a 400's `properties` must admit everything "
        f"`additionalProperties` does — DRF keys serializer errors by field name and "
        f"does not skip the names the envelope happens to use (#3347): {offenders[:5]}"
    )


@pytest.mark.parametrize(
    ("label", "body"),
    [
        # The three the 2026-09-02 nightly api:fuzz reported, verbatim in shape:
        # every one is a ListField whose per-item errors DRF keys by item index.
        (
            "projects.allowed_attachment_types",
            {"allowed_attachment_types": {"0": ["Not a valid string."]}},
        ),
        (
            "programs.allowed_attachment_types",
            {"allowed_attachment_types": {"0": ["Not a valid string."]}},
        ),
        (
            "profile.hidden_views",
            {"hidden_views": {"0": ["Not a valid string."], "9": ["Not a valid string."]}},
        ),
        # The two the 2026-09-04 nightly api:fuzz reported, verbatim in shape (#3347).
        # `code` is both the refusal envelope's key and a serializer field name, and
        # `properties.code` shadowed `additionalProperties` for the second meaning.
        ("programs.code", {"code": ["Ensure this field has no more than 40 characters."]}),
        ("projects.code", {"code": ["Ensure this field has no more than 12 characters."]}),
        # `detail` had the identical declaration bug. No serializer has a writable
        # field of that name today, so this is the latent half of the same class —
        # pinned here so the fix is not quietly narrowed back to the live half.
        ("detail as a field key", {"detail": ["This field is required."]}),
        # Shapes the flat declaration already admitted — kept so widening the
        # contract is not mistaken for abandoning it.
        ("flat field", {"name": ["This field is required."]}),
        ("bare refusal", {"detail": "Request body must be a JSON object.", "code": "invalid_body"}),
        # Reachable and undeclared before #3324, though no nightly has drawn them yet.
        ("nested serializer", {"calendar": {"overlays": ["Unknown role."]}}),
        ("many=True list serializer", {"tasks": [{}, {"name": ["This field is required."]}]}),
    ],
)
def test_declared_400_validates_the_bodies_drf_actually_returns(
    schema: dict, label: str, body: dict
) -> None:
    """Validate real 400 bodies against the committed 400 schema (#3324).

    This is the assertion the nightly was making and the suite was not. It fails
    against the pre-#3324 schema for the first three cases and passes for the rest,
    which is the negative control: reverting `additionalProperties` to
    `{"type": "array", "items": {"type": "string"}}` must turn this red.
    """
    op = schema["paths"]["/api/v1/programs/"]["post"]
    declared = op["responses"]["400"]["content"]["application/json"]["schema"]
    # `$ref` is document-absolute (`#/components/schemas/...`), so the validator
    # needs the components alongside the subschema it is resolving from.
    validator = jsonschema.Draft202012Validator({**declared, "components": schema["components"]})
    errors = sorted(validator.iter_errors(body), key=str)
    assert not errors, f"{label} violates the declared 400: {[e.message for e in errors]}"


# ---------------------------------------------------------------------------
# #2127 — response-schema conformance fixes. Schemathesis flagged read/write
# endpoints whose real response bodies violated the committed schema. Each
# assertion below pins one fix so a regenerate that loses the annotation fails.
# ---------------------------------------------------------------------------


def _response_2xx_schema(schema: dict, path: str, method: str) -> dict:
    """Return the JSON response schema for the first documented 2xx of an op."""
    op = schema["paths"][path][method]
    responses = op["responses"]
    for code in ("200", "201"):
        if code in responses:
            content = responses[code].get("content", {})
            return content.get("application/json", {}).get("schema", {})
    raise AssertionError(f"no 2xx JSON response for {method.upper()} {path}")


def test_nullable_scalar_fields_declared_nullable(schema: dict) -> None:
    """Runtime-nullable fields must be `nullable` so a null body conforms (#2127)."""
    comps = schema["components"]["schemas"]
    assert comps["Dependency"]["properties"]["accepted_by"].get("nullable") is True
    assert comps["ProjectDetail"]["properties"]["recalculated_at"].get("nullable") is True
    assert comps["Task"]["properties"]["baseline_finish"].get("nullable") is True
    assert comps["Task"]["properties"]["baseline_start"].get("nullable") is True


def test_nested_user_summary_fields_nullable(schema: dict) -> None:
    """`lead_detail` (nested _UserSummary) is null when unset — must be nullable (#2127)."""
    for comp in ("Project", "ProjectDetail", "Program"):
        lead = schema["components"]["schemas"][comp]["properties"]["lead_detail"]
        assert lead.get("nullable") is True, f"{comp}.lead_detail must be nullable (#2127)."


def test_task_external_link_summary_is_object(schema: dict) -> None:
    """external_link_summary emits {count, worst_status}, not a string (#2127)."""
    prop = schema["components"]["schemas"]["Task"]["properties"]["external_link_summary"]
    assert prop.get("type") == "object"
    assert set(prop.get("properties", {})) >= {"count", "worst_status"}


def test_nullable_response_fields_declared_nullable(schema: dict) -> None:
    """Fields genuinely null at runtime must declare `nullable: true` (#3651).

    Each was flagged by the e2e schema guard (#3440) as null-on-non-nullable
    against a real fixture payload, and each was verified against the model
    before the fix: a `null=True` FK backs deleted_by/started_by/mention, and
    `refusal_detail` (a SerializerMethodField) returns None for an allowed or
    constraint-less-refused action. `wbs_path` is `LtreeField(null=True)`.
    """
    comps = schema["components"]["schemas"]
    assert comps["Notification"]["properties"]["mention"].get("nullable") is True
    for comp in ("TaskAttachment", "TaskComment", "TaskNote"):
        assert comps[comp]["properties"]["deleted_by"].get("nullable") is True, comp
    assert comps["PokerSession"]["properties"]["started_by"].get("nullable") is True
    assert comps["AgentAction"]["properties"]["refusal_detail"].get("nullable") is True
    assert comps["TaskWriteResponse"]["properties"]["wbs_path"].get("nullable") is True


def test_fields_verified_never_null_stay_non_nullable(schema: dict) -> None:
    """Counter-examples #3651 verified are never null must NOT gain `allow_null` (#3651).

    `snippet` falls back to `""` and can never be None. `refusal_reason`
    (`AgentAction`) and `code` (the Trash list's hand-built response) are both
    `CharField(blank=True, default="")` with no `null=True` on the model — the
    e2e fixture's `null` for these is an invented value the server can never
    send (tracked as MOCK-WRONG, #3654), not a schema gap.
    """
    comps = schema["components"]["schemas"]
    assert comps["Notification"]["properties"]["snippet"].get("nullable") is not True
    assert comps["AgentAction"]["properties"]["refusal_reason"].get("nullable") is not True
    assert comps["TrashProjectList"]["properties"]["code"].get("nullable") is not True


def test_resource_email_has_no_email_format(schema: dict) -> None:
    """Resource.email is blank-able; a "" response must not fail `format: email` (#2127)."""
    prop = schema["components"]["schemas"]["Resource"]["properties"]["email"]
    assert prop.get("type") == "string"
    assert prop.get("format") != "email", "blank Resource.email must not claim email format."


def test_bare_array_list_endpoints_are_arrays(schema: dict) -> None:
    """Endpoints returning a bare array must not advertise a pagination envelope (#2127)."""
    for path, method in (
        ("/api/v1/projects/trash/", "get"),
        ("/api/v1/tasks/search/", "get"),
        ("/api/v1/me/credentials/", "get"),
        ("/api/v1/me/active-sprints/", "get"),
        ("/api/v1/projects/health-summary/", "get"),
    ):
        sch = _response_2xx_schema(schema, path, method)
        assert sch.get("type") == "array", f"{method.upper()} {path} must be an array (#2127)."


def test_workspace_members_declares_pagination_envelope(schema: dict) -> None:
    """workspace/members manually paginates — schema must be the {results:[...]} object (#2127)."""
    sch = _response_2xx_schema(schema, "/api/v1/workspace/members/", "get")
    ref = sch.get("$ref", "")
    props = schema["components"]["schemas"][ref.rsplit("/", 1)[-1]]["properties"]
    assert "results" in props
    assert props["results"].get("type") == "array"


def test_me_search_declares_pagination_envelope(schema: dict) -> None:
    """me/search manually paginates — schema must be the {results:[...]} object, not a
    bare array (#2267).

    The view returns ``get_paginated_response(...)`` (a ``{count, next, previous,
    results}`` envelope) but its ``@extend_schema`` declared
    ``OmniSearchResultSerializer(many=True)`` — a ``type: array``. The nightly fuzzer's
    ``response_schema_conformance`` check rejected the real object body against that
    array. Pin the envelope so a regenerate that reverts to a bare array fails here.
    """
    sch = _response_2xx_schema(schema, "/api/v1/me/search/", "get")
    ref = sch.get("$ref", "")
    assert ref, "me/search 200 must be an object envelope, not a bare array (#2267)."
    props = schema["components"]["schemas"][ref.rsplit("/", 1)[-1]]["properties"]
    assert "results" in props
    assert props["results"].get("type") == "array"
    assert {"count", "next", "previous"} <= set(props)


def test_me_work_declares_all_hand_added_top_level_keys(schema: dict) -> None:
    """GET /me/work/ must declare every key MeWorkView.list() actually returns (#3650).

    ``MeWorkView.list()`` hand-adds five keys on top of the base
    ``{count, next, previous, results}`` pagination envelope: ``active_sprints``,
    ``due_today_count``, ``retro_action_items``, and
    the first-page-only ``signals``/``external_items``/``external_sources``. Before
    #3650 the ``@extend_schema`` override decorated ``list()`` — a ``ListModelMixin``
    method a bare ``ListAPIView.get()`` only delegates to internally — so
    drf-spectacular never saw it and fell back to auto-inferring the envelope from
    ``serializer_class`` + ``pagination_class`` alone, publishing only
    ``PaginatedMeWorkTaskList`` (``count``/``next``/``previous``/``results``).

    The expected set below is read off ``MeWorkView.list()``'s own ``Response(...)``
    payloads (both the paginated and unpaginated branches), not off the schema —
    so this fails again if the schema ever drifts back to the auto-inferred shape.
    """
    sch = _response_2xx_schema(schema, "/api/v1/me/work/", "get")
    ref = sch.get("$ref", "")
    assert ref, "GET /me/work/ 200 must be a named object-envelope component (#3650)."
    component = schema["components"]["schemas"][ref.rsplit("/", 1)[-1]]
    props = component["properties"]

    expected_top_level_keys = {
        "count",
        "next",
        "previous",
        "results",
        "active_sprints",
        "due_today_count",
        "retro_action_items",
        "signals",
        "external_items",
        "external_sources",
    }
    missing = expected_top_level_keys - set(props)
    assert not missing, f"GET /me/work/ schema is missing top-level keys: {missing} (#3650)."

    # signals/external_items/external_sources are first-page-only (absent on later
    # pages) — they must not be `required`, or a page-2 response fails conformance.
    required = set(component.get("required", []))
    first_page_only = {"signals", "external_items", "external_sources"}
    assert not (first_page_only & required), (
        f"first-page-only keys must not be required: {first_page_only & required} (#3650)."
    )


def test_duration_events_response_is_event_not_task(schema: dict) -> None:
    """duration-events returns TaskDurationChangeEvent rows, not a Task (#2127)."""
    sch = _response_2xx_schema(schema, "/api/v1/tasks/{id}/duration-events/", "get")
    # Paginated: the results item ref must be the duration-change event component.
    dumped = json.dumps(sch)
    assert "TaskDurationChangeEvent" in dumped
    assert '/Task"' not in dumped, "duration-events must not reference the Task schema (#2127)."


def test_mark_all_read_returns_counter(schema: dict) -> None:
    """mark-all-read returns {updated: N}, not a Notification (#2127)."""
    sch = _response_2xx_schema(schema, "/api/v1/me/notifications/mark-all-read/", "post")
    ref = sch.get("$ref", "")
    props = schema["components"]["schemas"][ref.rsplit("/", 1)[-1]]["properties"]
    assert "updated" in props


def test_program_export_get_is_the_seed_document_not_a_program(schema: dict) -> None:
    """GET program export returns the canonical seed doc, not a Program row (#2455).

    The `pin` action was inserted between this action's stacked ``@extend_schema``
    blocks and ``def export``, so Python applied both to ``pin`` and the export
    path fell back to ``serializer_class`` — publishing ``Program``, whose
    required ``calendar_source`` the real ``{schema_version, program, projects,
    accounts}`` body has no reason to carry. That is what the nightly fuzzer's
    ``response_schema_conformance`` check caught.
    """
    op = schema["paths"]["/api/v1/programs/{id}/export/"]["get"]
    assert op.get("summary"), "GET program export must keep its summary (#2455)."
    sch = _response_2xx_schema(schema, "/api/v1/programs/{id}/export/", "get")
    assert "Program" not in json.dumps(sch), (
        "GET program export must not reference the Program schema — the body is a seed "
        "document (#2455)."
    )
    # #3706: the declared body is the seed component, no longer a free-form object.
    assert sch == {"$ref": "#/components/schemas/SeedDocument"}
    assert schema["components"]["schemas"]["SeedDocument"]["type"] == "object"


def test_program_export_post_returns_the_async_job(schema: dict) -> None:
    """POST program export queues a job: 202 ProgramExportJob, never 200 Program (#2455)."""
    op = schema["paths"]["/api/v1/programs/{id}/export/"]["post"]
    assert "202" in op["responses"], "POST program export must document its 202 (#2455)."
    assert "200" not in op["responses"], "POST program export never returns 200 (#2455)."
    ref = op["responses"]["202"]["content"]["application/json"]["schema"].get("$ref", "")
    assert ref.endswith("/ProgramExportJob"), f"expected ProgramExportJob, got {ref!r} (#2455)."


def test_program_pin_documents_the_pin_contract(schema: dict) -> None:
    """The program pin path documents pinning — not a program export bundle (#2455).

    While the export annotations were orphaned onto ``pin``, ``POST
    /programs/{id}/pin/`` publicly advertised "Queue a richer asynchronous program
    export bundle" with a ``202 ProgramExportJob`` body. Any integrator reading the
    schema was told the wrong thing about a write endpoint.
    """
    for method in ("post", "delete"):
        op = schema["paths"]["/api/v1/programs/{id}/pin/"][method]
        assert "export" not in op["summary"].lower(), (
            f"{method.upper()} program pin summary must describe pinning, not export (#2455)."
        )
        assert "202" not in op["responses"], f"{method.upper()} program pin has no 202 (#2455)."
        ref = op["responses"]["200"]["content"]["application/json"]["schema"].get("$ref", "")
        assert ref.endswith("/ProgramPinResponse"), f"expected ProgramPinResponse, got {ref!r}."
        assert "204" in op["responses"], f"{method.upper()} program pin must document 204."


# ---------------------------------------------------------------------------
# #2659 — `projectApiTokenAuth` must never appear on an operation the credentials
# unique to that scheme are refused. `McpReadableViewMixin` advertises the scheme
# at the view level; the schema must match runtime.
#
# The runtime rule changed shape in #2877 but not in outcome. It used to be
# `TokenReadOnlyMethods` refusing *every* token an unsafe method. A `legacy:full`
# personal token may now write on these views — but that credential is described by
# `personalApiTokenAuth`, which these operations already advertise via the default
# auth stack. The credentials unique to `projectApiTokenAuth` are the project- and
# program-scoped tokens, and `TokenIsOwnerScoped` still refuses those on the entire
# MCP surface (401), so the scheme stays unreachable here and the assertions below
# stand unchanged.
# ---------------------------------------------------------------------------

_UNSAFE_METHODS = ("post", "put", "patch", "delete")

# The two views that reference `ProjectApiTokenAuthentication` *directly*
# (not via `McpReadableViewMixin`) to accept a token write. They must keep
# advertising the scheme on their POST — the filter must not strip it here.
_DIRECT_TOKEN_WRITE_PATHS = frozenset(
    {
        "/api/v1/projects/{id}/task-sync/",
        "/api/v1/projects/{id}/acceptance-results/",
    }
)


def test_project_api_token_auth_absent_from_unsafe_operations(schema: dict) -> None:
    """No unsafe (write) operation may advertise `projectApiTokenAuth` (#2659).

    `McpReadableViewMixin.get_authenticators` prepends `ProjectApiTokenAuthentication`
    at the view level, so drf-spectacular's default per-view security resolution
    would attach the scheme to every method on the view, including the unsafe ones no
    project- or program-scoped token can reach (`TokenIsOwnerScoped` 401s them on this
    whole surface, #2877). `TruePPMAutoSchema.get_auth` (trueppm_api.core.openapi)
    filters those out; this is the regression pin — a scoped-token write op reappearing
    here means either that filter broke or a new MCP-readable view regained the same bug.
    """
    offenders = [
        f"{method.upper()} {path}"
        for path, methods in schema["paths"].items()
        if path not in _DIRECT_TOKEN_WRITE_PATHS
        for method, op in methods.items()
        if method in _UNSAFE_METHODS
        and isinstance(op, dict)
        and any("projectApiTokenAuth" in entry for entry in op.get("security", []))
    ]
    assert not offenders, (
        "these unsafe operations advertise `projectApiTokenAuth` though a token "
        "caller is refused at runtime (#2659): " + ", ".join(offenders[:15])
    )


def test_project_api_token_auth_still_advertised_on_safe_mcp_operation(schema: dict) -> None:
    """Sanity check the #2659 fix does not overshoot: a safe (GET) MCP-readable
    operation must keep advertising `projectApiTokenAuth`."""
    op = schema["paths"]["/api/v1/projects/{id}/"]["get"]
    schemes = {name for entry in op.get("security", []) for name in entry}
    assert "projectApiTokenAuth" in schemes, (
        "GET /api/v1/projects/{id}/ must still advertise `projectApiTokenAuth` (#2659)."
    )


@pytest.mark.parametrize("path", sorted(_DIRECT_TOKEN_WRITE_PATHS))
def test_project_api_token_auth_still_advertised_on_direct_write_views(
    schema: dict, path: str
) -> None:
    """The two direct-write token surfaces must keep the scheme on their POST (#2659).

    These reference `ProjectApiTokenAuthentication` directly rather than through
    `McpReadableViewMixin`, and pair it with `IsTokenForProject` rather than the MCP
    guards — a project/program token is exactly what they exist to accept. The #2659
    filter is scoped to the mixin and must not touch them.
    """
    op = schema["paths"][path]["post"]
    schemes = {name for entry in op.get("security", []) for name in entry}
    assert "projectApiTokenAuth" in schemes, f"{path} must keep `projectApiTokenAuth` (#2659)."


def test_pin_endpoints_document_the_limit_rejection(schema: dict) -> None:
    """Both pin paths document the 400 a client must handle (#2455).

    ``set_pin`` raises ``PinLimitReached`` -> ``400 {detail, code}``. Neither pin
    endpoint declared it, so a generated client had no typed branch for the one
    failure the endpoint actually has.
    """
    for path in ("/api/v1/projects/{id}/pin/", "/api/v1/programs/{id}/pin/"):
        op = schema["paths"][path]["post"]
        assert "400" in op["responses"], f"{path} must document the pin-limit 400 (#2455)."
        body = _declared_400_body(op["responses"]["400"]["content"]["application/json"]["schema"])
        ref = body.get("$ref", "")
        props = schema["components"]["schemas"][ref.rsplit("/", 1)[-1]]["properties"]
        assert {"detail", "code"} <= set(props), f"{path} 400 must carry detail + code (#2455)."


# ---------------------------------------------------------------------------
# #3364 — the sweep: no write operation may hide the body it requires
#
# This section is the only one in the file that reads the **generated** schema
# rather than the committed `docs/api/openapi.json`, and the departure is
# deliberate. The predicate needs the route table and the handler source, which
# the committed artifact does not carry; and generating means the gate fires the
# moment the code drifts rather than one regenerate later. `api:schema-drift`
# already binds the committed file to what the code generates, so checking the
# generated document loses nothing and catches the defect earlier.
#
# Why a sweep and not another point fix. This class has been fixed at its
# instances five times (#2840, #3286, #3324, #3281, #3319) and recurred each time, for
# the reason `regression-check` calls the most dangerous case: a guard existed
# and was structurally incapable of matching the defect. #3286's injection keys
# off `requestBody` *present*; this defect lives exactly where that predicate is
# silent, so its green was evidence about the injection mechanism and not about
# the contract. #3319's own sweep then matched the *decorator*
# `@extend_schema(request=None)` and reported "exactly 2, the complete set" —
# while 7 more operations reached the same published state by a different route
# (an all-read-only `serializer_class`, or a plain `APIView` with no
# `serializer_class` at all, with `create`/`put`/`patch` reaching for a separate
# write serializer themselves). No `request=None` anywhere, so a decorator-shaped
# search could not see them.
#
# The lesson encoded below: **the predicate is on the generated operation, not on
# how the operation got that way.** There are at least four ways to publish "no
# request body" — `request=None`, an all-read-only `serializer_class`, a plain
# `APIView` with none at all, and a `request=` handed a bare schema dict it cannot
# parse — and enumerating them is how the previous sweeps went blind.
#
# The gate got this wrong itself, twice, before it shipped, which is the strongest
# evidence for the rule and the reason both corrections are pinned by tests rather
# than described here. It first accepted a malformed `requestBody` because it asked
# `"requestBody" in operation` (see `declares_a_usable_request_body`), and it first
# read only the handler's own frame, missing the two `WorkspaceEmailSettingsView`
# writes whose body read is one hop down in `_update` (see `_handler_source`). Each
# time the sweep reported zero offenders over a tree that contained the defect.
# ---------------------------------------------------------------------------

#: Substrings that mean "this handler reads the client's request body".
#:
#: `object_body(` is the house helper (`trueppm_api.core.request_body`) and
#: `request.data` is DRF's raw accessor; `self.request.data` is the viewset form.
#: Deliberately a small literal set rather than an AST walk — a handler that
#: reaches the body through some fourth spelling is a handler this gate cannot
#: see, and widening the markers is the fix, not narrowing the assertion.
_BODY_READ_MARKERS: tuple[str, ...] = (
    "request.data",
    "self.request.data",
    "object_body(",
)

_WRITE_METHODS: tuple[str, ...] = ("post", "put", "patch", "delete")

#: Operations that read the request body but genuinely must publish no
#: `requestBody`, each with the reason. Same shape as the `# safe-constraint:`
#: escape on the migration gate, and the same honest accounting of what it buys:
#: an opt-out is a rubber stamp and cannot stop a wrong answer. What it removes is
#: the silence — before this gate, adding an eighth operation to this class
#: produced no signal anywhere in the pipeline.
#:
#: It is **empty**, and that is a finding rather than a placeholder: all 7
#: operations in the class at #3364 turned out to accept a perfectly ordinary
#: client-supplied body, including the Git webhook receiver, whose payload is the
#: provider's own event object and is now declared as such. If you are about to
#: add an entry, the bar is that the handler reads a body **no client supplies** —
#: not that declaring the shape is inconvenient.
_BODY_DECLARATION_EXEMPT: dict[tuple[str, str], str] = {}


def operation_hides_a_body_its_handler_reads(operation: dict, handler_source: str | None) -> bool:
    """The whole predicate, isolated so the negative control can drive it.

    Pure and side-effect free on purpose: the test below it plants each shape by
    hand and asserts this fires or does not. A predicate that only ever runs over
    the real tree is a predicate nobody has watched fail — which is precisely the
    standing that let #3286's green be read as evidence it was not.

    Args:
        operation: One generated OpenAPI operation object.
        handler_source: `inspect.getsource` of the method serving it, or None when
            it could not be resolved.

    Returns:
        True when the operation publishes no *usable* request body while its handler
        reads one. A handler whose source could not be read returns False — an
        unresolvable handler is reported separately rather than guessed at here.
    """
    if declares_a_usable_request_body(operation):
        return False
    if handler_source is None:
        return False
    return any(marker in handler_source for marker in _BODY_READ_MARKERS)


def declares_a_usable_request_body(operation: dict) -> bool:
    """A `requestBody` a client can actually send through, not merely a key.

    `"requestBody" in operation` is NOT this predicate, and the difference is the
    whole lesson of #3364 restated one level down. `@extend_schema(request=...)`
    accepts a serializer, an `OpenApiTypes`, an `OpenApiRequest`, or a
    `{media_type: schema}` mapping — but **not** a bare OpenAPI schema dict, which
    `responses=` does accept. Hand it one and drf-spectacular reads that dict's own
    top-level keys as media types: `{"type": ..., "additionalProperties": ...,
    "description": ...}` became three content entries named after schema keywords,
    each holding the "Unspecified request body" placeholder, and the authored schema
    was thrown away. No error, no warning.

    That shape passed the first draft of this gate. A generated client is no better
    off than with no `requestBody` at all — it is a differently-shaped absence, not a
    presence — so requiring a real media range is the only way the sweep measures the
    thing it claims to. Every media type contains a `/`; no OpenAPI schema keyword
    does, which is exactly what makes the malformed shape detectable.
    """
    body = operation.get("requestBody")
    if not isinstance(body, dict):
        return False
    content = body.get("content")
    if not isinstance(content, dict) or not content:
        return False
    return any("/" in media_type for media_type in content)


@functools.lru_cache(maxsize=1)
def _write_operation_index() -> list[tuple[str, str, dict, object]]:
    """`(path, METHOD, operation, view)` for every generated write operation.

    Cached: building this walks the whole route table twice (`get_schema` for the
    operations, `parse` for the views behind them) at ~0.8s a call, and both tests
    below want the same answer. The schema cannot change inside a session, so one
    build is the whole truth — the same reasoning as the module-scoped `schema`
    fixture at the top of this file.
    """
    from drf_spectacular.generators import SchemaGenerator

    schema = SchemaGenerator().get_schema(request=None, public=True)
    generator = SchemaGenerator()
    generator.parse(None, public=True)
    views = {
        (path, method.upper()): view
        for path, _regex, method, view in generator._get_paths_and_endpoints()
    }
    return [
        (path, method.upper(), operation, views.get((path, method.upper())))
        for path, operations in schema.get("paths", {}).items()
        for method, operation in operations.items()
        if method.lower() in _WRITE_METHODS
    ]


def _handler_source(view: object, method: str) -> str | None:
    """Source of the method serving `method`, plus any `self._helper()` it delegates to.

    `view.action` is set by drf-spectacular for viewsets and is the only thing
    that distinguishes `create` from a custom `@action` sharing the verb; a plain
    `APIView` has no `action`, and there the verb *is* the method name.

    **The one-level hop is not a refinement — without it the sweep does not cover
    its own class.** `WorkspaceEmailSettingsView.put` is
    `return self._update(request, partial=False)`; the `request.data` read is in
    `_update`, so a handler-local search sees a body-free one-liner and reports the
    operation clean. Two such operations were live in the tree when this gate was
    written and the first draft, reading one frame, reported zero offenders over
    both. #2840 is the same shape from the other direction: its roster `@action`s
    are thin wrappers around `self._mutate_membership(...)`, so deleting their
    `request=` annotations would re-open that defect with this gate still green.

    One level, matching `_handler_and_helpers_source` in
    `test_openapi_response_conformance.py`. Two has no caller in this codebase, so
    the extra reach would be untested code — and the failure mode of stopping too
    early is a false *pass*, which is why this comment exists rather than a
    tempting `# good enough`.
    """
    import inspect
    import re

    action = getattr(view, "action", None) or method.lower()
    handler = getattr(type(view), action, None)
    if handler is None:
        return None
    try:
        sources = [inspect.getsource(handler)]
    except (OSError, TypeError):  # pragma: no cover - handler without source
        return None
    for helper_name in sorted(set(re.findall(r"self\.(_\w+)\(", sources[0]))):
        helper = getattr(type(view), helper_name, None)
        if helper is None:
            continue
        try:
            sources.append(inspect.getsource(helper))
        except (OSError, TypeError):  # pragma: no cover - builtin / C helper
            continue
    return "\n".join(sources)


def test_no_write_operation_hides_the_request_body_it_requires() -> None:
    """The sweep (#3364).

    An operation with no `requestBody` tells every generated client, every MCP
    tool definition and every reader of `docs/api/openapi.json` that the endpoint
    accepts nothing. When the handler then reads `request.data` and requires a
    field, the client has no parameter to send it through — `POST /me/api-tokens/`
    requires `name` and published no way to provide it.

    The fix at each site is `@extend_schema(request=<the write serializer the
    handler actually constructs>)` — read off the handler, not off the viewset's
    `serializer_class`, which in every #3364 case was a different (all-read-only)
    shape.
    """
    offenders = []
    unresolved = []
    for path, method, operation, view in _write_operation_index():
        key = (method.lower(), path)
        if key in _BODY_DECLARATION_EXEMPT:
            continue
        if view is None:
            unresolved.append(f"{method} {path}")
            continue
        source = _handler_source(view, method)
        if "requestBody" not in operation and source is None:
            unresolved.append(f"{method} {path} ({type(view).__name__})")
            continue
        if operation_hides_a_body_its_handler_reads(operation, source):
            action = getattr(view, "action", None) or method.lower()
            offenders.append(f"{method} {path}  [{type(view).__name__}.{action}]")

    # Reported, not skipped. Every bodyless write in the tree resolves today, so a
    # new unresolvable one means this gate has gone partially blind — which is the
    # failure mode the whole section exists to refuse, and a silent `continue` is
    # how the previous three sweeps acquired it.
    assert not unresolved, (
        "these write operations could not be traced back to a handler, so the "
        f"#3364 sweep cannot see them: {sorted(unresolved)}"
    )
    assert not offenders, (
        f"{len(offenders)} write operation(s) publish no `requestBody` while the "
        "handler reads the client's body — a generated client cannot send the "
        "fields these require (#3364). Declare the real write serializer with "
        "`@extend_schema(request=...)`, or add an entry to "
        "_BODY_DECLARATION_EXEMPT with the reason:\n  " + "\n  ".join(sorted(offenders))
    )


def test_the_body_declaration_rule_fires_on_the_shape_it_guards() -> None:
    """The gate must bite — a guard that cannot fail guards nothing.

    Reproduces each of the three routes to "no `requestBody`" that #3364 found in
    the tree, and pins the shapes that must keep passing so the rule cannot be
    widened into a no-op by a later simplification. Without this, a refactor that
    broke `_handler_source` would leave the sweep green over a tree it was no
    longer reading.
    """
    reads_body = "serializer = GitAutomationUpdateSerializer(data=request.data)"
    declared = {"requestBody": {"content": {"application/json": {"schema": {}}}}}
    bodyless: dict = {}
    # What `request=<bare schema dict>` actually generates. Included here because it
    # is the shape that passed the first draft of this gate — see
    # `declares_a_usable_request_body`.
    malformed = {
        "requestBody": {
            "content": {
                "type": {"schema": {"description": "Unspecified request body"}},
                "additionalProperties": {"schema": {}},
                "description": {"schema": {}},
            }
        }
    }

    # Fires: the three real routes into the class, plus the malformed declaration.
    assert operation_hides_a_body_its_handler_reads(bodyless, reads_body), (
        "a plain APIView reading request.data must be caught"
    )
    assert operation_hides_a_body_its_handler_reads(
        bodyless, "write_serializer = MyApiTokenCreateSerializer(data=request.data)"
    ), "a viewset create() reaching past an all-read-only serializer_class must be caught"
    assert operation_hides_a_body_its_handler_reads(
        bodyless, 'body = object_body(request)\nkey = body.get("x")'
    ), "the house object_body() helper must be caught"
    assert operation_hides_a_body_its_handler_reads(malformed, reads_body), (
        "a requestBody whose content keys are schema keywords rather than media "
        "types carries no shape a client can use — it must not read as declared"
    )
    assert operation_hides_a_body_its_handler_reads({"requestBody": {}}, reads_body), (
        "a requestBody with no content at all must not read as declared"
    )
    # The delegating shape, as `_handler_source` assembles it: a one-line handler
    # whose body read lives in the helper appended after it. Pinned because the
    # first draft read only the first frame and reported both
    # WorkspaceEmailSettingsView writes clean.
    assert operation_hides_a_body_its_handler_reads(
        bodyless,
        "def put(self, request):\n    return self._update(request, partial=False)\n"
        "\ndef _update(self, request, *, partial):\n"
        "    s = WorkspaceEmailSettingsSerializer(obj, data=request.data, partial=partial)",
    ), "a handler that delegates its body read to a helper must be caught"

    # Silent: a declared body is the fixed state, and a handler that never reads
    # the body is the majority of bodyless writes (an undo, a pin, a submit).
    assert not operation_hides_a_body_its_handler_reads(declared, reads_body), (
        "declaring the body is the fix — it must stop the rule firing"
    )
    assert not operation_hides_a_body_its_handler_reads(
        bodyless, "obj = self.get_object()\nobj.undo()\nreturn Response(status=204)"
    ), "a genuinely bodyless write must not be flagged"
    assert not operation_hides_a_body_its_handler_reads(bodyless, None), (
        "an unresolvable handler is reported by the sweep, not guessed at here"
    )


def test_no_request_body_declares_a_content_key_that_is_not_a_media_type() -> None:
    """Document-wide ratchet on the malformed-declaration shape (#3364).

    Scoped wider than the sweep above on purpose. That one only inspects operations
    whose handler reads the body, so a malformed `request=` on any other operation
    would still sail past it. This asserts the property directly, over every
    operation in the document, and needs no handler to do it: a `content` key
    without a `/` is not a media range, so drf-spectacular was handed something it
    read as one and silently discarded the real schema.
    """
    offenders = []
    for path, method, operation, _view in _write_operation_index():
        content = operation.get("requestBody", {}).get("content", {})
        bogus = sorted(key for key in content if "/" not in key)
        if bogus:
            offenders.append(f"{method} {path}: content keys {bogus} are not media types")
    assert not offenders, (
        "these operations declare a request body drf-spectacular could not parse — "
        "`request=` needs a serializer, an OpenApiTypes, an OpenApiRequest, or a "
        "{media_type: schema} mapping, NOT a bare schema dict (#3364):\n  " + "\n  ".join(offenders)
    )


def test_every_body_declaration_exemption_still_describes_a_real_operation() -> None:
    """Pin the opt-out in the other direction too (#3364).

    A stale exemption is worse than none: it reads as a reviewed decision about an
    operation that may have been renamed, fixed or deleted, and it silently
    subtracts that operation from the sweep for good. Same two-way discipline as
    `_STATE_REFUSAL_OPERATIONS` above — the list is the thing to change, and
    changing it is the moment somebody re-reads the handler.
    """
    live = {(method.lower(), path) for path, method, _operation, _view in _write_operation_index()}
    stale = sorted(key for key in _BODY_DECLARATION_EXEMPT if key not in live)
    assert not stale, (
        "these _BODY_DECLARATION_EXEMPT entries name no live write operation — "
        f"the operation moved or went away, so drop them (#3364): {stale}"
    )


#: The four operations that left `_STATE_REFUSAL_OPERATIONS` in #3364, and the
#: hand-written 400 each still declares.
#:
#: They left that set because they stopped being *bodyless*, not because their 400
#: changed — but `test_every_state_refusal_400_uses_one_of_the_three_real_wire_shapes`
#: iterates that set, so leaving it silently dropped the wire-shape assertion from
#: all four. Re-pinned here rather than left to be noticed later: a 400 declared in a
#: shape the API never returns makes a generated client throw while parsing the
#: error, before it can read the message, and that is exactly as true of an
#: operation with a request body as of one without.
_BODIED_HAND_DECLARED_400S: frozenset[tuple[str, str]] = frozenset(
    {
        ("post", "/api/v1/me/api-tokens/"),
        ("post", "/api/v1/programs/{program_pk}/api-tokens/"),
        ("post", "/api/v1/projects/{project_pk}/api-tokens/"),
    }
)


@pytest.mark.parametrize(("method", "path"), sorted(_BODIED_HAND_DECLARED_400S))
def test_token_create_400s_keep_a_real_wire_shape(schema: dict, method: str, path: str) -> None:
    """Each token-create 400 must stay a field-keyed object (#3319, #3364).

    All three answer with DRF's field-keyed body — `MyApiTokenCreateSerializer` /
    `ProjectApiTokenCreateSerializer` rejecting a field — and `/me/api-tokens/`
    additionally answers a flat `{"detail"}` when the active-token cap is reached.
    The field-keyed declaration admits both, because `additionalProperties` accepts
    the `detail` key too; a declaration narrowed to `detail` alone would mis-type
    the majority case.
    """
    op = schema["paths"][path][method]
    assert "requestBody" in op, (
        f"{method.upper()} {path} must keep the requestBody #3364 declared — "
        "losing it puts this operation back in the class the sweep exists to catch."
    )
    body = op["responses"]["400"]["content"]["application/json"]["schema"]
    assert body.get("type") == "object", (
        f"{method.upper()} {path} declares a 400 in a shape the API never returns (#3319): {body}"
    )
    assert "additionalProperties" in body, (
        f"{method.upper()} {path} declares a 400 in a shape the API never returns (#3319): {body}"
    )


def _is_free_form(
    schema_node: dict, components: dict, *, _seen: frozenset[str] = frozenset()
) -> bool:
    """Mirror `isFreeForm()` in `packages/web/e2e/fixtures/openapi-schema.ts` (#3652).

    A schema that constrains nothing: `{"type": "object"}` with no `properties`
    and no composition keyword. Kept in lockstep with the TS guard's definition
    on purpose — this test and the e2e schema guard must agree on what "fixed"
    means, or a regression here could still pass the guard (or vice versa).
    """
    node = schema_node
    while "$ref" in node:
        name = node["$ref"].rsplit("/", 1)[-1]
        if name in _seen:
            return False
        _seen = _seen | {name}
        node = components[name]
    if node.get("type") != "object":
        return False
    has_composition = node.get("properties") or node.get("allOf")
    has_composition = has_composition or node.get("oneOf") or node.get("anyOf")
    return not has_composition


#: The programs + sprints operations #3652 moved off a free-form `{"type": "object"}`
#: 2xx body, plus the backlog/queue/schedule-compute/reorder operations #3681 (a
#: #3652 sub-issue) fixed the same way. Every other free-form operation the parent
#: issue measured (resources, monte-carlo, imports, time tracking, ...) is out of
#: this MR's scope — see the sub-issues filed from #3652 — and must NOT be added
#: here until it is actually fixed; this test exists to catch exactly that
#: regression in reverse.
_FREE_FORM_FIXED_BY_3652: frozenset[tuple[str, str, str]] = frozenset(
    {
        ("get", "/api/v1/programs/{id}/rollup/", "200"),
        ("get", "/api/v1/programs/{id}/schedule/", "200"),
        ("get", "/api/v1/programs/{id}/resource-contention/", "200"),
        ("get", "/api/v1/sprints/{id}/scope-changes/", "200"),
        ("post", "/api/v1/sprints/{id}/scope-changes/accept/", "200"),
        ("post", "/api/v1/sprints/{id}/scope-changes/reject/", "200"),
        ("get", "/api/v1/sprints/{id}/blocked/", "200"),
        ("post", "/api/v1/sprints/{id}/demo-list/reorder/", "200"),
        ("post", "/api/v1/sprints/{id}/reorder/", "200"),
        ("get", "/api/v1/sprints/{id}/capacity/", "200"),
        ("get", "/api/v1/sprints/{id}/incoming_carryover/", "200"),
        ("get", "/api/v1/sprints/{id}/retro/", "200"),
        ("post", "/api/v1/sprints/{id}/retro/", "200"),
        ("patch", "/api/v1/sprints/{id}/retro/", "200"),
        ("get", "/api/v1/sprints/{id}/retro-board/", "200"),
        ("post", "/api/v1/sprints/{id}/retro-board/", "201"),
        ("get", "/api/v1/sprints/{id}/pulse/", "200"),
        ("put", "/api/v1/sprints/{id}/pulse/", "200"),
        ("get", "/api/v1/sprints/{id}/pulse-trend/", "200"),
        ("get", "/api/v1/sprints/{id}/retrospective/prior/", "200"),
        (
            "post",
            "/api/v1/sprints/{id}/retrospective/action-items/{item_pk}/promote/",
            "201",
        ),
        (
            "post",
            "/api/v1/sprints/{id}/retrospective/action-items/{item_pk}/pull-to-sprint/",
            "200",
        ),
        ("get", "/api/v1/sprints/{id}/burndown/", "200"),
        # #3686 (sub-issue H of #3652): workspace email test-send's 200.
        ("post", "/api/v1/workspace/email-settings/send-test/", "200"),
        # #3681 (#3652 sub-issue C): backlog/queue/schedule-compute/reorder.
        ("get", "/api/v1/projects/{id}/product-backlog/", "200"),
        ("post", "/api/v1/projects/{id}/product-backlog/auto-rank/", "200"),
        ("post", "/api/v1/projects/{id}/product-backlog/reorder/", "200"),
        ("post", "/api/v1/projects/{id}/queue/reorder/", "200"),
        ("post", "/api/v1/projects/{id}/schedule/", "202"),
        ("post", "/api/v1/projects/{id}/sync/", "200"),
        ("post", "/api/v1/projects/{id}/acceptance-results/", "200"),
        ("post", "/api/v1/tasks/{id}/reorder/", "200"),
        # #3855: the last waived free-form operation, project-resource delete.
        ("delete", "/api/v1/project-resources/{id}/", "200"),
        ("delete", "/api/v1/project-resources/{id}/", "409"),
    }
)


@pytest.mark.parametrize(("method", "path", "status_code"), sorted(_FREE_FORM_FIXED_BY_3652))
def test_3652_operations_no_longer_declare_a_free_form_body(
    schema: dict, method: str, path: str, status_code: str
) -> None:
    """Each programs/sprints operation #3652 fixed must stay a real object (#3652).

    Regenerating the schema from a future edit that drops the `@extend_schema`
    override (or replaces the serializer with a bare `OpenApiTypes.OBJECT`
    again) would pass `api:schema-drift` — drift only proves the committed file
    matches what the code generates, not that either one is still typed. This
    is the #1329-style guard against that: it reads the committed artifact and
    asserts the fix is still there.
    """
    components = schema["components"]["schemas"]
    op = schema["paths"][path][method]
    body = op["responses"][status_code]["content"]["application/json"]["schema"]
    assert not _is_free_form(body, components), (
        f"{method.upper()} {path} ({status_code}) regressed to a free-form body "
        f"the #3652 fix removed: {body}"
    )


@pytest.mark.parametrize("component", ["Task", "TaskWriteResponse"])
@pytest.mark.parametrize(
    "field", ["blocked_by", "blocking_task_detail", "milestone_rollup", "custom_fields"]
)
def test_3855_task_derived_fields_are_not_free_form(
    schema: dict, component: str, field: str
) -> None:
    """The four task fields #3855 typed must not slip back to a bare object."""
    components = schema["components"]["schemas"]
    node = components[component]["properties"][field]
    if field == "custom_fields":
        # A typed map: free of named properties by design, but its values are declared.
        assert node["additionalProperties"].get("oneOf"), node
    else:
        assert not _is_free_form(node, components), f"{component}.{field} is free-form: {node}"


def test_login_declares_401_and_403_detail_envelope(schema: dict) -> None:
    """POST /auth/token/ types both refusals it returns at runtime (#4590)."""
    responses = schema["paths"]["/api/v1/auth/token/"]["post"]["responses"]
    for code in ("401", "403"):
        assert code in responses, f"login does not declare {code}"
        ref = responses[code]["content"]["application/json"]["schema"]["$ref"]
        component = schema["components"]["schemas"][ref.rsplit("/", 1)[-1]]
        assert component["required"] == ["detail"]
        assert component["properties"]["detail"]["type"] == "string"


def test_workspace_logo_writes_declare_auth_and_refusals(schema: dict) -> None:
    """Logo writes are authenticated and declare every refusal they return (#4590)."""
    ops = schema["paths"]["/api/v1/workspace/logo/"]
    assert ops["get"]["security"] == []  # the public serve surface stays anonymous
    for method, extra in (("post", {"413", "415"}), ("delete", set())):
        op = ops[method]
        assert op["security"], f"{method} must not be advertised as anonymous"
        assert {"401", "403"} | extra <= set(op["responses"])


def test_workspace_logo_413_and_415_declare_file_message_body(schema: dict) -> None:
    """The 413/415 bodies are ``{"file": "<message>"}``, not a bare description."""
    post = schema["paths"]["/api/v1/workspace/logo/"]["post"]
    for code in ("413", "415"):
        ref = post["responses"][code]["content"]["application/json"]["schema"]["$ref"]
        component = schema["components"]["schemas"][ref.rsplit("/", 1)[-1]]
        assert component["required"] == ["file"]
        assert component["properties"]["file"]["type"] == "string"


@pytest.mark.django_db
def test_every_anonymous_operation_resolves_to_a_view_that_allows_any(schema: dict) -> None:
    """Each ``security: []`` operation must be anonymous for *that method* (#3848).

    ``PUBLIC_PATHS`` is path-level, so a path with one public method used to mark
    its authenticated writes anonymous too. Resolve each such operation to its view
    and require that every permission the view returns for the method admits an
    anonymous caller (DRF ANDs them, so one ``AllowAny`` among others is not enough).
    """
    import re

    from django.contrib.auth.models import AnonymousUser
    from django.urls import Resolver404, resolve
    from rest_framework.test import APIRequestFactory

    factory = APIRequestFactory()
    checked = 0
    for path, ops in schema["paths"].items():
        for method, op in ops.items():
            if method not in ("get", "post", "put", "patch", "delete") or op.get("security") != []:
                continue
            concrete = re.sub(r"\{[^}]+\}", "00000000-0000-0000-0000-000000000001", path)
            try:
                match = resolve(concrete)
            except Resolver404:
                pytest.fail(f"{method.upper()} {path} is security:[] but does not resolve")
            view = match.func.cls(**getattr(match.func, "initkwargs", {}))
            view.action_map = getattr(match.func, "actions", {})  # type: ignore[attr-defined]
            view.action = view.action_map.get(method)  # type: ignore[attr-defined]
            raw = getattr(factory, method)(concrete)
            view.request = raw  # some views branch on request.method in get_authenticators
            view.request = view.initialize_request(raw)
            view.kwargs = match.kwargs
            view.format_kwarg = None
            perms = view.get_permissions()
            anon = view.initialize_request(raw)
            anon.user = AnonymousUser()
            assert all(p.has_permission(anon, view) for p in perms), (
                f"{method.upper()} {path} is advertised as anonymous but its view "
                f"refuses an anonymous caller: {[type(p).__name__ for p in perms]}"
            )
            checked += 1
    assert checked, "no anonymous operations found — the check is vacuous"


# ---------------------------------------------------------------------------
# #3847 — the membership/ownership surface refuses API tokens at runtime through
# mixins and per-action `get_permissions`, not a static `permission_classes` entry.
# The schema must say so: no `personalApiTokenAuth`, and the refusal 403 declared.
# ---------------------------------------------------------------------------


def test_a_human_only_refusal_documents_its_own_reason(schema: dict) -> None:
    """These 403s are marked ``identity``, and say which decision takes a person."""
    for path in (
        "/api/v1/projects/{id}/commit/",
        "/api/v1/projects/{project_pk}/baselines/{baseline_pk}/activate/",
        "/api/v1/projects/{project_pk}/baseline-decisions/",
    ):
        refused = schema["paths"][path]["post"]["responses"]["403"]
        props = refused["content"]["application/json"]["schema"]["properties"]
        assert "requires a person" in props["detail"]["example"], path
        assert props["refusal"]["properties"]["reason"]["example"] == "identity", path


_TOKEN_REFUSED_OPERATIONS = [
    ("post", "/api/v1/workspace/invites/"),
    ("delete", "/api/v1/workspace/invites/{invite_id}/"),
    ("post", "/api/v1/workspace/invites/{invite_id}/resend/"),
    ("patch", "/api/v1/workspace/members/{user_id}/"),
    ("post", "/api/v1/workspace/groups/"),
    ("post", "/api/v1/projects/{project_pk}/members/"),
    ("patch", "/api/v1/projects/{project_pk}/members/{id}/"),
    ("post", "/api/v1/programs/{program_pk}/members/"),
    ("post", "/api/v1/projects/{id}/transfer/"),
    ("post", "/api/v1/programs/{id}/transfer-sponsorship/"),
]


@pytest.mark.parametrize(("method", "path"), _TOKEN_REFUSED_OPERATIONS)
def test_token_refused_membership_operation_does_not_advertise_token_auth(
    schema: dict, method: str, path: str
) -> None:
    op = schema["paths"][path][method]
    schemes = {name for entry in op.get("security", []) for name in entry}
    assert "personalApiTokenAuth" not in schemes, (method, path, schemes)
    assert "projectApiTokenAuth" not in schemes, (method, path, schemes)
    refusal = op["responses"]["403"]["content"]["application/json"]["schema"]["properties"]
    assert "refusal" in refusal, (method, path)


def test_token_readable_membership_operation_keeps_token_auth(schema: dict) -> None:
    """The guard is per-method: a GET on the invite list stays token-readable."""
    op = schema["paths"]["/api/v1/workspace/invites/"]["get"]
    schemes = {name for entry in op.get("security", []) for name in entry}
    assert "personalApiTokenAuth" in schemes


def test_fuzzed_400_bodies_match_the_published_schema(schema: dict) -> None:
    """The three refusals the nightly ``api:fuzz`` found off-schema (#5093)."""
    cases = [
        (
            "/api/v1/projects/{id}/views/",
            "patch",
            {"non_field_errors": ["Send at least one field."]},
        ),
        ("/api/v1/projects/{id}/views/apply-seed/", "post", {"detail": "JSON parse error"}),
        (
            "/api/v1/projects/{id}/views/apply-seed/",
            "post",
            {"code": "last_plan_layout", "detail": "Plan needs at least one layout."},
        ),
        ("/api/v1/programs/{id}/remove-sample/", "post", {"detail": "This program is not."}),
    ]
    for path, method, body in cases:
        declared = schema["paths"][path][method]["responses"]["400"]["content"]
        jsonschema.validate(
            body,
            {**declared["application/json"]["schema"], "components": schema["components"]},
        )


def test_only_the_400_shared_idempotency_response_admits_the_nul_byte_body(
    schema: dict,
) -> None:
    """``IdempotencyKeyConflict`` is a 422 with the same content as the 400 (#5294).

    Selecting the shared response by content widened both; the NUL-byte refusal is
    only ever a 400.
    """
    responses = schema["components"]["responses"]
    too_long = responses["IdempotencyKeyTooLong"]["content"]["application/json"]["schema"]
    assert _NUL_BYTE_ERROR_REF in too_long["anyOf"]
    assert "NulByteError" not in json.dumps(responses["IdempotencyKeyConflict"])


def test_non_project_time_entry_post_requires_a_non_task_category(schema: dict) -> None:
    """POST /me/time-entries/ is non-project only: ``category`` is required, never ``task``."""
    body = schema["paths"]["/api/v1/me/time-entries/"]["post"]["requestBody"]["content"][
        "application/json"
    ]["schema"]
    ref = body["$ref"].rsplit("/", 1)[-1]
    comp = schema["components"]["schemas"][ref]
    assert "category" in comp["required"]
    cat = comp["properties"]["category"]
    cat = schema["components"]["schemas"][cat["$ref"].rsplit("/", 1)[-1]] if "$ref" in cat else cat
    assert set(cat["enum"]) == {"pto", "admin", "training"}


def test_every_declared_400_admits_the_input_refusal_body(schema: dict) -> None:
    """The exception handler's UUID / surrogate / parse-error 400s validate everywhere (#5299)."""
    import jsonschema

    bodies = [
        {"detail": "A value in the request is not a valid UUID.", "code": "invalid_uuid"},
        {
            "detail": "Text values must not contain unpaired surrogate characters.",
            "code": "unpaired_surrogate",
        },
        {"detail": "JSON parse error", "code": "parse_error"},
    ]
    checked = 0
    for path, ops in schema["paths"].items():
        for method, op in ops.items():
            response = op.get("responses", {}).get("400") if isinstance(op, dict) else None
            if not isinstance(response, dict):
                continue
            if "$ref" in response:
                response = schema["components"]["responses"][response["$ref"].rsplit("/", 1)[-1]]
            media = response.get("content", {}).get("application/json")
            if media is None:
                continue  # a 400 declared with no body schema constrains nothing
            declared = media["schema"]
            for body in bodies:
                try:
                    jsonschema.validate(body, {**declared, "components": schema["components"]})
                except jsonschema.ValidationError as exc:
                    raise AssertionError(f"{method.upper()} {path} rejects {body}") from exc
            checked += 1
    assert checked > 200
