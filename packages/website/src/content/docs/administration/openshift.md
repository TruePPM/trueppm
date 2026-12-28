---
title: OpenShift Deployment
description: Running the TruePPM Helm chart on OpenShift — what already satisfies the restricted-v2 SCC, the values you must override, Ingress-to-Route conversion, and what does not work today.
documentedFor: "0.5"
---

This page audits the TruePPM Helm chart (`packages/helm/`) against OpenShift's
default `restricted-v2` Security Context Constraint (SCC) and its Ingress→Route
conversion, and says plainly which parts work, which need a values override, and
which do not work today. It assumes you already know OpenShift; for the rest of
the install (secrets, ingress/TLS, sizing, probes) see
[Deployment](/administration/deployment/), [Networking](/administration/networking/),
and [Helm Values](/administration/helm-values/) — this page only covers what is
different on OpenShift.

:::caution[Audited, not cluster-verified]
This guidance comes from reading `packages/helm/templates/**`, the vendored
`postgresql`/`valkey` subcharts, the application Dockerfiles, and `helm template`
renders of the values below — checked against the published `restricted-v2` SCC
rules (arbitrary non-root UID, GID 0 supplemental group, no host namespaces, no
privileged ports, `RuntimeDefault`/`Localhost` seccomp, all capabilities dropped).
It has **not** been run against a live OpenShift or CRC cluster. Starting with
0.5, a CI drill (`helm:restricted`) installs the chart on `kind` under Pod
Security Admission `restricted`, which is a partial proxy and not an SCC. Treat
"works today" below as "should pass admission and boot," not as a tested
guarantee, and see [What CI checks](#what-ci-checks) for what the drill does and
does not prove.
:::

## What works today

### The API, web, worker, and beat tiers satisfy `restricted-v2` with one override

`containerSecurityContext` already matches every `restricted-v2` requirement:
`allowPrivilegeEscalation: false`, all capabilities dropped, `seccompProfile:
RuntimeDefault`, `runAsNonRoot: true`. The one line that does not is
`podSecurityContext.runAsUser: 1000` — a **fixed** UID, where `restricted-v2` uses
`MustRunAsRange` and requires the runtime to assign an arbitrary UID from the
namespace's allocated range. `podSecurityContext.fsGroup: 1000` is the same kind
of problem: the chart sets it so a `persistence.media` or `backup.persistence`
volume is writable on plain Kubernetes, but `restricted-v2` uses `MustRunAs` with
the namespace's range for `fsGroup` and rejects a fixed `1000` at admission. Set
both to `null` in your values to drop the fields entirely, letting OpenShift
assign the UID and the volume group:

```yaml
# openshift-values.yaml
podSecurityContext:
  runAsNonRoot: true
  runAsUser: null # let restricted-v2 assign a UID from the namespace's range
  fsGroup: null # let restricted-v2 assign the volume group from the same range
```

This was verified with `helm template packages/helm -f openshift-values.yaml`: a
values key set to `null` deletes it from the merged map (rather than being
skipped, which would leave the chart default in place), so the rendered
`securityContext` carries `runAsNonRoot: true` only. No `containerSecurityContext`
change is needed — it never sets a `runAsUser` of its own.

This override applies fleet-wide, because `templates/api/deployment.yaml`,
`templates/web/deployment.yaml`, `templates/celery-worker/deployment.yaml`,
`templates/celery-beat/deployment.yaml`, `templates/cronjob-backup.yaml`,
`templates/demo-seed-job.yaml`, and `templates/tests/api-connection.yaml` all
render the same `.Values.podSecurityContext` / `.Values.containerSecurityContext`
verbatim — one override, every pod. `values.schema.json` leaves both keys as an
open `object` (they are rendered wholesale with `toYaml`), so this is not
rejected by schema validation either.

:::note[Ships in 0.5]
The Red Hat UBI 9 base images described in the next paragraph ship in 0.5. The 0.4.0 web image is `nginxinc/nginx-unprivileged` (`USER 101`) and the 0.4.0 API image is built on `python:3.11-slim`. The argument is the same for both: OpenShift's injected `runAsUser` overrides the image's `USER` either way.
:::

**Why the images themselves do not block this.** The API image
(`packages/api/Dockerfile`) bakes `USER trueppm` (a named uid-1000 account) and
the web image uses Red Hat UBI nginx (`USER 1001`, group 0), but neither
Dockerfile's `USER` line matters once OpenShift injects a pod-level
`runAsUser`: Kubernetes' `securityContext.runAsUser` always overrides an image's
`USER` directive. What the arbitrary UID actually needs is **read** access to
`/app` and the venv (world-readable from the image build) and **write** access
only to the mounted volumes — `/tmp`, `/app/staticfiles`, `/run/trueppm`, and
`persistence.media` when it is enabled — every one of which is an `emptyDir` or a
`PersistentVolumeClaim`, not a path baked into the image. `emptyDir` volumes are
created world-writable by the kubelet regardless of which UID the container
runs as, so no `fsGroup` is required for those. A `persistence.media` claim gets
its group from the `fsGroup` OpenShift assigns from the namespace range, which is
why the chart's own `fsGroup: 1000` is nulled above. Nothing in either Dockerfile
`mkdir`s or `chown`s a path the arbitrary UID would need and not get.

### No privileged ports

The API listens on `8000`, the web tier's unprivileged nginx on `8080`
(`web.containerPort`, matching the base image's own unprivileged default) — see
`templates/api/deployment.yaml` and `templates/web/deployment.yaml`. Nothing in
the chart binds a container port below `1024`, so `restricted-v2`'s port
restriction (which only matters for `hostPort`/`hostNetwork`, both absent here
anyway) is a non-issue.

### `Ingress` converts to `Route` with no chart changes

The chart renders a plain `networking.k8s.io/v1` Ingress
(`templates/ingress.yaml`) — there is no OpenShift-specific object. OpenShift's
built-in ingress-to-route controller watches every namespace and mirrors each
Ingress into one or more `Route` objects automatically; no cluster-admin action
and no `ingressClassName` are required for this to happen. Set
`ingress.className: ""` (the default) so the chart does not stamp an
`ingressClassName` that names a controller OpenShift's router is not:

```yaml
ingress:
  enabled: true
  className: ""
  hosts:
    - host: trueppm.apps.example-cluster.example.com
      paths:
        - path: /api
          pathType: Prefix
          service: api
        - path: /ws
          pathType: Prefix
          service: api
        - path: /
          pathType: Prefix
          service: web
  tls:
    - secretName: trueppm-tls
      hosts:
        - trueppm.apps.example-cluster.example.com
```

Two behaviors worth knowing before you rely on them:

- **One path, one Route.** The sync controller creates a separate `Route` per
  `(host, path)` pair, so the three paths above become three Route objects. Each
  carries its own `path` field, and the router selects the longest matching path
  the same way `ingress-nginx` does — the chart's "list `/api` and `/ws` before
  `/`" ordering advice in [Helm Values](/administration/helm-values/#ingress)
  still applies conceptually, but path length (not list order) is what the
  OpenShift router actually matches on.
- **TLS Secrets convert to edge-terminated Routes.** A `secretName` under
  `ingress.tls` becomes a Route with `tls.termination: edge`, sourcing the
  certificate and key from that Secret. If you run cert-manager on the cluster
  (installed as an Operator or manually — it is not bundled with OpenShift), it
  populates the named Secret exactly as on any other Kubernetes cluster, and the
  sync controller picks up the result. Leaving `ingress.tls` empty renders an
  HTTP-only Ingress and an HTTP-only Route — fine for a dev/demo project, never
  for production, same as on vanilla Kubernetes.
- **Ingress annotations are copied onto the generated Routes.** The controller
  copies the Ingress's annotations verbatim, so OpenShift router annotations set
  under `ingress.annotations` — for example
  `haproxy.router.openshift.io/timeout` for long uploads, or
  `route.openshift.io/termination: reencrypt` / `passthrough` instead of the
  default edge termination — reach the Route without a Route template.

`ingress.annotations`' shipped default,
`nginx.ingress.kubernetes.io/proxy-body-size: "2m"`
(see [Upload size limits](/administration/helm-values/#upload-size-limits)), is
harmless but inert on OpenShift — it is an `ingress-nginx` annotation, and the
generated Route ignores it. The application's own upload caps
(`MAX_ATTACHMENT_SIZE_BYTES`, `MSPROJECT_MAX_UPLOAD_MB`, and friends — see
[Configuration](/administration/configuration/)) still apply and are what
actually rejects an oversized file; the OpenShift HAProxy router imposes no
default body-size ceiling of its own, so you do not need a replacement
annotation for the common case. If you need a router-side cap anyway, that is a
customization of the router's own HAProxy template, outside anything this chart
renders.

### `NetworkPolicy` is enforced under OVN-Kubernetes

`networkPolicy.enabled: true` (the default) restricts ingress to the bundled
datastores to the tiers that need it — see [Network and pod
security](/administration/helm-values/#network-and-pod-security). OVN-Kubernetes
is OpenShift's default network plugin and, from 4.15, the only option for new
installations (OpenShift SDN was deprecated in 4.14). It fully enforces standard
`networking.k8s.io/v1` NetworkPolicy — the same object this chart renders — so no
OpenShift-specific change is needed. A cluster upgraded from an older release may
still run the deprecated OpenShift SDN plugin. To check which plugin your cluster
runs:

```bash
oc get network.config cluster -o jsonpath='{.spec.networkType}{"\n"}'
```

### Private / mirrored registries

`imagePullSecrets` (see [Placement and
scheduling](/administration/helm-values/#placement-and-scheduling)) is the same
air-gapped path on OpenShift as anywhere else: mirror
`registry.gitlab.com/trueppm/trueppm/{api,web}` into a registry your cluster can
reach, point `image.repository` / `image.webRepository` there, and name a pull
secret. OpenShift's own internal registry (`image-registry.openshift-image-registry.svc:5000`)
is one option for that mirror but is not required — any registry reachable from
the cluster works, exactly as on plain Kubernetes.

## Values to set for OpenShift

```yaml
# openshift-values.yaml — layer on top of values-prod.yaml
podSecurityContext:
  runAsNonRoot: true
  runAsUser: null # let restricted-v2 assign the UID
  fsGroup: null # the chart defaults this to 1000; restricted-v2 rejects a fixed value

ingress:
  enabled: true
  className: "" # empty — do not name an ingress controller that isn't OpenShift's router
  hosts:
    - host: trueppm.apps.example-cluster.example.com
      paths:
        - path: /api
          pathType: Prefix
          service: api
        - path: /ws
          pathType: Prefix
          service: api
        - path: /
          pathType: Prefix
          service: web
  tls:
    - secretName: trueppm-tls
      hosts:
        - trueppm.apps.example-cluster.example.com

# Bundled dev/demo datastores do not satisfy restricted-v2 — see below.
postgresql:
  enabled: false
valkey:
  enabled: false
```

Everything else — `env.DATABASE_URL` / `env.REDIS_URL`, the `envFrom` Secret
carrying `SECRET_KEY` / `ALLOWED_HOSTS` / `INTEGRATION_ENCRYPTION_KEY`, resource
sizing, probes — follows the same rules as any other Kubernetes install; see
[Deployment → Production install walkthrough](/administration/deployment/#production-install-walkthrough).

Create the project and install the same way you would `kubectl create
namespace` + `helm install` anywhere else, substituting the OpenShift CLI's
project verb:

```bash
oc new-project trueppm
helm install trueppm packages/helm \
  -f packages/helm/values-prod.yaml \
  -f openshift-values.yaml \
  -f my-values.yaml
```

For what a first start looks like, and how to watch it, see
[Watching a first install](/administration/deployment/#watching-a-first-install)
(use `oc` in place of `kubectl`).

No `oc adm policy add-scc-to-user` call is needed for the api/web/worker/beat
tiers — every service account in a normal OpenShift project already has
`restricted-v2` available, and the chart never creates or references a custom
`ServiceAccount` (`automountServiceAccountToken: false` on every pod; all tiers
run as the project's default account with its token unmounted).

### Verifying it

```bash
oc get scc restricted-v2 -o yaml
oc get project trueppm -o jsonpath='{.metadata.annotations.openshift\.io/sa\.scc\.uid-range}'
oc get pods -n trueppm
oc get routes -n trueppm
```

A pod stuck in `CreateContainerConfigError` or rejected at admission with a
message naming `runAsUser` or `fsGroup` means either a values file upstream of
`openshift-values.yaml` re-introduced a fixed UID or group, or `fsGroup: null` is
missing so the chart default of `1000` applies — check for a values file loaded
**after** this one that also sets `podSecurityContext`, since a later `-f` file's
keys win.

## What does not work today

### The bundled dev/demo `postgresql` and `valkey` subcharts

:::note[Ships in 0.5]
Starting with 0.5, the subcharts will read their ids from `postgresql.podSecurityContext` and
`valkey.podSecurityContext` (`runAsUser`, `runAsGroup`, `fsGroup`, each `999` by
default). In 0.4 they are hard-coded to `999` with no override, so the bundled
datastores do not admit on a stock OpenShift project; use external managed
PostgreSQL/Valkey there.
:::

`restricted-v2`'s `MustRunAsRange` strategy rejects a pod that requests a
specific UID outside the namespace's assigned range. Once 0.5 ships, set the
three ids to an empty string so the SCC assigns them:

```yaml
postgresql:
  podSecurityContext:
    runAsUser: ""
    runAsGroup: ""
    fsGroup: ""
valkey:
  podSecurityContext:
    runAsUser: ""
    runAsGroup: ""
    fsGroup: ""
```

Use `""` here, not `null`. Helm releases before 3.17 ignore a `null` on a
subchart value and render `999` anyway, without an error.

`runAsNonRoot: true` is still rendered. This is a render-level change only:
neither image has been started under `restricted-v2` on a real OpenShift
cluster (see [What CI checks](#what-ci-checks)). Both official images
run as uid 999 by default, so an arbitrary UID must still be able to write the
data directory; `fsGroup` from the SCC is what makes the PVC writable.

The bundled datastores remain dev/demo only on any platform. For production, use
external managed PostgreSQL/Valkey (`postgresql.enabled: false`,
`valkey.enabled: false`, `env.DATABASE_URL` / `env.REDIS_URL`; see
[Bundled datastores](/administration/helm-values/#bundled-datastores)). The
database must allow the `ltree`, `pg_trgm`, and `btree_gist` extensions — see
[Managed PostgreSQL](/administration/durability/#rung-3--managed-postgresql-and-managed-valkey).

### No CI coverage against a real OpenShift SCC

Nothing in CI runs the chart under a Security Context Constraint. See
[What CI checks](#what-ci-checks).

## What CI checks

:::note[Ships in 0.5]
The `helm:restricted` drill ships in 0.5.
:::

`helm:restricted` installs the chart on `kind` into a namespace that enforces Pod
Security Admission `restricted`, using the YAML from this page: the block under
[Values to set for OpenShift](#values-to-set-for-openshift), read straight out of
the page, layered on `values-prod.yaml`, with PostgreSQL and Valkey outside the
chart.

What it proves:

- A pod that violates `restricted` is refused in that namespace, so the
  enforcement is real.
- Every pod the chart renders with these values passes the `restricted` profile,
  and the documented `null`s remove the fixed UID and group.
- The bundled datastore subcharts, with the `""` ids above, pass admission. They
  are not booted.
- The application boots and serves under a UID that no image declares.

What it does **not** prove:

- Anything about a real SCC. Nothing assigns or validates a UID or group range:
  the drill sets an arbitrary UID itself to stand in for that step. Without it,
  plain Kubernetes would refuse to start the images, because `runAsNonRoot` needs
  a numeric user and the API image declares a named one. On OpenShift the SCC
  supplies the number.
- Route conversion, the OpenShift router, or SELinux.

So the values on this page are still not verified on OpenShift.

## Native Route objects

:::note[Ships in 0.5]
`route.enabled` is not in the current release. It renders `Ingress` only; if you
need Route spec that has no Ingress equivalent, create the `Route` objects
yourself outside the chart.
:::

Most installs should keep using `ingress.enabled` and the conversion above. Set
`route.enabled` only when you need Route spec that an Ingress cannot express:
weighted `alternateBackends` for blue/green traffic splitting, or a re-encrypt
`destinationCACertificate`. It is off by default and cannot be combined with
`ingress.enabled`.

```yaml
route:
  enabled: true
  host: trueppm.apps.example-cluster.example.com
  paths:
    - path: /api
      service: api
    - path: /ws
      service: api
    - path: /
      service: web
      weight: 90
      alternateBackends:
        - name: trueppm-green-web   # an existing Service you manage
          weight: 10
networkPolicy:
  ingressControllerSelector:
    namespaceSelector:
      matchLabels:
        network.openshift.io/policy-group: ingress
    podSelector: {}
```

The chart renders one `Route` per path. Things to know:

- `route.host` must be listed in `ALLOWED_HOSTS`.
- The chart refuses to render while `networkPolicy.ingressControllerSelector` is
  still the `ingress-nginx` default, which would block the router.
- An edge or re-encrypt Route serves the router's default certificate. The chart
  has no field for a certificate and private key; if you need your own, use the
  Ingress path with `ingress.tls`, or a certificate operator that writes to
  Routes.
- The OpenShift router sends no HSTS header by default. To have it send one, set
  `route.annotations."haproxy.router.openshift.io/hsts_header": "max-age=63072000;includeSubDomains"`.
  `includeSubDomains` binds every subdomain of the host you serve from.
- `route.tls.termination: reencrypt` makes the router open TLS to the backend.
  The API and web pods speak plain HTTP, so something in front of them (a service
  mesh or a TLS sidecar) must serve TLS. Set
  `route.tls.destinationCACertificate` to the CA that signed its certificate.
- `passthrough` is not offered: it cannot route by path.
- `alternateBackends` names Services that the chart does not create.
- With `web.adminAccess.allowCIDRs`, set `web.realIpFrom` to the router's CIDR, as
  you would for an Ingress.

## Related

- [Deployment](/administration/deployment/) — the full Compose / Helm / systemd install paths
- [Networking](/administration/networking/) — DNS, TLS topologies, and the ports/firewall matrix this page does not repeat
- [Helm Values Reference](/administration/helm-values/) — every chart key, including `podSecurityContext`, `containerSecurityContext`, and `ingress.*`
- [Deployment Sizing](/administration/sizing/) — replica counts and resource profiles, unchanged on OpenShift
