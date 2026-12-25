"""The single WS event scanner: what the API broadcasts, what the web app handles (#3775).

Why this module exists rather than a second scan somewhere else. Three independent
audits each found a *different slice of one class* — a `broadcast_board_event()`
event type with no frontend consumer (#2847: `label_*`, `task_relation_created`,
`sprint_reranked`, `project_restored`; #3245: `project_calendar_changed`; the 0.4
pre-release pass: `task_relation_updated/_deleted`, the signal-privacy ceiling
events, the velocity-suggestion events). None was looking for the others' findings
and none could have found them, because the only mechanism was convention plus
review. A conformance test for exactly this was proposed in #2845's fix plan and
never built.

The emitter half is **not** a new scan. It is the AST sweep that
``test_ws_event_type_set_is_frozen`` has used since #1019, moved here verbatim so
the freeze guard and this gate can never disagree about what the API emits — a
second, divergent scanner is how the two halves of a contract drift apart in the
first place. In particular it still follows ONE level of wrapper indirection
(#1381): a helper that forwards one of its *parameters* into a broadcast helper's
``event_type`` slot is itself an emitter, and its real event types are the
literals at its own call sites (``taskruns/tracker.py:_broadcast``,
``retro_board_services.py:_broadcast``).

Consumed by two entry points, which is the point of it being a module:

* ``tests/apps/sync/test_broadcast.py`` — runs in ``api:test``, which is gated on
  ``changes: packages/api/**``.
* ``scripts/check-ws-handler-conformance.sh`` — the ``lint:ws-handler-conformance``
  CI job, which runs unconditionally. A deleted handler is a **web-only** diff, so
  a pytest-only gate would be blind to exactly the edit that breaks it.

Everything here is stdlib-only and imports no Django, so the alpine gate job can
load it with nothing installed.
"""

from __future__ import annotations

import ast
import pathlib
import re
from collections.abc import Mapping
from dataclasses import dataclass, field

BROADCAST_HELPERS = frozenset({"broadcast_board_event", "abroadcast_board_event"})


class ScanError(RuntimeError):
    """The scanner could not run, or ran and inspected nothing.

    Raised for setup faults and for vacuity — zero broadcast call sites, zero
    handler registrations, an ``on(...)`` form the parser cannot read. A gate that
    reports OK because it tested nothing is worse than no gate, so these are a
    distinct failure (exit 2) from a real violation (exit 1) and are never
    swallowed.
    """


# ---------------------------------------------------------------------------
# Emitter half — the #1019 / #1381 AST sweep.
# ---------------------------------------------------------------------------


def callee_name(call: ast.Call) -> str | None:
    func = call.func
    if isinstance(func, ast.Attribute):
        return func.attr
    if isinstance(func, ast.Name):
        return func.id
    return None


def str_const(node: ast.expr | None) -> str | None:
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value
    return None


def event_type_arg(call: ast.Call) -> ast.expr | None:
    """The node in a helper call's ``event_type`` slot (2nd positional / kw)."""
    if len(call.args) >= 2:
        return call.args[1]
    for kw in call.keywords:
        if kw.arg == "event_type":
            return kw.value
    return None


def find_broadcast_wrappers(tree: ast.Module) -> dict[str, list[tuple[str, int]]]:
    """Pass 1 — wrapper functions in one module.

    A wrapper forwards one of its *parameters* into a helper's ``event_type`` slot.
    Returns, per wrapper name, the parameter name and the positional index that
    parameter occupies at the wrapper's call sites — a bound method drops
    ``self``/``cls``, so the call-site index is one less than the def index.
    """
    wrappers: dict[str, list[tuple[str, int]]] = {}
    for fn in ast.walk(tree):
        if not isinstance(fn, ast.FunctionDef | ast.AsyncFunctionDef):
            continue
        params = [a.arg for a in fn.args.posonlyargs] + [a.arg for a in fn.args.args]
        is_method = bool(params) and params[0] in {"self", "cls"}
        for sub in ast.walk(fn):
            if not isinstance(sub, ast.Call) or callee_name(sub) not in BROADCAST_HELPERS:
                continue
            ev = event_type_arg(sub)
            if isinstance(ev, ast.Name) and ev.id in params:
                def_index = params.index(ev.id)
                wrappers.setdefault(fn.name, []).append(
                    (ev.id, def_index - 1 if is_method else def_index)
                )
    return wrappers


