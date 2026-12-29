# ADR-1768: Signal-only notification default for new non-admin accounts

## Status

Accepted. Issue #1137.

## Context

A notification default was resolved in two places: seeding
(`get_or_create_default_preferences`, lazy, on first visit to the settings page) and
the delivery fallback for a cell with no stored row. Changing only the first would
leave a new contributor on the noisy defaults until they opened settings.

The maintainer decided the quiet default applies to new non-admin accounts only.
Existing users, including those with no stored rows, must see no change.

## Decision

1. `UserNotificationSettings.signal_only_default` (default false) is written when a
   person's account is created. No marker means the full defaults, so no backfill and
   no change for existing accounts.
2. `services.default_enabled(event_type, channel, quiet=...)` is the only resolution
   of a missing cell. Seeding, the event fan-outs, the stale-task sweep, the amend
   notice and the signal-only preset all use it.
3. `services.quiet_default_user_ids` applies the marker only while the user is not an
   admin (superuser, Admin+ on a live project, or workspace Admin+), the population
   `can_access_admin_settings` describes. The role is read when resolving.
4. Creation paths call `services.apply_new_account_defaults` explicitly.

| Path | Starts quiet |
|---|---|
| Invitation accept, including invite links | yes (not when linking an existing account) |
| First SSO login that creates the account | yes (not when linking) |
| Django admin "add user" | yes |
| `createsuperuser`, `create_admin` | no, operator accounts |
| Seed import, sample and demo loaders, CI fixtures | no, personas show the full product |
| Extension provisioning (for example SCIM) | only if it calls `apply_new_account_defaults` |

A signal on the user model was rejected: it cannot tell a person from a seeded
persona, and a missed path under an explicit call fails to the previous behavior.

## Consequences

- Promotion to admin restores the full defaults for cells with no stored row. Stored
  rows are the user's and are never rewritten by a role change. The settings page
  stores every cell on first visit, so a user promoted afterwards keeps what it showed.
- Choosing a preset also sets the marker, so event types added later follow it.
- Mention in-app rows are gated by the project matrix, not the account matrix, so
  quiet accounts still receive them. This ADR does not change that; the signal-only
  profile's account mention in-app cells read on so the settings page agrees.
- Each event fan-out runs one more query.
