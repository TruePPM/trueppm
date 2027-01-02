"""``manage.py load_workspace_config``: compare a settings file with this install (ADR-1807)."""

from __future__ import annotations

import sys
from pathlib import Path
from typing import Any

from django.contrib.auth import get_user_model
from django.core.management.base import BaseCommand, CommandError, CommandParser

from trueppm_api.apps.observability.workspace_config import (
    ConfigDocumentError,
    load_document,
    parse_document,
    render_change,
)


class Command(BaseCommand):
    """Dry run unless ``--apply``: a file that was never meant for this install shows first."""

    help = (
        "Show how a file from dump_workspace_config differs from this install's settings, "
        "and with --apply save the differences. All of them are saved or none are. A "
        "setting the file leaves out is not touched."
    )

    def add_arguments(self, parser: CommandParser) -> None:
        parser.add_argument("path", help='The file to read, or "-" for standard input.')
        parser.add_argument(
            "--actor",
            required=True,
            metavar="USERNAME",
            help=(
                "The user the changes are made as, and recorded against in the audit log. "
                "Needs to be a workspace Admin, and a superuser to change retention."
            ),
        )
        parser.add_argument(
            "--apply", action="store_true", help="Save the changes. Without it, only show them."
        )
        parser.add_argument(
            "--confirm-workspace",
            default="",
            metavar="NAME",
            help="The workspace's exact name. Needed to turn off an area that holds data.",
        )

    def handle(self, *args: Any, **options: Any) -> None:
        try:
            document = parse_document(self._read(options["path"]))
            result = load_document(
                document,
                actor=self._actor(options["actor"]),
                apply=options["apply"],
                confirm_workspace=options["confirm_workspace"],
            )
        except ConfigDocumentError as exc:
            raise CommandError(f"{exc} Nothing was changed.") from exc
        for change in result.changes:
            self.stdout.write(render_change(change))
        for note in result.notes:
            self.stderr.write(f"Note: {note}")
        count = len(result.changes)
        if not count:
            self.stdout.write("No differences. Nothing to change.")
        elif options["apply"]:
            self.stdout.write(self.style.SUCCESS(f"Saved {count} setting(s)."))
        else:
            self.stdout.write(
                self.style.WARNING(f"{count} setting(s) differ. Run again with --apply to save.")
            )

    def _read(self, path: str) -> str:
        try:
            return sys.stdin.read() if path == "-" else Path(path).read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError) as exc:
            raise CommandError(f"Could not read {path}: {exc}") from exc

    def _actor(self, username: str) -> Any:
        """The named active account. The load checks its role against what the file changes."""
        user_model = get_user_model()
        try:
            return user_model.objects.get(username=username, is_active=True)
        except user_model.DoesNotExist as exc:
            raise CommandError(f"--actor: no active user with username {username!r}.") from exc
