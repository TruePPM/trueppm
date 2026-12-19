"""Tests for public read-only board share links (#283, ADR-0245).

Covers the RBAC gate on management, the one-time token reveal + hashed storage,
the public endpoint's read-only minimization (comments/notes/assignees excluded by
default), the 410-vs-404 semantics, the instance kill switch, and access metering.
"""

from __future__ import annotations

import uuid
from datetime import date, timedelta
from unittest.mock import patch

import pytest
from django.contrib.auth import get_user_model
from django.core.cache import cache
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects import share_services
from trueppm_api.apps.projects.authentication import TOKEN_PREFIX, sha256_hex
from trueppm_api.apps.projects.models import (
    SCOPE_LEGACY_FULL,
    ApiToken,
    Calendar,
    Project,
    ShareLink,
    Task,
    TaskComment,
    TaskStatus,
)

User = get_user_model()


@pytest.fixture
def calendar(db):
    return Calendar.objects.create(name="Standard")


@pytest.fixture
def project(calendar):
    # public_sharing=True opts this project into the ADR-0135 sharing policy; public
    # board links require it (the workspace default is off — sharing is opt-in).
    return Project.objects.create(
        name="Riverside",
        code="RIV",
        start_date=date(2026, 1, 1),
        calendar=calendar,
        public_sharing=True,
    )


def _member(project, username, role):
    user = User.objects.create_user(username=username, password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=role)
    return user


def _client(user):
    client = APIClient()
    client.force_authenticate(user=user)
    return client


@pytest.fixture
def admin_client(project):
    return _client(_member(project, "admin", Role.ADMIN))


@pytest.fixture
def member_client(project):
    return _client(_member(project, "member", Role.MEMBER))


def _links_url(project):
    return f"/api/v1/projects/{project.pk}/share-links/"


def _public_url(token):
    return f"/api/v1/share/board/{token}/"


def _token_client(owner):
    """A session-less client bearing a live ``legacy:full`` personal token for
    ``owner`` — the "leaked PAT belonging to a project Admin" shape #2939 closes.
    """
    raw = f"{TOKEN_PREFIX}{uuid.uuid4().hex}{uuid.uuid4().hex}"
    ApiToken.objects.create(
        owner=owner,
        name="leaked",
        token_prefix=raw[len(TOKEN_PREFIX) : len(TOKEN_PREFIX) + 8],
        token_hash=sha256_hex(raw),
        created_by=owner,
        scopes=[SCOPE_LEGACY_FULL],
    )
    client = APIClient()
    client.credentials(HTTP_AUTHORIZATION=f"Bearer {raw}")
    return client


# --------------------------------------------------------------------------- #
# Management RBAC + token lifecycle
# --------------------------------------------------------------------------- #


@pytest.mark.django_db
def test_admin_creates_link_and_token_returned_once(admin_client, project):
    resp = admin_client.post(_links_url(project), {"label": "Client board"}, format="json")
    assert resp.status_code == 201
    body = resp.data
    # The raw token + relative path appear exactly once here.
    assert body["token"]
    assert body["share_path"] == f"/share/board/{body['token']}"
    assert body["label"] == "Client board"
    assert body["show_assignees"] is False
    # It is NOT retrievable again: the list serializer never carries the raw token.
    link = ShareLink.objects.get(pk=body["id"])
    assert "token" not in admin_client.get(_links_url(project)).data[0]
    # Stored hashed, never raw.
    assert link.token_hash == sha256_hex(body["token"])
    assert link.token_prefix == body["token"][:12]


@pytest.mark.django_db
def test_member_cannot_create(member_client, project):
    resp = member_client.post(_links_url(project), {}, format="json")
    assert resp.status_code == 403


@pytest.mark.django_db
def test_anonymous_cannot_create(project):
    resp = APIClient().post(_links_url(project), {}, format="json")
    assert resp.status_code in (401, 403)


@pytest.mark.django_db
def test_admin_token_cannot_create(project):
    """A leaked PAT must not be able to mint this durable public-access grant
    (#2939) — the same PAT-manages-PAT rule #2878 applied to ``/me/api-tokens/``.
    Listing is unaffected: GET never carries the raw token, so it is not the
    reconnaissance step ``/me/api-tokens/`` GET is.
    """
    admin = _member(project, "admin-token-holder", Role.ADMIN)
    resp = _token_client(admin).post(_links_url(project), {"label": "x"}, format="json")
    assert resp.status_code == 403, resp.data
    assert ShareLink.objects.filter(project=project).count() == 0
    assert _token_client(admin).get(_links_url(project)).status_code == 200


