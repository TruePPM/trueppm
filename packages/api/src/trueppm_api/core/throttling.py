"""Probe-exempt default throttles for the general API rate limit (#1080).

TruePPM installs a global ``DEFAULT_THROTTLE_CLASSES`` so every endpoint that
does not declare its own scoped throttle still gets a baseline anon/user rate
limit (bounded DoS / resource-starvation protection for self-hosters). The one
hazard a *global* throttle introduces is that it would also count the
unauthenticated Kubernetes probe endpoints — ``/api/v1/health/`` (liveness) and
``/api/v1/edition/`` (the shell's startup edition read) — which orchestrators
hit on a tight loop. If those requests consumed the shared anon bucket, a busy
readiness loop could 429 the liveness probe and cause Kubernetes to restart a
perfectly healthy pod.

This is exactly why ``settings/base.py`` historically shipped *scoped throttles
only* and deliberately avoided a bare ``AnonRateThrottle``. The classes below
resolve that tension: they are the standard DRF anon/user throttles with a
single override — ``get_cache_key`` returns ``None`` (which DRF treats as "do
not throttle this request") for the probe paths — so the global default can be
turned on without ever rate-limiting a k8s probe.

``/api/v1/readyz`` is deliberately **not** in that exempt set (#2820, #3346).
Unlike ``/health/`` and ``/edition/`` it is not free — every call does a real
database and cache round-trip — so a full exemption meant an unauthenticated
caller who reached the pod IP directly (the probe path bypasses the Ingress)
could drive unbounded database load with no rate limit at all. It gets its own
scoped throttle instead (``ReadyzRateThrottle`` below), generous enough that no
documented probe configuration comes close to tripping it.
"""

from __future__ import annotations

import hashlib
import ipaddress
from typing import TYPE_CHECKING, Any, cast

from django.http import HttpRequest
from rest_framework.request import Request
from rest_framework.settings import api_settings
from rest_framework.throttling import (
    AnonRateThrottle,
    BaseThrottle,
    SimpleRateThrottle,
    UserRateThrottle,
)

if TYPE_CHECKING:
    # Imported for type hints only. A runtime ``from rest_framework.views import
    # APIView`` would be circular: DRF's ``APIView`` class body eagerly resolves
    # ``DEFAULT_THROTTLE_CLASSES`` (→ this module) while ``rest_framework.views``
    # is still initializing, before ``APIView`` itself is bound. ``from __future__
    # import annotations`` keeps the annotations below as strings, so this import
    # is never needed at runtime.
    from rest_framework.views import APIView

# Kubernetes liveness and edition-discovery probes. Free to answer (no DB/cache
# round-trip) and hit on a tight orchestrator loop, so the general default
# throttle must never count them (returning None from get_cache_key skips
# throttling for the request). Stored trailing-slash-normalized so the check is
# robust whether or not the request path carries the trailing slash.
#
# ``/api/v1/readyz`` is NOT here — see ``ReadyzRateThrottle`` below (#2820,
# #3346): unlike these two it does real dependency round-trips, so it gets its
# own bounded scope instead of a blanket exemption.
_PROBE_EXEMPT_PATHS = frozenset(
    path.rstrip("/") for path in ("/api/v1/health/", "/api/v1/edition/")
)


def _is_probe_path(request: Request) -> bool:
    """Return True when the request targets an exempt k8s probe endpoint.

    Matches on ``path_info`` (the path *without* any ``SCRIPT_NAME`` mount prefix)
    so the exemption still fires when TruePPM is served under a sub-path — otherwise
    a probe at ``/trueppm/api/v1/health/`` would carry the prefix in ``request.path``,
    miss the exempt set, and get throttled: the exact failure this guards against.
    """
    return request.path_info.rstrip("/") in _PROBE_EXEMPT_PATHS


class ProbeExemptAnonRateThrottle(AnonRateThrottle):
    """Anonymous default throttle that never counts the k8s probe endpoints.

    Inherits the ``"anon"`` scope, so its rate comes from
    ``DEFAULT_THROTTLE_RATES["anon"]``. Only the probe exemption is added; all
    other requests are throttled exactly like the stock ``AnonRateThrottle``.
    """

    def get_cache_key(self, request: Request, view: APIView) -> str | None:
        """Skip throttling for probe paths; otherwise defer to DRF's default.

        Returning ``None`` tells DRF not to record or limit this request, which
        keeps the tight-loop liveness/readiness probes off the shared anon
        bucket (see module docstring).
        """
        if _is_probe_path(request):
            return None
        return super().get_cache_key(request, view)


