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
from django.db.models import Exists, F, OuterRef, Q, QuerySet

if TYPE_CHECKING:
    from rest_framework.request import Request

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
    """Every pin ``user`` has stored, in display order, with what the wire shape reads.

    The pins API lists :func:`openable_pins`, not this.
    """
    from trueppm_api.apps.profiles.models import UserPin

    return (
        UserPin.objects.filter(user=user)
        .select_related("project", "project__program", "program")
        .order_by(F("position").asc(nulls_last=True), "-pinned_at", "id")
    )


def openable_pins(request: Request) -> QuerySet[UserPin]:
    """The caller's pins that they can open right now, in display order.

    A project follows the rule its detail endpoint uses. A program needs membership, the
    rule behind ``can_open_program`` (ADR-1740 §4): a WORKSPACE program's record is
    readable without it, but its pages are not.

    A pin left out here keeps its row and its place, so it returns where it was if access
    returns. ``program_name_visible`` is annotated for a pinned project's breadcrumb, by
    the rule ``ProjectSerializer.get_program_name`` applies.
    """
    from trueppm_api.apps.access.models import ProgramMembership, ProjectMembership
    from trueppm_api.apps.access.permissions import project_record_q
    from trueppm_api.apps.projects.models import Project, Visibility

    user: Any = request.user

    def in_program(ref: str) -> Exists:
        return Exists(
            ProgramMembership.objects.filter(
                program=OuterRef(ref), program__is_deleted=False, user=user, is_deleted=False
            )
        )

    in_project = Exists(
        ProjectMembership.objects.filter(
            project=OuterRef("project_id"), project__is_deleted=False, user=user, is_deleted=False
        )
    )
    return (
        ordered_pins(user)
        .filter(
            Q(project__in=Project.objects.filter(project_record_q(request)))
            | Q(in_program("program_id"))
        )
        .annotate(
            program_name_visible=Q(project__program__is_deleted=False)
            & (
                Q(project__program__visibility=Visibility.WORKSPACE)
                | Q(in_project)
                | Q(in_program("project__program_id"))
            )
        )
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

    Every stored pin is ranked, including any :func:`openable_pins` leaves out. The moved
    pin lands directly beside its anchor, so the listed order is always the one asked for
    and an unlisted pin keeps its place among its neighbors.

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
