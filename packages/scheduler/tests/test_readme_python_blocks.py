"""Every ``python`` block in the README and embedding pages runs, top to bottom (#5485).

A reader follows the page in order, so a block that leans on a name an earlier block
rebound, or on one the page never defines, fails for them and nowhere else. The blocks of
a page share a single namespace and run in page order; a block that raises names its line.
"""

from __future__ import annotations

import re
from pathlib import Path

import pytest

_README = Path(__file__).resolve().parent.parent / "README.md"
_FENCE = re.compile(r"^```python\n(.*?)^```$", re.DOTALL | re.MULTILINE)


# django.md and fastapi.md need their frameworks; test_embedding_guides.py runs them.
# upgrade-from-0-4.md shows calls that are meant to fail, beside their fixes.
_NOT_RUN = {"django.md", "fastapi.md", "upgrade-from-0-4.md"}


def _embedding_pages() -> list[Path]:
    """The website's embedding pages, found by walking up (mutmut copies, #4880)."""
    for parent in _README.parents:
        docs = parent / "website/src/content/docs/embedding"
        if docs.is_dir():
            return sorted(p for p in docs.glob("*.md") if p.name not in _NOT_RUN)
    return []


def _blocks(page: Path = _README) -> list[tuple[int, str]]:
    text = page.read_text()
    return [(text.count("\n", 0, m.start()) + 2, m.group(1)) for m in _FENCE.finditer(text)]


def test_the_readme_has_python_blocks() -> None:
    assert len(_blocks()) >= 10


def _run_in_page_order(page: Path) -> None:
    namespace: dict[str, object] = {"__name__": "__readme__"}
    for line, source in _blocks(page):
        try:
            exec(compile(source, f"{page.name}:{line}", "exec"), namespace)
        except Exception as exc:
            raise AssertionError(
                f"{page.name} python block at line {line} failed: {type(exc).__name__}: {exc}"
            ) from exc


def test_every_readme_python_block_runs_in_page_order(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(tmp_path)  # a block may write a file
    _run_in_page_order(_README)


def test_every_embedding_page_python_block_runs_in_page_order(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(tmp_path)  # a block may write a file
    pages = _embedding_pages()
    if not pages:
        pytest.skip("website docs tree is not present (standalone scheduler package)")
    assert "scheduler-guide.md" in {page.name for page in pages}
    for page in pages:
        _run_in_page_order(page)
