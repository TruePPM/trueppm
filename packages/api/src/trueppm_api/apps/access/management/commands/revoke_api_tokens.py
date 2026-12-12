"""``manage.py revoke_api_tokens`` — the operator's API-token breach-recovery lever (#2878).

**Why this exists.** ``administration/security.md`` told operators that rotating the JWT
signing key after a suspected token leak or an admin off-boarding signs everyone out. It
does — for sessions and JWTs. An API token is resolved by a SHA-256 hash lookup
(``apps/projects/authentication.py``), carries no signature, and is completely untouched
by key rotation: after following the documented procedure to the letter, every leaked
token on the instance is still live, and nothing in the runbook said so. This command is
the missing half of that procedure.

**Scope is a required choice, not a default.** Exactly one of:

  * ``--user <username-or-email>`` — every *personal* token owned by one account,
    **plus** (#4576) that account's refresh tokens, share links, git-automation
    webhook secret, outgoing webhooks, and live project WebSocket connections. The
    off-boarding / "this person's laptop was stolen" case — ``administration/
    management-commands.md`` documents this as the lever an operator runs for
    exactly that incident, so it must contain everything the account could still
    reach, not tokens alone. Named by account, regardless of whether that account
    currently owns any live personal token.
  * ``--all-personal`` — every personal token on the instance, plus (#4576) the
    same refresh-token / durable-grant / live-socket sweep for each account owning an
    unrevoked personal token as of the dry run, expired or not. The "our secret
    store leaked" case. Leaves
    project- and program-scoped integration tokens alone, so team CI keeps
    working, and leaves alone any account that owns durable grants but no live
    personal token — ``--user`` is the lever for containing that account by name.
  * ``--all`` — every token of every kind, including integration tokens, **plus**
    every active share link, configured git-automation webhook secret, and
    registered outgoing webhook instance-wide (#2939, #4461) — the other three
    durable grants a leaked token or compromised session can mint that no other
    lever reaches. This *will* break every inbound sync, public share link, and
    outgoing webhook delivery until an admin re-mints/re-enables; it is the
    full-compromise lever.

**Dry-run by default.** The command reports what it would revoke and exits; ``--commit``
performs the revocation, prompting for confirmation unless ``--yes`` is given. Revocation
is one-way — nothing in the codebase clears ``revoked_at`` — so a mistyped scope cannot
be undone, which is exactly why it does not act without being told twice.

Every revoked token gets an ``ApiTokenAuditEntry`` row with
``detail["reason"] = "operator_bulk_revoke"``, so the incident timeline can distinguish
an operator's containment sweep from a user's routine rotation. ``actor`` is null: a
command run from a shell has no Django user, and inventing one would be worse than
recording the absence.
"""

from __future__ import annotations

from typing import Any

from django.contrib.auth import get_user_model
from django.core.management.base import BaseCommand, CommandError
from django.db import OperationalError, transaction
from django.db.models import Q
from django.utils import timezone

REASON = "operator_bulk_revoke"

#: PostgreSQL's SQLSTATE for ``deadlock_detected``.
DEADLOCK_SQLSTATE = "40P01"

DEADLOCK_MESSAGE = (
    "A concurrent credential change (such as a password reset) deadlocked with this "
    "run and PostgreSQL rolled the run back: nothing was revoked. Re-run the command."
)


def _is_deadlock(exc: BaseException) -> bool:
    """Whether ``exc`` (a Django ``OperationalError``) wraps a PostgreSQL deadlock.

    Django re-raises the driver's error as its own ``OperationalError`` with the
    driver's exception as ``__cause__``; psycopg 3 exposes the SQLSTATE as
    ``sqlstate``, psycopg2 as ``pgcode``.
    """
    seen: BaseException | None = exc
    while seen is not None:
        code = getattr(seen, "sqlstate", None) or getattr(seen, "pgcode", None)
        if code == DEADLOCK_SQLSTATE:
            return True
        seen = seen.__cause__
    return False


