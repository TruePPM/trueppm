---
title: Diagnostics File
description: The diagnostics file a workspace operator can attach to a bug report, with every field it can contain, how to build it, and what it never includes.
documentedFor: "0.5"
---

:::note[Ships in 0.5]
The diagnostics file will ship in 0.5. On the current release, copy what a maintainer asks for
from [System health](/administration/system-health/) by hand.
:::

Some bugs depend on the shape of an install: how many tasks it holds, which migrations it has
run, whether a queue is backed up. The **diagnostics file** will put those facts in one small
JSON file that you can attach to a bug report.

**TruePPM will never send it.** You build the file, read all of it, save it, and attach it
yourself, or you don't. There is no schedule and no setting to turn on, so an upgrade cannot
turn one on for you.

## Build the file

You need a **workspace operator** account (a Django superuser), because the file describes the
whole install. A project Owner and a workspace Admin are not enough. API tokens are refused, and
so is every account on a read-only demo.

**In the app:**

1. Open the account menu and choose **Report a bug**.
2. Select **Include diagnostics**. The whole file appears in the dialog.
3. Read it, then select **Save file** (or **Copy**).
4. Attach the file to your report in your tracker. The report text itself does not change.

If you turned off **Report a bug** under **Settings → Feedback**, use the command instead.

**On the server:**

```bash
docker compose exec api python manage.py diagnostics dump
```

This prints the file. Add `--output PATH` to also write it: the command shows the contents and
asks before it creates the file, readable only by you, and it never overwrites one.

**Over the API:** `GET /api/v1/health/diagnostics/`, from a signed-in operator session.

Building the file reads this install's own PostgreSQL and Valkey and connects to nothing else.
In the app, your browser asks your own TruePPM server for it once; reading, copying and saving
it make no request.

## What it contains

Every field the file can hold is listed here. Fields with `[]` repeat. A value that could not be
read, or that does not look like what the field expects, is `null`, so you can still build a file
while Valkey is down.

