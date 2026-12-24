"""The ``_provenance`` answer stamp's serializer.

Its own module because both ``projects.serializers`` and ``scheduling.serializers``
declare it, and the second also reads the cross-project task card from the first.
"""

from __future__ import annotations

from typing import Any

from rest_framework import serializers


class AnswerProvenanceSerializer(serializers.Serializer[dict[str, Any]]):
    """The ``_provenance`` answer stamp (ADR-0112 §2.1, ADR-1381).

    ``(engine_version, input_hash)`` identifies the exact engine and inputs that
    produced the answer, so it can be reproduced by re-running that scheduler version.
    The hash does not cover the team's velocity inputs, which no critical-path
    quantity is computed from.
    """

    schema_version = serializers.IntegerField()
    engine_version = serializers.CharField()
    api_version = serializers.CharField()
    input_hash = serializers.CharField(
        help_text=(
            "sha256:<hex> over the canonical engine input; left out for an agent token "
            "that cannot read what it covers."
        )
    )
    computed_at = serializers.DateTimeField()