class ConsumableRateThrottle(SimpleRateThrottle):
    """A ``SimpleRateThrottle`` that can also be charged outside DRF's pipeline.

    DRF throttles only run from ``APIView.check_throttles``, so a door that is not
    a DRF view — the Django admin login (#3557) — cannot use one at all, and a
    door that must charge a bucket it could not know about until *inside* the view
    body — the email-identifier login retry (#3468) — cannot use one either.

    :meth:`consume_key` is the shared primitive both need: record one attempt
    against an explicit cache key and report the verdict, using the same window
    arithmetic ``SimpleRateThrottle.allow_request`` uses, so a bucket charged this
    way and a bucket charged by DRF are the same bucket with the same semantics.
    """

    @classmethod
    def consume_key(cls, key: str) -> float | None:
        """Record one attempt against ``key``'s bucket and report the verdict.

        Returns ``None`` when the attempt was within the rate, or the number of
        seconds to wait when the bucket was already at its limit.

        Charging after the fact (rather than pre-emptively) matches how DRF
        throttles work anyway — the Nth attempt is served and the N+1th refused.
        """
        throttle = cls()
        if not throttle.rate:
            # No rate configured for this scope — nothing to charge, nothing to refuse.
            return None
        throttle.key = key
        throttle.now = throttle.timer()

        # Evict entries that have aged out of the window before recording, exactly as
        # ``SimpleRateThrottle.allow_request`` does. ``throttle_success`` refreshes the
        # cache TTL on every write, so without this an entry could outlive the window
        # it belongs to and over-throttle the account. ``duration`` is set in
        # ``SimpleRateThrottle.__init__`` from ``parse_rate`` but is not declared on the
        # class, so it carries no type for mypy --strict.
        duration = cast("int", getattr(throttle, "duration", 0))
        history: list[float] = list(throttle.cache.get(throttle.key, []))
        while history and history[-1] <= throttle.now - duration:
            history.pop()
        throttle.history = history
        # ``num_requests`` and ``duration`` are set in ``SimpleRateThrottle.__init__``
        # from ``parse_rate`` but are not declared on the class, so they carry no type.
        if len(history) >= cast("int", getattr(throttle, "num_requests", 0)):
            # Already at the limit before this attempt. Report the wait and record
            # nothing — DRF's own throttle_failure does not extend the window either,
            # so a refused attempt must not push the bucket's expiry out.
            return throttle.wait()
        throttle.throttle_success()
        return None


class LoginIpRateThrottle(ConsumableRateThrottle):
    """The IP-keyed ``login`` bucket, chargeable from a non-DRF login door (#3557).

    Deliberately the **same scope and the same cache key** as the
    ``ScopedRateThrottle`` the API login runs under, not a parallel bucket of its
    own. ``/api/v1/auth/token/`` and ``/admin/login/`` are two doors onto one
    credential set, so an attacker who exhausts one must not find the other's
    allowance untouched — a per-door bucket would hand them ``2 x`` the guesses
    the ``login`` rate is written to permit. Sharing it also means an operator who
    tunes the rate tunes both doors, with nothing to keep in sync.

    The key derivation mirrors ``ScopedRateThrottle.get_cache_key`` exactly
    (account pk when the request is already authenticated, client IP otherwise);
    if the two ever drift the buckets silently stop being the same bucket, which
    is why :meth:`cache_key_for_request` is the single place either spells it out.
    """

    scope = "login"

    def get_cache_key(self, request: Request, view: APIView) -> str | None:
        """Key on the account pk when authenticated, the client IP otherwise."""
        return self.cache_key_for_request(request)

    @classmethod
    def cache_key_for_request(cls, request: HttpRequest | Request) -> str:
        """Return the ``login``-scope bucket key for ``request``'s source.

        Accepts a plain Django ``HttpRequest`` as well as a DRF ``Request``: it
        reads only ``request.user`` and ``request.META``, both of which the
        ``AuthenticationMiddleware`` has already populated on the admin login path.
        """
        throttle = cls()
        user = getattr(request, "user", None)
        # ``get_ident`` is annotated for a DRF ``Request`` but reads only ``META``
        # (``HTTP_X_FORWARDED_FOR`` / ``REMOTE_ADDR``) plus the ``NUM_PROXIES``
        # setting, so a plain ``HttpRequest`` satisfies it at runtime. Narrowing
        # here rather than duplicating DRF's proxy-depth logic is what keeps the
        # admin door's key byte-identical to the API login's.
        ident = (
            user.pk
            if user is not None and user.is_authenticated
            else throttle.get_ident(cast("Request", request))
        )
        return cls.cache_format % {"scope": cls.scope, "ident": ident}

    @classmethod
    def consume(cls, request: HttpRequest | Request) -> float | None:
        """Charge one login attempt from ``request``'s source against the IP bucket."""
        return cls.consume_key(cls.cache_key_for_request(request))