| Field | Type | Meaning |
|---|---|---|
| `schema_version` | integer | Version of this field list. Changes whenever a field is added, removed or redefined |
| `generated_at` | string | When the file was built, in UTC |
| `versions.trueppm` | string | TruePPM version. `null` when the install reports a private build label |
| `versions.edition` | string | `community` or `enterprise` |
| `versions.build_sha` | string | Commit the image was built from |
| `versions.python` | string | Python version |
| `versions.postgresql` | string | PostgreSQL version, without the distribution build |
| `versions.valkey` | string | Valkey (or Redis) version |
| `migrations.models_match_migrations` | boolean | What `makemigrations --check` would say: `true` is clean |
| `migrations.database_ahead` | boolean | The database has migrations this image does not ship |
| `migrations.heads[].app` | string | TruePPM app. Third-party and private apps are left out |
| `migrations.heads[].head` | string | Newest migration this image ships for the app |
| `migrations.heads[].unapplied` | integer | How many of the app's migrations the database lacks |
| `counts.projects` | integer | Projects. Like every count here, it leaves out deleted rows |
| `counts.tasks` | integer | Tasks |
| `counts.dependencies` | integer | Dependencies |
| `counts.resources` | integer | Resources |
| `counts.sprints` | integer | Sprints |
| `counts.customized_boards` | integer | Boards with customized columns. Every project has a board |
| `queues.default_queue_depth` | integer | Jobs waiting on the default Celery queue |
| `queues.heavy_queue_depth` | integer | Jobs waiting on the heavy queue. `null` when the install uses one queue |
| `queues.beat_heartbeat_age_seconds` | integer | Seconds since Celery Beat last reported |
| `queues.schedule_outbox_pending` | integer | Schedule recalculations not yet handed to a worker |
| `queues.schedule_outbox_dead` | integer | Schedule recalculations that gave up |
| `queues.workflow_outbox_pending` | integer | Workflow steps not yet handed to a worker |
| `queues.workflow_outbox_dead` | integer | Workflow steps that failed, including ones waiting for a retry |
| `queues.dead_letter_parked` | integer | Failed background jobs waiting for an operator |
| `telemetry_export.enabled` | boolean | OpenTelemetry export is switched on |
| `telemetry_export.configured` | boolean | An export address is set. The address is not included |
| `telemetry_export.traces_last_export_age_seconds` | integer | Seconds since traces were last exported |
| `telemetry_export.metrics_last_export_age_seconds` | integer | Seconds since metrics were last exported |
| `error_signatures[].exception` | string | Error class, such as `django.db.utils.OperationalError`, or `other` |
| `error_signatures[].occurrences` | integer | Recent failures with this class and these lines |
| `error_signatures[].last_seen_age_seconds` | integer | Seconds since the latest one |
| `error_signatures[].frames[].module` | string | Code module the error passed through |
| `error_signatures[].frames[].line` | integer | Line number in that module |
| `settings.DEBUG` | boolean | Value of the setting |
| `settings.RATE_LIMIT_ENABLED` | boolean | Value of the setting |
| `settings.VALKEY_SENTINEL_MODE` | boolean | Value of the setting |
| `settings.TRUEPPM_MCP_ENABLED` | boolean | Value of the setting |
| `settings.TRUEPPM_PUBLIC_BOARD_SHARING_ENABLED` | boolean | Value of the setting |
| `settings.TRUEPPM_READYZ_ALLOW_DB_AHEAD` | boolean | Value of the setting |
| `settings.SCHEDULER_SELFCHECK_ENABLED` | boolean | Value of the setting |
| `settings.MC_SIMULATION_CAP` | integer | Value of the setting. `null` means no limit |
| `settings.MC_TASK_CAP` | integer | Value of the setting. `null` means no limit |
| `settings.SCHEDULE_TASK_CEILING` | integer | Value of the setting |
| `settings.WHATIF_RECOMPUTE_MAX_TASKS` | integer | Value of the setting |
| `settings.TRUEPPM_BEAT_STALE_SECONDS` | integer | Value of the setting |
| `settings.TRUEPPM_SYNC_BATCH_MAX_ROWS` | integer | Value of the setting |
| `settings.TRUEPPM_SYNC_PULL_PAGE_SIZE` | integer | Value of the setting |
| `settings.TRUEPPM_PROJECT_SOFT_DELETE_RETENTION_DAYS` | integer | Value of the setting. `null` means no limit |

`error_signatures` covers up to 10 distinct failures from the 200 most recent
[dead letters](/administration/dead-letter-alerting/), each with up to 5 lines of code. Modules
and error classes are named only when they come from TruePPM, Django, Django REST framework,
Channels, Celery, Kombu, redis-py or psycopg.

### Example

```json
{
  "schema_version": 1,
  "generated_at": "2027-01-12T09:30:00Z",
  "versions": {
    "trueppm": "0.5.0",
    "edition": "community",
    "build_sha": "80a4db7e03",
    "python": "3.12.6",
    "postgresql": "16.4",
    "valkey": "8.1.1"
  },
  "migrations": {
    "models_match_migrations": true,
    "database_ahead": false,
    "heads": [{ "app": "access", "head": "0023_rateeditorgrant", "unapplied": 0 }]
  },
  "counts": { "projects": 14, "tasks": 5210, "dependencies": 4875 },
  "error_signatures": [
    {
      "exception": "django.db.utils.OperationalError",
      "occurrences": 3,
      "last_seen_age_seconds": 640,
      "frames": [{ "module": "django.db.backends.utils", "line": 105 }]
    }
  ]
}
```

The example is shortened; a real file has every field in the table.

## What it never contains

- Names of projects, tasks, people, programs, resources or your organization, and ids of any
  kind.
- Email addresses, hostnames, URLs and IP addresses.
- Passwords, tokens, keys, and any environment variable or setting not in the table.
- Error messages, function arguments, local variables, lines of source code or file paths.
- Schedule dates, descriptions, comments or attachments.

The list above is an allowlist: a new setting or model cannot appear in the file until someone
adds it to the code, to this table and to the test that compares the two. Counts and versions
can still say something about you, so read the file before you post it in public.

To report a wrong date, attach the
[schedule export](/overview/known-issues/#how-to-report-a-scheduling-bug) as well.
