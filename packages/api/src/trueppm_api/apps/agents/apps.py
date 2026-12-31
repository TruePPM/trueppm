"""AppConfig for the agents app — OSS agent-as-actor audit substrate (ADR-0112)."""

from __future__ import annotations

from django.apps import AppConfig


class AgentsConfig(AppConfig):
    name = "trueppm_api.apps.agents"
    verbose_name = "Agents"
    default_auto_field = "django.db.models.BigAutoField"

    def ready(self) -> None:
        from trueppm_api.apps.agents.services import count_refusals_since
        from trueppm_api.apps.workspace.capabilities import set_refusal_counter

        set_refusal_counter(count_refusals_since)
        # Connects the refusal Inbox receiver (#4814).
        from trueppm_api.apps.agents import receivers  # noqa: F401
