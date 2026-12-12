"""Runtime deprecation signals for REST responses (RFC 9745 / RFC 8594).

`api/stability.md` § Deprecation window promises that a deprecated endpoint,
query parameter or alias answers with a ``Deprecation`` header (and a ``Link``
to its replacement) for at least one minor release before removal, so a client
can detect reliance on it without reading release notes. The 0.5 contract
deprecations spell that header set here so they share one shape and a test can
assert it with one helper. ``with_hidden_views_deprecation`` (profiles) predates this
module and still spells its own set, because it links a doc page with
``rel="deprecation"`` rather than a ``successor-version``.
"""

from __future__ import annotations

from dataclasses import dataclass

from rest_framework.response import Response


@dataclass(frozen=True)
class Deprecation:
    """One deprecated surface's header values.

    Attributes:
        deprecated_at: RFC 9745 structured-field date, ``@<unix seconds>`` — the
            day the deprecation was announced.
        sunset: RFC 8594 HTTP-date of the earliest removal.
        replacement: Absolute path or URL of the surface to migrate to. Emitted as
            ``Link: <replacement>; rel="successor-version"``. Empty when there is no
            replacement.
    """

    deprecated_at: str
    sunset: str
    replacement: str = ""


#: The 0.5 contract-consistency deprecations (#4289, #4480, #4485) share one
#: announcement date and one earliest removal: one minor release after 0.5.
CONTRACT_05_DEPRECATED_AT = "@1797033600"  # 2026-12-12T00:00:00Z
CONTRACT_05_SUNSET = "Thu, 01 Jul 2027 00:00:00 GMT"


def mark_deprecated(response: Response, deprecation: Deprecation) -> Response:
    """Attach the ``Deprecation`` / ``Sunset`` / ``Link`` headers to ``response``."""
    response["Deprecation"] = deprecation.deprecated_at
    response["Sunset"] = deprecation.sunset
    if deprecation.replacement:
        response["Link"] = f'<{deprecation.replacement}>; rel="successor-version"'
    return response