def wrapper_call_literals(call: ast.Call, slots: list[tuple[str, int]]) -> set[str]:
    """Event-type literals passed at one wrapper call site, positionally or by keyword."""
    found: set[str] = set()
    for param_name, call_index in slots:
        if 0 <= call_index < len(call.args):
            lit = str_const(call.args[call_index])
            if lit is not None:
                found.add(lit)
        for kw in call.keywords:
            if kw.arg == param_name:
                lit = str_const(kw.value)
                if lit is not None:
                    found.add(lit)
    return found


def literals_in_module(tree: ast.Module, wrappers: dict[str, list[tuple[str, int]]]) -> set[str]:
    """Pass 2 — literals from direct helper calls and from calls to a known wrapper."""
    found: set[str] = set()
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call):
            continue
        name = callee_name(node)
        if name in BROADCAST_HELPERS:
            lit = str_const(event_type_arg(node))
            if lit is not None:
                found.add(lit)
        elif name in wrappers:
            found |= wrapper_call_literals(node, wrappers[name])
    return found


def count_broadcast_call_sites(tree: ast.Module) -> int:
    """Direct calls to a broadcast helper in one module — the vacuity denominator."""
    return sum(
        1
        for node in ast.walk(tree)
        if isinstance(node, ast.Call) and callee_name(node) in BROADCAST_HELPERS
    )


def broadcast_event_types_in_source(api_src: pathlib.Path) -> set[str]:
    """AST-scan an API source tree for literal event types reaching the broadcast helpers.

    Raises:
        ScanError: the tree holds no ``broadcast_board_event()`` call site at all,
            which means the helper was renamed or the path is wrong. Returning an
            empty set there would make every downstream check pass vacuously.
    """
    if not api_src.is_dir():
        raise ScanError(f"API source tree not found: {api_src}")
    found: set[str] = set()
    call_sites = 0
    for path in sorted(api_src.rglob("*.py")):
        tree = ast.parse(path.read_text(encoding="utf-8"), str(path))
        wrappers = find_broadcast_wrappers(tree)
        found |= literals_in_module(tree, wrappers)
        call_sites += count_broadcast_call_sites(tree)
    if call_sites == 0:
        raise ScanError(
            f"found no broadcast_board_event() call sites under {api_src}. The scanner "
            "is broken or the helper was renamed; a gate that inspects nothing must "
            "not report success."
        )
    return found


# ---------------------------------------------------------------------------
# Handler half — the `on(...)` registration table in useProjectWebSocket.ts.
# ---------------------------------------------------------------------------

# `on(` not preceded by a word char, `.` or `$`, so a member call (`socket.on(`)
# or an identifier ending in "on" can never be mistaken for a registration.
_ON_CALL_RE = re.compile(r"(?<![\w.$])on\(")
# The same call with its first argument, which must be a string literal or an
# array literal of them. Anything else is a ScanError, not a silent skip. Run
# against MASKED source, where every literal's content is an opaque token, so the
# bracket/quote classes below can never run past a delimiter that lived in text.
_ON_ARG_RE = re.compile(r"(?<![\w.$])on\(\s*(\[[^\]]*\]|'[^']*'|\"[^\"]*\")", re.S)
_STRING_TOKEN_RE = re.compile("\x00(\\d+)\x00")
_EVENT_NAME_RE = re.compile(r"[A-Za-z0-9_]+")


