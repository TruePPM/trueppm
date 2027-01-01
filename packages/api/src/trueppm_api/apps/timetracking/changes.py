"""Who is writing a time entry (ADR-1810 §3).

The history itself is written by ``TimeEntry.save()`` and the ``pre_delete`` receiver;
this module turns a request into the author those record.
"""

from __future__ import annotations

from rest_framework.request import Request

from trueppm_api.apps.projects.models import ApiToken
from trueppm_api.apps.timetracking.models import EntryAuthor, TimeEntryWriter


def author_from_request(request: Request) -> EntryAuthor:
    """The author of a write made by ``request``: the signed-in person, or their token.

    A token acts as its owner, so ``actor_id`` is the owner either way. The token's name
    is copied because the token can be renamed or removed after the write.
    """
    actor_id = request.user.pk
    if isinstance(request.auth, ApiToken):
        return EntryAuthor(
            written_by=TimeEntryWriter.TOKEN,
            actor_id=actor_id,
            token_id=request.auth.pk,
            token_name=request.auth.name,
        )
    return EntryAuthor(written_by=TimeEntryWriter.PERSON, actor_id=actor_id)
