---
title: Admin password setup
description: Create, retrieve, and rotate the TruePPM admin password.
documentedFor: "0.5"
---

Every fresh TruePPM install needs one administrator account to sign in with before
anyone else can. This page covers getting that first password (during initial setup),
finding it again if you missed it, and resetting any user's password later —
including your own, if you lose it.

TruePPM ships a `create_admin` Django management command that bootstraps a superuser on first run. The default writes a securely-generated password to a file with `0o600` permissions (readable only by its owner) so the credential never appears in container logs or log aggregators (CloudWatch, Datadog, etc.).

## First-run setup

The api container runs `create_admin` automatically on startup (both in `docker compose` and in the Helm chart). On first run it:

1. Checks whether any superuser already exists. If yes, it exits silently — re-deploys never overwrite a production password.
2. Generates a URL-safe random password (16 bytes of entropy, about 22 characters), or honors `DJANGO_SUPERUSER_PASSWORD` if set.
3. Creates the superuser with email `admin@example.com` (or `DJANGO_SUPERUSER_EMAIL` if set), username `admin` (or the local part of the email). The default is an RFC 2606 reserved domain and cannot receive mail, so set `DJANGO_SUPERUSER_EMAIL` before the first deploy or password reset for this account will not work.

   If a **non-superuser** account already holds that address, the command refuses to promote it and changes nothing, unless you set `TRUEPPM_ADMIN_PROMOTE_EXISTING=true` (Helm: `admin.promoteExisting`). With the opt-in, the account is promoted to superuser, its password is reset, its tokens, grants, and live sessions are revoked, and its SSO identities are unlinked; the command prints a warning when it does this. Unset the variable afterwards. Otherwise, point `DJANGO_SUPERUSER_EMAIL` at an unused address. See [`create_admin`](/administration/management-commands/#create_admin).

4. Writes a **generated** password to `/tmp/trueppm_admin_password` with mode `0o600`. A password supplied through `DJANGO_SUPERUSER_PASSWORD` is not copied to the file, because whoever supplied it already holds it (from 0.5; the current release writes the file either way). Under Helm the supplied password comes from the admin bootstrap Secret; see [Kubernetes / Helm](#kubernetes--helm).

## Retrieve the first-run password

:::danger[The password is handed over once — read it before that copy is gone]
`create_admin` is a hard no-op once any superuser exists — it prints
`Admin user already exists — skipping bootstrap.` and returns without writing
anything. So the password is delivered **once**, and where that copy lives
decides whether you get a second chance:

| Path | Where it lands | Survives a restart? |
|---|---|---|
| `docker compose` (dev) | `/tmp/trueppm_admin_password` inside the `api` container | **No** — a recreated container has an empty `/tmp`. |
| `docker-compose.prod.yml` | `/run/trueppm/admin_password` on the **named `admin_password` volume**, shared by `api-init` and `api` | Yes, until you delete it, or remove the volumes with `docker compose -f docker-compose.prod.yml down -v` (which also deletes the database). |
| Helm (current release) | `/run/trueppm/admin_password` on a per-pod `emptyDir`, on exactly **one** API pod | **No** — a restart or reschedule of that pod loses it. |
| Helm, from 0.5 (ships in 0.5) | The `<release>-trueppm-admin-bootstrap` **Secret** (key `password`) | Will survive, until you delete the Secret. Under render-only GitOps the Secret will be re-minted and stop matching; see [Kubernetes / Helm](#kubernetes--helm). |

If you have already lost it, do not go looking: reset it with
[`changepassword`](#rotate-the-password-after-first-run).
:::

### docker compose

On the development stack (`docker-compose.yml`):

```bash
docker compose exec api cat /tmp/trueppm_admin_password
```

On a production install (`docker-compose.prod.yml`):

```bash
docker compose -f docker-compose.prod.yml exec api cat /run/trueppm/admin_password
```

Then **delete the file**. The command writes it once for retrieval, and a
long-lived copy of the credential is bad operational hygiene. On a production
install the file stays on the `admin_password` volume until you delete it.

On the development stack (`docker-compose.yml`):

```bash
docker compose exec api rm /tmp/trueppm_admin_password
```

On a production install (`docker-compose.prod.yml`):

```bash
docker compose -f docker-compose.prod.yml exec api rm /run/trueppm/admin_password
```

### Kubernetes / Helm

:::note[Ships in 0.5]
The Secret delivery below ships in 0.5 ([#4043](https://gitlab.com/trueppm/trueppm/-/issues/4043)).
In the current release the chart writes the password to `/run/trueppm/admin_password`
on a per-pod `emptyDir`, on exactly one of the API pods, and a restart of that pod
loses it: read it with
`kubectl exec -n <namespace> <pod> -c api -- cat /run/trueppm/admin_password`
against each API pod in turn.

From 0.5, **render-only GitOps** (Argo CD, Flux's helm-controller in template mode,
`helm template | kubectl apply`) will need `admin.existingSecret`. A renderer cannot
read the generated Secret back, so each sync will mint a new value, and only the
first boot applies one: after the next sync the Secret will hold a password that
does not match the admin account. Under Argo CD or Flux, set `admin.existingSecret`
(or `admin.bootstrapSecret.enabled: false`).
:::

On a fresh install the chart generates the password into a Secret named
`<release>-trueppm-admin-bootstrap`, and the `bootstrap` init container reads it
from there as `DJANGO_SUPERUSER_PASSWORD`. Every API replica reads the same
Secret, so one command answers however many replicas run and however many pods
have restarted since:

```bash
kubectl get secret <release>-trueppm-admin-bootstrap -n <namespace> \
  -o jsonpath='{.data.password}' | base64 -d; echo
```

`helm install` prints the same command with your release and namespace filled in.
No API pod holds a file copy: `create_admin` writes the password file only for a
password it generated itself.

**After you sign in, change the password and delete the Secret.** It is a
bootstrap credential. `create_admin` applies it only while no superuser exists,
so once the admin changes the password the Secret no longer matches the account:

```bash
kubectl delete secret <release>-trueppm-admin-bootstrap -n <namespace>
```

A later `helm upgrade` does not recreate it. `helm uninstall` leaves it in
place (`helm.sh/resource-policy: keep`), so a reinstall against the same database
keeps showing the password the database actually holds — **as long as the Secret
still exists**.

**Reinstalling over a kept database after you deleted the Secret.** A new
`helm install` cannot tell that the database already has its admin, so it mints a
fresh Secret, and `create_admin` skips the bootstrap because a superuser exists.
If the admin account already exists, this password was not applied: sign in with
the password the account already has, or reset it with
[`changepassword`](#rotate-the-password-after-first-run). `helm install` prints the
same warning.

**Bring your own Secret.** To choose the password yourself, or to have an
ExternalSecret produce it, point the chart at a Secret you own. It must exist
before the first API pod starts. A missing Secret fails the pod instead of
generating a password nobody holds:

```yaml
admin:
  existingSecret: trueppm-admin     # your Secret
  existingSecretKey: password       # the key that holds the password
```

That Secret is a **permanent dependency of the release**, not a one-time input.
Every API pod's `bootstrap` init container carries a required reference to it, for
as long as `admin.existingSecret` is set. Keep the Secret, and that key, for the
life of the release: if you delete it, or rotate it to a Secret without that key,
every new API pod (a rollout, a reschedule, a scale-up) fails with
`CreateContainerConfigError`. Changing the value in it is harmless — `create_admin`
applies it only while no superuser exists — so after first sign-in you may leave
any placeholder value there. To drop the dependency, unset `admin.existingSecret`
in a `helm upgrade`.

**Render-only GitOps (Argo CD, Flux, `helm template`).** A renderer has no cluster to
read the existing Secret back from, so every sync generates a new value. The
first boot applies one value, and every sync after that rewrites the Secret
with a password that does not match the account. Set `admin.existingSecret`, or
`admin.bootstrapSecret.enabled: false`, in that topology. This is the same caveat
as the [generated datastore passwords](/administration/deployment/).

Rendered manifests also carry the password in plaintext. With the default
`admin.bootstrapSecret.enabled: true`, `helm template` output includes the
bootstrap Secret with the password in `stringData`, even when
`appSecret.existingSecret` is set, so a pipeline that commits rendered manifests to
Git or prints them to a CI log publishes the first sync's value: the live admin
password. Set `admin.existingSecret`, or `admin.bootstrapSecret.enabled: false`, to
keep it out of rendered manifests.

**Upgrading with no bootstrap Secret.** An upgrade never creates the Secret. That
covers two installs: one that predates 0.5, whose superuser already exists, and
one whose Secret you deleted after first sign-in, as above. In both, `helm upgrade`
prints that no admin bootstrap Secret exists, names both causes, and gives the
[`changepassword`](#rotate-the-password-after-first-run) command, instead of a
`kubectl get secret` command. The existing password stays as it is. On a pre-0.5
install it was delivered once, in the first pod's `/run/trueppm/admin_password`
file, which an upgrade's pod replacement removes. If you no longer have the
password, reset it with `changepassword`.

**Get the Deployment name right.** The chart's `fullname` helper yields
`<release>-trueppm-api`, not `<release>-api` — unless the release name already
contains "trueppm", in which case the duplicate segment is dropped and a release
called `trueppm` gives plain `trueppm-api` (and Secrets named
`trueppm-trueppm-…`). When in doubt:

```bash
kubectl get deploy -n <namespace> -l app.kubernetes.io/component=api
kubectl get secret -n <namespace> -l app.kubernetes.io/component=admin-bootstrap
```

:::note[With `admin.bootstrapSecret.enabled: false`]
The chart falls back to the file: the `bootstrap` init container writes the
password to `/run/trueppm/admin_password` (the `admin.passwordFile` value) on a
per-pod `emptyDir`. `create_admin` serializes on a PostgreSQL advisory lock, so
exactly one pod writes it, and a restart of that pod loses it. Check each pod:
`kubectl exec -n <namespace> <pod> -c api -- cat /run/trueppm/admin_password`.
:::

## Set a known password at startup

Pass `DJANGO_SUPERUSER_PASSWORD` to the api container:

```yaml
# docker-compose.override.yml
services:
  api:
    environment:
      DJANGO_SUPERUSER_EMAIL: admin@example.com
      DJANGO_SUPERUSER_USERNAME: admin
      DJANGO_SUPERUSER_PASSWORD: <your password>
```

This is convenient for local development but **do not** use this pattern in production — env vars in compose files are versioned and visible in process listings.

## Rotate the password (after first run)

The `create_admin` command is intentionally a no-op when a superuser already exists, so you cannot use it to rotate. Use Django's standard `changepassword` command instead:

### docker compose

On the development stack (`docker-compose.yml`):

```bash
docker compose exec api python manage.py changepassword admin
```

On a production install (`docker-compose.prod.yml`), name the file; a bare
`docker compose` reads the development file and finds no running stack:

```bash
docker compose -f docker-compose.prod.yml exec api python manage.py changepassword admin
```

You'll be prompted for the new password twice, interactively.

:::note[Ships in 0.5]
From 0.5, the development `api` container records its generated `JWT_SIGNING_KEY` in
`/tmp/trueppm_jwt_signing_key`, and `manage.py` reads it, so the command above works
in an `exec` shell. If it fails with `TRUEPPM_REQUIRE_JWT_SIGNING_KEY=1 but
JWT_SIGNING_KEY is unset`, the `api` container has not finished starting (or was
started with an overridden `command`).
:::

### Kubernetes

```bash
kubectl exec -it <api-pod> -- python manage.py changepassword admin
```

### Programmatic rotation

If you need to rotate non-interactively (e.g. from a CI job or rotation script):

On the development stack (`docker-compose.yml`):

```bash
docker compose exec -T api python manage.py shell <<'EOF'
from django.contrib.auth import get_user_model
User = get_user_model()
admin = User.objects.get(username='admin')
admin.set_password('<new password>')
admin.save()
EOF
```

On a production install (`docker-compose.prod.yml`):

```bash
docker compose -f docker-compose.prod.yml exec -T api python manage.py shell <<'EOF'
from django.contrib.auth import get_user_model
User = get_user_model()
admin = User.objects.get(username='admin')
admin.set_password('<new password>')
admin.save()
EOF
```

Pass the new password via stdin/env from a secret manager — never inline.

## End-user password reset

The community edition includes a **self-service password reset** flow. A user who
has forgotten their password clicks **Forgot password?** on the sign-in page and
follows the flow:

1. **`/forgot-password`** — the user enters their work email and requests a reset
   link. The response is the same whether or not the address has an account, so the
   page never reveals which emails are registered (no account enumeration).
2. **Reset email** — if the address belongs to an account, TruePPM emails a
   single-use link that is valid for **30 minutes**.
3. **`/reset-password/confirm`** — the link opens a page where the user sets a new
   password (minimum 10 characters, at least one number or symbol, and different
   from their current password). The link's single-use credential is carried in the
   URL *fragment* (after the `#`), which browsers never transmit to any server — so
   it stays out of your reverse-proxy access logs and out of the `Referer` header
   sent to any site the user navigates to next.
4. **All other sessions are signed out** — a successful reset revokes every other
   active session for that account, so a leaked-but-forgotten session on another
   device cannot outlive the reset.

The reset endpoints are rate limited to blunt abuse (email-bombing a victim and
probing for registered addresses).

### Requirements and edge cases

- **Outbound email must be configured.** The reset link can only be delivered once
  the `EMAIL_*` transport is set (see [Configuration](/administration/configuration/)).
  Until then the request still returns success — it never leaks that email is
  unconfigured — but no message is delivered, so use the `changepassword` fallback
  below.
- **SSO accounts.** A user who signs in through single sign-on has no local password
  to reset; the request screen shows a hint that SSO sign-in is unaffected. Their
  password is managed by their identity provider. If such a user needs a local
  password, for example because their provider was removed, a workspace Owner or Admin
  will be able to email them a set-password link from 0.5 (see
  [Restoring access for a member with no password](/administration/single-sign-on/#restoring-access-for-a-member-with-no-password)).

### Administrator fallback

When email is not configured, or a user cannot complete the flow, an administrator
resets a password directly with the same `changepassword` command used for the admin
account. It is also the only route for an SSO-created workspace Owner, or a staff or
superuser account, with no password, which the 0.5 set-password link will not reach:

On the development stack (`docker-compose.yml`):

```bash
docker compose exec api python manage.py changepassword <username>
```

On a production install (`docker-compose.prod.yml`):

```bash
docker compose -f docker-compose.prod.yml exec api python manage.py changepassword <username>
```

`changepassword` only sets the new password. Unlike the self-service reset, it
does not sign the account out: existing sessions, access tokens, personal tokens,
share links and webhooks stay live. Always follow it with:

On the development stack (`docker-compose.yml`):

```bash
docker compose exec api python manage.py revoke_api_tokens --user <username> --commit
```

On a production install (`docker-compose.prod.yml`):

```bash
docker compose -f docker-compose.prod.yml exec api python manage.py revoke_api_tokens --user <username> --commit
```

That command signs the account out everywhere (refresh tokens, and every access
token and WebSocket ticket issued before it runs) and revokes the account's personal
tokens, share links, git-automation webhook secret and outgoing webhooks. It is a
separate step because `changepassword` is Django's own command, and TruePPM does not
replace it.

:::note[Ships in 0.5]
From 0.5, the Django admin's change-password form (`/admin/`, off unless
`TRUEPPM_DJANGO_ADMIN_ENABLED` is set) signs the account out everywhere when it
saves: every refresh token is revoked, and every access token and WebSocket ticket
issued before the change is refused, as with the self-service reset. It does not
revoke personal tokens, share links or webhooks; run `revoke_api_tokens --user` for
those if the account may be compromised. In 0.4 the form only sets the new
password, like `changepassword`.
:::

## Forgot the admin password (no email configured)

If you have lost the admin password and SMTP is not configured (common in self-hosted dev), shell into the container and reset directly:

On the development stack (`docker-compose.yml`):

```bash
docker compose exec api python manage.py changepassword admin
```

On a production install (`docker-compose.prod.yml`):

```bash
docker compose -f docker-compose.prod.yml exec api python manage.py changepassword admin
```

If you cannot recall the username, list superusers:

On the development stack (`docker-compose.yml`):

```bash
docker compose exec -T api python manage.py shell <<'EOF'
from django.contrib.auth import get_user_model
for u in get_user_model().objects.filter(is_superuser=True):
    print(u.username, u.email)
EOF
```

On a production install (`docker-compose.prod.yml`):

```bash
docker compose -f docker-compose.prod.yml exec -T api python manage.py shell <<'EOF'
from django.contrib.auth import get_user_model
for u in get_user_model().objects.filter(is_superuser=True):
    print(u.username, u.email)
EOF
```

## Security notes

- The default password file path (`/tmp/trueppm_admin_password`) uses `O_NOFOLLOW` to defeat symlink attacks on the world-writable `/tmp` directory (Linux and macOS).
- The file is created with mode `0o600` *atomically* via `os.open(..., 0o600)` — there is no TOCTOU window between create and chmod.
- If the file write fails, the password falls back to management-command stdout *only* — it is never sent through `logger.warning()` or higher because log aggregators forward those lines downstream.
- For production deployments, override `TRUEPPM_ADMIN_PASSWORD_FILE` to a non-world-writable location (an `emptyDir` volume, a `Secret` mount, or a host-bind to a 0700 directory).

## Related

- [Installation](/getting-started/installation/) — how the api container is started
- [Configuration](/administration/configuration/) — environment variables reference
- [Security](/administration/security/) — broader hardening guide
- [Durability & Redundancy](/administration/durability/#singletons-and-one-per-pod-work) — why the `bootstrap` init container behaves this way at two or more replicas
- [Troubleshooting](/administration/troubleshooting/#the-helm-admin-password-is-gone) — what to do when the file is already gone