@pytest.mark.django_db
def test_created_by_is_integer_pk_and_name_is_separate(project):
    """#4290: ``created_by`` is the creator's integer PK on both the create response
    and the list — the same wire meaning as on every other schema — and the display
    name moved to ``created_by_name``. Before, ``created_by`` carried the name.
    """
    admin = _member(project, "creator", Role.ADMIN)
    admin.first_name, admin.last_name = "Ada", "Lovelace"
    admin.save()
    client = _client(admin)
    created = client.post(_links_url(project), {"label": "x"}, format="json").data
    listed = client.get(_links_url(project)).data[0]
    for body in (created, listed):
        assert body["created_by"] == admin.pk
        assert isinstance(body["created_by"], int)
        assert body["created_by_name"] == "Ada Lovelace"


@pytest.mark.django_db
def test_created_by_and_name_are_null_without_a_creator(admin_client, project):
    share_services.mint_share_link(project, None)
    row = admin_client.get(_links_url(project)).data[0]
    assert row["created_by"] is None
    assert row["created_by_name"] is None


@pytest.mark.django_db
def test_list_shows_active_excludes_revoked(admin_client, project):
    admin_client.post(_links_url(project), {"label": "keep"}, format="json")
    revoked = admin_client.post(_links_url(project), {"label": "gone"}, format="json").data
    admin_client.post(f"{_links_url(project)}{revoked['id']}/revoke/")
    rows = admin_client.get(_links_url(project)).data
    labels = {r["label"] for r in rows}
    assert labels == {"keep"}


@pytest.mark.django_db
def test_revoke_is_idempotent(admin_client, project):
    link = admin_client.post(_links_url(project), {}, format="json").data
    url = f"{_links_url(project)}{link['id']}/revoke/"
    assert admin_client.post(url).status_code == 200
    # Second revoke is a no-op, still 200 (not an error).
    assert admin_client.post(url).status_code == 200


@pytest.mark.django_db
def test_member_cannot_revoke(admin_client, member_client, project):
    link = admin_client.post(_links_url(project), {}, format="json").data
    resp = member_client.post(f"{_links_url(project)}{link['id']}/revoke/")
    assert resp.status_code == 403


# --------------------------------------------------------------------------- #
# Public read-only endpoint
# --------------------------------------------------------------------------- #


def _seed_board(project, assignee=None):
    """Two visible cards + a backlog card + a soft-deleted card + a comment."""
    t1 = Task.objects.create(project=project, name="Frame walls", duration=5, assignee=assignee)
    t1.status = TaskStatus.IN_PROGRESS
    t1.save()
    TaskComment.objects.create(task=t1, author=assignee, body="internal chatter")
    t2 = Task.objects.create(project=project, name="Pour slab", duration=3)
    t2.status = TaskStatus.REVIEW
    t2.save()
    backlog = Task.objects.create(project=project, name="Someday", duration=1)
    backlog.status = TaskStatus.BACKLOG
    backlog.save()
    deleted = Task.objects.create(project=project, name="Dropped", duration=1)
    deleted.status = TaskStatus.IN_PROGRESS
    deleted.is_deleted = True
    deleted.save()
    return t1, t2


@pytest.mark.django_db
def test_public_board_is_minimized_and_read_only(project):
    _seed_board(project)
    _link, raw = share_services.mint_share_link(project, None)
    resp = APIClient().get(_public_url(raw))
    assert resp.status_code == 200
    body = resp.data
    assert body["content_kind"] == "board"
    assert body["project"] == {"name": "Riverside", "short_id": "RIV"}
    names = {c["name"] for col in body["columns"] for c in col["cards"]}
    # Visible cards present; backlog + soft-deleted excluded.
    assert names == {"Frame walls", "Pour slab"}
    # No column is the backlog column.
    assert all(col["key"] != "BACKLOG" for col in body["columns"])
    # Cards carry only whitelisted keys — no comments/notes/points/assignee-by-default.
    card = next(c for col in body["columns"] for c in col["cards"] if c["name"] == "Frame walls")
    assert set(card) == {
        "short_id",
        "name",
        "status",
        "is_milestone",
        "percent_complete",
        "due_date",
        "assignee",
    }
    assert card["assignee"] is None  # show_assignees defaults off


