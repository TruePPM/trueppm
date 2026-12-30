---
title: Roles and Permissions
description: TruePPM's 5-role RBAC model — setup, enforcement, and permission matrix.
documentedFor: "0.5"
---

TruePPM uses a 5-role per-project permission model stored in `ProjectMembership` and enforced on every API endpoint and WebSocket connection.

## Roles

| Role | Ordinal | Project label | Program label | Description |
|------|---------|---------------|---------------|-------------|
| **Owner** | 400 | Project Admin | Program Admin | Full control. Manages members, can assign any role below Owner, deletes project. |
| **Admin** | 300 | Project Manager | Program Manager | Full task and dependency edit, project settings, baseline creation. |
| **Scheduler** | 200 | Resource Manager | Resource Manager | Assigns resources and edits dependencies. Cannot edit task content. |
| **Member** | 100 | Team Member | Team Member | Edits own tasks (assignee or resource assignment). Logs time. |
| **Viewer** | 1 | Viewer | Viewer | Read-only. Can pull delta sync to mobile. |

**One ordinal, named for its container.** The two label columns are not two role models. `ProjectMembership` and `ProgramMembership` share the same five roles and the same ordinals, so a Program Manager and a Project Manager hold the same rank — 300 — and differ only in what they hold it over. Only the top two tiers are renamed; 200, 100, and 1 read identically in both scopes. Program surfaces (`GET /programs/{id}/members/` and the `my_role_label` field on `GET /programs/{id}/`) return the program wording, project surfaces return the project wording, and the numeric `role` field is the same value either way — integrate against the ordinal, never against the label.

### What a program role does not reach

A program role is authority over the program's own surfaces: its roster, its backlog,
its ceremonies, its settings, and the program-scoped webhooks it registers. It is not a
read grant on the content of the member projects. Reading a project's tasks, attachments,
time entries or change history takes a `ProjectMembership` on that project, whatever the
program role.

