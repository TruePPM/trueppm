from __future__ import annotations

import pytest
from rest_framework.exceptions import ValidationError

from trueppm_api.core.query_params import parse_datetime_param


def test_aware_naive_and_bare_date() -> None:
    assert parse_datetime_param("x", "2026-03-01T00:00:00Z").tzinfo is not None
    assert parse_datetime_param("x", "2026-03-01T10:00:00").tzinfo is not None
    assert parse_datetime_param("x", "2026-03-01").hour == 0


@pytest.mark.parametrize("bad", ["null", "", "2026-13-01", "2026-02-30T00:00:00Z"])
def test_garbage_raises_400_keyed_by_name(bad: str) -> None:
    with pytest.raises(ValidationError) as exc:
        parse_datetime_param("started_after", bad)
    assert "started_after" in exc.value.detail