@pytest.mark.django_db
def test_public_board_shows_assignee_only_when_enabled(project):
    dev = User.objects.create_user(username="dev", first_name="Dana", last_name="Vale")
    _seed_board(project, assignee=dev)
    _link, raw = share_services.mint_share_link(project, None, show_assignees=True)
    resp = APIClient().get(_public_url(raw))
    card = next(
        c for col in resp.data["columns"] for c in col["cards"] if c["name"] == "Frame walls"
    )
    assert card["assignee"] is not None
    assert "Dana" in card["assignee"]


@pytest.mark.django_db
def test_public_revoked_returns_410(project):
    link, raw = share_services.mint_share_link(project, None)
    share_services.revoke_share_link(link, None)
    resp = APIClient().get(_public_url(raw))
    assert resp.status_code == 410


@pytest.mark.django_db
def test_public_link_stops_serving_a_trashed_project(project):
    """Trash means gone publicly too (#2607).

    Moving a project to Trash used to leave its public links serving, so an owner
    who believed they had removed a project was still publishing it to anyone
    holding a link. 410, not 404: this is the same "intentionally gone" family as
    revocation, and it reveals nothing the link holder did not already have.
    """
    _link, raw = share_services.mint_share_link(project, None)
    assert APIClient().get(_public_url(raw)).status_code == 200

    project.soft_delete()

    resp = APIClient().get(_public_url(raw))
    assert resp.status_code == 410


@pytest.mark.django_db
def test_restoring_from_trash_restores_the_link(project):
    """The check is at read time, so restore needs no bookkeeping to undo."""
    _link, raw = share_services.mint_share_link(project, None)
    project.soft_delete()
    assert APIClient().get(_public_url(raw)).status_code == 410

    project.restore()

    assert APIClient().get(_public_url(raw)).status_code == 200


@pytest.mark.django_db
def test_restore_does_not_resurrect_a_link_revoked_while_trashed(project):
    """Restore returns the project's links to *their own* state, not to "all on".

    This is why the project's Trash state is read at serve time rather than
    revoking its links on delete: a revoke-on-delete would have to remember which
    links it revoked in order to undo itself, and would get this case wrong.
    """
    link, raw = share_services.mint_share_link(project, None)
    project.soft_delete()
    share_services.revoke_share_link(link, None)
    project.restore()

    resp = APIClient().get(_public_url(raw))
    assert resp.status_code == 410
    link.refresh_from_db()
    assert link.revoked_at is not None


@pytest.mark.django_db
def test_public_unknown_token_returns_404(project):
    resp = APIClient().get(_public_url("not-a-real-token"))
    assert resp.status_code == 404


@pytest.mark.django_db
def test_public_access_is_metered(project):
    link, raw = share_services.mint_share_link(project, None)
    assert link.access_count == 0
    APIClient().get(_public_url(raw))
    link.refresh_from_db()
    assert link.access_count == 1
    assert link.last_accessed_at is not None


# --------------------------------------------------------------------------- #
# Payload caching (#4226) — concurrent-visitor capacity on the public endpoint
# --------------------------------------------------------------------------- #


@pytest.mark.django_db
def test_public_board_payload_is_cached_between_requests(project):
    """The projection build runs at most once per TTL window.

    Before #4226, every request re-ran the DB-hitting projection build even
    though the same link served the same content until the next reseed/edit —
    concurrent visitors on one link each paid the full query cost.
    """
    cache.clear()
    _seed_board(project)
    _link, raw = share_services.mint_share_link(project, None)
    with patch(
        "trueppm_api.apps.projects.share_services.serialize_public_board",
        wraps=share_services.serialize_public_board,
    ) as spy:
        first = APIClient().get(_public_url(raw))
        second = APIClient().get(_public_url(raw))
    assert first.status_code == second.status_code == 200
    assert first.data == second.data
    spy.assert_called_once()


@pytest.mark.django_db
def test_public_access_is_metered_on_every_request_even_when_cached(project):
    """The access meter and the payload cache are independent (#4226) — caching
    the built payload must not silently stop counting visits.
    """
    cache.clear()
    link, raw = share_services.mint_share_link(project, None)
    client = APIClient()
    client.get(_public_url(raw))
    client.get(_public_url(raw))
    client.get(_public_url(raw))
    link.refresh_from_db()
    assert link.access_count == 3


