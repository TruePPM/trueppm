"""``manage.py dump_workspace_config``: the workspace's settings as a diffable file (ADR-1807)."""

from __future__ import annotations

from typing import Any

from django.core.management.base import BaseCommand

from trueppm_api.apps.observability.workspace_config import build_document, render_document


class Command(BaseCommand):
    """Print the document on stdout. Anything else goes to stderr, so a redirect is clean."""

    help = (
        "Print the workspace settings stored in the database as JSON, to compare two "
        "installs or to keep beside the Helm values. It leaves out stored passwords, tokens "
        "and client secrets, but does not detect a token in the path of the feedback link. "
        "Values set by the deployment are marked read-only."
    )

    def handle(self, *args: Any, **options: Any) -> None:
        document = build_document()
        self.stdout.write(render_document(document), ending="")
        for name, reason in sorted(document["withheld"].items()):
            self.stderr.write(f"Left out {name}: {reason}.")
