# ADR-1813: Read a person's own Jira worklogs into their timesheet

## Status

Accepted (2027-01-01)

> **Implementation status (2027-01-01):** Built, to ship in 0.5, in the same release as ADR-1810:
> the Jira client, worker and `read_time` option (`integrations/`), the tables, the week over the
> API, submitting and approving (`timetracking/external_time.py`), matching (`external_match.py`
> and the Jira import), the reviewer's figures and exports (`report_weeks.py`) and the screens.

## Context

**P3M layer:** Operations. **Edition:** OSS, by the personal read-only carve-out in ADR-0097: a
person's own account, one way, nothing written back.

Some teams must log time in Jira. Today they type it twice or leave their TruePPM timesheet
empty. #5673 asks to read what they already logged. It also covers AC4.18 and the Jira parts of
AC4.19 on #3358.

Facts that shape the design:

- A connection exists, with a token, a 15-minute poll and a 60-second limit on manual refreshes
  (ADR-0097; `integrations/tasks.py`, `integrations/services.py`).
- Atlassian's published OpenAPI file for Jira Cloud, read on 2027-01-01, says three things.
  `/rest/api/3/search`, which the existing pull uses, is "currently being removed"
  (CHANGE-2046). Its replacement, `/rest/api/3/search/jql`, pages by token. The worklog endpoint
  takes a start and end time but **has no author filter**.
- Jira puts only the first 20 worklogs of an issue in a search result, according to Atlassian's
  community forum.
- Our HTTP client read 256 KB of an answer and ignored the rest (`integrations/http.py:80`).
- **Data Center**, read on 2027-01-01 in Atlassian's documentation, not tried against a live Jira:
  - The REST reference for Jira Software Data Center 10.0 keeps `/rest/api/2/search`, with a
    `startAt` and a `total`, and does not mark it deprecated.
  - Its worklog endpoint takes **no parameter but the issue**: no dates, no author and no paging.
    It always answers with every worklog of the issue. It answers 404 when the issue is missing or
    hidden from the user. It leaves worklogs out when the project hides the *Log work* field.
  - `/myself` returns `key` and `timeZone`, and a worklog's author carries the same `key`.
  - A personal access token (Jira 8.14 and later) is sent as `Authorization: Bearer` and has its
    owner's permissions. It has no scopes.
  - `worklogAuthor` and `worklogDate` exist in JQL only while time tracking is on. `worklogDate`
    compares days in the **server's** time zone.
  - Since Jira 9.0 the search index holds only the **100 newest worklogs of an issue**, unless the
    administrator sets `jira.safeguards.indexing.issue.worklogs`.
  - A 429 may come with `retry-after`, when the administrator has turned rate limiting on.

## Who decided what

### The maintainer (#5673 and the #3358 comments, 2027-01-01)

- It ships with the new log time form, in 0.5, and is off until the person turns it on.
- Only worklogs the person wrote are stored or shown. Nothing is written to Jira.
- The time is marked "in Jira", is read-only here, and counts in day and week totals. An issue
  with no matching task gets its own row under "Jira".
- Time in both places on one task and day is pointed out, with a way to remove the TruePPM entry.
- A reviewer sees it only in a submitted week, shown apart. A change in Jira after approval is
  flagged to the person and never alters the approved week.

### This record

The issue left three things open: how the time is stored (§1), what turning it off does (§6) and
which Jira permission it needs (§3). This record settles them, and everything else in the
Decision section.

**One acceptance criterion cannot be met as written.** AC4.18 says no one else's worklogs are
requested. Jira returns every worklog of an issue, so other people's rows reach the worker. The
closest we can get is §3: ask only about issues the person logged time on, only for the days
needed, and drop other people's rows in memory. The maintainer should confirm that this is
acceptable.

## Decision

### 1. A separate read-only copy, not time entries

| What reads time | If Jira time were `TimeEntry` rows | With a separate copy |
|---|---|---|
| Approval | The approved-week lock would refuse Jira's later change, or a way around it would alter approved hours | Reads what was submitted (§5) |
| Project export (`export_bundle.py`) | Every project admin would get the person's Jira hours | Not read |
| Project cost (`cost.py:477`) | A personal switch would move a project's actual cost | Not read |
| Sync (`sync/views.py:583`) | Every pull would rewrite rows and advance the project's sync position | Not read |
| Edit history (ADR-1810) | Jira's edits would fill the person's history | Not read |
| The rule that project time has a task | An issue with no matching task could not be stored | Allowed |

