"""One database test that ``scripts/run_mutation.py`` runs before ``mutmut`` (#5643).

It builds the kept test database outside the 180 s per-test limit, which would
otherwise be charged to whichever test mutmut happens to run first. The file name
keeps it out of the normal suite: pytest collects it only when it is named.
"""

from __future__ import annotations

import pytest


@pytest.mark.django_db
def test_build_test_database() -> None:
    """Requesting the database is the whole point; there is nothing to assert."""
