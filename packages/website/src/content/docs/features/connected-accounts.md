---
title: Connected Accounts & Git-Aware Links
description: Connect your own GitLab, GitHub, or generic Git account to track live MR, PR, and issue status on TruePPM tasks — and preview Google Drive, Dropbox, Box, and OneDrive file links inline, no account needed.
documentedFor: "0.5"
---

:::note[Ships in 0.5]
The `TRUEPPM_EGRESS_ALLOWLISTED_HOSTS_INTEGRATIONS` setting for a self-hosted
instance on a private network ships in 0.5. In 0.4 that host goes in
`TRUEPPM_EGRESS_ALLOWLISTED_HOSTS`. **Check for new items automatically** will be on for
a newly connected source from 0.5; in 0.4 it starts off. **Changes while a sync is
running**, **When a pull is already running** and **Read the time you log in Jira** also
describe 0.5. Everything else on
this page is in 0.4, but Atlassian is removing the Jira Cloud search that 0.4 uses, so
pulls from **Jira Cloud** can fail there until you upgrade to 0.5. Data Center and Server
are not affected.
:::

TruePPM lets each contributor connect their **own** Git host credentials and
then track the live status of merge requests, pull requests, and issues from the
task detail panel. The credential is per-user — a personal access token (PAT)
belongs to *you*, not to a project or program — and it is read-only: TruePPM
fetches status, it never writes back.

:::note[Edition]
Connected accounts and git-aware task links are part of the **Community (OSS)**
edition. They register against the `TASK_LINK_PROVIDERS` registry (ADR-0049), so
the Enterprise edition can add richer git-link providers (ServiceNow, Bitbucket,
Azure DevOps, …) without any OSS code change. Jira is not part of this registry:
a personal Jira source ships in the Community edition through a separate
registry (see below).
:::

This page covers the two *user-scoped* surfaces. For the *project*- and
*program*-scoped integration surfaces, see:

- [Webhooks](/features/webhooks/) — outbound HTTP callbacks for project and
  program events (Slack, CI, custom tooling).
- [Inbound Task Sync](/features/inbound-task-sync/) — authenticated API tokens
  that let external systems push tasks into a project.

A workspace-level "manage all integrations across all programs" surface — the
**Integration Hub** with bidirectional connectors, OAuth bots, and a
cross-program audit trail — is part of the Enterprise edition.

## Connected accounts

Per-user PATs for GitLab, GitHub, and generic Git hosts are managed at
**User → Settings → Connected Accounts** (`/me/settings/connected-accounts`).
Credentials are per-user, not per-project or per-program — a PAT authorizes
status fetches that preview links into issues, merge requests, and pull requests
on tasks.

![The Connected accounts page: GitHub and GitLab credentials for task-link previews, and the read-only Jira source for My Work](../../../assets/screenshots/connected-accounts.webp)

### What the page does

- Lists one section per provider registered against the `TASK_LINK_PROVIDERS`
  registry — **GitLab**, **GitHub**, and a catch-all **generic** provider.
- For each provider, surfaces the connection state (Connected / Not connected),
  the optional self-hosted host URL, the credential's expiration if you recorded
  one, and the last time the credential was used by the task-link refresh
  endpoint.
- Provides per-provider **Connect**, **Rotate**, and **Revoke** actions. Connect
  and Rotate share the same upsert API — one row per `(user, provider)` pair,
  never duplicated. From 0.5, a task-link credential and an external task source
  that use the same provider key will be stored separately, so connecting or
  revoking one will leave the other in place.
- **Connect and Rotate verify the token before storing it.** GitLab and GitHub
  credentials are checked against the provider's `/user` endpoint; a wrong,
  expired, wrong-scope, or wrong-host token (for example a github.com PAT pasted
  into the GitLab section) is rejected with a clear error and **nothing is
  stored**. The generic provider is accepted without a live check, since there
  is no known endpoint to verify it against.
:::note[Ships in 0.5]
- **GitLab and GitHub base URLs must use `https://`.** A personal access token is
  sent in a header on the first request, before any redirect, so an `http://`
  base URL is refused with a 400 (the generic provider, which never sends its token anywhere, is
  exempt; a development instance running with `DEBUG` may use `http://`). A
  credential saved earlier with an `http://` base URL is not rewritten, but the
  token is never sent to it — link status stays "unknown" until you reconnect with
  `https://`.
