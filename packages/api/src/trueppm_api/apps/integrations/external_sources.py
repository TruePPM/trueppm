"""User-scoped external task sources (ADR-0097 §1).

A second ``ProviderRegistry``, ``EXTERNAL_TASK_SOURCES``, distinct from
``TASK_LINK_PROVIDERS`` (ADR-0049). The two solve different problems and must
not collide:

- ``TASK_LINK_PROVIDERS`` — "paste a URL on a task, fetch its status" (git-aware
  tasks). ``jira`` stays reserved for Enterprise *there*.
- ``EXTERNAL_TASK_SOURCES`` (this module) — "pull the issues assigned to *me*
  from my personal account into My Work." OSS owns ``jira`` **here**, narrowly,
  for read-only personal pull.

The ABC below is the entire stable cross-repo surface: OSS registers ``jira``
in ``IntegrationsConfig.ready()``; Enterprise registers richer sources
(``servicenow``, ``azure_devops``) against the same registry from its own
``AppConfig.ready()`` with **no** ``trueppm_enterprise`` import in OSS. Adding a
source key is additive; renaming/removing a key or changing the ABC signature
is a major-version bump.

Security posture (ADR-0097 §Threat Model → Resolution):
- The source never sees ciphertext or the DB row — the caller decrypts the PAT
  once at the boundary and passes the plaintext ``secret`` in. This keeps the
  encryption surface inside ``apps/integrations`` and out of every source impl.
- ``base_url`` is Jira-Cloud-allow-listed by the connection endpoint
  (``providers.assert_base_url_allowed``) *before* the token is ever put on the
  wire; every fetch additionally routes through the SSRF-guarded ``http`` helper.
- DTOs returned by a source are **untrusted**: field lengths are capped and
  ``external_url`` is forced to an ``https?://`` scheme at the registry boundary
  (:meth:`ExternalWorkItemDTO.sanitized`), so a hostile provider response cannot
  smuggle an over-long title or a ``javascript:`` link into the cache.
"""

from __future__ import annotations

import abc
import base64
import email.utils
import re
import urllib.parse
from dataclasses import dataclass
from datetime import UTC, date, datetime
from typing import Any, ClassVar

from . import http
from .registry import ProviderRegistry, VerifyResult

# Display buckets a source maps its native status onto, for grouping in My Work.
# Deliberately coarse (three states) — a lossy projection of the provider's
# workflow, consistent across sources so the My Work section renders uniformly.
BUCKET_TODO = "todo"
BUCKET_IN_PROGRESS = "in_progress"
BUCKET_DONE = "done"
DISPLAY_BUCKETS: tuple[str, ...] = (BUCKET_TODO, BUCKET_IN_PROGRESS, BUCKET_DONE)

# Field-length caps enforced at the registry boundary on untrusted provider data
# (ADR-0097 §Resolution #4). Match the ``ExternalWorkItem`` column widths so a
# sanitized DTO always fits the model without a DB-level truncation error.
_MAX_EXTERNAL_ID = 255
_MAX_TITLE = 512
_MAX_STATUS = 64
_MAX_URL = 2000

# Per-(user, source) fetch caps (ADR-0097 §Decision #4 "Bounded growth"). One pull
# returns at most this many items; the 500-row cache cap lives in the sync worker
# that persists these DTOs.
_FETCH_PAGE_SIZE = 100

# Jira Cloud may answer with fewer issues than asked for and a token for the rest, so
# one pull can take several requests. Bounded because each can use the full egress
# timeout, and together they have to fit the sync task's time limit.
_MAX_SEARCH_REQUESTS = 4


@dataclass(frozen=True)
class ExternalWorkItemDTO:
    """One remote work item pulled from an external source (read-only).

    A transport object between a source's :meth:`ExternalTaskSource.fetch_assigned_items`
    and the #1419 sync worker that upserts it into ``ExternalWorkItem``. It is
    **not** a ``Task`` and never becomes one — the read-only invariant (ADR-0097
    §2) is what keeps this feature OSS.

    Attributes:
        external_id: Provider-side identifier — the human key for Jira (``"RIV-482"``).
        external_url: Deep link to the item in the provider (``https?://`` only).
        title: Item summary.
        external_status: Raw status name from the provider (``"In Review"``).
        display_bucket: One of :data:`DISPLAY_BUCKETS`, mapped by the source.
        due_date: Optional due date, or ``None``.
    """

    external_id: str
    external_url: str
    title: str
    external_status: str
    display_bucket: str
    due_date: date | None = None

    def sanitized(self) -> ExternalWorkItemDTO:
        """Return a copy with untrusted fields length-capped and URL scheme-checked.

        Called at the registry boundary on every DTO a source returns, so a
        hostile or buggy provider cannot overflow a column or land a
        ``javascript:``/``data:`` URL in the cache (ADR-0097 §Resolution #4). An
        ``external_url`` that is not ``http(s)`` is dropped to an empty string
        rather than raising — one bad link should not fail the whole pull.
        """
        url = self.external_url.strip()
        scheme = urllib.parse.urlparse(url).scheme.lower()
        if scheme not in ("http", "https"):
            url = ""
        bucket = self.display_bucket if self.display_bucket in DISPLAY_BUCKETS else BUCKET_TODO
        return ExternalWorkItemDTO(
            external_id=self.external_id[:_MAX_EXTERNAL_ID],
            external_url=url[:_MAX_URL],
            title=self.title[:_MAX_TITLE],
            external_status=self.external_status[:_MAX_STATUS],
            display_bucket=bucket,
            due_date=self.due_date,
        )