Three tables in `timetracking`, which is the lower layer. The `integrations` worker calls down
into it.

- **`ExternalTimeEntry`**: the live copy, one row per worklog, with the issue key and title, day,
  minutes and the matched task if any. Unique per person, source and worklog id. Minutes are kept
  as Jira states them, and one worklog can be longer than a day.
- **`ExternalTimeState`**: one row per person and source, with the Jira account, its time zone,
  how fresh the copy is, and a status.
- **`SubmittedExternalTime`**: the copy taken when a week is submitted (§5).

Jira time is **not** in project cost in 0.5. That leaves a project's actual cost short of hours
logged only in Jira, and the docs say so.

### 2. Matching an issue to a task

A match is an `InboundTaskLink` with source `jira` and the issue key, in a live project where the
person is a Member or above today. The project's task push writes these links. The Jira import
does not keep the key at all (`jiraimport/parser.py:211`), so it starts to write them.

- No link, or links to more than one task: the time is unmatched and has its own row. We do not
  guess by title.
- Tasks imported before this change have no link and stay unmatched.
- Matching runs on every read of time, so losing access to a project unmatches its time at the
  next one.
- A later task push with the same key now updates the imported task, where it used to add a
  second one. That is a behavior change and goes in the changelog.
- A push without a status used to move an existing task to the backlog. That would now take an
  imported task out of the schedule, so such a push leaves the status as it is.
- A project has one live link per key. Importing an issue again leaves the link with the task
  that has it, unless that task is in the trash.
- Submitting a week matches its rows again first, so the submitted copy has today's match.

### 3. What is asked of Jira

1. `/myself` gives the account (`accountId` on Cloud, `key` on Data Center) and its time zone. If
   the account differs from the stored one, the copy is cleared first.
2. A search for `worklogAuthor = currentUser()` in a span of days, asking for the title only. A
   day is added on each side, because Jira compares days in the server's time zone. If the
   connection names projects, the search is limited to them: the person chose which projects may
   leave Jira. The connection's own JQL is not used, because it selects assigned work. So a filter Jira Cloud
   refuses stops the items only: the pull flags the connection and still reads time.
3. The worklogs of each issue found. On Cloud the request names the span. Data Center cannot, so
   the whole list of the issue arrives there. Rows whose author is not that account are dropped
   before anything is stored, logged or put in an error.

**Permission.** No new one, and no administrator right. The person's own token needs *Browse
projects* on the issue's project, plus the issue's security level if it has one. A worklog limited
to a role or group is returned only to its members. A Cloud token with scopes needs
`read:jira-work` and `read:jira-user`, as the connection does today. A Data Center personal access
token has no scopes and carries the person's own permissions.

**Time tracking switched off.** The search then answers 400 and, on Cloud, the worklog request
404. Both can have other causes, so the worker asks Jira's `/configuration` before it says that
time tracking is off.

**The day** is the worklog's start in the time zone of the Jira profile, so it is the day the
person sees in Jira. If Jira names no zone we know, it is the UTC day.

**How often.** A pull that a person or an opening page asks for reads time. The background poll
reads it only when the last successful read is an hour old or more, or the last read failed. A
read can hold a worker slot for up to 60 seconds, and the shipped chart has two slots for both
queues.

**Limits.** Each read covers the last 15 days, then older 15-day spans in turn while time allows,
back to 60 days, which is also how far back TruePPM accepts time by default. The order of the older
spans changes every quarter of an hour, so a pull that always runs out of time still reaches them
all. It stops at 100 issues per span or 45 seconds. A span read to the end removes rows that are gone from Jira. An interrupted one
adds and updates but never removes, and the status says it is incomplete. A 429 is obeyed through
`Retry-After`, shared with the issue pull. A worklog answer may be up to 2 MB. An issue with a
larger one is skipped and counted. Reading time never changes the connection's own state: a
refusal there shows as the time status, and the next issue pull finds out whether the token works.

**Known gap on Data Center.** If 100 newer worklogs were added to an issue after the person's, the
search no longer finds their time on it and the live copy loses it. Submitted weeks are not
affected. The docs say so and name the administrator's setting.

**Text from Jira is untrusted.** Keys must look like issue keys. Titles lose control characters
and are cut at 255. Links are built from the connection's own address and the key, never taken
from the answer. Worklog comments are neither kept nor shown.

