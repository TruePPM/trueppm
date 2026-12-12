"""Schema wording for the advisory methodology fields (#2620).

Kept import-free so any serializer or schema hook (projects, workspace, seed export)
can share one sentence without an import cycle.
"""

from __future__ import annotations

# ``methodology`` and the resolved ``effective_methodology`` are presentation presets:
# they pick the default client surface (tabs, sprint/point chrome). The value itself can
# be locked by a workspace methodology policy (``validate_methodology`` refuses a change
# with 403), but it never restricts which resources can be created, e.g. sprints on a
# WATERFALL project. Stated in the schema so an integrator or agent reading the spec
# alone does not take the value for a domain constraint.
METHODOLOGY_ADVISORY_NOTE = (
    "Advisory presentation preset, not a constraint: it sets which surfaces clients "
    "show by default and does not restrict which resources can be created (for "
    "example, sprints can still be created on a WATERFALL project), although a "
    "workspace methodology policy can lock the value itself. Do not treat it as the "
    "gate for what an integration or agent may do."
)
