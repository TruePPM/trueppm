"""Every ``python`` block in the README runs, top to bottom, in one session (#5485).

A reader follows the page in order, so a block that leans on a name an earlier block
rebound, or on one the page never defines, fails for them and nowhere else. The blocks
share a single namespace and run in page order; a block that raises names its line.
"""

from __future__ import annotations

import re
from pathlib import Path

_README = Path(__file__).resolve().parent.parent / "README.md"
_FENCE = re.compile(r"^```python\n(.*?)^```$", re.DOTALL | re.MULTILINE)


def _blocks() -> list[tuple[int, str]]:
    text = _README.read_text()
    return [(text.count("\n", 0, m.start()) + 2, m.group(1)) for m in _FENCE.finditer(text)]


def test_the_readme_has_python_blocks() -> None:
    assert len(_blocks()) >= 10


def test_every_readme_python_block_runs_in_page_order() -> None:
    namespace: dict[str, object] = {"__name__": "__readme__"}
    for line, source in _blocks():
        try:
            exec(compile(source, f"README.md:{line}", "exec"), namespace)
        except Exception as exc:
            raise AssertionError(
                f"README.md python block at line {line} failed: {type(exc).__name__}: {exc}"
            ) from exc