class Command(BaseCommand):
    help = "Revoke API tokens instance-wide or for one account (breach recovery, #2878)."
    # Accounts the commit swept that the dry run had not resolved (#4753); reset
    # per commit and reported after it.
    accounts_added_since_dry_run: list[Any]
    invites_swept: int

    def add_arguments(self, parser: Any) -> None:
        scope = parser.add_mutually_exclusive_group(required=True)
        scope.add_argument(
            "--user",
            type=str,
            help="Revoke this account's personal access tokens, refresh tokens, share "
            "links, git-automation secret, outgoing webhooks, and live project "
            "sockets. Accepts username or email.",
        )
        scope.add_argument(
            "--all-personal",
            action="store_true",
            help="Revoke every personal access token on the instance, plus the refresh "
            "tokens, share links, git-automation secrets, outgoing webhooks, and "
            "live project sockets of each account owning an unrevoked personal token as "
            "of the dry run, expired or not. Leaves project- and program-scoped "
            "integration tokens, "
            "and accounts with no unrevoked personal token, alone.",
        )
        scope.add_argument(
            "--all",
            action="store_true",
            help="Revoke EVERY API token, including project- and program-scoped "
            "integration tokens. Breaks all inbound sync until re-minted.",
        )
        parser.add_argument(
            "--commit",
            action="store_true",
            help="Actually revoke. Without this the command only reports.",
        )
        parser.add_argument(
            "--yes",
            action="store_true",
            help="Skip the interactive confirmation (for use in a runbook script).",
        )

    def _resolve_target_user(self, options: dict[str, Any]) -> Any | None:
        """The single account ``--user`` names, or None if ``--user`` was not given.

        Accepts either username or email so a runbook does not have to know which
        the operator has to hand during an incident.

        FAILS CLOSED on ambiguity. Django's stock ``auth.User`` puts **no**
        uniqueness constraint on ``email`` at all, and ``username`` uniqueness is
        case-*sensitive*, so ``__iexact`` can match several rows two ways. A
        ``.first()`` here would silently pick the lowest pk — during an incident,
        while reporting success — so the leaked token stays live and an uninvolved
        account's automations break instead. ``apps/sso/services.py`` and
        ``core/password_reset.py`` already treat this lookup as hazardous; this is
        the third caller and it must not be the one that guesses.
        """
        if not options["user"]:
            return None
        User = get_user_model()
        identifier = str(options["user"]).strip()
        candidates = list(
            User.objects.filter(
                Q(username__iexact=identifier) | Q(email__iexact=identifier)
            ).order_by("pk")[:3]
        )
        if not candidates:
            raise CommandError(f"No account matches {identifier!r} by username or email.")
        if len(candidates) > 1:
            listed = ", ".join(f"pk={u.pk} username={u.username!r}" for u in candidates)
            raise CommandError(
                f"{identifier!r} matches more than one account ({listed}). Re-run with "
                "an unambiguous username so the sweep cannot contain the wrong "
                "account."
            )
        return candidates[0]

    def _resolve_scope(self, options: dict[str, Any], target_user: Any | None) -> tuple[Any, str]:
        from trueppm_api.apps.projects.models import ApiToken

        # Expired tokens are excluded: they already fail authentication, so revoking
        # them contains nothing, and reporting/auditing them would overstate how many
        # live credentials this sweep contained (#4580). Same definition of "active"
        # as ``revoke_all_personal_access_tokens`` and ``ApiToken.active_personal_tokens_for``.
        active = ApiToken.objects.filter(
            Q(expires_at__isnull=True) | Q(expires_at__gt=timezone.now()),
            is_deleted=False,
            revoked_at__isnull=True,
        )
        if target_user is not None:
            label = f"personal tokens owned by {target_user.username}"
            return active.filter(owner=target_user), label
        if options["all_personal"]:
            return active.filter(owner__isnull=False), "all personal access tokens on this instance"
        return active, "ALL API tokens on this instance (including integration tokens)"

    def _report_matched_tokens(self, doomed: list[Any], scope_label: str) -> None:
        self.stdout.write(f"Scope: {scope_label}")
        self.stdout.write(f"Active tokens matched: {len(doomed)}")
        for token in doomed:
            kind = "personal" if token.owner_id else ("project" if token.project_id else "program")
            self.stdout.write(f"  {token.token_prefix}… ({kind}) {token.name}")

    def _grant_counts_for(self, user: Any | None) -> tuple[int, int, int]:
        """(share links, git-automation secrets, outgoing webhooks) matching ``user``.

        Read-only mirror of ``revoke_personal_durable_grants``'s own filters (#2939,
        #4461, #4576) — kept as a second copy rather than a shared helper because the
        service function performs the ``update()``, and a dry run must not touch a
        row it is only reporting on. ``user=None`` is the instance-wide population
        ``--all`` sweeps; a concrete user is one account's personal grants, used by
        ``--user``/``--all-personal``.
        """
        from trueppm_api.apps.integrations.models import BoardAutomation
        from trueppm_api.apps.projects.models import ShareLink
        from trueppm_api.apps.webhooks.models import Webhook

        links = ShareLink.objects.filter(revoked_at__isnull=True)
        secrets_qs = BoardAutomation.objects.exclude(secret_ciphertext=b"")
        webhooks_qs = Webhook.objects.filter(is_active=True)
        if user is not None:
            links = links.filter(created_by=user)
            secrets_qs = secrets_qs.filter(configured_by=user)
            webhooks_qs = webhooks_qs.filter(Q(created_by=user) | Q(editors__user=user))
        return links.count(), secrets_qs.count(), webhooks_qs.count()

    def _count_live_invites(self, user: Any) -> int:
        """Count the invites ``revoke_pending_workspace_invites(user)`` is about to sweep."""
        from trueppm_api.apps.workspace.models import InviteStatus, WorkspaceInvite

        live = WorkspaceInvite.objects.filter(
            status__in=(InviteStatus.PENDING, InviteStatus.FAILED)
        )
        return (live if user is None else live.filter(invited_by=user)).count()

    def _count_pending_invites(self, options: dict[str, Any], affected_users: list[Any]) -> int:
        """Read-only mirror of ``revoke_pending_workspace_invites``'s filter (#4589).

        ``--all`` counts every pending/failed invite instance-wide; ``--user`` and
        ``--all-personal`` count those minted by each affected account.
        """
        from trueppm_api.apps.workspace.models import InviteStatus, WorkspaceInvite

        live = WorkspaceInvite.objects.filter(
            status__in=(InviteStatus.PENDING, InviteStatus.FAILED)
        )
        if options["all"]:
            total = live.count()
        elif affected_users:
            total = live.filter(invited_by__in=affected_users).count()
        else:
            return 0
        self.stdout.write(f"Pending workspace invites matched: {total}")
        return total

    def _count_outstanding_refresh_tokens(self, user: Any) -> int:
        """Read-only mirror of ``revoke_all_refresh_tokens``'s filter, for dry-run counts."""
        try:
            from rest_framework_simplejwt.token_blacklist.models import OutstandingToken
        except ImportError:  # pragma: no cover - only when the app is uninstalled
            return 0
        return OutstandingToken.objects.filter(user=user, blacklistedtoken__isnull=True).count()

    def _count_live_project_memberships(self, user_id: Any) -> int:
        """Read-only mirror of ``evict_all_live_project_sockets``'s filter.

        Counts projects the account holds a *live* membership in, i.e. the number
        of eviction broadcasts that call would schedule — not a live socket count,
        which the command has no way to observe.
        """
        from trueppm_api.apps.access.models import ProjectMembership

        return ProjectMembership.objects.filter(user_id=user_id, is_deleted=False).count()

    def _count_durable_grants(self, options: dict[str, Any]) -> tuple[int, int, int]:
        """(links_matched, secrets_matched, webhooks_matched) for ``--all``'s report.

        --all is the full-compromise lever: also sweep the three non-token durable
        grants a leaked token (or a compromised session) can mint (#2939, #4461).
        Counted ahead of --commit so a dry run reports the whole blast radius, not
        just the token count.
        """
        if not options["all"]:
            return 0, 0, 0
        links_matched, secrets_matched, webhooks_matched = self._grant_counts_for(None)
        self.stdout.write(f"Active share links matched: {links_matched}")
        self.stdout.write(f"Configured git-automation secrets matched: {secrets_matched}")
        self.stdout.write(f"Active outgoing webhooks matched: {webhooks_matched}")
        return links_matched, secrets_matched, webhooks_matched

    def _resolve_affected_users(
        self, options: dict[str, Any], target_user: Any | None, doomed: list[Any]
    ) -> list[Any]:
        """The account(s) this run also contains beyond their API tokens (#4576).

        ``--user`` always sweeps the one named account, whether or not it currently
        owns any live personal token — the operator is containing an *account* (the
        documented off-boarding / stolen-laptop lever), not a token population, and
        password reset (``core/password_reset.py``) and workspace off-boarding
        (``apps/workspace/views.py:_revoke_offboarded_credentials``) already sweep
        on that same basis.

        ``--all-personal`` has no independent "every user" population to draw on;
        its own scope is "every personal access token on the instance" (see the
        module docstring), so the accounts it sweeps for the other grant classes
        are each account owning an unrevoked personal token, expired or not. The
        dry run resolves them for its report; ``_commit_revocation`` resolves them
        again inside its transaction (#4753), so an account whose first personal
        token appears while the confirmation prompt is open is swept too (expiry
        narrows which tokens are revoked, never which accounts are contained). An
        account that owns durable grants but no live personal token sits outside
        ``--all-personal``'s stated scope — ``--user`` is the lever for containing
        it by name, ``--all`` the lever for the whole instance regardless of token
        ownership.

        ``--all`` already sweeps every grant instance-wide via
        ``revoke_personal_durable_grants(user=None)`` in ``_commit_revocation`` and
        must not be duplicated here, so it returns an empty list.
        """
        if target_user is not None:
            return [target_user]
        if options["all_personal"]:
            # Owners are drawn from every unrevoked personal token, expired or not
            # (#4580): the expiry exclusion narrows which *tokens* are revoked and
            # audited, never which accounts are contained. An account whose only
            # token has lapsed still holds refresh tokens, share links, webhooks.
            from trueppm_api.apps.projects.models import ApiToken

            owner_ids = set(
                ApiToken.objects.filter(
                    is_deleted=False, revoked_at__isnull=True, owner__isnull=False
                ).values_list("owner_id", flat=True)
            )
            if not owner_ids:
                return []
            User = get_user_model()
            return list(User.objects.filter(pk__in=owner_ids).order_by("pk"))
        return []

    def _report_account_sweep(self, affected_users: list[Any]) -> tuple[int, int, int, int, int]:
        """Dry-run totals for the non-token sweep ``--user``/``--all-personal`` apply (#4576).

        Returns (refresh tokens, share links, git-automation secrets, outgoing
        webhooks, live project sockets) summed across every affected account, and
        prints each class's total the same way ``_count_durable_grants`` reports
        ``--all``'s instance-wide blast radius. One query set per affected account
        — acceptable here: this command runs interactively during incident
        response against a bounded, operator-named scope, not on a request path.
        """
        if not affected_users:
            return 0, 0, 0, 0, 0
        refresh_total = links_total = secrets_total = webhooks_total = sockets_total = 0
        for user in affected_users:
            refresh_total += self._count_outstanding_refresh_tokens(user)
            links, secrets_count, webhooks = self._grant_counts_for(user)
            links_total += links
            secrets_total += secrets_count
            webhooks_total += webhooks
            sockets_total += self._count_live_project_memberships(user.pk)
        self.stdout.write(f"Outstanding refresh tokens matched: {refresh_total}")
        self.stdout.write(f"Active share links matched: {links_total}")
        self.stdout.write(f"Configured git-automation secrets matched: {secrets_total}")
        self.stdout.write(f"Active outgoing webhooks matched: {webhooks_total}")
        self.stdout.write(f"Live project socket connections matched: {sockets_total}")
        self.stdout.write(f"Accounts with existing access tokens cut off: {len(affected_users)}")
        return refresh_total, links_total, secrets_total, webhooks_total, sockets_total

    def _confirm(self, options: dict[str, Any], total: int) -> None:
        if options["yes"]:
            return
        answer = input(f"Revoke {total} grant(s)? This cannot be undone. [y/N] ")
        if answer.strip().lower() not in ("y", "yes"):
            raise CommandError("Aborted.")

    def _commit_revocation(
        self, doomed: list[Any], affected_users: list[Any], options: dict[str, Any]
    ) -> tuple[int, int, int, int, int, int]:
        """Revoke the live in-scope tokens, audit each one, and sweep other durable grants.

        ``doomed`` is no longer read here: the commit re-applies the scope queryset
        under a row lock (see the comment above ``to_revoke``). The parameter stays
        only to keep the signature stable.

        Under ``--all`` this sweeps every grant instance-wide
        (``revoke_personal_durable_grants(user=None)``) — unchanged from before
        #4576. Under ``--user``/``--all-personal`` (#4576) it instead sweeps each
        ``affected_users`` account's refresh tokens, share links, git-automation
        secret, outgoing webhooks, and live project sockets — the same
        composition password reset (``core/password_reset.py``) and workspace
        off-boarding (``apps/workspace/views.py``) already use, so the documented
        off-boarding / stolen-laptop lever actually contains the account it names
        rather than leaving everything but its PATs live.

        Everything here runs inside one transaction — including the calls to
        ``revoke_all_refresh_tokens`` and ``revoke_personal_durable_grants``, both
        plain DB updates — so the token revocation, the sweep, and the audit trail
        commit or roll back together. ``evict_all_live_project_sockets`` is the one
        exception: it defers its own work with ``transaction.on_commit`` (mirrored
        from ``core/password_reset.py``), so a rolled-back run evicts nobody.

        Returns (tokens revoked, share links revoked, git-automation secrets
        cleared, outgoing webhooks deactivated, refresh tokens revoked, live
        project sockets scheduled for eviction). The last two are always 0 for
        ``--all`` and for a run with no affected accounts.
        """
        from trueppm_api.apps.projects.models import (
            ApiToken,
            ApiTokenAuditAction,
            ApiTokenAuditEntry,
        )

        now = timezone.now()
        to_revoke: list[ApiToken] = []
        self.accounts_added_since_dry_run = []
        # Taken at commit, like every other count, so an account added since the
        # dry run is reported; the sweep itself returns no invite count.
        self.invites_swept = 0
        with transaction.atomic():
            if options["all_personal"]:
                # The dry run resolved the accounts before the confirmation prompt,
                # possibly minutes ago. An account that minted its first personal
                # token while the prompt was open would have that token revoked by
                # the re-applied scope below, but keep its refresh tokens, share
                # links, secrets, webhooks, invites and sockets (#4753). Re-resolve
                # from the same live owner query here, before the cutoffs, so the
                # UserProfile -> ApiToken lock order below still holds. The list is
                # extended in place: the caller reports from it after the commit.
                self._extend_affected_users(
                    affected_users, self._resolve_affected_users(options, None, [])
                )
            if not options["all"]:
                # Stamp the cutoff, and so take each account's UserProfile lock, BEFORE
                # the PAT sweep below (#4839). A durable-grant mint takes the same lock
                # before it writes, so one in flight either committed already (and the
                # sweep sees it) or blocks until this commits and is then refused.
                # Sweeping first left the lock untaken while the sweep ran.
                from trueppm_api.core.credential_cutoff import mark_credentials_revoked

                for account in affected_users:
                    mark_credentials_revoked(account)
            revoke_user_pats = bool(options["user"] and affected_users)
            if revoke_user_pats:
                # --user: the service already owns the lock + re-filter + audit
                # contract; reimplementing it here is how this command drifted (#4580).
                # It runs at the tail of this transaction (below), because it appends
                # agent-token chain rows and so takes the chain head.
                revoked = 0
            else:
                # The dry-run read happened outside this transaction, possibly minutes
                # ago (the operator sat at the confirmation prompt). Re-apply the scope
                # queryset itself under a row lock, not the old pks, so a token minted
                # while the prompt was open is contained like the live-requeried
                # refresh-token and share-link sweeps below. Revoke and audit only what
                # is still live: a token revoked in the meantime keeps its original
                # `revoked_at` and gets no second, contradicting REVOKED row, and one
                # that expired meanwhile is not claimed as contained (#4580).
                to_revoke = list(
                    self._resolve_scope(options, None)[0]
                    .select_for_update()
                    .only("pk", "token_prefix", "name", "scopes", "owner", "project", "program")
                )
                revoked = ApiToken.objects.filter(
                    pk__in=[token.pk for token in to_revoke], revoked_at__isnull=True
                ).update(revoked_at=now)
                if options["all_personal"]:
                    # A first token minted between the re-resolve above and the row
                    # lock is in `to_revoke` but its owner is not yet in the sweep.
                    # Its cutoff is stamped here, after the ApiToken locks: the one
                    # place this command takes a UserProfile lock out of order, and
                    # only for an account that appeared in that sub-second window.
                    # A concurrent reset of that same account can deadlock with
                    # this. PostgreSQL aborts whichever transaction's deadlock check
                    # fires first, so either side can be the victim. If it is this
                    # run, the whole run rolls back, revokes nothing, and handle()
                    # exits non-zero telling the operator to re-run it. If it is the
                    # reset, that password-reset confirm fails with a server error
                    # (its stamp and sweep roll back; the user retries it) and this
                    # run proceeds.
                    from trueppm_api.core.credential_cutoff import mark_credentials_revoked

                    User = get_user_model()
                    known = {account.pk for account in affected_users}
                    owner_ids = {t.owner_id for t in to_revoke if t.owner_id is not None}
                    stragglers = list(User.objects.filter(pk__in=owner_ids - known).order_by("pk"))
                    for account in stragglers:
                        mark_credentials_revoked(account)
                    self._extend_affected_users(affected_users, stragglers)
                # One audit row per token, in the same transaction as the revocation.
                # The scope XOR on ApiTokenAuditEntry requires exactly one of
                # owner/project/program, mirroring the token's own.
                ApiTokenAuditEntry.objects.bulk_create(
                    [
                        ApiTokenAuditEntry(
                            owner_id=token.owner_id,
                            project_id=token.project_id,
                            program_id=token.program_id,
                            token=token,
                            token_prefix=token.token_prefix,
                            actor=None,
                            action=ApiTokenAuditAction.REVOKED.value,
                            detail={"name": token.name, "reason": REASON},
                        )
                        for token in to_revoke
                    ]
                )
            links_revoked = secrets_cleared = webhooks_deactivated = 0
            refresh_revoked = sockets_evicted = 0
            if options["all"]:
                from trueppm_api.apps.access.services import revoke_personal_durable_grants

                self.invites_swept = self._count_live_invites(None)
                links_revoked, secrets_cleared, webhooks_deactivated = (
                    revoke_personal_durable_grants(actor=None)
                )
            elif affected_users:
                from trueppm_api.apps.access.services import (
                    revoke_all_refresh_tokens,
                    revoke_personal_durable_grants,
                )
                from trueppm_api.apps.access.signals import evict_all_live_project_sockets

                for user in affected_users:
                    # Counted before the evict call schedules its on_commit work —
                    # the count and the eviction read the same live-membership rows,
                    # and neither mutates ProjectMembership, so order doesn't matter.
                    sockets_evicted += self._count_live_project_memberships(user.pk)
                    refresh_revoked += revoke_all_refresh_tokens(user)
                    self.invites_swept += self._count_live_invites(user)
                    u_links, u_secrets, u_webhooks = revoke_personal_durable_grants(
                        user, actor=None
                    )
                    links_revoked += u_links
                    secrets_cleared += u_secrets
                    webhooks_deactivated += u_webhooks
                    evict_all_live_project_sockets(user.pk)
            # Agent tokens also get their chain row, in this transaction (#5109), and
            # last in it: the first row takes the chain-head row lock, which every
            # agent call's recording also needs, and holds it until this commits. That
            # stall is deliberate for an incident command (the revoke and its record
            # commit together or not at all), so it is kept to the tail of the
            # transaction rather than spanning the sweeps above. Lock order is
            # UserProfile (every mode but --all) -> ApiToken -> chain head: the head
            # is always taken last, after every row lock this command holds.
            # (`--user` goes through revoke_all_personal_access_tokens, which writes
            # its own rows after this block, as the last thing in the transaction;
            # `to_revoke` is empty then.)
            # layering-ok: the revoke and its chain row must commit together; an
            # extension-signal receiver would run outside this transaction.
            from trueppm_api.apps.agents.control import (
                lock_token_revoke_references,
                record_token_revoke,
            )

            # "Taken last" has to hold for the locks PostgreSQL takes on this command's
            # behalf as well: the sweeps above inserted rows whose deferred foreign keys
            # lock their parents at COMMIT, and each chain row references a project and
            # an owner. Nothing but the appends follows, so the deferred checks are
            # settled here (``settle=True``), and every row the appends reference is
            # locked before the first one takes the head (ADR-0902 addendum).
            lock_token_revoke_references(to_revoke, settle=True)
            for token in to_revoke:
                record_token_revoke(token, None, reason=REASON, via="the revoke_api_tokens command")
            if revoke_user_pats:
                from trueppm_api.apps.access.services import revoke_all_personal_access_tokens

                revoked = revoke_all_personal_access_tokens(affected_users[0], reason=REASON)
        return (
            revoked,
            links_revoked,
            secrets_cleared,
            webhooks_deactivated,
            refresh_revoked,
            sockets_evicted,
        )

    def _extend_affected_users(self, affected_users: list[Any], live: list[Any]) -> None:
        """Append the accounts in ``live`` that the dry run did not resolve (#4753).

        A union, not a replacement: an account the operator confirmed at the prompt
        stays in the sweep even if its last token was revoked in the meantime.
        """
        known = {account.pk for account in affected_users}
        for account in live:
            if account.pk not in known:
                known.add(account.pk)
                affected_users.append(account)
                self.accounts_added_since_dry_run.append(account)

    def handle(self, *args: Any, **options: Any) -> None:
        target_user = self._resolve_target_user(options)
        queryset, scope_label = self._resolve_scope(options, target_user)
        doomed = list(queryset.only("pk", "token_prefix", "name", "owner", "project", "program"))
        self._report_matched_tokens(doomed, scope_label)
        links_matched, secrets_matched, webhooks_matched = self._count_durable_grants(options)

        # #4576: --user and --all-personal are documented as the off-boarding /
        # breach-containment levers, so they must also sweep refresh tokens, the
        # three non-token durable grants, and live project sockets for every
        # account the token revocation above targets — not PATs alone. See
        # _resolve_affected_users for exactly which accounts that is per scope.
        # --all-personal resolves them again at commit (#4753).
        affected_users = self._resolve_affected_users(options, target_user, doomed)
        (
            refresh_matched,
            acct_links_matched,
            acct_secrets_matched,
            acct_webhooks_matched,
            sockets_matched,
        ) = self._report_account_sweep(affected_users)
        # Every affected account is swept for its access tokens too (#4499):
        # revoke_all_refresh_tokens stamps the credential cutoff. That always has
        # an effect — an access JWT is stateless, so no row tells us whether one
        # is outstanding — so it counts as a matched item. Without it, an account
        # with nothing else left to revoke (logged out, no PAT, no membership)
        # early-returned "Nothing to revoke." and its stolen access JWT stayed live.
        cutoffs_matched = len(affected_users)
        links_matched += acct_links_matched
        invites_matched = self._count_pending_invites(options, affected_users)
        secrets_matched += acct_secrets_matched
        webhooks_matched += acct_webhooks_matched

        if not any(
            (
                doomed,
                links_matched,
                secrets_matched,
                webhooks_matched,
                refresh_matched,
                sockets_matched,
                invites_matched,
                cutoffs_matched,
            )
        ):
            self.stdout.write(self.style.SUCCESS("Nothing to revoke."))
            return

        if not options["commit"]:
            self.stdout.write(
                self.style.WARNING("Dry run — nothing revoked. Re-run with --commit to apply.")
            )
            return

        self._confirm(
            options,
            len(doomed)
            + links_matched
            + secrets_matched
            + webhooks_matched
            + refresh_matched
            + sockets_matched
            + invites_matched
            + cutoffs_matched,
        )
        try:
            (
                revoked,
                links_revoked,
                secrets_cleared,
                webhooks_deactivated,
                refresh_revoked,
                sockets_evicted,
            ) = self._commit_revocation(doomed, affected_users, options)
        except OperationalError as exc:
            # The commit is one transaction, so a deadlock (see the straggler
            # stamp in _commit_revocation) rolled all of it back. Say so plainly
            # rather than leaving the operator a driver traceback to interpret.
            if not _is_deadlock(exc):
                raise
            raise CommandError(DEADLOCK_MESSAGE) from exc

        self.stdout.write(self.style.SUCCESS(f"Revoked {revoked} token(s)."))
        if self.accounts_added_since_dry_run:
            names = ", ".join(a.username for a in self.accounts_added_since_dry_run)
            self.stdout.write(
                self.style.WARNING(
                    f"Accounts added since the dry run: "
                    f"{len(self.accounts_added_since_dry_run)} ({names}). They minted "
                    "their first personal token while the prompt was open and were "
                    "swept with the rest."
                )
            )
        if options["all"]:
            self.stdout.write(
                self.style.SUCCESS(
                    f"Revoked {links_revoked} share link(s), cleared "
                    f"{secrets_cleared} git-automation secret(s), deactivated "
                    f"{webhooks_deactivated} outgoing webhook(s)."
                )
            )
        elif affected_users:
            self.stdout.write(
                self.style.SUCCESS(
                    f"Revoked {refresh_revoked} refresh token(s), {links_revoked} share "
                    f"link(s), cleared {secrets_cleared} git-automation secret(s), "
                    f"deactivated {webhooks_deactivated} outgoing webhook(s), and "
                    f"scheduled eviction of {sockets_evicted} live project connection(s)."
                )
            )
            self.stdout.write(
                self.style.SUCCESS(
                    f"Cut off existing access tokens for {len(affected_users)} account(s)."
                )
            )
        if self.invites_swept:
            scope = "instance-wide" if options["all"] else "sent by the targeted account(s)"
            self.stdout.write(
                self.style.SUCCESS(
                    f"Revoked {self.invites_swept} pending workspace invite(s) {scope}."
                )
            )
        # Per-mode, because only the per-account sweep reaches sessions: it runs
        # revoke_all_refresh_tokens, which also stamps the credential cutoff (#4499)
        # and so refuses those accounts' existing access JWTs. ``--all`` sweeps no
        # account's sessions, and no mode reaches accounts outside its scope.
        if options["all"] or not affected_users:
            self.stdout.write(
                "Sessions and JWTs are a separate credential class — rotate "
                "JWT_SIGNING_KEY as well if you have not already "
                "(administration/security.md)."
            )
        else:
            self.stdout.write(
                "The targeted account(s) are signed out everywhere: their refresh "
                "tokens are revoked and their existing access tokens are refused. "
                "Other accounts' sessions are untouched — rotate JWT_SIGNING_KEY to "
                "sign everyone out (administration/security.md)."
            )