- **Credential and connection management is session-only.** Connecting, updating
  or removing a credential here, or a Jira connection under `/me/connections/`,
  is refused (403) when the caller authenticates with a personal access token, so
  a leaked token cannot swap in an attacker's account.
:::
- Renders a deep-link anchor per provider —
  `/me/settings/connected-accounts#github` scrolls straight to the GitHub
  section. The project Integrations page links here.

### Security guarantees

- Your credential is encrypted before it's stored, so it isn't readable in plain
  text even with direct database access. *For your TruePPM administrator:* the
  encryption key is the `INTEGRATION_ENCRYPTION_KEY` environment variable (set it
  through the Helm values); generate one with
  `python -c "from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())"`.
- The encrypted value is **never** returned by any API response, not even to the
  credential's owner — only whether a credential exists, when it was created and
  last used, and when it expires, never the credential itself.
- You can never see or reach another person's connected accounts — no URL or
  request can be crafted to address someone else's saved credential.
- Checking a token and refreshing a task's status both make their outbound
  requests through a guarded connection that resolves the target address first
  and refuses anything that points at a private, internal, or cloud-infrastructure
  address — so a self-hosted host URL cannot be used to probe your own internal
  network. These requests are time-bounded and never follow redirects.

The connected credential is consumed by **git-aware task links** to fetch live
status.

## Available sources

Below the credentials list, the same page carries an **Available sources**
section — the personal registry of external task **sources** you can pull *your
own assigned work* from into [My Work](/features/my-work/). This is a **different
registry** from the git-link providers above: a source connection is a one-way,
read-only feed of the items assigned to you, not a token for previewing links.

:::note[Edition]
External task sources register against the `EXTERNAL_TASK_SOURCES` registry
(ADR-0097), which is **separate** from the `TASK_LINK_PROVIDERS` registry above.
**Jira is Community (OSS) here** — a contributor connecting their *own* Jira account
(Cloud or self-hosted Data Center / Server) for a read-only personal pull is OSS. (In
the git-link list above, Jira is
an Enterprise provider — same name, different registry, different job.) The
Enterprise edition adds richer sources (ServiceNow, Azure DevOps, …) that register
into this same surface without any OSS code change.
:::

The connection is governed by three guarantees, shown as badges on the section:
**read-only**, **one-way into My Work**, and **never writes back**. TruePPM mirrors
the work assigned to you; it never pushes a change back to the source. Jira stays
your source of truth.

Jira here is **Community (OSS)** whether you use Atlassian **Cloud** or self-hosted
**Data Center / Server** — the read-only, one-way, personal-pull carve-out (ADR-0097)
keys on *how* you connect, not on where Jira runs.

