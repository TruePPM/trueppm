---
title: "Rate limits and import caps"
description: "API and login rate limiting, the MCP read-surface limits, and the size caps on MS Project, Jira, CSV/Excel and seed imports and on Monte Carlo runs."
documentedFor: "0.5"
---

:::note[Ships in 0.5]
The per-route [request body ceilings](#request-body-ceilings) ship in 0.5. In 0.4
every endpoint parses a JSON body of up to 100 MB (`DATA_UPLOAD_MAX_MEMORY_SIZE`)
and the reference nginx configs allow 110M on every route. The six `TRUEPPM_WS_*` WebSocket Origin, frame-size, frame-rate and message-size settings
`IMPORT_MAX_RESOURCES_CREATED`, `TRUEPPM_IMPORT_MAX_SKILLS_CREATED`, `MC_WALL_CLOCK_BUDGET_SECONDS`, `TRUEPPM_WHATIF_RECOMPUTE_MAX_TASKS` and the two `TRUEPPM_THROTTLE_SCHEDULE_WHATIF_*_RATE` throttles also ship in 0.5. The `TRUEPPM_` prefix on the MS Project, MPXJ, Jira, CSV/Excel, seed-import and bulk-batch limits also ships in 0.5; on 0.4 they are read under the bare names (`MSPROJECT_MAX_ROWS`, `CSV_IMPORT_MAX_ROWS`, `MPXJ_MAX_OUTPUT_MB`, `MPXJ_MAX_HEAP_MB`, `JIRA_IMPORT_MAX_UPLOAD_MB`, `JIRA_IMPORT_MAX_ROWS`, `SEED_IMPORT_MAX_CONCURRENT_JOBS`, `IMPORT_BULK_BATCH_SIZE`, and so on), which 0.5 keeps as deprecated fallbacks. `MSPROJECT_MAX_UPLOAD_MB`, `SEED_MAX_UPLOAD_MB` and `IMPORT_MAX_RESOURCES_CREATED` keep their bare names for now; see [naming and precedence](/administration/configuration/#environment-variable-naming-and-precedence). Every other limit on this page is in 0.4.
:::

## Rate limiting and access

| Variable | Default | What it does |
|----------|---------|--------------|
| `TRUEPPM_THROTTLE_GIT_WEBHOOK_IP_RATE` | `600/min` | Per-IP limit for inbound Git webhooks, in DRF `<count>/<period>` form. Deliberately high: a monorepo push fans out to many hook deliveries from one address, and throttling them drops commit links silently. Lower it only if webhooks are a load problem. |
| `TRUEPPM_FAILED_TASK_BULK_ACTION_MAX` | `500` | Maximum failed background tasks one bulk retry/discard may act on. Bounds a single admin click's blast radius on the queue. |
| `TRUEPPM_PASSWORD_RESET_TIMEOUT` | `1800` | Seconds a password-reset link stays valid (30 minutes). Django's own default is 3 days; this is deliberately much shorter, since the link is a bearer credential sitting in a mailbox. Raise it only if your users routinely hit expiry. |
| `TRUEPPM_RATE_LIMIT_DISABLE_ACK` | _(empty)_ | Acknowledgment sentinel required **in addition to** `TRUEPPM_RATE_LIMIT_ENABLED=false` to actually turn throttling off. Without both, limits stay on and the attempt is logged at CRITICAL — a stray env var cannot silently open a DoS path. See [disabling rate limiting entirely](#disabling-rate-limiting-entirely). |
| `TRUEPPM_WS_ALLOWED_ORIGINS` | _(empty)_ | Comma-separated extra `Origin` values the WebSocket handshake accepts, on top of every host in `ALLOWED_HOSTS`. Use `https://app.example.com` (scheme and port must match) or a bare `.example.com` for a domain and its subdomains. Only needed when the web app is served from a different host than the API. A browser handshake from any other origin is refused. A bare `*` in `ALLOWED_HOSTS` (production with `TRUEPPM_ALLOW_WILDCARD_HOSTS`) disables the Origin check, and `.example.com` admits every subdomain, including any that serve user content. |
| `TRUEPPM_WS_MAX_DELTA_BYTES` | `262144` | Ships in 0.5. Largest schedule-change message (`task_dates_updated`) the server will put on the channel layer. A larger one will be sent without its float-only rows, or as `truncated`, and open pages will re-fetch the tasks instead. Lower it if Valkey is short of memory; see [Real-time messages and Valkey memory](/administration/sizing/#real-time-messages-and-valkey-memory). |
| `TRUEPPM_WS_REQUIRE_ORIGIN` | `false` | A handshake with no `Origin` header comes from a non-browser client (script, integration), so it is allowed by default. Set `true` to refuse those too. |
| `TRUEPPM_WS_MAX_FRAME_BYTES` | `8192` | Largest frame a client may send on a project socket. The server defines no client-to-server message, so a larger frame closes the socket with code 1009. |
| `TRUEPPM_WS_RATE_LIMIT_FRAMES` | `30` | Frames one user may send per window across all of their sockets on one project. Going over closes it with code 4029. |
| `TRUEPPM_WS_RATE_LIMIT_WINDOW_SECONDS` | `10` | Length of the sliding window for the frame budget above. The budget is per (project, user) per API worker process, held in memory, so it is not shared between workers. |

## General API rate limiting

TruePPM applies a **general default rate limit** to every API endpoint that does
not declare its own throttle, so a self-hosted instance has baseline protection
against runaway clients and resource-starvation abuse. Two tunable rates control
it:

| Variable | Default | Applies to |
|----------|---------|------------|
| `TRUEPPM_THROTTLE_ANON_RATE` | `60/min` | Unauthenticated requests, bucketed per client IP |
| `TRUEPPM_THROTTLE_USER_RATE` | `1000/min` | Authenticated requests, bucketed per account |
| `TRUEPPM_THROTTLE_READYZ_RATE` | `2000/min` | The readiness probe (`/api/v1/readyz`) only, bucketed per client IP — see below |
| `TRUEPPM_THROTTLE_SCHEMA_RATE` | `30/min` | The OpenAPI schema route (`/api/schema/`) only, unauthenticated callers only, bucketed per client IP (ships in 0.5) |
| `TRUEPPM_THROTTLE_SCHEDULE_WHATIF_EVALUATE_RATE` | `120/min` | The schedule what-if verdict in `evaluate` mode (`POST /api/v1/projects/{id}/schedule/whatif/`), per account. It runs no critical-path pass and is what the Schedule canvas calls while a drag is held, so it is burst-friendly (ships in 0.5). An API token (the MCP server's credential) is also held to the stacked `TRUEPPM_THROTTLE_MCP_READ_COMPUTE_RATE` bucket (`12/min` by default), so a token's effective `evaluate` limit is 12/min unless you raise that one too; the 120/min is what a signed-in user's canvas gets |
| `TRUEPPM_THROTTLE_BASELINE_VARIANCE_ROWS_RATE` | `120/min` | The baseline variance read with `causes=false` (`GET /api/v1/projects/{id}/baselines/{baseline_id}/variance/`), per account. It runs no critical-path pass and is what the Schedule chart calls after a recalculation to mark what moved. Without `causes=false` the same endpoint counts against `TRUEPPM_THROTTLE_CPM_ON_READ_RATE` (ships in 0.5). An API token is also held to the stacked `TRUEPPM_THROTTLE_MCP_READ_COMPUTE_RATE` bucket (`12/min` by default) |
| `TRUEPPM_THROTTLE_SCHEDULE_WHATIF_RECOMPUTE_RATE` | `10/min` | The same endpoint in `recompute` mode, per account. It runs two critical-path passes per call for API and MCP clients that have no local engine. A separate bucket from `evaluate`, so a script's recompute loop never starves the canvas (ships in 0.5). An API token's calls also count against the stacked `TRUEPPM_THROTTLE_MCP_READ_COMPUTE_RATE` bucket (`12/min` by default), which it shares with the other compute-heavy reads, so on `recompute` alone the 10/min still binds first |

Both use Django REST Framework's `<count>/<period>` syntax, where `period` is
`sec`, `min`, `hour`, or `day` (for example `120/min` or `5000/hour`).

A few behaviors are worth knowing:

- **`/api/v1/health/` (liveness) and `/api/v1/edition/` (the shell's startup
  edition read) are exempt.** They are never counted, so an orchestrator's
  tight liveness loop cannot exhaust the shared limit and trigger spurious pod
  restarts. **`/api/v1/readyz` (readiness) is not exempt** — unlike the other
  two it does a real database and cache round-trip per call, so it gets its
  own dedicated, generous scope (`TRUEPPM_THROTTLE_READYZ_RATE`, default
  `2000/min`) instead of a full exemption, bounding an unauthenticated caller
  who reaches the pod IP directly (the probe path bypasses the Ingress) without
  risking a legitimate, tight readiness loop.
- **Scoped endpoints replace, not stack.** Endpoints with their own stricter
  limit — login, token refresh, Monte Carlo, and the other scoped throttles —
  keep only that specific limit; the general default does not add to it.
- **Exceeding a limit returns `429 Too Many Requests`** with a standard
  `Retry-After` header telling the client how many seconds to wait.
- **Reads that run the scheduling engine have their own, lower limits.** The
  schedule derivation (`TRUEPPM_THROTTLE_CPM_ON_READ_RATE`, 60/min) and the merged
  program schedule (`TRUEPPM_THROTTLE_PROGRAM_SCHEDULE_RATE`, 60/min) recompute the
  critical path on every call. From 0.5, program schedule reads will share one run
  until something in the program changes. A program schedule read at the 5,000-task program
  limit took about 470 ms in testing, so one account at 60/min keeps about half a
  CPU core busy at most. At the general 1000/min limit it would be nearly eight
  cores. Lower these rates further on small API workers. See
  [Optional and advanced settings](/administration/configuration/advanced/).

The throttle count lives in the configured cache (Valkey/Redis in production),
so the limit is shared across all API replicas rather than per-process.

### Disabling rate limiting entirely

Rate limits *tune* how fast callers may go; the **`TRUEPPM_RATE_LIMIT_ENABLED`**
switch decides *whether any throttle applies at all*. It exists so a load test — or
a throwaway benchmarking instance — can measure raw throughput without the
per-account limit tripping. It is **not** for production use.

Turning it off deliberately takes **two** environment variables, in **every**
environment:

```bash
TRUEPPM_RATE_LIMIT_ENABLED=false
TRUEPPM_RATE_LIMIT_DISABLE_ACK=i-understand-this-disables-abuse-protection
```

- Setting `TRUEPPM_RATE_LIMIT_ENABLED=false` **alone does nothing.** Without the
  exact acknowledgment string the request is ignored, rate limiting stays on, and
  the server logs a `CRITICAL` line at startup. A stray flag can never silently
  remove protection — and it never crashes the app either; it fails toward the
  protected state.
- When both are set, **every** throttle is bypassed: the general anon/user limits,
  every scoped endpoint limit, and even the fail-closed offline-sync write-path
  limit. "Off" means off, with no hidden exceptions.
- It is **deploy-time operator config only** — there is no in-app toggle, so an
  authenticated user can never switch off this protection through the API. While it
  is off, the install operator (a Django superuser) sees a persistent red banner
  and a card under **Settings → System** — not every workspace admin, since the
  health endpoint the banner reads is operator-only — and the
  `trueppm.ratelimit.enabled` OpenTelemetry gauge reports `0`, so the state is
  impossible to miss and easy to alert on.

Never set these on a production-facing deployment. Leave `TRUEPPM_RATE_LIMIT_ENABLED`
at its default `true` to keep abuse protection on.

## Login brute-force protection

The login endpoint (`POST /api/v1/auth/token/`) is protected by **two stacked
throttles** — both must pass before credentials are checked, so an attacker is
bounded on two independent axes:

| Variable | Default | Buckets by | What it bounds |
|----------|---------|------------|----------------|
| _(fixed)_ `login` scope | `10/min` | Client IP | Password guessing from a single source address |
| `TRUEPPM_THROTTLE_LOGIN_ACCOUNT_RATE` | `5/min` | Account (hashed username) | Guessing against a single account across **all** source IPs |

The per-account throttle exists because the IP throttle alone only caps guesses
_per source address_. A distributed credential-stuffing attack that rotates
through a botnet or proxy pool gets the full per-IP allowance from every fresh
IP, so the aggregate guess rate against one account is unbounded. The
account-keyed throttle closes that gap: once the per-account rate is exceeded,
further login attempts for that username return `429 Too Many Requests` no matter
how many IPs participate.

- **The username is hashed before it becomes a cache key** — the raw email or
  username is never written to the cache backend.
- **Both success and failure count** toward the per-account bucket, so a normal
  interactive user (well under 5 logins/minute) is never affected while an
  automated attack is stopped quickly. Tighten or loosen the rate with
  `TRUEPPM_THROTTLE_LOGIN_ACCOUNT_RATE` using the same `<count>/<period>` syntax
  as the general rate limits.

Every rejected login also emits a structured `auth.login_failed` audit event on
the `trueppm.auth` logger, carrying the **hashed** username and client IP (never
the raw credential). Ship this logger to your SIEM to alarm on credential-stuffing
bursts — a spike of failures against one `username_hash` from many `client_ip`
values is the distributed-attack signature.

## MCP read-surface rate limiting

The [MCP server](/features/mcp-server/) exposes a read-only view of the OSS API to
`mcp:read` API tokens so an AI agent can query schedules, forecasts, and Monte
Carlo results. Those token reads are rate-limited **per token** so an agent retry
loop — or a leaked read-only token — cannot burn arbitrary server compute. Two
throttles apply:

| Variable | Default | Buckets by | Applies to |
|----------|---------|------------|------------|
| `TRUEPPM_THROTTLE_MCP_READ_RATE` | `120/min` | API token | Every MCP-readable endpoint. From 0.5, also every read by an `api:read` project or program token |
| `TRUEPPM_THROTTLE_MCP_READ_COMPUTE_RATE` | `12/min` | API token | The compute-heavy reads only |

The **compute-heavy** reads — the Monte Carlo what-if, the schedule what-if
verdict (both modes; ships in 0.5), latest Monte Carlo, forecast,
sprint-forecast, the schedule derivation (the "why" behind a computed date), and
the merged program schedule — each run a CPM or Monte Carlo pass per call, so
they stack the tighter `mcp_read_compute` bucket **on top of** the baseline `mcp_read` one.
The allocation check an agent reads (`GET /api/v1/projects/{id}/allocation-check/`, ships
in 0.5) will use the same bucket: it runs no engine pass, but it judges up to 27 candidate
windows per call.
A token calling one of them is bounded by whichever limit it hits first.

A few behaviors are worth knowing:

- **Only token traffic is throttled.** Requests authenticated by a human session
  or JWT pass through untouched — they remain governed by the general
  `TRUEPPM_THROTTLE_USER_RATE` limit above — so tightening these rates never slows
  an interactive user browsing the same views.
- **Each token has its own bucket**, keyed on the token's id. Revoking and
  re-minting a token starts a fresh window, and two agents holding two tokens
  neither share nor starve one budget.
- **Exceeding a limit returns `429 Too Many Requests`** with a `Retry-After`
  header, the same as the other scoped throttles.

Both use Django REST Framework's `<count>/<period>` syntax. Widen them for a
trusted internal agent fleet, or tighten them under load.

### Disabling MCP access entirely

Rate limits bound how fast agents read; the **`TRUEPPM_MCP_ENABLED`** kill switch
decides *whether they can read at all*. Set it to `false` to deny every MCP token
read across the whole instance:

- Every request authenticated by an `mcp:read` token is refused with `403`, even
  though the token still exists and carries the scope — the check is **fail-closed**
  and lives at the single guard chokepoint every MCP-readable endpoint shares.
- **Human session/JWT traffic on the same endpoints is unaffected.** The switch
  gates only the **agent-token (`mcp:read`)** path, so interactive users and the
  web client keep working normally. A member's own full-access (`legacy:full`)
  [personal access token](/features/personal-access-tokens/) is unaffected too —
  it is that person's credential rather than an agent's, and it reaches the
  general API on the same terms as their browser session regardless of this
  switch.
- Each denied read is still recorded in the [agent-action audit
  log](/administration/mcp-server/#agent-action-audit-log) as a `policy` refusal,
  so you retain a trail of what was attempted while access was off.

The default is `true` for backward compatibility. Flip it to `false` when you want
"no agent access on this instance, period" — for a locked-down or regulated
deployment, or as an incident-response lever — then back to `true` to restore it.

## Request body ceilings

Every request body meets a **transport ceiling** before any feature cap sees it.
There are three tiers, and the API enforces them itself — a declared
`Content-Length` over the route's ceiling is refused with `413` and
`code: "request_body_too_large"` before authentication or any database work — so
they hold on every topology, including the default Helm routing where `/api`
goes from the Ingress straight to the API Service:

| Tier | Ceiling | Routes |
|---|---|---|
| default | **2 MB** | everything not listed below — including the sign-in, invite-accept, password-reset and share endpoints |
| bulk | **10 MB** | offline sync push (`/projects/{id}/sync/`), task bulk operations (`/projects/{id}/tasks/bulk/`), inbound task push (`/projects/{id}/task-sync/`), the seed import and its dry run (`/programs/import/`, `/programs/import/validate/`), and the workspace logo |
| upload | **110 MB** | task attachments and the MS Project, Jira, CSV/Excel and risk-CSV file imports |

The upload tier raises the ceiling for **file parts only**. A JSON body on an
upload route is still held to 2 MB, because Django streams uploaded files to
disk past 2.5 MB while it parses a JSON body entirely in memory. The 2 MB
default is also Django's `DATA_UPLOAD_MAX_MEMORY_SIZE`.

Each feature's own cap (`MSPROJECT_MAX_UPLOAD_MB`, `SEED_MAX_UPLOAD_MB`, the
100 MB attachment cap, …) sits below its tier and is what normally rejects an
oversized file, with a `400` that names the limit. The tier is the bare `413`
above it. The tiers are not configurable: raising a feature cap past its tier has
no effect.

The shipped nginx configs (the Docker Compose templates, the web image's
`nginx.conf`, and the Helm web tier) carry the same three tiers as per-location
`client_max_body_size` values, so an oversized body is usually refused at the
edge first. The Helm chart's Ingress follows the same split from 0.5: `2m` on
the main Ingress and the upload ceiling on `<release>-large-body` for the upload
and bulk routes (see [Upload size limits](/administration/helm-values/#upload-size-limits)).
A test in the API suite parses all four configs and the Ingress path list and
fails if they drift from the API's table.

## MS Project import limit

[MS Project import](/features/msproject-import-export/) accepts `.mpp` and
`.xml` files. The upload is bounded on three axes, because file size alone does
not bound either the derived object count or the work converting a `.mpp` creates:

| Variable | Default | Unit | What it bounds |
|----------|---------|------|----------------|
| `MSPROJECT_MAX_UPLOAD_MB` | `50` | MB | Maximum size of a single MS Project import upload |
| `TRUEPPM_MSPROJECT_MAX_ROWS` | `20000` | tasks | Maximum tasks (also applied to resources and dependency links) a single import may contain |
| `TRUEPPM_MPXJ_MAX_OUTPUT_MB` | `512` | MB | Ceiling on the XML MPXJ streams to stdout while converting a `.mpp` to MSPDI XML |
| `TRUEPPM_MPXJ_MAX_HEAP_MB` | `512` | MB | JVM max-heap (`-Xmx`) for the MPXJ conversion subprocess |

This cap was raised from a previously hardcoded 10 MB. An import is read fully
into memory and stored base64-encoded in a single database row (about +33%), so
a 50 MB upload already costs roughly 67 MB of memory and row size — keep the
limit close to the practical MS Project file ceiling rather than maximizing it.

**The byte cap alone does not bound the object graph a request can materialize.**
A 50 MB MSPDI XML file can encode roughly a million tasks, and the importer builds
one `Task` object per row, computes the WBS over all of them, then bulk-creates the
lot — a worker-memory / transaction-time denial-of-service that the byte ceiling
alone does not stop. `TRUEPPM_MSPROJECT_MAX_ROWS` rejects the import outright once the task
count (or resource or dependency-link count) exceeds it, rather than partially
processing an oversized file. 20,000 tasks is far above any realistic
hand-authored schedule.

From 0.5 an MS Project import will also have two fixed limits, on outline depth and on
the length of a calendar exception. They are listed under
[Import limits](/features/msproject-import-export/#import-limits).

**Converting a `.mpp` is a bigger risk than parsing MSPDI XML.** MS Project's
binary `.mpp` format is converted to XML by an external MPXJ (Java) subprocess. A
decompression-bomb `.mpp`, still comfortably inside the 50 MB upload cap, can
expand to multi-gigabyte XML — buffering that unbounded would OOM the worker.
`TRUEPPM_MPXJ_MAX_OUTPUT_MB` streams the subprocess's stdout and aborts past this many
bytes; `TRUEPPM_MPXJ_MAX_HEAP_MB` is a second line of defense that bounds the JVM's own
heap, so even a bomb the byte ceiling hasn't yet caught dies with a JVM
`OutOfMemoryError` (a clean non-zero exit) rather than driving the host into swap.

The import paths (below) share these knobs. `IMPORT_MAX_RESOURCES_CREATED` applies to
CSV/Excel and MS Project imports, not Jira; from 0.5 it will also apply to
[JSON seed](#seed-import-limit) imports:

| Variable | Default | Unit | What it bounds |
|----------|---------|------|----------------|
| `TRUEPPM_IMPORT_BULK_BATCH_SIZE` | `500` | rows | `batch_size` for the shared importer's `bulk_create()` calls |
| `IMPORT_MAX_RESOURCES_CREATED` | `200` | resources | New workspace resources one import may create for people who match nobody on the project's roster or members; the rest get a warning and no row |
| `TRUEPPM_IMPORT_MAX_SKILLS_CREATED` | `200` | skills | New workspace skills one [JSON seed](#seed-import-limit) import may create from resource `skills` and task `skill_requirements`; the rest get a warning and the link is skipped |

Without a `batch_size`, Django would emit one giant multi-row `INSERT` that pins
the whole task/dependency set in a single statement (and can exceed PostgreSQL's
parameter limit); chunking bounds the per-statement memory and parameter count.

:::caution[Do not configure above the hard ceiling]
`MSPROJECT_MAX_UPLOAD_MB` must stay **below 110 MB**, the
[upload tier](#request-body-ceilings) the import routes get at both the API and
the shipped nginx configs. Setting it higher has no effect: the larger request is
refused with `413` before the importer ever sees it. If you run your own proxy,
keep its body limit for these routes at or above your `MSPROJECT_MAX_UPLOAD_MB`.
:::

```bash
# Allow MS Project imports up to 80 MB. Must stay under the 110 MB upload tier.
MSPROJECT_MAX_UPLOAD_MB=80
```

Imported files are stored base64-encoded in an `ImportRequest` row only until
the import is processed, then purged on the schedule set by
`TRUEPPM_IMPORT_RETENTION_DAYS` (default 7 days). See
[Outbox & Record Retention](/administration/retention/) to tune that window.

## Jira import limit

[Jira import](/features/jira-import/) accepts a **Jira Server / Data Center XML
export** (`.xml` only). Like MS Project import, it is bounded on both size and
row count:

| Variable | Default | Unit | What it bounds |
|----------|---------|------|----------------|
| `TRUEPPM_JIRA_IMPORT_MAX_UPLOAD_MB` | `25` | MB | Maximum size of a single Jira XML import upload |
| `TRUEPPM_JIRA_IMPORT_MAX_ROWS` | `20000` | issues | Maximum issues a single Jira XML import may contain |

The size default is lower than the MS Project cap because a Jira issue export is
typically small and, like the MS Project importer, an upload is read fully into
memory and stored base64-encoded in a single database row (about +33%) until the
import is processed. Files larger than the cap are rejected with HTTP 400 before
any parsing happens.

`TRUEPPM_JIRA_IMPORT_MAX_ROWS` exists for the same reason as `TRUEPPM_MSPROJECT_MAX_ROWS` above:
the byte cap does not bound the derived task count, and every issue becomes a
`Task` object built and bulk-created through the same shared importer
(`msproject.importer.import_project`). An import past the row cap is rejected
outright.

```bash
# Allow Jira XML imports up to 40 MB. Same edge cap as MS Project imports: keep it
# under the 110 MB upload tier, or the request is refused before the importer.
TRUEPPM_JIRA_IMPORT_MAX_UPLOAD_MB=40
```

The Jira XML parse goes through `defusedxml` (no entity expansion, no
external-entity resolution), so an XXE / billion-laughs payload is rejected at
parse time — the same unconditional protection the MS Project importer has.

## CSV / Excel import limits

[CSV / Excel import](/features/csv-import-export/) is bounded on three axes, because
size alone does not bound the work an upload creates:

| Variable | Default | Unit | What it bounds |
|----------|---------|------|----------------|
| `TRUEPPM_CSV_IMPORT_MAX_UPLOAD_MB` | `10` | MB | Maximum size of a single `.csv` / `.xlsx` upload |
| `TRUEPPM_CSV_IMPORT_MAX_ROWS` | `5000` | rows | Maximum data rows parsed from one file |
| `TRUEPPM_CSV_IMPORT_MAX_UNCOMPRESSED_MB` | `100` | MB | Maximum *uncompressed* size an `.xlsx` may declare |

The size cap is much lower than the MS Project one on purpose: a spreadsheet
migration is a hand-maintained sheet, not a generated plan, and 10 MB is already
far past what a real one weighs. Like the other importers, an upload is read
fully into memory and stored base64-encoded in a single database row (about +33%)
until it is processed.

The **row cap is a separate limit for a reason**: a 10 MB CSV can encode well
over a million short rows, and the parser builds one task object per row before
anything is written. In 0.5 a file over the cap will be **rejected whole** with a `400`
naming the cap and the file's row count, and nothing will be imported, so an import is
never quietly partial (on 0.4 the rows past the cap are skipped and reported).

```bash
# Allow larger sheets. Keep the upload cap under the 110 MB upload tier,
# or the request is refused before the importer sees it.
TRUEPPM_CSV_IMPORT_MAX_UPLOAD_MB=25
TRUEPPM_CSV_IMPORT_MAX_ROWS=20000
```

**`TRUEPPM_SCHEDULE_TASK_CEILING` (default `2000`) is not a fourth bound here** — the three
limits above reject; this one never does. It is the Schedule's own
[tested-comfortable task count](/administration/sizing/#tested-envelope), and the import
preview compares your existing task count plus this file's tasks against it purely to
warn, not to gate the commit. Raising `TRUEPPM_CSV_IMPORT_MAX_ROWS` does not raise this — they
answer different questions ("how big a file will the parser accept" vs. "how big a
project stays comfortable to open"), and a file well under the row cap can still carry a
project past it.

### Why `.xlsx` has a third limit

An `.xlsx` file is a **zip archive of XML**. TruePPM parses it with `openpyxl`,
which automatically enables `defusedxml` hardening (no entity expansion, no
external-entity resolution) because `defusedxml` is installed — so XXE and
billion-laughs payloads are rejected at parse time.

That protection does **not** bound *decompression*. A 1 MB upload can inflate to
gigabytes and exhaust worker memory while sitting comfortably inside the byte
cap. Before parsing, TruePPM sums the sizes declared in the zip's central
directory and rejects anything above `TRUEPPM_CSV_IMPORT_MAX_UNCOMPRESSED_MB`. The check
reads no member data and runs before any XML parser is invoked.

## Seed import limit

A [JSON program seed](/administration/management-commands/#sample-data--json-seed)
(`POST /programs/import/`, ADR-0109) has its own, much smaller size cap:

| Variable | Default | Unit | What it bounds |
|----------|---------|------|----------------|
| `SEED_MAX_UPLOAD_MB` | `5` | MB | Maximum size of a single JSON program seed payload |
| `TRUEPPM_SEED_IMPORT_MAX_CONCURRENT_JOBS` | `3` | jobs | Seed imports one account may have queued or running at once. `0` disables the bound. |

Seeds are bounded relative to the other importers because they are a different
kind of payload: the largest bundled sample seed is a few hundred KB, so 5 MB is
generous headroom while still bounding the memory a single authenticated import
request can consume. The ceiling is enforced on **both** request shapes — a
`multipart/form-data` upload and a raw JSON body — so it cannot be sidestepped by
posting the document as the body. It is measured against the bytes that actually
arrived rather than a declared `Content-Length`, which a chunked request may omit;
a declared length over the cap is refused before a byte is read. Both shapes sit on
the 10 MB [bulk tier](#request-body-ceilings), so `SEED_MAX_UPLOAD_MB` must stay
below 10. See
[general API rate limiting](#general-api-rate-limiting)
above for the separate `TRUEPPM_THROTTLE_SEED_IMPORT_RATE` /
`TRUEPPM_THROTTLE_SEED_VALIDATE_RATE` throttles that bound *how often* a caller
may hit this endpoint, independent of payload size.

`TRUEPPM_SEED_IMPORT_MAX_CONCURRENT_JOBS` bounds a third, independent thing: how many
imports one account may have **outstanding**. The rebuild runs on a worker, so
the rate throttle alone lets a caller keep adding full subtree builds to the
queue at its permitted rate without ever waiting for one to finish. Over the cap
the endpoint answers `429` with `code: seed_import_concurrency_limit`, which —
unlike a throttle `429` — is cleared by an outstanding import finishing rather
than by waiting out a window. Raise it if your operators legitimately run
imports in parallel; set it to `0` to leave the rate throttle as the only limit.

From 0.5, a seed import will also create at most
`IMPORT_MAX_RESOURCES_CREATED` (default 200) resources. Entries past the cap will
not be created and their task assignments will be skipped. The finished job's
`result_summary` will carry `resources_created`, `resources_created_names`,
`resources_refused_names` and `warnings`. The `import_seed` management command
will print the cap warning. Loading a bundled sample will not be capped.

From 0.5, the same import will also create at most `TRUEPPM_IMPORT_MAX_SKILLS_CREATED` (default 200)
new workspace skills, from a resource's `skills` and a task's `skill_requirements`.
A skill that already exists is reused and does not count. Past the cap the link to
the refused skill is skipped, one warning names the setting and up to three of the
skills, and the result carries `skills_created` and `skills_refused_names`. Loading a
bundled sample will not be capped.

These caps are the abuse bound for a deliberate exception: a seed or MS Project import
creates Directory records and skills without the workspace Admin role that the Directory
endpoints require, because an import has to land its people. The role is not the limit;
the per-import cap is.

The seed document itself is bounded field by field as well as in total: prose
fields (`description`) accept up to 100,000 characters and narrative fields
(`notes`, `goal`, `trigger`, `contingency`) up to 10,000, and the top-level
`accounts`, `calendars`, `resources` and `risks` collections carry item ceilings.
These are schema-level and not configurable; a document that exceeds one is
rejected with a `400` naming the field.

## Monte Carlo simulation caps

These caps bound [Monte Carlo risk analysis](/features/monte-carlo/). They are
resource-safety limits, not edition gates: you can raise or remove them on any
install. `MC_SIMULATION_CAP` and `MC_TASK_CAP` are read from the environment as
`TRUEPPM_MC_SIMULATION_CAP` and `TRUEPPM_MC_TASK_CAP` (an empty value or `0`
removes the cap; Helm: set them under `env:`). The other caps below are Django
settings constants, not environment variables — override them in a Django
settings module; setting bare env vars of the same name has no effect.

A request over `MC_SIMULATION_CAP` or `MC_TASK_CAP` is refused with HTTP 400
`simulation_cap_exceeded`, with `max_runs` and `max_tasks` in the body. Raising
either one raises the memory a single simulation can use, so check the result
against `MC_CELL_CAP` (the ceiling on runs × tasks) and `MC_MAX_CONCURRENT`: a raised
run cap can still be reduced by `MC_CELL_CAP` on a large project.

:::note[Ships in 0.5]
The environment variables and the HTTP 400 refusal ship in 0.5. On 0.4 both caps are
Django settings only, and an over-cap request answers HTTP 402 with `tier: "team"`.
:::

| Setting | Default | What it bounds |
|---------|---------------|----------------|
| `TRUEPPM_MC_SIMULATION_CAP` (`MC_SIMULATION_CAP`) | `1000` | Maximum simulation runs (iterations) per request. The Monte Carlo run endpoint rejects an `n_simulations` above this. |
| `TRUEPPM_MC_TASK_CAP` (`MC_TASK_CAP`) | `5000` | Largest project — by task count — Monte Carlo will run on. A larger project is refused rather than run unbounded. A project at the cap gets 500 runs by default, because `MC_CELL_CAP` (below) bounds runs × tasks. |
| *(derived)* latest-forecast minimum | `100` | Ships in 0.5. A run becomes the project's shared latest forecast only from a Scheduler or above and with at least 100 simulations. When `MC_SIMULATION_CAP`, or `MC_CELL_CAP` divided by the project's task count, admits fewer than 100 runs, the minimum is lowered to that admitted count, so a default Scheduler run on a capped server is stored and `latest/` keeps serving it after its cache entry expires. Not configurable on its own. |
| `MC_LAG_DELTA_CELL_CAP` | `5000000` | Ceiling on the lag-delta table one Monte Carlo simulation may build: distinct dependency type/lag combinations × the project's working-day span, at 4 bytes per cell (5M cells is about 20 MB). A project with too many distinct lag values for its span is refused with HTTP 400 rather than allowed to spike worker memory. Set to `None` to fall back to the scheduler library's 50M-cell default. |
| `MC_CELL_CAP` | `2500000` | Ceiling on **runs × tasks** for one simulation. The two caps above bound each dimension, but memory and run time follow their product: a 5,000-task × 1,000-run simulation (5M cells) peaks around 234 MB of NumPy working set (about 336 MB of process memory) in the process that runs it — the API process in 0.4, which also serves every WebSocket; from 0.5, a Celery worker for a forecast run and still the API process for a what-if, which runs two in a row. At 2.5M cells, a project of up to 2,500 tasks still gets the full 1,000 runs, and a 5,000-task project gets 500. When `n_simulations` is omitted, the run uses the largest count that fits, and the response's `n_simulations` field reports the count actually simulated (`runs` carries the same value and is deprecated). An explicit `n_simulations` above that count is refused with HTTP 400 (`simulation_cell_cap_exceeded`, carrying `max_runs`; on the failed task run for a forecast run from 0.5, in the response for a what-if), never quietly reduced. Set to `None` for no product cap. |
| `MC_MAX_CONCURRENT` | `2` | Monte Carlo simulations one process runs at once. Concurrent requests run on separate threads, so without a bound their memory stacks. A request waits up to 10 seconds for a free slot, then gets HTTP 503 (`simulation_busy`) with a `Retry-After` header. The limit applies per process, so N API workers admit up to N × this value. Ships in 0.5: the forecast run moves to a Celery worker, where a prefork child runs one simulation at a time and never waits on this slot; there the worker's own concurrency (`--concurrency`, shared with CPM recalculation, imports and email) is what bounds simultaneous simulations, and this setting will bind only the what-if and the template preview, which still run in the API process. The what-if runs outside the request's database transaction and will release its database connection before it simulates, so a what-if waiting on this slot holds no connection (#5067). The template preview, unlike the what-if, will keep its database connection while it waits and computes. Set to `None` for no limit. |
| `MC_WALL_CLOCK_BUDGET_SECONDS` | `15.0` | Ships in 0.5. Wall-clock budget, in seconds, for one simulation. The caps above bound cost through the cell count, which tracks run time on a healthy host but not on a slow one or with an unusual calendar. Past the budget the simulation stops at its next phase boundary and is refused with HTTP 503 (`simulation_time_exceeded`, on the failed task run for a forecast run) with no `Retry-After` header; retry with a smaller `n_simulations`. A what-if shares one budget across its two runs. The 10-second slot wait above is not counted. Set to `None` for no limit. The budget needs the scheduler bundled in the API Docker image or `trueppm-scheduler` 0.5 or later: the `trueppm-api` package pins `trueppm-scheduler>=0.4.0,<0.5`, and on a 0.4 scheduler this setting has no effect. |
| `TRUEPPM_TASK_RUN_REAP_MARGIN_SECONDS` | `120` | Ships in 0.5. Seconds added to a task's own Celery `time_limit` before the five-minute stale-run sweep marks a `pending` or `running` task run `failed` because its worker was killed or lost (a forecast run gets `simulation_abandoned`, HTTP 503 in `result_summary`). The sweep covers five task types: Monte Carlo, schedule recalculation, and the MS Project, Jira, and CSV imports; every type except Monte Carlo is marked with the error `task_abandoned`. A `pending` run that has waited in the queue longer than the limit plus the margin is reaped too, and a worker that outlives the sweep does not overwrite the run it marked `failed`. |
| `MC_HISTORY_CAP` | `100` | Forecast-history rows kept per project. The nightly purge trims each project to its newest `MC_HISTORY_CAP` `MonteCarloRun` rows. |
| `CPM_ON_READ_MAX_CONCURRENT` | `2` | Ships in 0.5. Critical-path passes one API process computes inside a request at once: the schedule derivation, the driving chain, the program schedule, the recompute schedule what-if, the network build of the Monte Carlo what-if, the finish causes on the baseline variance and sprint commitment-status reads, the bug-report export, the template preview and the commit of a draft that an accepted dependency from another committed project in its program feeds. The template preview will keep its database connection while it waits and computes. Their per-user rate limits bound each account; this bounds the process, which also serves WebSockets. A request waits up to 5 seconds for a free slot, then gets HTTP 503 (`schedule_busy`) with a `Retry-After` header; the program schedule page refetches after that delay, and a commit answers the same `503` and leaves the project a draft. The baseline variance and commitment-status reads do not fail: they return their rows without causes and set `causes_unavailable`. The limit applies per process, so N API workers admit up to N × this value. A Django settings constant, like the `MC_*` bounds above. Set to `None` for no limit. |
| `TRUEPPM_WHATIF_RECOMPUTE_MAX_TASKS` | `800` | Ships in 0.5. Largest project, in tasks, on which the schedule what-if runs in `recompute` mode. Above it the endpoint answers `200` with `verdict: null` and `reason: "project_above_live_preview_ceiling"` instead of running two critical-path passes inside the request. `evaluate` mode runs no critical-path pass and has no ceiling. The default is 800, not 1,000: measured p95 (50 moves on a dependency chain) was 333 ms at 1,000 tasks and 266 ms at 800 in `recompute` mode, against a 300 ms budget; `evaluate` mode measured 173 ms at 800 tasks. Raise it only on hardware you have measured. |

:::note[Added in 0.3]
`MC_HISTORY_CAP` and the persisted forecast history it bounds (the `MonteCarloRun`
rows) were added in 0.3. `MC_SIMULATION_CAP` and `MC_TASK_CAP` have applied since the
Monte Carlo engine landed in 0.1.
:::

Set any cap to `None` for unlimited. `MC_CELL_CAP` and `MC_MAX_CONCURRENT` protect
the API worker's memory, so size them to your hardware. In the
measured 5M-cell run, the NumPy working set was about 234 MB (about 47 bytes per
cell), and the process's peak resident memory was about 336 MB (about 67 bytes per
cell). Container memory limits
apply to resident memory, so size against the larger figure: keep `MC_CELL_CAP` ×
67 bytes × `MC_MAX_CONCURRENT` well inside the API container's memory limit,
leaving room for everything else the worker holds.
Operators on constrained hardware can lower `MC_TASK_CAP` to keep simulations
cheap.

```bash
# Raise the task ceiling for a large-project deployment.
TRUEPPM_MC_TASK_CAP=10000
```
