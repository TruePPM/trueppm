"""Which notification channel keys a stored preference may hold (#3252).

The ADR-0049 ``NOTIFICATION_CHANNELS`` registry is the authority for channels that
have a handler, including any an Enterprise app registers. The project matrix also
renders columns that have no handler yet (``slack``, ``mobile_push``), declared by
:class:`~trueppm_api.apps.notifications.models.ProjectNotificationChannel`. A key
is valid if either names it.

Read at call time, never cached at import: registration happens in each app's
``AppConfig.ready()``, which may run after this module is imported.
"""

from __future__ import annotations

# layering-ok: the ADR-0049 registry is a public, dependency-free extension point.
from trueppm_api.apps.integrations.registry import NOTIFICATION_CHANNELS

from .models import ProjectNotificationChannel


def valid_matrix_channels() -> set[str]:
    """Channel keys accepted in a project notification matrix."""
    oss_columns = {str(value) for value in ProjectNotificationChannel.values}
    return oss_columns | set(NOTIFICATION_CHANNELS.keys())