def mask_ts_source(source: str) -> tuple[str, list[str]]:
    """Blank comments and replace every string literal's *content* with an opaque token.

    Returns the masked source and the literal contents, indexed by token.

    Two failure modes this closes, both of which make a real gap read as covered:

    1. **Comments.** The hook opens with a doc block naming most event types in
       prose, so a regex over raw source would "find" a handler for an event that
       appears only in a sentence about it.
    2. **String literals.** ``on(`` inside a *string* — an error message, a log
       line, a doc string in the code — is not a registration, but it looks
       exactly like one to a scanner that only strips comments. That is the
       silent-false-pass this whole gate exists to prevent, one level up: it would
       mask a genuine ``emitted-no-handler`` finding.

    Masking the content rather than deleting the literal keeps the quotes in
    place, so an ``on('x', …)`` argument is still parseable — the token just has
    to be looked up afterwards. Newlines are preserved throughout so reported line
    numbers stay true. Template literals are treated as strings.
    """
    out: list[str] = []
    literals: list[str] = []
    i = 0
    n = len(source)
    while i < n:
        ch = source[i]
        if ch == "/" and i + 1 < n and source[i + 1] == "*":
            end = source.find("*/", i + 2)
            block = source[i : n if end < 0 else end + 2]
            out.append("\n" * block.count("\n"))
            i = n if end < 0 else end + 2
            continue
        if ch == "/" and i + 1 < n and source[i + 1] == "/":
            end = source.find("\n", i)
            i = n if end < 0 else end
            continue
        if ch in "\"'`":
            quote = ch
            i += 1
            body: list[str] = []
            while i < n:
                if source[i] == "\\":
                    body.append(source[i : i + 2])
                    i += 2
                    continue
                if source[i] == quote:
                    i += 1
                    break
                body.append(source[i])
                i += 1
            content = "".join(body)
            out.append(f"{quote}\x00{len(literals)}\x00{quote}")
            out.append("\n" * content.count("\n"))
            literals.append(content)
            continue
        out.append(ch)
        i += 1
    return "".join(out), literals


def handler_registrations_in_source(ts_path: pathlib.Path) -> list[str]:
    """Every event type an ``on(...)`` call registers, in source order, with duplicates.

    Duplicates are deliberately **not** collapsed. ``on()`` is additive
    since #3050, so a second registration for a type runs alongside the first
    (double invalidation) — almost certainly a mistake. Callers surface it as a
    finding; a ``set()`` here would erase it.

    Reads MASKED source (see :func:`mask_ts_source`), so neither a comment nor a
    string literal can contribute a registration that is not one.

    Raises:
        ScanError: the file is missing, registers nothing, or contains an
            ``on(...)`` whose first argument is not a literal the parser can read.
    """
    if not ts_path.is_file():
        raise ScanError(f"WS handler module not found: {ts_path}")
    masked, literals = mask_ts_source(ts_path.read_text(encoding="utf-8"))

    calls = list(_ON_CALL_RE.finditer(masked))
    parsed = list(_ON_ARG_RE.finditer(masked))
    if not calls:
        raise ScanError(
            f"found no on(...) handler registrations in {ts_path}. The registration "
            "table moved or was renamed; a gate that inspects nothing must not "
            "report success."
        )
    if len(calls) != len(parsed):
        unreadable = sorted(
            {masked.count("\n", 0, m.start()) + 1 for m in calls}
            - {masked.count("\n", 0, m.start()) + 1 for m in parsed}
        )
        raise ScanError(
            f"{ts_path}: {len(calls) - len(parsed)} on(...) call(s) pass an event type "
            f"the scanner cannot read as a literal (line(s): {unreadable}). Register "
            "with a string literal or an array of them, or teach this parser the new "
            "form — an unreadable registration would otherwise read as no handler."
        )

    registrations: list[str] = []
    for match in parsed:
        for index in _STRING_TOKEN_RE.findall(match.group(1)):
            value = literals[int(index)]
            if not _EVENT_NAME_RE.fullmatch(value):
                raise ScanError(
                    f"{ts_path}: on(...) registers {value!r}, which is not a valid event "
                    "type name. Either the call is not a handler registration or the "
                    "event type is computed — both would silently distort the scan."
                )
            registrations.append(value)
    if not registrations:
        raise ScanError(f"{ts_path}: on(...) calls were found but none named an event type.")
    return registrations


# ---------------------------------------------------------------------------
# Payload keys — what the server emits vs what the handlers read (#3794).
# ---------------------------------------------------------------------------

_Function = ast.FunctionDef | ast.AsyncFunctionDef


def _payload_arg(call: ast.Call) -> ast.expr | None:
    """The node in a helper call's ``payload`` slot (3rd positional / kw)."""
    if len(call.args) >= 3:
        return call.args[2]
    return next((kw.value for kw in call.keywords if kw.arg == "payload"), None)