@dataclass(frozen=True)
class ExternalFetchResult:
    """One pull's items **plus** what the source knows about what it left behind.

    The page of DTOs alone cannot answer "is this all of it?" — which is exactly
    the question a truncated My Work needs answered (#2925). This carries the two
    facts that make truncation decidable by the caller:

    Attributes:
        items: The sanitized DTOs this call returned (a single page).
        total_available: How many items the provider says match the query in
            total, or ``None`` when the provider did not say. ``None`` means
            "unknown", never "zero" — a caller must not render a count from it.
        page_size: The most items this call *could* have returned, or ``None``
            when the source is unbounded / does not paginate. Combined with
            ``len(items)`` it is the fallback truncation signal for a provider
            that reports no total: a full page means there is probably more.
    """

    items: list[ExternalWorkItemDTO]
    total_available: int | None = None
    page_size: int | None = None


class ExternalTaskSource(abc.ABC):
    """Contract for a user-scoped, read-only external work-item source (ADR-0097 §1).

    The whole stable cross-repo surface. A source is stateless — it is
    instantiated per call and holds no credential. The caller decrypts the PAT
    and passes ``secret`` (plaintext) + ``base_url`` + ``config`` so the source
    never touches the credential store or ciphertext.
    """

    key: ClassVar[str]
    label: ClassVar[str]
    requires_credential: ClassVar[bool] = True

    @abc.abstractmethod
    def fetch_assigned_items(
        self, *, base_url: str, secret: str, config: dict[str, Any]
    ) -> list[ExternalWorkItemDTO]:
        """Return the items currently assigned to the credential's owner (read-only).

        A single SSRF-guarded page of results. The multi-page walk, the 500-row
        cap, ``Retry-After`` backoff, and persistence to ``ExternalWorkItem`` are
        the #1419 sync worker's job — a source is a pure read.
        """

    def fetch_assigned_items_result(
        self, *, base_url: str, secret: str, config: dict[str, Any]
    ) -> ExternalFetchResult:
        """Same read as :meth:`fetch_assigned_items`, plus the pull's own bounds.

        Deliberately **not** abstract, and deliberately additive rather than a
        change to the abstract method's return type: an Enterprise source
        registered against this ABC before #2925 implements only the abstract
        method, and must keep working unchanged (the extension point is a
        cross-repo commitment — see CLAUDE.md "OSS / Enterprise boundary rules").
        The default therefore wraps the abstract read and reports *unknown*
        bounds, which the sync worker renders as "no truncation claim" rather
        than as "nothing was truncated". A source that can cheaply report its
        provider's total overrides this.
        """
        items = self.fetch_assigned_items(base_url=base_url, secret=secret, config=config)
        return ExternalFetchResult(items=items)

    def verify_credential(
        self, *, base_url: str, secret: str, config: dict[str, Any]
    ) -> VerifyResult:
        """Check the credential authenticates against the source.

        Deliberately **not** abstract: the default accepts the credential
        without a live check (``reason="unverified"``), so an Enterprise source
        registered before this method existed keeps working. Sources that can
        cheaply verify (a ``/myself`` ping) override it.
        """
        return VerifyResult(ok=True, reason="unverified")


# ---------------------------------------------------------------------------
# OSS Jira source — Cloud + Data Center / Server (ADR-0097 §Decision #1, ADR-0589)
# ---------------------------------------------------------------------------

# ``config["deployment"]`` discriminant (ADR-0589). One ``jira`` registry key
# spans both Atlassian-hosted Cloud and self-hosted Data Center / Server; the
# deployment selects the API version + auth shape at call time. A stored row
# without the key predates the discriminant and is treated as Cloud (the only
# variant that existed then), so the default is a safe upgrade no-op.
DEPLOYMENT_CLOUD = "cloud"
DEPLOYMENT_SERVER = "server"
JIRA_DEPLOYMENTS: tuple[str, ...] = (DEPLOYMENT_CLOUD, DEPLOYMENT_SERVER)

# ``statusCategory.key`` → display bucket. Jira has exactly three status
# categories and exposes them identically on REST v3 (Cloud) and v2 (Server/DC),
# so this projection is total, lossless at the category level, and shared across
# both deployments (the finer per-workflow status is preserved raw in
# ``external_status``).
_JIRA_CATEGORY_TO_BUCKET: dict[str, str] = {
    "new": BUCKET_TODO,
    "indeterminate": BUCKET_IN_PROGRESS,
    "done": BUCKET_DONE,
}

# Default JQL: my open work. Overridable per connection via ``config["jql"]``.
# Valid on both Cloud (v3) and Server/DC (v2) — ``currentUser()`` and
# ``statusCategory`` are core JQL, not version-specific.
_DEFAULT_JIRA_JQL = "assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC"