class LoginAccountRateThrottle(ConsumableRateThrottle):
    """Per-*account* login throttle, keyed on the submitted username (#1717).

    Why this exists alongside the IP-keyed ``login`` throttle:
        The stock login throttle keys only on the client IP, so it caps guesses
        *per source address*. A distributed credential-stuffing attack against a
        single account rotates through a botnet / proxy pool, giving the attacker
        the full per-IP allowance from every fresh IP — the aggregate guess rate
        against that one account is unbounded even though no single IP trips the
        limit. This throttle closes that gap by counting failed *and* successful
        attempts against the same normalized username regardless of source IP, so
        an account under distributed attack is locked out after the per-account
        rate no matter how many IPs participate. It is *stacked* with (not a
        replacement for) the IP throttle: both must pass, so IP-local flooding and
        cross-IP account targeting are each bounded.

    Privacy: the username is lowercased/trimmed and SHA-256 hashed before it goes
    into the cache key, so the raw email/username is never persisted in the cache
    backend (or leaked through a cache-key dump). Hashing is sufficient here — the
    key only needs to be stable and collision-resistant, not reversible.

    This is basic brute-force hardening (table-stakes self-hosting security), not
    an org-wide enforced lockout *policy* with admin-configurable escalation /
    unlock workflows — that governance layer is Enterprise.
    """

    scope = "login_account"

    def get_cache_key(self, request: Request, view: APIView) -> str | None:
        """Key the throttle on the hashed, normalized submitted username.

        Returns ``None`` (skip this throttle) when no username is present so a
        malformed request is not charged against an empty-string bucket — the IP
        throttle still applies to those. Reading ``request.data`` here parses the
        request body once (DRF caches it), which is safe inside ``check_throttles``.
        """
        # ``hasattr(request, "data")`` alone is insufficient: a non-object JSON body
        # (list/str/scalar) makes ``request.data`` a non-dict with no ``.get``, which
        # would raise AttributeError inside check_throttles → 500 before the login
        # serializer ever runs (#2126). A non-object body carries no username, so
        # treat it as "no username" → skip this throttle (the IP throttle still bites).
        username = request.data.get("username") if isinstance(request.data, dict) else None
        if not username:
            return None
        return self.cache_key_for(str(username))

    @classmethod
    def cache_key_for(cls, identifier: str) -> str:
        """Return the bucket key for ``identifier``.

        The single owner of this throttle's key derivation. ``get_cache_key`` and
        ``charge`` must not each spell the hash out, or the two drift and the
        canonical charge silently stops landing in the bucket ``get_cache_key``
        reads.
        """
        ident = hashlib.sha256(identifier.strip().lower().encode("utf-8")).hexdigest()
        return cls.cache_format % {"scope": cls.scope, "ident": ident}

    @classmethod
    def consume(cls, identifier: str) -> float | None:
        """Record one attempt against ``identifier``'s bucket and report the verdict.

        Returns ``None`` when the attempt was within the rate, or the number of
        seconds to wait when the bucket was already at its limit.

        Why this exists (#3468): the throttle runs in ``check_throttles``, *before*
        the view body, so it can only ever key on the identifier as submitted. Once
        one account answers to two identifiers (its username and its email), an
        attacker gets two independent per-account buckets and the effective guess
        allowance against that account doubles — which defeats exactly the cross-IP
        protection #1717 added. Resolving the email inside ``get_cache_key`` would
        put an unauthenticated, unindexed ``email__iexact`` query in front of *every*
        login, so instead the login view calls this once it has resolved an email to
        its canonical username.

        **Recording is not enough, and the half-measure is the trap.** The username
        bucket already accumulates every username-form attempt (DRF charges it in
        ``allow_request``) and now every email-form attempt too, so it holds the true
        total — but nothing *checks* it on the email path, and an attacker who spends
        the username budget first then finds the email's own bucket empty and gets a
        second full allowance. Only the email-first order would be capped, which is
        worse than not fixing it at all: the protection looks complete and is
        order-dependent. So this both records **and** reports, and the view refuses
        on a ``None``-less return.

        The residual is a narrow oracle and it is the right trade: an attacker who
        already knows a username, and who spends that account's entire per-window
        budget on it, can then learn whether a given address belongs to that same
        account by whether they get a 429 rather than a 401. That leaks a mapping
        between two identifiers of one already-known account, at one bit per window,
        at the cost of the guesses they came for — against doubling the brute-force
        budget on every targeted account, permanently.

        Charging after the fact (rather than pre-emptively) matches how DRF throttles
        work anyway — the Nth attempt is served and the N+1th is refused.
        """
        return cls.consume_key(cls.cache_key_for(identifier))