def _assigned_values(scope: ast.AST, name: str) -> list[ast.expr]:
    """Every expression that can bind ``name`` inside ``scope``, nested functions included.

    Covers assignments, a parameter default (``def _emit(pay=delta)``) and a loop
    over a list the function builds (``for payload in changed``).
    """
    values: list[ast.expr] = []
    for node in ast.walk(scope):
        if isinstance(node, ast.Assign):
            if any(isinstance(t, ast.Name) and t.id == name for t in node.targets):
                values.append(node.value)
        elif (
            isinstance(node, ast.AnnAssign)
            and isinstance(node.target, ast.Name)
            and node.target.id == name
            and node.value is not None
        ):
            values.append(node.value)
        elif isinstance(node, _Function):
            positional = node.args.posonlyargs + node.args.args
            defaults = node.args.defaults
            pairs = zip(positional[len(positional) - len(defaults) :], defaults, strict=True)
            values.extend(d for a, d in pairs if a.arg == name)
        elif (
            isinstance(node, ast.For)
            and isinstance(node.target, ast.Name)
            and node.target.id == name
            and isinstance(node.iter, ast.Name)
        ):
            values.extend(
                c.args[0]
                for c in ast.walk(scope)
                if isinstance(c, ast.Call)
                and len(c.args) == 1
                and isinstance(c.func, ast.Attribute)
                and c.func.attr == "append"
                and isinstance(c.func.value, ast.Name)
                and c.func.value.id == node.iter.id
            )
    return values


def _dict_keys(expr: ast.expr | None, scope: ast.AST, tree: ast.Module, seen: set[str]) -> set[str]:
    """The literal keys ``expr`` can be shown to carry. Anything unreadable adds nothing.

    Under-reporting is the safe direction: a key the scan cannot see reads as "not
    emitted" and fails the gate, where a waiver has to say why. It never invents a
    key, so it cannot turn a real rename into a pass.
    """
    if isinstance(expr, ast.Dict):
        keys: set[str] = set()
        for key, value in zip(expr.keys, expr.values, strict=True):
            if key is None:  # ** spread
                keys |= _dict_keys(value, scope, tree, seen)
            elif (literal := str_const(key)) is not None:
                keys.add(literal)
        return keys
    if isinstance(expr, ast.IfExp):
        return _dict_keys(expr.body, scope, tree, seen) | _dict_keys(expr.orelse, scope, tree, seen)
    if isinstance(expr, ast.Name) and expr.id not in seen:
        seen = seen | {expr.id}
        keys = set()
        for value in _assigned_values(scope, expr.id):
            keys |= _dict_keys(value, scope, tree, seen)
        for node in ast.walk(scope):  # name["key"] = ...
            if (
                isinstance(node, ast.Subscript)
                and isinstance(node.ctx, ast.Store)
                and isinstance(node.value, ast.Name)
                and node.value.id == expr.id
                and (literal := str_const(node.slice)) is not None
            ):
                keys.add(literal)
        return keys
    if isinstance(expr, ast.Call) and (name := callee_name(expr)) and name not in seen:
        keys = set()
        for fn in ast.walk(tree):  # a payload builder defined in the same module
            if isinstance(fn, _Function) and fn.name == name:
                for node in ast.walk(fn):
                    if isinstance(node, ast.Return):
                        keys |= _dict_keys(node.value, fn, tree, seen | {name})
        return keys
    return set()


def _event_names(expr: ast.expr | None, scope: ast.AST) -> set[str]:
    """Event names ``expr`` can evaluate to: a literal, a conditional, or a local variable."""
    if (literal := str_const(expr)) is not None:
        return {literal}
    if isinstance(expr, ast.IfExp):
        return _event_names(expr.body, scope) | _event_names(expr.orelse, scope)
    if isinstance(expr, ast.Name):
        return set().union(
            *(_event_names(v, scope) for v in _assigned_values(scope, expr.id) if v is not expr)
        )
    return set()


def _wrapper_payload_slots(tree: ast.Module) -> dict[str, tuple[str, int]]:
    """Per wrapper name, the parameter it forwards into the ``payload`` slot and its index."""
    slots: dict[str, tuple[str, int]] = {}
    for fn in ast.walk(tree):
        if not isinstance(fn, _Function):
            continue
        params = [a.arg for a in fn.args.posonlyargs] + [a.arg for a in fn.args.args]
        offset = 1 if params and params[0] in {"self", "cls"} else 0
        for sub in ast.walk(fn):
            if isinstance(sub, ast.Call) and callee_name(sub) in BROADCAST_HELPERS:
                payload = _payload_arg(sub)
                if isinstance(payload, ast.Name) and payload.id in params:
                    slots[fn.name] = (payload.id, params.index(payload.id) - offset)
    return slots


