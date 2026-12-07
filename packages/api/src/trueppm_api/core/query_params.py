"""Small helpers for validating list-filter query parameters."""

from __future__ import annotations

from collections.abc import Iterable

from rest_framework.exceptions import ValidationError


def require_known_value(name: str, value: str, allowed: Iterable[str]) -> None:
    """Refuse an exact vocabulary filter value that could only ever match nothing.

    An exact, case-sensitive filter that silently returns ``[]`` for a value outside
    its vocabulary reads as "no such rows" rather than "wrong filter", so the caller
    gets a 400 naming the valid values instead.
    """
    allowed = list(allowed)
    if value not in allowed:
        raise ValidationError({name: f"Unknown value. Valid values: {', '.join(allowed)}."})