# Jira project keys are short tokens: a letter followed by letters, digits or
# underscores (Jira Cloud caps them at 10 characters; DC/Server is looser, so the
# ceiling here matches the serializer's ``max_length``).
#
# Enforced at *this* boundary, not only at the serializer, for two reasons. A
# stored ``config`` can predate the serializer's rule, and the key is interpolated
# into a JQL query — so a key carrying a quote or a parenthesis could rewrite the
# very filter it is supposed to narrow. An unusable key therefore fails the pull
# loudly (see :func:`_compose_jql`) rather than being dropped, because dropping it
# would silently *widen* what leaves Jira, which is the defect #2888 fixed.
JIRA_PROJECT_KEY_RE = re.compile(r"^[A-Za-z][A-Za-z0-9_]{0,63}$")

# JQL's one trailing clause. The project filter has to be ANDed into the WHERE
# part, *before* the sort — `... ORDER BY updated DESC AND project IN (...)` is a
# syntax error, so the clause cannot simply be appended.
_ORDER_BY_RE = re.compile(r"\border\s+by\b", re.IGNORECASE)


class JqlNotWellFormed(ValueError):
    """A JQL query's parentheses or quotes do not balance.

    Its own exception type because two callers need to react differently to it:
    the connect serializer turns it into an inline 400 on the ``jql`` field, and
    the pull path turns it into an :class:`ExternalSourceError`.
    """


def _advance_in_quote(jql: str, index: int, quote: str) -> tuple[int, str | None]:
    """Advance past one character while inside a quoted JQL string.

    Returns the next index and the still-open quote char, or ``None`` once the
    closing quote (unescaped) is consumed.
    """
    char = jql[index]
    # JQL escapes a quote inside a string with a backslash; skip the pair
    # so an escaped quote does not look like the end of the string.
    if char == "\\":
        return index + 2, quote
    if char == quote:
        return index + 1, None
    return index + 1, quote


def _advance_paren(char: str, depth: int, index: int) -> tuple[int, int]:
    """Advance past a ``(`` or ``)`` character, updating paren depth.

    Raises:
        JqlNotWellFormed: a ``)`` takes depth below zero.
    """
    if char == "(":
        return depth + 1, index + 1
    depth -= 1
    if depth < 0:
        raise JqlNotWellFormed("unbalanced ')' in JQL")
    return depth, index + 1


def _match_top_level_order_by(jql: str, index: int, depth: int) -> tuple[int, int] | None:
    """``(split_at, next_index)`` if a top-level ``ORDER BY`` starts at `index`.

    ORDER BY is only the sort clause at the top level; inside a group it
    cannot legally appear, so ignoring it there keeps the split honest.
    """
    if depth != 0:
        return None
    match = _ORDER_BY_RE.match(jql, index)
    if not match:
        return None
    return index, match.end()


def scan_jql(jql: str) -> tuple[str, str]:
    """Split a JQL string into ``(where_part, order_by_clause)``, validating structure.

    Two jobs, in one pass, because they need the same quote/paren state:

    1. Find the last **top-level** ``ORDER BY`` — outside any quoted string and
       outside any parenthesized group — so a literal in the filter itself
       (``summary ~ "order by rank"``) is not mistaken for the sort clause. Either
       part may be empty: a JQL with no sort yields ``("...", "")``, and a bare
       ``"ORDER BY updated DESC"`` yields ``("", "ORDER BY updated DESC")``.

    2. Reject a query whose parentheses or quotes do not balance. This is the
       load-bearing half. :func:`_compose_jql` narrows by wrapping the WHERE part
       in one pair of parentheses and ANDing a project clause after it — and an
       *unbalanced* input turns that wrap into a no-op::

           jql      = 'project = "PUBLIC") OR (project = "SECRET"'
           composed = '(project = "PUBLIC") OR (project = "SECRET") AND project IN ("RIV")'

       which is valid JQL where ``AND`` binds tighter than ``OR``, so every
       ``PUBLIC`` issue comes back unrestricted by the project filter. The wrap
       only contains an ``OR`` when the thing being wrapped is a single group,
       so structural balance is a precondition of the narrowing, not a nicety.

    Raises:
        JqlNotWellFormed: unbalanced parentheses, or an unterminated quoted string.
    """
    in_quote: str | None = None
    depth = 0
    index = 0
    split_at = -1
    length = len(jql)
    while index < length:
        char = jql[index]
        if in_quote is not None:
            index, in_quote = _advance_in_quote(jql, index, in_quote)
            continue
        if char in ('"', "'"):
            in_quote = char
            index += 1
            continue
        if char in ("(", ")"):
            depth, index = _advance_paren(char, depth, index)
            continue
        order_by = _match_top_level_order_by(jql, index, depth)
        if order_by is not None:
            split_at, index = order_by
            continue
        index += 1

    if in_quote is not None:
        raise JqlNotWellFormed("unterminated quoted string in JQL")
    if depth != 0:
        raise JqlNotWellFormed("unbalanced '(' in JQL")

    if split_at < 0:
        return jql.strip(), ""
    return jql[:split_at].strip(), jql[split_at:].strip()


