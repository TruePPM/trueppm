---
title: Try TruePPM
description: Start here. Try TruePPM in a browser with no account, preview the next release, or run a sample install, then pick a guide for your role.
documentedFor: "0.5"
---

Try it first, then read. Every option here opens the same sample program, **Atlas
Platform Launch**: three related projects, one waterfall, one agile and one hybrid.

## Pick a way in

| Way in | What you get | Setup |
|---|---|---|
| **[try.trueppm.com](https://try.trueppm.com)** | A read-only demo of the current release, 0.4 | None. Click **Explore the demo** |
| **[next.trueppm.com](https://next.trueppm.com)** | A read-only preview of the next release, on a 0.5 pre-release | None. Click **Explore the demo** |
| **[Demo on your own machine](#one-command-run-the-demo-locally)** | A read-only copy of the sample schedule, opened from a share link | One command, with Docker |
| **[Sample install](#a-sample-install-you-can-change)** | Your own instance with sample people to sign in as, where you can change anything | Docker and a few minutes |

`next` runs a pre-release, so screens can change or break from one day to the next.
Use `try` to judge what you can install as a release today, and `next` to see where the
product is going.

:::note[Ships in 0.5]
The role guides describe the 0.5 screens. Until 0.5 ships, `next` matches those
directions and `try` does not; each guide says what differs in the current release.
:::

### Then read

1. **The docs.** [The Story](/the-story/) explains the idea in eight steps.
   [What TruePPM doesn't do yet](/overview/what-it-does-not-do/) covers the gaps.
2. **A walkthrough for your role.** Each guide says what to open and what to look for:
   [project managers](/guides/project-managers/),
   [Scrum Masters](/guides/scrum-masters/),
   [product owners](/guides/product-owners/),
   [agile coaches](/guides/agile-coaches/),
   [team members](/guides/team-members/),
   [resource managers](/guides/resource-managers/),
   [PMO directors](/guides/pmo-directors/) and
   [executives](/guides/executives/).
3. **Your own project.** Follow
   [Waterfall day one](/getting-started/waterfall-day-one/),
   [Agile day one](/getting-started/agile-day-one/) or
   [Hybrid setup](/getting-started/hybrid-setup/) on your own install.

## The hosted read-only demo

This section describes `try`, the demo of the current release. Nothing to install: open
it and click around a real, populated schedule:

**→ [try.trueppm.com](https://try.trueppm.com)**

Prefer not to open a third-party host at all? Run the same demo locally instead
— the next section is one command and makes no outbound connection.

There is no account to create: click **Explore the demo** to enter as a shared,
read-only **Member**. You are looking at a live instance, not a screenshot tour,
but nothing you do can change it.

### How the demo says it is read-only

:::note[Ships in 0.5]
The marker described here is not in the latest release.
:::

The top bar will carry a **Read-only demo** marker (**Demo** on a phone). It takes
no extra row, so each view keeps its own toolbar. Select it to open a short
explainer: what you can do, when the sample data resets, what is in the Community
edition, and **Try it · one-command install**, which opens the
[installation guide](/getting-started/installation/). From 640 px wide, a
**Try it** link also sits beside the marker. If you try to change something, the
message saying the change was not saved carries the same link.

### Previewing the admin screens

:::note[Ships in 0.5]
The admin-screens preview described in this section is not in the latest release.
Until 0.5, try.trueppm.com has no admin preview: you see the Member experience only.
:::

The interactive demo signs you in as a **Member**, so the invite, role and
workspace-settings screens are not available to you. Open the demo marker in the
top bar and choose **Admin screens** to open a static preview of them instead: sample members and
pending invites, workspace defaults, and the real roles-and-permissions matrix.
The people shown are fictional, the controls are inactive, and the page makes no
changes. There is deliberately no elevated demo account, because a public
instance must not publish an admin credential. The preview appears only on the
read-only demo; on your own install the real screens live under **Settings**.

## One command: run the demo locally

One command brings up the whole stack on your own machine with zero
configuration and auto-seeds the sample data:

```bash
git clone https://gitlab.com/trueppm/trueppm.git && cd trueppm
docker compose -f docker-compose.demo.yml up
```

That is the entire setup. The stack:

- migrates the database and loads the **Atlas Platform Launch** sample (no manual
  data entry);
- mints the public read-only **schedule share link** and prints its URL in the
  `demo-seed` container logs;
- serves the web UI on `http://localhost` with `noindex` headers and a
  `Disallow: /` robots.txt;
- applies conservative per-container memory and CPU caps.

Read the printed share URL from the logs and open it:

```bash
docker compose -f docker-compose.demo.yml logs demo-seed | grep 'URL:'
# → http://localhost/share/schedule/<token>
```

:::note[Read-only by construction]
The demo seed runs **without** persona logins, and the stack enforces read-only
at the API: `DemoReadOnlyMiddleware` refuses every write request under `/api/`
whatever the caller's authentication, and nginx only proxies the share, health and
static-asset routes. This is deliberately **not** the local development stack
(`docker compose up`, which creates the six `demo`-password persona logins). Use
the demo compose file to *show* TruePPM; use the [dev stack](/getting-started/quickstart/)
to *build* with it.
:::

:::note[Ships in 0.5]
Per-install demo secrets: from 0.5, the first `up` generates a unique `SECRET_KEY` and
`INTEGRATION_ENCRYPTION_KEY` for your install and stores them in the
`demo_secrets` volume, so no two demo installs share a signing key. You do not
need to set anything; `docker compose -f docker-compose.demo.yml down -v` discards
them along with the rest of the demo's data. Until 0.5, the demo compose file bakes
a public `SECRET_KEY`: do not expose that stack to a network you do not control.
:::

### Pin a stable share URL

The raw share token is stored only as a hash, so a randomly-minted link cannot be
reprinted after the first run. To get a stable, reprintable URL that survives
restarts, pin a token before the first `up`:

```bash
TRUEPPM_DEMO_SHARE_TOKEN=your-fixed-token \
  docker compose -f docker-compose.demo.yml up
```

The URL is then `http://localhost/share/schedule/your-fixed-token`. The
[`create_demo_share_link`](/administration/management-commands/#create_demo_share_link)
command that mints it is idempotent on the pinned token.

If you are serving this stack on a public origin rather than your own machine,
set `TRUEPPM_DEMO_BASE_URL` too so the logged URL names that host — it defaults
to `http://localhost`, which is right for a local trial and wrong for a hosted
one:

```bash
TRUEPPM_DEMO_SHARE_TOKEN=your-fixed-token \
TRUEPPM_DEMO_BASE_URL=https://demo.example.com \
  docker compose -f docker-compose.demo.yml up
```

### The compose demo ages

The sample's dates are set on the day it is loaded, and this stack does not reload it on
a schedule. After a few weeks the active sprint, burndown, and overdue counts drift from
today, and the read-only demo cannot shift them. To reload the sample with current dates,
run the seed again while the stack is up:

```bash
docker compose -f docker-compose.demo.yml run --rm demo-seed
```

The reload replaces the sample, so project addresses change. Pass the same
`TRUEPPM_DEMO_SHARE_TOKEN` and `TRUEPPM_DEMO_BASE_URL` you used for `up`. A pinned share
URL stays the same; without one the command prints a new link and the old one stops
working. To do this on a schedule, run the command from your host's cron.

## A sample install you can change

The demos above are read-only. To move cards, edit the schedule or sign in as different
people, install TruePPM on your own machine and load the sample.

`git clone` checks out the development branch, which is ahead of the latest release. To
run the release that `try` runs, use `git checkout v0.4.0` in the `trueppm` folder before
you start the stack. Newer stable tags are on the
[Releases page](https://gitlab.com/trueppm/trueppm/-/releases).

1. Follow [Installation](/getting-started/installation/) to start the stack. The first
   start builds the images, so allow several minutes.
2. From the same folder, load the sample with its sign-ins:

   ```bash
   docker compose exec api python manage.py load_sample_project --with-personas
   ```

3. Open `http://localhost:5173` and sign in as one of the usernames the command prints.
   The [Quickstart](/getting-started/quickstart/) lists who each person is and what to
   open first.

## Inspect before you import

"Load demo data" writes a whole program — projects, tasks, resources, baselines,
a risk register — on one click. You do not have to take that on trust. Every
bundled sample is a committed JSON file you can read first.

In the UI: **Settings → System → Demo data** lists each fixture with its entity
counts, size and SHA-256, and a **Download** button. From the demo loader itself,
the picker's **Inspect files ↗** link opens the same page in a new tab, so the
program you were about to create is exactly where you left it.

From a terminal, the whole chain is four steps:

```bash
# 1. See what's bundled — sizes, digests, and how much each one will write.
curl -s -H "Authorization: Bearer $TOKEN" \
  http://localhost:8000/api/v1/programs/samples/ | jq '.[] | {key, task_count, size_bytes, sha256}'

# 2. Download one. The bytes are exactly what the importer reads.
curl -s -H "Authorization: Bearer $TOKEN" -OJ \
  http://localhost:8000/api/v1/programs/samples/atlas-platform-launch/download/

# 3. Verify you got the file the instance advertised, and read it.
sha256sum atlas-platform-launch.json
jq 'keys' atlas-platform-launch.json

# 4. Dry-run it — validates and reports, writes nothing.
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  --data-binary @atlas-platform-launch.json \
  http://localhost:8000/api/v1/programs/import/validate/ | jq
```

Only then `POST` the same file to `/api/v1/programs/import/`, or click **Load**.
The dry run's `replaces` key tells you up front whether that import would replace
a program you already own — `null` means the slug is free. If it names one, the
import returns `409` until you re-send with `replace=true`. The import itself
answers `202` with a `program_id` and an `import_request_id`; poll
`/api/v1/programs/{program_id}/import/jobs/{import_request_id}/` until `status`
is `success`.

:::caution[What the hash proves, and what it does not]
The SHA-256 proves you received the file this instance ships — transport
integrity. It is not a signature and says nothing about who wrote the file.
:::

:::note[One seeder still is not a file]
Every bundled *sample* is now a downloadable fixture — the two Python seeders
that were not (`seed_demo_project`, `seed_ga_launch_program`) have been retired.
`seed_capacity` remains procedural, but it generates a synthetic program for
scale testing rather than a curated demo story, so it is not in the catalog and
has nothing to verify.
:::

## Which path do I want?

| You want to… | Use | Available |
|---|---|---|
| Evaluate a populated demo | [Installation](/getting-started/installation/) → `load_sample_project --with-personas` | Now |
| Learn the data model via the API | [Quickstart, Route B](/getting-started/quickstart/#route-b--build-a-project-via-the-api) | Now |
| Stand up a real instance for your team | [Installation](/getting-started/installation/) | Now |
| Run the read-only demo on your own machine | `docker compose -f docker-compose.demo.yml up` | Now |
| Click around a live schedule with nothing to install | [try.trueppm.com](https://try.trueppm.com) | Now |
| Preview the next release with nothing to install | [next.trueppm.com](https://next.trueppm.com) | Now |

## Next steps

- [Set up a container host](/getting-started/container-host/) — what Docker is and how to install it, if you're starting from a bare machine
- [The Story](/the-story/) — the eight-step hybrid PM flow the sample walks through
- [Sample projects](/getting-started/sample-projects/) — the full catalog of loadable samples
- [Evaluation guide](/getting-started/evaluation-guide/) — verify each capability, screen by screen
- [Installation](/getting-started/installation/) — the production deployment path
