"""Small helpers for validating list-filter query parameters."""

from __future__ import annotations

import datetime
from collections.abc import Iterable

from django.utils import timezone
from rest_framework.exceptions import ValidationError

from trueppm_api.core.dateparse import parse_date, parse_datetime


def require_known_value(name: str, value: str, allowed: Iterable[str]) -> None:
    """Refuse an exact vocabulary filter value that could only ever match nothing.

    An exact, case-sensitive filter that silently returns ``[]`` for a value outside
    its vocabulary reads as "no such rows" rather than "wrong filter", so the caller
    gets a 400 naming the valid values instead.
    """
    allowed = list(allowed)
    if value not in allowed:
        raise ValidationError({name: f"Unknown value. Valid values: {', '.join(allowed)}."})


def parse_datetime_param(name: str, value: str) -> datetime.datetime:
    """Parse a date/datetime filter value into an aware datetime, or answer 400.

    Passing the raw string to ``qs.filter(field__gte=...)`` defers parsing to queryset
    evaluation, where an unparseable value raises Django's ``ValidationError`` (a 500,
    not a 400). A bare ``YYYY-MM-DD`` is accepted as midnight; a naive value is made
    aware in the active timezone, matching what the ORM did with the raw string.
    """
    parsed = parse_datetime(value)
    if parsed is None:
        day = parse_date(value)
        if day is None:
            raise ValidationError({name: f"Invalid datetime {value!r} (expected ISO 8601)."})
        parsed = datetime.datetime.combine(day, datetime.time.min)
    if timezone.is_naive(parsed):
        parsed = timezone.make_aware(parsed)
    return parsed