def emitted_payload_keys(api_src: pathlib.Path) -> dict[str, set[str]]:
    """``{event_type: keys}`` — the union over every readable emit site of that event."""
    emitted: dict[str, set[str]] = {}
    for path in sorted(api_src.rglob("*.py")):
        tree = ast.parse(path.read_text(encoding="utf-8"), str(path))
        wrappers = find_broadcast_wrappers(tree)
        payload_slots = _wrapper_payload_slots(tree)
        # Outermost enclosing function per call, so a deferred on_commit closure still
        # sees the names its parent bound. ast.walk is breadth-first: first wins.
        scopes: dict[ast.Call, ast.AST] = {}
        for fn in ast.walk(tree):
            if isinstance(fn, _Function):
                for n in ast.walk(fn):
                    if isinstance(n, ast.Call):
                        scopes.setdefault(n, fn)
        for n in ast.walk(tree):
            if isinstance(n, ast.Call):
                scopes.setdefault(n, tree)
        for call, scope in scopes.items():
            name = callee_name(call)
            events: set[str] = set()
            payload: ast.expr | None = None
            if name in BROADCAST_HELPERS:
                events = _event_names(event_type_arg(call), scope)
                payload = _payload_arg(call)
            elif name in wrappers:
                events = wrapper_call_literals(call, wrappers[name])
                if name in payload_slots:
                    param, index = payload_slots[name]
                    if 0 <= index < len(call.args):
                        payload = call.args[index]
                    else:
                        payload = next((k.value for k in call.keywords if k.arg == param), None)
            if not events:
                continue
            keys = _dict_keys(payload, scope, tree, set())
            for event in events:
                emitted.setdefault(event, set()).update(keys)
    return emitted


def _call_span(masked: str, open_paren: int) -> str:
    """The text between ``on(``'s parentheses. Strings are masked, so counting is safe."""
    depth = 0
    for i in range(open_paren, len(masked)):
        if masked[i] == "(":
            depth += 1
        elif masked[i] == ")":
            depth -= 1
            if depth == 0:
                return masked[open_paren + 1 : i]
    raise ScanError("unbalanced parentheses in an on(...) call")


# The handler argument: an inline arrow, capturing its first parameter (if any).
_ARROW_RE = re.compile(
    r"\s*,\s*(?:async\s+)?(?:\(\s*(?:([A-Za-z_$][\w$]*)\b[^()]*)?\)|([A-Za-z_$][\w$]*))\s*=>",
    re.S,
)