def _compose_jql(jql: str, project_keys: Any) -> str:
    """Narrow a JQL query to the connection's selected Jira projects (#2888).

    The "Projects" filter on a connection is a **scoping** control: a contributor
    naming two keys to keep a third project out of a shared tool has to get that,
    and the guarantee cannot be one a custom JQL is able to widen. So the keys are
    always ANDed on top of whatever query is in effect — the default one *and* a
    user-supplied ``config["jql"]``::

        (assignee = currentUser()) AND project IN ("RIV", "BAY") ORDER BY updated DESC

    The WHERE part is parenthesized so an ``OR`` inside the user's own query cannot
    escape the project constraint (``a OR b AND project IN (…)`` binds ``AND``
    tighter and would pull every ``a``). That wrap is only sound on a structurally
    balanced query, so the query is validated first — see :func:`scan_jql`. No keys
    selected means no clause, no wrap and no validation: the query is returned
    unchanged and Jira's own parser stays the authority ("leave blank for all").

    Args:
        jql: The effective query — a stored custom one, or :data:`_DEFAULT_JIRA_JQL`.
        project_keys: The connection's ``config["project_keys"]`` (any JSON value;
            a non-list is treated as no selection).

    Returns:
        The JQL to send to Jira.

    Raises:
        ExternalSourceError: A stored key is not a syntactically valid Jira project
            key, or the stored JQL is not well-formed enough to narrow safely.
            Failing the pull is deliberate in both cases: proceeding would widen it
            past what the user asked for, and a silent widening of a privacy control
            is worse than a visible failure.
    """
    if not isinstance(project_keys, list | tuple):
        return jql
    seen: dict[str, None] = {}
    for raw in project_keys:
        key = str(raw).strip()
        if not key:
            continue
        if not JIRA_PROJECT_KEY_RE.match(key):
            raise ExternalSourceConfigError(
                "Jira project filter contains an invalid project key; "
                "reconnect the source to correct it."
            )
        seen.setdefault(key.upper(), None)
    if not seen:
        return jql

    clause = "project IN (" + ", ".join(f'"{key}"' for key in seen) + ")"
    try:
        where, order_by = scan_jql(jql)
    except JqlNotWellFormed as exc:
        raise ExternalSourceConfigError(
            f"Stored Jira filter cannot be scoped to the selected projects ({exc}); "
            "reconnect the source to correct it."
        ) from exc
    narrowed = f"({where}) AND {clause}" if where else clause
    return f"{narrowed} {order_by}" if order_by else narrowed


def _jira_origin(base_url: str) -> str:
    """Return the ``https://host`` origin for a Jira **Cloud** ``base_url``.

    Defense in depth: the connection endpoint already allow-listed the host to
    ``*.atlassian.net`` before storing it, but this reconstructs the origin from
    the parsed host and forces ``https`` so a stored value can never downgrade
    the scheme or carry a path/query into the request URL. Cloud is always
    root-hosted, so dropping any path is correct here — Server/DC (which is
    commonly deployed under a context path) uses :func:`_jira_server_base`.

    Raises:
        ValueError: ``base_url`` has no hostname.
    """
    parsed = urllib.parse.urlparse(base_url if "//" in base_url else f"https://{base_url}")
    host = (parsed.hostname or "").lower()
    if not host:
        raise ValueError("Jira base_url must include a hostname")
    return f"https://{host}"


def _jira_server_base(base_url: str) -> str:
    """Return the https API base (origin **+ context path**) for a Jira DC/Server host.

    Unlike Cloud, a Data Center / Server instance is frequently deployed under a
    context path (``https://jira.corp.example/jira``) and/or a non-standard port
    (``https://jira.corp.example:8443``). Both must be preserved or every REST
    call 404s / connects to the wrong port and the connection looks "connected
    but empty". Forces ``https`` and strips a trailing slash so
    ``{base}/rest/api/2/...`` is well-formed. The host is already
    operator-allow-listed (``providers.assert_base_url_allowed``) before this
    runs, so preserving the port/path does not widen the SSRF surface — the
    allow-list, not this function, is the egress gate.

    Raises:
        ValueError: ``base_url`` has no hostname.
    """
    parsed = urllib.parse.urlparse(base_url if "//" in base_url else f"https://{base_url}")
    host = (parsed.hostname or "").lower()
    if not host:
        raise ValueError("Jira base_url must include a hostname")
    port = f":{parsed.port}" if parsed.port else ""
    path = parsed.path.rstrip("/")
    return f"https://{host}{port}{path}"


def _jira_auth_header(email: str, api_token: str) -> str:
    """Build the Basic-auth header value for a Jira **Cloud** API token.

    Jira Cloud authenticates API tokens with HTTP Basic ``email:token`` (Bearer
    is OAuth-3LO only, which is the Enterprise governance path). Kept as a helper
    so the PAT never appears in a log-adjacent f-string at the call site.
    Server/DC instead uses a Personal Access Token as ``Authorization: Bearer``.
    """
    raw = f"{email}:{api_token}".encode()
    return "Basic " + base64.b64encode(raw).decode("ascii")


