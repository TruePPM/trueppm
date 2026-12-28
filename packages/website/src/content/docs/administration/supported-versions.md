---
title: Supported Versions
description: Which PostgreSQL, Valkey, Kubernetes and browser versions TruePPM declares, and which of them its CI actually exercises.
documentedFor: "0.5"
---

:::note[Ships in 0.5]
The scheduled PostgreSQL 17 job and the Firefox and WebKit job will arrive with
0.5. CI for the 0.4 releases used PostgreSQL 16 and Chromium only.
:::

This page separates two things that are easy to confuse:

- **Declared** is what TruePPM says it works with: a version floor, or the
  version it ships.
- **Exercised** is what a CI job actually runs against. A version that is
  declared but not exercised may well work, but nothing checks it.

Nothing here is a certification.

## PostgreSQL

The declared floor is **16**. The Compose stacks and the Helm chart's bundled
and operator-managed databases use 16.

| Version | From 0.5 |
|---|---|
| 16 | Exercised by the API test suite on every merge request that changes the API or the scheduler. |
| 17 | Will be exercised by a scheduled CI job (the API test suite, including migrations), run nightly. Not part of the merge gate, so a 17-only break can land and is found by the next run. |
| 18 and later | Declared by "16+" but not exercised. |
| 15 and earlier | Not supported. |

The PostgreSQL 17 job covers the API test suite only. Backup and restore drills,
upgrade drills and the Helm chart drills run on PostgreSQL 16.

## Valkey

TruePPM declares **Valkey 8** or later. Compose, the chart and CI all use
Valkey 8. No other major version is exercised, and Redis itself is not
exercised.

## Kubernetes

The Helm chart declares `kubeVersion: ">= 1.23.0-0"`, so `helm install` refuses
an older cluster. The [deployment prerequisites](/administration/deployment/#production-install-walkthrough)
recommend 1.27 or later.

| Version | Status |
|---|---|
| 1.31 | Exercised: the chart's install and upgrade drills run on a `kind` cluster at this version when the chart or its images change, and nightly. |
| 1.23 to 1.30, 1.32 and later | Declared by the chart's floor but not exercised. |

The drills run on `kind` only. RKE2, k3s, EKS, GKE, AKS and OpenShift are not
exercised by CI. For Helm versions, see
[Deployment](/administration/deployment/#production-install-walkthrough).

## Browsers

TruePPM declares no minimum browser version. The web app is compiled for Chrome
111, Edge 111, Firefox 114 and Safari 16.4 or later; CI does not test those
minimum versions. CI runs the browser builds that ship with its pinned
Playwright release. The end-to-end suite runs against mocked API responses. A
smaller Chromium integration suite runs against a real API.

| Browser engine | From 0.5 |
|---|---|
| Chromium | The full end-to-end suite, on every merge request that changes the web app. |
| Firefox | Will be exercised by a scheduled CI job, run nightly, covering sign-in, the board and the Schedule view only. |
| WebKit | Will be exercised by the same scheduled job, for the same three areas. |

Playwright's WebKit is the engine Safari is built on, not Safari itself. Safari
on macOS and on iOS is not exercised by CI, and neither are phone or tablet
builds of Firefox and WebKit.

## Reporting a problem

If TruePPM fails on a version listed here as declared but not exercised, please
[open an issue](https://gitlab.com/trueppm/trueppm/-/issues) with the version and
what you saw.
