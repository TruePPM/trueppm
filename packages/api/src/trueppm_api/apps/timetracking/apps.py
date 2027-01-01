"""App config for the time-tracking app (ADR-0185)."""

from django.apps import AppConfig


class TimetrackingConfig(AppConfig):
    default_auto_field = "django.db.models.BigAutoField"
    name = "trueppm_api.apps.timetracking"
    verbose_name = "Time tracking"

    def ready(self) -> None:
        # Import for side effects: the receiver that records cascaded entry deletes.
        from trueppm_api.apps.timetracking import receivers  # noqa: F401