def _jira_issue_to_dto(base: str, issue: dict[str, Any]) -> ExternalWorkItemDTO:
    """Map one Jira issue JSON object to a sanitized DTO.

    ``base`` is the deployment's API base (Cloud origin, or Server origin +
    context path) so the ``/browse/`` deep link stays correct under a DC context
    path. The issue JSON shape (``fields.{summary,status,duedate}`` and
    ``status.statusCategory.key``) is identical across REST v2 and v3.
    """
    fields = _as_dict(issue.get("fields"))
    status = _as_dict(fields.get("status"))
    category = _as_dict(status.get("statusCategory"))
    bucket = _JIRA_CATEGORY_TO_BUCKET.get(str(category.get("key", "")).lower(), BUCKET_TODO)
    key = str(issue.get("key", ""))
    return ExternalWorkItemDTO(
        external_id=key,
        external_url=f"{base}/browse/{urllib.parse.quote(key)}" if key else "",
        title=str(fields.get("summary", "")),
        external_status=str(status.get("name", "")),
        display_bucket=bucket,
        due_date=_parse_iso_date(fields.get("duedate")),
    ).sanitized()


@dataclass(frozen=True)
class _IssueSearch:
    """What one JQL search returned, across however many requests it took.

    Attributes:
        issues: The issue objects, as Jira sent them (untrusted).
        total: How many issues match, or ``None`` when Jira did not say.
        more: Whether Jira has matching issues that are not in ``issues``, or ``None``
            when its answer does not tell.
    """

    issues: list[dict[str, Any]]
    total: int | None
    more: bool | None


class _JiraBackend(abc.ABC):
    """Per-deployment API-shape strategy for the ``jira`` source (ADR-0589).

    Cloud and Server/DC differ on four axes — the REST version, the auth header,
    whether an account email is required, and how a search is paged — so the request,
    parse, and DTO-mapping logic is shared here and each subclass carries those deltas.
    Stateless: instantiated per call by :class:`JiraSource`, holds no credential.
    """

    rest_version: ClassVar[str]
    #: The field that identifies a user, on ``/myself`` and on a worklog's author.
    account_field: ClassVar[str]
    #: Whether an issue's worklogs can be asked for by date. Otherwise all of them come.
    worklogs_take_dates: ClassVar[bool]

    @abc.abstractmethod
    def _base(self, base_url: str) -> str:
        """Return the https API base for this deployment (raises ``ValueError`` if no host)."""

    @abc.abstractmethod
    def _headers(self, secret: str, config: dict[str, Any]) -> dict[str, str]:
        """Auth + Accept headers for this deployment."""

    @abc.abstractmethod
    def _search(self, *, base: str, headers: dict[str, str], jql: str, fields: str) -> _IssueSearch:
        """Return up to :data:`_FETCH_PAGE_SIZE` issues matching ``jql``.

        Raises:
            ExternalSourceError: As :meth:`_get_json`.
        """

    def _missing_requirement(self, config: dict[str, Any]) -> str | None:
        """Return a :class:`VerifyResult` reason if the credential is structurally
        incomplete for this deployment (Cloud Basic auth needs an account email),
        else ``None``. Lets ``verify`` fail fast without a network round-trip."""
        return None

    def verify(self, *, base_url: str, secret: str, config: dict[str, Any]) -> VerifyResult:
        """Ping ``/rest/api/<v>/myself`` to confirm the credential authenticates.

        A 200 means usable; 401/403 means a wrong/expired token (or wrong email on
        Cloud); 5xx and transport failures degrade to "unreachable" so the user
        can retry rather than assume a dead token.
        """
        reason = self._missing_requirement(config)
        if reason:
            return VerifyResult(ok=False, reason=reason)
        try:
            base = self._base(base_url)
        except ValueError:
            return VerifyResult(ok=False, reason="blocked_host")
        try:
            response = http.get(
                f"{base}/rest/api/{self.rest_version}/myself",
                headers=self._headers(secret, config),
                purpose=http.EgressPurpose.INTEGRATIONS,
            )
        except http.EgressTimeout:
            return VerifyResult(ok=False, reason="provider_timeout")
        except http.EgressBlocked:
            return VerifyResult(ok=False, reason="blocked_host")
        except http.EgressError:
            return VerifyResult(ok=False, reason="provider_unreachable")

        if response.status == 200:
            payload = response.json()
            username = payload.get("displayName") if isinstance(payload, dict) else None
            return VerifyResult(ok=True, username=username)
        if response.status >= 500:
            return VerifyResult(ok=False, reason="provider_unreachable")
        return VerifyResult(ok=False, reason="invalid_token")

    def fetch(
        self, *, base_url: str, secret: str, config: dict[str, Any]
    ) -> list[ExternalWorkItemDTO]:
        """Items-only view of :meth:`fetch_result`, for callers that want the page."""
        return self.fetch_result(base_url=base_url, secret=secret, config=config).items

    def fetch_result(
        self, *, base_url: str, secret: str, config: dict[str, Any]
    ) -> ExternalFetchResult:
        """Fetch the user's assigned issues as sanitized DTOs, up to one pull's cap.

        Read-only. Transport/parse failures raise (the sync worker maps them to the
        connection's staleness / auth-failed state); an auth failure raises so the
        worker flips the connection to ``auth_failed`` rather than silently returning
        an empty list that would soft-remove every cached item.

        The connection's ``config["project_keys"]`` is ANDed onto the query here
        (:func:`_compose_jql`), so the "Projects" filter narrows what actually
        leaves Jira instead of only being echoed back to the owner (#2888).

        Returns the items **and** what Jira says about the ones left out, so the sync
        worker can tell the owner their My Work is showing the first N rather than
        presenting a cut list as the whole answer (#2925).

        Raises:
            ExternalSourceAuthError: 401/403 — token expired or revoked.
            ExternalSourceRateLimited: 429 — carries ``Retry-After`` when Jira
                sent one, so the caller can re-queue instead of dead-lettering.
            ExternalSourceConfigError: a stored project key is not a valid Jira project
                key, or Jira Cloud refused the stored query.
            ExternalSourceError: any other non-200, or a transport failure.
        """
        cfg = config or {}
        jql = _compose_jql(
            (cfg.get("jql") or "").strip() or _DEFAULT_JIRA_JQL,
            cfg.get("project_keys"),
        )
        base = self._base(base_url)
        found = self._search(
            base=base,
            headers=self._headers(secret, cfg),
            jql=jql,
            fields="summary,status,duedate",
        )
        items = [_jira_issue_to_dto(base, issue) for issue in found.issues]
        # A full page is what the worker reads as "there is probably more". When Jira
        # says there is more after a short one, this page is as large as it could be.
        page_size = len(items) if found.more else _FETCH_PAGE_SIZE
        return ExternalFetchResult(items=items, total_available=found.total, page_size=page_size)

    def _get_json(
        self, url: str, headers: dict[str, str], *, what: str, max_bytes: int | None = None
    ) -> dict[str, Any]:
        """GET one Jira resource and return its JSON object.

        ``what`` names the request in the error text, which reaches the log.
        ``max_bytes`` raises the size limit for an answer known to be large.

        Raises:
            ExternalSourceAuthError: 401/403.
            ExternalSourceRateLimited: 429.
            ExternalSourceHttpError: Any other non-200.
            ExternalSourceTooLarge: The answer is over the size limit.
            ExternalSourceError: A transport failure, or a body that is not an object.
        """
        try:
            if max_bytes is None:
                response = http.get(url, headers=headers, purpose=http.EgressPurpose.INTEGRATIONS)
            else:
                response = http.get(
                    url,
                    headers=headers,
                    purpose=http.EgressPurpose.INTEGRATIONS,
                    max_bytes=max_bytes,
                )
        except http.EgressBlocked as exc:
            raise ExternalSourceError(f"Jira host blocked by egress guard: {exc}") from exc
        except (http.EgressTimeout, http.EgressError) as exc:
            raise ExternalSourceError(f"Jira unreachable: {exc}") from exc

        if response.status in (401, 403):
            raise ExternalSourceAuthError("Jira rejected the credential (expired or revoked)")
        if response.status == 429:
            # Must precede the generic non-200 arm: a rate limit is the provider
            # telling us when to come back, not a failure to reach it (#2924).
            retry_after = parse_retry_after(response.headers)
            raise ExternalSourceRateLimited(f"Jira rate-limited the {what} (HTTP 429)", retry_after)
        if response.status != 200:
            raise ExternalSourceHttpError(
                f"Jira {what} returned HTTP {response.status}", response.status
            )
        if response.truncated:
            raise ExternalSourceTooLarge(f"Jira {what} returned more than can be read")
        payload = response.json()
        if not isinstance(payload, dict):
            raise ExternalSourceError(f"Jira {what} returned a non-JSON body")
        return payload