@pytest.mark.django_db
def test_public_board_cache_rebuilds_after_eviction(project):
    """A cache eviction (TTL expiry in production) triggers a fresh build.

    Proves this is a bounded-TTL optimization and not an accidental permanent
    cache that would need explicit invalidation on every project write.
    """
    cache.clear()
    _seed_board(project)
    link, raw = share_services.mint_share_link(project, None)
    APIClient().get(_public_url(raw))
    cache.delete(share_services._share_payload_cache_key(link))
    with patch(
        "trueppm_api.apps.projects.share_services.serialize_public_board",
        wraps=share_services.serialize_public_board,
    ) as spy:
        APIClient().get(_public_url(raw))
    spy.assert_called_once()


# --------------------------------------------------------------------------- #
# Creator deactivation (#4006)
# --------------------------------------------------------------------------- #


@pytest.mark.django_db
def test_public_link_stops_serving_once_its_creator_is_deactivated(project):
    """A password reset and off-boarding both revoke a link row directly, but a

    deactivation done outside the app — Django admin, a shell, a future SCIM
    deprovision — never calls either, and nothing previously re-checked the
    creator on serve. Deactivating the creator via the ORM (bypassing every
    in-app revocation path) must still 410 the link.
    """
    creator = _member(project, "share_creator", Role.ADMIN)
    link, raw = share_services.mint_share_link(project, creator)
    assert APIClient().get(_public_url(raw)).status_code == 200
    assert link.revoked_at is None

    creator.is_active = False
    creator.save(update_fields=["is_active"])

    resp = APIClient().get(_public_url(raw))
    assert resp.status_code == 410
    # The row itself is untouched — this is a serve-time check, not a revoke.
    link.refresh_from_db()
    assert link.revoked_at is None


@pytest.mark.django_db
def test_public_link_with_no_creator_still_serves(project):
    """``created_by`` is nullable (``on_delete=SET_NULL``) — a link whose creator

    was hard-deleted has no creator left to have been deactivated, so the #4006
    check must not treat a missing creator as a deactivated one.
    """
    link, raw = share_services.mint_share_link(project, None)
    assert link.created_by is None
    assert APIClient().get(_public_url(raw)).status_code == 200


@pytest.mark.django_db
def test_link_survives_its_minter_being_removed_from_the_project(project):
    """A share link is a project asset: removing the minter's membership leaves it serving.

    Pins the recorded decision at ``revoke_share_link``. Goes through the roster
    DELETE endpoint (not a row delete) so a future revoke-on-removal hook would
    turn this red, and asserts the anonymous public read rather than the row.
    """
    owner = _member(project, "roster_owner", Role.OWNER)
    minter = _member(project, "departing_admin", Role.ADMIN)
    link, raw = share_services.mint_share_link(project, minter)
    assert APIClient().get(_public_url(raw)).status_code == 200

    membership = ProjectMembership.objects.get(project=project, user=minter)
    resp = _client(owner).delete(f"/api/v1/projects/{project.pk}/members/{membership.pk}/")
    assert resp.status_code == 204
    assert not ProjectMembership.objects.filter(
        project=project, user=minter, is_deleted=False
    ).exists()

    assert APIClient().get(_public_url(raw)).status_code == 200
    link.refresh_from_db()
    assert link.revoked_at is None


# --------------------------------------------------------------------------- #
# Instance kill switch
# --------------------------------------------------------------------------- #


@pytest.mark.django_db
def test_kill_switch_blocks_create(admin_client, project, settings):
    settings.TRUEPPM_PUBLIC_BOARD_SHARING_ENABLED = False
    resp = admin_client.post(_links_url(project), {}, format="json")
    assert resp.status_code == 403
    assert "disabled" in resp.data["detail"].lower()


@pytest.mark.django_db
def test_kill_switch_hides_public_link_with_404(project, settings):
    _link, raw = share_services.mint_share_link(project, None)
    settings.TRUEPPM_PUBLIC_BOARD_SHARING_ENABLED = False
    resp = APIClient().get(_public_url(raw))
    assert resp.status_code == 404


# --------------------------------------------------------------------------- #
# Lifecycle + cross-project scoping
# --------------------------------------------------------------------------- #


