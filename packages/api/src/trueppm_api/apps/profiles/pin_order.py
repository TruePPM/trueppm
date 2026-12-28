"""The order one person keeps their pins in (ADR-1740).

A pin carries a nullable ``position``. Null means "never arranged" and sorts after every
explicit position, newest pin first, so the list is unchanged for anyone who has not
moved a pin. The first move ranks the whole list; pins added later stay null and land
at the end, which leaves an arranged list as its owner left it.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any
from uuid import UUID

from django.db import transaction
from django.db.models import F, QuerySet

if TYPE_CHECKING:
    from trueppm_api.apps.profiles.models import UserPin


class PinNotFound(Exception):
    """The item to move is not one of this user's pins."""


class PinAnchorInvalid(ValueError):
    """The anchor is the moved item itself, or not one of this user's pins."""

    def __init__(self, field: str, message: str) -> None:
        self.field = field
        self.message = message
        super().__init__(message)


def ordered_pins(user: Any) -> QuerySet[UserPin]:
    """``user``'s own pins in display order, with what the wire shape reads joined in."""
    from trueppm_api.apps.profiles.models import UserPin

    return (
        UserPin.objects.filter(user=user)
        .select_related("project", "project__program", "program")
        .order_by(F("position").asc(nulls_last=True), "-pinned_at", "id")
    )


@transaction.atomic
def reorder_pin(
    user: Any,
    target_id: UUID,
    *,
    before_id: UUID | None = None,
    after_id: UUID | None = None,
) -> None:
    """Move one of ``user``'s pins next to another, or to the end when no anchor is given.

    Ids are the pinned project's or program's own id. The caller's pins are locked as a
    set, so a second reorder waits for the first and then ranks what the first wrote.

    The rows are sorted here rather than by the query on purpose: PostgreSQL applies
    ``ORDER BY`` before it waits for a row lock, so after a wait the rows come back with
    fresh values in their old order. The query orders by ``pk`` only, which gives two
    concurrent reorders the same lock order.

    Raises:
        PinNotFound: ``target_id`` is not one of ``user``'s pins.
        PinAnchorInvalid: the anchor is ``target_id`` or not one of ``user``'s pins.
    """
    from trueppm_api.apps.profiles.models import UserPin

    pins = list(UserPin.objects.select_for_update().filter(user=user).order_by("pk"))
    pins.sort(key=_display_key)
    order = [_target_id(pin) for pin in pins]
    if target_id not in order:
        raise PinNotFound
    moved = pins.pop(order.index(target_id))
    order.remove(target_id)

    field, anchor = ("before_id", before_id) if before_id is not None else ("after_id", after_id)
    if anchor is None:
        index = len(pins)
    elif anchor == target_id:
        raise PinAnchorInvalid(field, "An item cannot be placed next to itself.")
    elif anchor not in order:
        raise PinAnchorInvalid(field, "Not one of your pinned items.")
    else:
        index = order.index(anchor) + (0 if before_id is not None else 1)
    pins.insert(index, moved)

    changed = []
    for position, pin in enumerate(pins, start=1):
        if pin.position != position:
            pin.position = position
            changed.append(pin)
    UserPin.objects.bulk_update(changed, ["position"])


def _target_id(pin: UserPin) -> UUID | None:
    return pin.project_id or pin.program_id


def _display_key(pin: UserPin) -> tuple[bool, int, float, UUID]:
    """Python twin of :func:`ordered_pins`' ``order_by``; a test holds the two together."""
    return (pin.position is None, pin.position or 0, -pin.pinned_at.timestamp(), pin.pk)