def handler_payload_reads_in_source(ts_path: pathlib.Path) -> list[tuple[list[str], set[str]]]:
    """``[(event_types, payload keys read), ...]``, one entry per ``on(...)`` call.

    Only top-level keys are collected. Every use of the payload parameter has to be
    one this can read (``p.key``, ``p?.key``, ``p['key']``, ``(p as {...}).key``).

    Raises:
        ScanError: a handler is not an inline arrow, or uses its payload in another
            way (passed whole, destructured, spread, inside a template literal).
            Reading that as "no keys" would pass the gate on an unchecked handler.
    """
    masked, literals = mask_ts_source(ts_path.read_text(encoding="utf-8"))
    results: list[tuple[list[str], set[str]]] = []
    for match in _ON_ARG_RE.finditer(masked):
        line = masked.count("\n", 0, match.start()) + 1
        events = [literals[int(i)] for i in _STRING_TOKEN_RE.findall(match.group(1))]
        open_paren = masked.index("(", match.start())
        span = _call_span(masked, open_paren)
        rest = span[match.end(1) - open_paren - 1 :]
        arrow = _ARROW_RE.match(rest)
        if arrow is None:
            raise ScanError(
                f"{ts_path}:{line}: the on(...) handler is not an inline arrow function, "
                "so the payload keys it reads cannot be checked."
            )
        param = arrow.group(1) or arrow.group(2)
        if param is None:
            results.append((events, set()))
            continue
        body = rest[arrow.end() :]
        ident = rf"(?<![\w$.]){re.escape(param)}(?![\w$])"
        # `payload:` as an object-literal key or type member is not a use.
        use_re = re.compile(rf"{ident}(?!\s*:)")
        read_re = re.compile(
            rf"\(\s*{ident}\s+as\s+\{{[^{{}}]*\}}\s*\)\s*\??\.\s*(?P<cast>[\w$]+)"
            rf"|{ident}\s*(?:\?\.|\.)\s*(?P<dot>[A-Za-z_$][\w$]*)"
            rf"|{ident}\s*(?:\?\.)?\[\s*(?P<q>['\"])\x00(?P<idx>\d+)\x00(?P=q)\s*\]"
        )
        keys: set[str] = set()
        for read in read_re.finditer(body):
            if read.group("idx") is not None:
                keys.add(literals[int(read.group("idx"))])
            else:
                keys.add(read.group("cast") or read.group("dot"))
        leftover = use_re.search(read_re.sub(" ", body))
        interpolated = any(
            re.search(rf"\$\{{[^}}]*{ident}", literals[int(i)])
            for i in _STRING_TOKEN_RE.findall(body)
        )
        if leftover or interpolated:
            raise ScanError(
                f"{ts_path}:{line}: the handler for {events} uses `{param}` in a way the "
                "payload-key check cannot read. Access each key as "
                f"`{param}.key` (or teach the parser the new form)."
            )
        results.append((events, keys))
    return results


# ---------------------------------------------------------------------------
# The ledger and the conformance evaluation.
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class Waiver:
    """One deliberately-unreconciled event: why, and the issue that removes it."""

    reason: str
    issue: int


@dataclass(frozen=True)
class WaiverLedger:
    """The ratchet. ``unhandled`` is emitted-with-no-handler; ``unemitted`` is the reverse.

    Each budget must equal its dict's length. That is what makes the list
    shrink-only in practice: adding an entry costs a visible ``+1`` on the budget
    line, and deleting one reds the gate until the budget comes down in the same
    MR. The staleness checks in :func:`evaluate` do the other half — a waiver
    whose event has since acquired a handler, or stopped being emitted, fails.
    """

    unhandled: Mapping[str, Waiver]
    unemitted: Mapping[str, Waiver]
    unhandled_budget: int
    unemitted_budget: int
    # ``"event_type.key"`` -> why the handler may read a key no emit site shows (#3794).
    unsent: Mapping[str, Waiver] = field(default_factory=dict)
    unsent_budget: int = 0


@dataclass(frozen=True)
class Violation:
    kind: str
    subject: str
    detail: str

    def render(self) -> str:
        return f"[{self.kind}] {self.subject}\n    {self.detail}"


def _check_ledger_shape(ledger: WaiverLedger) -> list[Violation]:
    """A waiver with no issue number is a bug waiting to be re-found."""
    violations: list[Violation] = []
    for label, entries in (
        ("unhandled", ledger.unhandled),
        ("unemitted", ledger.unemitted),
        ("unsent", ledger.unsent),
    ):
        for event, waiver in sorted(entries.items()):
            if not waiver.reason.strip():
                violations.append(
                    Violation("waiver-no-reason", event, f"{label} waiver has an empty reason.")
                )
            if waiver.issue <= 0:
                violations.append(
                    Violation(
                        "waiver-no-issue",
                        event,
                        f"{label} waiver cites issue {waiver.issue!r}. Every waiver names the "
                        "issue that removes it; file one if none exists.",
                    )
                )
    for label, entries, budget in (
        ("unhandled", ledger.unhandled, ledger.unhandled_budget),
        ("unemitted", ledger.unemitted, ledger.unemitted_budget),
        ("unsent", ledger.unsent, ledger.unsent_budget),
    ):
        if len(entries) != budget:
            violations.append(
                Violation(
                    "waiver-budget",
                    label,
                    f"{len(entries)} {label} waiver(s) against a budget of {budget}. The budget "
                    "is the ratchet: lower it in the same MR that deletes an entry, and raise "
                    "it deliberately (never silently) to add one.",
                )
            )
    return violations


