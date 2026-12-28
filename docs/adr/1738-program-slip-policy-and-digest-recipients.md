# ADR-1738: The program slip policy is enforced, and a program admin can add digest recipients

- **Status:** Accepted
- **Date:** 2026-12-28
- **Issues:** #676, #2705
- **Extends:** ADR-0120 (cross-project dependencies), ADR-0663 (scheduled digests)
- **Relates to:** ADR-0104 / ADR-1324 (what a program role may read), ADR-0209 (signed links in email), #1675 (external recipients)

## Context

P3M layer: Programs and Projects. OSS: both settings belong to one program and are managed by its
own admin. Nothing here crosses programs or sets org policy.

Two program settings did not do what they said.

- **Slip policy.** The page offered No action, Warn and "Block & escalate" with an escalation window.
  Only `none` had a reader (it silences cross-project slip notices). `block` refused nothing, there
  is no escalation ticket, and nothing read `risk_escalation_days`.
- **Program health digest.** ADR-0663 built it for people who do not sign in, and only the
  recipient could turn it on, from a page behind sign-in.

## Part A: the slip policy (#676)

### A1. The shipped severity enum is enforced as it stands

`none` / `warn` / `block` keep their meaning: how severely to treat a slip. The design handoff's
auto-cascade / PM-approved / notify-only model is **not adopted**. It answers another question (who
moves the successor's dates), which ADR-0120's program pass already settled: an accepted link moves
them. Queued approvals would also overlap the Enterprise approval-routing feature.

### A2. Slip is the baseline chip's figure

A predecessor slips by its forecast finish (`early_finish`) minus its finish in the project's
**active baseline**, in working time, reported in calendar days: the value already served as
`baseline_finish_variance_days`. The issue named `planned_finish`, which is a write-only request key
and not a stored plan. The P80-against-commitment figure is per project, not per task.

No active baseline, no forecast, or finished work means **not slipping**. A `block` policy therefore
protects only projects that have baselined, and the settings page says so. The measure is the
predecessor's *finish* for all four link types.

### A3. `risk_escalation_days` is the threshold

A slip of at least that many days counts, in `warn` and `block` alike. The UI calls it "Counts as
slipping at" because nothing escalates. The column and API names stay: renaming a shipped field
buys nothing.

### A4. The program both ends share decides

A cross-project link is only possible inside one program (ADR-0120 D1), so there is one policy and
no side to pick. It is read per write; there is no cache to go stale.

### A5. Every door that makes a new link calls one function

`cross_project_slip.refuse_slipping_predecessor` runs in `DependencySerializer.validate` for a create
or a re-point, which covers the single endpoint, `tasks/bulk/`, paste-many, task placement and any
agent token, and in the `accept` action. Accepting is what makes a link bind, so a proposal made
before the slip stays pending until the predecessor recovers. It can still be declined.

Imports, templates and seeds write rows directly. Each links tasks of one project or of a program it
is creating, so the policy cannot apply. A test lists those writers and fails on a new one. Sync
upload does not carry dependencies.

Existing links are never touched, so three cases skip the check on purpose:

- **A lag or type edit** is not a new link.
- **Accepting a link that such an edit sent back.** ADR-0120 D2 returns an accepted link to pending
  when the editor does not schedule the successor's project. Checking the policy there would disable
  a working link for as long as the predecessor is late. `Dependency.previously_accepted` records
  that the link was accepted between the same two tasks. It is a column because history rows are
  purged after `HISTORY_RETENTION_DAYS`. Accepting or re-pointing the link clears it. The migration
  marks links already waiting at upgrade from the history that remains.
- **A restore from the trash.** `revive_dependency_tombstones` calls no policy check: the link existed
  before and comes back as it was. One that was still pending returns pending, and accepting it is
  checked like any proposal.

Deleting a link and making it again is a new link.

### A6. What a refusal discloses

A program member may propose a link onto a task in a project they cannot open. The `422
cross_project_slip_blocked` body is identical for everyone: the program's threshold, no task, no
project, no date, no slip figure. It runs after authorization, so a caller with no access still gets
the same 403 either way. **Accepted residual:** the refusal itself says "at least N days late". Such
a caller already sees that task's forecast finish on the link card (ADR-0120 D5).

### A7. `warn` on the overview

`warn` already told successor assignees when their work moved. It now also adds
`summary.slipping_cross_project_link_count` to the program rollup, shown on the Cross-project links
tile. Same scope as the tile's own count: only projects the caller is on. `none` returns `null`.

## Part B: digest recipients (#2705)

### B1. A recipient is a row owned by the program

`ProgramDigestRecipient(program, user, added_by, opted_out_at)`, unique on program and user. Not a
write to the person's `NotificationPreference`: a preference spans every program they are on and
belongs to them. Program Manager or above lists, adds and removes, at
`/programs/{id}/digest-recipients/`. Reading has the same floor because the list says who opted out.
It sits in the existing **Cadence** settings section, not a new one: it is a weekly program rhythm.

Only a **live member of that program** with an **active account** and an email address can be added.
There is no field for an address (#1675).

### B2. The email covers one program and is written for its reader

It is the existing builder limited to that program, with the recipient as viewer. The cost line and
the driving project stay gated on *their* roles, so the email never says more than the app would show
them. It uses their own weekly slot, skips them while Do Not Disturb is on, and is not sent when their
own subscription already emails them. `NotificationDigestRun` keyed by program makes it once a week.

The queued `Notification` row is the email outbox. It is stored as read, so someone who did not ask
for it gains no unread notice.

### B3. Leaving the program ends it

Membership and account state are checked when the digest is built **and** again when the queued email
is sent. The hourly sweep also deletes rows whose membership has ended, so rejoining the program does
not silently resume the email. That holds for someone who rejoins before the sweep runs: every check
asks for a membership unbroken since the row was made (`reinstated_at` and `joined_at` no later than
the row's `created_at`), not only a current one. An admin who wants them back adds them again, which
makes a new row. A closed program sends nothing: its list can no longer be changed.

### B4. Opting out wins

The email ends with who added the reader and a link to stop. Opting out stamps `opted_out_at`, and
the row stays as the record of the refusal: an admin cannot remove it, and adding that person again
is refused with `409 recipient_opted_out`. The opt-out locks the row, so a removal or sweep at the
same moment cannot erase it. The person can still turn the digest on themselves.

### B5. The unsubscribe link (threat model)

The one anonymous write surface here.

| Threat | Mitigation |
|---|---|
| Spoofing: guessing or forging a link | `django.core.signing` value over program and user id with its own salt. A token for anything else does not verify. |
| Tampering: reusing it for more | It can only set `opted_out_at`. It is not a session, reads nothing and cannot opt anyone in. |
| Scanners that prefetch links | The email links to a page. Only a `POST` from its button changes anything; `GET` on the API is 405. |
| Disclosure: enumeration | Every validly signed token gets the same 200, whether the row is active, stopped, removed or its user deleted. Every bad one gets the same 400. The page names no program or person. |
| Disclosure: token in logs | It sits in the URL fragment, as in the password-reset link, so no server or `Referer` sees it. It is added when the email is sent and never stored in the inbox row. |
| Repudiation | `added_by`, `created_at` and `opted_out_at` are stored; adds, removals and opt-outs are logged. |
| Denial of service | Scoped anonymous throttle; at most one row per program and user. |
| Elevation: an admin using it to email strangers | Program members only, no address field, opt-out is final for admins. |

**Accepted residuals.** The link does not expire, because an old email must still work. Anyone the
email is forwarded to can stop it. RFC 8058 one-click is not advertised: it needs an API URL that
takes a bare POST with the token in the path, which this design avoids; `List-Unsubscribe` carries the
page. Without `FRONTEND_BASE_URL` there is no link to put in the email, so adding a recipient is
refused and nothing is sent.

## AI review

Slip, threshold and the refusal are server facts with a stable `code`, so an agent can explain a
refusal. The new count is withheld from an agent without Baselines or Dependencies access. Recipient
management needs a person's session: an agent choosing who receives email is not a capability wanted.
Nothing recommends or makes a scheduling decision.

## Consequences

- A program already set to `block` starts refusing on upgrade. That is what the setting said; the
  changelog calls it out.
- The enum label becomes "Block new links" in Django admin and the OpenAPI description. The stored
  value stays `block`.