class PasswordResetAccountRateThrottle(ConsumableRateThrottle):
    """Per-recipient cap on self-service password-reset emails.

    The ``password_reset`` scope counts requests per client address, so it limits how
    fast one client can ask but not how much mail one person receives: every fresh
    address brings a fresh allowance. This counts per account instead.

    It is charged by the view after the account is resolved rather than listed in
    ``throttle_classes``, because a ``429`` that appeared only for some addresses would
    tell the caller which addresses have accounts. Keyed on the account pk, so no email
    address is written to the cache.

    The count is read and then written, like every DRF throttle, so parallel requests can
    each pass it. It bounds sustained mail to one person, not the exact number.
    """

    scope = "password_reset_account"

    def parse_rate(self, rate: str | None) -> tuple[int | None, int | None]:
        """Parse ``"<count>/<seconds>s"``; DRF's own periods stop at s/m/h/d."""
        if rate is None:
            return (None, None)
        count, _, period = rate.partition("/")
        return int(count), int(period.removesuffix("s"))

    @classmethod
    def consume(cls, user_pk: object) -> float | None:
        """Charge one email to ``user_pk``; seconds to wait when the cap is reached."""
        return cls.consume_key(cls._key(user_pk))

    @classmethod
    def refund(cls, user_pk: object) -> None:
        """Take back the latest charge, for an email that was never delivered.

        Without this a mail outage would use up the allowance, and somebody with no link
        at all would still be refused one after the relay came back.
        """
        history = cls.cache.get(cls._key(user_pk))
        if history:
            # ``duration`` is set from ``parse_rate`` and not declared, as in consume_key.
            duration = cast("int", getattr(cls(), "duration", 0))
            cls.cache.set(cls._key(user_pk), history[1:], duration)

    @classmethod
    def _key(cls, user_pk: object) -> str:
        return cls.cache_format % {"scope": cls.scope, "ident": user_pk}


class ProbeExemptUserRateThrottle(UserRateThrottle):
    """Authenticated default throttle that never counts the k8s probe endpoints.

    Inherits the ``"user"`` scope, so its rate comes from
    ``DEFAULT_THROTTLE_RATES["user"]``. Only the probe exemption is added; all
    other requests are throttled exactly like the stock ``UserRateThrottle``.
    """

    def get_cache_key(self, request: Request, view: APIView) -> str | None:
        """Skip throttling for probe paths; otherwise defer to DRF's default.

        Returning ``None`` tells DRF not to record or limit this request, which
        keeps the tight-loop liveness/readiness probes off the shared user
        bucket (see module docstring).
        """
        if _is_probe_path(request):
            return None
        return super().get_cache_key(request, view)


