# Anonymous surface

Every API route that answers a caller who has not signed in, what it does, and what
limits it. `tests/apps/access/test_route_table_invariants.py` reads the table below and
compares it with the routes the application serves, so a new anonymous route fails the
API tests until it has a row here, and so does a row whose throttle has changed.

**Kind** is the strongest thing an anonymous caller can cause:

- `read`: returns data and changes nothing.
- `write`: changes stored state.
- `email`: can make the server send mail. It may also write.

**Throttle** lists the scopes, which count per client IP unless the notes say otherwise.
The rates are in `DEFAULT_THROTTLE_RATES` in `settings/base.py`, or on the throttle class.

| Method | Route | Kind | Throttle | Notes |
|---|---|---|---|---|
| GET | `api/v1/health/` | read | anon (exempt) | Fixed `ok` body. No database or cache work, so the probe exemption costs nothing. |
| GET | `api/v1/readyz` | read | readyz | Coarse `ok`/`fail` per dependency and a migration-state word. |
| GET | `api/v1/edition/` | read | anon (exempt) | Edition, version and public feature switches. |
| GET | `api/schema/` | read | anon, schema | The OpenAPI document, the same for every caller. |
| GET | `api/docs/` | read | anon | Swagger UI page. |
| GET | `api/schema/swagger-ui/` | read | anon | Swagger UI page, older path. |
| POST | `api/v1/auth/token/` | write | login, login_account | Sign-in. The password is the credential; also counted per submitted username. |
| POST | `api/v1/auth/token/refresh/` | write | refresh | The refresh cookie is the credential. |
| POST | `api/v1/auth/logout/` | write | anon | Clears the caller's own cookie and revokes the token in it. |
| POST | `api/v1/auth/password/reset/` | email | password_reset, password_reset_account | Mails only an active account that has a password. Limited to three emails per account within a link's lifetime. |
| POST | `api/v1/auth/password/reset/confirm/` | write | password_reset | The emailed uid and token are the credential. |
| GET | `api/v1/auth/oidc/discover/` | read | oidc_discover | Enabled providers, optionally for an email domain. Does not say whether an account exists. |
| GET | `api/v1/auth/oidc/login/` | write | oidc_login | Stores a short-lived state value and redirects to the identity provider. |
| GET | `api/v1/auth/oidc/callback/` | email | oidc_callback | The provider's code plus the browser-bound state are the credential. Creates a session and can create an account. Mails the account owner once when a sign-in is newly linked. |
| GET | `api/v1/share/board/<token>/` | read | share_access | The 256-bit link token is the credential. Minimized projection. |
| GET | `api/v1/share/schedule/<token>/` | read | share_access | As above. |
| GET | `api/v1/share/status-update/<token>/` | read | share_access | As above, one frozen status update. |
| POST | `api/v1/digest-unsubscribe/` | write | digest_unsubscribe | The signed token from the email is the credential. Can only stop that email. |
| POST | `api/v1/integrations/projects/<uuid:project_pk>/git-webhook/` | write | git webhook per project, git webhook per IP | The project's webhook secret is the credential. A refusal that would reveal something about the project is always the same 404. |
| GET | `api/v1/workspace/logo/` | read | anon | The workspace logo, shown on public share pages. |
| POST | `api/v1/workspace/invites/accept/` | write | invite_accept | The emailed invite token is the credential. Creates the invited account. |
| POST | `api/v1/workspace/invites/accept/link/` | email | invite_link_redeem | The shared link token is the credential. Mails an address the caller types, so it is the one route that can reach a stranger: 50 redemptions per link, one pending invite per address, and an admin can revoke the link. |

Not in the table, because they are not API routes:

- **Django admin sign-in** (`/admin/login/`) is a plain Django view, off unless
  `TRUEPPM_DJANGO_ADMIN_ENABLED` is set. It shares the `login` and `login_account` buckets
  with the API (`core/admin_site.py`).
- **allauth** is installed but its URLs are not mounted.
- **The WebSocket route** refuses a connection without a ticket from a signed-in session.

## Password-reset review

Reviewed 2027-01-01 against `core/password_reset.py`.

- **Can one client mail many addresses?** Five requests a minute, so at most five
  accounts a minute. It is not a relay: only an active account with a password is mailed,
  and the caller controls none of the text. Unknown addresses get the same response.
- **Can one address be mailed repeatedly?** It could be. The only limit was per client IP,
  so one client could send 300 emails an hour to one person, and a caller who changed
  address had no limit. The `password_reset_account` cap closes this: three emails per
  account within a link's lifetime (30 minutes by default), from any number of addresses.
  It is a read-then-write count in the cache, not a lock, so parallel requests can each
  pass it and send a few more than three. It bounds sustained mail, not an exact number.
- **Can the cap lock somebody out?** Somebody can use up another person's three emails,
  but each one carries a link that works until it expires or one of the others is used,
  and the window is as long as the links last. Using one sets a new password, which
  cancels the rest; the owner is then no longer locked out, so the cap costs them nothing.

## Recommendation: add no spam tool

- **Honeypot field: no.** It stops bots that fill in every form on a page. These routes are
  a JSON API, and the abuse to expect is a script written for one of them.
- **Proof of work: no, for now.** It raises the cost of bulk anonymous submissions, and
  there is no route that takes one: each route in the table needs a credential, except
  the reads, sign-in and the password-reset request, which the throttles bound. No package
  was evaluated. If a public form is added, run the `dependency` skill on a self-hosted
  candidate then.
- **Third-party CAPTCHA or content scanning: no.** Both send visitor data to another
  company, which a self-hosted product does not do by default. An operator can still add a
  challenge at their own proxy.

## Planned public write surfaces

No milestone has an anonymous form or comment box. The one related plan is ephemeral trial
instances (#1672, milestone 0.6), which would put a provisioning form on our own hosting.
That issue already lists email verification, a challenge and per-address limits as
requirements, and it is not part of the product an operator installs. Look at this page
again when that work starts, or when an `email` or `write` row is added that needs no
credential.