def evaluate(api_src: pathlib.Path, ts_path: pathlib.Path, ledger: WaiverLedger) -> list[Violation]:
    """Cross-reference emitted event types against registered handlers.

    Returns every violation found, in a stable order. Raises :class:`ScanError`
    if either half inspected nothing.
    """
    emitted = broadcast_event_types_in_source(api_src)
    registrations = handler_registrations_in_source(ts_path)
    handled = set(registrations)

    violations: list[Violation] = []

    # `on()` is additive (#3050): a second registration double-fires, which is still a mistake.
    seen: set[str] = set()
    for event in registrations:
        if event in seen:
            continue
        if registrations.count(event) > 1:
            seen.add(event)
            violations.append(
                Violation(
                    "duplicate-registration",
                    event,
                    f"registered by {registrations.count(event)} separate on(...) calls. "
                    "Handlers are additive, so each call runs on every dispatch "
                    "(double invalidation) — fold the handlers into one registration.",
                )
            )

    for event in sorted(emitted - handled - set(ledger.unhandled)):
        violations.append(
            Violation(
                "emitted-no-handler",
                event,
                "broadcast by the API and registered by no on(...) handler. Either wire a "
                "handler in packages/web/src/hooks/useProjectWebSocket.ts, or add an entry "
                "to UNHANDLED_WAIVERS in tests/apps/sync/ws_handler_waivers.py with a reason "
                "and the issue number that removes it.",
            )
        )

    for event in sorted(handled - emitted - set(ledger.unemitted)):
        violations.append(
            Violation(
                "handler-no-emitter",
                event,
                "has an on(...) handler but no broadcast_board_event() call site emits it. "
                "It is dead code unless it arrives by another path (a direct consumer "
                "frame), in which case record it in UNEMITTED_WAIVERS.",
            )
        )

    for event in sorted(ledger.unhandled):
        if event in handled:
            violations.append(
                Violation(
                    "stale-waiver",
                    event,
                    "is waived as unhandled but now HAS a handler. Delete the entry and "
                    "lower UNHANDLED_WAIVER_BUDGET by one — the ledger only shrinks.",
                )
            )
        elif event not in emitted:
            violations.append(
                Violation(
                    "stale-waiver",
                    event,
                    "is waived as unhandled but the API no longer broadcasts it. Delete the "
                    "entry and lower UNHANDLED_WAIVER_BUDGET by one.",
                )
            )

    for event in sorted(ledger.unemitted):
        if event in emitted:
            violations.append(
                Violation(
                    "stale-waiver",
                    event,
                    "is waived as unemitted but the API now broadcasts it. Delete the entry "
                    "and lower UNEMITTED_WAIVER_BUDGET by one.",
                )
            )
        elif event not in handled:
            violations.append(
                Violation(
                    "stale-waiver",
                    event,
                    "is waived as unemitted but nothing registers a handler for it. Delete "
                    "the entry and lower UNEMITTED_WAIVER_BUDGET by one.",
                )
            )

    violations.extend(_payload_key_violations(api_src, ts_path, ledger))
    violations.extend(_check_ledger_shape(ledger))
    return violations


def _payload_key_violations(
    api_src: pathlib.Path, ts_path: pathlib.Path, ledger: WaiverLedger
) -> list[Violation]:
    """A handler must not read a key that no emit site of its event sends (#3794)."""
    sent = emitted_payload_keys(api_src)
    unsent: set[str] = set()
    for events, keys in handler_payload_reads_in_source(ts_path):
        # An event with no emitter at all is the handler-no-emitter rule's finding.
        for event in events:
            if event in sent:
                unsent |= {f"{event}.{key}" for key in keys - sent[event]}

    violations = [
        Violation(
            "payload-key-not-sent",
            subject,
            "is read by the on(...) handler but no broadcast site of that event is seen to "
            "send it. A renamed server key lands here. Fix whichever side is wrong; if the "
            "server does send it in a form the scan cannot read, add an UNSENT_WAIVERS entry.",
        )
        for subject in sorted(unsent - set(ledger.unsent))
    ]
    violations.extend(
        Violation(
            "stale-waiver",
            subject,
            "is waived as unsent but the handler no longer reads it, or the server now "
            "sends it. Delete the entry and lower UNSENT_WAIVER_BUDGET by one.",
        )
        for subject in sorted(set(ledger.unsent) - unsent)
    )
    return violations
