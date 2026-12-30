# ADR-1532: In-cluster Valkey replication runs one Sentinel sidecar per data pod, and clients always connect through Sentinel

## Status

Accepted (2026-12-30; proposed 2026-11-29)

> **Implementation status (2026-12-02, #3404):** the topology, the values, the client
> wiring, the NetworkPolicy and the kind failover drill for both the in-cluster
> replication path and the external-Sentinel path ship on the #3404 branch
> (`scripts/helm-valkey-failover-drill.sh`, CI job `helm:valkey-failover`). The drill has
> run but has **not yet passed within its failover window** (#5253): it is advisory
> (`allow_failure: true`), and promotion needs repeated passes inside the window. It covers channel-layer delivery, a Celery
> task submitted during the failover and `/readyz` within the window; it does not
> reconnect a browser WebSocket or exercise event replay, which #3404's acceptance
> criteria also name. Until it passes repeatedly inside the window, the replicated mode carries the same "not
> verified against a live failover in CI" warning as external Sentinel. Move this ADR to
> Accepted when the drill passes repeatedly inside its window.
>
> **Accepted (2026-12-30, #5253):** that condition is met. Both legs of
> `helm:valkey-failover` passed inside the failover window on 30 consecutive `main`
> pipelines (2026-12-25 to 2026-12-30), and the job now blocks. It still does not
> reconnect a browser WebSocket or exercise event replay. The text above is kept as
> written on 2026-12-02.

## Context

P3M layer: none. This is deployment packaging for the OSS Helm chart (Apache 2.0).
Root `CLAUDE.md`'s HA carve-out (epic #3408) puts single-cluster HA, including a
replicated Valkey with Sentinel, in OSS.

The bundled Valkey is one pod. It carries four subsystems (Celery broker, Channels
layer, cache, notification throttles), so losing it degrades real-time, async work and
caching together. The only HA path was external Sentinel (#2554, ADR-0716), which needs
an operator who already runs Sentinel. The application already supports Sentinel end to
end: `settings/base.py` builds Celery, the cache and Channels from
`TRUEPPM_VALKEY_SENTINELS`. What was missing was a way for the chart to stand up the
Sentinels itself.

#3404 asked three questions it did not settle: which values shape selects the topology,
whether Sentinel runs as its own StatefulSet or inside the data pods (or whether an
operator does it), and what the clients are given to connect with.

## Decision

1. **Values shape: `valkey.replication.enabled`, not a `valkey.mode` enum.** The issue
   sketched `mode: bundled | external | replicated`. `valkey.enabled` cannot be retired
   for an enum, because it is the `Chart.yaml` dependency `condition`, and Helm
   conditions are booleans. An enum next to `valkey.enabled` and `valkey.sentinel.enabled`
   would make three keys describe one choice, with invalid combinations that the closed
   schema cannot express. That is the duplicate-control failure ADR-1248 exists to stop.
   So replication is a block inside the add-on's own root (ADR-1248 rule 3):
   `valkey.replication.{enabled, replicas, quorum, downAfterMilliseconds,
   failoverTimeoutMilliseconds, clusterDomain}`. The three topologies are
   `valkey.enabled` alone (bundled, the unchanged default), `valkey.enabled` plus
   `replication.enabled` (in-cluster HA), and `valkey.enabled: false` plus
   `sentinel.enabled` or `env.REDIS_URL` (external). The chart fails the render when
   `replication` is on together with external `sentinel`, or with `valkey.enabled: false`.
2. **Topology: one StatefulSet, each pod a data node plus a Sentinel sidecar.** Pod 0
   bootstraps as the primary and the others replicate from it. A pod that starts later
   first asks every peer's Sentinel who the primary is, and falls back to pod 0 only when
   no Sentinel answers. That is what stops a restarted old primary from returning as a
   second primary. Every node announces its stable per-pod DNS name
   (`resolve-hostnames`/`announce-hostnames`, `replica-announce-ip`), never a pod IP.
   The floor is three pods, and the quorum must be a strict majority; the chart refuses
   other values.
3. **Clients always connect through Sentinel.** In replicated mode the chart renders no
   `-valkey-primary` Service, because a ClusterIP over every data pod would send writes
   to read-only replicas. Every container that gets `REDIS_URL` also gets
   `TRUEPPM_VALKEY_SENTINELS` (the per-pod `host:26379` list, built by the same
   subchart helper the bootstrap scripts walk), `TRUEPPM_VALKEY_MASTER_NAME=trueppm`,
   and both passwords from the bundled Valkey's existing `valkey-password` key. No new
   Secret key and no application code are added. `REDIS_URL` holds the app default so
   `trueppm.valkey.W001` stays quiet, as on the external-Sentinel path.
4. **One credential.** The data nodes, the Sentinels and Sentinel-to-Sentinel traffic
   all use the bundled Valkey password. The chart owns all three, so separate passwords
   would add rotation work and no isolation.

## Alternatives Considered

| Option | Pros | Cons |
|---|---|---|
| **(a) Sidecar Sentinels, chart-rendered (chosen)** | One StatefulSet, one NetworkPolicy shape, no CRD, works with the official `valkey/valkey` image the chart already pins. | Losing a pod also loses a Sentinel, so three pods is the floor. The bootstrap is shell the chart now owns. |
| (b) A separate Sentinel StatefulSet | Sentinel count is independent of data-node count, so two data nodes plus three Sentinels is possible. | Twice the objects, and a second set of probes, PDB and policy rules. The only gain (two data nodes) saves one small pod. |
| (c) A Valkey operator, CRD-gated like CNPG | Failover logic maintained upstream. | No operator for Valkey has the maturity or licensing clarity of CNPG today. It adds a cluster-scoped dependency for the one tier where the app already speaks Sentinel natively. |
| (d) A `-valkey-primary` Service that follows the primary (label flipped by a sidecar) | Clients keep one URL. | The sidecar needs a Kubernetes API token with patch rights on pods, and the Service lags the promotion. Sentinel-aware clients already exist in every consumer. |
| (e) A `valkey.mode` enum | Matches the issue's sketch and the CNPG proposal. | Three keys for one choice, explained above. |

## Consequences

- **Easier.** An operator without a managed Valkey can make this tier survive the loss
  of a pod: `valkey.replication.enabled: true`.
- **Easier.** Failover needs no restart and no config change. The app discovers the new
  primary from the Sentinels.
- **Harder.** Replication is asynchronous. A write the old primary acknowledged just
  before it died can be lost; for the broker, that is a task enqueued in that window.
  The docs say so.
- **Harder.** Sentinel resolves hostnames with a blocking lookup. Where the cluster DNS
  answers slowly for a name that has vanished, a Sentinel can enter TILT mode and delay
  the failover. CoreDNS answers NXDOMAIN for a deleted headless-Service pod at once, so
  the stock Kubernetes case is fast; the kind drill is what will confirm it.
- **Harder.** A cold start needs pod 0. If every Sentinel restarts while pod 0 is
  unavailable (a lost node holding its `ReadWriteOnce` volume), the discovery script
  falls back to pod 0 and no Sentinel has seen a replica to promote, so the tier stays
  down until pod 0 returns. The fallback is left as is on purpose: promoting another
  pod from a restarted Sentinel with no peer view risks two primaries. The kind drill
  (#3404) must cover this case.
- **Harder.** The KEDA queue-depth scaler for the heavy worker takes a single
  `address`, so it still points at one node in this mode.
- **Not changed.** Cluster mode stays unsupported (four databases). The `REDIS_URL`
  name question (ADR-0040) is not reopened.