class _JiraCloudBackend(_JiraBackend):
    """Atlassian-hosted Jira Cloud: REST v3 + Basic ``email:token`` auth."""

    rest_version: ClassVar[str] = "3"
    account_field: ClassVar[str] = "accountId"
    worklogs_take_dates: ClassVar[bool] = True

    def _base(self, base_url: str) -> str:
        return _jira_origin(base_url)

    def _headers(self, secret: str, config: dict[str, Any]) -> dict[str, str]:
        email = (config or {}).get("account_email", "").strip()
        return {"Authorization": _jira_auth_header(email, secret), "Accept": "application/json"}

    def _missing_requirement(self, config: dict[str, Any]) -> str | None:
        if not (config or {}).get("account_email", "").strip():
            return "missing_email"
        return None

    def _search(self, *, base: str, headers: dict[str, str], jql: str, fields: str) -> _IssueSearch:
        """Search with ``/search/jql``, following ``nextPageToken``.

        Atlassian removed ``/rest/api/3/search`` from Cloud (CHANGE-2046). The
        replacement reports no total, may return fewer issues than asked for, and
        refuses a query without a restriction. So the total is known only once the last
        page has been read, and a 400 is the stored query's fault: reported as
        "unreachable", it would fail on every pull with nothing telling the owner why.
        """
        issues: list[dict[str, Any]] = []
        token = ""
        for _ in range(_MAX_SEARCH_REQUESTS):
            params = {"jql": jql, "fields": fields, "maxResults": str(_FETCH_PAGE_SIZE)}
            if token:
                params["nextPageToken"] = token
            url = f"{base}/rest/api/{self.rest_version}/search/jql?{urllib.parse.urlencode(params)}"
            try:
                payload = self._get_json(url, headers, what="search")
            except ExternalSourceHttpError as exc:
                if exc.status == 400:
                    raise ExternalSourceConfigError("Jira refused the stored filter") from exc
                raise
            issues += _as_dicts(payload.get("issues"))
            following = payload.get("nextPageToken")
            if not isinstance(following, str) or not following or following == token:
                token = ""
                break
            token = following
            if len(issues) >= _FETCH_PAGE_SIZE:
                break
        more = bool(token) or len(issues) > _FETCH_PAGE_SIZE
        # Distinct keys: an issue that moves between two pages is listed on both, and the
        # worker stores it once, so counting it twice would read as a cut list.
        total = None if more else len({str(issue.get("key")) for issue in issues})
        return _IssueSearch(issues=issues[:_FETCH_PAGE_SIZE], total=total, more=more)


