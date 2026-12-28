#!/usr/bin/env python3
"""Extract the values blocks openshift.md tells an operator to set (#3733).

``helm:restricted`` installs the chart with the page's own YAML, so the drill and
the documentation cannot drift apart. Two blocks are read:

* ``values``     -- the fenced block under "## Values to set for OpenShift".
* ``datastores`` -- the block that sets the bundled postgresql/valkey ids to "".

Usage: helm-openshift-values.py {values|datastores} <openshift.md>
       helm-openshift-values.py --self-test
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

# (heading that opens the section, text an acceptable block must contain)
BLOCKS = {
    "values": ("## Values to set for OpenShift", ("runAsUser: null", "fsGroup: null")),
    "datastores": (
        "### The bundled dev/demo `postgresql` and `valkey` subcharts",
        ("postgresql:", "valkey:", 'runAsUser: ""', 'fsGroup: ""'),
    ),
}

FENCE = re.compile(r"^```yaml\n(.*?)^```$", re.MULTILINE | re.DOTALL)


def extract(doc: str, name: str) -> str:
    """Return the named block, or raise ValueError if the page no longer has it."""
    heading, required = BLOCKS[name]
    start = doc.find(f"\n{heading}\n")
    if start < 0:
        raise ValueError(f"heading not found: {heading}")
    body = doc[start + len(heading) + 2 :]
    end = re.search(r"^## ", body, re.MULTILINE)
    if end:
        body = body[: end.start()]
    for block in FENCE.findall(body):
        if all(token in block for token in required):
            return str(block)
    raise ValueError(f"no yaml block under {heading!r} containing {required}")


def self_test() -> int:
    good = (
        "x\n## Values to set for OpenShift\n\n```yaml\npodSecurityContext:\n"
        "  runAsUser: null\n  fsGroup: null\n```\n## Next\n```yaml\nfsGroup: 1\n```\n"
    )
    assert extract(good, "values").startswith("podSecurityContext:")
    for bad in (
        "no heading",
        good.replace("fsGroup: null", "fsGroup: 1000"),
        # A block that moved out of its section must not be picked up from the next one.
        "x\n## Values to set for OpenShift\n\n## Next\n```yaml\nrunAsUser: null\nfsGroup: null\n```\n",
    ):
        try:
            extract(bad, "values")
        except ValueError:
            continue
        raise AssertionError(f"accepted a page without the block: {bad!r}")
    # The real page must yield both blocks.
    page = (
        Path(__file__).resolve().parent.parent
        / "packages/website/src/content/docs/administration/openshift.md"
    ).read_text(encoding="utf-8")
    for name in BLOCKS:
        extract(page, name)
    print("helm-openshift-values: self-test OK")
    return 0


def main(argv: list[str]) -> int:
    if argv == ["--self-test"]:
        return self_test()
    if len(argv) != 2 or argv[0] not in BLOCKS:
        print(__doc__, file=sys.stderr)
        return 2
    try:
        sys.stdout.write(extract(Path(argv[1]).read_text(encoding="utf-8"), argv[0]))
    except (OSError, ValueError) as exc:
        print(f"helm-openshift-values: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