@pytest.mark.django_db
def test_admin_of_another_project_cannot_revoke_link(calendar, project, admin_client):
    """A link is scoped to its project — a different project's Admin gets a 404, not
    a cross-project IDOR that revokes someone else's link."""
    link = admin_client.post(_links_url(project), {}, format="json").data
    other = Project.objects.create(name="Other", start_date=date(2026, 1, 1), calendar=calendar)
    other_admin = _client(_member(other, "other_admin", Role.ADMIN))
    resp = other_admin.post(f"{_links_url(other)}{link['id']}/revoke/")
    assert resp.status_code == 404
    assert ShareLink.objects.get(pk=link["id"]).revoked_at is None  # untouched


@pytest.mark.django_db
def test_cannot_mint_on_archived_project_but_can_still_list(project, admin_client):
    """Minting is a write → blocked on an archived (hard read-only) project; listing
    existing links is a read → still allowed."""
    project.is_archived = True
    project.save()
    assert admin_client.post(_links_url(project), {}, format="json").status_code == 403
    assert admin_client.get(_links_url(project)).status_code == 200


# --------------------------------------------------------------------------- #
# ADR-0135 "Public sharing" policy integration
# --------------------------------------------------------------------------- #


@pytest.mark.django_db
def test_mint_blocked_when_public_sharing_policy_off(project, admin_client):
    """When the project's effective 'Public sharing' policy is off, an Admin cannot
    mint a public board link even though the instance kill switch is on."""
    project.public_sharing = False
    project.save()
    resp = admin_client.post(_links_url(project), {}, format="json")
    assert resp.status_code == 403
    assert "turned off" in resp.data["detail"].lower()


@pytest.mark.django_db
def test_mint_service_refuses_when_project_policy_off(project):
    """The service enforces ADR-0135 itself — a non-view caller cannot bypass it (#3049)."""
    project.public_sharing = False
    project.save()
    with pytest.raises(share_services.PublicSharingDisabledError):
        share_services.mint_share_link(project, None)
    assert not ShareLink.objects.filter(project=project).exists()


@pytest.mark.django_db
def test_mint_service_refuses_when_workspace_policy_off(project):
    """An inherited (workspace-level) off also blocks the mint."""
    from trueppm_api.apps.workspace.models import Workspace

    project.public_sharing = None  # inherit
    project.save()
    ws = Workspace.load()
    ws.public_sharing = False
    ws.save()
    with pytest.raises(share_services.PublicSharingDisabledError):
        share_services.mint_share_link(project, None)
    assert not ShareLink.objects.filter(project=project).exists()


@pytest.mark.django_db
def test_mint_service_succeeds_when_workspace_policy_on(project):
    from trueppm_api.apps.workspace.models import Workspace

    project.public_sharing = None
    project.save()
    ws = Workspace.load()
    ws.public_sharing = True
    ws.save()
    link, raw = share_services.mint_share_link(project, None)
    assert link.project_id == project.id and raw


@pytest.mark.django_db
def test_public_link_410_when_policy_turned_off_after_mint(project):
    """Turning 'Public sharing' off after a link exists immediately stops it resolving."""
    _link, raw = share_services.mint_share_link(project, None)
    assert APIClient().get(_public_url(raw)).status_code == 200
    project.public_sharing = False
    project.save()
    # 410, not 404 (#2697): the link was real and an admin deliberately withdrew
    # it, the same "intentionally gone" family as revocation, expiry and Trash.
    # The workspace toggle's own help copy promises 410.
    resp = APIClient().get(_public_url(raw))
    assert resp.status_code == 410
    assert "turned off" in resp.data["detail"].lower()


@pytest.mark.django_db
def test_policy_off_is_distinguishable_from_a_token_that_never_existed(project):
    """A withdrawn link reads as gone; a forged token still reads as not-found.

    The distinction is the whole point of #2697 — but it must not become a
    token-probing oracle, so it is only drawn *after* the token resolves.
    """
    _link, raw = share_services.mint_share_link(project, None)
    project.public_sharing = False
    project.save()

    assert APIClient().get(_public_url(raw)).status_code == 410
    assert APIClient().get(_public_url("nonexistenttoken")).status_code == 404


# --------------------------------------------------------------------------- #
# Default expiry (#3177)
# --------------------------------------------------------------------------- #