:::note[What is mirrored — and what stays in Jira]
The pull is a **thin, read-only projection**, not a Jira replica. For each
assigned issue TruePPM mirrors only its **key**, **summary** (shown as the item
title), **status** (and the To Do / In Progress / Done category it rolls up to),
**due date**, and a **deep link** back to the issue in Jira. Everything else
stays in Jira and is **not** pulled — **custom fields**, description, comments,
story points, labels, components, epics, sprints, attachments, and worklogs (from 0.5
you will be able to turn on reading [your own](#read-the-time-you-log-in-jira)). This
is by design: My Work is a live pointer to your assigned work, not a migration.
To lift a Jira issue set *into* a TruePPM project as CPM-schedulable tasks, use
the separate [Jira import](/features/jira-import/), which has its own deliberate
field limits (custom fields are excluded there too).
:::

### What the section does

A task holds at most 100 links; adding a 101st returns `400` (ships in 0.5).

- Lists each available source (Jira today) with a short description of what it
  brings into My Work.
- **Connect a source** — an available source shows a **Connect** button that opens
  a short, in-page wizard. There is **no OAuth redirect**. The first choice is the
  **deployment**:
  - **Cloud** (Atlassian-hosted) — enter your **site URL**
    (`https://your-team.atlassian.net`), your **account email**, and a **read-only
    API token** you create in your Jira Cloud account. This authenticates over the
    Jira REST **v3** API with **Basic auth** (`email:token`).
  - **Data Center / Server** (self-hosted) — enter your instance **site URL**
    (which may include a context path, e.g. `https://jira.example.com/jira`) and a
    **Personal Access Token** you create in your Jira profile. No account email is
    needed — a PAT authenticates on its own over the Jira REST **v2** API with
    **Bearer auth**. Requires Jira **Data Center / Server
    8.14+** (the first release with Personal Access Tokens). Your self-hosted host
    must first be **allow-listed by your TruePPM operator** (see
    `TRUEPPM_INTEGRATION_ALLOWED_HOSTS` in
    [Configuration](/administration/configuration/)); if it isn't, the wizard says
    so and names the setting — ask your operator to add the host. If your instance is
    reachable only on a private / internal network, your operator must **also** add
    the host to `TRUEPPM_EGRESS_ALLOWLISTED_HOSTS_INTEGRATIONS` — the allow-list above
    controls where your token may be sent, while a separate SSRF guard blocks private
    addresses unless the host is explicitly trusted. A publicly-reachable instance
    needs only the first setting. The un-suffixed
    `TRUEPPM_EGRESS_ALLOWLISTED_HOSTS` applies to single sign-on only.

    :::note[Ships in 0.5]
    In 0.4, use `TRUEPPM_EGRESS_ALLOWLISTED_HOSTS` for a private-network instance;
    it applies to every outbound caller. `TRUEPPM_EGRESS_ALLOWLISTED_HOSTS_INTEGRATIONS`
    is not read.
    :::

  Then choose **what to pull** — the issues assigned to you (recommended) or a
  specific **JQL** filter (JQL is Jira's own search-query language, for anyone who
  wants a more precise filter than "assigned to me") — and, optionally, limit it
  to named **projects**. The
  project keys **narrow** whichever filter you chose: they are combined with it
  (`AND`), never substituted for it, so naming `RIV, BAY` means nothing outside
  those two projects is pulled even if your own JQL would have matched it. Leave
  the field blank to pull from every project you have access to. Both fields are
  checked before they are saved — a project key that is not a Jira project key,
  or a JQL whose parentheses or quotes do not balance, is rejected on the field
  with a message rather than stored. TruePPM
  verifies the token against Jira before storing it (encrypted), so a wrong,
  expired, wrong-scope, or non-allow-listed-host credential is rejected up front
  with a clear message and **nothing is saved**.
- **Connected state** — a connected source shows an **Active** badge, the linked
  account and site, a cached-item count and last-sync time (or "first sync in
  progress" until the first pull lands), and a **Recently pulled** preview of the
  items now appearing in My Work.
- **What the last pull did** — the connected card reports the outcome of the last
  sync, not just when it happened: how many items were pulled, and — when the
  source had more than one pull can carry — an explicit *"Showing the first 100
  of 412 items assigned to you."* A pull carries at most **100 items** for Jira, and the
  personal cache is capped at 500 rows per source, both deliberate bounds. From 0.5,
  Jira Cloud will show *"the first 100"* without a total, because Jira Cloud's search no
  longer reports one. Narrow the JQL or the project keys to change *which* items
  are pulled. The same line appears in My Work next to the external feed it
  qualifies, so a partial list is never presented as a complete one. If the last
  pull failed while your token is still valid — the source was unreachable, or it
  rate-limited every attempt — the card says so and names the reason instead of
  reporting a bare "Active".
- **Manage inline** — **Sync now** triggers an immediate read-only pull;
  **Disconnect** (with a confirmation step) removes the stored token and clears the
  source's items from My Work. Nothing in Jira is ever modified — you can reconnect
  at any time.
- **Changes while a sync is running** — from 0.5, if you disconnect, or save a new
  token, host or filter, before a running sync finishes, TruePPM will discard that
  sync's result. After a disconnect nothing will come back into My Work. After a change,
  TruePPM will sync again with the new settings. If Jira had just rate-limited you, that
  sync will first wait as long as Jira asked for, unless you changed the host.
- **Check for new items automatically** — a switch on the connected card. From
  0.5 it will be **on** for a source you newly connect, and the connect wizard will say
  so; in 0.4 it starts off. An upgrade changes no existing connection. Off, the source refreshes only when you press **Sync now** (or when
  opening My Work finds the cache stale). On, TruePPM checks the source for you
  about every 15 minutes. It is per connection and per person: nobody else — not a
  project Admin, not an Owner — can change it for your account, and it
  spends only your own Jira rate budget. The pull it makes is the same read-only,
  one-way pull as **Sync now**; nothing is written back either way. The setting
  survives reconnecting with a new token, so rotating an expired credential does
  not silently stop the automatic check. From 0.5, TruePPM will not check a source
  whose owner's account is deactivated.
- **When automatic checking is paused** — a connection that needs a **Reconnect**
  or an **Update filter** stops being checked automatically until you fix it, even
  with the switch on. The card says so beside the switch rather than claiming a
  refresh that will not happen.
- **When pulling stops** — two states get their own prompt, because they have
  different fixes. **Reconnect** means the token was rejected (expired or revoked).
  **Update filter** means the token is fine but the saved JQL or project keys can
  no longer be scoped to the projects you selected, so TruePPM stops pulling rather
  than pull wider than you asked for. From 0.5 you will also see **Update filter** when
  Jira Cloud refuses your JQL: it no longer accepts a filter without a restriction, such
  as a bare `ORDER BY updated`. Both are fixed by reopening the connect
  wizard, and in both cases the items already in My Work are kept until the next
  successful pull.
- **When the source is busy** — if Jira rate-limits the pull, nothing is flagged
  and you are not asked to do anything. TruePPM reads the `Retry-After` the source
  sends and re-queues the same pull behind that clock, so it completes on its own
  shortly after. The connection stays **Active** and your existing items stay in
  My Work throughout — a rate limit is the source asking for a moment, not a
  broken connection, and it is deliberately not reported as one.
- **When a pull is already running** — from 0.5, a second one, for example from opening
  My Work, will wait and start when the first ends. If Jira rate-limited the first, the
  second will wait as long as Jira asked for.
- Enterprise sources appear here automatically when the Enterprise edition is
  installed — the OSS build shows only OSS sources.

### Read the time you log in Jira

:::note[Ships in 0.5]
0.4 does not read time from Jira.
:::

If your team logs time in Jira, TruePPM will be able to read **your own** worklogs, so you
do not have to enter the same hours twice. It will be **off** until you turn it on, also for
a connection you already have. It will only read: nothing is ever written to Jira.

**What will be read.** For the issues you logged time on in the last 60 days: the issue key
and title, and the day and minutes of your worklogs. Worklog comments will not be kept.
Jira cannot be asked for one person's worklogs only. Its answer for an issue holds
everyone's, and TruePPM will drop the others in memory, before anything is stored or
logged. If you limited the connection to some **projects**, only time on those projects will
be read. Your own JQL will not apply to time. If Jira Cloud refuses it, your items will
stop updating until you fix the filter, but a sync that you or an opening page asks for
will still read your time. The automatic check stays paused until then.

**Which day.** The day a worklog starts in the time zone of your Jira profile, as you see it
in Jira.

**To turn it on,** open **Connected accounts** and switch on **Show the time you log in Jira** on the
Jira card. The switch says how the last read ended. Before you turn it off or disconnect, the card
and the confirmation say what will happen to your weeks.

**Which permission it needs.** No new one, and no Jira administrator right. Your account
needs *Browse projects* on the issue's project, and access to the issue if it has a security
level. On Cloud, a token with scopes needs `read:jira-work` and `read:jira-user`. On Data
Center and Server, a personal access token already has your permissions.

**How fresh it will be.** Time will be read after your items: first the last 15 days, then
older days while there is time. A sync that you or an opening page asks for will read it. The
automatic check will read it only when the last successful read is at least an hour old, or
the last read failed. A sync stops after about 45 seconds, and the
connection will then say that some time is still missing. Later syncs fetch the rest. If Jira
limits requests, both your items and your time will wait as long as Jira asks for. If time
tracking is switched off in Jira, the connection will say so.

**Limits.** One sync reads at most 100 issues for each 15 days. An issue whose worklogs take
more than 2 MB is skipped and counted. Jira Data Center 9.0 and later search only the 100
newest worklogs of an issue, so your time on a very busy issue can be missing. An
administrator can lift that with the Jira setting `jira.safeguards.indexing.issue.worklogs`.

**Turning it off** or disconnecting Jira will delete the time read so far. Hours in a week
you have already submitted will stay as you submitted them. The timesheet page lists
[what happens to each week](/features/timesheet/#time-you-log-in-jira), also when Jira changes
later. TruePPM will keep a private list of the issue keys that matched a task and the projects
they matched, without hours or titles. If you turn reading on again, that list keeps time on a
project closed to AI agents away from them, even if the task has been deleted since.

The connection API behind the flow is documented under
[Inbound Task Sync](/features/inbound-task-sync/) and ADR-0097. Once a source is
connected, its items appear in My Work with a per-source freshness line and a
reconnect prompt if the credential expires. Opening My Work also triggers a
refresh automatically when a connected source's cache has gone stale — a
non-blocking background pull, same as **Sync now**, just without you having to
find the button. That one is unconditional; it is separate from the **Check for
new items automatically** switch above, which keeps a source current whether or
not you open My Work. See `TRUEPPM_EXTERNAL_SYNC_ON_OPEN_STALE_SECONDS` in
[Configuration](/administration/configuration/) for the staleness window.

## Git-aware task links

Paste a GitLab, GitHub, cloud-file, or any URL onto a task and track its live
status — or, for a cloud-file link, see an inline preview — from the task detail
panel. Links are managed in the **External links** section of the task drawer.

:::note
Git-aware links are distinct from the static **pinned links** described under
[Task Collaboration](/features/task-collaboration/). A pinned link is a plain
attachment (a Figma or Confluence URL with no live state); a git-aware link
resolves an MR, PR, or issue and shows its current status badge.
:::

### What the section does

- **Add a link** — paste a URL; the provider is detected automatically from the
  host (gitlab.com → GitLab, github.com → GitHub, a Google Drive / Dropbox / Box /
  OneDrive host → that cloud-file provider, anything else → a *generic* link). You
  can paste a bare address without a scheme (`github.com/acme/api`) —
  `https://` is assumed. For a self-hosted GitLab CE/EE or GitHub Enterprise
  Server instance, a link on that host routes to the matching provider when you
  have a credential connected with that host as its base URL. The provider is
  always resolved server-side — the typed hint is only a preview.
- **Title** — give a link your own name (optional). A custom title is shown in
  preference to the provider-fetched title, so a *generic* link that has no
  fetched title still reads clearly. A refresh updates the provider title only
  and never overwrites a custom title.
- **Labels** — tag a link with free-text labels (e.g. `spec`, `design`) to
  categorize it. Labels are trimmed and de-duplicated; a link can carry up to 12.
- **Edit a link** — change a link's title or labels after it's added via the
  per-link edit (pencil) control. Editing follows task-edit permission. As of 0.3,
  Viewers see links and attachments **read-only** — the add, edit, and
  delete controls (and the editable description field) are hidden rather than
  shown and then rejected with a 403 on submit.
- **Status badge** — each git link shows a cached status: **open**, **draft**,
  **merged**, **closed**, or **unknown**. A new link starts *unknown* — there is
  **no background polling**; status is fetched only when you refresh.
- **Refresh** — the per-link refresh button fetches live status synchronously
  (5-second timeout) from the provider's API using your connected personal access
  token, mapping the PR/MR/issue state onto the badge. Merge requests and pull
  requests resolve to merged/closed/draft/open; issues to open/closed; commits
  and branches stay *unknown*. The fetch is SSRF-guarded (it refuses any host
  that resolves to a private/loopback/link-local/cloud-metadata address) and does
  not follow redirects.
- **Who a refresh is saved for** — a preview fetched with a personal access
  token is saved to the task, and shown to the rest of the project, only when the
  **person who added the link** — or who last changed its address — refreshes it.
  Changing a link's URL makes you its owner and clears its saved title, status,
  and preview, since they described the old address; editing only the title or
  labels changes neither. If anyone else refreshes a git link,
  they see the fetched title and status on their own screen until the row next
  changes, but nothing is saved or broadcast, so your token can never publish a
  private issue's title to people who lack access to it. Links added before this
  rule have no recorded creator, so a git link refresh never saves for them.
  Cloud-file previews need no credential and are saved whoever refreshes.
- **Connect prompt** — if the link's provider needs a personal access token you
  haven't connected, refresh points you to **User → Settings → Connected
  Accounts** to connect one, rather than failing silently. Generic links need no
  credential and have no live status.
- **Remove** — delete a link with an inline confirm.

### Cloud-file previews

A link to a **Google Drive, Dropbox, Box, or OneDrive** file renders an inline
**preview card** instead of a status badge — a thumbnail, the file's title and
description, and a file-type chip (Document, Spreadsheet, Presentation, Image,
PDF, Folder, or File). These hosts have no merge/close lifecycle, so a cloud-file
link shows its *type*, not a status.

- **No account needed.** Unlike git links, a cloud-file preview needs **no
  connected credential** — it reads only the public OpenGraph metadata a file's
  share page already exposes, the same way a chat app unfurls a pasted link.
  Private files (ones that show a sign-in wall to anyone not logged in) simply
  show no thumbnail and fall back to a type glyph; their private contents are
  never read.
- **Fetched on demand.** Like git links, there is no background polling — the
  preview is fetched when you press **Refresh** on the link, and the cached card
  rides the project sync delta, so an offline client will be able to read it
  without a connection once one exists — only the thumbnail image, which lives on
  the file host, ever needs the network. No client consumes the delta today; see
  [Offline sync](/features/offline-sync/).
- **Safe by construction.** The fetch goes through the same SSRF-guarded egress
  helper as git refresh (it refuses private/loopback/link-local/cloud-metadata
  hosts and does not follow redirects), is bounded in time and size, and is
  rate-limited per user. Only `https` thumbnail URLs are stored.

Because cloud-file providers store no token, they do **not** appear on the
Connected Accounts page — there is nothing to connect.

### At-a-glance status on the schedule

As of 0.3, you no longer need to open the drawer to see whether a task's work is
landing. The schedule surfaces each task's **worst** external-link status in
two read-only places:

- **Task list row** — a link glyph and count, immediately left of the assignee
  avatars, tinted by the most-attention status. The tint follows the same colors
  as the drawer badges: **closed** (red) outranks **draft** (amber), then **open**
  (green), then **merged** (sage), then **unknown** (neutral). Color is never the
  only signal — the count and an accessible label ("3 external links, worst
  status: closed") carry the same information for screen readers and color-blind
  users. The glyph is hidden on summary and milestone rows and on tasks with no
  live links.
- **Gantt bar** — a small worst-status dot at the right edge of each bar, shown at
  Day and Week zoom only (it is omitted at Month and coarser zooms, and on
  summary/milestone bars).

Both indicators are computed server-side from the same per-link statuses shown in
the drawer, so they stay in sync with a refresh and add no extra requests when the
schedule loads. Soft-deleted links are excluded from the count and the worst-status
roll-up.

### API

| Action | Endpoint | Min role |
|---|---|---|
| List links | `GET /api/v1/projects/{id}/tasks/{task_id}/links/` | Viewer |
| Add link | `POST /api/v1/projects/{id}/tasks/{task_id}/links/` | Member |
| Edit title/labels | `PATCH /api/v1/projects/{id}/tasks/{task_id}/links/{link_id}/` | Member |
| Refresh status | `POST /api/v1/projects/{id}/tasks/{task_id}/links/{link_id}/refresh/` | Viewer |
| Remove link | `DELETE /api/v1/projects/{id}/tasks/{task_id}/links/{link_id}/` | Member |

The add/edit body accepts `url`, `custom_title`, and `labels` (`provider`,
`title`, `status`, and the cloud-file preview fields `description`,
`thumbnail_url`, and `preview_type` are server-owned). Adding, editing, and
removing follow task-edit permission; listing and refreshing follow task-read.
From 0.5 a refresh by a Viewer will return the fetched status without saving it
or notifying other users; saving will need Team Member or above.
Links inherit offline-sync parity with tasks, so add/remove/status changes — and
the cached preview — ride the project sync delta and will reach an offline client
when one ships (see [Offline sync](/features/offline-sync/)).

## Related ADRs

- **ADR-0049** — External Integration Extension Points (the OSS registries)
- **ADR-0050** — Task Detail Drawer Section Extension Points (where
  `task_detail.external_links` registers)
- **ADR-0076** — Integration Management Surface Boundary
- **ADR-0097** — User-scoped external task sources (the OSS Jira personal pull)
- **ADR-0291** — "Available sources" section on the Connected Accounts page
- **ADR-0313** — Jira connect flow: PAT-based, in-page connect/manage wizard
- **ADR-0589** — Jira Data Center / Server as a deployment variant of the `jira`
  external source
- **ADR-0155** — At-a-glance external-link status indicators (the schedule
  list/Gantt roll-up)
- **ADR-0163** — OSS cloud-file URL preview connector (Drive/Dropbox/Box/OneDrive
  OpenGraph previews)