class ReadyzRateThrottle(AnonRateThrottle):
    """Dedicated, generous rate limit for the unauthenticated ``/readyz`` probe.

    (#2820, #3346) ``/readyz`` must stay unauthenticated — kubelet carries no
    credential — but it is not free the way ``/health/`` and ``/edition/`` are:
    every call does a bounded database round-trip, a cache round-trip, and a
    migration-state check. Before this it was fully exempt from the shared
    throttle (see ``_PROBE_EXEMPT_PATHS``), which meant an unauthenticated
    caller who reached the pod IP directly — the probe path bypasses the
    Ingress entirely — could drive unbounded database load with no rate limit
    of any kind.

    A dedicated ``"readyz"`` scope rather than the shared ``"anon"`` bucket, on
    purpose: kubelet's readiness/startup probes hit the pod IP directly from
    the node, not through the Ingress, so their source IP is the node's, not an
    end user's. Sharing "anon" would let a legitimate probe loop compete with
    real anonymous traffic in both directions — draining the budget a genuine
    anonymous client needs, or (with a generous enough rate to avoid that)
    giving an attacker room under the anon scope they would not otherwise have.
    The rate itself (``DEFAULT_THROTTLE_RATES["readyz"]``) is picked to clear
    every documented probe configuration with room to spare — see
    administration/probes.md for the numbers it assumes — while still bounding
    an outright flood.
    """

    scope = "readyz"


def resolve_client_ident(request: HttpRequest | Request) -> str:
    """The raw client identity the per-IP throttles key ``request`` on (#4023).

    DRF's ``BaseThrottle.get_ident``: with ``NUM_PROXIES = n`` it takes the entry
    ``n`` hops from the *right* of ``X-Forwarded-For`` (the one the outermost
    trusted proxy appended), and ``REMOTE_ADDR`` when the header is absent or
    ``NUM_PROXIES`` is 0. Never the leftmost entry: that one is written by the
    client and is attacker-chosen at every topology. Not validated — see
    ``resolve_client_ip``.
    """
    # ``get_ident`` is annotated for a DRF ``Request`` but reads only ``META`` —
    # see ``LoginIpRateThrottle.cache_key_for_request``.
    return str(BaseThrottle().get_ident(cast("Request", request)) or "").strip()


def resolve_client_ip(request: HttpRequest | Request) -> str | None:
    """The client IP to record in an audit or security log, or ``None`` (#4023).

    Every record of "where this request came from" goes through here so that the
    forensic trail names the same address the per-IP throttles charged — an
    attacker brute-forcing login or replaying a revoked token cannot write an
    arbitrary address into the record, and the log and the throttle never
    disagree about one request. The address is only as trustworthy as
    ``TRUEPPM_NUM_PROXIES`` is correct; ``describe_client_address`` is how an
    admin checks that.

    ``None`` when the resolved value is empty or not an IP address, so the result
    is always safe for an ``inet`` column and cannot inject ``key=value`` pairs
    into a log line.
    """
    ident = resolve_client_ident(request)
    if not ident:
        return None
    try:
        return str(ipaddress.ip_address(ident))
    except ValueError:
        return None


# Bounds on the X-Forwarded-For chain echoed back by ``describe_client_address``.
# The header is caller-supplied, so the readback must not become a way to make an
# admin endpoint reflect an arbitrarily large payload.
_XFF_ECHO_MAX_ENTRIES = 16
_XFF_ECHO_MAX_ENTRY_LEN = 64


