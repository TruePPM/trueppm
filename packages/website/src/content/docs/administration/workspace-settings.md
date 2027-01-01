---
title: Workspace Settings
description: Configure the TruePPM workspace — general settings, workspace roles, email invites, and groups with project-access cascade.
documentedFor: "0.5"
---


:::note[Added in 0.2 (alpha)]
This page documents functionality added in **TruePPM 0.2**, available since the `0.2.0-alpha.1` pre-release (May 31, 2026). 0.2 is an alpha release; 0.4 shipped as the first beta.
:::

The **workspace** is your TruePPM installation as a whole — the one shared record
that names the deployment, its members, and the defaults every program and project
starts from. This page covers the settings under **Workspace → Settings** that
apply instance-wide and have no dedicated page of their own: General, Members,
Invites, Groups & teams, and Programs, plus the workspace archive/delete actions
(#517/#518/#519, ADR-0087). Reach for it to invite or remove people, set the
workspace-wide defaults programs and projects inherit, or run a full export before
a destructive change. ADR-0087 scoped the original three sections — General,
Members, and Groups & teams — and the settings area has grown since.

**Multi-tenancy** (more than one workspace on one install) is an Enterprise
feature. In the community edition there is exactly one workspace per deployment,
so "the workspace" and "this install" mean the same thing throughout this page.

---

## In-product help

Settings help comes at two altitudes: a link on **every section**, and a **ⓘ** on
individual fields that need it.

### Section help: "Learn more →"

Every section in Workspace, Program, and Project settings ends its description with a
**Learn more →** link to the page documenting that section. It sits at the tail of the
sentence under the section title, opens in a new tab, and — like the field-level ⓘ
below — is **not permission-gated**: someone who cannot change a setting can still read
what it does.

The link is announced to screen readers by section ("Learn more about General, opens in
a new tab"), not as a bare "Learn more", so the several dozen of them stay
distinguishable when tabbing or listing links.

Section help answers *"what is this page and where is it documented"*. Field help,
below, answers *"what are my choices for this input"*. They are complementary, and most
sections carry both.

### Field help: the ⓘ popover

Settings fields that carry jargon, a policy choice, or an inheritance cascade also
carry a contextual-help affordance — a circled **ⓘ** in the field's label row.
Opening it explains the setting in plain language and, where a deeper guide exists,
deep-links to it via **Learn more →**.

The ⓘ *supplements* the always-visible hint beneath each field rather than replacing
it. The hint answers "what does my current pick mean"; the popover answers "what are
all my choices".

Three behaviors are worth knowing:

- **It is a non-modal dialog, not a tooltip.** The panel contains a link, and a link
  inside an `aria-describedby` tooltip cannot be reached, so the affordance is a
  `role="dialog"` with `aria-modal="false"`. Focus moves into the panel on open,
  **Tab** reaches the **Learn more →** link, and **Esc** closes the panel and returns
  focus to the ⓘ. Opened from inside a settings modal, **Esc** peels one layer at a
  time — the popover first, the modal second.
- **There is no permission gate.** The help renders regardless of role, so a member
  with read-only access can understand a setting without the rights to change it.
- **Its screen-reader name is the field.** The trigger announces as "About the
  *&lt;field&gt;* options" rather than as an unlabeled icon button.

On the General page the ⓘ appears on these fields:

| Field | Learn more → |
|---|---|
| Default timezone | [Default timezone](#default-timezone) |
| Fiscal year starts | [Fiscal year start](#fiscal-year-start) |
| Work week | [Working calendars](/administration/working-calendars/) |
| Default project view | This page |
| Iteration terminology | [Methodology preset](/features/methodology-preset/#iteration-terminology) |
| Allow guests | [Sharing & access](/administration/sharing-and-access/) |
| Public sharing | [Sharing & access](/administration/sharing-and-access/) |
| Keep Monte Carlo run history | [Forecast history](/features/monte-carlo/#forecast-history) |
| Run history limit | [Forecast history](/features/monte-carlo/#forecast-history) |
| Run attribution visible to | [Forecast history](/features/monte-carlo/#forecast-history) |
| Near-critical threshold *(ships in 0.5)* | [Why a task is critical](/features/schedule/#why-a-task-is-critical) |
| Story picker shows Ready stories only, by default | [Sprint backlog table](/features/sprint-backlog/#story-picker) |
| Duration change → percent complete | This page |
| Program & project overrides | This page |
| Forecast-history overrides | [Retention](/administration/retention/#forecast-snapshots) |

The same affordance appears throughout the
[program](/administration/program-settings/) and
[project](/administration/project-settings/) settings pages.

---

## Settings in the new layout

:::note[Ships in 0.5]
In the [new layout](/features/interface/#the-new-layout-shell-v2), the default from 0.5, settings will keep every page and every setting it has today and change how they look and behave. The scope switch at the top of the settings navigation gains a **Personal** segment beside Workspace, Program and Project. Form rows keep a 240px label column with a hint and cap the control at 420px, and toggles write their state in words ("Enabled"). A **save bar** appears only while something is unsaved and names the sections that changed; **Cmd/Ctrl+S** saves, and leaving with unsaved changes asks first. In the current release these pages use the existing settings layout.
:::

:::note[Ships in 0.5]
In either shell, the settings navigation will show a short **Common** list and fold the rest
under **Advanced**. See [Common and Advanced settings](/features/interface/#common-and-advanced-settings).
:::

## General (`/settings/general`)

### Fields

| Field | Type | Default | Description |
|---|---|---|---|
| `name` | string | `"TruePPM Workspace"` | Display name shown in the nav header and email footers. |
| `subdomain` | string | `""` | **Read-only via the API.** Reserved for a future hosted edition; self-hosted installs leave this blank. |
| `timezone` | string (IANA) | `"UTC"` | Fallback timezone for a project that sets none of its own. In 0.4 its one effect is anchoring that project's notification quiet-hours window. From 0.5 it will also decide that project's "today", and the current week in the people load view and in cross-project API requests that name none. It is **not** a display timezone. See [Default timezone](#default-timezone). |
| `fiscal_year_start_month` | integer (1–12) | `1` | Fiscal-year start month. Drives quarter labels across the workspace, including the [Schedule timeline](/features/schedule-toolbar/#fiscal-quarters). |
| `fiscal_year_start_day` | integer (1–31) | `1` | Fiscal-year start day, validated against the month (year-agnostic: February caps at 28; 30-day months reject 31). **Carried for the display label only** — quarter boundaries are computed from `fiscal_year_start_month` alone, so a fiscal year set to April 6 still labels Q1 as beginning April 1. See [Settings that are stored but not yet read](#settings-that-are-stored-but-not-yet-read). |
| `fiscal_year_start_display` | string | `"January 1"` | **Read-only.** Human label derived from month + day, e.g. `"April 6"`. |
| `work_week` | array of 7 booleans | Mon–Fri `true`, Sat–Sun `false` | Working-day flags, Monday through Sunday. **Stored and returned, but no scheduling path reads it.** Working days come from the project's effective [working calendar](/administration/working-calendars/), never from this field. See [Settings that are stored but not yet read](#settings-that-are-stored-but-not-yet-read). |
| `default_project_view` | string | `"board"` | Intended as the view tab a project opens on (`"board"`, `"schedule"`, etc.). **Stored and returned, but nothing reads it** — and no *project* setting decides it either: opening a project follows the viewer's own [view focus](/features/view-focus/), and from 0.5 the view they last used there will come first. See [Settings that are stored but not yet read](#settings-that-are-stored-but-not-yet-read). |
| `guest_count` | integer, read-only | — | How many members currently have `guest` status. Ships in 0.5: in the new layout, the default, the **Allow guests** switch will read "Enabled - N guests". |
| `allow_guests` | boolean | `true` | Whether users with `guest` status are meant to be added to projects. It is stored and inherited, but no membership check reads it: turning it off does not stop a guest from being added. This is the **workspace default**; programs and projects inherit it and may override it per scope. See [Sharing & Access Inheritance](/administration/sharing-and-access/). |
| `public_sharing` | boolean | `false` | When `true`, designated read-only views may be shared via link so anyone with the link can view without signing in. This is the **workspace default**; programs and projects inherit it and may override it per scope. See [Sharing & Access Inheritance](/administration/sharing-and-access/). |
| `public_sharing_override_policy` | string | `"suggest"` | Whether downstream scopes may override the workspace sharing values. `"suggest"` (default) lets programs/projects override; `"enforce"` makes the workspace value a hard ceiling. **`enforce` is an Enterprise capability — in the community edition it degrades to `suggest` (no lock).** |
| `sprint_picker_ready_only_default` <br/>*(shipped in 0.4)* | boolean | `true` | Whether the [sprint story picker](/features/sprint-backlog/#story-picker) starts filtered to Definition-of-Ready stories. This is the **workspace default**; programs and projects inherit it and may override it per scope (Shape A: `null` override = inherit). Advisory only — the picker's own "Show all" toggle always reveals a not-ready story, and committing one is never blocked. There is no override policy / enforcement seam for this field. |
| `near_critical_threshold_days` <br/>*(ships in 0.5)* | integer (working days) | `10` | Float, in working days, at or below which a task is shown as near-critical on the driving chain (float 0 is critical). This is the **workspace default**; programs and projects inherit it and may override it per scope (`null` override = inherit). Accepts 1 to 260. Display only: it never moves a date, and there is no enforcement lock. |
| `currency` <br/>*(ships in 0.5)* | string (ISO 4217) | `"USD"` | The one currency every cost amount (resource rates, project budgets, actual cost) is shown in. See [Currency](#currency). |

### Currency

:::note[Ships in 0.5]
The `currency` field ships in 0.5 with the [cost model](/features/cost-model/). The
current release has no currency setting and no cost amounts.
:::

When 0.5 lands, `currency` is the three-letter ISO 4217 code (for example `USD`,
`EUR` or `GBP`) that every cost amount in the workspace is shown in: resource
rates, project budgets, actual cost and earned value. A workspace admin sets it
with `PATCH /api/v1/workspace/`; a Member gets `403`. Every workspace member can
read it, since it is a label rather than a secret.

The API trims and upper-cases the value (`eur` is stored as `EUR`) and rejects
anything that is not exactly three ASCII letters with a `400`. It checks the shape
only, not membership in the ISO list, so a currency newer than this build is
still accepted.

It is a **label, not a converter**. There is no currency conversion: changing it
re-labels every existing amount and converts nothing. Set it before you enter
rates and budgets.

### Default timezone

**Default timezone** is the fallback for a project that sets no timezone of its
own. In 0.4 it has exactly one effect: it decides what wall-clock time a
project's [notification quiet
hours](/features/settings/project-notifications/#quiet-hours) mean. A window of
20:00–07:00 is 20:00–07:00 *here*.

From 0.5 it will also decide which date is "today":

- **For a project with no timezone of its own**, in every value measured from today:
  the default data date the schedule and Monte Carlo floor remaining work at, overdue
  and due-today counts, SPI, sprint days remaining, burndown days, the standup's
  window and the date of a time entry that an API call creates without one.
- **For views that span projects**, where no single project's clock applies: which
  week the people load view opens on, and which week an API request for the weekly
  timesheet or the timesheet review returns when it names none. A project's own
  timezone will not change these.

In 0.4 those values use the server's date, which is UTC in the shipped chart.

The web app is different: its time-entry forms fill in your browser's date, and its
weekly timesheet and timesheet review open on your browser's current week. Neither
timezone setting changes that.

The chain resolves top-down and stops at the first usable value:

1. the project's own **Timezone** (Project → Settings → General), when it sets one;
2. this workspace default;
3. the server's Django `TIME_ZONE`;
4. UTC.

An unparseable value at any tier falls through to the next one rather than
resetting the window to UTC. From 0.4 the API also rejects a non-IANA `timezone`
with a `400` instead of storing it, so a value that saves is a value that works —
`"Asia/Tokyo"` is accepted, `"Pacific Time"` is not.

Any workspace member can read this value (`GET /api/v1/workspace/` is open to
members; only writes need Admin). But knowing the workspace default does not tell
you which tier actually won for a given project — a project and a workspace set
to the same zone look identical from outside. So the per-project
notification-preferences response reports the resolved answer directly:
`quiet_hours_timezone` (the IANA name in force) and `quiet_hours_timezone_source`
(`project`, `workspace`, `server`, or `fallback`). In normal operation only the
first two occur — `server` means no workspace row exists yet, and `fallback` means
no tier was usable at all.

**This is not a display timezone.** Timestamps in the app are always re-clocked
into each viewer's own [personal
timezone](/features/timezone-and-date-format/#timezone), and no timezone setting
ever shifts a task's stored calendar dates.

### Settings that are stored but not yet read

Three fields on this page save, round-trip on reload, and are returned by the API —
and **nothing in the product consumes them**. They are listed here rather than hidden
because the control is live: changing one produces a saved value and no behavior
change, with nothing to tell you which of the two happened.

| Field | What it does today | What would make it real |
|---|---|---|
| `work_week` | Nothing. Every schedule's working days come from the project's effective [working calendar](/administration/working-calendars/) (`Calendar.working_days`), resolved workspace → program → project. A workspace on a Sunday–Thursday week that sets this field still gets Monday–Friday schedules. **Set working days on a calendar instead** — that path works today. | [#75](https://gitlab.com/trueppm/trueppm/-/issues/75) — workspace-level working-week defaults feeding calendar resolution (milestone 0.8) |
| `default_project_view` | Nothing, and the project's `default_view` is [a hint only](/administration/project-settings/#general). Opening a project follows the viewer: their [view focus](/features/view-focus/), and from 0.5 the view they last used there will come first, so two people opening the same project can land in different places no matter what either setting says. | [#3234](https://gitlab.com/trueppm/trueppm/-/issues/3234) tracks this field |
| `fiscal_year_start_day` | Contributes to the `fiscal_year_start_display` label only. Quarter boundaries on the [Schedule timeline](/features/schedule-toolbar/#fiscal-quarters) derive from `fiscal_year_start_month` alone. A UK operator setting **April 6** sees "April 6" confirmed here and Q1 drawn from **April 1**. | [#3234](https://gitlab.com/trueppm/trueppm/-/issues/3234) — day-precision fiscal quarters |

`fiscal_year_start_month` is **not** in this list: it is fully wired and does drive
quarter labels everywhere they appear.

### Access

- **Any active workspace member** can `GET /api/v1/workspace/`.
- **Workspace Admin or Owner** is required to `PATCH /api/v1/workspace/`.

The workspace row is created lazily on first access — no seed migration is needed
on a fresh installation.

### Fiscal year start

The **Fiscal year starts** control offers four quick presets (Jan 1, Apr 1,
Jul 1, Oct 1) plus a **Custom…** option that opens a month + day picker for
arbitrary starts such as the UK tax year (April 6). The value is year-agnostic —
it stores only month and day — so the day is validated against the month
(February is capped at 28; 30-day months reject 31), enforced server-side on
`PATCH`.

This anchor controls how quarters are labeled across the workspace. On the
Schedule timeline a fiscal year that starts in April shows Q1 = Apr–Jun, labeled
`Q1 FY27` (fiscal years are named by the calendar year in which they end). See
[Fiscal quarters](/features/schedule-toolbar/#fiscal-quarters).

> **Upgrade note.** This setting replaced the earlier free-text
> `fiscal_year_start` string. The upgrade migration parses existing values
> (`"January 1"`, `"April"`, `"4/1"`, …) into the structured month/day pair;
> anything unrecognized falls back to January 1 and is logged.

### Workspace logo

:::note[Added in 0.3]
The Workspace logo control was added in 0.3, available since the
`0.3.0-alpha.1` pre-release (Jun 28, 2026).
:::

The **Workspace logo** control lets an Owner or Admin upload a square logo
that surfaces in the top bar beside the workspace name. When no logo is set, the
top bar falls back to a letter-mark derived from the workspace name.

- **Formats:** PNG or WebP only. SVG is rejected — an SVG can carry embedded
  script, so accepting one would open a stored-XSS vector.
- **Size:** 2 MB maximum. Larger files return `HTTP 413`.
- **Dimensions:** at least 256×256 is recommended. The browser warns below that
  size but still allows the upload; the server does not enforce a minimum.
- **Validation:** the server identifies the image by its **magic bytes**, not the
  declared `Content-Type`, so a mislabeled or disguised file is rejected with
  `HTTP 415`.
- **Metadata (0.5):** the logo will be stored
  [without location or camera metadata](/administration/attachment-policy/#image-metadata).
  An incomplete or damaged image will return `HTTP 400`.

The logo is served from a **public** endpoint (`GET /api/v1/workspace/logo/`)
with `X-Content-Type-Options: nosniff` and `Content-Disposition: inline` — branding
is non-sensitive, and a public URL keeps it usable in an `<img>` tag without
attaching a bearer token. Replacing the logo deletes the previous blob; **Remove**
(`DELETE /api/v1/workspace/logo/`) clears it and restores the letter-mark.

| Method | Path | Access | Description |
|---|---|---|---|
| `GET` | `/api/v1/workspace/logo/` | Public | Serve the current logo (`404` when unset). |
| `POST` | `/api/v1/workspace/logo/` | Admin+ | Upload/replace the logo (multipart `file`). |
| `DELETE` | `/api/v1/workspace/logo/` | Admin+ | Clear the logo. |

The General settings response exposes `logo_url` (a cache-busting public URL) or
`null` when no logo is set.

---

## Members (`/settings/members`)

### Workspace role model

Workspace roles are **separate from per-project roles** and use a coarser
three-level hierarchy:

| Role | Ordinal | Description |
|---|---|---|
| **Member** | 100 | Default for all workspace users. Can read workspace-level data and access projects they are invited to. |
| **Admin** | 300 | Can manage members (invite, change roles, deactivate), manage groups, and edit workspace-level settings. |
| **Owner** | 400 | Same capabilities as Admin. At least one Owner must exist at all times (last-Owner guard). |

You can change a member's role only when their current role is strictly below your
own, and only to a role strictly below your own; your own row is the exception to the
first rule, so you can step down. On the Members page, a member at or above your role
shows a disabled role picker.

These role ordinals are distinct from the five project-scoped roles
(Project Admin / Project Manager / Resource Manager / Team Member / Viewer — see [Roles and Permissions](/administration/rbac/)).
A workspace Member may hold any project role; a workspace Admin is not
automatically an admin on any project.

### Member status

`status` is orthogonal to role — it tracks account lifecycle, not permission tier:

| Status | Meaning |
|---|---|
| `active` | Normal — the user can authenticate and access their projects. |
| `guest` | External collaborator. The `allow_guests` setting records whether guests are meant to be added to projects, but no membership check reads it: turning it off does not stop a guest from being added. |
| `deactivated` | The user's Django account is disabled (`is_active=false`) and they cannot authenticate. Deactivation does **not** delete the user or their data. |

Deactivating a user sets `auth.User.is_active = false` atomically inside the same
database transaction — the user is immediately locked out of authentication. To
restore access, set their status back to `active`.

#### Off-boarding also revokes long-lived credentials

Deactivating a member — and removing one, which is a deactivation here — also, in
the same transaction:

- **revokes every personal access token they own**, so a script still holding one
  starts failing with `401` on its next request; and
- **signs out every device**, by blacklisting all of their outstanding refresh
  tokens; and
- **revokes every workspace invitation they sent** that has not yet been accepted.
  Demoting a member also revokes the pending invitations that member sent at a role
  at or above their new role (everything, if they drop below Admin), and an
  invitation can only be accepted or re-sent while its sender is still an active
  member whose role is above the invited role.

Without this, disabling the account would terminate only the session and JWT
path. A personal access token is a separate, long-lived bearer of the same
authority, and one minted without an expiry never retires on its own — so an
off-boarded member would keep full API access at their pre-departure permissions
indefinitely.

Revocation is **durable**: setting the member back to `active` restores their
login but does not un-revoke their tokens. A returning member creates new ones.

Project- and program-scoped API tokens are org assets rather than personal
credentials. They are neither revoked nor rejected, and keep authenticating even
when the member who minted them is deactivated — a token's authority comes from
its own project or program scope, not from that person's account, so off-boarding
one person never breaks a team's CI integration.

:::note[Ships in 0.5]
From 0.5 there will be an exception. A project or program token with the
[`api:read`](/api/reference/authentication/#read-only-project-and-program-tokens-apiread)
or `webhooks:manage` scope acts as the person who minted it. It will stop working when
that account is deactivated or deleted.

Deactivating the minter will suspend an `api:read` token (`401`), not revoke it:
reactivating the account will restore it. To end it for good, revoke it where it was
minted.
:::

A program-scoped token's reach
over a specific project is bounded by its minter's project membership, as
described in [Upgrading](/getting-started/upgrade/#program-exports-and-program-and-project-webhooks-honor-project-membership):
its two write endpoints (task-sync and acceptance-results) accept writes only
while the minter holds a live membership on that project. Deactivating the
minter's account does not revoke that membership, so a program token's write
access is unaffected by off-boarding on its own — it changes only if the
minter's membership on that project is separately removed. That bound also
requires the minter's role on the project to be Member or above, not merely
live — a minter who is a live member but Viewer-only cannot write through
either endpoint, and demoting a minter below Member has the same effect on
the next request as removing them.

:::note[Ships in 0.5]
A program-scoped token's reach is also bounded by its minter's membership in the
**program**: once the minter is removed from the program, or demoted to Viewer
there, the token stops writing on the next request even if they remain a Member or
above on the project. Deactivating an account does not remove program membership,
so this applies only when the membership itself is removed or demoted.
:::

A project-scoped token's reach is different: it is bound to exactly one
project by its own FK, so there is no cross-project membership to bound.
It has its own request-time check on the
minter's *last recorded role* on that project — Member or above, whether or
not the minter is still a member. A minter demoted to Viewer loses write
authority on the token's very next request, the same way the program-scoped
case does. Deactivating the minter's account on its own does not trigger
this: deactivation does not remove their project membership, so a
sufficiently-roled minter's token is unaffected by their own off-boarding,
matching the guarantee above. A minter *removed* from the project while still
Member or above also keeps a working token — that is the org-asset guarantee.
But a minter demoted below Member and then removed (including by removing
themselves) stays refused: leaving the project cannot undo a demotion. The
survives-off-boarding guarantee covers a removal in good standing, never a
demotion.

Deleting the minter's account outright is different, and is not changed by
this: a project- or program-scoped token whose minter's account has been
deleted is already refused on both write endpoints, because the token is left
with no user to act as. Deactivate rather than delete a member whose tokens
should keep working.

#### Off-boarding also stops outbound mail

Deactivation closes the ways a member can *reach in*. TruePPM also stops the ways
it reaches *out* to them, which are not credential-gated and would otherwise
continue on a schedule of their own:

- **Neither [weekly digest](/features/notifications/#the-weekly-digests-and-their-schedule) is sent to a deactivated
  member**, even though their project and program memberships stay live — the
  program-health digest names each program it lists and the project driving it
  (see the digest page for exactly what a line carries), so a digest that outlived an off-boarding would keep
  delivering program state to a former colleague's inbox every week.
- **Notification email already queued for them is dropped rather than delivered.**
  A mention or stale-task nudge sitting in the outbox when the account is
  deactivated is retired without being sent. This is not recorded as a mail
  failure and does not show up on the
  [System Health](/administration/system-health/) email card.
- **The "your workspace export is ready" notice is not sent to a deactivated
  member.** A [full-workspace export](#export-all-data) they
  requested before off-boarding still finishes and is still downloadable by an
  Owner, but the completion email is suppressed — that notice announces the
  availability of a complete copy of the workspace's data, so it must not land in
  a former member's inbox. As above, the suppression is not counted as a mail
  failure, and the export job itself still completes normally.

The in-app inbox rows themselves are kept. Deactivation already makes them
unreachable — there is no credential left that can open the inbox — and keeping
them means a member who is reinstated finds their history intact. A retired
outbound email is not re-sent on reinstatement.

### Last-Owner guard

The workspace must always have at least one user with the Owner role. Attempting
to demote, deactivate, or remove the last Owner returns `HTTP 400`:

```json
{"detail": "Cannot demote the last Owner of the workspace."}
```

### Display-only fields (`sso`, `two_fa`)

Member list responses include `sso: false` and `two_fa: false` in the community
edition. These fields report *governed* SSO and two-factor **enforcement** —
whether a member is provisioned and policy-controlled from a directory of record
— which is an Enterprise feature; the fields are placeholders and carry no
functional meaning in OSS.

They do **not** describe basic login federation. Pointing TruePPM at your own
identity provider so your team logs in via OIDC / OAuth2 shipped in the OSS core in
0.4 — that is login-only federation, not directory governance. For the full
carve-out (log in via your own IdP → OSS; provision/deprovision/govern from a
directory → Enterprise) and a dated comparison against the open-core competition,
see [SSO Is Not an Enterprise Feature](/overview/sso-is-not-enterprise/).

### Availability baseline

:::note[Ships in 0.5]
Each member row carries an **availability** chip (for example `80%`) under the role
selector. It is the share of full time that person is available, before any project
allocates them: a part-time contract is 60%, parental leave 40%, and the default is
100%. Click the chip to open the editor, set a whole number from 0 to 100, optionally
bound it with **Effective from** and **Effective to** dates (leave both empty to apply
indefinitely), and add a note. **Workspace Admin+** can edit it; the end date must be
on or after the start date.

0.4 exposes the baseline only through `PATCH /api/v1/workspace/members/{user_id}/`;
there is no chip or editor in the members list yet.
:::

The baseline is stored and returned by `GET` and `PATCH /api/v1/workspace/members/{user_id}/`
as `availability_percent`, `availability_effective_from`, `availability_effective_to` and
`availability_notes`.

:::note[Ships in 0.5]
In 0.4 nothing reads the baseline. From 0.5 it will cap what a person can be allocated:
load, over-allocation warnings and sprint capacity will measure against the baseline on
the days it covers, wherever it is lower than the person's capacity from the
Directory or the project roster. The lower capacity, and the dates it applies, will be visible
on a project to its **Schedulers and above**; Viewers and Members will see it only for
themselves. The note stays with workspace admins and the member. See
[Workspace availability](/features/resources/#workspace-availability).
:::

### Export members as CSV

The Members page provides an **Export CSV** action that downloads the member
list as a CSV file. The export is generated entirely in the browser — it
requires no server endpoint and never leaves the client until you save it.

- The file is named `trueppm-workspace-members.csv`.
- Columns are **Name**, **Email**, **Role**, **Status**, and **Groups** (a
  member's groups are joined into one semicolon-separated cell).
- The export reflects the **currently visible rows** — if a search term or role
  filter is active, only the matching members are exported. Clear the filters to
  export the full roster.

This feature was added in 0.3.

### Access

- **Workspace Admin+** can list all members and perform role/status changes.
- **Non-admin members** see only their own membership row.
- A user cannot assign a role above their own (`HTTP 403` if attempted).

---

## Reporting lines

:::note[Ships in 0.5]
Reporting lines will arrive in 0.5 as an API; the current release has no manager for anyone and no timesheet review.
:::

A reporting line sets one person's **direct manager**, who reviews that person's [timesheet](/features/timesheet/#submitting-your-week). Setting a manager gives that person authority to approve or return someone's time, so only a workspace **Admin** or **Owner** can read or change reporting lines, and every change is recorded with who made it and what it replaced.

- `GET /api/v1/reporting-lines/` lists every line; `GET /api/v1/reporting-lines/{user_id}/` reads one.
- `PUT /api/v1/reporting-lines/{user_id}/` with `{"manager": <user id>}` sets or changes a manager; `DELETE` clears it.
- A person cannot be their own manager, and a change that would make a loop (two people managing each other, or a longer chain that leads back to the person) is refused with `400`.
- API tokens are refused on these routes, an admin's included: a person sets reporting lines.

Each person has at most one manager, and review is one level: there is no chain, delegate, or escalation. When a manager changes, weeks already submitted go to the new manager, and the previous manager loses access immediately.

## Invites (`/settings/members` → invite flow)

Workspace Admins send email invitations to bring new users into the workspace.

### How invites work

1. An Admin `POST`s to `/api/v1/workspace/invites/` with `{email, role}`.
2. The API creates a pending invite row and sets `email_pending=true`. The
   **raw token is emailed** to the recipient, never stored in the database
   (only its SHA-256 hash is persisted).
3. The `drain_invite_emails` task sends the email. The create starts it as soon
   as the invite commits, so the email normally leaves within seconds; the
   30-second Celery Beat run catches anything that start missed. Email
   delivery failures are retried up to 3 times; at exhaustion the invite is
   marked `failed`, and an admin can re-send it (see [Resend an invite](#resend-an-invite))
   without revoking and re-creating it.
4. The recipient clicks the link to reach the accept flow. They `POST` to
   `/api/v1/workspace/invites/accept/` with `{token, username, password}`.
   This endpoint:
   - is **publicly accessible** (no session required),
   - hashes the submitted token and looks up a non-expired pending invite,
   - re-checks that the invite's sender is still an active workspace Admin or
     Owner, and refuses it with the same generic error otherwise,
   - provisions a new `User` account **or** links the invite to the existing
     account whose email matches (case-insensitive). If **more than one**
     account shares that email the invite is refused (`400`, "More than one
     account uses this invitation's email address…") and stays pending, rather
     than granting the role to an arbitrary one of them. An admin must resolve
     the duplicate accounts first,

     :::note[Ships in 0.5]
     The refusal on a duplicate email ships in 0.5. The current release links
     the invite to the first matching account instead of refusing it.
     :::

   - creates a `WorkspaceMembership` at the invited role,
   - marks the invite `accepted`, stamping `accepted_at` and the accepting user.
5. Error responses are **generic** ("invalid or expired token") to prevent
   token enumeration.

A member who will sign in via [Single sign-on](/administration/single-sign-on/)
still has to complete step 4 — accepting the invite is what provisions the
`User` row SSO matches against **by email**, so it cannot be skipped even
though the username/password it sets will typically never be used again once
SSO takes over. This does not hold for an invitee at the **Owner** or **Admin** role:
SSO refuses to link those accounts by email, so they keep the invite password until an
operator adds their link. Another exception is **auto-create members**, which provisions the
account directly on first SSO sign-in with no invite at all — see [How users
sign in](/administration/single-sign-on/#how-users-sign-in).

### Inviting several people, and the shareable invite link

:::note[Ships in 0.5]
Bulk invites, the shareable link, and the "Invite your team" step of first-run
setup ship in 0.5. The current release invites one address at a time.
:::

First-run setup's last step, **Invite your team**, takes several email and role
rows at once and sends them when you open your workspace. You can skip it; setup
finishes with no invites. The rows offer the workspace roles: Member, and Admin
for the Owner only, because an Admin cannot invite someone at their own role.
Project roles are set per project.

The same step can create a **shareable invite link** to paste into a chat. The
link is deliberately limited:

- Opening it does not create an account. The visitor types an email address and
  receives an ordinary emailed invite at **Member**, so every account is still
  created from an invite email sent to the address it belongs to.
- It lasts 7 days and yields at most 50 invites. Creating a new link turns the
  old one off; Admins can also revoke it with `DELETE /api/v1/workspace/invite-link/`.
- It stops working when the Admin who created it is deactivated or demoted, and
  a credential security sweep revokes it along with that Admin's invites.
- The response is the same, and the server does the same database work, whether or
  not the address already has an account or a pending invite. This evens out
  response time but does not make it constant.
- The token sits after `#` in the URL, so it is never sent to your server or
  written to its access logs. The join page removes it from the address bar and
  the browser history as soon as it has read it.

### Resuming first-run setup

:::note[Ships in 0.5]
Ships in 0.5 with first-run setup.
:::

If an Admin chose **Set up later**, **Settings → General** shows a **Resume
setup** card that reopens setup where it stopped. Finished setup cannot be reopened.

The steps themselves are described in
[First-run setup](/getting-started/first-run-setup/).

### First-run setup on an upgraded install

:::note[Ships in 0.5]
Ships in 0.5 with first-run setup.
:::

The 0.5 upgrade will decide once, while it migrates, whether an existing install
is already set up:

- An install that holds **any project or program** (trashed ones do not count)
  will be marked as having completed setup, so no Admin is routed into setup on
  an install that is already in use.
- An **empty** install will be left pending, so its first Admin to sign in after
  the upgrade will see setup, as on a fresh install.

A **factory reset** will re-arm setup: the next Admin to sign in will see it
again from step 1. Loading a sample project with `load_sample_project` will mark
setup completed, which is what the demo stack relies on.

### Reading the invite history

`GET /api/v1/workspace/invites/` defaults to `?status=pending` — the working set
the Members page shows. Pass a terminal status (`accepted`, `revoked`, `expired`,
`failed`) or `status=all` to read the history, including rows the default hides.
Every row carries `accepted_at` and `accepted_by` (initials), both `null` unless
the invite was actually taken up.

Each of the three invite transitions also writes an
[audit-log](/administration/audit-log/) entry — `invite_sent`, `invite_accepted`,
`invite_revoked`. `invite_accepted` is the one that records **who sent the
invite**: because the accept endpoint is unauthenticated, the `member_added` row
written at the same moment has the *invitee* as its actor and cannot answer that.

### Token security

- Tokens are generated with `secrets.token_urlsafe(32)` (256 bits of entropy).
- Only the SHA-256 hash is stored permanently.
- The raw token is held transiently in `email_token` until the drain sends the
  email, then cleared — a database snapshot taken after delivery contains only
  the hash.
- The accept endpoint is rate-limited to **20 requests/minute** per IP address.

### Invite TTL and statuses

Invites expire **7 days** after creation. Statuses:

| Status | Meaning |
|---|---|
| `pending` | Awaiting acceptance (or email delivery). |
| `accepted` | Accepted; membership created. |
| `revoked` | Canceled by an Admin before acceptance, or revoked automatically because its sender was off-boarded, reset their password, was demoted below Admin, or was swept by `revoke_api_tokens`. |
| `expired` | TTL elapsed without acceptance. |
| `failed` | Email delivery failed after all retries. Can be re-sent. |

Accepted, revoked, and expired invites older than 30 days are purged by a nightly
`purge_stale_invites` Beat task.

### Resend an invite

A `pending` or `failed` invite can be re-sent without revoking and re-creating
it. The Members page offers a per-row **Resend** action and a **Resend all**
button that re-queues every outstanding invite in one request. This was added in 0.3.

Resending **re-issues the token**: a fresh raw token is generated and emailed, so
any earlier link the recipient still holds stops working. The invite's 7-day TTL
is reset from the resend, and the email re-enters the same outbox drain described
above. A resend on an invite whose email is still in flight is an idempotent
no-op — it will not send twice.

| Method | Path | Access | Description |
|---|---|---|---|
| `POST` | `/api/v1/workspace/invites/{id}/resend/` | Admin+ | Re-issue and re-queue one invite. Returns `202 {"queued": true}`. |
| `POST` | `/api/v1/workspace/invites/resend-all/` | Admin+ | Re-queue every `pending`/`failed` invite. Returns `202 {"requeued": <count>}`. |

A resend of an invite whose sender no longer holds a role above the invited
role (or is no longer an active workspace Admin) is refused with `HTTP 409` (revoke it and send a new invite instead); "Resend all"
skips such invites. Resending a `failed` invite whose address already has another
`pending` invite (one sent after it failed) is also refused with `HTTP 409`, since it
would leave two pending invites for one address; resend the pending one instead, and
"Resend all" skips the failed one. Only `pending` and `failed` invites are resendable — resending an `accepted`,
`revoked`, or `expired` invite returns `HTTP 409`. The per-invite endpoint is
rate-limited to **5 requests/minute**; the bulk endpoint bundles every invite
into a single throttle bucket so it cannot be used to flood recipients with email.

### Email transport

Invite emails use the **same SMTP outbox** as notification emails. SMTP must be
configured for invites to be delivered. See [Outbound Email (SMTP)](/administration/email/)
for transport configuration.

---

## Groups & teams (`/settings/groups`)

Groups let workspace Admins grant multiple users access to multiple projects in
one operation. A group has a name, an optional description, an optional lead, and
a list of members.

### Managing a group

Each group card has a **Manage** button that opens a management panel (a side
drawer on desktop, a bottom sheet on mobile). From there an Admin can:

- **Add or remove members** — pick any workspace member from the searchable list;
  removing a member revokes the access the group conferred on them.
- **Grant or revoke project access** — pick a project, choose the role to confer
  (Viewer, Team Member, Resource Manager, or Project Manager), and grant it; each
  grant shows its conferred role and can be revoked.

Every change takes effect immediately (there is no separate save step) and runs
the project-access cascade described below. Directory (LDAP/AD) sync of group
membership is a TruePPM Enterprise capability.

### Project access cascade

Linking a group to a project (via `POST /api/v1/workspace/groups/{id}/projects/`)
confers a **project role** on every current group member. This reconciliation
(`reconcile_group_access`) runs **synchronously** in the request transaction and
creates or updates `ProjectMembership` rows for all affected (member × project)
pairs. Board-presence events are broadcast to affected project WebSocket consumers
after the transaction commits.

The same reconciliation runs when:
- a member is **added to** or **removed from** the group,
- the **conferred role** for a project link is changed,
- the group is **deleted** (all group-conferred memberships are removed).

### Direct grant wins

Group-conferred memberships are tagged internally (`source_group`). If a user
already has a **direct** `ProjectMembership` on a project (one not sourced from a
group), that direct grant is never overwritten or revoked by group reconciliation.
Group membership is additive: it only removes the rows it created.

### Owner cap

A group can never confer the **Owner** project role. The conferred role is
validated to reject `Owner` at write time. This preserves the project last-Owner
guard — ownership must always be explicitly granted to an individual.

### Workspace Admins can grant themselves project access

A workspace **Admin** has no implicit access to a project's content: reading a
project still requires a project membership. But group management is a workspace
Admin action, and it is not scoped to projects the Admin belongs to. An Admin can
add themselves to a group, then link that group to **any** project with a
conferred role up to **Admin**. The cascade then gives them that project role
without the project Owner's consent. Treat the workspace **Admin** role as
*effective project Admin on every project*, and grant it accordingly. The
[Owner cap](#owner-cap) is the only ceiling: a group can never confer Owner.

The group link records the Admin who created it, and the resulting memberships
are tagged with their source group, so an auditor can trace the grant.

### Group endpoints

| Method | Path | Access | Description |
|---|---|---|---|
| `GET` | `/api/v1/workspace/groups/` | Any member | List all groups. |
| `POST` | `/api/v1/workspace/groups/` | Admin+ | Create a group. |
| `GET` | `/api/v1/workspace/groups/{id}/` | Any member | Retrieve a group. |
| `PATCH` | `/api/v1/workspace/groups/{id}/` | Admin+ | Update name, description, or lead. |
| `DELETE` | `/api/v1/workspace/groups/{id}/` | Admin+ | Delete group (removes group-conferred memberships). |
| `POST` | `/api/v1/workspace/groups/{id}/members/` | Admin+ | Add a member (triggers cascade). |
| `DELETE` | `/api/v1/workspace/groups/{id}/members/{user_id}/` | Admin+ | Remove a member (triggers cascade). |
| `POST` | `/api/v1/workspace/groups/{id}/projects/` | Admin+ | Link the group to a project with a conferred role (triggers cascade). |
| `DELETE` | `/api/v1/workspace/groups/{id}/projects/{project_id}/` | Admin+ | Unlink the group from a project (removes group-conferred memberships). |

## Programs (`/settings/programs`)

The **Programs** section is a bulk-edit matrix over every program in the workspace.
It is the workspace-scoped counterpart of the program's own **Projects → bulk-edit**
surface: instead of editing one program at a time, an admin sets a single field across
a selection of programs in one atomic call.

### How it works

1. Check the programs you want to change (or **select all**).
2. Pick **one** field to set:
   - **Methodology** — the default delivery model new projects in each program inherit.
     Under a workspace `inherit` methodology lock this column is read-only (display-only),
     and its header says so: **Methodology · read-only**.
   - **Iteration label** — the program's iteration-container label; **Reset to inherited**
     clears the override so the program inherits the workspace default again.
   - **Slip propagation** — what each program does when a cross-project dependency slips:
     **No action**, **Warn only**, or **Block new links**. See
     [Program risk policy](/features/settings/program-risk-policy/).
   - **Slip threshold** — how many days behind its baseline a predecessor must be to
     count as slipping (1–30 days).
3. Apply. The change is **all-or-nothing** across the selected rows and bumps each
   program's `server_version`. A selection can touch at most **200** programs per call.

Inherited values are shown distinctly from explicit overrides. Methodology and the two
risk-policy fields are always-set columns (no "inherit" state).

### Access

- **Any active workspace member** can read the program list (the matrix is visible
  read-only, without the edit action bar).
- **Workspace Admin or Owner** is required to apply a bulk change.

### Endpoints

| Method | Path | Access | Description |
|---|---|---|---|
| `GET` | `/api/v1/programs/` | Any member | List programs (the matrix reads `methodology`, `iteration_label`, `risk_slip_propagation`, and `risk_escalation_days`). |
| `POST` | `/api/v1/programs/bulk-fields/` | Admin+ | Set one field across the selected programs in one atomic call. |

## Demo data (`/settings/demo-data`)

The **Demo data** page (Settings → System → Demo data) lists every sample
program bundled with this instance — the same catalog the **Load demo
data** picker on the Programs page offers — with, for each one, its entity
counts (projects / tasks / resources), file size, and a SHA-256 of the exact
bytes the download serves. A **Download** button lets you read the raw JSON
fixture before trusting it, and a **Load** button builds the sample program
in one click, same as the Programs-page picker. See
[Sample projects & JSON import/export](/getting-started/sample-projects/) for
what each bundled sample contains and the full load/import/export walkthrough,
and [Inspect before you import](/getting-started/try-it/#inspect-before-you-import)
for verifying a download's hash from the command line.

Two of the bundled programs build their data procedurally in Python rather
than from a file — the page says so explicitly rather than letting a reader
believe they have audited every sample once they have checked the
downloadable ones.

### Not admin-gated — on purpose

Unlike every other page under Workspace → Settings, Demo data carries **no**
workspace-admin requirement — any authenticated user can open it, and any
authenticated user can already call the underlying load endpoint (they become
the new program's owner). The reasoning: this page only ever discloses
**public, Apache-2.0-licensed files already committed to the OSS repository**,
so gating the page would block a non-admin from following the demo loader's
own **Inspect files ↗** link — a link any authenticated user can already
see — into a page they suddenly cannot open. The mutation this page exposes
(loading a sample) is gated the same way it always was: by the API's own rate
limit, not by a role check on this page.

### Endpoints

| Method | Path | Access | Notes |
|---|---|---|---|
| `GET` | `/api/v1/programs/samples/` | Any authenticated user | The catalog: key, title, description, size, SHA-256, and entity counts per bundled sample. |
| `GET` | `/api/v1/programs/samples/{key}/download/` | Any authenticated user | The exact bytes of one fixture, rate-limited per account. |
| `POST` | `/api/v1/programs/load-sample/` | Any authenticated user | Builds the sample program; the caller becomes its owner. Rate-limited (six loads per minute per account). |

## Archive / Delete

The **Archive / Delete** section holds the workspace-wide actions that cannot be undone.
Each requires an explicit confirmation before it runs.

### Access

**Owner only.** Export all data, Transfer ownership, and Delete workspace all require
the **workspace Owner** role — the same 400-ordinal role as everywhere else on this
page, one band above Admin. A workspace Admin who is not the Owner can open the
section and read it but cannot act: the three controls are shown disabled, each with
the note "Requires the workspace Owner role." The server enforces the same boundary
independently, so the disabled state is a UI affordance rather than the security check.

### Export all data

Builds a full archive (JSON plus attachments) of everything in the workspace — members,
groups, programs, projects, tasks, baselines, and history. The export runs in the
background and TruePPM emails a download link when it is ready; the link expires after a
few days. Take an export before either of the destructive actions below. See
[Data export](/administration/data-export/).

:::note[Ships in 0.5]
From 0.5, a workspace export, ownership transfer, invite, member role change and group
change will all require a signed-in session: an API token (including an Owner's personal
access token) will be refused with `403`. A leaked token then cannot exfiltrate the whole
workspace or mint access that revoking it would not undo. Automating workspace backups
with a token will not be supported; use the database backup path in
[backup and restore](/administration/backup-restore/) for scheduled backups.

In 0.4, a token is accepted on all of these routes.
:::

The archive leaves out credentials (API tokens, integration credentials, webhook
secrets, invite tokens) and one piece of task content: the **free-text blocker
reason**. That text is readable in the app only by the task's assignee or someone
@-mentioned on it, not by a workspace Admin or Owner, so `projects/tasks.json`
and `history/tasks.json` omit the `blocked_reason` column for every task. Each
blocked task's type, age, "waiting on" link, and who flagged it are still
included, so the archive still shows which tasks were blocked. This is stricter
than a [project or program export](/administration/data-export/), which includes
the reason when the person exporting may read it.

### Transfer ownership

Hands workspace ownership to another **active** member. The transfer demotes you to
Admin in the same operation, so it is not a way to add a second Owner — a workspace has
exactly one. Only an active member can receive ownership; invited-but-unaccepted users
do not appear in the picker. See [Roles & permissions](/administration/rbac/).

### Delete workspace

Permanently deletes the workspace and **all** of its data: every program, project, task,
baseline, group, and member. This cannot be undone, and every member loses access
immediately. Confirmation requires typing the workspace name exactly.

This is not the same as deleting a project. A deleted *project* passes through
[Trash](/administration/retention/#trashed-projects-are-hard-deleted-after-the-window)
and can be restored inside the retention window; a deleted *workspace* does not.
