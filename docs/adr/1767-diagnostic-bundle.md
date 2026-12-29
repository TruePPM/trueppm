# ADR-1767: An operator-built, allowlisted diagnostic bundle that nothing transmits

- **Status:** Accepted
- **Date:** 2026-12-29
- **Issue:** #2398
- **Relates to:** #2392 (report-a-bug link), #4689 (redacted schedule export), #2109 (export
  health), #2082 (stack-trace exposure), ADR-0172 (System Health)

## Context

The report-a-bug dialog opens the tracker with what fits in a URL: version, edition, route,
browser. "Recompute is slow" or "sync is stuck" needs the instance's shape as well: counts,
migration heads, queue depths, recent error signatures. Maintainers ask for those by hand, and
most reporters drop out.

Two things already shipped and are not repeated here. #2392 is the dialog. #4689
(`scheduling/bug_report.py`) exports **one project's schedule** for a wrong date, to that
project's Schedulers. This record is about **the instance**, for whoever runs it.

## Decision

1. **One builder, two doors.** `observability/diagnostics.py` returns a dict. The dialog reads it
   from `GET /api/v1/health/diagnostics/`; `manage.py diagnostics dump` prints it.
2. **The schema is the allowlist, and it checks values as well as keys.** `SCHEMA` maps every
   key to a type and a check. An unlisted key is dropped and a failing value becomes `null`. No
   check accepts free text: a string must be a version, a known edition, a commit hash, a
   timestamp, a TruePPM app or migration, or a module or exception class that exists in a fixed
   list of published packages. The OpenAPI shape is generated from the same table.
3. **Error signatures are read from the stored traceback, never copied.** Only
   `File "…", line N` (up to the exception line) and the class line are parsed. A frame must name a
   real module file and a line inside it, and a class must be a real exception class. A message that
   imitates a whole traceback block can still name such a location, so it can add a false frame, but
   no text and no number larger than that file's line count.
4. **The install operator only** (`IsWorkspaceOperator`, a superuser), the same gate as System
   Health and the dead-letter queue, which already serve these facts. It is stricter than
   `IsWorkspaceAdminStrict`: a workspace Admin cannot read queue depths today, and this must not
   become the way around that. API tokens are refused, and so is a read-only demo.
5. **The whole text is reviewed before a file exists.** The dialog shows, copies and saves one
   string. The command prints it, asks, and creates a new `0600` file.
6. **No setting.** Nothing to enable, so nothing an upgrade can enable.

### What "no network request" means here

The issue asks that building, reviewing and saving make no network request, and also that the
file carry queue depths, which live in Valkey. Both hold under one reading: **no connection
leaves the instance.** The builder talks to the instance's own PostgreSQL and Valkey; the browser
makes one read of the instance's own API, when the operator presses the button. Reviewing,
copying and saving make none, and work offline. Tests record every socket the builder opens and
run the save step with the browser offline.

### Left out on purpose

- **Node version.** The issue lists it. No Node process runs in an install; the web app is
  static files built in CI.
- **A boards count.** There is no board table. `customized_boards` counts configured ones.
- **`DJANGO_ADMIN_ENABLED`** and similar, which tell a stranger where to push.

## Threat note (STRIDE)

| | Threat | Answer |
|---|---|---|
| Spoofing | A stolen API token reads the bundle | Tokens are refused; a session is needed |
| Tampering | A crafted task failure plants text in the bundle | Values must resolve to real modules and classes; nothing is copied from a message |
| Repudiation | Who built one? | Not recorded. The caller can already read more on System Health, and the bundle identifies nobody |
| Information disclosure | The file is posted in public | The allowlist, plus full review. Counts, versions and queue depths remain, and the page says to read before posting |
| Denial of service | Repeated builds | Operator only. Fixed number of queries, 200 dead letters read, 2 s Valkey timeout; the model check is computed once per process |
| Elevation of privilege | A project creator or workspace Admin reads instance internals | `IsWorkspaceOperator`, pinned in the role-route matrix |

Residual: a fork that adds modules or migrations *inside* the `trueppm_api` package can have
their names in its own bundle. They are visible in the review step.

## Consequences

- Adding a field means editing `SCHEMA`, the pinned test, the admin table and
  `SCHEMA_VERSION`, with a changelog fragment. The test fails until the first four agree.
- Anything that sends such data on a schedule needs its own consent and its own code path. It
  must not import this one.
