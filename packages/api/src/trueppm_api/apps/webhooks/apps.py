"""App config for webhooks."""

from django.apps import AppConfig


class WebhooksConfig(AppConfig):
    default_auto_field = "django.db.models.BigAutoField"
    name = "trueppm_api.apps.webhooks"

    def ready(self) -> None:
        from trueppm_api.apps.webhooks.personal import connect_time_receivers
        from trueppm_api.apps.webhooks.signals import connect_workspace_receivers

        connect_workspace_receivers()
        connect_time_receivers()
