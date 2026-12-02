"""Frozen data-migration helpers for the resources app (never import live services)."""

from __future__ import annotations

from collections import defaultdict
from typing import Any


def link_unlinked_resources_by_email(resource_model: Any, user_model: Any) -> int:
    """Link each user-less resource to the one account holding its email; return the count.

    Identity used to be inferred from ``Resource.email`` at read time. Email is mutable,
    so that inference is gone and ``Resource.user`` is the only identity. Linking once at
    upgrade keeps everyone who relied on the old match from losing My Work. A resource is
    linked only when exactly one account matches case-insensitively: ambiguous and
    unmatched rows stay unlinked rather than guessing between two people.

    Idempotent: only rows with ``user`` null are considered, so a re-run converges.
    """
    by_email: dict[str, list[Any]] = defaultdict(list)
    for pk, email in user_model.objects.exclude(email="").values_list("pk", "email"):
        by_email[email.strip().lower()].append(pk)

    linked = 0
    candidates = resource_model.objects.filter(user__isnull=True).exclude(email="")
    for resource in candidates.only("pk", "email"):
        matches = by_email.get(resource.email.strip().lower(), [])
        if len(matches) == 1:
            resource_model.objects.filter(pk=resource.pk, user__isnull=True).update(
                user_id=matches[0]
            )
            linked += 1
    return linked


def link_unlinked_resources(apps: Any, schema_editor: Any) -> None:
    resource_model = apps.get_model("resources", "Resource")
    user_model = apps.get_model(*_user_label())
    link_unlinked_resources_by_email(resource_model, user_model)


def _user_label() -> tuple[str, str]:
    from django.conf import settings

    app_label, model_name = settings.AUTH_USER_MODEL.split(".")
    return app_label, model_name