### 4. Where it shows

`GET /me/time-entries/` returns these rows among the others with `source: "jira"`,
`read_only: true` and an `external` object (key, title, link). Totals include them. A row with no
task has the cell key `jira:<key>|<date>`. Changing or deleting one answers 403
`entry_read_only`. Days with time in both places are listed in `double_counted`.

An agent token gets the hours and the key with `title_withheld: true`, because a title is text
that someone else wrote. Rows on a project closed to agents are left out, as entries are.

A row loses its match when the person leaves the project or is made a Viewer, and when the task
or the project is deleted. It must not reach an agent that way, so an unmatched row is left out
when any project that links its issue is closed to agents, whatever the person's role there, or
a project it was last matched to for this person is. Both copies keep that project as a plain
id, `matched_project_id`, which a purge cannot blank. The filter looks at every row of the issue
in both copies, whatever the week, because worklogs read after the match was lost never had one.
`ExternalTimeState.matched_projects` keeps the same fact by issue key and is not cleared when
reading is turned off or the account changes, so the hours stay withheld when they are read
again. A project that is gone counts as closed.

**Limit.** An issue that was never matched for this person (they were a Viewer, or it led to more
than one task) is known only by its links. If the task or project that held them is permanently
deleted, an agent can read the key and hours.

**Freshness.** Opening My Work, the timesheet or the phone's day list asks for a refresh when the
copy is more than 5 minutes old, through the existing `POST /me/connections/jira/sync/`. Reading
never starts a pull. Each place shows how old the copy is.

### 5. Submitting and approving

Submitting copies the week's Jira rows into `SubmittedExternalTime` in the same transaction: key,
day, minutes, task and project, and no title. Submitted and approved weeks are always read from
that copy, by the person and the reviewer. The digest that guards approval covers it too.
Submitting again replaces it, and withdrawing removes it.

If Jira later differs, the week says so to the person. An approved week also puts one item in
their Inbox: at approval if Jira differed by then, otherwise when it first does. The difference is
worked out from the two copies on each read, by issue and day, so a change that is undone in Jira
is no longer one. Weeks submitted before the option was turned on are never flagged. Turning it
off and on, or another account, starts the live copy from nothing, so weeks submitted before that
are not flagged either: an empty copy would look like deleted hours.

The reviewer sees Jira hours as their own figure. For an issue with no matching task they see
hours only, without key or title, since they may not have access to it in Jira.

### 6. Turning it off

The option is `read_time` on the connection, off by default, including for people who are already
connected.

| Week | Turned off or disconnected | Token expired or Jira unreachable |
|---|---|---|
| Not submitted, or returned | The Jira rows leave at once and the totals drop | The last copy stays, marked with its age |
| Submitted | Keeps the submitted copy until withdrawn or submitted again | The same |
| Approved | Keeps the submitted copy | The same |

The live copy is deleted in the same transaction as the switch, the disconnect, or a change of
Jira address or account. What stays is the state row, with the issue keys that were matched to a
task and the ids of their projects (§4). It holds no hours, days or titles, is shown to no one,
and goes with the account.

### 7. The issue search moves too

Both reads use `/rest/api/3/search/jql` on Cloud. Without this, the existing My Work pull stops
working wherever Atlassian has finished the removal, and this feature with it. Data Center keeps
`/rest/api/2/search`.

## Threat model

**Assets:** the Jira token (already held), the person's Jira hours, other people's worklogs while
in memory, issue keys and titles, and approved hours.

```text
Jira: text by others, rows by others
  │  HTTPS, egress guard, size limit              ── boundary 1: outside to worker
  ▼
worker: keep own rows, clean text ──▶ ExternalTimeEntry (the person only)
                                        │  submit: copy without title
                                        │                 ── boundary 2: person to reviewer
                                        ├──▶ SubmittedExternalTime ──▶ reviewer: hours
                                        │                 ── boundary 3: person to agent
                                        └──▶ agent token: hours and key, no title
```

