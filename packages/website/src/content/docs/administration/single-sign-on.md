---
title: Single sign-on (OIDC & GitHub)
description: Configure single sign-on so your team logs in through the identity providers you already run — multiple OIDC providers and GitHub at once, with per-provider credentials, a shared redirect URI, allowed domains, and optional member auto-creation. Part of the open-source core.
documentedFor: "0.5"
---

Single sign-on lets your team log in through the identity providers you already
run. You can configure **more than one provider at the same time** — several OIDC
providers (Keycloak, Authentik, Zitadel, Google, GitLab, Microsoft Entra ID,
Okta, Auth0, or any standards-compliant OIDC provider) alongside **GitHub**. For
OIDC providers TruePPM acts as an OpenID Connect **relying party** using the
Authorization Code flow with PKCE; GitHub uses OAuth 2.0. In both cases TruePPM
mints its normal session on a successful sign-in — there is no separate token to
manage.

Under the hood, login federation is backed by
[django-allauth](https://docs.allauth.org/)'s provider registry, while TruePPM
keeps its own hardened callback flow (SSRF-guarded outbound requests, encrypted
client secrets, and a single unchanged redirect URI). Basic SSO remains part of
the open-source core.

## What is in the open-source core (and what is not)

The line is one sentence: **log in via your own IdP → open-source core; provision,
deprovision, and govern accounts from a directory → Enterprise.**

| Capability | Edition |
| --- | --- |
| Log in with your own OIDC provider(s) and GitHub | ✅ Open-source core |
| Multiple providers configured at once | ✅ Open-source core |
| Per-provider admin config, Test connection, redirect-URI display | ✅ Open-source core |
| Auto-create a member on first sign-in (single default role, domain-gated) | ✅ Open-source core |
| Group → role mapping (`groups` scope / custom claims) | Enterprise |
| Enforced SSO (disable password sign-in / disable local accounts) | Enterprise |
| SCIM provisioning, LDAP/AD directory sync, SAML federation | Enterprise |
| Immutable, retained auth-event trail with evidence export | Enterprise |
| Audit rows for provider config changes, secret rotation, and account linking | ✅ Open-source core |

For OIDC, the open-source core requests only the `openid email profile` scopes —
never a `groups` scope. For GitHub it requests only `read:user user:email`. On
the sign-in policy, password and SSO sign-in are **both** allowed; turning
password sign-in *off* (enforced SSO) is an Enterprise capability.

## Provider types

When you add a provider you first pick its **type**. Each type already knows its
endpoints, so you supply only credentials plus a small provider-specific field.
The issuer is composed for you and shown before you save.

| Provider | Type | What you supply |
| --- | --- | --- |
| Generic OIDC | OIDC | Issuer URL |
| Google | OIDC | *(nothing — issuer is auto-configured)* |
| Microsoft Entra ID | OIDC | Tenant ID |
| GitLab | OIDC | Instance URL |
| Keycloak | OIDC | Base URL + Realm |
| Authentik | OIDC | Base URL + Application slug |
| Zitadel | OIDC | Instance URL |
| Okta | OIDC | Org domain |
| Auth0 | OIDC | Tenant domain |
| GitHub | OAuth 2.0 | *(optional)* Organization |

Every provider also takes a **Client ID** and **Client secret** from the OAuth/OIDC
application you register in that provider for TruePPM.

:::note[One provider per type]
The provider type is also its identity, so **each type can be configured once**.
You can run Keycloak *and* Google *and* GitHub side by side, but not two separate
Keycloak realms (or two Okta orgs) as distinct providers — adding a second one of
the same type returns a conflict. If you need to admit users from two realms of the
same product, either federate them behind one issuer at the provider, or use
**Generic OIDC** for the second.
:::

## Configuring a provider

Open **Workspace → Settings → Single sign-on** as a workspace admin, then choose
**Add provider**. (When no provider is configured yet, the same button appears in
the empty state.)

:::caution[Provider configuration is session-only]
These endpoints accept a signed-in session or a JWT and **refuse personal access
tokens** — including one owned by a workspace admin, and including reads. A script
holding a token cannot list, add, edit, delete, or test a provider; it receives
`403` whose `refusal` envelope carries `reason: policy` and
`constraint: capability_scope`. See [Security notes](#security-notes) for why, and
[Personal access tokens](/features/personal-access-tokens/) for what a token can do.
:::

1. **Provider type** — pick the provider from the list. For an OIDC provider,
   fill in the type-specific field(s) and TruePPM composes the **issuer** for you,
   showing the resolved value as you type. For **Generic OIDC**, enter the issuer
   directly (its discovery base, e.g. `https://id.example.com` — TruePPM appends
   `/.well-known/openid-configuration` itself, so paste the issuer, not the
   discovery URL). For **GitHub**, no issuer is needed.
2. **Display name** — the label shown on the sign-in button (e.g. "Acme SSO").
3. **Client ID** and **Client secret** — the credentials of the application you
   register in your provider for TruePPM. The secret is **write-only**: it is
   encrypted at rest and never displayed again. Leave the field blank on later
   edits to keep the stored secret; enter a new value to **rotate** it.
4. **Redirect URI** — copy the read-only value shown here into your provider's
   list of allowed redirect (callback) URIs. It is derived from your public API
   origin and is **the same for every provider**
   (`{origin}/api/v1/auth/oidc/callback/`), so you never have to change the
   allow-list when you add another provider.
5. **Allowed email domains** — gates **new** account linking and auto-created
   members only: a user whose email is not on this list cannot link a fresh
   account to this provider or be auto-created by it. It has **no effect on an
   account already linked** — narrowing or clearing this list does not revoke
   access for anyone who has signed in before. To cut off an existing member,
   deactivate them (see [How users sign in](#how-users-sign-in)) or remove the
   provider. Leaving the list **blank blocks everyone** from signing in via this
   provider; TruePPM also refuses to let you enable a provider with an empty
   list.
6. **Auto-create members** *(optional)* — when on, a user signing in for the
   first time from an allowed domain is created as a member at the **default
   role** you choose (Member or Admin; SSO can never grant Owner). Leave it off to
   require that accounts be invited first. You can only set the default role to a
   role **below your own**: an Admin can set it to Member but not Admin, and only
   an Owner can set it to Admin — the same ceiling that applies when changing an
   existing member's role or sending an invite, so SSO auto-provisioning cannot be
   used to create a peer administrator.
   From 0.5 the **Admin** choice will be unavailable unless you are a workspace Owner.
   While auto-create is off, the **Default role** field stays visible but disabled,
   showing the stored role; it is kept unchanged and applies only once auto-create
   is turned on.
7. **Enable this provider** — turn it on once the configuration is complete, then
   save. A provider cannot be enabled until it is fully configured.

Once a provider is saved, use **Test connection** on it (via **Edit**) to verify
that — for OIDC — the issuer's discovery document and signing keys are reachable,
or — for GitHub — that the GitHub API is reachable, and that the saved client secret
is accepted (see below). When the failure is
specifically the outbound egress guard blocking a private address — the common
case for an identity provider running inside your own cluster — the card shows
an inline hint pointing at `TRUEPPM_EGRESS_ALLOWLISTED_HOSTS` instead of only the
raw diagnosis; see [Running the identity provider inside your
cluster](#running-the-identity-provider-inside-your-cluster) below.
If you have set that variable and the probe still times out, see [If the allow-list
does not fix it](#if-the-allow-list-does-not-fix-it-check-your-own-networkpolicy).

**Test connection** also checks the client secret. Discovery and the
signing-key fetch succeed with a wrong secret, so a green result alone says
nothing about whether sign-in would work. After they pass, the server sends the
provider's token endpoint an authorization-code request carrying a deliberately
invalid code, using the same outbound client and egress guard as sign-in. A provider
checks the client's credentials before it looks at the code, so the answer tells a
wrong secret apart from a right one without signing anyone in:

| Result | Meaning |
|---|---|
| **Reachable. Client secret accepted.** | The provider rejected only the invalid code (`invalid_grant`; GitHub: `bad_verification_code`). The secret works. |
| **Client secret rejected** | The provider rejected the credentials (`invalid_client`, HTTP 401, or GitHub's `incorrect_client_credentials`). Fix the secret and save before testing again. |
| **Reachable. Client secret not verified** | The provider answered in a way that cannot separate a good secret from a bad one (for example `unauthorized_client` because the application may not use the code grant). This is not a pass; the first real sign-in is the test. |
| Token endpoint unreachable | The token endpoint could not be reached, or the egress guard blocked it (the same allow-list hint applies). |

The provider's own error description is never shown or stored; the audit row records
only the outcome code (`client_auth`: `verified`, `rejected`, `unverified` or
`unreachable`).

:::note[Ships in 0.5]
The client-secret check above ships in 0.5. In 0.4, **Test connection** only checks
that the issuer's discovery document and signing keys (OIDC) or the GitHub API are
reachable, so a green result does not tell you whether the client secret is correct;
a wrong secret first shows up as a failed sign-in.
:::

The **Scopes** shown on the form are fixed by the open-source core
(`openid email profile` for OIDC, `read:user user:email` for GitHub) and cannot be
widened.

### Testing SSO against the local development stack

The bundled dev stack (`docker-compose.yml`, started with `make up`) does **not**
serve the SPA and the API from one origin — that single-origin behavior is a
production/Docker-Compose-single-server property (see
[One origin, four variables](/administration/networking/#one-origin-four-variables)),
not a property of local development itself. In dev the SPA runs under Vite on
`:5173` and the API runs separately on `:8000`, and Vite's dev proxy forwards
`/api/*` to the API container with `changeOrigin: true` — which rewrites the
`Host` header the API sees to the *container's* internal name before Django ever
gets the request. Two settings therefore cannot be left at their empty defaults
for SSO to work locally, and `docker-compose.yml` sets both for you:

```yaml
# api service:
TRUEPPM_PUBLIC_API_BASE_URL: http://localhost:8000  # the OIDC redirect_uri origin
TRUEPPM_FRONTEND_BASE_URL: http://localhost:5173     # where the callback sends you back
```

Without the first, the `redirect_uri` your provider is handed is derived from
the *proxy-rewritten* request and resolves to the API container's internal Docker
hostname (e.g. `http://api:8000/...`) — reachable inside Docker's network, not
from your browser, so the IdP redirects you to a page that cannot load
(`DNS_PROBE_FINISHED_NXDOMAIN`). Without the second, the post-login redirect
Django issues is a bare relative URL, which the browser resolves against
whatever origin it is currently on (the API, port 8000) instead of the SPA
(port 5173) — a 404 from Django's own URL configuration, since that route only
exists in the SPA's router.

When registering an application at your IdP for **local testing**, use the
redirect URI the admin panel shows you (it should read
`http://localhost:8000/api/v1/auth/oidc/callback/` once the stack is up with the
defaults above) — never the Docker-internal `http://api:8000/...` form. If you
change the published ports in `docker-compose.yml`, update both variables to
match.

### Kubernetes / Helm deployments

The same redirect-URI derivation the dev-stack section above works around also
applies behind a Helm-managed Ingress, and it is easy to miss because the
failure surfaces at your identity provider, not in TruePPM: the admin panel
shows a redirect URI that looks plausible, gets registered at the IdP in good
faith, and the IdP then redirects signed-in users somewhere their browser
cannot reach.

- **`env.TRUEPPM_PUBLIC_API_BASE_URL`** — set this whenever SSO is enabled.
  Until it is set, the redirect URI shown in step 4 above is derived from the
  request's `Host` header, which behind an Ingress is frequently an internal
  cluster address rather than your public origin. `values.yaml`'s own comment
  next to the key states this requirement; see the
  [Helm Values Reference](/administration/helm-values/) and
  [`TRUEPPM_PUBLIC_API_BASE_URL`](/administration/configuration/advanced/#optional--advanced-settings)
  for the full description.
- **`env.TRUEPPM_FRONTEND_BASE_URL`** — the origin the OIDC callback sends the
  browser back to once sign-in completes. Leave it empty only on this chart's
  default single-origin Ingress, where the SPA and the API share one host; set
  it explicitly for a split-origin deployment (the SPA and the API on
  different hostnames).
- **`CSRF_TRUSTED_ORIGINS`** — required on a split-origin deployment, or the
  post-login token refresh fails with a 403 immediately after the IdP
  handshake has already succeeded. From 0.5, password sign-in will apply the
  same check, so
  [plain HTTP, at an address other than `localhost`, on a port other than 80](/administration/configuration/#plain-http-on-a-port-other-than-80-needs-csrf_trusted_origins)
  needs the setting too. The chart does not yet expose this as a
  named `values.yaml` key —
  [#3945](https://gitlab.com/trueppm/trueppm/-/issues/3945) tracks adding it
  alongside `TRUEPPM_PUBLIC_API_BASE_URL`. Until that lands, set it yourself
  through the chart's generic `env:` map, which accepts any key the API reads:
  ```yaml
  env:
    CSRF_TRUSTED_ORIGINS: "https://app.example.com"
  ```
  See [`CSRF_TRUSTED_ORIGINS`](/administration/configuration/advanced/#optional--advanced-settings)
  for what the setting does and when a single-origin deployment needs no value.
- **In-cluster identity provider** — if the IdP itself runs inside your
  cluster (e.g. Keycloak at a private service address), the SSRF guard blocks
  discovery to it until you allow-list it via
  `env.TRUEPPM_EGRESS_ALLOWLISTED_HOSTS_SSO`. The `values.yaml` entry next to
  `TRUEPPM_INTEGRATION_ALLOWED_HOSTS` is `TRUEPPM_EGRESS_ALLOWLISTED_HOSTS_INTEGRATIONS`, a different list. The setting is read at startup, so it takes
  effect only after the API and Celery worker pods restart. See [Running the identity provider
  inside your cluster](#running-the-identity-provider-inside-your-cluster)
  below.

For the full set of chart values and how they map to the API's environment
variables, see the [Helm Values Reference](/administration/helm-values/) and
[Configuration](/administration/configuration/).

### GitHub specifics

GitHub uses OAuth 2.0 rather than OIDC, so there is no issuer or discovery
document. A few things differ:

- **No issuer URL** — GitHub's endpoints are configured automatically.
- **Verified email only** — TruePPM reads the user's **verified primary** email
  from the GitHub user API. A user with no verified primary email cannot sign in.
- **Organization restriction** *(optional)* — set an **Organization** to allow
  only members of that GitHub organization to sign in. When set, membership is
  checked on every sign-in and the check fails closed.

### GitLab specifics

GitLab is a regular OIDC provider (see [Provider types](#provider-types)), so
the general flow above applies — a few things are specific to it:

- **Instance URL** — for GitLab.com use `https://gitlab.com`; for a
  self-managed instance use its own base URL (e.g.
  `https://gitlab.example.com`). TruePPM appends the standard OIDC discovery
  path itself.
- **Register the application in GitLab first.** In GitLab, go to your user,
  group, or Admin Area **Applications** page and create an application with
  the **Redirect URI** shown in step 4 above and the **`openid`**, `profile`,
  and `email` scopes checked — GitLab only returns an ID token (required for
  OIDC sign-in) when `openid` is selected. GitLab then issues the **Client ID**
  and **Client secret** you paste into steps 3–4. The redirect URI is known
  before you save anything here (it does not depend on a saved provider), so
  you can register the GitLab application first and come back to finish this
  form afterward.
- **Self-managed GitLab on a private network** — if your GitLab instance is
  not publicly reachable (e.g. an internal `gitlab.internal` host), TruePPM's
  outbound SSRF guard blocks discovery to it by default; see [Running the
  identity provider inside your cluster](#running-the-identity-provider-inside-your-cluster)
  to allow-list it.

## How users sign in

On the sign-in screen, each **enabled** provider shows its own **Continue with
{provider}** button. A user chooses their provider, authenticates there, and is
returned to TruePPM and dropped into their workspace. If no provider is
configured, the sign-in screen shows only the email-and-password form.

A user's identity is matched to a TruePPM account **by email address**
(case-insensitive), the same key an [invite](/administration/workspace-settings/#invites-settingsmembers--invite-flow)
is sent to — not by username or display name, and not by the provider's
internal user ID. If a user authenticates successfully at their provider but no
account with that email exists yet (and auto-create is off, or their domain is
not on the **Allowed email domains** list), they see a clear "verified, but not
a member yet" message with the code `SSO_NO_MEMBER`. To resolve it, an admin
sends an [invite](/administration/workspace-settings/#invites-settingsmembers--invite-flow)
to **the exact email address the user signs in with at that provider** —
mismatched capitalization is fine (matching is case-insensitive), but a
different address (e.g. a personal address instead of the corporate one the
IdP returns) will not link, and the user will see `SSO_NO_MEMBER` again on the
next attempt.

**The invited user still has to complete the invite-accept step before their
first SSO sign-in works.** No `User` row exists until the invite is accepted —
sending an invite alone does not provision one, so the email match at sign-in
has nothing to match against yet. The accept page asks for a username and a
password even for someone who intends to sign in only via SSO going forward,
because `accept_invite` requires one when no matching account already exists.
Have the invitee follow the emailed link and complete that one-time step first;
only then will the same email's SSO sign-in succeed. This does not apply to an
invitee at the **Owner** or **Admin** role: their SSO sign-in is refused (see
below), so they keep using the password they set at accept time until an operator
adds their link. (With **auto-create
members** enabled instead of an invite, this step is skipped entirely — the
first successful SSO sign-in provisions the account itself.)

A **deactivated** member is refused at the callback with `SSO_ACCOUNT_DISABLED` and
no session is created, even though their identity provider signed them in
successfully. Deactivating a member in **Workspace → Settings → Members** therefore
closes the SSO path as well as password login; reactivating them restores it with no
extra step.

**The first time an existing account is linked to a provider, TruePPM will email
that account to say so.** This is the case where a user's verified IdP email
matches a local account that already existed before they ever signed in with
SSO — including an account with the **Member** role (Owner and Admin accounts are refused instead; see below). Because that link happens
automatically, with no re-authentication step, the account owner will get a
message naming the provider and roughly when it happened, so they can tell
whether it was them. If it was not, the message asks them to contact their
workspace administrator right away. This notice is sent only **once**, at the
moment the identity is first linked — a later sign-in through the same
provider resolves by the durable identity already on file (see above), not by
email, so it will not send the notice again. Sending the email is best-effort:
a mail delivery problem will never block or fail the sign-in itself. A member
provisioned by **auto-create** (no pre-existing account) will not get this
email — there is no existing owner to notify, and that path is covered by the
workspace [audit log](/administration/audit-log/) instead.

**Owner, Admin, superuser, and staff accounts are never linked by email.** If a
verified IdP email matches an account that holds the workspace **Owner** or **Admin**
role, is a superuser, or has staff access, TruePPM refuses the sign-in and writes no
link. An email address proves a mailbox, not ownership of a privileged account.
Accounts that already have a linked identity keep signing in as before, and
accounts whose workspace role is **Member** still link by email as described
above. Only the workspace role matters here: project roles (Scheduler, Viewer, and
so on) play no part in the decision. There is no setting to turn this refusal off.

The refused user sees the same `SSO_NO_MEMBER` ("not a member yet") message as any
unknown account. That is intentional: a distinct error would tell anyone who can
sign in at your IdP which email addresses belong to privileged accounts.

To bind an IdP identity to a privileged account, an operator creates the link by
hand. In Django admin, add a **Social account** with **Provider** set to the
provider's slug (the same slug shown for that provider in the SSO settings), **Uid**
set to the IdP's `sub` claim for that user (for GitHub, the numeric user id), and
**Extra data** set to `{"iss": "<issuer>"}` using the provider's exact issuer URL (`https://github.com` for GitHub).
Later sign-ins then resolve by that identity. An authenticated "link my identity"
flow that removes the manual step is tracked in #4634. Until it ships, a privileged
account, such as the bootstrap superuser or a workspace Owner, can instead sign in
with its password, if it has one. An Owner or Admin who is not a staff user cannot open
Django admin, so an operator adds the link on their behalf. An Owner or Admin that SSO
auto-created has no password. For an SSO-created **Owner**, the operator-added link or
the `changepassword <username>` management command is the only route. An SSO-created
**Admin** has one more: from 0.5, a workspace Owner will be able to send them a
set-password link (see
[Restoring access for a member with no password](#restoring-access-for-a-member-with-no-password)).

## Removing a provider

Use **Remove** on a provider to delete its configuration. This also unlinks
everyone who signed in through it. Removing one provider does not affect the
others.

:::danger[Members created by SSO have no password to fall back to]
An account that TruePPM **auto-created** on a first SSO sign-in has no local
password at all, and the password-reset email is deliberately never sent to such an
account. If you remove the only provider those members sign in through, they cannot
sign in by any route — not with a password, and not by requesting a reset.

The Remove dialog tells you how many members are in that position before you
confirm, and the API refuses the delete unless you acknowledge it explicitly. They
can sign in again if you **add the provider back with the same issuer** (or
configure another provider that allows their email domain) — they re-link by their
verified email on the next sign-in. **Owner and Admin accounts are the exception:**
they are never re-linked by email (see above), so an SSO-created Owner or Admin whose
binding is removed stays locked out until an operator adds a **Social account** in
Django admin or sets a password with `changepassword <username>`. From 0.5, an Owner
will also be able to send an SSO-created Admin a set-password link, and an Owner or
Admin will be able to send one to any member whose role is lower than theirs; an
SSO-created Owner still needs the operator. See
[Restoring access for a member with no password](#restoring-access-for-a-member-with-no-password).
To avoid the gap entirely, invite affected members and have them set a password
before you remove the provider.
:::

### Restoring access for a member with no password

:::note[Ships in 0.5]
The set-password link below ships in 0.5. In 0.4 there is no admin action for this:
an operator sets a password from a container shell with
`python manage.py changepassword <username>`, or re-adds the provider.
:::

A workspace Owner or Admin can email a member a **set-password link**, so a member
who only ever signed in through SSO can sign in with a password instead. It is the
way back for members stranded by a removed provider, and also for one member who
needs local access, for example because they left the identity provider or the
tenant was migrated.

In the web app, open **Settings → Members**. A member with no local password shows
a **Send set-password link** action on their row; select it, check the address in
the confirmation, and select **Send**. The action is shown only to an Owner or
Admin, only on members whose role is lower than yours, and only on members with no
local password. A refusal (below) is shown on the row in plain words.

The same action is available through the API:

```bash
curl -X POST https://ppm.example.com/api/v1/workspace/members/<user-id>/send-set-password-link/ \
  -H "Authorization: Bearer <your session access token>"
```

`<user-id>` is the member's `id` from `GET /api/v1/workspace/members/`. For an
Owner or Admin caller that list also carries a `has_password` boolean on every row;
`false` means the member has no usable local password, which is how you find every
member a removed provider stranded without trying them one at a time. Other callers
do not receive the field. The request
needs a signed-in session (a browser session or the JWT access token from signing
in). **Personal access tokens and agent tokens are refused**, because a leaked token
must not be able to send password links. Each call sends one link to one member.

What happens:

- The link goes **only to the member's own email address**. You never see the
  link or the password. The email names you as the sender, so a member who did
  not expect it can ask about it.
- The link is the same one-time link a password reset uses. It is valid for
  **30 minutes** (`TRUEPPM_PASSWORD_RESET_TIMEOUT`) and works **once**. After the
  member sets a password, the link stops working.
- Setting the password **signs the member out everywhere**. Every session and
  refresh token, personal access token, public share link they created and
  git-automation webhook secret they set is revoked, as on any password reset. Any
  SSO link they still have keeps working, so they can use either method afterward.
- A `member_set_password_link_sent` row is written to the
  [audit log](/administration/audit-log/) for every send attempt, including one
  whose email could not be sent (`delivered: false`). A request refused with `403`
  or `409` sends nothing and writes no row.
- Each administrator can send **10 links per hour**
  (`TRUEPPM_THROTTLE_SET_PASSWORD_LINK_RATE`).

The request is refused when it does not apply:

| Response | Why |
|---|---|
| `403` | You are not an Owner or Admin, or the member's workspace role is not lower than yours. An Admin cannot send a link to another Admin or to an Owner. You cannot send one to yourself. A staff or superuser account with no password is refused (one that has a password gets `409 member_has_password`, like anyone else). |
| `409 member_has_password` | The member already has a password. They can use **Forgot password** on the sign-in page themselves. |
| `409 member_inactive` | The member is deactivated. Reactivate them first. |
| `409 member_has_no_email` | There is no email address on the account to send the link to. |
| `409 set_password_link_unavailable` | `TRUEPPM_FRONTEND_BASE_URL` is not set, so the email cannot contain a link. |
| `503 email_delivery_failed` | The mail server rejected the message. Check the workspace mail settings and try again. |

Only an Owner can restore an SSO-created Admin, and no one can do it for an Owner.
An SSO-created Owner, or a staff or superuser account, still needs an operator to
run `python manage.py changepassword <username>` on the server.

Anyone who controls the workspace's outgoing mail server can read these emails: the
operator of the mail relay, and anyone who can change the workspace mail settings,
which requires a superuser account. The same is true of ordinary password-reset
emails.

:::caution[Re-pointing a provider to a new issuer]
Each OIDC sign-in is durably bound to the identity provider's **issuer**. If you
need to move a provider to a *different* issuer, **remove and re-add** it rather
than editing the issuer in place — users then re-link by their verified email on
next sign-in. Workspace Owner and Admin accounts are the exception: they are never
re-linked by email. Removing a provider deletes every link for it, so an operator must
add each Owner or Admin's Social account in Django admin **after** you re-add the
provider and **before** they sign in (or they sign in with a password). Editing the issuer of a provider that already has linked accounts is
refused (it would otherwise allow a subject-collision takeover across issuers, and
every existing sign-in would silently stop working).
:::

## Security notes

- **Provider configuration is session-only.** Every SSO admin endpoint — list, add,
  edit, delete, and **Test connection** — requires a signed-in session or a JWT, and
  refuses any personal access token regardless of its scope or its owner's role.
  Reads are refused along with writes. The reason is containment: provider
  configuration decides *who may become a member and at what role*, so a token that
  could widen **Allowed email domains** and switch on **Auto-create members** at the
  Admin default role would turn one leaked token into a permanent admin account that
  survives revoking the token. Keeping this surface behind a session means a leaked
  token cannot rewrite who may sign in. Read that as a statement about *this* surface
  only — it is not a claim that revoking a token contains everything; see
  [Revoking a token](/features/personal-access-tokens/#revoking-a-token) for what
  a token can still reach.
- Client secrets are encrypted at rest and are never returned to any client.
- Every change to a provider is recorded in the
  [audit log](/administration/audit-log/): adding one, deleting one, and rotating its
  client secret each write a row naming the admin, and an edit records a **before and
  after for each field that actually changed** — the allowed email domains, auto-create
  setting, default role, enabled state, issuer URL, GitHub org, OAuth client id, and
  display name. The client secret never appears in any of them, in any form: a rotation
  records only that it happened. A save that changes nothing writes nothing. From 0.5, each
  **Test connection** attempt also writes a row, passed or failed, recording who ran it,
  the result, the client-secret outcome (`client_auth`), and the failure code (never the upstream error text); 0.4 records none.
- Rows also record whether the change came from a browser session or from a Personal
  Access Token (`actor_kind`), so a scripted change is not indistinguishable from an
  admin sitting at the page.
- When a single sign-on identity binds to an **existing** local account, that link is
  recorded as `sso_account_linked` — with the provider, issuer, subject, and the role the
  account holds. This is the moment an account that already had a password gains a second
  way in, and it is now visible.
- Setting **Auto-create members**' default role to Admin requires an **Owner** — an
  Admin saving a provider is refused if they try to set the default role to Admin (or
  anything at or above their own role), the same ceiling enforced when changing an
  existing member's role or sending an invite. Without it, an Admin could set the
  default role to Admin and sign in through a second identity at that provider to
  provision a peer administrator — a self-duplication the member-role and invite paths
  already refuse. From 0.5, while the stored default role is at or above your own, turning
  auto-create on or enabling a provider that has it on will be refused too, as will
  changing the issuer URL, client ID, allowed email domains, or GitHub org of a provider
  with auto-create on. Saving unchanged values, editing the display name, and rotating the
  client secret will stay available.
- The provider create, update, and delete endpoints are rate-limited to 20 requests per
  minute. Reading the provider list is not.
- The OIDC login flow is protected against login-CSRF / session fixation with a
  single-use, browser-bound `state` value; the ID token's signature (an
  asymmetric-algorithm allow-list), issuer, audience, and nonce are all validated
  before a session is minted.
- Sign-in is bound to the durable `(issuer, subject)` pair, never to a mutable
  email; a subject already bound to a different issuer fails closed.
- The callback never places a token in the URL — it sets the same hardened,
  httpOnly refresh cookie used by password login. The callback path is identical
  for every provider.
- Discovery, token, and JWKS requests (OIDC) and all GitHub API requests are
  subject to TruePPM's outbound SSRF guard.
- Your provider's signing keys (JWKS) are cached briefly rather than fetched on
  every sign-in, and a **key rotation** is picked up immediately: a token signed
  with a key TruePPM has not seen triggers a fresh fetch rather than a failure.
- ID-token time claims are checked with one minute of clock-skew tolerance, so a
  provider whose clock runs slightly ahead of TruePPM's does not produce
  unexplained sign-in failures. Beyond that, keep both clocks on NTP.

## Running the identity provider inside your cluster

TruePPM's outbound SSRF guard blocks requests to private, loopback, and
link-local addresses by default. That is the right posture for a public issuer,
but it also blocks an **identity provider you run inside the same cluster** — for
example Keycloak reachable only at a private service address such as
`keycloak.sso.svc.cluster.local`. Left unset, discovery, token exchange, and JWKS
fetches to that issuer fail with a "provider unreachable" error and the **Test
connection** button reports the issuer as unreachable.

To allow it, name the exact hostnames you trust in the
`TRUEPPM_EGRESS_ALLOWLISTED_HOSTS_SSO` environment variable (comma-separated). The
original name, `TRUEPPM_EGRESS_ALLOWLISTED_HOSTS`, still works and is merged with
it. Those hosts — and only those — bypass the private-address check:

```bash
# Permit an in-cluster Keycloak; every other private host stays blocked.
TRUEPPM_EGRESS_ALLOWLISTED_HOSTS_SSO=keycloak.sso.svc.cluster.local
```

**The variable is read once at process start, so a change takes effect only after the API and Celery worker and beat pods restart (a `helm upgrade` that changes an `env:` value rolls them; a change to an `envFrom` ConfigMap or Secret does not, so restart them yourself).** Matching is an **exact, case-insensitive hostname** compare — no wildcards and no
suffix matching, so allow-listing `keycloak.sso.svc.cluster.local` never admits a
lookalike host. Leave the variable unset (the default) unless you actually run an
IdP on a private address; a public issuer needs no allow-list. This setting is
operator configuration only and is never influenced by user input.

The SSO allow-list applies to **single sign-on only**. A host on it is **not**
exempt for personal-access-token verification, git-link status refresh, webhook
delivery, or SMTP relay checks — each of those has its own list
([Advanced configuration](/administration/configuration/advanced/)).

:::note[Ships in 0.5]
`TRUEPPM_EGRESS_ALLOWLISTED_HOSTS_SSO` is introduced by 0.5. In 0.4, use
`TRUEPPM_EGRESS_ALLOWLISTED_HOSTS`; `_SSO` is not read. In 0.4 that variable
exempts the host for **every** outbound integration, so list only the specific IdP
host — never a broad internal name.
:::

### If the allow-list does not fix it: check your own NetworkPolicy

The SSO allow-list only relaxes TruePPM's own application-level
check. It does not open a network path. The chart's NetworkPolicy does not
restrict the API or worker pods' egress by default (see [Ports and
firewall](/administration/networking/#ports-and-firewall)), but if your cluster
applies its own default-deny egress policy (common with Calico or Cilium), that
policy is a second control plane, and it can still drop the connection after the
allow-list has done its part.

The two failures look different in **Test connection**:

- **Blocked by the application guard**: the result carries the egress-guard hint
  that points at `TRUEPPM_EGRESS_ALLOWLISTED_HOSTS` (or `TRUEPPM_EGRESS_ALLOWLISTED_HOSTS_SSO`). Set the variable, then restart the API and Celery worker pods — it is read at startup.
- **Dropped by a NetworkPolicy**: the connection hangs and times out, so the
  result is a plain "provider unreachable" or `jwks_unreachable` with no
  allow-list hint. If you have set the variable and still see this, suspect the
  network layer.

Only the **API pods** make these calls (OIDC discovery, token exchange, and JWKS
fetches happen during login and **Test connection**), so they are the pods that
need an egress rule to the identity provider. Two rules are commonly missed:

- **DNS.** A default-deny egress policy that omits port 53 makes every hostname
  fail to resolve, including the IdP's.
- **The IdP itself.** Allow the IdP's namespace and port (or, for an external
  IdP, its address range on 443).

An example for an in-cluster Keycloak in the `sso` namespace, applied in the
namespace where TruePPM runs:

```yaml
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: trueppm-api-egress-idp
spec:
  podSelector:
    matchLabels:
      app.kubernetes.io/component: api
  policyTypes:
    - Egress
  egress:
    - to:                       # DNS
        - namespaceSelector: {}
          podSelector:
            matchLabels:
              k8s-app: kube-dns
      ports:
        - { protocol: UDP, port: 53 }
        - { protocol: TCP, port: 53 }
    - to:                       # the identity provider
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: sso
          podSelector:
            matchLabels:
              app.kubernetes.io/name: keycloak
      ports:
        - { protocol: TCP, port: 8080 }
```

Adjust the labels and port to your cluster. Because a NetworkPolicy is additive,
a policy like this must be added alongside any egress rules the API pods already
need (the database, Valkey, SMTP, object storage), not in place of them.

To check the network path on its own, bypassing TruePPM's guard, make a request
from inside an API pod. The API image is minimal and has no `curl`, so use
Python:

```bash
kubectl exec -n <namespace> deploy/<fullname>-api -- python -c \
  "import urllib.request as u; print(u.urlopen('https://<idp-host>/.well-known/openid-configuration', timeout=5).status)"
```

A `200` means the network path is open and the problem is elsewhere. A timeout
or `Temporary failure in name resolution` points at the NetworkPolicy (or DNS)
rather than at TruePPM. This check does not apply the allow-list, so it proves
only the network layer.