def describe_client_address(request: HttpRequest | Request) -> dict[str, Any]:
    """Read back which address the per-IP throttles key *this* request on (#4020).

    ``REST_FRAMEWORK["NUM_PROXIES"]`` is a promise about deployment topology that
    nothing else checks, and both ways of breaking it are silent: too low and every
    client shares one bucket (the throttles still answer ``429``, just to the wrong
    people); too high and a client picks its own bucket by sending
    ``X-Forwarded-For`` (the throttles still answer ``401``, just forever). The
    only way to tell is to see the address the server resolved and compare it with
    the address the request really came from — which only the caller knows. So this
    returns the resolution rather than trying to judge it from the server alone.

    ``resolved`` comes from DRF's own ``BaseThrottle.get_ident`` rather than a
    re-implementation, so it cannot drift from what ``anon``, ``login``,
    ``share_access``, ``readyz`` and the webhook IP throttle actually key on.

    ``status`` flags only the shapes the server *can* prove from one request:

    - ``fewer_hops_than_configured`` — fewer ``X-Forwarded-For`` entries arrived
      than ``NUM_PROXIES`` claims proxies. Every real proxy in the configured
      chain would have appended one, so the setting is too high for this path (or
      a proxy on it does not set the header). Either way the resolved address is
      not a proxy-attested one.
    - ``forwarded_for_ignored`` — ``NUM_PROXIES`` is 0 but the header arrived. If
      a proxy wrote it, every client shares that proxy's bucket.
    - ``unparsable`` — the resolved value is not an IP address.
    - ``non_public`` — the resolved address is private, loopback, link-local or
      otherwise not globally routable. Correct for a client inside the network;
      a proxy's address if the caller came in over the internet.
    - ``ok`` — none of the above. Still only proven by the caller: ``resolved``
      must be their own address, and must not change when they send their own
      ``X-Forwarded-For``.

    Workspace-operator-only by construction: it is surfaced on
    ``/api/v1/health/system/`` (``IsWorkspaceOperator``, superuser-gated, #4009)
    and never on the public probes, because it reveals the proxies' internal
    addresses.
    """
    meta = request.META
    raw_xff = meta.get("HTTP_X_FORWARDED_FOR")
    remote_addr = meta.get("REMOTE_ADDR")
    num_proxies = api_settings.NUM_PROXIES
    # ``get_ident`` is annotated for a DRF ``Request`` but reads only ``META`` —
    # see ``LoginIpRateThrottle.cache_key_for_request``.
    resolved = BaseThrottle().get_ident(cast("Request", request))

    chain = [entry.strip() for entry in raw_xff.split(",")] if raw_xff is not None else []
    echoed = [entry[:_XFF_ECHO_MAX_ENTRY_LEN] for entry in chain[-_XFF_ECHO_MAX_ENTRIES:]]

    status, detail = _assess_client_address(
        num_proxies=num_proxies,
        chain_len=len(chain),
        has_xff=raw_xff is not None,
        resolved=resolved,
    )
    return {
        "num_proxies": num_proxies,
        "resolved": resolved[:_XFF_ECHO_MAX_ENTRY_LEN] if resolved else resolved,
        "remote_addr": remote_addr,
        "forwarded_for": echoed,
        "forwarded_for_entries": len(chain),
        "status": status,
        "detail": detail,
    }


def _assess_client_address(
    *, num_proxies: int | None, chain_len: int, has_xff: bool, resolved: str | None
) -> tuple[str, str]:
    """Classify one request's client-address resolution (see ``describe_client_address``)."""
    if num_proxies is None:
        # DRF's legacy mode: the whole header, whitespace-stripped, is the ident.
        # TruePPM always sets NUM_PROXIES, so this only appears if an override drops it.
        return (
            "fewer_hops_than_configured",
            "NUM_PROXIES is unset, so the per-IP limits key on the whole "
            "client-supplied X-Forwarded-For header. Set TRUEPPM_NUM_PROXIES.",
        )
    if num_proxies == 0:
        if has_xff:
            return (
                "forwarded_for_ignored",
                "X-Forwarded-For arrived but TRUEPPM_NUM_PROXIES is 0, so the per-IP "
                "limits key on the immediate peer. If that peer is a proxy you run, "
                "every client shares its bucket: set TRUEPPM_NUM_PROXIES to the number "
                "of proxies in front of Django.",
            )
    elif chain_len < num_proxies:
        return (
            "fewer_hops_than_configured",
            f"TRUEPPM_NUM_PROXIES is {num_proxies} but only {chain_len} "
            "X-Forwarded-For entries arrived, so fewer proxies wrote the header than "
            "the setting claims. A client can then choose the address the per-IP "
            "limits key on. Lower TRUEPPM_NUM_PROXIES to the real number of proxies "
            "on this path, or make each proxy append to X-Forwarded-For.",
        )
    try:
        address = ipaddress.ip_address(resolved or "")
    except ValueError:
        return (
            "unparsable",
            "The address the per-IP limits key on is not an IP address, so the "
            "position TRUEPPM_NUM_PROXIES selects holds something a proxy did not "
            "write. Check the proxy chain and the setting.",
        )
    if not address.is_global:
        return (
            "non_public",
            "The per-IP limits key this request on a non-public address. That is "
            "correct if you are inside the network; if you came in over the "
            "internet it is a proxy's address and every client shares one bucket "
            "— raise TRUEPPM_NUM_PROXIES and make the outer proxy forward the chain.",
        )
    return (
        "ok",
        "Nothing wrong is provable from this request. Confirm `resolved` is your own "
        "address, and that it does not change when you send your own "
        "X-Forwarded-For header — if it does, TRUEPPM_NUM_PROXIES is too high.",
    )
