---
title: Operator checklist — your first 30 minutes
description: One ordered checklist from helm install to a healthy, backed-up, observable instance, linking to the page that explains each step.
documentedFor: "0.5"
---

:::note[Ships in 0.5]
This checklist links to operator pages that ship in 0.5, among them the
application Secret contract in [Secrets on Kubernetes](/administration/secrets/).
The steps below are written for the 0.5 chart. On the current release, follow the
same order and read each linked page's own "Ships in 0.5" note for what differs.
:::

This page adds no new content. It puts the existing operator pages in the order you
will want them on a new Kubernetes install, so you do not have to sequence them
yourself. Each step names the page that explains it.

Running Docker Compose instead? Start at
[Installation](/getting-started/installation/); this checklist is for Kubernetes.

## The checklist

1. **Install the chart.** Run `helm install` against the OCI chart, with your own
   values file kept separate from the chart defaults. See
   [Deployment](/administration/deployment/). The first start takes a while; see
   [Watching a first install](/administration/deployment/#watching-a-first-install).
2. **Set the required secrets.** The application Secret must carry `SECRET_KEY`,
   `ALLOWED_HOSTS` and `INTEGRATION_ENCRYPTION_KEY`, plus one attachment-storage
   choice. Everything else (`JWT_SIGNING_KEY`, SMTP password, OTLP headers) is
   optional. See [Secrets on Kubernetes](/administration/secrets/#the-application-secret-contract).
3. **Pick a sizing profile.** Choose the tier that matches your concurrent users
   (50, 100 or 200) and set replicas and resources to match. The autoscaler is off
   by default; the same page says how to enable it. See
   [Deployment sizing](/administration/sizing/#sizing-tiers).
4. **Enable the backup CronJob.** It is off by default, and the chart refuses to
   render it with no destination: set `backup.persistence.enabled`,
   `backup.persistence.existingClaim` or `backup.s3.enabled`. See
   [Backup & Restore](/administration/backup-restore/#scheduled-backups-with-helm).
   - **`keepWeekly` is advisory, not enforced.** No template reads it, and neither
     `keepDaily` nor `keepWeekly` deletes anything from your bucket. Weekly
     retention is not automatic: set a lifecycle policy on the bucket
     ([details](/administration/backup-restore/#scheduled-backups-with-helm)).
5. **Verify readiness.** `GET /api/v1/readyz` should report the database, cache and
   migrations `ok`. See [Probes](/administration/probes/) and
   [Verify your install](/getting-started/installation/#verify-your-install).
   Then sign in as an admin and open **Settings → Workspace → System health**; the
   component cards should be green ([System health](/administration/system-health/)).
6. **Confirm the alerts are wired.** Three signals cover silent background failure:
   - Celery Beat liveness: [Beat liveness](/administration/beat-liveness/).
   - Dead-lettered tasks: [Dead-letter alerting](/administration/dead-letter-alerting/).
   - Retention purge outcome: [Retention](/administration/retention/).

   If you run the Prometheus Operator, `alerts.enabled=true` renders starter
   rules for beat staleness, outbox depth and age, dead letters, outbound email,
   backups and volume capacity ([Helm values](/administration/helm-values/)).
7. **Optional: turn on OTLP export.** Then check that the telemetry card on System
   health shows traces and metrics flowing. See
   [OpenTelemetry & OTLP export](/administration/observability/#live-export-health).
8. **Optional: wire OIDC.** Point TruePPM at your own identity provider. See
   [Single sign-on](/administration/single-sign-on/).

## When it is not green

[Troubleshooting](/administration/troubleshooting/) lists the common failures, and
[Upgrade](/getting-started/upgrade/) has the rollback notes for each release.
