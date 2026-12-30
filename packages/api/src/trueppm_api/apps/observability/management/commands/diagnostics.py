"""``manage.py diagnostics dump``: the diagnostic bundle without the web UI (#2398)."""

from __future__ import annotations

import os
from typing import Any

from django.core.management.base import BaseCommand, CommandError, CommandParser

from trueppm_api.apps.observability.diagnostics import build_bundle, render_bundle


class Command(BaseCommand):
    """Print the bundle; with ``--output``, print it, ask, then write exactly that text."""

    help = (
        "Print a diagnostic bundle for a bug report: versions, counts, queue state and "
        "recent error types. It holds no names, addresses, URLs or secrets, and it is "
        "never sent anywhere."
    )

    def add_arguments(self, parser: CommandParser) -> None:
        parser.add_argument("action", choices=["dump"])
        parser.add_argument(
            "--output",
            metavar="PATH",
            help="Also write the bundle to a new file, after showing it and asking.",
        )

    def handle(self, *args: Any, **options: Any) -> None:
        text = render_bundle(build_bundle())
        self.stdout.write(text)
        path = options["output"]
        if not path:
            return
        try:
            answer = input(f"Write the text above to {path}? [y/N] ")
        except EOFError:
            raise CommandError(
                "--output asks before it writes, so it needs a terminal. Nothing was written."
            ) from None
        if answer.strip().lower() not in ("y", "yes"):
            self.stderr.write("Nothing was written.")
            return
        try:
            # O_EXCL: never overwrite, and never follow a link someone left at the path.
            handle = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        except OSError as exc:
            raise CommandError(f"Could not create {path}: {exc.strerror}") from exc
        with os.fdopen(handle, "w", encoding="utf-8") as file:
            file.write(text + "\n")
        self.stderr.write(f"Wrote {path}. It has not been sent anywhere.")
