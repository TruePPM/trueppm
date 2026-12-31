# ADR-1531: Helm application Secret contract, ExternalSecret rendering, rollout-on-rotation, and the admin bootstrap Secret

## Status

Accepted (2026-11-29)

> **Implementation status (2026-11-29):** built in `packages/helm` and
> `packages/api` for #4043 in full and for #3405 in part. Decisions 1–4 are in
> `templates/_helpers.tpl` (`trueppm.appSecretName`, `trueppm.envFromList`,
> `trueppm.podAnnotations`, `trueppm.adminBootstrap*`),
> `templates/external-secret.yaml`, `templates/admin-bootstrap-secret.yaml`, and
> `create_admin._deliver`. **Not built**: Decision 5's deprecation of the per-feature
> `*Secret` values (`observability.otlp.headersSecret`, `backup.s3.existingSecret`)
> with a NOTES.txt warning, and the kind-drill proof that `helm upgrade` rolls the
> tiers. Both remain on #3405.

## Context

Layer: **Operations / platform** (how a self-hosted install receives credentials).
Epic #3408 (fully cloud native for 0.5). OSS under the HA carve-out in the root
`CLAUDE.md`: this is single-cluster deployment plumbing that one team needs to run
TruePPM.

Before this record the chart had three secret paths and no contract:

1. A chart-owned connection Secret for `DATABASE_URL` / `REDIS_URL` and the bundled
   datastore passwords (#2810, #3226).
2. `envFrom`, a list the operator fills with Secrets carrying `SECRET_KEY`,
   `ALLOWED_HOSTS`, `INTEGRATION_ENCRYPTION_KEY` and whatever else settings read,
   with the key list scattered across `values.yaml` comments.
3. Per-feature `*Secret` knobs (`observability.otlp.headersSecret`,
   `backup.s3.existingSecret`, `pgbouncer.auth.existingSecret`).

No pod template carried a checksum of the Secrets it reads, so a `helm upgrade`
that changed a datastore password left running pods on the old value. The
bootstrap admin password was written to one pod's `emptyDir` (#4039 serialized
which pod), so at `replicaCount >= 2`, the default in `values-prod.yaml` and
`values-demo.yaml`, it sat on one of N pods and a restart lost it (#4043).

## Decision

1. **One application Secret, named once.** `appSecret.existingSecret` names an
   operator-owned Secret. `trueppm.envFromList` puts it first in the envFrom list of
   every container that imports settings (api and its three init containers, the
   worker or workers, beat, demo seed and reset), followed by the operator's own
   `envFrom`. Kubernetes resolves a duplicate key to the last source, so an
   operator's explicit entry still wins, matching the rule that `env:` wins over any
   envFrom. The documented key list lives in `administration/secrets`.

2. **ESO renders that Secret.** `externalSecrets.enabled` renders an
   `external-secrets.io/v1` `ExternalSecret` (ESO v0.16.0+; v0.17.0 stopped serving
   `v1beta1`, which `externalSecrets.apiVersion` can still select for an older ESO)
   whose target is the contract Secret
   (`<release>-trueppm-app` unless `appSecret.existingSecret` names it). `data` and
   `dataFrom` render verbatim. The render fails, naming ESO, when the cluster does not
   serve the CRD (`.Capabilities.APIVersions`), when no store is named, or when no
   key is mapped. One template covers Vault, AWS SM, GCP SM and Azure KV because ESO
   abstracts them. Sealed Secrets and SOPS need no chart support: they produce an
   ordinary Secret the operator names in `appSecret.existingSecret`.

3. **Rollout on a Helm-driven change; Reloader for out-of-band.** api, worker and
   beat pod templates carry `checksum/secret`, a SHA-256 over the rendered
   connection Secret plus the ExternalSecret manifest. `podAnnotations` (one map for
   those tiers) is where a Reloader annotation goes, because an ESO refresh changes
   the Secret and not the manifest, which no render-time checksum can see. There is
   no app ConfigMap for these tiers (their non-secret env is inline in the pod spec
   and already rolls on change), so `checksum/config` is n/a there. web and PgBouncer
   already roll on their ConfigMap checksums. The bundled single-node Valkey reads
   its password from the connection Secret, so it carries `checksum/password` when
   `valkey.auth.password` is explicit; the replicated topology carries none, and no
   way of changing its password, a manual rolling restart included, has been tested.

4. **Admin bootstrap password via a render-time Secret (#4043).** The chart
   generates `<release>-trueppm-admin-bootstrap` with `lookup` + `randAlphaNum 32`,
   `helm.sh/resource-policy: keep`, and the bootstrap init container reads it as
   `DJANGO_SUPERUSER_PASSWORD` (`optional: true`). It renders on install, re-renders
   with its own value on upgrade when it exists, and is **never minted on an upgrade
   where it does not exist**: such an install already has its superuser, so a new
   value would never apply and would read as the admin's credential.
   `admin.existingSecret` / `existingSecretKey` substitutes an operator Secret, which
   is a required reference so a typo fails the pod instead of silently generating a
   password nobody holds. `create_admin` writes no password file for a supplied
   password and prints `TRUEPPM_ADMIN_PASSWORD_HINT` (the `kubectl get secret`
   command) instead. Only the bootstrap init container reads the variable; the
   long-running api container does not.

5. **Per-feature `*Secret` knobs stay, for now.** They keep working unchanged. The
   contract Secret can carry the same keys (e.g. `OTEL_EXPORTER_OTLP_HEADERS`), and
   a later change on #3405 deprecates the knobs with a NOTES.txt warning for one
   release.

## Alternatives Considered

- **The bootstrap pod writes the Secret through the Kubernetes API** (the other
  option #4043 named). It needs a ServiceAccount token, a Role and RoleBinding with
  `create`/`patch` on one Secret, and a client in the image. It would end the chart's
  `automountServiceAccountToken: false` posture on the api pods, which is the
  blast-radius control for a compromised container. Rejected. The render-time Secret
  costs the value sitting in Helm release state, which is where the generated
  database password already sits and which is itself a Secret.
- **A `pre-install` hook Secret.** Argo CD maps Helm hooks to its own `PreSync`, which
  runs on every sync, so it regenerates more often under GitOps rather than less.
  Rejected.
- **Put the admin password in the application Secret.** Changing it would roll every
  tier through the checksum for a value that only the first boot reads, and the
  bootstrap credential would share a lifecycle (never deleted) with long-lived keys.
  Rejected.
- **Per-tier `podAnnotations`** (as #3405 suggests). The only consumer named is
  Reloader, which wants the same annotation on every tier that reads the Secret. One
  map covers that. A per-tier split can be added without breaking this one.

## Consequences

- An install upgraded to this chart rolls api, worker and beat once, because the
  pod templates gain `checksum/secret`.
- Render-only GitOps with a bundled datastore and no explicit password regenerates
  the connection Secret on every render (the #3226 caveat), and now also rolls the
  pods each sync. The same topology regenerates the admin bootstrap Secret, which
  then stops matching the account after the first boot. Both are documented, with
  the fix: set the passwords, or `admin.existingSecret`.
- `checksum/secret` is a SHA-256 over credential material. It is safe for
  high-entropy values (the generated ones). A principal who can read pods but not
  Secrets (the built-in `view` role) could test guesses at a weak operator-chosen
  password against it. Documented, and one more reason to use generated or
  secret-manager values.
- The admin bootstrap Secret outlives the retrieval window. The docs and NOTES.txt
  tell the operator to delete it after first sign-in; a later upgrade does not
  recreate it.

## Implementation Notes

- `scripts/helm-structure-check.sh` §4d asserts every decision offline, including
  that a fully externalized release (URLs by reference, `appSecret` and
  `admin.existingSecret` set) renders no credential at all. That extends the #2810
  plaintext assertion.
- `scripts/helm-install-drill.sh` reads the password from the Secret on HEAD-chart
  installs, asserts no api pod holds a file copy, and asserts the upgrade legs mint
  no admin bootstrap Secret. The pre-upgrade check against the previous chart keeps
  the file read, because that chart still writes it.