The program export (JSON seed and async bundle), program-scoped webhook deliveries, and a
program-scoped API token's two write endpoints (inbound task-sync and CI
acceptance-result ingest) follow this rule too — see
[Upgrading to 0.4](/getting-started/upgrade/#program-exports-and-program-and-project-webhooks-honor-project-membership)
for what changed from earlier betas.

:::note[Ships in 0.5]
Both program exports, the synchronous JSON seed and the async bundle, will include a
member project only where the requester is Project Manager or above on it. See
[Which member projects a program export includes](/administration/data-export/#which-member-projects-a-program-export-includes).
:::

The two token write endpoints enforce this rule more tightly than "a member". A write
is accepted only when the token's minter holds a live `ProjectMembership` on the
specific target project *and* that membership's role is Member or above. A minter who
is a live member of the project but Viewer-only cannot use a program-scoped token to
create or update tasks, or to flip acceptance criteria — the same write floor the UI
itself enforces for a Viewer. Both the membership and the role are checked at request
time, not mint time, so revoking the minter's membership, or demoting it below Member,
invalidates an already-minted token's write authority on the very next request.

:::note[Ships in 0.5]
A program-scoped token's minter must also still hold a live Member-or-above
`ProgramMembership` on the token's **program**. Removing them from the program, or
demoting them to Viewer there, stops the token on the very next request even when
they keep Member or above on the target project. Unlike a project-scoped token, a
program-scoped token does not survive its minter leaving the program.
:::

A project-scoped token has its own request-time check. On every write, TruePPM looks at
the minter's *last recorded role* on the token's project, whether or not the minter is
still a member, and requires Member or above:

- A minter demoted to Viewer loses write authority on the token's next request, the
  same as the program-scoped case above.
- A minter *removed* from the project while still Member or above keeps a working token.
  [Project- and program-scoped tokens are org assets](/administration/workspace-settings/#off-boarding-also-revokes-long-lived-credentials)
  that deliberately survive their minter's off-boarding. From 0.5, `api:read` and
  `webhooks:manage` tokens will be the exception: they will act as their minter and will
  not survive it.
- A minter demoted below Member and *then* removed stays refused, including a minter
  who removes themselves. Leaving the project does not undo a demotion.

A token whose minter's account has been **deleted** is a separate case, and it is
unchanged: those two write endpoints refuse it, because a deleted
minter leaves the token with no user to act as.

### Health report and commitment date

From 0.5 two project facts take a **person** who is project **Admin** or **Owner**: the
health report (with its note) and the project's commitment date. Scheduler, Member and
Viewer are refused, and so is every API token whatever its owner's role, because the
commitment is the date the health band is measured against. Confirming reports in bulk
applies the same rule to each project separately.

The commitment can also come from the active baseline or the program's target date, so
the actions below that move it, or take the project away from where its health is read,
are closed to API tokens too. A project **holds a commitment** when it has an active
baseline, a commitment date of its own, or a program with a target date. The roles below
don't change:

| Action | A person needs | API token |
|---|---|---|
| Commit a plan, activate a baseline, take or keep a baseline decision | Project Admin | Refused |
| Delete the active baseline | Project Owner | Refused. Other baselines stay open to a token |
| Set or change a program's target date | Program Admin | Refused. Other program fields stay open |
| Move a project to another program, or out of one | Project Admin and Program Admin | Refused when the project holds a commitment, or would gain one from the new program's target date |
| Archive a project | Project Owner | Refused when the project holds a commitment |
| Delete a project, to Trash or for good | Project Owner | Refused when the project holds a commitment |
| Reset the workspace | Workspace Owner | Refused while any project holds a commitment |
| Delete or split a program | Program Owner | Refused when a project that would leave the program holds a commitment |
| Restore a program | Program Owner | Refused when the program's target date would become a project's commitment |
| Import a program document | Any signed-in user | Refused when it sets a health report, a commitment date or an active baseline |
| Import with `replace` over a program you own | Program Owner | Refused when the program being replaced has a target date, or a live project in it has a commitment date or an active baseline, whatever the document contains |

A token can still move, archive or split out a project that holds no commitment, and can
put a standalone project that has its own commitment into a program. Each refused attempt
is recorded in the agent actions log.

Bundled sample data is not covered by this rule: a token can load a sample, load it
again over the copy you have, shift its dates to today and remove it. A reload rebuilds
the sample with the baselines its bundled file states, and a shift moves the plan, its
saved forecasts and its commitment by the same amount.

Removing the sample follows the same rule, with one limit: a token is refused when the
sample's program also holds a project that is not sample data and has a commitment.

Deleting a project is covered because a replacement would not carry the same date. In a
program with a target date, a new project is measured against that date, so deleting a
late project and creating it again could read **On track**. A token can still delete a
project that has no commitment, and can still create projects.

Moving a committed project out of its program is covered for the same reason: the program's
band would no longer count it, and could read **On track** while the moved project stays
**Critical**. Archiving one changes no band, but hides the project from the health list on
My Work. Unarchiving stays open to a token.

### The one program fact a project role reaches

The reverse direction holds too: a project role is not a read grant on its program.
There is one exception. When a project in a program has no active baseline with
dates and no commitment date of its own, its forecast is measured against the program's target date, and the
forecast (`GET /projects/{id}/monte-carlo/latest/` and the run that produces it)
returns that date as `commitment_date`, with `commitment_source: "program_target"`.
Any project member who can read the forecast sees it, Viewer and up, including
members who hold no program role. Only the date is shown. The program's name, its
other projects, and its roster stay behind program membership. A soft-deleted
program's date is never used. See [Metric vocabulary](/features/metric-vocabulary/)
and ADR-1314.

:::note[Ships in 0.5]
The forecast's commitment fields ship in 0.5. In 0.4 a project role reaches no
program field.
:::

### Why the ordinals jump by 100

The gaps are **reserved slots, not arbitrary numbering**. Ordinals are compared, never
enumerated: a permission check asks "is this role at least a Member?", so what matters is
the ordering, and the space between two tiers is deliberate room to insert a role later
without renumbering the ones that already exist.

Concretely, suppose you want an **Auditor** — someone who can read everything a Viewer
can *plus* export history and baselines, but who must never edit a task. There is no OSS
tier that fits: a Viewer is too narrow, a Member can write. An Auditor belongs *between*
them, so it takes an ordinal in the **2–99** band. Every existing `role >= Member` write
gate then excludes the Auditor automatically, by arithmetic, without a single one of
those gates being modified or even knowing the role exists.

| Band | Reserved for |
|------|--------------|
| 0 | Permanently unused — see the note below |
| 2–99 | Read-augmented roles above Viewer but below Member (the Auditor example) |
| 101–199 | Contributor extensions above Member |
| 201–299 | Resource-management extensions above Scheduler |
| 301–399 | Project-lead extensions above Admin |
| 401+ | Nothing. There is no role above Owner — that ceiling is part of the contract |

**The comparison contract.** Two check styles appear in the code and they mean different
things, which is what makes the bands safe:

- **`role >= Owner/Admin/Scheduler/Member/Viewer`** — "at least this band". A custom role
  inside the band **does** inherit the capability. This is how nearly every write gate is
  written, and it is why adding a role never requires touching them.
- **`role == Owner`** (and the other exact-tier checks) — "specifically this OSS tier". A
  custom role **does not** silently absorb these. Owner-only behavior such as the
  last-Owner guard stays Owner-only.

**A note on the roles you actually get.** TruePPM's Community edition ships exactly the
five roles in the table above — the bands describe an extension seam, not hidden
functionality waiting to be unlocked. Custom roles are an Enterprise capability, and when
Enterprise registers one it does so into these bands through the slot-registration
pattern (ADR-0029), leaving the Community ordinals untouched.

**Why Viewer is 1 and 0 is unused.** The ordinal is part of the public API — it appears in
membership payloads, invite responses, and MCP reads — and in JavaScript `0` is falsy, so
a consumer writing `role || DEFAULT` would read a Viewer as *absent* and quietly grant
them the default instead. Starting the ladder at 1 makes every role truthy and removes
that failure mode. "No membership" is expressed as `null`, a distinct type, never as an
ordinal. If you integrate against the numeric field, note that a Viewer changed
from `0` to `1` in 0.4; see the changelog.

## Permission matrix

| Action | Owner | Admin | Scheduler | Member | Viewer |
|--------|:-----:|:-----:|:---------:|:------:|:------:|
| View project data | ✓ | ✓ | ✓ | ✓ | ✓ |
| Pull delta sync | ✓ | ✓ | ✓ | ✓ | ✓ |
| Connect WebSocket | ✓ | ✓ | ✓ | ✓ | — |
| Edit own tasks (assignee or resource assignment) | ✓ | ✓ | — | ✓ | — |
| Create/edit any task | ✓ | ✓ | — | — | — |
| Create/edit dependencies | ✓ | ✓ | ✓ | — | — |²
| Assign resources | ✓ | ✓ | ✓ | — | — |
| Edit project settings | ✓ | ✓ | —¹ | — | — |
| Manage members | ✓ | — | — | — | — |
| Delete project | ✓ | — | — | — | — |
| Self-remove | ✓ | ✓ | ✓ | ✓ | ✓ |

¹ Scheduler may edit the **methodology** and **estimation-mode** settings only; all other project settings require Admin (field-level gate, ADR-0041).

² Read this row and `Create/edit any task` together — they **cross**, and that is deliberate. A Scheduler may draw dependencies and may not edit task content; a Member is the exact inverse. Neither capability implies the other, so on the Schedule a Scheduler gets drag-to-link and no row editing, while a Member gets row editing and no drag-to-link. If you want one person to do both, give them Project Manager (Admin).

## Recommended role by persona

The 5 roles are capability levels, not job titles. The same role may serve different personas depending on the team's delivery method (waterfall, agile, or hybrid).

| Persona | Recommended role | Rationale |
|---------|-----------------|-----------|
| Executive Sponsor / COO | Viewer | Reads status and reports; no editing needed. |
| PMO Director | Viewer | Portfolio-level visibility; project edits belong to the PM. |
| Project Manager | Project Manager (Admin) | Full task/dependency edit, baseline management. |
| Product Owner | Project Manager (Admin) | Backlog and sprint content authority requires the same write access as a PM. |
| Scrum Master / Agile Delivery Lead | Project Manager (Admin) | Opens/closes sprints, manages velocity, runs ceremonies — same capability tier as a PM. |
| Resource Manager | Resource Manager (Scheduler) | Assigns resources without touching task content or the schedule directly. |
| Team Member / Contributor | Team Member (Member) | Edits their own tasks (assignee or resource assignment) and logs time. |
| Agile Coach | Viewer | Observes team health signals; editing authority belongs to the team, not the coach. |

### Why Product Owner and Scrum Master map to Project Manager (Admin)

Product Owners and Scrum Masters hold the same **Project Manager (Admin)** role as a traditional PM. This is intentional: the capabilities a PO or Scrum Master needs — author and groom the backlog, open and close sprints, manage velocity, run ceremonies — all require the same project-wide write access the Admin tier grants. There is no narrower tier that fits, because the access ordinal (Viewer 1 → Owner 400, in `apps/access/models.py`) measures *how much* a member can write, not *which agile facet* they hold.

Crucially, the guardrails a PO or Scrum Master cares about — **sprint sovereignty** and **scope-change protection** — are **not** enforced by the RBAC ordinal. They are enforced at the **application layer**: the sprint model rejects mid-sprint mutations without team notification (explicit, audited scope-injection approval), and velocity is never auto-exposed as a management gauge. A PM cannot silently add tasks to an active sprint regardless of their role, because the workflow — not the permission level — is the gate.

So the role tier and the agile facet are deliberately **orthogonal**. The access ordinal answers "can this person write to the project?"; the team facet answers "is this person the Product Owner or the Scrum Master for this team?". The facet axis lives on `TeamMembership` (`is_product_owner` / `is_scrum_master`) as two independent booleans alongside the ordinal role — a member who is also PO, or an admin who is also Scrum Master — rather than as extra rungs on the role ladder (#927). Facet-gated behavior (for example, a Product Owner may edit but not delete `EPIC`/`STORY` items) resolves through that facet, not through a higher ordinal.

This means you do not need separate "Product Owner" or "Scrum Master" role slots. A project with a Scrum Master assigned Admin and a PM also assigned Admin has both respect the sprint boundary because the system enforces it uniformly — and the agile-specific authority each holds is carried by their team facet, independent of the role each was given.

## Managing members

Members are managed at `/api/v1/projects/{project_id}/members/`.

### Add a member

```http
POST /api/v1/projects/{project_id}/members/
Authorization: Bearer <token>

{"user": "<user-id>", "role": 100}
```

**Role escalation rule:** you can only assign a role strictly below your own. An Owner (400) can assign up to Admin (300).

#### Who you can add

0.4 bounds `user` to accounts you can already reach, so adding somebody can never
reveal an account you could not already see:

| You are | You can add |
|---|---|
| A workspace Admin or Owner | Any active account |
| Anyone else | Yourself, and anyone already on a project or program roster you belong to |

Deactivated accounts are never addable, at any tier. A target outside your reach is
refused with `HTTP 400` and a `user` error — the same response a nonexistent id gets,
so the endpoint cannot be used to test whether an account exists.

To bring in somebody nobody on your rosters has worked with, use a
[workspace invite](/administration/workspace-settings/) instead. It is keyed on an
email address you already hold, so it discloses nothing; once they accept, they are a
workspace member and reachable the normal way.

`user` is **not** accepted on `PATCH`. A membership row's account is fixed at creation
— remove the member and add the other account instead.

### Change a member's role

```http
PATCH /api/v1/projects/{project_id}/members/{membership_id}/

{"role": 200}
```

### Remove a member

```http
DELETE /api/v1/projects/{project_id}/members/{membership_id}/
```

Any member may remove themselves. An Owner may remove members with a role below their own.

### Last-Owner guard

A project must always have at least one Owner. Removing or demoting the last Owner returns `HTTP 400`. The check uses `SELECT FOR UPDATE` to prevent a concurrent-removal race condition.

## Project creation

When a user creates a project, they are automatically assigned the Owner role (labeled **Project Admin**) via `ProjectViewSet.perform_create()`.

## Superuser / workspace operator axis

The 5-role ladder above is **project- and program-scoped** — it answers "what can
this user do on this project?" A small set of install-wide surfaces sit on a
separate, orthogonal axis: **`IsWorkspaceOperator`**, which checks
`user.is_superuser` directly and does not consult `ProjectMembership` or
`ProgramMembership` at all. A stored `WorkspaceRole.ADMIN` (or project/program
Owner) grant does **not** pass this gate — only a Django superuser does, the kind
created by `create_admin`, `createsuperuser`, or the Django admin.

This axis exists because a handful of endpoints expose install-wide operational
state (tracebacks, retry/drop of any project's background jobs, retention
windows, telemetry export config) with no natural project scope and no in-app
delegation path — there is no role a workspace Owner can grant for them. An
admin reviewing "who can do what" against the 5-role matrix above will not see
these surfaces unless they know to look for this second axis, so they are listed
here explicitly:

- **Mail transport** and **notification transport** configuration
- **Dead-letter queue** — `FailedTaskViewSet` (list/retrieve/requeue/drop, across
  all projects)
- **Observability retention and telemetry export** — System Health, the
  Prometheus metrics endpoints (`/api/v1/health/{beat,dead-letter,email}/`),
  retention policy read/write, retention impact and run history, and the
  telemetry test-export probe

See [ADR-0034's 2026-09-28 amendment](/architecture/decisions/) for why these
moved off Django's `is_staff`/`IsAdminUser` (a similar-looking but distinct and
previously-undocumented axis) onto `IsWorkspaceOperator`.

## Rate editor grant

:::note[Ships in 0.5]
The Rate editor grant ships in 0.5. In the current release resources carry no rate.
:::

The Rate editor grant is not a sixth role. A workspace Admin will be able to give it to a user so that person can preview and set resource hourly rates without being a workspace Admin. It gives no budget, expense or project-admin access, and each grant and revocation is recorded in the [audit log](/administration/audit-log/). A guest will not be able to receive it, and deactivating or removing the member, changing their status to Guest, or deactivating their account will delete it and record the revocation; making them active again will not restore it. A workspace Admin will give and take away the grant in **People › Grants** (in the new layout) or through the API. See [Rate editors](/features/cost-model/#rate-editors) for the endpoints and for what a Rate editor sees.

## IDOR prevention

All querysets are scoped to projects the requesting user is a member of via `ProjectScopedViewSet`. Non-members receive an empty queryset rather than a 403, preventing information leakage about object existence.

## WebSocket auth

WebSocket connections authenticate with a short-lived, single-use **ticket** (`?ticket=<ticket>`), minted via `POST /api/v1/ws/ticket/` — so no JWT ever reaches a URL or an access log. The legacy `?token=<jwt>` handshake, off by default and opt-in through `TRUEPPM_WS_LEGACY_TOKEN_AUTH_ENABLED` before 0.5, will be removed in 0.5. Viewer (role=1) connections are refused with close code 4003 — real-time push requires Team Member or above. The web app reads the project's `can_subscribe_live` flag and does not open a socket for a Viewer; tasks and the forecast refresh from the API every 5 minutes (from 0.5, an open driving chain will too), other views refresh when reopened, and the status bar reads **No live updates** (from 0.5, the new layout's status pill will say it; in the previous layout a phone, which has no status bar, will say the same in the sync badge's dialog). See [WebSocket connections](/administration/deployment/#websocket-connections).

## Server-derived capability flags

Every task in the API response carries two read-only booleans for the requesting user: `can_edit` and `can_delete`. They are computed server-side from the **same** predicate the write-permission check enforces (`can_user_edit_task`), so a client never re-implements the rule and the declared capability can never drift from the enforced one. The values reflect the full per-task rule, including the assignee-own case (a Member may edit a task only when they are its assignee or hold a resource assignment on it) and the Product Owner facet (a PO may edit — but not delete — `EPIC`/`STORY` items). `can_delete` differs from `can_edit` only for a Product Owner, who grooms stories but does not delete them.

These flags are advisory for clients (the server still authorizes every write — hiding a control is defense-in-depth, never the only gate). The web app gates the entire task detail drawer off `can_edit`: a user who cannot edit a task sees a fully read-only drawer with a **"View only"** indicator in the header, rather than controls that silently fail on submit. A future admin role-capability matrix view (`GET /projects/{id}/role-capabilities/`) will expose the full role × capability grid for compliance review.

### `can_author` — may this user author the plan at all?

`GET /projects/{id}/` carries a third read-only boolean, `can_author`. Where `can_edit` and `can_delete` answer "may this user change **this row**", `can_author` answers the project-level question that comes before it: **is there an authoring mode to be in.** It is computed from the same predicate the task-authoring endpoints enforce, so — like the per-task flags — the answer a client reads is the answer the server will give.

The rule is *not* "Team Member or above". It is Team Member or above **minus the resource-management band (200–299)**:

```text
role >= Member  and not  (Scheduler <= role < Admin)
```

That exclusion is the whole point of the field, and it is why a client must read it rather than compare ordinals. A Resource Manager sits *above* Team Member on the ladder and is nonetheless refused task content — so the obvious `role >= Member` test gets exactly one role wrong, and gets it wrong in the direction that shows someone a control the server will refuse. The band form (rather than "is this role exactly Scheduler") means an Enterprise custom role registered at 201–299 inherits the same exclusion instead of silently gaining authoring rights the tier beside it does not have.

## Who can see member email addresses

From the 0.5 release, a roster will show a member's email address only to that member,
to a workspace Admin, and to an Admin of that roster (Project Manager (Admin) or above on a
project roster, Program Manager (Admin) or above on a program roster, or team Admin on a
team roster). Viewers, Team Members and Resource Managers will see usernames without
addresses. The current release shows addresses to everyone who can read the roster.

This rule covers roster rows only. The `lead_detail.email` field on project and program
payloads is not covered by it and still reaches every reader of those payloads (#5222).