@pytest.mark.django_db
def test_omitting_expiry_applies_the_instance_default(admin_client, project):
    """A mint that says nothing about expiry gets the default window, not "forever".

    The web dialog always sends a value, so this is the path every non-dialog caller
    takes — agent tokens, MCP clients, integrators, scripts. Those previously minted a
    permanent link by saying nothing.
    """
    before = timezone.now()
    resp = admin_client.post(_links_url(project), {"label": "Scripted"}, format="json")
    assert resp.status_code == 201

    link = ShareLink.objects.get(pk=resp.data["id"])
    assert link.expires_at is not None
    # `before` is stamped ahead of the request, and the window is measured from the
    # serializer's own `now()`, so delta is 90 days plus the request's duration —
    # bound it on both sides rather than asserting an exact 90.
    delta = link.expires_at - before
    assert timedelta(days=90) <= delta < timedelta(days=90, minutes=5)


@pytest.mark.django_db
def test_explicit_null_still_means_never(admin_client, project):
    """The default is a default, not a ceiling — a standing embed is a real use case."""
    resp = admin_client.post(
        _links_url(project), {"label": "Wallboard", "expires_at": None}, format="json"
    )
    assert resp.status_code == 201
    assert ShareLink.objects.get(pk=resp.data["id"]).expires_at is None


@pytest.mark.django_db
def test_an_explicit_expiry_is_not_overridden(admin_client, project):
    chosen = timezone.now() + timedelta(days=3)
    resp = admin_client.post(
        _links_url(project),
        {"label": "Short", "expires_at": chosen.isoformat()},
        format="json",
    )
    assert resp.status_code == 201
    stored = ShareLink.objects.get(pk=resp.data["id"]).expires_at
    assert abs((stored - chosen).total_seconds()) < 2


@pytest.mark.django_db
def test_operators_can_restore_the_old_forever_behavior(admin_client, project, settings):
    """0 disables the default rather than forcing a window on an unwilling operator."""
    settings.TRUEPPM_SHARE_LINK_DEFAULT_EXPIRY_DAYS = 0
    resp = admin_client.post(_links_url(project), {"label": "Forever"}, format="json")
    assert resp.status_code == 201
    assert ShareLink.objects.get(pk=resp.data["id"]).expires_at is None


@pytest.mark.django_db
def test_the_defaulted_link_actually_serves_and_then_410s(admin_client, project):
    """End-to-end: the window is real, not just a stored column.

    Guards the direction that would make this change worse than useless — a default
    that accidentally minted an already-expired link would 410 immediately.
    """
    resp = admin_client.post(_links_url(project), {}, format="json")
    token = resp.data["token"]

    client = APIClient()
    assert client.get(_public_url(token)).status_code == 200

    link = ShareLink.objects.get(pk=resp.data["id"])
    link.expires_at = timezone.now() - timedelta(seconds=1)
    link.save(update_fields=["expires_at"])
    assert client.get(_public_url(token)).status_code == 410


@pytest.mark.django_db
def test_view_maps_service_policy_refusal_to_the_same_403(project, admin_client):
    """The view turns a service-raised PublicSharingDisabledError into the pre-check's 403 (#3049).

    The service is patched out, so this proves the view's ``except`` branch only —
    not an actual race between the pre-check and the mint.
    """
    with patch.object(
        share_services,
        "mint_share_link",
        side_effect=share_services.PublicSharingDisabledError("flipped"),
    ):
        resp = admin_client.post(_links_url(project), {}, format="json")
    assert resp.status_code == 403
    assert resp.data["detail"] == "Public sharing is turned off for this project."


@pytest.mark.django_db
def test_mint_is_not_cached_under_an_idempotency_key(admin_client, project):
    """#4531: the raw token is returned once; a replayed ``Idempotency-Key`` must
    mint a fresh link rather than re-serve the stored response body."""
    from trueppm_api.apps.idempotency.models import IdempotencyKey

    first = admin_client.post(
        _links_url(project), {"label": "a"}, format="json", HTTP_IDEMPOTENCY_KEY="k-4531"
    )
    second = admin_client.post(
        _links_url(project), {"label": "a"}, format="json", HTTP_IDEMPOTENCY_KEY="k-4531"
    )
    assert first.status_code == second.status_code == 201
    assert first.data["token"] != second.data["token"]
    assert IdempotencyKey.objects.count() == 0