| STRIDE | Threat | Severity | Answer |
|---|---|---|---|
| Spoofing | The token is replaced by another account's, and its hours mix in | Medium | The account is compared on every pull and the copy cleared (§3) |
| Tampering | A later change in Jira alters approved hours | High | Submitted weeks read a fixed copy (§5) |
| Tampering | A title runs as a formula in an export | Medium | Titles are not exported, and every cell passes the formula guard |
| Repudiation | "I never logged that" | Low | The worklog id, key and time read are kept, and the person sees them |
| Information disclosure | Another person's worklog is stored, logged or shown | High | Filtered on account id before storage. A test feeds mixed authors and checks the database, the logs and the errors |
| Information disclosure | Project admins see a person's Jira hours | High | No export, cost, sync or broadcast reads the tables, and a test holds that list |
| Information disclosure | A reviewer learns the title of a restricted issue | Medium | Key and title are never given to them |
| Denial of service | Long worklog lists, rate limits or slow answers hold a worker | Medium | The limits in §3, and the status says what is missing |
| Elevation of privilege | A token given for My Work starts reading time | Medium | A separate option, off by default, also for existing connections |
| Elevation of privilege | A title instructs an agent | High | Withheld from agent tokens (§4) |

**Top three risks:** another person's rows kept by mistake, approved hours that move, and Jira text
reaching an agent. No new host is contacted, so the address checks of ADR-0097 still hold.

**SOC 2:** CC6.1 (who may read), CC6.7 (data from outside), CC7.2 (status and failures), PI1.3
(approved hours stay as submitted), P4.3 (deletion when turned off, except the matched keys in §6).

**AI review:** the hours, their source, age and status are server facts an agent can read. Agents
cannot change them. Titles are withheld. No finding is left open.

## Alternatives considered

| Option | Why not |
|---|---|
| Store them as `TimeEntry` with `source: "jira"` | §1 |
| No submitted copy, only the live one | An approved week would change with Jira, or vanish on disconnect |
| A time entry the person creates from each worklog with one click | They would still be entering it twice, and the two would drift apart |
| Worklogs inside the search result | Cut at 20 per issue, and larger than our size limit |
| Jira's "recently updated worklogs" feed | It lists everyone's, so it requests more of other people's data |
| Match by title when there is no link | A wrong match puts hours on the wrong task without anyone noticing |
| The day in the TruePPM or UTC time zone | Evening work would land on another day than Jira shows |
| Count it in project cost | One person's switch would change a number others budget with. Can be revisited with a project-level decision |
| Keep the Jira rows after turning it off | The person withdrew access. Only what they submitted stays |

## Consequences

- People who log in Jira can submit a complete week without typing anything again.
- Jira time and TruePPM time are two sources that reports have to add up, and the API shows both.
- Actual cost does not include Jira hours.
- The worker asks for the account, then makes up to four more searches and one request per issue
  found on each read of time.
- Matching is only as good as the links. Projects imported earlier show their time under "Jira".

## Implementation notes

- **Layer and packages:** Operations; `api` (`timetracking`, `integrations`, `jiraimport`,
  `msproject`), `web`, `mcp`.
- **Migration:** `timetracking`, after 0009: three tables, the matched projects, and `external_as_of` and
  `external_change_notified_at` on `TimesheetSubmission`. Additive.
- **API:** the fields in §4, `read_time` on the connection, Jira figures in `/me/reports/` and its
  exports, and the code `entry_read_only`. Old clients see rows with a `source` they do not know,
  which the schema tells them to expect.
- **Frozen by:** the OpenAPI drift check, the documented-codes check, and a test listing every
  module allowed to read the three tables.
- **OSS or Enterprise:** OSS. A connector set up by an administrator for a whole organization, or
  one that writes to Jira, is Enterprise.

### Durable Execution

1. **Broker down:** the existing `ExternalSyncRequest` row waits and is sent later.
2. **Drain task:** the existing external sync drain.
3. **Orphan window:** has to stay above the task's hard limit, which rises from 30 to 60 seconds.
4. **Service layer:** `integrations/tasks.py` calls `timetracking/external_time.py`.
5. **API response:** a manual refresh answers 202 as today. Reading time never waits for Jira.
6. **Outbox cleanup:** the existing purge of request rows. Live copies go with the option, the
   connection or the account.
7. **Idempotency:** rows are written by worklog id, in a transaction that checks the option again.
8. **Failures:** a refused token stops pulls until the person reconnects, a 429 waits, and anything
   else is tried at the next poll. The last copy stays and shows its age.

### On Acceptance

`scripts/adr-accepted-issue-sweep.py --adr 1813`, run on 2027-01-01: 0 open issues to correct.