class _JiraServerBackend(_JiraBackend):
    """Self-hosted Jira Data Center / Server: REST v2 + Personal Access Token.

    DC/Server PATs (8.14+) authenticate as ``Authorization: Bearer <pat>`` and
    need no account email. Basic ``user:password`` (pre-PAT installs) is a tracked
    follow-up (#2272), not part of this variant.
    """

    rest_version: ClassVar[str] = "2"
    account_field: ClassVar[str] = "key"
    worklogs_take_dates: ClassVar[bool] = False

    def _base(self, base_url: str) -> str:
        return _jira_server_base(base_url)

    def _headers(self, secret: str, config: dict[str, Any]) -> dict[str, str]:
        return {"Authorization": f"Bearer {secret}", "Accept": "application/json"}

    def _search(self, *, base: str, headers: dict[str, str], jql: str, fields: str) -> _IssueSearch:
        """Search with ``/rest/api/2/search``, which reports a total and is still current."""
        query = urllib.parse.urlencode(
            {"jql": jql, "fields": fields, "maxResults": str(_FETCH_PAGE_SIZE)}
        )
        payload = self._get_json(
            f"{base}/rest/api/{self.rest_version}/search?{query}", headers, what="search"
        )
        issues = _as_dicts(payload.get("issues"))
        total = _as_non_negative_int(payload.get("total"))
        return _IssueSearch(
            issues=issues, total=total, more=None if total is None else total > len(issues)
        )


class JiraSource(ExternalTaskSource):
    """Read-only personal pull of a user's assigned Jira issues (ADR-0097, ADR-0589).

    One registry key, ``jira``, spanning both Atlassian Cloud and self-hosted
    Data Center / Server. ``config["deployment"]`` (``"cloud"`` default |
    ``"server"``) selects the API version + auth shape; ``base_url`` is the
    tenant/host, allow-listed by the connection endpoint before any request is
    made. ``config`` also carries ``{"account_email" (Cloud only), "jql",
    "project_keys"}`` — ``jql`` selects *what* to pull (defaulting to
    :data:`_DEFAULT_JIRA_JQL`) and ``project_keys`` narrows it to named projects,
    ANDed on top of the query rather than replaced by it (#2888).
    """

    key: ClassVar[str] = "jira"
    label: ClassVar[str] = "Jira"
    requires_credential: ClassVar[bool] = True

    @staticmethod
    def _backend(config: dict[str, Any]) -> _JiraBackend:
        """Select the deployment strategy from ``config["deployment"]`` (Cloud default)."""
        deployment = (config or {}).get("deployment", DEPLOYMENT_CLOUD)
        return _JiraServerBackend() if deployment == DEPLOYMENT_SERVER else _JiraCloudBackend()

    def verify_credential(
        self, *, base_url: str, secret: str, config: dict[str, Any]
    ) -> VerifyResult:
        return self._backend(config).verify(base_url=base_url, secret=secret, config=config or {})

    def fetch_assigned_items(
        self, *, base_url: str, secret: str, config: dict[str, Any]
    ) -> list[ExternalWorkItemDTO]:
        return self._backend(config).fetch(base_url=base_url, secret=secret, config=config or {})

    def fetch_assigned_items_result(
        self, *, base_url: str, secret: str, config: dict[str, Any]
    ) -> ExternalFetchResult:
        """Override the ABC default: Jira says whether there is more than it returned.

        Data Center / Server reports a total ("the first 100 of 412"). Cloud reports
        none, only that another page exists, so a cut list there has no denominator.
        """
        return self._backend(config).fetch_result(
            base_url=base_url, secret=secret, config=config or {}
        )


def _as_dict(value: Any) -> dict[str, Any]:
    """Narrow an untrusted JSON value to a dict (empty if it is not one).

    Jira nests ``fields.status.statusCategory``; any level can be absent or a
    non-object in a malformed response. Coercing to ``{}`` keeps the mapping
    total without a cascade of ``isinstance`` guards at each ``.get`` site.
    """
    return value if isinstance(value, dict) else {}


def _as_dicts(value: Any) -> list[dict[str, Any]]:
    """The objects in an untrusted JSON array (empty if it is not an array)."""
    return [item for item in value if isinstance(item, dict)] if isinstance(value, list) else []


def _as_non_negative_int(value: Any) -> int | None:
    """Narrow an untrusted JSON number to a count, or ``None`` if it is not one.

    ``total`` comes from the provider, so it can be absent, a string, a float, or
    negative. Anything that is not a plain non-negative ``int`` degrades to
    ``None`` ("unknown"), because a wrong number here becomes a wrong sentence in
    the owner's UI — "showing the first 100 of -1" is worse than saying nothing.
    ``bool`` is excluded explicitly: it is an ``int`` subclass, so ``True`` would
    otherwise read as a total of 1.
    """
    if isinstance(value, bool) or not isinstance(value, int):
        return None
    return value if value >= 0 else None


