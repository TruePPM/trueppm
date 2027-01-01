---
title: Secrets on Kubernetes
description: The one application Secret the Helm chart reads, every key in it, how to produce it with the External Secrets Operator, and how rotation rolls the pods.
documentedFor: "0.5"
---

:::note[Ships in 0.5]
The `appSecret`, `externalSecrets` and `podAnnotations` values, the
`checksum/secret` and `checksum/password` rollout annotations, and the admin
bootstrap Secret ship in 0.5
([#3405](https://gitlab.com/trueppm/trueppm/-/issues/3405),
[#4043](https://gitlab.com/trueppm/trueppm/-/issues/4043)). In the current
release you list your Secret under `envFrom`, write any `ExternalSecret` yourself,
and restart the Deployments by hand after changing a Secret. The `TRUEPPM_METRICS_TOKEN` key also ships in 0.5. The
`observability.otlp.headersSecret` deprecation described under
[Migrating per-feature Secret values](#migrating-per-feature-secret-values) also
ships in 0.5; the current release does not warn about it.

Under render-only GitOps (Argo CD, Flux template mode), the 0.5 admin bootstrap
Secret will be re-minted on every sync, and only the first boot applies a value:
after the next sync it will hold a password that does not match the admin
account. Set `admin.existingSecret` (or `admin.bootstrapSecret.enabled: false`)
there; see [below](#the-admin-bootstrap-secret).
:::

The chart reads secrets from two places, and only one of them is yours:

- **The connection Secret** (`<release>-trueppm-connection`) is chart-owned. It
  holds `DATABASE_URL` and `REDIS_URL`, and the generated datastore passwords when
  the bundled PostgreSQL and Valkey are on. If you supply the URLs as a
  `secretKeyRef` to your own Secret, it holds neither. See
  [Deployment](/administration/deployment/).
- **The application Secret** is yours. It holds every other key the app reads
  that must not sit in a values file. Name it once with `appSecret.existingSecret`,
  and the chart wires it into every container that loads the Django settings: the
  API and its `migrate`, `bootstrap` and `collectstatic` init containers, the
  Celery worker or workers, beat, and the demo jobs.

## The application Secret contract

| Key | Required | What it is |
|---|---|---|
| `SECRET_KEY` | Yes | Django signing key. The API refuses to boot without it. |
| `ALLOWED_HOSTS` | Yes | Comma-separated host names the API answers for. |
| `INTEGRATION_ENCRYPTION_KEY` | Yes | Fernet key that encrypts stored integration credentials. |
| `JWT_SIGNING_KEY` | No | Signs access and refresh tokens. Defaults to `SECRET_KEY`. |
| `SECRET_KEY_FALLBACKS`, `TRUEPPM_JWT_SIGNING_KEY_FALLBACKS`, `TRUEPPM_INTEGRATION_ENCRYPTION_KEY_FALLBACKS` | No | Older keys, comma-separated, accepted for verify or decrypt during a rotation. See [Security](/administration/security/). |
| `TRUEPPM_METRICS_TOKEN`, `TRUEPPM_METRICS_TOKEN_FALLBACKS` | No | The [metrics token](/administration/dead-letter-alerting/#the-metrics-token) Prometheus scrapes with. Your monitoring system needs a copy and must not read this Secret, so a separate Secret referenced from `env:` is the better place. |
| `TRUEPPM_DEFAULT_FILE_STORAGE`, `TRUEPPM_S3_BUCKET_NAME` | One storage choice is required | Object storage for attachments. Set `TRUEPPM_ALLOW_LOCAL_ATTACHMENT_STORAGE=true` instead to use the media volume. |
| `TRUEPPM_S3_ACCESS_KEY_ID`, `TRUEPPM_S3_SECRET_ACCESS_KEY`, `TRUEPPM_S3_ENDPOINT_URL` | For non-AWS S3 | Credentials scoped to the attachments bucket. On AWS, use IRSA or an instance profile instead. |
| `EMAIL_HOST_PASSWORD` | When SMTP needs auth | SMTP password. See [Email](/administration/email/). |
| `OTEL_EXPORTER_OTLP_HEADERS` | When the collector needs auth | OTLP auth headers. `observability.otlp.headersSecret` is a deprecated alias for it. |

Every key reaches every settings-loading container, so you never have to work out
which tier needs which key. A key you also set under `env:` in values takes
precedence. A key that also appears in an `envFrom` entry of your own takes
precedence too, because the chart lists the application Secret first.

```bash
kubectl create secret generic trueppm-app -n trueppm \
  --from-literal=SECRET_KEY="$(python3 -c 'import secrets; print(secrets.token_urlsafe(50))')" \
  --from-literal=ALLOWED_HOSTS=trueppm.example.com \
  --from-literal=INTEGRATION_ENCRYPTION_KEY="$(python3 -c 'from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())')" \
  --from-literal=TRUEPPM_DEFAULT_FILE_STORAGE=storages.backends.s3.S3Storage \
  --from-literal=TRUEPPM_S3_BUCKET_NAME=trueppm-attachments
```

```yaml
appSecret:
  existingSecret: trueppm-app
```

Listing the same Secret under `envFrom` works the same way, and is what the
current release supports. `appSecret.existingSecret` is a single named value,
so a values overlay that replaces the `envFrom` list does not drop it.

## Produce it with the External Secrets Operator

If your secrets live in Vault, AWS Secrets Manager, GCP Secret Manager or Azure
Key Vault, the [External Secrets Operator](https://external-secrets.io) (ESO) can
create the application Secret from them. The chart renders the `ExternalSecret`.
You provide the `SecretStore` or `ClusterSecretStore` that tells ESO how to reach
your backend.

```yaml
externalSecrets:
  enabled: true
  secretStoreRef:
    name: vault-backend
    kind: ClusterSecretStore
  refreshInterval: 1h
  data:
    - secretKey: SECRET_KEY
      remoteRef: {key: trueppm/prod, property: secret_key}
    - secretKey: ALLOWED_HOSTS
      remoteRef: {key: trueppm/prod, property: allowed_hosts}
    - secretKey: INTEGRATION_ENCRYPTION_KEY
      remoteRef: {key: trueppm/prod, property: integration_encryption_key}
```

If the backend entry's property names already match the contract keys, use
`dataFrom: [{extract: {key: trueppm/prod}}]` instead of listing each key.

- With `appSecret.existingSecret` empty, the produced Secret is named
  `<release>-trueppm-app`. Set `appSecret.existingSecret` to choose the name.
- The chart renders `external-secrets.io/v1`, which ESO serves from v0.16.0 on.
  ESO v0.17.0 stopped serving `v1beta1`. On an ESO older than v0.16.0, set
  `externalSecrets.apiVersion: external-secrets.io/v1beta1`.
- The render fails with a message naming ESO and `externalSecrets.apiVersion` when
  the cluster does not serve that version's `ExternalSecret`. Install ESO first, or,
  if ESO is installed, set `externalSecrets.apiVersion` to a version it serves. A
  pipeline that only runs `helm template` has no cluster to ask, so pass
  `--api-versions external-secrets.io/v1/ExternalSecret`.
- The render also fails if `secretStoreRef.name` is empty or neither `data` nor
  `dataFrom` maps a key, because the API cannot boot on an empty Secret.

## Migrating per-feature Secret values

Before the contract, a few features took their own Secret reference. Only a value
whose key is in the contract table above is an alias for it:

| Value | Status |
|---|---|
| `observability.otlp.headersSecret` | **Deprecated alias** for `OTEL_EXPORTER_OTLP_HEADERS` in the application Secret. Still honored for one release, and `NOTES.txt` warns when it is set. |
| `backup.s3.existingSecret` | Not an alias. Its keys (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`) are read only by the backup CronJob, not by the application. |
| `pgbouncer.auth.existingSecret`, `pgbouncer.tls.existingSecret` | Not aliases. They carry PgBouncer's `userlist.txt` and its TLS pair, which the application never reads. |
| `admin.existingSecret` | Not an alias. It holds the one-time admin password, read by the bootstrap init container ([below](#the-admin-bootstrap-secret)). |

To migrate `headersSecret`, copy its value into your application Secret under the
key `OTEL_EXPORTER_OTLP_HEADERS`, set `appSecret.existingSecret`, and remove
`headersSecret` from your values. Nothing else changes: both forms render the
same environment variable.

## Rotation and rollouts

TruePPM reads secrets from environment variables, and a container reads its
environment once, at start. A changed Secret reaches the app only when the pods
restart.

**Changes made through Helm roll the pods.** The API, Celery worker and beat pod
templates carry a `checksum/secret` annotation computed from the rendered
connection Secret and `ExternalSecret`. When a `helm upgrade` changes a value that
lands in either, such as a datastore password or a URL, the annotation changes
and those tiers roll. The web and PgBouncer pods already roll on their own
ConfigMap checksums. When you set `valkey.auth.password` explicitly, the bundled
single-node Valkey pod carries `checksum/password` and restarts with the app
tiers.

**The replicated Valkey topology needs a full stop to change its password.** Its
StatefulSet deliberately does not restart on a password change. Do not restart it
one pod at a time, whether with `kubectl rollout restart` or by draining nodes
while the Secret holds a new password. A restarted pod cannot ask the other pods,
which still require the old password, where the primary is. It takes the refusal
as the primary's host name and its Sentinel exits repeatedly. Stop the whole set
and start it again instead. This is an outage: plan a maintenance window.

The commands below use a release and namespace both called `trueppm`.

1. Check that the first pod holds the current data, because it starts as the
   primary. The output must show `role:master`, or `master_link_status:up`.

   ```bash
   kubectl exec -n trueppm trueppm-valkey-0 -c valkey -- sh -c \
     'valkey-cli --no-auth-warning -a "$VALKEY_PASSWORD" info replication'
   ```

2. Stop every Valkey pod, and wait until all of them are gone. The volumes, and
   the queued tasks on them, are kept.

   ```bash
   kubectl scale -n trueppm statefulset/trueppm-valkey --replicas=0
   kubectl wait -n trueppm --for=delete pod --timeout=180s \
     -l app.kubernetes.io/name=valkey,app.kubernetes.io/instance=trueppm
   ```

3. Change the password, then start the set again with your
   `valkey.replication.replicas` count (3 by default):

   ```bash
   helm upgrade trueppm oci://ghcr.io/trueppm/charts/trueppm \
     --version <version> --namespace trueppm -f my-values.yaml \
     --set valkey.auth.password="<new password>"
   kubectl scale -n trueppm statefulset/trueppm-valkey --replicas=3
   kubectl rollout status -n trueppm statefulset/trueppm-valkey
   ```

   If you own the connection Secret yourself, change `valkey-password` there
   instead of running `helm upgrade`, wait for the Secret to update, scale up,
   and then restart the API, worker and beat Deployments.

We ran the chart's startup scripts in local containers to check both the failure
and the full restart. We have not rehearsed these steps on a Kubernetes cluster,
so try them in staging first.

The bundled PostgreSQL reads `POSTGRES_PASSWORD` only when it initializes an
empty volume, so neither a `helm upgrade` nor a restart changes the database's
password. Change it in the database first, then give Helm the same value. New
connections from the app fail between the two steps.

```bash
kubectl exec -it -n trueppm statefulset/trueppm-postgresql -- \
  psql -U trueppm -d trueppm -c '\password trueppm'
helm upgrade trueppm oci://ghcr.io/trueppm/charts/trueppm \
  --version <version> --namespace trueppm -f my-values.yaml \
  --set postgresql.auth.password="<the same password>"
```

With identical values the checksum is identical, so a
GitOps sync that changes nothing restarts nothing. The exception is a bundled
datastore with no password set: under `helm template` the chart generates a new
password on every render, so every sync rolls the pods, and every sync also
rewrites the Secret. Set the passwords explicitly in that topology
([Deployment](/administration/deployment/)).

**Changes made outside Helm do not.** An ESO refresh, Vault Agent, or a
`kubectl apply` rewrites the Secret in place, and Helm never sees it. To roll the
pods on those changes, run [Stakater Reloader](https://github.com/stakater/Reloader)
and add its annotation to the app pods through `podAnnotations`:

```yaml
podAnnotations:
  secret.reloader.stakater.com/reload: "trueppm-app"
```

Restarting a pod with a new `SECRET_KEY` or `JWT_SIGNING_KEY` invalidates
sessions and tokens signed with the old one, unless you list the old key in the
matching `*_FALLBACKS` key first. The order is in
[Security](/administration/security/).

The `checksum/secret` annotation is a SHA-256 over the rendered Secret manifest,
and the Valkey `checksum/password` annotation is a SHA-256 of the password alone.
Neither reveals anything about a high-entropy value, such as the 32-character passwords
the chart generates. Someone who can read pod specs but not Secrets could test
guesses at a short, human-chosen password against it, so use generated or
secret-manager values.

## The admin bootstrap Secret

The one-time admin password is in its own chart-owned Secret,
`<release>-trueppm-admin-bootstrap`. The application Secret does not hold it,
because only the first boot reads it and changing it must not roll every tier.
[Admin password setup](/administration/admin-password/#kubernetes--helm) covers
how to retrieve it, delete it, or replace it with your own (`admin.existingSecret`).

**Render-only GitOps (Argo CD, Flux template mode, `helm template`).** The chart
generates the bootstrap password at render time and reads it back with `lookup`,
which a renderer cannot do. Each sync therefore mints a new value, and
`create_admin` applies a value only while no superuser exists, so after the first
sync the Secret holds a password that does not match the admin account. Under
Argo CD or Flux, set `admin.existingSecret` to a Secret you own (an
`ExternalSecret` works), or set `admin.bootstrapSecret.enabled: false`.

**Rendered manifests carry the password in plaintext.** With the default
`admin.bootstrapSecret.enabled: true`, `helm template` output includes the
bootstrap Secret with the password in `stringData`, even when
`appSecret.existingSecret` is set. A pipeline that commits rendered manifests to
Git or prints them to a CI log publishes the first sync's value, which is the live
admin password. To keep it out of rendered manifests, set `admin.existingSecret`,
or set `admin.bootstrapSecret.enabled: false`.

**`admin.existingSecret` is permanent.** Every API pod's `bootstrap` init container
carries a required `secretKeyRef` to it for as long as the value is set. The Secret
and its `admin.existingSecretKey` key must keep existing for the life of the
release: delete it, or rotate to a Secret without that key, and every new API pod
(a rollout, a reschedule, a scale-up) fails with `CreateContainerConfigError`.
Changing the value inside it is harmless after first boot. To drop the dependency,
unset `admin.existingSecret` in a `helm upgrade`.
