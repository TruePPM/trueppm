"""The library how-to pages on the docs site, executed as written (#914).

Readers copy these into their own code, so a renamed parameter or a changed
number has to fail here first. The notebooks are executed separately, by the
``scheduler:notebooks`` CI check.
"""

from __future__ import annotations

import io
import re
from contextlib import redirect_stdout
from pathlib import Path

import pytest

_PAGES = (
    "critical-path-method-python.md",
    "monte-carlo-schedule-risk-python.md",
    "pert-estimate-python.md",
)


def _find_docs_dir() -> Path:
    """The website's ``embedding/`` docs dir (walks up: mutmut runs a copied tree, #4880)."""
    here = Path(__file__).resolve()
    for parent in here.parents:
        candidate = parent / "website/src/content/docs/embedding"
        if candidate.is_dir():
            return candidate
    return here.parents[2] / "website/src/content/docs/embedding"


@pytest.mark.parametrize("page", _PAGES)
def test_howto_page_prints_what_it_shows(page: str) -> None:
    """Every ``python`` block prints exactly the ``text`` block that follows it."""
    text = (_find_docs_dir() / page).read_text()
    fences = re.findall(r"^```(python|text)\n(.*?)^```$", text, flags=re.DOTALL | re.MULTILINE)
    namespace: dict[str, object] = {"__name__": "page"}
    printed = ""
    checked = 0
    for language, body in fences:
        if language == "python":
            buffer = io.StringIO()
            with redirect_stdout(buffer):
                exec(compile(body, page, "exec"), namespace)
            printed = buffer.getvalue()
        else:
            assert printed == body
            checked += 1
    assert checked >= 2, f"{page}: expected python/output pairs"