def _parse_iso_date(value: Any) -> date | None:
    """Parse a Jira ``YYYY-MM-DD`` due date, tolerating null / bad shapes."""
    if not isinstance(value, str) or not value:
        return None
    try:
        return date.fromisoformat(value[:10])
    except ValueError:
        return None


def parse_retry_after(headers: dict[str, str], *, now: datetime | None = None) -> float | None:
    """Seconds to wait from a ``Retry-After`` header, or ``None`` if unusable.

    RFC 9110 permits delta-seconds (``Retry-After: 30``) or an absolute HTTP-date;
    Jira Cloud sends the former and a fronting proxy may rewrite it to the latter,
    so both are read. Header lookup is case-insensitive because ``EgressResponse``
    carries a plain ``dict``, not a case-folding mapping.

    Total by design: anything unparseable or negative yields ``None``, so a
    malformed header degrades to "no hint" rather than raising inside the failure
    path it is trying to describe.
    """

    raw = ""
    for key, value in headers.items():
        if key.lower() == "retry-after":
            raw = (value or "").strip()
            break
    if not raw:
        return None
    try:
        seconds = float(int(raw))
    except ValueError:
        # parsedate_to_datetime RAISES on an unparseable value (it does not return
        # None), so this has to be caught or a junk header crashes the 429 path.
        try:
            parsed = email.utils.parsedate_to_datetime(raw)
        except (TypeError, ValueError):
            return None
        if parsed is None:  # pragma: no cover — defensive across versions
            return None
        reference = now or datetime.now(UTC)
        try:
            seconds = (parsed - reference).total_seconds()
        except (TypeError, ValueError):
            return None
    return seconds if seconds >= 0 else None


class ExternalSourceError(Exception):
    """A source could not complete a read (transport, non-200, or bad body).

    The caller keeps the last-good cache and surfaces a staleness note
    (ADR-0097 §5) rather than wiping items on a transient failure.
    """


class ExternalSourceHttpError(ExternalSourceError):
    """The source answered with an HTTP status that has no error type of its own."""

    def __init__(self, message: str, status: int) -> None:
        super().__init__(message)
        self.status = status


class ExternalSourceTooLarge(ExternalSourceError):
    """The answer was longer than the size limit, so it was cut and cannot be parsed."""


class ExternalSourceAuthError(ExternalSourceError):
    """The source rejected the credential (401/403).

    Distinct from :class:`ExternalSourceError` so the caller can short-circuit
    retries and flip the connection to ``auth_failed`` (ADR-0097 §5) instead of
    backing off and retrying a dead token.
    """


class ExternalSourceRateLimited(ExternalSourceError):
    """The source rate-limited the read (HTTP 429) — #2924.

    Distinct from :class:`ExternalSourceError` because the two need opposite
    handling and conflating them produced the wrong belief. The generic case means
    "the provider is having a moment"; the worker retires the attempt and the user
    (or the next poll) re-triggers. A 429 is not that: it is the provider
    explicitly saying *when* to come back, so the pull is re-queued against that
    clock instead of dead-lettered as "unreachable" — which is what made a
    transient Jira rate limit read to the owner as a broken connection.

    Attributes:
        retry_after: Seconds until the source will accept another request, parsed
            from ``Retry-After``, or ``None`` when the header was absent or
            unparseable. ``None`` means "no hint" and the caller applies its own
            default backoff — never "do not retry".
    """

    def __init__(self, message: str, retry_after: float | None = None) -> None:
        super().__init__(message)
        self.retry_after = retry_after


class ExternalSourceConfigError(ExternalSourceError):
    """The connection's stored ``config`` cannot produce a safe query.

    Distinct from :class:`ExternalSourceError` for the same reason
    :class:`ExternalSourceAuthError` is: the generic case means "the provider is
    having a moment, keep the cache and retry", and retrying fixes nothing here —
    the stored filter will be just as unusable next time. Without the distinction
    a connection carrying a bad filter reports "unreachable" forever while serving
    a cache that was populated under the *unscoped* query, which is the wrong
    belief #2888 exists to prevent, reached by another route. Subclasses
    ``ExternalSourceError`` so any caller that only knows the base class still
    degrades safely.
    """


# ---------------------------------------------------------------------------
# Registry instance + OSS registration list
# ---------------------------------------------------------------------------

# Distinct from TASK_LINK_PROVIDERS (ADR-0097 §1) — do not merge the two.
EXTERNAL_TASK_SOURCES = ProviderRegistry("EXTERNAL_TASK_SOURCES", ExternalTaskSource)

# Registered against EXTERNAL_TASK_SOURCES in IntegrationsConfig.ready(). OSS
# owns ``jira`` here (read-only personal pull, Cloud + Data Center / Server);
# Enterprise appends its own.
OSS_EXTERNAL_TASK_SOURCES: tuple[type[ExternalTaskSource], ...] = (JiraSource,)


# Fields the field-length caps above were sized against, re-exported so the model
# module and tests assert against one source of truth rather than magic numbers.
EXTERNAL_WORK_ITEM_FIELD_CAPS: dict[str, int] = {
    "external_id": _MAX_EXTERNAL_ID,
    "title": _MAX_TITLE,
    "external_status": _MAX_STATUS,
    "external_url": _MAX_URL,
}
